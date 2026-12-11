/* eslint-disable @typescript-eslint/no-unsafe-assignment */
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { OutboxEvent, SettlementStatus } from '@app/common';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from '../entities/order-settlement-branch-market-carry.entity';
import {
  branchToHqLeg,
  OrderSettlementService,
} from './order-settlement.service';
import {
  coverageIdentityHolds,
  simulateCarryCoverage,
  type HandoverLedgerRow,
} from './handover-coverage';

/**
 * «Topshirish» holati simulyatsiyasi ≡ HAQIQIY FIFO (`runFifoSettlement`).
 *
 * Har tasodifiy holatda: ochiq qatorlar (musbat, 0, manfiy kredit; aralash
 * vaqt), qoldiq (musbat / 0 / manfiy) va yangi to'lov L. Bashorat —
 * `simulateCarryCoverage(qatorlar, qoldiq + L)`: qaysi qatorlar yopiladi va
 * yangi qoldiq. Haqiqat — `advanceSettlement` (kuryer → filial, filial → bosh ofis).
 * Ikkalasi AYNAN mos bo'lishi shart — shunda «qisman topshirilgan» belgisi
 * daftar qiladigan ishning o'zi.
 */
const uri =
  process.env.ORDER_ROLLBACK_RULES_PG_TEST_URI ??
  process.env.ORDER_SETTLEMENT_PG_TEST_URI;
const describePg = uri ? describe : describe.skip;

type Row = Record<string, any>;

const HQ = '1';
const BRANCH = '15';
const COURIER = '301';
const MARKET = '501';

