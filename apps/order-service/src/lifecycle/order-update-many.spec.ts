import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { OrderLifecycleService } from './order-lifecycle.service';

const mockRmqSend = jest.fn();
const mockCapture = jest.fn();

jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return {
    ...actual,
    rmqSend: (...args: unknown[]) => mockRmqSend(...args),
    captureException: (...args: unknown[]) => mockCapture(...args),
  };
});

/**
 * `order.update_many` (staging 2026-12-22: bekor pochtadagi 150 ta 9,75 s):
 * har buyurtma `updateFull` bilan alohida, xato boshqasini to'xtatmaydi,
 * filial nomi / kuryer ismi to'plamda bir marta so'raladi.
 */
describe('OrderLifecycleService.updateFullMany', () => {
  let service: OrderLifecycleService;
  let updateFull: jest.SpyInstance;

  const lookups = () =>
    mockRmqSend.mock.calls.map(
      ([, pattern]) => (pattern as { cmd: string }).cmd,
    );

  beforeEach(() => {
    mockRmqSend.mockReset();
    mockCapture.mockReset();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    mockRmqSend.mockImplementation(
      (_client: unknown, pattern: { cmd: string }, payload: any) => {
        if (pattern.cmd === 'branch.find_by_id') {
          return Promise.resolve({
            data: { id: payload.id, name: 'Navoiy', code: 'NV' },
          });
        }
        if (pattern.cmd === 'identity.user.find_by_ids') {
          return Promise.resolve({
            data: [{ id: payload.ids[0], name: 'Kuryer Ali' }],
          });
        }
        return Promise.resolve(null);
      },
    );
    service = Object.create(OrderLifecycleService.prototype);
    Object.assign(service as object, {
      logger: new Logger('test'),
      branchClient: {},
      identityClient: {},
    });
    // `updateFull` ichidagi nom so'rovlari (bekor pochta qabulidagi kabi).
    updateFull = jest
      .spyOn(service, 'updateFull')
      .mockImplementation(async (id: string) => {
        await (service as any).resolveBranchTrackingLabel('6', null);
        await (service as any).resolveBranchTrackingLabel('1', {
          id: '578',
          roles: ['manager'],
        });
        await (service as any).resolveUserTrackingName('319');
        if (id === '2') {
          throw new RpcException({
            statusCode: 409,
            message: "Buyurtma EL-100002 shu orada o'zgardi",
            reason: 'canceled_post_conflict',
          });
        }
        if (id === '3') throw new Error('duplicate key value violates …');
        return {} as never;
      });
  });

  afterEach(() => jest.restoreAllMocks());

  it('har buyurtmaga natija: yozildi / aniq rad (409 + reason) / kutilmagan xato (umumiy matn)', async () => {
    const dto = { status: 'cancelled', canceled_post_id: null } as never;
    const requester = { id: '578', roles: ['manager'] } as never;

    const { results } = await service.updateFullMany(
      ['1', '2', '3', '4', '1'],
      dto,
      requester,
    );

    expect(results).toEqual([
      { id: '1', ok: true },
      {
        id: '2',
        ok: false,
        error: {
          statusCode: 409,
          message: "Buyurtma EL-100002 shu orada o'zgardi",
          reason: 'canceled_post_conflict',
        },
      },
      {
        id: '3',
        ok: false,
        error: { statusCode: 500, message: 'Buyurtma yangilanmadi' },
      },
      { id: '4', ok: true },
    ]);
    // Takror id bir marta; har chaqiruvga dto'ning o'z nusxasi.
    expect(updateFull).toHaveBeenCalledTimes(4);
    expect(updateFull.mock.calls[0][1]).toEqual(dto);
    expect(updateFull.mock.calls[0][1]).not.toBe(dto);
    expect(updateFull.mock.calls[0][2]).toBe(requester);
    // Kutilmagan xato Sentry'ga (yakka yo'ldagi executeAndAck kabi).
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture.mock.calls[0][1]).toEqual({
      rmq_pattern: 'order.update_many',
      order_id: '3',
    });
  });

  it('to‘plam vaqti logda: soni, yo‘lak, o‘rtacha va eng sekin buyurtma', async () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);

    await service.updateFullMany(['1', '4'], {}, undefined);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(
      /^order\.update_many: 2 ta, jami \d+ ms; alohida 2 ta \(2 yo'lak, o'rtacha \d+ ms\/ta\), eng sekini №EL-10000[14] — \d+ ms$/,
    );
  });

  it('jo‘natish: har buyurtmaga O‘Z tekshiruvi (`per_order`), qolgani umumiy', async () => {
    const guard = (holder: string) => ({
      status: 'cancelled',
      canceled_post_id: null,
      holder_type: 'COURIER',
      holder_courier_id: holder,
      holder_branch_id: '6',
    });
    const requester = {
      id: '7',
      roles: ['courier'],
      note: 'Canceled post created',
    };

    await service.updateFullMany(['1', '4'], {}, requester, {
      '1': { canceled_send_guard: guard('7') },
      '4': { canceled_send_guard: guard('8') },
    });

    expect(updateFull.mock.calls.map(([id, , req]) => [id, req])).toEqual([
      ['1', { ...requester, canceled_send_guard: guard('7') }],
      ['4', { ...requester, canceled_send_guard: guard('8') }],
    ]);
  });

  it('nomlar to‘plamda bir marta so‘raladi (4 buyurtma — 3 so‘rov, 12 emas)', async () => {
    await service.updateFullMany(['1', '4', '5', '6'], {});

    expect(lookups().sort()).toEqual([
      'branch.find_by_id',
      'branch.find_by_id',
      'identity.user.find_by_ids',
    ]);
  });

  it('to‘plamdan tashqarida (yakka updateFull) — har safar so‘raladi', async () => {
    await (service as any).resolveBranchTrackingLabel('6', null);
    await (service as any).resolveBranchTrackingLabel('6', null);
    await (service as any).resolveUserTrackingName('319');
    await (service as any).resolveUserTrackingName('319');

    expect(lookups()).toHaveLength(4);
  });

  it('boshqa xodim nomidan filial nomi alohida so‘raladi (ruxsat har xil)', async () => {
    updateFull.mockImplementation(async (id: string) => {
      await (service as any).resolveBranchTrackingLabel('6', {
        id: id === '1' ? '578' : '9',
        roles: ['manager'],
      });
      return {} as never;
    });

    await service.updateFullMany(['1', '2'], {});

    expect(lookups()).toEqual(['branch.find_by_id', 'branch.find_by_id']);
  });

  it('bo‘sh ro‘yxat va 500 dan ko‘pi — 400', async () => {
    await expect(service.updateFullMany([], {})).rejects.toMatchObject({
      error: { statusCode: 400 },
    });
    await expect(service.updateFullMany(['abc', ''], {})).rejects.toMatchObject(
      { error: { statusCode: 400 } },
    );
    await expect(
      service.updateFullMany(
        Array.from({ length: 501 }, (_, i) => String(i + 1)),
        {},
      ),
    ).rejects.toMatchObject({ error: { statusCode: 400 } });
    expect(updateFull).not.toHaveBeenCalled();
  });
});
