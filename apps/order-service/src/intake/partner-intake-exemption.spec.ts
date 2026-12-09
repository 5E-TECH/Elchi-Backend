import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import type { RmqContext } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { ORDER_INTAKE_CLOSED, ORDER_RECEIVE_CLOSED } from '@app/common';
import { OrderServiceController } from '../order-service.controller';
import { PartnerIntakeExemptionService } from './partner-intake-exemption.service';

/**
 * P0-3 (ega 2026-12-09, «(a) Rizo'ga chegara yo'q») — kunlik chegaradan ozod
 * hamkor:
 *  • `partner:<pid>:…` kalitli yaratish, so'rovchi `partner:<pid>`, market
 *    ozod hamkorga bog'langan — `ORDER_INTAKE_CLOSED` yo'q;
 *  • skan — qabul qilinadigan HAMMA posilka ozod marketlarniki —
 *    `ORDER_RECEIVE_CLOSED` yo'q; aralash / bo'sh — 409 avvalgidek;
 *  • oddiy POST /orders, boshqa hamkor, boshqa market — 409 avvalgidek;
 *  • integration-service javob bermasa — ozodlik YO'Q (fail closed);
 *  • DB xatosi (oddiy Error) — ozodlik so'ralmaydi.
 */

const stub = <T>(value: unknown): T => value as T;
const ctx = stub<RmqContext>({});

const rpcError = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('xato kutilgan edi');
};

const okMarkets = (ids: unknown[]) => () =>
  of({ statusCode: 200, data: { market_ids: ids } });

function makeService(
  send: () => unknown = okMarkets(['500']),
  rows: Array<{ id: string; market_id: string }> = [],
) {
  const integration = { send: jest.fn(send) };
  const repo = { find: jest.fn(() => Promise.resolve(rows)) };
  const service = new PartnerIntakeExemptionService(
    stub(repo),
    stub(integration),
  );
  return { service, integration, repo };
}

describe('PartnerIntakeExemptionService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('ozod marketlar o`qiladi va 60 s keshlanadi', async () => {
    const { service, integration } = makeService(
      okMarkets(['500', 501, ' 502 ', 'x', null]),
    );
    const ids = await service.exemptMarketIds(1_000);
    expect([...ids].sort()).toEqual(['500', '501', '502']);
    await service.exemptMarketIds(30_000);
    expect(integration.send).toHaveBeenCalledTimes(1);
    expect(integration.send).toHaveBeenCalledWith(
      { cmd: 'integration.partner.intake_exempt_markets' },
      {},
    );
    // TTL o'tdi — qayta so'raladi.
    await service.exemptMarketIds(62_000);
    expect(integration.send).toHaveBeenCalledTimes(2);
  });

  it('⭐ integration-service xatosi — bo`sh to`plam, keshlanmaydi (fail closed)', async () => {
    const { service, integration } = makeService(() =>
      throwError(() => new Error('down')),
    );
    expect((await service.exemptMarketIds(1_000)).size).toBe(0);
    expect((await service.exemptMarketIds(2_000)).size).toBe(0);
    expect(integration.send).toHaveBeenCalledTimes(2);
  });

  it('javob shakli noto`g`ri — bo`sh to`plam', async () => {
    const { service } = makeService(() => of({ data: { market_ids: '500' } }));
    expect((await service.exemptMarketIds()).size).toBe(0);
  });

  it('isPartnerCreateExempt — faqat ozod market', async () => {
    const { service } = makeService();
    await expect(service.isPartnerCreateExempt('500')).resolves.toBe(true);
    await expect(service.isPartnerCreateExempt(500)).resolves.toBe(true);
    await expect(service.isPartnerCreateExempt('501')).resolves.toBe(false);
    await expect(service.isPartnerCreateExempt('5x')).resolves.toBe(false);
    await expect(service.isPartnerCreateExempt(undefined)).resolves.toBe(false);
  });

  it('⭐ isScanExempt — hamma qabul qilinadigan posilka ozod marketniki', async () => {
    const { service, repo } = makeService(okMarkets(['500']), [
      { id: '1', market_id: '500' },
      { id: '2', market_id: '500' },
    ]);
    await expect(service.isScanExempt(['QOP-1', ' QOP-1 '])).resolves.toBe(
      true,
    );
    const call = repo.find.mock.calls[0] as unknown as [
      { where: Array<Record<string, unknown>> },
    ];
    // Qop tokeni YOKI posilka tokeni; faqat NEW + EXTERNAL + o'chirilmagan.
    expect(call[0].where).toHaveLength(2);
    expect(call[0].where[0]).toMatchObject({
      isDeleted: false,
      status: 'new',
      source: 'external',
    });
  });

  it('⭐ isScanExempt — aralash skan (bittasi boshqa market) — false', async () => {
    const { service } = makeService(okMarkets(['500']), [
      { id: '1', market_id: '500' },
      { id: '2', market_id: '777' },
    ]);
    await expect(service.isScanExempt(['QOP-1', 'qr-9'])).resolves.toBe(false);
  });

  it('isScanExempt — qabul qilinadigan posilka yo`q / token yo`q / ozod market yo`q — false', async () => {
    const empty = makeService(okMarkets(['500']), []);
    await expect(empty.service.isScanExempt(['QOP-1'])).resolves.toBe(false);

    const noTokens = makeService();
    await expect(noTokens.service.isScanExempt([])).resolves.toBe(false);
    await expect(noTokens.service.isScanExempt('QOP-1')).resolves.toBe(false);
    expect(noTokens.repo.find).not.toHaveBeenCalled();

    const noMarkets = makeService(okMarkets([]), [
      { id: '1', market_id: '500' },
    ]);
    await expect(noMarkets.service.isScanExempt(['QOP-1'])).resolves.toBe(
      false,
    );
    expect(noMarkets.repo.find).not.toHaveBeenCalled();
  });
});