describePg('handover coverage ≡ haqiqiy FIFO (pg)', () => {
  const schema = `spec_handover_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;
  let settlement: OrderSettlementService;

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: uri });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = new DataSource({
      type: 'postgres',
      url: uri,
      schema,
      entities: [
        OrderSettlement,
        OrderSettlementCarry,
        OrderSettlementBranchMarketCarry,
        OutboxEvent,
      ],
      synchronize: true,
    });
    await db.initialize();
    const lookup = {
      getHqBranchId: jest.fn().mockResolvedValue(HQ),
    };
    settlement = new OrderSettlementService(
      db,
      db.getRepository(OrderSettlement),
      {} as never,
      lookup as never,
    );
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  const reset = () =>
    db.query(
      `TRUNCATE "${schema}".order_settlement, "${schema}".order_settlement_carry,
        "${schema}".order_settlement_branch_market_carry, "${schema}".outbox_events
        RESTART IDENTITY CASCADE`,
    );

  let seed = 20261207;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const money = (max: number) => Math.round(rand() * max * 100) / 100;
  const randomLeg = () => {
    const kind = rand();
    if (kind < 0.12) return 0;
    if (kind < 0.3) return -money(60000);
    return money(400000);
  };

  const insertRow = async (row: Row) => {
    const keys = Object.keys(row);
    const [inserted] = await db.query(
      `INSERT INTO "${schema}".order_settlement (${keys.map((k) => `"${k}"`).join(', ')})
       VALUES (${keys.map((_k, i) => `$${i + 1}`).join(', ')}) RETURNING id, "createdAt"`,
      keys.map((k) => row[k]),
    );
    return inserted as { id: string; createdAt: Date };
  };
  const setCarry = (level: string, party: string, amount: number) =>
    db.query(
      `INSERT INTO "${schema}".order_settlement_carry (level, party_id, branch_id, amount)
       VALUES ($1, $2, $3, $4)`,
      [level, party, level === 'courier_to_branch' ? BRANCH : null, amount],
    );
  const carryOf = async (level: string, party: string) =>
    Math.round(
      Number(
        (
          await db.query(
            `SELECT COALESCE(SUM(amount), 0)::float8 AS s FROM "${schema}".order_settlement_carry
              WHERE level = $1 AND party_id = $2`,
            [level, party],
          )
        )[0].s,
      ) * 100,
    );
  const openIds = async (status: SettlementStatus) =>
    new Set(
      (
        await db.query<Array<{ id: string }>>(
          `SELECT id::text AS id FROM "${schema}".order_settlement
            WHERE status = $1 AND is_deleted = false`,
          [status],
        )
      ).map((r) => r.id),
    );

  /** Bashorat: simulyatsiya (qoldiq + L) bo'yicha yopiladigan qatorlar va yangi qoldiq. */
  const predict = (rows: HandoverLedgerRow[], carry: number, lump: number) => {
    const coverage = simulateCarryCoverage(rows, carry + lump);
    expect(coverageIdentityHolds(coverage)).toBe(true);
    const closed = coverage.rows.filter((r) => r.settles);
    const closedTiyin = closed.reduce(
      (sum, r) => sum + Math.round(r.leg * 100),
      0,
    );
    return {
      closedIds: new Set(closed.map((r) => r.id)),
      newCarryTiyin: Math.round((carry + lump) * 100) - closedTiyin,
      coverage,
    };
  };

  /** Bir xil vaqtli qatorlar ham bo'lsin (id tartibi). */
  const timeFor = (minute: number) =>
    new Date(Date.UTC(2026, 11, 7, 9, minute)).toISOString();

  it('⭐ kuryer → filial: 120 tasodifiy holat — yopilgan qatorlar va yangi qoldiq simulyatsiya bilan AYNAN mos', async () => {
    for (let n = 0; n < 120; n += 1) {
      await reset();
      const count = 1 + Math.floor(rand() * 6);
      const rows: HandoverLedgerRow[] = [];
      for (let i = 0; i < count; i += 1) {
        const leg = randomLeg();
        const createdAt = timeFor(Math.floor(rand() * 3));
        const inserted = await insertRow({
          order_id: String(9000 + n * 10 + i),
          courier_id: COURIER,
          branch_id: BRANCH,
          market_id: MARKET,
          courier_amount: leg,
          branch_amount: leg,
          market_amount: Math.max(leg - 10000, 0),
          status: SettlementStatus.PENDING,
          kind: i % 4 === 3 ? 'extra_cost_chain' : 'sale',
          is_deleted: false,
          createdAt,
        });
        rows.push({
          id: String(inserted.id),
          order_id: String(9000 + n * 10 + i),
          createdAt: inserted.createdAt,
          leg,
        });
      }
      const carry =
        rand() < 0.5 ? 0 : Math.round((rand() * 2 - 0.5) * 20000000) / 100;
      if (carry !== 0) await setCarry('courier_to_branch', COURIER, carry);
      const lump = money(500000) + 0.01;

      const expected = predict(rows, carry, lump);
      await settlement.advanceSettlement({
        level: 'courier_to_branch',
        match_value: COURIER,
        amount: lump,
        requester_id: '208',
      });
      const stillPending = await openIds(SettlementStatus.PENDING);
      const actuallyClosed = new Set(
        rows.map((r) => r.id).filter((id) => !stillPending.has(id)),
      );
      expect({ n, closed: [...actuallyClosed].sort() }).toEqual({
        n,
        closed: [...expected.closedIds].sort(),
      });
      expect({
        n,
        carry: await carryOf('courier_to_branch', COURIER),
      }).toEqual({ n, carry: expected.newCarryTiyin });
    }
  }, 300_000);

  it('⭐ filial → bosh ofis (filial marketga to`lagan qism ayirilgan oyoq): 80 tasodifiy holat — AYNAN mos', async () => {
    for (let n = 0; n < 80; n += 1) {
      await reset();
      const count = 1 + Math.floor(rand() * 6);
      const rows: HandoverLedgerRow[] = [];
      for (let i = 0; i < count; i += 1) {
        const amount = randomLeg();
        const paidByBranch =
          amount > 0 && rand() < 0.3
            ? Math.round(amount * rand() * 50) / 100
            : 0;
        const row = {
          order_id: String(9500 + n * 10 + i),
          courier_id: COURIER,
          branch_id: BRANCH,
          market_id: MARKET,
          courier_amount: amount,
          branch_amount: amount,
          market_amount: Math.max(amount - 10000, 0),
          market_paid_by_branch_amount: paidByBranch,
          status: SettlementStatus.COURIER_SETTLED,
          kind: 'sale',
          is_deleted: false,
          createdAt: timeFor(Math.floor(rand() * 3)),
        };
        const inserted = await insertRow(row);
        rows.push({
          id: String(inserted.id),
          order_id: row.order_id,
          createdAt: inserted.createdAt,
          leg: branchToHqLeg(row),
        });
      }
      const carry =
        rand() < 0.5 ? 0 : Math.round((rand() * 2 - 0.5) * 20000000) / 100;
      if (carry !== 0) await setCarry('branch_to_hq', BRANCH, carry);
      const lump = money(500000) + 0.01;

      const expected = predict(rows, carry, lump);
      await settlement.advanceSettlement({
        level: 'branch_to_hq',
        match_value: BRANCH,
        amount: lump,
        requester_id: '208',
      });
      const stillOpen = await openIds(SettlementStatus.COURIER_SETTLED);
      const actuallyClosed = new Set(
        rows.map((r) => r.id).filter((id) => !stillOpen.has(id)),
      );
      expect({ n, closed: [...actuallyClosed].sort() }).toEqual({
        n,
        closed: [...expected.closedIds].sort(),
      });
      expect({ n, carry: await carryOf('branch_to_hq', BRANCH) }).toEqual({
        n,
        carry: expected.newCarryTiyin,
      });
    }
  }, 300_000);
});
