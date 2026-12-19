import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { BranchToMainCorrections1716000000297 } from '../../../../migrations/1716000000297-BranchToMainCorrections';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { PaymentCorrection } from '../entities/payment-correction.entity';

/**
 * (2026-12-19, ega) Migratsiya 297 haqiqiy Postgres'da. `finance_schema` ga
 * qattiq bog'langan — har yurgizishda O'Z bazasi yaratiladi va o'chiriladi.
 *
 *  • `payment_kind` cheklovi `branch_payment` ni qabul qiladi (down — yo'q);
 *  • eski «filial → bosh ofis» juftlari: yagona — bitta `transfer_id`; noaniq,
 *    5 s dan uzoq, 365 kundan eski, boshqa filial / usul / yaratuvchi — NULL;
 *  • `click_to_market` va boshqa turlarga, pulga tegilmaydi; qayta yurgizish
 *    hech narsani o'zgartirmaydi.
 */
const pgUri =
  process.env.FINANCE_T6_PG_TEST_URI ?? process.env.FINANCE_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

describePg('Migratsiya 297 — filial → bosh ofis juftlari', () => {
  const dbName = `spec_m297_${randomUUID().replace(/-/g, '').slice(0, 10)}_test`;
  let admin: DataSource;
  let db: DataSource;
  let log: jest.SpyInstance;
  const migration = new BranchToMainCorrections1716000000297();

  const run = async (fn: 'up' | 'down') => {
    const qr = db.createQueryRunner();
    await qr.connect();
    await qr.startTransaction();
    try {
      await migration[fn](qr);
      await qr.commitTransaction();
    } catch (error) {
      await qr.rollbackTransaction();
      throw error;
    } finally {
      await qr.release();
    }
  };

  beforeAll(async () => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri as string);
    url.pathname = `/${dbName}`;
    db = new DataSource({
      type: 'postgres',
      url: url.toString(),
      schema: 'finance_schema',
      entities: [Cashbox, CashboxHistory, PaymentCorrection],
      synchronize: false,
    });
    await db.initialize();
    await db.query('CREATE SCHEMA "finance_schema"');
    await db.synchronize();
    // 186 dagi holat: eski cheklov.
    await db.query(`
      ALTER TABLE "finance_schema"."payment_corrections"
        ADD CONSTRAINT "CHK_PAYMENT_CORRECTIONS_KIND"
          CHECK ("payment_kind" IN ('courier_payment', 'market_payment'))`);
  }, 60_000);

  afterAll(async () => {
    log?.mockRestore();
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  const boxes: Record<string, string> = {};
  const box = async (name: string, user_id: string, cashbox_type: string) => {
    const [row] = await db.query<Array<{ id: string }>>(
      `INSERT INTO "finance_schema"."cashboxes"
         ("user_id","cashbox_type","balance","balance_cash","balance_card")
       VALUES ($1,$2,1000,1000,0) RETURNING "id"`,
      [user_id, cashbox_type],
    );
    boxes[name] = String(row.id);
  };

  type LegInput = {
    amount: number;
    ago: number;
    branch?: string;
    by?: string | null;
    method?: string;
    source?: string;
    deleted?: boolean;
  };
  const leg = async (
    cashbox: string,
    op: 'income' | 'expense',
    input: LegInput,
  ) => {
    const [row] = await db.query<Array<{ id: string }>>(
      `INSERT INTO "finance_schema"."cashbox_history"
         ("operation_type","cashbox_id","source_type","amount","balance_after",
          "payment_method","created_by","source_user_id","createdAt","is_deleted")
       VALUES ($1,$2,$3,$4,777,$5,$6,$7, now() - make_interval(secs => $8), $9)
       RETURNING "id"`,
      [
        op,
        boxes[cashbox],
        input.source ?? 'branch_to_main',
        input.amount,
        input.method ?? 'cash',
        input.by === undefined ? '1' : input.by,
        input.branch ?? '15',
        input.ago,
        input.deleted ?? false,
      ],
    );
    return String(row.id);
  };
  const pair = async (input: LegInput, main: Partial<LegInput> = {}) => [
    await leg(input.branch === '16' ? 'b16' : 'b15', 'expense', input),
    await leg('main', 'income', { ...input, ...main }),
  ];

  const transfers = async (ids: string[]) => {
    const rows = await db.query<
      Array<{ id: string; transfer_id: string | null }>
    >(
      `SELECT "id", "transfer_id" FROM "finance_schema"."cashbox_history" WHERE "id" = ANY($1)`,
      [ids],
    );
    return ids.map(
      (id) => rows.find((row) => String(row.id) === id)!.transfer_id,
    );
  };
  const moneyDump = () =>
    db.query(
      `SELECT h."id", h."amount", h."balance_after", h."operation_type", c."balance"
         FROM "finance_schema"."cashbox_history" h
         JOIN "finance_schema"."cashboxes" c ON c."id" = h."cashbox_id" ORDER BY h."id"`,
    );

  it('⭐ yagona juft bog`lanadi, noaniq — NULL; pul va boshqa turlar tegilmaydi; qayta yurgizish xavfsiz', async () => {
    await box('main', '0', 'main');
    await box('b15', '15', 'branch');
    await box('b16', '16', 'branch');

    const linked = [
      // #20444 ga o'xshash: 15 mln, naqd.
      await pair({ amount: 15_000_000, ago: 1000 }),
      // Vaqt farqi 4 s, o'tkazma.
      await pair({ amount: 200, ago: 900, method: 'click' }, { ago: 896 }),
      // Bir vaqtda, bir xil summa — lekin ikki filial.
      await pair({ amount: 300, ago: 800 }),
      await pair({ amount: 300, ago: 800, branch: '16' }),
      // Yaratuvchi noma'lum (eski yozuv).
      await pair({ amount: 350, ago: 780, by: null }),
    ];
    const untouched = (
      await Promise.all([
        // Noaniq: 5 s ichida bir xil ikki to'lov.
        pair({ amount: 400, ago: 700 }),
        pair({ amount: 400, ago: 698 }),
        // Vaqt farqi 10 s.
        pair({ amount: 500, ago: 600 }, { ago: 590 }),
        // Usul / yaratuvchi / filial har xil.
        pair({ amount: 600, ago: 500 }, { method: 'click' }),
        pair({ amount: 700, ago: 400 }, { by: '2' }),
        pair({ amount: 800, ago: 300 }, { branch: '16' }),
        // «Filialdan marketga o'tkazma» — qamrovda emas.
        pair({ amount: 900, ago: 200, method: 'click_to_market' }),
        // 365 kundan eski; o'chirilgan oyoq.
        pair({ amount: 1000, ago: 366 * 86_400 }),
        pair({ amount: 1100, ago: 150 }, { deleted: true }),
        // Boshqa tur (filial kassasi emas).
        pair({ amount: 1200, ago: 100, source: 'correction' }),
      ])
    ).flat();
    const before = await moneyDump();

    await run('up');

    const ids: string[] = [];
    for (const legs of linked) {
      const [branch, main] = await transfers(legs);
      expect(branch).toMatch(/^[0-9a-f-]{36}$/);
      expect(main).toBe(branch);
      ids.push(String(branch));
    }
    expect(new Set(ids).size).toBe(linked.length);
    expect(await transfers(untouched)).toEqual(untouched.map(() => null));
    expect(await moneyDump()).toEqual(before);
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(
        /\[migration 297\].*bog'landi 5 ta to'lov, noaniq qoldi \d+ ta filial va \d+ ta asosiy kassa qatori/,
      ),
    );

    // Qayta yurgizish: bog'langanlar o'zgarmaydi, yangisi bog'lanadi.
    const late = await pair({ amount: 5, ago: 50 });
    await run('up');
    expect(
      (await transfers(linked.map((legs) => legs[0]))).map(String),
    ).toEqual(ids);
    const [lateBranch, lateMain] = await transfers(late);
    expect(lateBranch).not.toBeNull();
    expect(lateMain).toBe(lateBranch);
    expect(await transfers(untouched)).toEqual(untouched.map(() => null));
  }, 60_000);

  it('cheklov: `branch_payment` yoziladi, noma`lum tur — yo`q; down() mavjud qatorga xalaqit bermaydi', async () => {
    const insert = (payment_kind: string) =>
      db.query(
        `INSERT INTO "finance_schema"."payment_corrections"
           ("action","payment_kind","original_transfer_id","root_transfer_id","reversal_transfer_id",
            "original_amount","payment_method","counterparty_user_id","receiver_cashbox_id",
            "reason","created_by","idempotency_key","root_created_at")
         VALUES ('reverse',$1,$2,$2,$3,100,'cash',15,2,'Adashib kiritilgan',1,$4,now())`,
        [payment_kind, randomUUID(), randomUUID(), randomUUID()],
      );
    await insert('branch_payment');
    await insert('market_payment');
    await expect(insert('boshqa')).rejects.toThrow(
      /CHK_PAYMENT_CORRECTIONS_KIND/,
    );

    await run('down');
    const [{ n }] = await db.query<Array<{ n: string }>>(
      `SELECT count(*) AS n FROM "finance_schema"."payment_corrections"`,
    );
    expect(Number(n)).toBe(2);
    await expect(insert('branch_payment')).rejects.toThrow(
      /CHK_PAYMENT_CORRECTIONS_KIND/,
    );
    await run('up');
    await insert('branch_payment');
  }, 60_000);
});
