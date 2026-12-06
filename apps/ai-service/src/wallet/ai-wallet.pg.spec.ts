import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { of, throwError } from 'rxjs';
import { DataSource } from 'typeorm';
import { AiWallet1716000000271 } from '../../../../migrations/1716000000271-AiWallet';
import { AiWalletService } from './ai-wallet.service';
import { AiWalletReconciler } from './ai-wallet.reconciler';
import { AiWalletSettler } from './ai-wallet.settler';

/**
 * HAQIQIY POSTGRES testi — FAQAT `AI_WALLET_PG_TEST_URI` berilganda
 * (CI va oddiy `jest` da o'tkazib yuboriladi). ALOHIDA test bazasi bilan:
 *
 *   createdb -h /tmp elchi_ai_wallet_test
 *   AI_WALLET_PG_TEST_URI=postgres://macbook@localhost:5432/elchi_ai_wallet_test \
 *     NODE_ENV=test npx jest apps/ai-service/src/wallet/ai-wallet.pg.spec.ts --runInBand
 *
 * Baza bo'sh bo'lsa `ai_order_draft`/`ai_usage_log` ning backfill uchun
 * kerakli ustunlari bilan soddalashtirilgan nusxasi yaratiladi, keyin
 * mig 271 `up()`. Har test o'z tasodifiy market id'lari bilan ishlaydi.
 */
const PG_URI = process.env.AI_WALLET_PG_TEST_URI;
const describePg = PG_URI ? describe : describe.skip;

const PRICE = 300;

