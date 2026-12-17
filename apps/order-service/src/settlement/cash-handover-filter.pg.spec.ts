/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Order_status, SettlementStatus } from '@app/common';
import { OrderServiceService } from '../order-service.service';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from '../entities/order-settlement-branch-market-carry.entity';
import { HandoverStatusService } from './handover-status.service';
import {
  cashHandoverGroupOf,
  type CashHandoverFilter,
} from './cash-handover-filter';

/**
 * «PUL HOLATI» FILTRI (GET /orders `cash_handover`) — HAQIQIY Postgres'da.
 *
 * Asosiy talab: filtr ro'yxatdagi belgi bilan HECH QACHON ajralmaydi. Har
 * ko'ruvchi (kuryer, menejer, superadmin) uchun: (1) filtr natijasi
 * kutilgan to'plam; (2) har buyurtma uchun `order.handover.status` dan FE
 * `cashHandoverBadge` qoidasi bilan tanlangan bosqich → guruh == filtr
 * guruhi; (3) tab soni (`statusCounts`) == ro'yxat `total`.
 *
 * Ishga tushirish: ORDER_ROLLBACK_RULES_PG_TEST_URI=postgres://...@localhost/<db>
 */
const uri =
  process.env.ORDER_ROLLBACK_RULES_PG_TEST_URI ??
  process.env.ORDER_SETTLEMENT_PG_TEST_URI;
const describePg = uri ? describe : describe.skip;

const HQ = '1';
const BRANCH = '15';
const OTHER_BRANCH = '16';
const COURIER = '301';
const HQ_COURIER = '302';
const OTHER_COURIER = '303';

type Group = 'open' | 'partial' | 'handed';

/** FE `cashHandoverBadge` (src/entities/orders/handover.ts) — bosqich tanlovi. */
function badgeStage(handover: any, role: 'courier' | 'staff'): string | null {
  if (!handover) return null;
  const { courier, branch } = handover;
  if (role === 'courier') return courier ? courier.stage : null;
  if (branch) {
    if (branch.stage === 'at_courier') {
      return courier ? courier.stage : 'at_courier';
    }
    return branch.stage;
  }
  return courier ? courier.stage : null;
}

