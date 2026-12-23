import { RpcException } from '@nestjs/microservices';
import type { DataSource, EntityManager } from 'typeorm';
import { CityStatus } from '@app/common';
import { CityOrder } from '../entities/city-order.entity';
import { CityOrderStatusLog } from '../entities/city-order-status-log.entity';
import {
  CityOrderTransitionService,
  type CityTransitionCommand,
} from './city-order-transition.service';

/**
 * Elchi Tezkor (BE-02 PR-A) — `CityOrderTransitionService`: versiya
 * to'qnashuvi (409), jurnal qatori shu tranzaksiyada, ruxsatsiz o'tish 409,
 * majburiy kirish 400. Haqiqiy SQL — `city-order-model.migration.pg.spec.ts`.
 */

interface Row {
  city_status: string;
  version: number;
  closed_at: Date | null;
}
interface LogRow {
  params: unknown[];
}

function world(initial: Record<string, Row> = {}) {
  const orders = new Map<string, Row>(
    Object.entries(initial).map(([id, row]) => [id, { ...row }]),
  );
  const logs: LogRow[] = [];
  /** UPDATE dan oldin parallel yozuvni taqlid qilish. */
  let beforeUpdate: (() => void) | null = null;
  let transactions = 0;

  const metadata = (entity: unknown) => ({
    tablePath:
      entity === CityOrder
        ? 'order_schema.city_order'
        : entity === CityOrderStatusLog
          ? 'order_schema.city_order_status_log'
          : 'unknown',
  });

  const answer = (sql: string, params: unknown[]): unknown => {
    if (sql.includes('SELECT city_status, version')) {
      expect(sql).toContain('"order_schema"."city_order"');
      const row = orders.get(String(params[0]));
      return row
        ? [{ city_status: row.city_status, version: String(row.version) }]
        : [];
    }
    if (sql.trim().startsWith('UPDATE')) {
      expect(sql).toContain('version = version + 1');
      expect(sql).toContain('WHERE order_id = $3 AND version = $4');
      beforeUpdate?.();
      beforeUpdate = null;
      const [to, closing, id, expected] = params as [
        string,
        boolean,
        string,
        number,
      ];
      const row = orders.get(id);
      if (!row || row.version !== expected) return [[], 0];
      row.city_status = to;
      row.version += 1;
      row.closed_at = closing ? new Date('2026-12-23T10:00:00Z') : null;
      return [[{ version: row.version, closed_at: row.closed_at }], 1];
    }
    if (sql.includes('INSERT INTO "order_schema"."city_order_status_log"')) {
      logs.push({ params });
      return [];
    }
    throw new Error(`kutilmagan SQL: ${sql}`);
  };
  const query = jest.fn((sql: string, params: unknown[] = []) => {
    try {
      return Promise.resolve(answer(sql, params));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  });

  const manager = {
    query,
    connection: { getMetadata: metadata },
  } as unknown as EntityManager;
  const dataSource = {
    transaction: jest.fn(
      async (fn: (tx: EntityManager) => Promise<unknown>) => {
        transactions += 1;
        return fn(manager);
      },
    ),
  } as unknown as DataSource;

  return {
    orders,
    logs,
    query,
    manager,
    service: new CityOrderTransitionService(dataSource),
    get transactions() {
      return transactions;
    },
    raceBeforeUpdate(fn: () => void) {
      beforeUpdate = fn;
    },
  };
}

async function rpcError(
  promise: Promise<unknown>,
): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('xato kutilgan edi');
}

const courier = { id: '77', role: 'courier' as const };
const gps = { lat: 41.311081, lng: 69.240562, accuracyM: 12.4 };

const cmd = (over: Partial<CityTransitionCommand>): CityTransitionCommand => ({
  orderId: '1001',
  to: CityStatus.AT_PICKUP,
  expectedVersion: 4,
  actor: courier,
  gps,
  ...over,
});

