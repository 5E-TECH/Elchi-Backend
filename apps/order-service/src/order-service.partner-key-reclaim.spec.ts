import { IdempotencyService } from '@app/common';
import { RpcException, type RmqContext } from '@nestjs/microservices';
import { QueryFailedError, type Repository } from 'typeorm';
import { OrderServiceController } from './order-service.controller';

/**
 * E1 / E2 (Rizo qop auditi, 2026-12-09) — hamkor kalitlari bir marta yiqilgan
 * urinishdan keyin ABADIY qotib qolmasligi.
 *
 * HAQIQIY `executeIdempotent` + HAQIQIY `IdempotencyService` ishlaydi; faqat
 * TypeORM repo xotiradagi jadval bilan almashtirilgan (insert unique buzilishi,
 * himoyalangan UPDATE — Postgres xatti-harakati bilan bir xil).
 *
 *  - E1: `order.create` + `partner:<pid>:<ext>` — yiqilgan urinish qayta
 *    bajariladi; muvaffaqiyatli kalit takrori yangi buyurtma YARATMAYDI;
 *    commit bo'lib keyin yiqilgan (yetim) buyurtma qaytariladi.
 *  - E2: `order.cancel` + `partner-cancel:<pid>:<order>:v<ms>` — 400 dan
 *    keyin qayta urinish ishlaydi; rollbackdan keyingi (yangi versiya)
 *    bekor qilish eski «bekor qilindi» javobini OLMAYDI.
 */

type Row = Record<string, unknown> & { key: string; status: string };

function uniqueViolation(): QueryFailedError {
  const err = new QueryFailedError('insert', [], new Error('dup') as never);
  (err as QueryFailedError & { code?: string }).code = '23505';
  return err;
}

/** `idempotency_keys` jadvalining xotiradagi nusxasi. */
function memoryRepo() {
  const rows = new Map<string, Row>();
  const matches = (row: Row, cond: Record<string, unknown>) =>
    Object.entries(cond).every(([k, v]) => row[k] === v);
  const repo = {
    rows,
    insert: jest.fn((values: Row) => {
      if (rows.has(values.key)) return Promise.reject(uniqueViolation());
      rows.set(values.key, {
        response: null,
        error: null,
        completed_at: null,
        created_at: new Date(),
        ...values,
      });
      return Promise.resolve(undefined);
    }),
    findOne: jest.fn(({ where }: { where: { key: string } }) =>
      Promise.resolve(rows.has(where.key) ? { ...rows.get(where.key) } : null),
    ),
    update: jest.fn(
      (cond: Record<string, unknown>, values: Record<string, unknown>) => {
        const row = rows.get(String(cond.key));
        if (!row || !matches(row, cond))
          return Promise.resolve({ affected: 0 });
        Object.assign(row, values);
        return Promise.resolve({ affected: 1 });
      },
    ),
    // `reclaimFinished` / stale-lease: `update().set().where().andWhere()…`
    createQueryBuilder: () => {
      let values: Record<string, unknown> = {};
      const params: Record<string, unknown> = {};
      const builder = {
        update: () => builder,
        set: (v: Record<string, unknown>) => {
          values = v;
          return builder;
        },
        where: (_sql: string, p?: Record<string, unknown>) => {
          Object.assign(params, p ?? {});
          return builder;
        },
        andWhere: (_sql: string, p?: Record<string, unknown>) => {
          Object.assign(params, p ?? {});
          return builder;
        },
        execute: () => {
          const row = rows.get(String(params.key));
          if (!row || (params.status && row.status !== params.status)) {
            return Promise.resolve({ affected: 0 });
          }
          for (const [k, v] of Object.entries(values)) {
            // Xom SQL qiymatlari: `now()` / `NULL`.
            row[k] =
              typeof v === 'function'
                ? k === 'created_at'
                  ? new Date()
                  : null
                : v;
          }
          return Promise.resolve({ affected: 1 });
        },
      };
      return builder;
    },
  };
  return repo;
}

const stub = <T>(value: unknown): T => value as T;
const ctx = stub<RmqContext>({ getMessage: () => ({ properties: {} }) });

const ORDER = { id: '9001', status: 'new', external_id: 'RZ-1001' };

