import 'reflect-metadata';
import { BadRequestException, Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { ClientProxy } from '@nestjs/microservices';
import { NEVER, type Observable, of, throwError } from 'rxjs';
import { Where_deliver } from '@app/common';
import { OrderGatewayController } from './order-gateway.controller';
import type { AiStatusPoller } from './ai/ai-status.poller';
import type { AiConfirmOrderDto } from './dto/ai-order.swagger.dto';
import {
  AI_DEFINITELY_NOT_CREATED_CODES,
  formatUzs,
  isAiBillableRoles,
  walletConfirmFailure,
} from './ai-order/ai-billing';

/**
 * AI HAMYON (ega 2026-12-06) — gateway qismi:
 *  - `AI_BILLING_ENABLED` o'chiq (sukut) — hamyonga HECH NARSA yuborilmaydi;
 *  - ai-parse: market/operator — `ai.wallet.gate` Claude'dan OLDIN, rad
 *    bo'lsa `ai.order.extract` chaqirilmaydi; xodim — darvozasiz;
 *  - ai-confirm: `reserve` → yaratish → `capture` | `refund`; balans
 *    yetmasa buyurtma yaratilmaydi («yetganicha»).
 */

type Pattern = { cmd: string };
type Payload = Record<string, any>;
type Fake = { send: jest.Mock<Observable<unknown>, [Pattern, Payload]> };

const fakeClient = (): Fake => ({
  send: jest.fn<Observable<unknown>, [Pattern, Payload]>(),
});
const asClient = (fake: Fake) => fake as unknown as ClientProxy;

const MARKET_ID = '77';
const DRAFT = 'dddddddd-0000-4000-8000-000000000000';
const DISTRICTS = [
  { id: '12', name: 'Chilonzor', region_id: '1', isDeleted: false },
];
const PRODUCTS = [{ id: '15', name: 'Atir 50 ml', user_id: MARKET_ID }];
const phoneFor = (n: number) => `+998901${String(n).padStart(6, '0')}`;

const confirmOrder = (n: number): AiConfirmOrderDto => ({
  customer: {
    name: `Mijoz ${n}`,
    phone_number: phoneFor(n),
    district_id: '12',
  },
  district_id: '12',
  items: [{ product_id: '15', quantity: 1 }],
  total_price: 100000 + n,
  where_deliver: Where_deliver.CENTER,
  draft_id: DRAFT,
  ai_item_index: n,
});

const keyOf = (n: number) => `ai:${MARKET_ID}:${DRAFT}:${n}`;

type WalletReply = (cmd: string, payload: Payload) => unknown;

const makeController = (
  opts: { billing?: boolean; wallet?: WalletReply; price?: unknown } = {},
) => {
  const order = fakeClient();
  const identity = fakeClient();
  const logistics = fakeClient();
  const branch = fakeClient();
  const file = fakeClient();
  const ai = fakeClient();
  const catalog = fakeClient();
  const config = {
    get: jest.fn((key: string) => {
      if (key === 'AI_ORDER_ENABLED') return true;
      if (key === 'AI_BILLING_ENABLED') return opts.billing ?? false;
      return undefined;
    }),
  };
  const poller = { getState: jest.fn(() => 'enabled') };

  logistics.send.mockImplementation((_p, payload) =>
    of({ data: DISTRICTS.filter((d) => (payload.ids ?? []).includes(d.id)) }),
  );
  catalog.send.mockImplementation((_p, payload) =>
    of({ data: PRODUCTS.filter((p) => (payload.ids ?? []).includes(p.id)) }),
  );
  identity.send.mockImplementation((pattern, payload) => {
    if (pattern.cmd === 'identity.customer.create') {
      return of({ data: { id: `c${payload.dto?.phone_number ?? ''}` } });
    }
    if (pattern.cmd === 'identity.user.find_by_id') {
      return of({ data: { id: payload.id, market_id: MARKET_ID } });
    }
    if (pattern.cmd === 'identity.market.find_by_id') {
      return of({
        data: {
          id: payload.id,
          status: 'active',
          add_order: true,
          ai_price_per_order: opts.price ?? null,
        },
      });
    }
    return of({ data: null });
  });
  let nextOrderId = 1000;
  order.send.mockImplementation((pattern) =>
    pattern.cmd === 'order.ai_confirm.completed'
      ? of({ data: { items: [] } })
      : of({ id: String(nextOrderId++) }),
  );
  ai.send.mockImplementation((pattern, payload) => {
    if (pattern.cmd.startsWith('ai.wallet.')) {
      const reply = opts.wallet?.(pattern.cmd, payload);
      return reply instanceof Error
        ? throwError(() => reply)
        : of(reply ?? { ok: true, status: 'captured' });
    }
    if (pattern.cmd === 'ai.draft.confirm_context') {
      return of({
        drafts: (payload.draft_ids ?? []).map((draft_id: string) => ({
          draft_id,
        })),
      });
    }
    if (pattern.cmd === 'ai.order.extract') {
      return of({ ok: true, orders: [] });
    }
    return of({ updated: 1 });
  });

  const controller = new OrderGatewayController(
    asClient(order),
    asClient(identity),
    asClient(logistics),
    asClient(branch),
    asClient(file),
    asClient(ai),
    asClient(catalog),
    config as unknown as ConfigService,
    poller as unknown as AiStatusPoller,
  );
  return { controller, order, identity, ai };
};

const marketReq = {
  user: { sub: MARKET_ID, username: 'm', roles: ['market'] },
};
const adminReq = { user: { sub: '1', username: 'a', roles: ['admin'] } };

const sendsOf = (fake: Fake, cmd: string) =>
  fake.send.mock.calls.filter(([pattern]) => pattern.cmd === cmd);
const walletCalls = (ai: Fake) =>
  ai.send.mock.calls.filter(([pattern]) =>
    pattern.cmd.startsWith('ai.wallet.'),
  );

const state = (patch: Record<string, unknown> = {}) => ({
  market_id: MARKET_ID,
  mode: 'prepaid',
  effective_mode: 'prepaid',
  price_uzs: 300,
  balance_uzs: 100,
  orders_left: 0,
  parses_today: 1,
  parse_limit_today: 30,
  debt_limit_uzs: 500000,
  legacy_cutoff_at: null,
  can_parse: true,
  deny_reason: null,
  ...patch,
});

describe('AI hamyon — gateway (ai-parse / ai-confirm)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('yordamchilar', () => {
    it('pullik: faqat market va market operatori; xodim — ozod', () => {
      expect(isAiBillableRoles(['market'])).toBe(true);
      expect(isAiBillableRoles(['market_operator'])).toBe(true);
      for (const role of [
        'superadmin',
        'admin',
        'registrator',
        'manager',
        'branch',
      ]) {
        expect(isAiBillableRoles([role])).toBe(false);
      }
      expect(isAiBillableRoles(['market', 'admin'])).toBe(false);
    });

    it('rad matni summalar bilan; aniq yaratilmagan kodlar to‘plami', () => {
      expect(formatUzs(1250000)).toBe('1 250 000');
      expect(walletConfirmFailure('no_balance', 100, 300)).toMatchObject({
        code: 'ai_balance_insufficient',
        reason: expect.stringContaining('kerak: 300 so‘m, qoldi: 100 so‘m'),
      });
      expect(walletConfirmFailure('market_disabled', 0, 300).code).toBe(
        'ai_disabled',
      );
      expect(AI_DEFINITELY_NOT_CREATED_CODES.has('create_failed')).toBe(true);
      expect(AI_DEFINITELY_NOT_CREATED_CODES.has('timeout_unknown')).toBe(
        false,
      );
      expect(AI_DEFINITELY_NOT_CREATED_CODES.has('duplicate_in_progress')).toBe(
        false,
      );
    });
  });

  describe('ai-parse', () => {
    it('AI_BILLING_ENABLED o‘chiq — hamyonga hech narsa yuborilmaydi', async () => {
      const fx = makeController({ billing: false });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567 Chilonzor' },
        [],
        marketReq,
      );
      expect(res.data.ok).toBe(true);
      expect(walletCalls(fx.ai)).toHaveLength(0);
      expect(res.data).not.toHaveProperty('wallet');
    });

    it('balans yetmaydi — rad, Claude chaqirilmaydi, summalar matnda', async () => {
      const fx = makeController({
        billing: true,
        price: 300,
        wallet: (cmd) =>
          cmd === 'ai.wallet.gate'
            ? {
                ok: false,
                reason: 'no_balance',
                state: state({ can_parse: false, deny_reason: 'no_balance' }),
              }
            : undefined,
      });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567 Chilonzor' },
        [],
        marketReq,
      );
      expect(res.data).toMatchObject({
        ok: false,
        reason: 'no_balance',
        message: expect.stringContaining('kerak: 300 so‘m, qoldi: 100 so‘m'),
        wallet: { balance_uzs: 100, price_uzs: 300, effective_mode: 'prepaid' },
      });
      expect(sendsOf(fx.ai, 'ai.order.extract')).toHaveLength(0);
      const [, payload] = sendsOf(fx.ai, 'ai.wallet.gate')[0];
      expect(payload).toEqual({ market_id: MARKET_ID, price_override: 300 });
    });

    it('kunlik limit — reset_at bilan rad', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => ({
          ok: false,
          reason: 'daily_limit',
          state: state({ deny_reason: 'daily_limit' }),
          reset_at: '2026-12-07T00:00:00+05:00',
        }),
      });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567' },
        [],
        marketReq,
      );
      expect(res.data).toMatchObject({
        ok: false,
        reason: 'daily_limit',
        reset_at: '2026-12-07T00:00:00+05:00',
      });
      expect(sendsOf(fx.ai, 'ai.order.extract')).toHaveLength(0);
    });

    it('darvoza javob bermadi — FAIL-CLOSED (network), Claude chaqirilmaydi', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => new Error('timeout'),
      });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567' },
        [],
        marketReq,
      );
      expect(res.data).toMatchObject({ ok: false, reason: 'network' });
      expect(sendsOf(fx.ai, 'ai.order.extract')).toHaveLength(0);
    });

    it('ruxsat — Claude chaqiriladi, javobda hamyon holati', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => ({
          ok: true,
          state: state({ balance_uzs: 3000, orders_left: 10 }),
        }),
      });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567' },
        [],
        marketReq,
      );
      expect(res.data).toMatchObject({
        ok: true,
        wallet: { balance_uzs: 3000, orders_left: 10 },
      });
      expect(sendsOf(fx.ai, 'ai.order.extract')).toHaveLength(1);
    });

    it('xodim (admin) market nomidan — darvozasiz', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => new Error('chaqirilmasin'),
      });
      const res = await fx.controller.aiParse(
        { text: 'Ali 901234567', market_id: MARKET_ID },
        [],
        adminReq,
      );
      expect(res.data.ok).toBe(true);
      expect(walletCalls(fx.ai)).toHaveLength(0);
    });
  });

  describe('ai-confirm', () => {
    it('yetganicha yaratiladi: 3 tadan 2 tasiga balans — 3-chisi yaratilmaydi', async () => {
      const fx = makeController({
        billing: true,
        price: 300,
        wallet: (cmd, payload) => {
          if (cmd === 'ai.wallet.reserve') {
            return payload.key === keyOf(3)
              ? {
                  ok: false,
                  reason: 'no_balance',
                  balance_uzs: 0,
                  price_uzs: 300,
                }
              : {
                  ok: true,
                  replay: false,
                  status: 'reserved',
                  billing_mode: 'prepaid',
                  amount_uzs: 300,
                  balance_uzs: 300,
                };
          }
          return { ok: true, status: 'captured' };
        },
      });
      const res = await fx.controller.aiConfirm(
        { orders: [confirmOrder(1), confirmOrder(2), confirmOrder(3)] },
        marketReq,
      );
      const results = res.data.results;
      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(results[2]).toMatchObject({
        index: 2,
        ok: false,
        code: 'ai_balance_insufficient',
        reason: expect.stringContaining('kerak: 300 so‘m, qoldi: 0 so‘m'),
      });
      expect(sendsOf(fx.order, 'order.create')).toHaveLength(2);
      const reserves = sendsOf(fx.ai, 'ai.wallet.reserve').map(([, p]) => p);
      expect(reserves.map((p) => p.key).sort()).toEqual(
        [keyOf(1), keyOf(2), keyOf(3)].sort(),
      );
      expect(reserves[0]).toMatchObject({
        market_id: MARKET_ID,
        price_override: 300,
      });
      const captures = sendsOf(fx.ai, 'ai.wallet.finalize').map(([, p]) => p);
      expect(captures).toHaveLength(2);
      for (const c of captures)
        expect(c).toMatchObject({
          outcome: 'capture',
          order_id: expect.stringMatching(/^\d+$/),
        });
    });

    it('yaratish aniq yiqildi (400) — pul qaytariladi', async () => {
      const fx = makeController({
        billing: true,
        wallet: (cmd) =>
          cmd === 'ai.wallet.reserve'
            ? {
                ok: true,
                replay: false,
                status: 'reserved',
                billing_mode: 'prepaid',
                amount_uzs: 300,
                balance_uzs: 0,
              }
            : { ok: true, status: 'refunded' },
      });
      fx.order.send.mockImplementation((pattern) =>
        pattern.cmd === 'order.ai_confirm.completed'
          ? of({ data: { items: [] } })
          : throwError(() => new BadRequestException('Mahsulot noto‘g‘ri')),
      );
      const res = await fx.controller.aiConfirm(
        { orders: [confirmOrder(1)] },
        marketReq,
      );
      expect(res.data.results[0]).toMatchObject({
        ok: false,
        code: 'create_failed',
      });
      const finals = sendsOf(fx.ai, 'ai.wallet.finalize').map(([, p]) => p);
      expect(finals).toEqual([{ key: keyOf(1), outcome: 'refund' }]);
    });

    it('natija noma‘lum (timeout) — pul band qoladi (finalize yo‘q)', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        const fx = makeController({
          billing: true,
          wallet: (cmd) =>
            cmd === 'ai.wallet.reserve'
              ? {
                  ok: true,
                  replay: false,
                  status: 'reserved',
                  billing_mode: 'prepaid',
                  amount_uzs: 300,
                  balance_uzs: 0,
                }
              : { ok: true, status: 'captured' },
        });
        fx.order.send.mockImplementation((pattern) =>
          pattern.cmd === 'order.ai_confirm.completed'
            ? of({ data: { items: [] } })
            : NEVER,
        );
        const pending = fx.controller.aiConfirm(
          { orders: [confirmOrder(1)] },
          marketReq,
        );
        await jest.advanceTimersByTimeAsync(200_000);
        const res = await pending;
        expect(res.data.results[0]).toMatchObject({
          ok: false,
          code: 'timeout_unknown',
        });
        expect(sendsOf(fx.ai, 'ai.wallet.finalize')).toHaveLength(0);
      } finally {
        jest.useRealTimers();
      }
    });

    it('takror (avval yaratilgan) — yangi yechim yo‘q, faqat capture', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => ({ ok: true, status: 'captured' }),
      });
      fx.order.send.mockImplementation((pattern) =>
        pattern.cmd === 'order.ai_confirm.completed'
          ? of({ data: { items: [{ request_id: keyOf(1), order_id: '555' }] } })
          : of({ id: '999' }),
      );
      const res = await fx.controller.aiConfirm(
        { orders: [confirmOrder(1)] },
        marketReq,
      );
      expect(res.data.results[0]).toMatchObject({
        ok: true,
        order_id: '555',
        idempotent_replay: true,
      });
      expect(sendsOf(fx.ai, 'ai.wallet.reserve')).toHaveLength(0);
      expect(sendsOf(fx.ai, 'ai.wallet.finalize').map(([, p]) => p)).toEqual([
        { key: keyOf(1), outcome: 'capture', order_id: '555' },
      ]);
    });

    it('hamyon javob bermadi — buyurtma YARATILMAYDI (validation_unavailable)', async () => {
      const fx = makeController({
        billing: true,
        wallet: () => new Error('down'),
      });
      const res = await fx.controller.aiConfirm(
        { orders: [confirmOrder(1)] },
        marketReq,
      );
      expect(res.data.results[0]).toMatchObject({
        ok: false,
        code: 'validation_unavailable',
      });
      expect(sendsOf(fx.order, 'order.create')).toHaveLength(0);
    });

    it('xodim yoki billing o‘chiq — hamyonga tegilmaydi', async () => {
      const staff = makeController({
        billing: true,
        wallet: () => new Error('chaqirilmasin'),
      });
      const r1 = await staff.controller.aiConfirm(
        { market_id: MARKET_ID, orders: [confirmOrder(1)] },
        adminReq,
      );
      expect(r1.data.results[0].ok).toBe(true);
      expect(walletCalls(staff.ai)).toHaveLength(0);

      const off = makeController({
        billing: false,
        wallet: () => new Error('chaqirilmasin'),
      });
      const r2 = await off.controller.aiConfirm(
        { orders: [confirmOrder(1)] },
        marketReq,
      );
      expect(r2.data.results[0].ok).toBe(true);
      expect(walletCalls(off.ai)).toHaveLength(0);
    });
  });
});
