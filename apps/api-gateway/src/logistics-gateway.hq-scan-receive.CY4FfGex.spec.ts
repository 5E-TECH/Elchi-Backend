import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { of, throwError } from 'rxjs';
import { ROLES_KEY } from './auth/roles.decorator';
import { HqScanReceiveCanceledOrderRequestDto } from './dto/logistics.swagger.dto';
import { LogisticsGatewayController } from './logistics-gateway.controller';

/**
 * CY4FfGex — «Pochta → Rad etilgan → Tezkor qabul»:
 * `POST /post/cancel/hq-receive`. Rollar bekor pochtaning HQ qabuli
 * (`post/cancel/receive/:id`) bilan bir xil; doira (faqat HQ) logistics
 * tomonida, shuning uchun so'rovchining `branch_id`si uzatiladi.
 */
describe('LogisticsGatewayController — «Tezkor qabul» (HQ skan qabuli)', () => {
  const rolesOf = (method: keyof LogisticsGatewayController) => {
    const descriptor = Object.getOwnPropertyDescriptor(
      LogisticsGatewayController.prototype,
      method,
    );
    return Reflect.getMetadata(ROLES_KEY, descriptor?.value) as string[];
  };

  const received = {
    statusCode: 200,
    message: 'ok',
    data: {
      order_id: '101',
      qr_code_token: 'tok-101',
      result: 'received',
      source: 'branch',
      from_branch: { id: '10', name: 'Samarqand' },
      post_id: null,
      post_closed: null,
      remaining_count: null,
    },
  };

  const build = (orderSend: jest.Mock | null) => {
    const logisticsClient = { send: jest.fn(() => of(received)) };
    const controller = new LogisticsGatewayController(
      logisticsClient as any,
      { send: jest.fn(() => of({ data: null })) } as any,
      orderSend ? ({ send: orderSend } as any) : undefined,
    );
    return { controller, logisticsClient };
  };

  const registrator = {
    user: { sub: '5', roles: ['registrator'], branch_id: '1' } as any,
  };

  it('rollar bekor pochta HQ qabuli bilan bir xil; kuryer, market, logist yo‘q', () => {
    const roles = rolesOf('hqScanReceiveCanceledOrder');
    expect(roles).toEqual(rolesOf('receiveCanceledPost'));
    expect(roles).toEqual(['manager', 'registrator', 'admin', 'superadmin']);
    for (const role of ['courier', 'market', 'logist']) {
      expect(roles).not.toContain(role);
    }
  });

  it('logistics.post.cancel.hq_scan_receive ga kod (trim) va so‘rovchi doirasini uzatadi; javobga yengil buyurtma qo‘shiladi', async () => {
    const orderSend = jest.fn(() =>
      of({ data: { id: '101', order_number: 'EL-100101' } }),
    );
    const { controller, logisticsClient } = build(orderSend);

    const result: any = await controller.hqScanReceiveCanceledOrder(
      { qr_token: '  tok-101 ' },
      registrator,
    );

    expect(logisticsClient.send).toHaveBeenCalledWith(
      { cmd: 'logistics.post.cancel.hq_scan_receive' },
      {
        dto: { qr_token: 'tok-101', order_id: undefined },
        requester: { id: '5', roles: ['registrator'], branch_id: '1' },
      },
    );
    expect(orderSend).toHaveBeenCalledWith(
      { cmd: 'order.find_by_qr_light' },
      { token: 'tok-101' },
    );
    expect(result.data).toMatchObject({
      result: 'received',
      source: 'branch',
      order: { id: '101', order_number: 'EL-100101' },
    });
  });

  it('qo‘lda raqam (order_id) — kod bo‘lmasa ham uzatiladi', async () => {
    const { controller, logisticsClient } = build(null);
    await controller.hqScanReceiveCanceledOrder(
      { qr_token: '   ', order_id: '101' },
      registrator,
    );
    expect(logisticsClient.send).toHaveBeenCalledWith(
      { cmd: 'logistics.post.cancel.hq_scan_receive' },
      expect.objectContaining({
        dto: { qr_token: undefined, order_id: '101' },
      }),
    );
  });

  it('yengil ko‘rinish yiqilsa yoki ORDER mijozi yo‘q bo‘lsa — qabul javobi o‘zgarishsiz', async () => {
    const failing = build(jest.fn(() => throwError(() => new Error('down'))));
    await expect(
      failing.controller.hqScanReceiveCanceledOrder(
        { qr_token: 'tok-101' },
        registrator,
      ),
    ).resolves.toEqual(received);

    const noOrderClient = build(null);
    await expect(
      noOrderClient.controller.hqScanReceiveCanceledOrder(
        { qr_token: 'tok-101' },
        registrator,
      ),
    ).resolves.toEqual(received);
  });

  it.each([
    ['kod ham, raqam ham yo‘q', {}],
    ['raqam son emas', { order_id: 'EL-1' }],
    ['raqam manfiy', { order_id: '-5' }],
    ['kod juda uzun', { qr_token: 'x'.repeat(201) }],
  ])('DTO: %s — rad', async (_label, body) => {
    const errors = await validate(
      plainToInstance(HqScanReceiveCanceledOrderRequestDto, body),
    );
    expect(errors.length).toBeGreaterThan(0);
  });

  it.each([
    ['faqat kod', { qr_token: 'tok-101' }],
    ['faqat raqam (JSON son)', { order_id: 101 }],
  ])('DTO: %s — qabul', async (_label, body) => {
    const dto = plainToInstance(HqScanReceiveCanceledOrderRequestDto, body);
    expect(await validate(dto)).toHaveLength(0);
    if ('order_id' in body) expect(dto.order_id).toBe('101');
  });
});