function setup() {
  const repo = memoryRepo();
  const idempotency = new IdempotencyService(stub<Repository<never>>(repo));
  const rmqService = {
    ack: jest.fn(),
    nack: jest.fn(),
    nackForError: jest.fn(),
  };
  const lifecycle = {
    create: jest.fn(),
    findById: jest.fn().mockResolvedValue(ORDER),
    findActivePartnerOrderId: jest.fn().mockResolvedValue(null),
    cancelOrder: jest.fn(),
  };
  const controller = new OrderServiceController(
    stub(rmqService),
    stub({}),
    stub({}),
    stub({}),
    stub({}),
    stub(lifecycle),
    idempotency,
    stub({ resolve: jest.fn() }),
  );
  return { controller, lifecycle, repo, idempotency };
}

const PARTNER_DTO = {
  market_id: '500',
  customer_id: '77',
  district_id: '10',
  total_price: 30000,
  source: 'external',
  external_id: 'RZ-1001',
};
const PARTNER_REQUESTER = { id: 'partner:7', roles: ['superadmin'] };

const createVia = (
  controller: OrderServiceController,
  requestId: string,
): Promise<unknown> =>
  controller.create(
    {
      dto: PARTNER_DTO as never,
      requester: PARTNER_REQUESTER,
      request_id: requestId,
    },
    ctx,
  );

const badRequest = () =>
  new RpcException({ statusCode: 400, message: 'district_id noto‘g‘ri' });

describe('E1 — hamkor posilkasi yaratish kaliti (`partner:`)', () => {
  it('⭐ birinchi urinish yiqiladi → ikkinchi urinish buyurtmani YARATADI (502 da qotmaydi)', async () => {
    const { controller, lifecycle, repo } = setup();
    lifecycle.create
      .mockRejectedValueOnce(badRequest())
      .mockResolvedValueOnce(ORDER);

    await expect(createVia(controller, 'partner:7:RZ-1001')).rejects.toEqual(
      badRequest(),
    );
    expect(repo.rows.get('order.create:partner:7:RZ-1001')?.status).toBe(
      'failed',
    );

    await expect(createVia(controller, 'partner:7:RZ-1001')).resolves.toEqual(
      ORDER,
    );
    expect(lifecycle.create).toHaveBeenCalledTimes(2);
    expect(repo.rows.get('order.create:partner:7:RZ-1001')?.status).toBe(
      'completed',
    );
  });

  it('timeout kabi oddiy xato ham kalitni zaharlamaydi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.create
      .mockRejectedValueOnce(new Error('identity timeout'))
      .mockResolvedValueOnce(ORDER);

    await expect(createVia(controller, 'partner:7:RZ-1001')).rejects.toThrow(
      'identity timeout',
    );
    await expect(createVia(controller, 'partner:7:RZ-1001')).resolves.toEqual(
      ORDER,
    );
  });

  it('⭐ muvaffaqiyatli kalit takrorlansa yangi buyurtma YARATILMAYDI — keshdagi javob', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.create.mockResolvedValue(ORDER);

    const first = await createVia(controller, 'partner:7:RZ-1001');
    const second = await createVia(controller, 'partner:7:RZ-1001');

    expect(first).toEqual(ORDER);
    expect(second).toEqual(ORDER);
    expect(lifecycle.create).toHaveBeenCalledTimes(1);
  });

  it('⭐ commit bo`lib KEYIN yiqilgan urinish: qayta urinish yetim buyurtmani qaytaradi, ikkinchisi yaratilmaydi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.create.mockRejectedValueOnce(new Error('connection reset'));
    lifecycle.findActivePartnerOrderId
      .mockResolvedValueOnce(null) // 1-urinish: hali buyurtma yo'q
      .mockResolvedValueOnce('9001'); // 2-urinish: 1-urinish commit qilgan

    await expect(createVia(controller, 'partner:7:RZ-1001')).rejects.toThrow(
      'connection reset',
    );
    await expect(createVia(controller, 'partner:7:RZ-1001')).resolves.toEqual(
      ORDER,
    );

    expect(lifecycle.create).toHaveBeenCalledTimes(1);
    expect(lifecycle.findActivePartnerOrderId).toHaveBeenLastCalledWith(
      '500',
      'RZ-1001',
    );
    expect(lifecycle.findById).toHaveBeenCalledWith('9001');
  });

  it('yopilgan bog`lanishdan keyingi kalit (`…:after-ref-N`) ham qayta egallanadi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.create
      .mockRejectedValueOnce(badRequest())
      .mockResolvedValueOnce(ORDER);
    const key = 'partner:7:RZ-1001:after-ref-12';

    await expect(createVia(controller, key)).rejects.toEqual(badRequest());
    await expect(createVia(controller, key)).resolves.toEqual(ORDER);
  });

  it('hamkor bo`lmagan tasodifiy kalit (UUID) — xatti-harakat o`zgarmagan: yiqilgan kalit qayta egallanmaydi, yetim-qidiruv yo`q', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.create
      .mockRejectedValueOnce(badRequest())
      .mockResolvedValueOnce(ORDER);
    const key = '3f1c2b1e-9a55-4d8e-8c1b-2f7a9c0d1e2f';

    await expect(createVia(controller, key)).rejects.toEqual(badRequest());
    await expect(createVia(controller, key)).rejects.toBeInstanceOf(
      RpcException,
    );
    expect(lifecycle.create).toHaveBeenCalledTimes(1);
    expect(lifecycle.findActivePartnerOrderId).not.toHaveBeenCalled();
  });

  it.each([['xpartner:7:RZ-1001'], ['partner:abc:RZ-1001'], ['partner:7:']])(
    '%s — hamkor kaliti deb tanilmaydi',
    async (key) => {
      const { controller, lifecycle, idempotency } = setup();
      const acquire = jest.spyOn(idempotency, 'tryAcquire');
      lifecycle.create.mockResolvedValue(ORDER);

      await createVia(controller, key);

      expect(acquire.mock.calls[0][3]).toBeUndefined();
      expect(lifecycle.findActivePartnerOrderId).not.toHaveBeenCalled();
    },
  );
});