describePg('«Pul holati» filtri ≡ belgi (pg)', () => {
  const suffix = randomUUID().replace(/-/g, '').slice(0, 8);
  const orderSchema = `spec_cash_order_${suffix}`;
  const extraSchemas = [`branch_schema`, `logistics_schema`];
  let admin: DataSource;
  let db: DataSource;
  let service: OrderServiceService;
  let handover: HandoverStatusService;
  const createdExtra: string[] = [];
  /** Harf → buyurtma id. */
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: uri });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${orderSchema}"`);
    for (const schema of extraSchemas) {
      const [{ exists }] = await admin.query(
        `SELECT EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = $1) AS exists`,
        [schema],
      );
      if (!exists) {
        await admin.query(`CREATE SCHEMA "${schema}"`);
        createdExtra.push(schema);
      }
    }
    db = new DataSource({
      type: 'postgres',
      url: uri,
      schema: orderSchema,
      entities: [
        Order,
        OrderItem,
        OrderTracking,
        OrderCustodyEvent,
        Branch,
        OrderSettlement,
        OrderSettlementCarry,
        OrderSettlementBranchMarketCarry,
      ],
      synchronize: false,
    });
    await db.initialize();
    await db.synchronize();

    handover = new HandoverStatusService(db, {
      getHqBranchId: jest.fn().mockResolvedValue(HQ),
    } as never);
    const none = {} as never;
    service = new OrderServiceService(
      db,
      db.getRepository(Order),
      db.getRepository(OrderItem),
      db.getRepository(OrderTracking),
      db.getRepository(OrderCustodyEvent),
      db.getRepository(OrderSettlement),
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      undefined,
      handover,
    );

    // [harf, kuryer, filial, holat, kuryer summasi, filial summasi]
    const seed: Array<
      [string, string | null, string | null, SettlementStatus, number, number]
    > = [
      // Kuryer 301 (filial 15) ochiq qatorlari FIFO tartibida; qoldiq 150 000:
      // A — to'liq qoplangan, B — qisman (50/100), J — 0 (pul yo'q), C — ochiq.
      ['A', COURIER, BRANCH, SettlementStatus.PENDING, 100_000, 90_000],
      ['B', COURIER, BRANCH, SettlementStatus.PENDING, 100_000, 90_000],
      ['J', COURIER, BRANCH, SettlementStatus.PENDING, 0, 0],
      ['C', COURIER, BRANCH, SettlementStatus.PENDING, 100_000, 90_000],
      // Kuryer filialga topshirgan, filial HQ'ga hali yo'q (filial qoldig'i 0).
      ['D', COURIER, BRANCH, SettlementStatus.COURIER_SETTLED, 80_000, 70_000],
      ['E', COURIER, BRANCH, SettlementStatus.COURIER_SETTLED, 80_000, 70_000],
      // HQ'ga topshirilgan / market to'langan.
      ['F', COURIER, BRANCH, SettlementStatus.BRANCH_SETTLED, 90_000, 80_000],
      ['G', COURIER, BRANCH, SettlementStatus.MARKET_SETTLED, 90_000, 80_000],
      // HQ kuryeri (filialsiz qator).
      ['H', HQ_COURIER, null, SettlementStatus.PENDING, 50_000, 0],
      ['I', HQ_COURIER, null, SettlementStatus.BRANCH_SETTLED, 50_000, 0],
      // Boshqa filial.
      [
        'K',
        OTHER_COURIER,
        OTHER_BRANCH,
        SettlementStatus.PENDING,
        70_000,
        60_000,
      ],
    ];
    let minute = 0;
    for (const [
      letter,
      courier,
      branch,
      status,
      courierAmount,
      branchAmount,
    ] of seed) {
      // Sotgan kuryer va filial buyurtmada ham (ro'yxat doirasi shulardan).
      const [order] = await db.query(
        `INSERT INTO "${orderSchema}".orders (market_id, customer_id, status, courier_id, branch_id)
         VALUES (501, 2, $1, $2, $3) RETURNING id`,
        [
          status === SettlementStatus.MARKET_SETTLED
            ? Order_status.PAID
            : Order_status.SOLD,
          courier,
          branch ?? HQ,
        ],
      );
      ids[letter] = String(order.id);
      minute += 1;
      await db.query(
        `INSERT INTO "${orderSchema}".order_settlement
           (order_id, kind, courier_id, branch_id, market_id, courier_amount,
            branch_amount, market_amount, status, "createdAt")
         VALUES ($1, 'sale', $2, $3, 501, $4, $5, 0, $6,
                 TIMESTAMPTZ '2026-12-01 10:00:00+05' + ($7 || ' minutes')::interval)`,
        [
          order.id,
          courier,
          branch,
          courierAmount,
          branchAmount,
          status,
          minute,
        ],
      );
    }
    // Sotilmagan buyurtma — hech qaysi guruhda emas.
    const [plain] = await db.query(
      `INSERT INTO "${orderSchema}".orders (market_id, customer_id, status)
       VALUES (501, 2, $1) RETURNING id`,
      [Order_status.WAITING],
    );
    ids.W = String(plain.id);
    await db.query(
      `INSERT INTO "${orderSchema}".order_settlement_carry (level, party_id, branch_id, amount)
       VALUES ('courier_to_branch', $1, $2, 150000)`,
      [COURIER, BRANCH],
    );
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${orderSchema}" CASCADE`);
      for (const schema of createdExtra) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      await admin.destroy();
    }
  });

  const letters = (orderIds: string[]) =>
    orderIds
      .map((id) => Object.keys(ids).find((key) => ids[key] === id) ?? `?${id}`)
      .sort();

  const viewers: Array<{
    name: string;
    viewer: CashHandoverFilter['viewer'];
    requester: Record<string, unknown>;
    badgeRole: 'courier' | 'staff';
    scope: Record<string, unknown>;
    expected: Record<Group, string[]>;
  }> = [
    {
      name: 'kuryer 301',
      viewer: { role: 'courier', id: COURIER },
      requester: { id: COURIER, roles: ['courier'] },
      badgeRole: 'courier',
      scope: { courier_ids: [COURIER] },
      expected: {
        open: ['C'],
        partial: ['A', 'B'],
        handed: ['D', 'E', 'F', 'G'],
      },
    },
    {
      name: 'menejer (filial 15)',
      viewer: { role: 'manager', branch_id: BRANCH },
      requester: { id: '900', roles: ['manager'], branch_id: BRANCH },
      badgeRole: 'staff',
      scope: { branch_id: BRANCH },
      expected: {
        open: ['C', 'D', 'E'],
        partial: ['A', 'B'],
        handed: ['F', 'G'],
      },
    },
    {
      name: 'superadmin',
      viewer: { role: 'admin' },
      requester: { id: '1', roles: ['superadmin'] },
      badgeRole: 'staff',
      scope: {},
      expected: {
        open: ['C', 'D', 'E', 'H', 'K'],
        partial: ['A', 'B'],
        handed: ['F', 'G', 'I'],
      },
    },
  ];

  it.each(viewers)(
    '⭐ $name: filtr to‘plamlari, belgi bilan bir xil, tab soni = total',
    async ({ viewer, requester, badgeRole, scope, expected }) => {
      const all = Object.values(ids);
      const statuses = await handover.statusForOrders({
        order_ids: all,
        requester: requester,
      });
      const badgeGroup = new Map<string, Group | null>();
      for (const item of (statuses as any).data.items) {
        badgeGroup.set(
          String(item.order_id),
          cashHandoverGroupOf(badgeStage(item.handover, badgeRole)),
        );
      }

      for (const stage of ['open', 'partial', 'handed'] as Group[]) {
        const query = {
          ...scope,
          cash_handover: { stage, viewer },
          page: 1,
          limit: 100,
        };
        const list = await service.findAll(query);
        const listIds = (list as any).data.map((row: Order) => String(row.id));
        expect(letters(listIds)).toEqual(expected[stage]);
        expect((list as any).total).toBe(expected[stage].length);

        // Belgi: shu ko'ruvchi doirasidagi buyurtmalardan aynan shu guruhdagilar.
        const fromBadge = all.filter((id) => badgeGroup.get(id) === stage);
        expect(letters(fromBadge)).toEqual(expected[stage]);

        const counts = await service.statusCounts({ query: query });
        expect(counts.total).toBe(expected[stage].length);
      }
    },
  );

  it('noto‘g‘ri / doirasiz filtr — hech narsa (fail-closed)', async () => {
    for (const cash_handover of [
      { stage: 'paid', viewer: { role: 'admin' } },
      { stage: 'open', viewer: { role: 'courier' } },
      { stage: 'open', viewer: { role: 'manager', branch_id: 'x' } },
      { stage: 'handed', viewer: { role: 'market', id: '501' } },
    ]) {
      const list = await service.findAll({
        cash_handover,
        page: 1,
        limit: 100,
      } as never);
      expect((list as any).total).toBe(0);
    }
  });

  it('filtrsiz — avvalgidek (12 ta)', async () => {
    const list = await service.findAll({ page: 1, limit: 100 });
    expect((list as any).total).toBe(12);
  });
});