describe('OrderServiceController — kunlik chegaradan ozod hamkor (P0-3)', () => {
  const intakeClosed = () =>
    Promise.reject(
      new RpcException({
        statusCode: 409,
        code: ORDER_INTAKE_CLOSED,
        message: 'Bugungi buyurtma qabuli yopilgan',
        reopens_at: '2026-12-09T19:00:00.000Z',
        cutoff_time: '18:00',
      }),
    );
  const receiveClosed = () =>
    Promise.reject(
      new RpcException({
        statusCode: 409,
        code: ORDER_RECEIVE_CLOSED,
        message: 'Bugungi qabul qilish vaqti tugagan',
        reopens_at: '2026-12-09T19:00:00.000Z',
        receive_cutoff_time: '19:00',
      }),
    );

  function makeController(
    exemption: Partial<PartnerIntakeExemptionService> | undefined,
    intake: Record<string, jest.Mock> = {
      assertOpen: jest.fn(intakeClosed),
      assertReceiveOpen: jest.fn(receiveClosed),
    },
  ) {
    const rmqService = {
      ack: jest.fn(),
      nack: jest.fn(),
      nackForError: jest.fn(),
    };
    const idempotencyService = {
      tryAcquire: jest.fn(() => Promise.resolve({ status: 'new' })),
      markCompleted: jest.fn(() => Promise.resolve()),
      markFailed: jest.fn(() => Promise.resolve()),
    };
    const lifecycle = {
      create: jest.fn(() => Promise.resolve({ id: '55' })),
      findActivePartnerOrderId: jest.fn(() => Promise.resolve(null)),
      receiveExternalByScan: jest.fn(() => Promise.resolve({ ok: true })),
      receiveNewOrders: jest.fn(() => Promise.resolve({ received: 1 })),
    };
    const controller = new OrderServiceController(
      stub(rmqService),
      stub({}),
      stub({}),
      stub({}),
      stub({}),
      stub(lifecycle),
      stub(idempotencyService),
      stub({ resolve: jest.fn() }),
      undefined,
      undefined,
      undefined,
      stub(intake),
      undefined,
      undefined,
      exemption ? stub(exemption) : undefined,
    );
    return { controller, lifecycle, idempotencyService };
  }

  const partnerCreate = (overrides: Record<string, unknown> = {}) => ({
    dto: { market_id: '500', customer_id: '9', external_id: 'RIZO-1' },
    requester: { id: 'partner:7', roles: ['superadmin'] },
    request_id: 'partner:7:RIZO-1',
    ...overrides,
  });

  it('⭐ yaratish yopiq + ozod hamkor — posilka yaratiladi (idempotency odatdagidek)', async () => {
    const exemption = {
      isPartnerCreateExempt: jest.fn(() => Promise.resolve(true)),
    };
    const { controller, lifecycle, idempotencyService } =
      makeController(exemption);
    await expect(controller.create(partnerCreate(), ctx)).resolves.toEqual({
      id: '55',
    });
    expect(exemption.isPartnerCreateExempt).toHaveBeenCalledWith('500');
    expect(idempotencyService.tryAcquire).toHaveBeenCalledTimes(1);
    expect(lifecycle.create).toHaveBeenCalledTimes(1);
  });

  it('yaratish yopiq + market ozod emas — 409 avvalgidek', async () => {
    const exemption = {
      isPartnerCreateExempt: jest.fn(() => Promise.resolve(false)),
    };
    const { controller, lifecycle, idempotencyService } =
      makeController(exemption);
    expect(
      await rpcError(controller.create(partnerCreate(), ctx)),
    ).toMatchObject({ statusCode: 409, code: ORDER_INTAKE_CLOSED });
    expect(idempotencyService.tryAcquire).not.toHaveBeenCalled();
    expect(lifecycle.create).not.toHaveBeenCalled();
  });

  it.each([
    [
      'oddiy POST /orders (UUID kalit)',
      { request_id: 'e4b7c1d2-0000-4000-8000-000000000001' },
    ],
    [
      'so`rovchi boshqa hamkor',
      { requester: { id: 'partner:8', roles: ['superadmin'] } },
    ],
    ['so`rovchi market', { requester: { id: '500', roles: ['market'] } }],
    ['so`rovchi yo`q', { requester: undefined }],
  ])(
    '⭐ yaratish yopiq + %s — ozodlik so`ralmaydi, 409',
    async (_name, overrides) => {
      const exemption = {
        isPartnerCreateExempt: jest.fn(() => Promise.resolve(true)),
      };
      const { controller, lifecycle } = makeController(exemption);
      expect(
        await rpcError(controller.create(partnerCreate(overrides), ctx)),
      ).toMatchObject({ code: ORDER_INTAKE_CLOSED });
      expect(exemption.isPartnerCreateExempt).not.toHaveBeenCalled();
      expect(lifecycle.create).not.toHaveBeenCalled();
    },
  );

  it('ozodlik tekshiruvi yiqildi — 409 (fail closed)', async () => {
    const exemption = {
      isPartnerCreateExempt: jest.fn(() => Promise.reject(new Error('x'))),
    };
    const { controller, lifecycle } = makeController(exemption);
    expect(
      await rpcError(controller.create(partnerCreate(), ctx)),
    ).toMatchObject({ code: ORDER_INTAKE_CLOSED });
    expect(lifecycle.create).not.toHaveBeenCalled();
  });

  it('darvoza DB xatosi (oddiy Error) — ozodlik so`ralmaydi', async () => {
    const exemption = {
      isPartnerCreateExempt: jest.fn(() => Promise.resolve(true)),
    };
    const { controller, lifecycle } = makeController(exemption, {
      assertOpen: jest.fn(() => Promise.reject(new Error('db down'))),
    });
    await expect(controller.create(partnerCreate(), ctx)).rejects.toThrow(
      'db down',
    );
    expect(exemption.isPartnerCreateExempt).not.toHaveBeenCalled();
    expect(lifecycle.create).not.toHaveBeenCalled();
  });

  it('⭐ qabul yopiq + skan ozod (Rizo qopi) — qabul qilinadi', async () => {
    const exemption = { isScanExempt: jest.fn(() => Promise.resolve(true)) };
    const { controller, lifecycle } = makeController(exemption);
    await expect(
      controller.receiveByScan({ tokens: ['QOP-1'] }, ctx),
    ).resolves.toEqual({ ok: true });
    expect(exemption.isScanExempt).toHaveBeenCalledWith(['QOP-1']);
    expect(lifecycle.receiveExternalByScan).toHaveBeenCalledTimes(1);
  });

  it('⭐ qabul yopiq + skan ozod emas (aralash / boshqa market) — 409', async () => {
    const exemption = { isScanExempt: jest.fn(() => Promise.resolve(false)) };
    const { controller, lifecycle } = makeController(exemption);
    expect(
      await rpcError(controller.receiveByScan({ tokens: ['qr-1'] }, ctx)),
    ).toMatchObject({ code: ORDER_RECEIVE_CLOSED });
    expect(lifecycle.receiveExternalByScan).not.toHaveBeenCalled();
  });

  it('qabul yopiq — order.receive (ro`yxatdan) ozod EMAS', async () => {
    const exemption = { isScanExempt: jest.fn(() => Promise.resolve(true)) };
    const { controller, lifecycle } = makeController(exemption);
    expect(
      await rpcError(controller.receive({ order_ids: ['1'] }, ctx)),
    ).toMatchObject({ code: ORDER_RECEIVE_CLOSED });
    expect(exemption.isScanExempt).not.toHaveBeenCalled();
    expect(lifecycle.receiveNewOrders).not.toHaveBeenCalled();
  });

  it('darvoza ochiq — ozodlik umuman so`ralmaydi', async () => {
    const exemption = {
      isPartnerCreateExempt: jest.fn(() => Promise.resolve(true)),
      isScanExempt: jest.fn(() => Promise.resolve(true)),
    };
    const { controller, lifecycle } = makeController(exemption, {
      assertOpen: jest.fn(() => Promise.resolve({})),
      assertReceiveOpen: jest.fn(() => Promise.resolve({})),
    });
    await controller.create(partnerCreate(), ctx);
    await controller.receiveByScan({ tokens: ['QOP-1'] }, ctx);
    expect(exemption.isPartnerCreateExempt).not.toHaveBeenCalled();
    expect(exemption.isScanExempt).not.toHaveBeenCalled();
    expect(lifecycle.create).toHaveBeenCalledTimes(1);
    expect(lifecycle.receiveExternalByScan).toHaveBeenCalledTimes(1);
  });

  it('servis yo`q (eski spec) — 409 avvalgidek', async () => {
    const { controller, lifecycle } = makeController(undefined);
    expect(
      await rpcError(controller.create(partnerCreate(), ctx)),
    ).toMatchObject({ code: ORDER_INTAKE_CLOSED });
    expect(lifecycle.create).not.toHaveBeenCalled();
  });
});