describe('E2 — hamkor bekor qilish kaliti (`partner-cancel:`)', () => {
  const cancelVia = (controller: OrderServiceController, requestId: string) =>
    controller.cancel(
      {
        id: '9001',
        dto: { comment: 'Partner tomonidan bekor qilindi' },
        requester: PARTNER_REQUESTER,
        request_id: requestId,
      },
      ctx,
    );
  const CANCELLED = { id: '9001', status: 'cancelled' };

  it('⭐ birinchi bekor qilish 400 oldi → keyingi urinish QAYTA bajariladi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.cancelOrder
      .mockRejectedValueOnce(badRequest())
      .mockResolvedValueOnce(CANCELLED);
    const key = 'partner-cancel:7:9001:v1733700000000';

    await expect(cancelVia(controller, key)).rejects.toEqual(badRequest());
    await expect(cancelVia(controller, key)).resolves.toEqual(CANCELLED);
    expect(lifecycle.cancelOrder).toHaveBeenCalledTimes(2);
    // Moliya dedup davri request_id dan olinadi — u uzatiladi.
    expect(lifecycle.cancelOrder).toHaveBeenLastCalledWith(
      PARTNER_REQUESTER,
      '9001',
      { comment: 'Partner tomonidan bekor qilindi' },
      key,
    );
  });

  it('versiyasiz eski kalit shakli ham qayta egallanadi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.cancelOrder
      .mockRejectedValueOnce(badRequest())
      .mockResolvedValueOnce(CANCELLED);

    await expect(
      cancelVia(controller, 'partner-cancel:7:9001'),
    ).rejects.toEqual(badRequest());
    await expect(
      cancelVia(controller, 'partner-cancel:7:9001'),
    ).resolves.toEqual(CANCELLED);
  });

  it('⭐ ayni versiyaning takrori — keshdan, bekor qilish IKKINCHI marta bajarilmaydi', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.cancelOrder.mockResolvedValue(CANCELLED);
    const key = 'partner-cancel:7:9001:v1733700000000';

    await cancelVia(controller, key);
    await expect(cancelVia(controller, key)).resolves.toEqual(CANCELLED);
    expect(lifecycle.cancelOrder).toHaveBeenCalledTimes(1);
  });

  it('⭐ rollbackdan keyin (yangi versiya) bekor qilish HAQIQATAN bajariladi — yolg`on 200 yo`q', async () => {
    const { controller, lifecycle } = setup();
    lifecycle.cancelOrder.mockResolvedValue(CANCELLED);

    await cancelVia(controller, 'partner-cancel:7:9001:v1733700000000');
    // buyurtma rollback bilan `waiting` ga qaytdi → updatedAt o'zgardi
    await cancelVia(controller, 'partner-cancel:7:9001:v1733700099999');

    expect(lifecycle.cancelOrder).toHaveBeenCalledTimes(2);
  });
});
