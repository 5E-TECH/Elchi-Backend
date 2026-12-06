import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { buildExtraCostNeutralizeSql, FinancialSource_type } from '@app/common';
import { ExtraCostLedgerNeutralize1716000000274 } from '../../../migrations/1716000000274-ExtraCostLedgerNeutralize';
import { FinanceServiceService } from './finance-service.service';
import { Cashbox } from './entities/cashbox.entity';
import { CashboxHistory } from './entities/cashbox-history.entity';
import { FinancialBalanceHistory } from './entities/financial-balance-history.entity';
import { OperatorEarning } from './entities/operator-earning.entity';
import { OperatorPayment } from './entities/operator-payment.entity';

/**
 * Qo'shimcha xarajat «Daftar»dan chiqariladi (ega 2026-12-06) — HAQIQIY
 * Postgres:
 *   • migratsiya 274 SQL'i eski `sell_extra_cost` / `cancel_extra_cost` /
 *     `rollback-extra:*` qoldig'ini BITTA `correction` bilan neytrallaydi,
 *     zanjir (`balance_before/after`) davom etadi, eski qatorlarga tegmaydi,
 *     qayta yurgizish hech narsa yozmaydi;
 *   • deploy oralig'ida eski servis yozib qo'ygan qator finance ishga
 *     tushganda (`onModuleInit`) xuddi shu SQL bilan neytrallanadi;
 *   • `recordFinancialBalance` qo'shimcha xarajat yozuvlarini yozmaydi.
 * Env berilmasa skip.
 */
const pgUri = process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