describe('CityOrderTransitionService.apply', () => {
  it('o‘tish: status, version + 1, jurnal qatori bitta tranzaksiyada', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    const result = await w.service.apply(
      cmd({ requestId: 'req-1', deviceTime: new Date('2026-12-23T09:59:00Z') }),
    );

    expect(result).toEqual({
      order_id: '1001',
      transition_id: 'T-06',
      from_status: 'assigned',
      to_status: 'at_pickup',
      version: 5,
      closed_at: null,
      order_status_effect: null,
    });
    expect(w.transactions).toBe(1);
    expect(w.orders.get('1001')).toEqual(
      expect.objectContaining({ city_status: 'at_pickup', version: 5 }),
    );
    expect(w.logs).toHaveLength(1);
    const [
      orderId,
      transitionId,
      from,
      to,
      version,
      actorId,
      actorRole,
      reason,
      comment,
      lat,
      lng,
      accuracy,
      deviceTime,
      requestId,
      meta,
    ] = w.logs[0].params;
    expect([orderId, transitionId, from, to, version]).toEqual([
      '1001',
      'T-06',
      'assigned',
      'at_pickup',
      5,
    ]);
    expect([actorId, actorRole, reason, comment]).toEqual([
      '77',
      'courier',
      null,
      null,
    ]);
    expect([lat, lng, accuracy]).toEqual([41.311081, 69.240562, 12]);
    expect(deviceTime).toEqual(new Date('2026-12-23T09:59:00Z'));
    expect(requestId).toBe('req-1');
    expect(meta).toBe('{}');
  });

  it('chaqiruvchining tranzaksiyasi berilsa — yangisi ochilmaydi', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    await w.service.apply(cmd({}), w.manager);
    expect(w.transactions).toBe(0);
    expect(w.logs).toHaveLength(1);
  });

  it('versiya mos emas → 409 CITY_ORDER_VERSION_CONFLICT, hech narsa yozilmaydi', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 5, closed_at: null },
    });
    const error = await rpcError(w.service.apply(cmd({ expectedVersion: 4 })));
    expect(error).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'CITY_ORDER_VERSION_CONFLICT',
        current_version: 5,
        city_status: 'assigned',
      }),
    );
    expect(w.logs).toHaveLength(0);
    expect(
      w.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE')),
    ).toBe(false);
  });

  it('parallel yozuv o‘qish va UPDATE orasida → 409, jurnal yozilmaydi', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    w.raceBeforeUpdate(() => {
      const row = w.orders.get('1001')!;
      row.city_status = 'searching';
      row.version = 5;
    });
    const error = await rpcError(w.service.apply(cmd({})));
    expect(error).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'CITY_ORDER_VERSION_CONFLICT',
        current_version: 5,
        city_status: 'searching',
      }),
    );
    expect(w.logs).toHaveLength(0);
  });

  it('jadvalda yo‘q o‘tish → 409 CITY_STATUS_TRANSITION_NOT_ALLOWED', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    const error = await rpcError(
      w.service.apply(cmd({ to: CityStatus.DELIVERED })),
    );
    expect(error).toEqual(
      expect.objectContaining({
        statusCode: 409,
        code: 'CITY_STATUS_TRANSITION_NOT_ALLOWED',
        from_status: 'assigned',
        to_status: 'delivered',
      }),
    );
    expect(w.logs).toHaveLength(0);
  });

  it('o‘tish bor, aktor emas (do‘kon T-11 ni qila olmaydi) → 409', async () => {
    const w = world({
      '1001': { city_status: 'at_pickup', version: 7, closed_at: null },
    });
    const error = await rpcError(
      w.service.apply(
        cmd({
          to: CityStatus.PICKED_UP,
          expectedVersion: 7,
          actor: { id: '5', role: 'market' },
        }),
      ),
    );
    expect(error.code).toBe('CITY_STATUS_TRANSITION_NOT_ALLOWED');
  });

  it('terminal status → closed_at qo‘yiladi; T-26 → closed_at olib tashlanadi', async () => {
    const w = world({
      '1001': { city_status: 'at_dropoff', version: 9, closed_at: null },
    });
    const delivered = await w.service.apply(
      cmd({ to: CityStatus.DELIVERED, expectedVersion: 9 }),
    );
    expect(delivered.closed_at).toEqual(new Date('2026-12-23T10:00:00Z'));
    expect(delivered.order_status_effect).toBe('sell');
    expect(
      w.query.mock.calls.find(([sql]) => String(sql).includes('UPDATE'))![1],
    ).toEqual(['delivered', true, '1001', 9]);

    const rollback = await w.service.apply(
      cmd({
        to: CityStatus.AT_DROPOFF,
        expectedVersion: 10,
        actor: { id: '3', role: 'finance' },
        reasonCode: 'wrong_delivery',
        gps: null,
      }),
    );
    expect(rollback).toEqual(
      expect.objectContaining({
        transition_id: 'T-26',
        version: 11,
        closed_at: null,
        order_status_effect: 'rollback_waiting',
      }),
    );
    expect(w.logs.map((log) => log.params[4])).toEqual([10, 11]);
  });

  it('sabab majburiy (T-05) → 400 CITY_TRANSITION_INPUT_REQUIRED', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    const error = await rpcError(
      w.service.apply(
        cmd({
          to: CityStatus.SEARCHING,
          actor: { id: '9', role: 'dispatcher' },
          reasonCode: '  ',
        }),
      ),
    );
    expect(error).toEqual(
      expect.objectContaining({
        statusCode: 400,
        code: 'CITY_TRANSITION_INPUT_REQUIRED',
        field: 'reason_code',
      }),
    );
    expect(w.logs).toHaveLength(0);
  });

  it('GPS kuryerga majburiy, dispetcherga emas (T-06)', async () => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    const error = await rpcError(w.service.apply(cmd({ gps: null })));
    expect(error).toEqual(
      expect.objectContaining({ statusCode: 400, field: 'gps' }),
    );

    const ok = await w.service.apply(
      cmd({ gps: null, actor: { id: '9', role: 'dispatcher' } }),
    );
    expect(ok.transition_id).toBe('T-06');
    expect(w.logs[0].params.slice(9, 12)).toEqual([null, null, null]);
  });

  it('in_storage → lost: tizim T-24, aniq id bilan T-25', async () => {
    const w = world({
      '1': { city_status: 'in_storage', version: 2, closed_at: null },
      '2': { city_status: 'in_storage', version: 2, closed_at: null },
    });
    const system = { id: null, role: 'system' as const };
    const t24 = await w.service.apply({
      orderId: '1',
      to: CityStatus.LOST,
      expectedVersion: 2,
      actor: system,
    });
    expect(t24.transition_id).toBe('T-24');
    const t25 = await w.service.apply({
      orderId: '2',
      to: CityStatus.LOST,
      expectedVersion: 2,
      actor: system,
      transitionId: 'T-25',
      reasonCode: 'gps_silence',
    });
    expect(t25.transition_id).toBe('T-25');
    expect(w.logs.map((log) => [log.params[1], log.params[5]])).toEqual([
      ['T-24', null],
      ['T-25', null],
    ]);
  });

  it('T-13 (kuryer almashishi) — picked_up → picked_up, versiya oshadi', async () => {
    const w = world({
      '1001': { city_status: 'picked_up', version: 6, closed_at: null },
    });
    const result = await w.service.apply(
      cmd({
        to: CityStatus.PICKED_UP,
        expectedVersion: 6,
        actor: { id: '9', role: 'senior_dispatcher' },
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({ transition_id: 'T-13', version: 7 }),
    );
  });

  it('buyurtma yo‘q → 404 CITY_ORDER_NOT_FOUND', async () => {
    const w = world();
    const error = await rpcError(w.service.apply(cmd({})));
    expect(error).toEqual(
      expect.objectContaining({
        statusCode: 404,
        code: 'CITY_ORDER_NOT_FOUND',
      }),
    );
  });

  it.each([
    [{ orderId: 'abc' }, 'order_id'],
    [{ expectedVersion: 0 }, 'expected_version'],
    [{ to: 'flying' as CityStatus }, 'status'],
    [{ actor: { id: '1', role: 'superadmin' as never } }, 'roli'],
    [{ actor: { id: null, role: 'courier' as const } }, 'id shart'],
    [{ gps: { lat: 91, lng: 69 } }, 'GPS'],
    [{ transitionId: 'T-99' as never }, 'transition_id'],
    [{ meta: [] as never }, 'meta'],
  ])('noto‘g‘ri kirish %j → 400, DB ga tegmaydi', async (over, text) => {
    const w = world({
      '1001': { city_status: 'assigned', version: 4, closed_at: null },
    });
    const error = await rpcError(w.service.apply(cmd(over)));
    expect(error.statusCode).toBe(400);
    expect(String(error.message)).toContain(text);
    expect(w.query).not.toHaveBeenCalled();
  });
});

