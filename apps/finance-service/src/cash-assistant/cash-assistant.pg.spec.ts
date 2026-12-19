import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import {
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  SalaryEntryKind,
  Source_type,
} from '@app/common';
import { Cashbox } from '../entities/cashbox.entity';
import {
  CardMovementType,
  CashboxCardMovement,
} from '../entities/cashbox-card-movement.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { CashboxReceipt } from '../entities/cashbox-receipt.entity';
import { SalaryEntry } from '../entities/salary-entry.entity';
import {
  CashAssistantService,
  normalizeAmounts,
  normalizeUserIds,
} from './cash-assistant.service';

/**
 * Bot kassir yordamchisi — `finance.cash_assistant.precheck`, HAQIQIY Postgres
 * (FINANCE_T3_PG_TEST_URI bo'lmasa skip; o'z vaqtinchalik bazasi):
 *   - takroriy chek: faqat bog'langan, o'chirilmagan, QAYTARILMAGAN chek;
 *     referens 90 kun ichida, niqoblangan (`*`) referens solishtirilmaydi;
 *   - o'xshash amal: faqat HQ asosiy kassa, shu tur, shu summa, 24 soat,
 *     qaytarilgan qator kirmaydi; kartalar amallari — `cashbox_card_movements`.
 */
const pgUri = process.env.FINANCE_T3_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