describePg(
  'qo`shimcha xarajat daftardan chiqariladi — haqiqiy Postgres',
  () => {
    const schema = `spec_xcl_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: FinanceServiceService;
    let balance = 0;

    const repo = () => db.getRepository(FinancialBalanceHistory);

    /** Zanjir bo'yicha qator (o'chirilgani zanjirni davom ettirmaydi). */
    const row = async (
      source: FinancialSource_type,
      amount: number,
      dedup_key: string,
      deleted = false,
    ) => {
      const saved = await repo().save(
        repo().create({
          amount,
          balance_before: balance,
          balance_after: balance + amount,
          source_type: source,
          dedup_key,
          isDeleted: deleted,
        }),
      );
      if (!deleted) balance += amount;
      return saved;
    };

    const live = () =>
      repo().find({ where: { isDeleted: false }, order: { id: 'ASC' } });

    const neutralizeRows = async () =>
      (await live()).filter((r) =>
        r.dedup_key.startsWith('extra-cost-neutralize:'),
      );

    const runSql = () =>
      db.query(
        buildExtraCostNeutralizeSql(`${schema}.financial_balance_history`),
      );

    beforeAll(async () => {
      admin = new DataSource({ type: 'postgres', url: pgUri });
      await admin.initialize();
      await admin.query(`CREATE SCHEMA "${schema}"`);
      db = new DataSource({
        type: 'postgres',
        url: pgUri,
        schema,
        entities: [
          Cashbox,
          CashboxHistory,
          FinancialBalanceHistory,
          OperatorEarning,
          OperatorPayment,
        ],
        synchronize: true,
      });
      await db.initialize();
      service = new FinanceServiceService(
        db.getRepository(Cashbox),
        db.getRepository(CashboxHistory),
        {} as never,
        {} as never,
        db.getRepository(OperatorEarning),
        db.getRepository(OperatorPayment),
        db.getRepository(FinancialBalanceHistory),
        db,
        { log: jest.fn().mockResolvedValue(undefined) } as never,
        {} as never,
        {} as never,
        {} as never,
        {} as never,
      );
    });

    afterAll(async () => {
      await db?.destroy();
      await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin?.destroy();
    });

    it('migratsiya prod jadvaliga yuradi (finance_schema)', () => {
      const queries: string[] = [];
      void new ExtraCostLedgerNeutralize1716000000274().up({
        query: (sql: string) => {
          queries.push(sql);
          return Promise.resolve();
        },
      } as never);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(
        '"finance_schema"."financial_balance_history"',
      );
      expect(queries[0]).toContain('pg_advisory_xact_lock(947310021::bigint)');
    });

    it('⭐ eski yozuvlar bitta tuzatish bilan neytrallanadi, zanjir davom etadi, qayta yurgizish — hech narsa', async () => {
      await row(FinancialSource_type.SELL_PROFIT, 15_000, 'sale:1');
      await row(FinancialSource_type.SELL_EXTRA_COST, -20_000, 'extra-cost:1');
      await row(FinancialSource_type.CANCEL_EXTRA_COST, -5_000, 'cancel:1');
      await row(FinancialSource_type.CORRECTION, 5_000, 'rollback-extra:1');
      // Boshqalar — kirmaydi: sotuv foydasi qaytarilishi, qo'lda chiqim,
      // o'chirilgan qo'shimcha xarajat.
      await row(FinancialSource_type.CORRECTION, -3_000, 'rollback:sale:1');
      await row(FinancialSource_type.MANUAL_EXPENSE, -1_000, 'manual:1');
      await row(FinancialSource_type.SELL_EXTRA_COST, -99_999, 'deleted', true);
      const before = await live();
      const lastBefore = before[before.length - 1];
      const maxCovered = before.find(
        (r) => r.dedup_key === 'rollback-extra:1',
      )!;

      await runSql();

      const [fix] = await neutralizeRows();
      expect(fix).toMatchObject({
        amount: 20_000,
        source_type: FinancialSource_type.CORRECTION,
        dedup_key: `extra-cost-neutralize:${String(maxCovered.id)}`,
        order_id: null,
        created_by: null,
        expense_category: null,
        balance_before: Number(lastBefore.balance_after),
        balance_after: Number(lastBefore.balance_after) + 20_000,
      });
      expect(fix.comment).toBe(
        "Qo'shimcha xarajat izlari daftardan chiqarildi (3 ta yozuv, 20000 so'm) — pul asosiy kassaga tegmagan: xarajat market va kuryer/filial kassalarida",
      );
      // Eski qatorlar o'zgarmagan.
      const after = await live();
      expect(after.slice(0, before.length)).toEqual(before);
      balance = Number(fix.balance_after);
      // Daftar qoldig'i = qo'shimcha xarajatsiz holat: 15 000 − 3 000 − 1 000.
      expect(balance).toBe(11_000);

      await runSql();
      expect(await live()).toHaveLength(after.length);
    });

    it('⭐ deploy oralig`idagi eski yozuv finance ishga tushganda neytrallanadi', async () => {
      await row(FinancialSource_type.SELL_EXTRA_COST, -7_000, 'extra-cost:2');

      await service.onModuleInit();

      const fixes = await neutralizeRows();
      expect(fixes).toHaveLength(2);
      expect(fixes[1]).toMatchObject({ amount: 7_000, balance_after: 11_000 });
      expect(fixes[1].comment).toContain('(1 ta yozuv, 7000 so');

      await service.onModuleInit();
      expect(await neutralizeRows()).toHaveLength(2);
    });

    it('⭐ recordFinancialBalance qo`shimcha xarajat yozuvlarini yozmaydi, oddiy tuzatish yoziladi', async () => {
      const count = (await live()).length;
      for (const input of [
        {
          amount: -5_000,
          source_type: FinancialSource_type.SELL_EXTRA_COST,
          order_id: '9',
          dedup_key: 'sale:9',
        },
        {
          amount: -5_000,
          source_type: FinancialSource_type.CANCEL_EXTRA_COST,
          order_id: '9',
          dedup_key: 'cancel:9',
        },
        {
          amount: 5_000,
          source_type: FinancialSource_type.CORRECTION,
          order_id: '9',
          dedup_key: 'rollback-extra:req:9',
        },
      ]) {
        const res = await service.recordFinancialBalance(input);
        expect(res).toMatchObject({ statusCode: 200, data: null });
        expect(res.message).toContain('skipped');
      }
      expect(await live()).toHaveLength(count);

      await service.recordFinancialBalance({
        amount: -2_000,
        source_type: FinancialSource_type.CORRECTION,
        order_id: '9',
        dedup_key: 'rollback:sale:9',
      });
      const rows = await live();
      expect(rows).toHaveLength(count + 1);
      expect(rows[rows.length - 1]).toMatchObject({
        amount: -2_000,
        balance_before: 11_000,
        balance_after: 9_000,
      });
    });
  },
);