describe('CityOrderTransitionService.logCreated', () => {
  it('T-01: from NULL, version 1', async () => {
    const w = world({
      '1001': { city_status: 'created', version: 1, closed_at: null },
    });
    const result = await w.service.logCreated(
      {
        orderId: '1001',
        actor: { id: '5', role: 'market' },
        meta: { via: 'cabinet' },
      },
      w.manager,
    );
    expect(result).toEqual(
      expect.objectContaining({
        transition_id: 'T-01',
        from_status: null,
        to_status: 'created',
        version: 1,
      }),
    );
    expect(w.logs[0].params.slice(0, 7)).toEqual([
      '1001',
      'T-01',
      null,
      'created',
      1,
      '5',
      'market',
    ]);
    expect(w.logs[0].params[14]).toBe('{"via":"cabinet"}');
  });

  it('allaqachon o‘tgan buyurtma → 409; kuryer T-01 ni yozolmaydi → 409', async () => {
    const w = world({
      '1001': { city_status: 'searching', version: 2, closed_at: null },
    });
    expect(
      (
        await rpcError(
          w.service.logCreated(
            { orderId: '1001', actor: { id: '5', role: 'market' } },
            w.manager,
          ),
        )
      ).code,
    ).toBe('CITY_ORDER_VERSION_CONFLICT');
    expect(
      (
        await rpcError(
          w.service.logCreated({ orderId: '1001', actor: courier }, w.manager),
        )
      ).code,
    ).toBe('CITY_STATUS_TRANSITION_NOT_ALLOWED');
    expect(w.logs).toHaveLength(0);
  });
});