const SHA = 'b'.repeat(64);
const NOW = new Date('2026-12-07T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

describePg('Bot kassir yordamchisi — precheck (Postgres)', () => {
  const dbName = `spec_cash_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let admin: DataSource;
  let db: DataSource;
  let service: CashAssistantService;
  let mainId = '';
  let courierBoxId = '';

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri as string);
    url.pathname = `/${dbName}`;
    db = new DataSource({
      type: 'postgres',
      url: url.toString(),
      schema: 'finance_schema',
      entities: [
        Cashbox,
        CashboxHistory,
        CashboxCardMovement,
        CashboxReceipt,
        SalaryEntry,
      ],
      synchronize: false,
    });
    await db.initialize();
    await db.query('CREATE SCHEMA finance_schema');
    await db.synchronize();
    service = new CashAssistantService(db);
    const box = (user_id: string, cashbox_type: Cashbox_type) =>
      db.getRepository(Cashbox).save(
        db.getRepository(Cashbox).create({
          user_id,
          cashbox_type,
          balance: 0,
          balance_cash: 0,
          balance_card: 0,
        }),
      );
    mainId = String((await box('0', Cashbox_type.MAIN)).id);
    courierBoxId = String((await box('55', Cashbox_type.FOR_COURIER)).id);
  }, 60_000);

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    await db.query('DELETE FROM finance_schema.cashbox_receipts');
    await db.query('DELETE FROM finance_schema.cashbox_history');
    await db.query('DELETE FROM finance_schema.cashbox_card_movements');
    await db.query('DELETE FROM finance_schema.salary_entries');
  });

  const history = async (over: Partial<CashboxHistory> = {}) => {
    const repo = db.getRepository(CashboxHistory);
    const row = await repo.save(
      repo.create({
        operation_type: Operation_type.EXPENSE,
        cashbox_id: mainId,
        source_type: Source_type.MANUAL_EXPENSE,
        amount: 2_000_000,
        balance_after: 0,
        payment_method: PaymentMethod.CASH,
        comment: 'ijara',
        created_by: '7',
        ...over,
      }),
    );
    if (over.createdAt) {
      await db.query(
        'UPDATE finance_schema.cashbox_history SET "createdAt" = $1 WHERE id = $2',
        [over.createdAt, row.id],
      );
    }
    return row;
  };

  const receipt = (over: Partial<CashboxReceipt> = {}) =>
    db.getRepository(CashboxReceipt).save(
      db.getRepository(CashboxReceipt).create({
        kind: 'manual_expense',
        state: 'linked',
        file_key: `k-${randomUUID()}`,
        file_sha256: SHA,
        mime: 'image/jpeg',
        size_bytes: 10,
        uploaded_by: '7',
        uploaded_at: hoursAgo(1),
        ...over,
      } as Partial<CashboxReceipt>),
    );

  describe('takroriy chek', () => {
    it('⭐ bog`langan chekdagi rasm — duplicate_photo', async () => {
      const h = await history();
      await receipt({ history_id: String(h.id) });
      await expect(
        service.precheck({ operation: 'expense', file_sha256: SHA }, NOW),
      ).resolves.toMatchObject({ duplicate_photo: true });
      // Katta harfli sha ham (gateway hex — kichik, lekin baribir).
      await expect(
        service.precheck(
          { operation: 'expense', file_sha256: SHA.toUpperCase() },
          NOW,
        ),
      ).resolves.toMatchObject({ duplicate_photo: true });
    });

    it('qoralama, o`chirilgan yoki QAYTARILGAN to`lov cheki — takror emas', async () => {
      await receipt({ state: 'draft' });
      await receipt({ isDeleted: true });
      const paid = await history({
        source_type: Source_type.COURIER_PAYMENT,
        operation_type: Operation_type.INCOME,
      });
      await receipt({ kind: 'courier_to_hq', history_id: String(paid.id) });
      await history({
        source_type: Source_type.PAYMENT_REVERSAL,
        reverses_history_id: String(paid.id),
      });
      await expect(
        service.precheck({ operation: 'expense', file_sha256: SHA }, NOW),
      ).resolves.toMatchObject({ duplicate_photo: false });
    });

    it('⭐ referens: 90 kun ichida — takror; eskisi va niqoblangani — yo`q', async () => {
      const h1 = await history();
      await receipt({
        history_id: String(h1.id),
        file_sha256: 'c'.repeat(64),
        ai_reference: 'TX-777',
      });
      const h2 = await history();
      await receipt({
        history_id: String(h2.id),
        file_sha256: 'd'.repeat(64),
        ai_reference: 'TX-OLD',
        uploaded_at: hoursAgo(91 * 24),
      });
      const check = (ref: string) =>
        service.precheck({ operation: 'expense', receipt_reference: ref }, NOW);
      await expect(check('TX-777')).resolves.toMatchObject({
        duplicate_reference: true,
        duplicate_photo: false,
      });
      await expect(check('TX-OLD')).resolves.toMatchObject({
        duplicate_reference: false,
      });
      await expect(check('TX-7**')).resolves.toMatchObject({
        duplicate_reference: false,
      });
    });

    it('sha256 formati noto`g`ri — so`rov yo`q, false', async () => {
      await expect(
        service.precheck(
          { operation: 'expense', file_sha256: "' OR 1=1" },
          NOW,
        ),
      ).resolves.toMatchObject({ duplicate_photo: false });
    });
  });

  describe('o`xshash amal (24 soat, HQ asosiy kassa)', () => {
    it('⭐ shu tur + shu summa + 24 soat ichida — qaytadi (yangisi birinchi, ≤3)', async () => {
      const a = await history({ createdAt: hoursAgo(2) });
      const b = await history({ createdAt: hoursAgo(1), comment: 'yangi' });
      await history({ createdAt: hoursAgo(3) });
      await history({ createdAt: hoursAgo(4) });
      const res = await service.precheck(
        { operation: 'expense', amounts: [2_000_000] },
        NOW,
      );
      expect(res.similar_recent).toHaveLength(3);
      expect(res.similar_recent[0]).toMatchObject({
        kind: 'history',
        id: String(b.id),
        amount: 2_000_000,
        comment: 'yangi',
        created_by: '7',
      });
      expect(res.similar_recent[1].id).toBe(String(a.id));
    });

    it('boshqa summa / boshqa tur / 25 soat oldin / boshqa kassa / qaytarilgan — kirmaydi', async () => {
      await history({ amount: 1_999_999 });
      await history({ source_type: Source_type.MARKET_PAYMENT });
      await history({ createdAt: hoursAgo(25) });
      await history({ cashbox_id: courierBoxId });
      const reversed = await history();
      await history({
        source_type: Source_type.PAYMENT_REVERSAL,
        reverses_history_id: String(reversed.id),
      });
      await expect(
        service.precheck({ operation: 'expense', amounts: [2_000_000] }, NOW),
      ).resolves.toMatchObject({ similar_recent: [] });
    });

    it('⭐ amal turlari: kuryer/filialdan qabul, marketga to`lov; ikkala summa (yozilgan va chekdagi)', async () => {
      const courier = await history({
        operation_type: Operation_type.INCOME,
        source_type: Source_type.COURIER_PAYMENT,
        amount: 1_450_000,
        source_user_id: '55',
      });
      const branch = await history({
        operation_type: Operation_type.INCOME,
        source_type: Source_type.BRANCH_TO_MAIN,
        amount: 900_000,
      });
      const market = await history({
        source_type: Source_type.MARKET_PAYMENT,
        amount: 300_000,
      });
      const first = async (
        operation: 'courier_receive' | 'branch_receive' | 'market_payment',
        amounts: number[],
      ) =>
        (
          await service.precheck({ operation, amounts }, NOW)
        ).similar_recent.map((r) => r.id);
      expect(await first('courier_receive', [1_500_000, 1_450_000])).toEqual([
        String(courier.id),
      ]);
      expect(await first('branch_receive', [900_000])).toEqual([
        String(branch.id),
      ]);
      expect(await first('market_payment', [300_000])).toEqual([
        String(market.id),
      ]);
      expect(await first('courier_receive', [300_000])).toEqual([]);
    });

    it('⭐ maosh / avans: takror faqat shu xodim bo`yicha', async () => {
      const mine = await history({
        source_type: Source_type.SALARY,
        source_user_id: '71',
      });
      await history({ source_type: Source_type.SALARY, source_user_id: '72' });
      const res = await service.precheck(
        {
          operation: 'salary_payment',
          amounts: [2_000_000],
          source_user_ids: ['71'],
        },
        NOW,
      );
      expect(res.similar_recent.map((r) => r.id)).toEqual([String(mine.id)]);
    });

    it('⭐ maosh: qaytarilgan to`lov va qaytarishning o`zi — takror emas', async () => {
      const entries = db.getRepository(SalaryEntry);
      const paid = async () => {
        const row = await history({
          source_type: Source_type.SALARY,
          source_user_id: '71',
        });
        const entry = await entries.save(
          entries.create({
            user_id: '71',
            kind: SalaryEntryKind.PAYMENT,
            amount: -2_000_000,
            balance_after: -2_000_000,
            cashbox_history_id: String(row.id),
            dedup_key: `payment:${randomUUID()}`,
          }),
        );
        return { row, entry };
      };
      const mistaken = await paid();
      const back = await history({
        operation_type: Operation_type.INCOME,
        source_type: Source_type.SALARY,
        source_user_id: '71',
      });
      await entries.save(
        entries.create({
          user_id: '71',
          kind: SalaryEntryKind.REVERSAL,
          amount: 2_000_000,
          balance_after: 0,
          cashbox_history_id: String(back.id),
          reverses_entry_id: String(mistaken.entry.id),
          dedup_key: `reversal:${String(mistaken.entry.id)}`,
        }),
      );
      const ids = async () =>
        (
          await service.precheck(
            {
              operation: 'salary_payment',
              amounts: [2_000_000],
              source_user_ids: ['71'],
            },
            NOW,
          )
        ).similar_recent.map((r) => r.id);
      expect(await ids()).toEqual([]);

      const real = await paid();
      expect(await ids()).toEqual([String(real.row.id)]);
    });

    it('⭐ kartalar amallari — cashbox_card_movements dan', async () => {
      const repo = db.getRepository(CashboxCardMovement);
      const move = (type: CardMovementType, cashbox_id = mainId) =>
        repo.save(
          repo.create({
            type,
            cashbox_id,
            from_card_id: '1',
            to_card_id: '2',
            amount: 500_000,
            comment: 'o`tkazma',
            created_by: '7',
          }),
        );
      const t = await move(CardMovementType.CARD_TO_CARD);
      const c = await move(CardMovementType.CARD_TO_CASH);
      await move(CardMovementType.CARD_TO_CARD, courierBoxId);
      const transfer = await service.precheck(
        { operation: 'card_transfer', amounts: [500_000] },
        NOW,
      );
      expect(transfer.similar_recent).toEqual([
        expect.objectContaining({
          kind: 'card_movement',
          id: String(t.id),
          amount: 500_000,
        }),
      ]);
      const convert = await service.precheck(
        { operation: 'card_convert', amounts: [500_000] },
        NOW,
      );
      expect(convert.similar_recent.map((r) => r.id)).toEqual([String(c.id)]);
    });

    it('unknown amal yoki summa yo`q — bo`sh', async () => {
      await history();
      await expect(
        service.precheck({ operation: 'unknown', amounts: [2_000_000] }, NOW),
      ).resolves.toMatchObject({ similar_recent: [] });
      await expect(
        service.precheck({ operation: 'expense', amounts: [] }, NOW),
      ).resolves.toMatchObject({ similar_recent: [] });
    });
  });
});

describe('normalizeUserIds', () => {
  it('raqamli, takrorsiz; boshqasi — tashlanadi', () => {
    expect(normalizeUserIds(['71', 71, 'x', '', null, '72 '])).toEqual([
      '71',
      '72',
    ]);
    expect(normalizeUserIds('71')).toEqual([]);
  });
});

describe('normalizeAmounts', () => {
  it('musbat, chekli, takrorsiz, ≤4', () => {
    expect(
      normalizeAmounts([100, 100, -5, 0, Number.NaN, '7', 2.555, 9, 10, 11]),
    ).toEqual([100, 2.56, 9, 10]);
    expect(normalizeAmounts('x')).toEqual([]);
  });
});