describePg('AiWalletService — real Postgres (mig 271)', () => {
  let ds: DataSource;
  let wallet: AiWalletService;
  let seq = 0;
  const base = 900_000_000_000 + Math.floor(Math.random() * 1_000_000) * 1000;
  const nextMarket = () => String(base + ++seq);
  const key = (market: string, idx = 0, draft = randomUUID()) =>
    `ai:${market}:${draft}:${idx}`;

  const config = {
    get: (k: string): unknown =>
      ({
        AI_PRICE_PER_ORDER: PRICE,
        AI_WALLET_DEBT_LIMIT_UZS: 500_000,
        AI_PARSE_DAILY_BASE: 30,
        AI_PARSE_DAILY_PER_ORDER: 3,
        AI_LOW_BALANCE_ORDERS: 10,
      })[k],
  } as unknown as ConfigService;

  const balanceOf = async (market: string): Promise<number> => {
    const rows = await ds.query<Array<{ balance_uzs: string }>>(
      `SELECT balance_uzs FROM ai_schema.ai_wallets WHERE market_id = $1`,
      [market],
    );
    return Number(rows[0]?.balance_uzs ?? 0);
  };

  const prepaid = async (market: string, amount: number) => {
    await wallet.setMode({ market_id: market, mode: 'prepaid', actor_id: '1' });
    if (amount > 0) {
      await wallet.topup({
        market_id: market,
        amount_uzs: amount,
        actor_id: '1',
      });
    }
  };

  beforeAll(async () => {
    ds = new DataSource({ type: 'postgres', url: PG_URI, synchronize: false });
    await ds.initialize();
    await ds.query(`CREATE SCHEMA IF NOT EXISTS ai_schema`);
    await ds.query(`
      CREATE TABLE IF NOT EXISTS ai_schema.ai_order_draft (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        market_id bigint NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
    await ds.query(`
      CREATE TABLE IF NOT EXISTS ai_schema.ai_usage_log (
        id bigserial PRIMARY KEY,
        market_id bigint NULL,
        request_area varchar(16) NOT NULL DEFAULT 'other',
        is_deleted boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )`);
    const qr = ds.createQueryRunner();
    try {
      await new AiWallet1716000000271().up(qr);
    } finally {
      await qr.release();
    }
    wallet = new AiWalletService(ds, config);
  });

  afterAll(async () => {
    if (!ds?.isInitialized) return;
    const lo = String(base);
    const hi = String(base + 1000);
    await ds.query(
      `DELETE FROM ai_schema.ai_wallet_tx WHERE market_id BETWEEN $1 AND $2`,
      [lo, hi],
    );
    await ds.query(
      `DELETE FROM ai_schema.ai_wallet_daily WHERE market_id BETWEEN $1 AND $2`,
      [lo, hi],
    );
    await ds.query(
      `DELETE FROM ai_schema.ai_wallets WHERE market_id BETWEEN $1 AND $2`,
      [lo, hi],
    );
    await ds.query(
      `DELETE FROM ai_schema.ai_order_draft WHERE market_id BETWEEN $1 AND $2`,
      [lo, hi],
    );
    await ds.query(
      `UPDATE ai_schema.ai_billing_settings SET legacy_cutoff_at = NULL WHERE id = 1`,
    );
    await ds.destroy();
  });

  it('qator yo‘q — off, tahlil rad (market_disabled)', async () => {
    const market = nextMarket();
    const res = await wallet.gate({ market_id: market, price_override: null });
    expect(res.ok).toBe(false);
    expect(res.ok ? null : res.reason).toBe('market_disabled');
    const r = await wallet.reserve({
      key: key(market),
      market_id: market,
      price_override: null,
    });
    expect(r).toMatchObject({ ok: false, reason: 'market_disabled' });
  });

  it('prepaid: balans narxdan kam — tahlil rad, to‘ldirgach ruxsat', async () => {
    const market = nextMarket();
    await prepaid(market, 0);
    const denied = await wallet.gate({
      market_id: market,
      price_override: null,
    });
    expect(denied.ok ? null : denied.reason).toBe('no_balance');
    await wallet.topup({ market_id: market, amount_uzs: 1000, actor_id: '1' });
    const ok = await wallet.gate({ market_id: market, price_override: null });
    expect(ok.ok).toBe(true);
    expect(ok.state).toMatchObject({
      effective_mode: 'prepaid',
      price_uzs: PRICE,
      balance_uzs: 1000,
      orders_left: 3,
      parses_today: 1,
    });
  });

  it('narx 0 — bepul: balanssiz ham tahlil va yechim (0 so‘m)', async () => {
    const market = nextMarket();
    await prepaid(market, 0);
    const g = await wallet.gate({ market_id: market, price_override: 0 });
    expect(g.ok).toBe(true);
    const r = await wallet.reserve({
      key: key(market),
      market_id: market,
      price_override: 0,
    });
    expect(r).toMatchObject({
      ok: true,
      amount_uzs: 0,
      billing_mode: 'prepaid',
    });
  });

  it('parallel yechim: balans 1000, narx 300 → aynan 3 tasi o‘tadi, balans 100', async () => {
    const market = nextMarket();
    await prepaid(market, 1000);
    const draft = randomUUID();
    const results = await Promise.all(
      [0, 1, 2, 3, 4].map((idx) =>
        wallet.reserve({
          key: key(market, idx, draft),
          market_id: market,
          price_override: null,
        }),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    const denied = results.filter((r) => !r.ok);
    expect(denied).toHaveLength(2);
    for (const r of denied) expect(r).toMatchObject({ reason: 'no_balance' });
    expect(await balanceOf(market)).toBe(100);
  });

  it('bir kalit parallel 5 marta — pul bir marta yechiladi', async () => {
    const market = nextMarket();
    await prepaid(market, 3000);
    const k = key(market);
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        wallet.reserve({ key: k, market_id: market, price_override: null }),
      ),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results.filter((r) => r.ok && !r.replay)).toHaveLength(1);
    expect(await balanceOf(market)).toBe(2700);
    const rows = await ds.query<Array<{ n: number }>>(
      `SELECT COUNT(*)::int AS n FROM ai_schema.ai_wallet_tx WHERE idempotency_key = $1`,
      [k],
    );
    expect(rows[0].n).toBe(1);
  });

  it('capture — kunlik orders +1; refund — pul qaytadi, ikkinchi refund qaytarmaydi', async () => {
    const market = nextMarket();
    await prepaid(market, 900);
    const k1 = key(market, 0);
    const k2 = key(market, 1);
    await wallet.reserve({ key: k1, market_id: market, price_override: null });
    await wallet.reserve({ key: k2, market_id: market, price_override: null });
    expect(await balanceOf(market)).toBe(300);

    const cap = await wallet.finalize({
      key: k1,
      outcome: 'capture',
      order_id: '777',
    });
    expect(cap).toEqual({ ok: true, status: 'captured' });
    const capAgain = await wallet.finalize({
      key: k1,
      outcome: 'capture',
      order_id: '777',
    });
    expect(capAgain).toEqual({ ok: true, status: 'captured' });
    const state = await wallet.state(market, null);
    expect(state.parse_limit_today).toBe(30 + 3 * 1);

    const ref = await wallet.finalize({ key: k2, outcome: 'refund' });
    expect(ref).toEqual({ ok: true, status: 'refunded' });
    await wallet.finalize({ key: k2, outcome: 'refund' });
    expect(await balanceOf(market)).toBe(600);
    // Captured yechimni qaytarib bo'lmaydi.
    const refCaptured = await wallet.finalize({ key: k1, outcome: 'refund' });
    expect(refCaptured).toEqual({ ok: false, status: 'captured' });
    expect(await balanceOf(market)).toBe(600);
  });

  it('qaytarilgan kalit qayta urinishda yana yechiladi', async () => {
    const market = nextMarket();
    await prepaid(market, 600);
    const k = key(market);
    await wallet.reserve({ key: k, market_id: market, price_override: null });
    await wallet.finalize({ key: k, outcome: 'refund' });
    expect(await balanceOf(market)).toBe(600);
    const again = await wallet.reserve({
      key: k,
      market_id: market,
      price_override: null,
    });
    expect(again).toMatchObject({
      ok: true,
      replay: false,
      status: 'reserved',
    });
    expect(await balanceOf(market)).toBe(300);
  });

  it('kunlik tahlil limiti: parallel 6 so‘rov, limit 2 → aynan 2 ta o‘tadi', async () => {
    const market = nextMarket();
    await prepaid(market, 0);
    await wallet.setLimits({ market_id: market, parse_daily_limit: 2 });
    const res = await Promise.all(
      Array.from({ length: 6 }, () =>
        wallet.gate({ market_id: market, price_override: 0 }),
      ),
    );
    expect(res.filter((r) => r.ok)).toHaveLength(2);
    const denied = res.find((r) => !r.ok);
    expect(denied && !denied.ok ? denied.reason : null).toBe('daily_limit');
    expect(denied && !denied.ok ? denied.reset_at : null).toMatch(/T/);
  });

  it('legacy: sana yo‘q yoki kelajakda — bepul (0 so‘m); sana o‘tgach — off', async () => {
    const market = nextMarket();
    await ds.query(
      `INSERT INTO ai_schema.ai_wallets (market_id, mode) VALUES ($1, 'legacy')`,
      [market],
    );
    const g = await wallet.gate({ market_id: market, price_override: null });
    expect(g.ok).toBe(true);
    expect(g.state).toMatchObject({
      effective_mode: 'legacy',
      legacy_cutoff_at: null,
    });
    const r = await wallet.reserve({
      key: key(market),
      market_id: market,
      price_override: null,
    });
    expect(r).toMatchObject({
      ok: true,
      billing_mode: 'legacy',
      amount_uzs: 0,
    });

    await wallet.updateSettings({
      legacy_cutoff_at: '2099-01-01T00:00:00+05:00',
      actor_id: '1',
    });
    const future = await wallet.state(market, null);
    expect(future.effective_mode).toBe('legacy');
    expect(future.legacy_cutoff_at).toBe('2098-12-31T19:00:00.000Z');

    await wallet.updateSettings({
      legacy_cutoff_at: '2000-01-01T00:00:00+05:00',
      actor_id: '1',
    });
    const past = await wallet.gate({ market_id: market, price_override: null });
    expect(past.ok ? null : past.reason).toBe('market_disabled');
    await wallet.updateSettings({ legacy_cutoff_at: null, actor_id: '1' });
  });

  it('kassa rejimi: yechim qayd qilinadi (narx), AI balansiga tegmaydi', async () => {
    const market = nextMarket();
    await wallet.setMode({ market_id: market, mode: 'cashbox', actor_id: '1' });
    const r = await wallet.reserve({
      key: key(market),
      market_id: market,
      price_override: 450,
    });
    expect(r).toMatchObject({
      ok: true,
      billing_mode: 'cashbox',
      amount_uzs: 450,
      balance_uzs: 0,
    });
    await expect(
      wallet.topup({ market_id: market, amount_uzs: 1000, actor_id: '1' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('prepaid → kassa: qoldiq transfer_out (pending), balans 0', async () => {
    const market = nextMarket();
    await prepaid(market, 1500);
    const res = await wallet.setMode({
      market_id: market,
      mode: 'cashbox',
      actor_id: '5',
    });
    expect(res).toEqual({
      mode: 'cashbox',
      previous_mode: 'prepaid',
      transferred_uzs: 1500,
    });
    expect(await balanceOf(market)).toBe(0);
    const { items } = await wallet.history({ market_id: market });
    expect(items[0]).toMatchObject({
      kind: 'transfer_out',
      status: 'pending',
      amount_uzs: 1500,
      balance_delta_uzs: -1500,
      actor_id: '5',
    });
  });

  it('to‘ldirish kaliti — takror qo‘shilmaydi; tuzatish manfiyga tushirmaydi', async () => {
    const market = nextMarket();
    await prepaid(market, 0);
    const a = await wallet.topup({
      market_id: market,
      amount_uzs: 2000,
      actor_id: '1',
      idempotency_key: 'fe-key-12345',
    });
    const b = await wallet.topup({
      market_id: market,
      amount_uzs: 2000,
      actor_id: '1',
      idempotency_key: 'fe-key-12345',
    });
    expect(a.replay).toBe(false);
    expect(b.replay).toBe(true);
    expect(await balanceOf(market)).toBe(2000);
    await expect(
      wallet.adjust({
        market_id: market,
        delta_uzs: -2500,
        actor_id: '1',
        note: 'xato',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const adj = await wallet.adjust({
      market_id: market,
      delta_uzs: -500,
      actor_id: '1',
      note: 'tuzatish',
    });
    expect(adj.balance_uzs).toBe(1500);
    const bonus = await wallet.adjust({
      market_id: market,
      delta_uzs: 300,
      kind: 'bonus',
      actor_id: '1',
      note: 'bonus',
    });
    expect(bonus.tx).toMatchObject({ kind: 'bonus', balance_delta_uzs: 300 });
  });

  it('jurnal sahifalanadi; ro‘yxatda 30 kunlik yechim', async () => {
    const market = nextMarket();
    await prepaid(market, 3000);
    for (let i = 0; i < 4; i += 1) {
      const k = key(market, i);
      await wallet.reserve({ key: k, market_id: market, price_override: null });
      await wallet.finalize({
        key: k,
        outcome: 'capture',
        order_id: String(1000 + i),
      });
    }
    const first = await wallet.history({ market_id: market, limit: 3 });
    expect(first.items).toHaveLength(3);
    expect(first.next_before_id).not.toBeNull();
    const second = await wallet.history({
      market_id: market,
      limit: 3,
      before_id: first.next_before_id,
    });
    expect(second.items.length).toBeGreaterThan(0);
    const listed = (await wallet.list()).find((w) => w.market_id === market);
    expect(listed).toMatchObject({
      orders_30d: 4,
      charged_30d_uzs: 1200,
      balance_uzs: 1800,
    });
  });

  it('tiklovchi: buyurtma bor — capture, yo‘q va eski — refund', async () => {
    const market = nextMarket();
    await prepaid(market, 900);
    const draft = randomUUID();
    const kFound = key(market, 0, draft);
    const kMissing = key(market, 1, draft);
    await wallet.reserve({
      key: kFound,
      market_id: market,
      price_override: null,
    });
    await wallet.reserve({
      key: kMissing,
      market_id: market,
      price_override: null,
    });
    await ds.query(
      `UPDATE ai_schema.ai_wallet_tx SET created_at = now() - interval '1 hour'
        WHERE idempotency_key = ANY($1)`,
      [[kFound, kMissing]],
    );
    const send = jest.fn(() =>
      of({ data: { items: [{ request_id: kFound, order_id: '4242' }] } }),
    );
    const reconciler = new AiWalletReconciler(wallet, { send } as never);
    const res = await reconciler.run();
    expect(res.captured).toBeGreaterThanOrEqual(1);
    expect(res.refunded).toBeGreaterThanOrEqual(1);
    expect(await balanceOf(market)).toBe(600);
    const rows = await ds.query<
      Array<{ idempotency_key: string; status: string; order_id: string }>
    >(
      `SELECT idempotency_key, status, order_id::text FROM ai_schema.ai_wallet_tx
        WHERE idempotency_key = ANY($1)`,
      [[kFound, kMissing]],
    );
    const byKey = new Map(rows.map((r) => [r.idempotency_key, r]));
    expect(byKey.get(kFound)).toMatchObject({
      status: 'captured',
      order_id: '4242',
    });
    expect(byKey.get(kMissing)).toMatchObject({ status: 'refunded' });
  });

  it('migratsiya backfill: oxirgi 60 kundagi AI ishlatgan market — legacy', async () => {
    const recent = nextMarket();
    const old = nextMarket();
    await ds.query(
      `INSERT INTO ai_schema.ai_order_draft (market_id, created_at) VALUES ($1, now() - interval '5 days'), ($2, now() - interval '90 days')`,
      [recent, old],
    );
    const qr = ds.createQueryRunner();
    try {
      await new AiWallet1716000000271().up(qr);
    } finally {
      await qr.release();
    }
    const rows = await ds.query<Array<{ market_id: string; mode: string }>>(
      `SELECT market_id::text, mode FROM ai_schema.ai_wallets WHERE market_id = ANY($1::bigint[])`,
      [[recent, old]],
    );
    expect(rows).toEqual([{ market_id: recent, mode: 'legacy' }]);
  });

  it('CHECK: balans manfiy bo‘lmaydi (to‘g‘ridan SQL ham)', async () => {
    const market = nextMarket();
    await prepaid(market, 100);
    await expect(
      ds.query(
        `UPDATE ai_schema.ai_wallets SET balance_uzs = balance_uzs - 200 WHERE market_id = $1`,
        [market],
      ),
    ).rejects.toThrow(/CHK_AI_WALLET_BALANCE/);
  });

  // ─── Kassa rejimi: kunlik yechim (settler) va qarz chegarasi ───

  /** Kassa rejimida bitta tasdiqlangan yechim; `daysAgo` — created_at siljishi. */
  const cashboxCharge = async (
    market: string,
    price: number,
    daysAgo: number,
    idx: number,
  ): Promise<string> => {
    const k = key(market, idx);
    await wallet.reserve({ key: k, market_id: market, price_override: price });
    await wallet.finalize({
      key: k,
      outcome: 'capture',
      order_id: String(7000 + idx),
    });
    if (daysAgo > 0) {
      await ds.query(
        `UPDATE ai_schema.ai_wallet_tx
            SET created_at = now() - ($2::int * interval '1 day')
          WHERE idempotency_key = $1`,
        [k, daysAgo],
      );
    }
    return k;
  };

  const fakeFinance = (fail = false) => {
    const calls: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
    const client = {
      send: jest.fn(
        (pattern: { cmd: string }, payload: Record<string, unknown>) => {
          calls.push({ cmd: pattern.cmd, payload });
          return fail
            ? throwError(() => new Error('finance down'))
            : of({ statusCode: 200, data: { idempotent: false } });
        },
      ),
    };
    return { client, calls };
  };

  const settledOf = async (k: string) =>
    (
      await ds.query<
        Array<{ settled_at: Date | null; settlement_key: string | null }>
      >(
        `SELECT settled_at, settlement_key FROM ai_schema.ai_wallet_tx WHERE idempotency_key = $1`,
        [k],
      )
    )[0];

  it('settler: faqat tugagan kunlar, (market, kun) bo‘yicha bitta chiqim; 0 so‘m — finance’siz', async () => {
    const a = nextMarket();
    const b = nextMarket();
    await wallet.setMode({ market_id: a, mode: 'cashbox', actor_id: '1' });
    await wallet.setMode({ market_id: b, mode: 'cashbox', actor_id: '1' });
    const a1 = await cashboxCharge(a, 300, 2, 1);
    const a2 = await cashboxCharge(a, 300, 2, 2);
    const a3 = await cashboxCharge(a, 300, 2, 3);
    const today = await cashboxCharge(a, 300, 0, 4);
    const b1 = await cashboxCharge(b, 0, 2, 1);

    const fin = fakeFinance();
    const settler = new AiWalletSettler(ds, fin.client as never);
    await settler.run();

    const settleCalls = fin.calls.filter(
      (c) => c.cmd === 'finance.ai_fee.settle' && c.payload.market_id === a,
    );
    expect(settleCalls).toHaveLength(1);
    const maxId = (
      await ds.query<Array<{ id: string }>>(
        `SELECT MAX(id)::text AS id FROM ai_schema.ai_wallet_tx WHERE idempotency_key = ANY($1)`,
        [[a1, a2, a3]],
      )
    )[0].id;
    expect(settleCalls[0].payload).toMatchObject({
      amount_uzs: 900,
      orders: 3,
      batch_id: maxId,
      day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    });
    expect(fin.calls.some((c) => c.payload.market_id === b)).toBe(false);
    for (const k of [a1, a2, a3, b1])
      expect((await settledOf(k)).settled_at).not.toBeNull();
    expect(await settledOf(today)).toMatchObject({
      settled_at: null,
      settlement_key: null,
    });

    // Qayta ishga tushirish — hech narsa yuborilmaydi.
    fin.calls.length = 0;
    await settler.run();
    expect(fin.calls.filter((c) => c.payload.market_id === a)).toHaveLength(0);

    // Kech tasdiqlangan (o'sha kun) yechim — yangi partiya, boshqa batch_id.
    const late = await cashboxCharge(a, 300, 2, 5);
    await settler.run();
    const lateCalls = fin.calls.filter(
      (c) => c.cmd === 'finance.ai_fee.settle' && c.payload.market_id === a,
    );
    expect(lateCalls).toHaveLength(1);
    expect(lateCalls[0].payload).toMatchObject({ amount_uzs: 300, orders: 1 });
    expect(lateCalls[0].payload.batch_id).not.toBe(maxId);
    expect((await settledOf(late)).settled_at).not.toBeNull();
  });

  it('settler: finance yiqilsa — yopilmaydi, keyingi urinishda AYNI batch_id bilan', async () => {
    const market = nextMarket();
    await wallet.setMode({ market_id: market, mode: 'cashbox', actor_id: '1' });
    const k = await cashboxCharge(market, 450, 3, 1);
    const down = fakeFinance(true);
    await new AiWalletSettler(ds, down.client as never).run();
    const first = down.calls.find((c) => c.payload.market_id === market);
    expect(first).toBeDefined();
    expect((await settledOf(k)).settled_at).toBeNull();
    expect((await settledOf(k)).settlement_key).not.toBeNull();

    const up = fakeFinance();
    await new AiWalletSettler(ds, up.client as never).run();
    const second = up.calls.find((c) => c.payload.market_id === market);
    expect(second?.payload.batch_id).toBe(first?.payload.batch_id);
    expect((await settledOf(k)).settled_at).not.toBeNull();
  });

  it('settler: prepaid → kassa qoldig‘i market kassasiga o‘tkaziladi (pending → done)', async () => {
    const market = nextMarket();
    await prepaid(market, 2100);
    await wallet.setMode({ market_id: market, mode: 'cashbox', actor_id: '9' });
    const fin = fakeFinance();
    await new AiWalletSettler(ds, fin.client as never).run();
    const call = fin.calls.find(
      (c) =>
        c.cmd === 'finance.ai_fee.transfer' && c.payload.market_id === market,
    );
    expect(call?.payload).toMatchObject({ amount_uzs: 2100, created_by: '9' });
    const { items } = await wallet.history({ market_id: market });
    expect(items.find((t) => t.kind === 'transfer_out')).toMatchObject({
      status: 'done',
    });
  });

  it('kassa qarzi: kassa − yechilmagan < −chegara bo‘lsa tahlil rad (debt_limit); finance yiqilsa — tekshirilmaydi', async () => {
    const market = nextMarket();
    await wallet.setMode({ market_id: market, mode: 'cashbox', actor_id: '1' });
    await cashboxCharge(market, 300, 0, 1);
    const financeWith = (balance: number) =>
      ({
        send: jest.fn(() =>
          of({
            statusCode: 200,
            data: { items: [{ market_id: market, balance }] },
          }),
        ),
      }) as never;

    const tight = new AiWalletService(ds, config, financeWith(-499_800));
    const denied = await tight.gate({
      market_id: market,
      price_override: null,
    });
    expect(denied.ok ? null : denied.reason).toBe('debt_limit');
    expect(denied.state).toMatchObject({
      cashbox_balance_uzs: -499_800,
      unsettled_uzs: 300,
      debt_limit_uzs: 500_000,
    });

    const fine = new AiWalletService(ds, config, financeWith(-100_000));
    expect(
      (await fine.gate({ market_id: market, price_override: null })).ok,
    ).toBe(true);

    await wallet.setLimits({ market_id: market, debt_limit_uzs: 50_000 });
    expect(
      (await fine.gate({ market_id: market, price_override: null })).ok,
    ).toBe(false);

    const down = new AiWalletService(ds, config, {
      send: jest.fn(() => throwError(() => new Error('down'))),
    } as never);
    const open = await down.gate({ market_id: market, price_override: null });
    expect(open.ok).toBe(true);
    expect(open.state.cashbox_balance_uzs).toBeNull();
  });

  // ─── Bildirishnomalar ───

  const fakeNotifier = () => ({
    market: jest.fn().mockResolvedValue(undefined),
    superadminDigest: jest.fn().mockResolvedValue(undefined),
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('kam balans va tugash — har biri BIR marta; to‘ldirish belgilarni tozalaydi', async () => {
    const notifier = fakeNotifier();
    const w = new AiWalletService(ds, config, undefined, notifier as never);
    const market = nextMarket();
    await w.setMode({ market_id: market, mode: 'prepaid', actor_id: '1' });
    await w.topup({ market_id: market, amount_uzs: 3300, actor_id: '1' });
    notifier.market.mockClear();
    const spend = async (idx: number) => {
      const k = key(market, idx);
      await w.reserve({ key: k, market_id: market, price_override: null });
      await w.finalize({
        key: k,
        outcome: 'capture',
        order_id: String(900 + idx),
      });
      await tick();
    };
    await spend(0); // 3000 — hali kam emas (10 × 300 = 3000, < emas)
    expect(notifier.market).not.toHaveBeenCalled();
    await spend(1); // 2700 — kam
    await spend(2); // 2400 — yana yuborilmaydi
    const lows = notifier.market.mock.calls.filter(
      ([, e]) => e.kind === 'low_balance',
    );
    expect(lows).toHaveLength(1);
    expect(lows[0]).toEqual([
      market,
      { kind: 'low_balance', balance: 2700, price: 300 },
    ]);
    for (let i = 3; i < 11; i += 1) await spend(i); // 2400 → 0
    const empties = notifier.market.mock.calls.filter(
      ([, e]) => e.kind === 'empty',
    );
    expect(empties).toHaveLength(1);
    expect(empties[0][1]).toMatchObject({ balance: 0 });

    notifier.market.mockClear();
    await w.topup({
      market_id: market,
      amount_uzs: 600,
      actor_id: '1',
      price_override: 300,
    });
    expect(notifier.market).toHaveBeenCalledWith(market, {
      kind: 'topup',
      amount: 600,
      balance: 600,
      price: 300,
    });
    await spend(20); // 300 — kam (yana ogohlantiriladi, chunki tozalangan)
    expect(
      notifier.market.mock.calls.filter(([, e]) => e.kind === 'low_balance'),
    ).toHaveLength(1);
  });

  it('rejim o‘zgarishi xabari; bir xil rejim — xabarsiz', async () => {
    const notifier = fakeNotifier();
    const w = new AiWalletService(ds, config, undefined, notifier as never);
    const market = nextMarket();
    await w.setMode({
      market_id: market,
      mode: 'cashbox',
      actor_id: '1',
      price_override: 450,
    });
    await w.setMode({ market_id: market, mode: 'cashbox', actor_id: '1' });
    await tick();
    expect(notifier.market).toHaveBeenCalledTimes(1);
    expect(notifier.market).toHaveBeenCalledWith(market, {
      kind: 'mode',
      mode: 'cashbox',
      price: 450,
    });
  });

  it('legacy sana belgilanganda — har legacy marketga xabar; ayni sana qayta — xabarsiz', async () => {
    const notifier = fakeNotifier();
    const w = new AiWalletService(ds, config, undefined, notifier as never);
    const market = nextMarket();
    await ds.query(
      `INSERT INTO ai_schema.ai_wallets (market_id, mode) VALUES ($1, 'legacy')`,
      [market],
    );
    await w.updateSettings({ legacy_cutoff_at: null, actor_id: '1' });
    await w.updateSettings({
      legacy_cutoff_at: '2099-02-01T00:00:00+05:00',
      actor_id: '1',
    });
    await tick();
    const mine = () =>
      notifier.market.mock.calls.filter(([id]) => id === market);
    expect(mine()).toEqual([
      [market, { kind: 'legacy_cutoff', cutoff: '2099-01-31T19:00:00.000Z' }],
    ]);
    await w.updateSettings({
      legacy_cutoff_at: '2099-02-01T00:00:00+05:00',
      actor_id: '1',
    });
    await tick();
    expect(mine()).toHaveLength(1);
    await w.updateSettings({ legacy_cutoff_at: null, actor_id: '1' });
  });

  it('superadmin kunlik ro‘yxati — kuniga bir marta, faqat belgilangan prepaid marketlar', async () => {
    const notifier = fakeNotifier();
    const w = new AiWalletService(ds, config, undefined, notifier as never);
    const market = nextMarket();
    await w.setMode({ market_id: market, mode: 'prepaid', actor_id: '1' });
    await ds.query(
      `UPDATE ai_schema.ai_wallets SET empty_notified_at = now() WHERE market_id = $1`,
      [market],
    );
    await ds.query(
      `UPDATE ai_schema.ai_billing_settings SET last_digest_day = NULL WHERE id = 1`,
    );
    expect(await w.lowBalanceDigest()).toBe(true);
    expect(await w.lowBalanceDigest()).toBe(false);
    expect(notifier.superadminDigest).toHaveBeenCalledTimes(1);
    const rows = notifier.superadminDigest.mock.calls[0][0] as Array<{
      market_id: string;
      empty: boolean;
    }>;
    expect(rows).toContainEqual({
      market_id: market,
      balance_uzs: 0,
      empty: true,
    });
  });
});