describe('«Kiruvchi posilkalar» manbalari — intake_cutoff_exempt (qop-1)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const sources = [
    { market_id: '500', orders_count: 12, market: { id: '500', name: 'Rizo' } },
    { market_id: '777', orders_count: 3, market: null },
  ];

  it('markSources — ozod market `true`, qolgani `false`, maydonlar saqlanadi', async () => {
    const { service } = makeService(okMarkets(['500']));
    await expect(service.markSources(sources)).resolves.toEqual([
      { ...sources[0], intake_cutoff_exempt: true },
      { ...sources[1], intake_cutoff_exempt: false },
    ]);
  });

  it('⭐ markSources — integration-service xatosi — hammasi `false` (fail closed)', async () => {
    const { service } = makeService(() => throwError(() => new Error('down')));
    const marked = await service.markSources(sources);
    expect(marked.map((row) => row.intake_cutoff_exempt)).toEqual([
      false,
      false,
    ]);
  });

  it('markSources — bo`sh ro`yxat — integration so`ralmaydi', async () => {
    const { service, integration } = makeService();
    await expect(service.markSources([])).resolves.toEqual([]);
    expect(integration.send).not.toHaveBeenCalled();
  });

  function makeSourcesController(
    exemption: Partial<PartnerIntakeExemptionService> | undefined,
  ) {
    const orderService = {
      findExternalSourcesEnriched: jest.fn(() => Promise.resolve(sources)),
    };
    const controller = new OrderServiceController(
      stub({ ack: jest.fn(), nack: jest.fn(), nackForError: jest.fn() }),
      stub(orderService),
      stub({}),
      stub({}),
      stub({}),
      stub({}),
      stub({}),
      stub({}),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      exemption ? stub(exemption) : undefined,
    );
    return { controller, orderService };
  }

  it('⭐ order.find_external_sources — har manbaga belgi qo`shiladi (ekran tugmani ochadi)', async () => {
    const exemption = new PartnerIntakeExemptionService(
      stub({ find: jest.fn() }),
      stub({ send: jest.fn(okMarkets(['500'])) }),
    );
    const { controller, orderService } = makeSourcesController(exemption);
    const res = (await controller.findExternalSources(
      { branch_id: '3' },
      ctx,
    )) as Array<Record<string, unknown>>;
    expect(orderService.findExternalSourcesEnriched).toHaveBeenCalledWith('3');
    expect(res.map((row) => [row.market_id, row.intake_cutoff_exempt])).toEqual(
      [
        ['500', true],
        ['777', false],
      ],
    );
  });

  it('servis yo`q (eski spec) — ro`yxat o`zgarishsiz', async () => {
    const { controller } = makeSourcesController(undefined);
    await expect(controller.findExternalSources({}, ctx)).resolves.toEqual(
      sources,
    );
  });
});
