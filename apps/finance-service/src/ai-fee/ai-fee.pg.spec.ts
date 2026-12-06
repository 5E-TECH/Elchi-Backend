import { randomUUID } from 'node:crypto';
import { of } from 'rxjs';
import { RpcException } from '@nestjs/microservices';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  FinancialSource_type,
  Operation_type,
  Source_type,
} from '@app/common';
import { FinanceServiceService } from '../finance-service.service';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxCard } from '../entities/cashbox-card.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { FinancialBalanceHistory } from '../entities/financial-balance-history.entity';
import { PickupVisit } from '../entities/pickup-visit.entity';
import { Shift } from '../entities/shift.entity';
import { AiFeeService } from './ai-fee.service';

/**
 * AI hamyon — finance tomoni (ega 2026-12-06), HAQIQIY Postgres, vaqtinchalik
 * sxemada (pickup spec naqshi):
 *
 *   FINANCE_T3_PG_TEST_URI=postgres://macbook@localhost:5432/<db> \
 *     NODE_ENV=test npx jest apps/finance-service/src/ai-fee/ai-fee.pg.spec.ts --runInBand
 */
const pgUri = process.env.FINANCE_T3_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

describePg(
  'AI haqi (ai_fee) va AI balansi o‘tkazmasi — haqiqiy Postgres',
  () => {
    const schema = `spec_aifee_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let admin: DataSource;
    let db: DataSource;
    let service: AiFeeService;
    let marketSeq = 5000;
    const nextMarket = () => String(++marketSeq);

    const seedMarket = async (balance: number) => {
      const market = nextMarket();
      await db.getRepository(Cashbox).save(
        db.getRepository(Cashbox).create({
          user_id: market,
          cashbox_type: Cashbox_type.FOR_MARKET,
          balance,
          balance_cash: balance,
          balance_card: 0,
        }),
      );
      return market;
    };
    const marketBox = (market: string) =>
      db.getRepository(Cashbox).findOneByOrFail({
        user_id: market,
        cashbox_type: Cashbox_type.FOR_MARKET,
      });
    const historyOf = (market: string, type: Source_type) =>
      db.getRepository(CashboxHistory).find({
        where: { source_user_id: market, source_type: type },
      });
    const ledgerOf = (market: string) =>
      db.getRepository(FinancialBalanceHistory).find({
        where: {
          related_user_id: market,
          source_type: FinancialSource_type.AI_FEE,
        },
      });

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
          CashboxCard,
          FinancialBalanceHistory,
          PickupVisit,
          Shift,
        ],
        synchronize: true,
      });
      await db.initialize();
      const noClient = { send: jest.fn(() => of({})) };
      const finance = new FinanceServiceService(
        db.getRepository(Cashbox),
        db.getRepository(CashboxHistory),
        db.getRepository(Shift),
        {} as never,
        {} as never,
        {} as never,
        db.getRepository(FinancialBalanceHistory),
        db,
        { log: jest.fn().mockResolvedValue(undefined) } as never,
        noClient as never,
        noClient as never,
        noClient as never,
        { enqueue: jest.fn().mockResolvedValue(undefined) } as never,
      );
      service = new AiFeeService(db, finance);
    });

    afterAll(async () => {
      await db?.destroy();
      await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin?.destroy();
    });

    it('kunlik haq: market kassasidan chiqim + P&L ai_fee kirimi; takror — idempotent', async () => {
      const market = await seedMarket(100_000);
      const input = {
        market_id: market,
        batch_id: '9001',
        amount_uzs: 1500,
        orders: 5,
        day: '2026-12-05',
      };
      const first = await service.settle(input);
      expect(first.data).toMatchObject({ idempotent: false, balance: 98_500 });
      const again = await service.settle(input);
      expect(again.data).toMatchObject({ idempotent: true });

      expect(Number((await marketBox(market)).balance)).toBe(98_500);
      const rows = await historyOf(market, Source_type.AI_FEE);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        operation_type: Operation_type.EXPENSE,
        source_id: '9001',
        comment: 'AI xizmati 2026-12-05: 5 ta buyurtma',
      });
      expect(Number(rows[0].amount)).toBe(1500);
      const ledger = await ledgerOf(market);
      expect(ledger).toHaveLength(1);
      expect(Number(ledger[0].amount)).toBe(1500);
      expect(ledger[0].dedup_key).toBe('ai-fee:9001');
    });

    it('kassa minusga tushishi mumkin (market qarzi oshadi)', async () => {
      const market = await seedMarket(1000);
      await service.settle({
        market_id: market,
        batch_id: '9101',
        amount_uzs: 3000,
        orders: 10,
        day: '2026-12-05',
      });
      expect(Number((await marketBox(market)).balance)).toBe(-2000);
    });

    it('parallel ayni partiya — bitta yozuv', async () => {
      const market = await seedMarket(50_000);
      const input = {
        market_id: market,
        batch_id: '9201',
        amount_uzs: 900,
        orders: 3,
        day: '2026-12-05',
      };
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => service.settle(input)),
      );
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await historyOf(market, Source_type.AI_FEE)).toHaveLength(1);
      expect(Number((await marketBox(market)).balance)).toBe(49_100);
    });

    it('AI balansi o‘tkazmasi: kassaga kirim, P&L ga yozilmaydi, idempotent', async () => {
      const market = await seedMarket(0);
      const input = {
        market_id: market,
        transfer_id: '9301',
        amount_uzs: 4200,
        created_by: '1',
      };
      await service.transfer(input);
      const again = await service.transfer(input);
      expect(again.data).toMatchObject({ idempotent: true });
      expect(Number((await marketBox(market)).balance)).toBe(4200);
      const rows = await historyOf(market, Source_type.AI_BALANCE_TRANSFER);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        operation_type: Operation_type.INCOME,
        created_by: '1',
      });
      expect(await ledgerOf(market)).toHaveLength(0);
    });

    it('market kassasi yo‘q — 404; noto‘g‘ri kirish — 400', async () => {
      await expect(
        service.settle({
          market_id: '999999',
          batch_id: '1',
          amount_uzs: 300,
          orders: 1,
          day: '2026-12-05',
        }),
      ).rejects.toBeInstanceOf(RpcException);
      await expect(
        service.settle({
          market_id: 'x',
          batch_id: '1',
          amount_uzs: 300,
          orders: 1,
          day: '2026-12-05',
        }),
      ).rejects.toMatchObject({ error: { statusCode: 400 } });
      await expect(
        service.settle({
          market_id: '1',
          batch_id: '1',
          amount_uzs: 0,
          orders: 1,
          day: '2026-12-05',
        }),
      ).rejects.toMatchObject({ error: { statusCode: 400 } });
    });
  },
);
