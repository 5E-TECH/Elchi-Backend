import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { TelegramBotCore1716000000120 } from '../../../../migrations/1716000000120-TelegramBotCore';
import { TelegramMarketInactiveReason1716000000150 } from '../../../../migrations/1716000000150-TelegramMarketInactiveReason';
import { TelegramChats1716000000126 } from '../../../../migrations/1716000000126-TelegramChats';
import { TelegramBranchChats1716000000248 } from '../../../../migrations/1716000000248-TelegramBranchChats';
import { TelegramOrderCards1716000000122 } from '../../../../migrations/1716000000122-TelegramOrderCards';
import { TelegramAiDrafts1716000000128 } from '../../../../migrations/1716000000128-TelegramAiDrafts';
import { TelegramChatLocksAiWorker1716000000190 } from '../../../../migrations/1716000000190-TelegramChatLocksAiWorker';
import { TelegramOrderCards1716000000122 } from '../../../../migrations/1716000000122-TelegramOrderCards';
import { TelegramOrderCardsPending1716000000191 } from '../../../../migrations/1716000000191-TelegramOrderCardsPending';
import { TelegramOutboxDeliveryBlocks1716000000192 } from '../../../../migrations/1716000000192-TelegramOutboxDeliveryBlocks';
import { TelegramOutboxPartsSent1716000000199 } from '../../../../migrations/1716000000199-TelegramOutboxPartsSent';
import { TelegramCardSyncQueue1716000000301 } from '../../../../migrations/1716000000301-TelegramCardSyncQueue';
import { TelegramCashierDrafts1716000000285 } from '../../../../migrations/1716000000285-TelegramCashierDrafts';
import { TelegramBotAction } from '../entities/telegram-bot-action.entity';
import { TelegramMarket } from '../entities/telegram-market.entity';
import { TelegramOutbox } from '../entities/telegram-outbox.entity';
import { TelegramRateLimit } from '../entities/telegram-rate-limit.entity';
import { TelegramSession } from '../entities/telegram-session.entity';
import { BotActionsService } from './bot-actions.service';
import { BotChannelService } from './bot-channel.service';
import { BotMaintenanceService } from './bot-maintenance.service';
import { BotOutboxService } from './bot-outbox.service';
import { BotRateLimiterService } from './bot-rate-limiter.service';
import { BotSessionService } from './bot-session.service';
import { ChatSequencer } from './chat-sequencer';
import {
  OrderCardSyncService,
  OrderStatusEvent,
} from './cards/order-card-sync.service';
import { TelegramChat } from '../entities/telegram-chat.entity';
import { TelegramOrderCard } from '../entities/telegram-order-card.entity';
import { of } from 'rxjs';
import { TelegramAiDraft } from '../entities/telegram-ai-draft.entity';
import {
  AI_HINT_TEXT,
  AI_STALE_TEXT,
  AiOrderService,
} from './ai-order/ai-order.service';
import {
  makeChannels,
  makeFetch,
  makeTransport,
  okResponse,
  sentBodies,
  telegramResponse,
} from './testing/bot-kit-spec';

/**
 * Telegram bot yadrosi — HAQIQIY Postgres'da (faqat lokal test bazasi):
 * migratsiya 1716000000120 (up/down/qayta up), sessiya TTL va optimistik
 * yangilash, tugma holati (atomik consume), rate-limit + blok, update dedup,
 * TTL tozalash, outbox worker da'vosi, kanalni nofaol qilish, replikalararo
 * advisory qulf. Telegram'ga so'rov YO'Q — fetch soxta.
 *
 *   BOT_PG_TEST_URI=postgres://postgres@127.0.0.1:55443/elchi_bot_test npx jest bot-core.pg
 */
const uri = process.env.BOT_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_bot_test'
  );
})();

const migration = new TelegramBotCore1716000000120();

(localTestDatabase ? describe : describe.skip)(
  'Telegram bot yadrosi — lokal Postgres (UQlmQiGT / GL2GgtEc / 9HIaV80X / bOMYoOtV)',
  () => {
    jest.setTimeout(30_000);
    let db: DataSource;

    const sessions = () =>
      new BotSessionService(db.getRepository(TelegramSession));
    const actions = () =>
      new BotActionsService(db.getRepository(TelegramBotAction));
    const limiter = () =>
      new BotRateLimiterService(db.getRepository(TelegramRateLimit));
    const runMigration = async (direction: 'up' | 'down') => {
      const runner = db.createQueryRunner();
      try {
        await migration[direction](runner);
        // (BOT-3c) outbox entity'sida `notification_ids` — 120 qayta
        // yaratgan jadvalga ham ustun kerak.
        if (direction === 'up') {
          await new TelegramOutboxDeliveryBlocks1716000000192().up(runner);
          await new TelegramOutboxPartsSent1716000000199().up(runner);
        }
      } finally {
        await runner.release();
      }
    };

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: 'notification_schema',
        entities: [
          TelegramSession,
          TelegramBotAction,
          TelegramRateLimit,
          TelegramOutbox,
          TelegramMarket,
          TelegramAiDraft,
          TelegramChat,
          TelegramOrderCard,
        ],
        extra: { max: 10 },
      });
      await db.initialize();
      await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
      await db.query('CREATE SCHEMA notification_schema');
      // Baseline'dagi telegram_markets (soddalashtirilgan, eski `token` bilan).
      await db.query(`
        CREATE TABLE notification_schema.telegram_markets (
          "id" bigserial PRIMARY KEY,
          "createdAt" timestamptz NOT NULL DEFAULT now(),
          "updatedAt" timestamptz NOT NULL DEFAULT now(),
          "is_deleted" boolean NOT NULL DEFAULT false,
          "market_id" bigint NOT NULL,
          "group_id" varchar NOT NULL,
          "group_type" varchar NOT NULL,
          "token" varchar NULL,
          "is_active" boolean NOT NULL DEFAULT true
        )`);
      await db.query(`
        INSERT INTO notification_schema.telegram_markets
          (market_id, group_id, group_type, token)
        VALUES (5, '-100555', 'create', 'group_token-abcdef0123456789'),
               (5, '-100556', 'cancel', 'enc:v1:xxxx'),
               (7, '-100777', 'create', NULL)`);
      await runMigration('up');
      // (G085w5Qr) inactive_reason / inactive_at ustunlari.
      const reasonRunner = db.createQueryRunner();
      try {
        await new TelegramMarketInactiveReason1716000000150().up(reasonRunner);
        // (BOT-3b) AI qoralamalari + chat lease qulfi (ikki marta — xatosiz).
        await new TelegramAiDrafts1716000000128().up(reasonRunner);
        await new TelegramChatLocksAiWorker1716000000190().up(reasonRunner);
        await new TelegramChatLocksAiWorker1716000000190().up(reasonRunner);
        // (BOT-3 #4) karta band qilish + outbox.card_order_id (ikki marta).
        await new TelegramOrderCards1716000000122().up(reasonRunner);
        await new TelegramOrderCardsPending1716000000191().up(reasonRunner);
        await new TelegramOrderCardsPending1716000000191().up(reasonRunner);
        // (2026-12-20) karta ishchisi navbati: down → up, ikki marta — xatosiz;
        // kutayotgan `resync_pending` belgilari yo'qolmaydi.
        const cardQueue = new TelegramCardSyncQueue1716000000301();
        await reasonRunner.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind, resync_pending)
          VALUES (1, '-1', NULL, 'group', true), (2, '-1', '7', 'group', false)`);
        await cardQueue.up(reasonRunner);
        await cardQueue.up(reasonRunner);
        const marks = () =>
          reasonRunner.query(`
            SELECT order_id::int AS id, resync_pending AS old,
                   sync_requested_at IS NOT NULL AS marked, sync_attempts AS n
              FROM notification_schema.telegram_order_cards ORDER BY order_id`);
        expect(await marks()).toEqual([
          { id: 1, old: false, marked: true, n: 0 },
          { id: 2, old: false, marked: false, n: 0 },
        ]);
        await cardQueue.down(reasonRunner);
        await cardQueue.up(reasonRunner);
        expect(await marks()).toEqual([
          { id: 1, old: false, marked: true, n: 0 },
          { id: 2, old: false, marked: false, n: 0 },
        ]);
        await reasonRunner.query(
          `DELETE FROM notification_schema.telegram_order_cards`,
        );
      } finally {
        await reasonRunner.release();
      }
    });

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
        await db.destroy();
      }
      jest.restoreAllMocks();
    });

    describe('migratsiya 1716000000120 (bOMYoOtV #4)', () => {
      it('eski `token` qiymatlari NULL; connect_token_hash + bot_slug qo‘shildi', async () => {
        const rows: Array<Record<string, unknown>> = await db.query(
          `SELECT token, connect_token_hash, bot_slug
             FROM notification_schema.telegram_markets ORDER BY id`,
        );
        expect(rows).toHaveLength(3);
        for (const row of rows) {
          expect(row.token).toBeNull();
          expect(row).toHaveProperty('connect_token_hash', null);
          expect(row).toHaveProperty('bot_slug', null);
        }
      });

      it('qayta up — xavfsiz (IF NOT EXISTS); down → up qayta tiklaydi', async () => {
        await runMigration('up');
        await runMigration('down');
        const gone: unknown[] = await db.query(
          `SELECT 1 FROM information_schema.tables
            WHERE table_schema = 'notification_schema' AND table_name = 'telegram_sessions'`,
        );
        expect(gone).toHaveLength(0);
        await runMigration('up');
        const tables: Array<{ table_name: string }> = await db.query(
          `SELECT table_name FROM information_schema.tables
            WHERE table_schema = 'notification_schema' ORDER BY table_name`,
        );
        expect(tables.map((t) => t.table_name)).toEqual(
          expect.arrayContaining([
            'telegram_bot_actions',
            'telegram_outbox',
            'telegram_rate_limits',
            'telegram_sessions',
          ]),
        );
      });
    });

    describe('telegram_sessions (UQlmQiGT)', () => {
      it('⭐ restart simulyatsiyasi: yangi servis nusxasi holatni DB’dan tiklaydi', async () => {
        await sessions().update('900001', 'elchi', () => ({
          state: { menu: 'orders', order_ids: ['101', '102'] },
          user_id: '37',
        }));
        // "Restart": butunlay yangi servis va repozitoriya nusxasi.
        const restored = await sessions().load('900001', 'elchi');
        expect(restored.state).toEqual({
          menu: 'orders',
          order_ids: ['101', '102'],
        });
        expect(restored.user_id).toBe('37');
      });

      it('⭐ expires_at o‘tgan sessiya o‘qilmaydi — yangi `initial` holat', async () => {
        await sessions().update('900002', 'elchi', () => ({
          state: { step: 'awaiting_proof' },
          user_id: '25',
        }));
        await db.query(
          `UPDATE notification_schema.telegram_sessions
              SET expires_at = now() - interval '1 minute' WHERE chat_id = '900002'`,
        );
        const loaded = await sessions().load('900002', 'elchi');
        expect(loaded.state).toEqual({});
        expect(loaded.user_id).toBeNull();
        // Eskirgan qator ustiga yozish ham ishlaydi (TTL suriladi).
        const next = await sessions().update('900002', 'elchi', (s) => ({
          state: { ...s.state, fresh: true },
        }));
        expect(next.state).toEqual({ fresh: true });
      });

      it('⭐ ikki parallel update bitta chat holatini buzmaydi (optimistik)', async () => {
        const bump = () =>
          sessions().update('900003', 'elchi', (s) => ({
            state: { n: Number(s.state.n ?? 0) + 1 },
          }));
        await Promise.all([bump(), bump()]);
        const final = await sessions().load('900003', 'elchi');
        expect(final.state.n).toBe(2);
      });

      it('state ichiga PII yozilmaydi (DB’ga ham tushmaydi)', async () => {
        await expect(
          sessions().update('900004', 'elchi', () => ({
            state: { customer_phone: '+998901234567' },
          })),
        ).rejects.toThrow(/PII/);
        const rows: unknown[] = await db.query(
          `SELECT 1 FROM notification_schema.telegram_sessions WHERE chat_id = '900004'`,
        );
        expect(rows).toHaveLength(0);
      });

      it('polling offset shu jadvalda, TTL’siz (UQlmQiGT #4)', async () => {
        await sessions().setPollOffset('elchi', 12345);
        expect(await sessions().getPollOffset('elchi')).toBe(12345);
        await sessions().setPollOffset('elchi', 12400);
        expect(await sessions().getPollOffset('elchi')).toBe(12400);
      });
    });

    describe('telegram_bot_actions (Pq2dFj8A / Mvx0h1Fv)', () => {
      it('⭐ restartdan keyin tugma ishlaydi; ikki parallel bosishdan FAQAT bittasi o‘tadi', async () => {
        const data = await actions().create({
          chatId: '900010',
          action: 'order.sold',
          actorUserId: '25',
          orderId: '101',
          payload: { order_id: '101' },
        });
        expect(Buffer.byteLength(data, 'utf8')).toBeLessThanOrEqual(64);
        // "Restart": yangi servis nusxasi.
        const lookup = await actions().lookup(data);
        expect(lookup.status).toBe('ok');
        const id = data.slice(2);
        const results = await Promise.all([
          actions().consume(id),
          actions().consume(id),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect((await actions().lookup(data)).status).toBe('consumed');
      });

      it('muddati o‘tgan tugma — expired, band qilinmaydi', async () => {
        const data = await actions().create({
          chatId: '900011',
          action: 'order.sold',
          ttlMs: -1_000,
        });
        expect((await actions().lookup(data)).status).toBe('expired');
        expect(await actions().consume(data.slice(2))).toBe(false);
      });
    });

    describe('telegram_rate_limits (GL2GgtEc)', () => {
      it('⭐ bitta chatdan 25 update → 20 tasi o‘tadi, 5 tasi rad', async () => {
        const service = limiter();
        const decisions: Array<{ allowed: boolean }> = [];
        for (let i = 0; i < 25; i += 1) {
          decisions.push(await service.inbound('900020'));
        }
        expect(decisions.filter((d) => d.allowed)).toHaveLength(20);
        expect(decisions.slice(20).every((d) => !d.allowed)).toBe(true);
        // Boshqa chat ta'sirlanmaydi.
        expect((await service.inbound('900021')).allowed).toBe(true);
      });

      it('⭐ shaxsiy chat: 60 update o‘tadi (forward qilingan buyurtmalar), 61-si rad', async () => {
        const service = limiter();
        const decisions: Array<{ allowed: boolean }> = [];
        for (let i = 0; i < 61; i += 1) {
          decisions.push(await service.inbound('900022', true));
        }
        expect(decisions.filter((d) => d.allowed)).toHaveLength(60);
        expect(decisions[60].allowed).toBe(false);
      });

      it('⭐ bog‘lash kodi: 6-urinish rad + 15 daqiqalik blok YOZILADI', async () => {
        const service = limiter();
        for (let i = 0; i < 5; i += 1) {
          expect((await service.linkAttempt('777')).allowed).toBe(true);
        }
        const sixth = await service.linkAttempt('777');
        expect(sixth).toEqual({ allowed: false, blocked: true, hits: 6 });
        const [row]: Array<{ minutes: number }> = await db.query(
          `SELECT EXTRACT(EPOCH FROM (blocked_until - now())) / 60 AS minutes
             FROM notification_schema.telegram_rate_limits WHERE bucket = 'link:777'`,
        );
        expect(Number(row.minutes)).toBeGreaterThan(14);
        expect(Number(row.minutes)).toBeLessThanOrEqual(15);
        // Oyna o'tsa ham blok amalda.
        await db.query(
          `UPDATE notification_schema.telegram_rate_limits
              SET window_start = now() - interval '2 minutes' WHERE bucket = 'link:777'`,
        );
        expect((await service.linkAttempt('777')).allowed).toBe(false);
      });

      it('update_id takrori bir marta ishlanadi (webhook qayta yuborishi)', async () => {
        const service = limiter();
        expect(await service.firstSeen(555001)).toBe(true);
        expect(await service.firstSeen(555001)).toBe(false);
      });
    });

    describe('TTL tozalash (UQlmQiGT #2)', () => {
      it('⭐ eskirgan qatorlar o‘chadi, yangilari va tizim qatori qoladi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_sessions`);
        await db.query(`
          INSERT INTO notification_schema.telegram_sessions
            (chat_id, bot_slug, state, expires_at)
          VALUES ('old', 'elchi', '{}', now() - interval '1 hour'),
                 ('fresh', 'elchi', '{}', now() + interval '1 hour'),
                 ('poll:elchi', 'elchi', '{"offset": 1}', NULL)`);
        await db.query(`
          INSERT INTO notification_schema.telegram_outbox
            (bot_slug, chat_id, payload, status, created_at)
          VALUES ('elchi', '1', '{}', 'sent', now() - interval '4 days'),
                 ('elchi', '2', '{}', 'sent', now()),
                 ('elchi', '3', '{}', 'dead', now() - interval '31 days'),
                 ('elchi', '4', '{}', 'pending', now() - interval '40 days'),
                 ('elchi', '5', '{}', 'dead', now() - interval '8 days'),
                 ('elchi', '6', '{}', 'dead', now() - interval '6 days')`);
        // (BOT-2 #4) bog'lash kodlari — 30 kundan eskisi o'chadi.
        await db.query(`
          CREATE TABLE IF NOT EXISTS notification_schema.telegram_link_tokens (
            "token_hash" varchar(64) PRIMARY KEY,
            "created_at" timestamptz NOT NULL DEFAULT now()
          )`);
        await db.query(`
          INSERT INTO notification_schema.telegram_link_tokens (token_hash, created_at)
          VALUES ('old', now() - interval '31 days'), ('new', now() - interval '29 days')`);

        const result = await new BotMaintenanceService(db).prune();

        const left: Array<{ chat_id: string }> = await db.query(
          `SELECT chat_id FROM notification_schema.telegram_sessions ORDER BY chat_id`,
        );
        expect(left.map((r) => r.chat_id)).toEqual(['fresh', 'poll:elchi']);
        expect(result.sessions).toBe(1);
        const outbox: Array<{ chat_id: string }> = await db.query(
          `SELECT chat_id FROM notification_schema.telegram_outbox ORDER BY chat_id`,
        );
        // pending (hali yuborilmagan) HECH QACHON o'chmaydi; BOT-2: dead —
        // 7 kundan keyin.
        expect(outbox.map((r) => r.chat_id)).toEqual(['2', '4', '6']);
        const tokens: Array<{ token_hash: string }> = await db.query(
          `SELECT token_hash FROM notification_schema.telegram_link_tokens`,
        );
        expect(tokens.map((r) => r.token_hash)).toEqual(['new']);
        expect(result.linkTokens).toBe(1);
      });
    });

    describe('telegram_outbox worker (9HIaV80X #3)', () => {
      // 120-migratsiyaning down→up testi telegram_outbox ni qayta yaratadi —
      // BOT-3 #4 ustuni (card_order_id) qayta qo'shiladi.
      beforeAll(async () => {
        const runner = db.createQueryRunner();
        try {
          await new TelegramOrderCardsPending1716000000191().up(runner);
          await new TelegramCardSyncQueue1716000000301().up(runner);
        } finally {
          await runner.release();
        }
      });

      it('⭐ (2026-12-20) chegarasi to`lgan guruh boshqa chatlarni to`xtatmaydi; har chatda tartib saqlanadi; qolgani navbatda', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        await db.query(`
          INSERT INTO notification_schema.telegram_outbox
            (bot_slug, chat_id, payload, status)
          SELECT 'elchi', '-100901', jsonb_build_object('text', 'band ' || n), 'pending'
            FROM generate_series(1, 100) n`);
        await db.query(`
          INSERT INTO notification_schema.telegram_outbox
            (bot_slug, chat_id, payload, status)
          VALUES ('elchi', '-100902', '{"text":"boshqa guruh"}', 'pending'),
                 ('elchi', '5550077', '{"text":"shaxsiy"}', 'pending')`);
        const fetchMock = makeFetch();
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const transport = makeTransport(fetchMock, env);
        let clock = Date.now();
        transport.now = () => clock;
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          transport,
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const sentTo = (chatId: string) =>
          sentBodies(fetchMock).filter((body) => body.chat_id === chatId);
        await outbox.processDue();
        expect(sentTo('-100902')).toHaveLength(1);
        expect(sentTo('5550077')).toHaveLength(1);
        // 20 ta/daqiqa chegarasining bir qismi (javoblar uchun) bo'sh qoladi.
        const first = sentTo('-100901').length;
        expect(first).toBeGreaterThan(10);
        expect(first).toBeLessThan(20);
        // Ishchi Telegram'ni kutib uxlamaydi — chat tinadi, jarayon bo'sh.
        expect(transport.sleep).not.toHaveBeenCalled();
        expect(await outbox.processDue()).toBe(0);
        for (let i = 0; i < 400 && sentTo('-100901').length < 100; i += 1) {
          clock += 3_000;
          await outbox.processDue();
        }
        expect(sentTo('-100901').map((body) => body.text)).toEqual(
          Array.from({ length: 100 }, (_, i) => `band ${i + 1}`),
        );
      });

      it('⭐ (2026-12-20) band chatga `queueIfBusy` va sendNow kutmaydi — navbatda, ishchi yuboradi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        const fetchMock = makeFetch();
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const transport = makeTransport(fetchMock, env);
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          transport,
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const busy = jest
          .spyOn(transport, 'backgroundDelayMs')
          .mockImplementation((chatId) => (chatId === '-100903' ? 3_000 : 0));
        const message = { chatId: '-100903', text: 'x', source: 'test' };
        const sent = await outbox.send({ ...message, queueIfBusy: true });
        expect(sent.status).toBe('queued');
        const free = { ...message, chatId: '-100904' };
        expect((await outbox.send({ ...free, queueIfBusy: true })).status).toBe(
          'sent',
        );
        const ids = [
          await outbox.enqueue(db.manager, message),
          await outbox.enqueue(db.manager, free),
        ];
        const results = await outbox.sendNow(ids);
        expect(results.map((item) => item.status).sort()).toEqual([
          'queued',
          'sent',
        ]);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        busy.mockReturnValue(0);
        expect(await outbox.processDue()).toBe(2);
        expect(fetchMock).toHaveBeenCalledTimes(4);
      });

      it('⭐ 429 → pending (retry_count++), worker keyin yuboradi → sent', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        const fetchMock = makeFetch();
        fetchMock.mockResolvedValueOnce(
          telegramResponse(429, {
            ok: false,
            description: 'Too Many Requests: retry after 1',
            parameters: { retry_after: 1 },
          }),
        );
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          makeTransport(fetchMock, env),
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const first = await outbox.send({
          chatId: '-100555',
          text: 'salom',
          source: 'test',
        });
        expect(first.status).toBe('queued');
        let [row]: Array<Record<string, any>> = await db.query(
          `SELECT * FROM notification_schema.telegram_outbox WHERE id = $1`,
          [first.id],
        );
        expect(row.status).toBe('pending');
        expect(row.retry_count).toBe(1);
        // retry_after kelishini kutmasdan — vaqtni oldinga suramiz.
        await db.query(
          `UPDATE notification_schema.telegram_outbox SET next_attempt_at = now() WHERE id = $1`,
          [first.id],
        );
        fetchMock.mockResolvedValueOnce(okResponse());
        expect(await outbox.processDue()).toBe(1);
        [row] = await db.query(
          `SELECT * FROM notification_schema.telegram_outbox WHERE id = $1`,
          [first.id],
        );
        expect(row.status).toBe('sent');
        // (BOT-2 #4) yuborilgan xabar matni bazada qolmaydi.
        expect(row.payload).toEqual({});
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it('⭐ BOT-3d: ko`p bo`lakli xabar, 2-bo`lakda 429 — processDue faqat 2-bo`lakni yuboradi (parts_sent haqiqiy SQL RETURNING orqali)', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        const runner = db.createQueryRunner();
        try {
          await new TelegramOutboxPartsSent1716000000199().up(runner);
        } finally {
          await runner.release();
        }
        const fetchMock = makeFetch();
        fetchMock
          .mockResolvedValueOnce(okResponse({ message_id: 1 }))
          .mockResolvedValueOnce(
            telegramResponse(429, {
              ok: false,
              description: 'Too Many Requests: retry after 1',
              parameters: { retry_after: 1 },
            }),
          );
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const transport = makeTransport(fetchMock, env);
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          transport,
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const first = await outbox.send({
          chatId: '5550044',
          text: `${'a'.repeat(4000)}\n${'b'.repeat(500)}`,
          source: 'test',
        });
        expect(first.status).toBe('queued');
        const [queued]: Array<{ parts_sent: number }> = await db.query(
          `SELECT parts_sent FROM notification_schema.telegram_outbox WHERE id = $1`,
          [first.id],
        );
        expect(queued.parts_sent).toBe(1);
        await db.query(
          `UPDATE notification_schema.telegram_outbox SET next_attempt_at = now() WHERE id = $1`,
          [first.id],
        );
        fetchMock.mockResolvedValueOnce(okResponse({ message_id: 2 }));
        transport.now = () => Date.now() + 5_000;
        expect(await outbox.processDue()).toBe(1);
        const texts = fetchMock.mock.calls.map(
          ([, init]) =>
            (
              JSON.parse(String((init as { body?: string }).body)) as {
                text: string;
              }
            ).text,
        );
        // 1-bo'lak QAYTA yuborilmadi.
        expect(texts.map((text) => text[0])).toEqual(['a', 'b', 'b']);
        const [row]: Array<{ status: string }> = await db.query(
          `SELECT status FROM notification_schema.telegram_outbox WHERE id = $1`,
          [first.id],
        );
        expect(row.status).toBe('sent');
      });

      it('⭐ BOT-3 #4: navbatga tushgan guruh kartasi keyin yuborilsa — message_id kartaga yoziladi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind)
          VALUES (81, '-100555', NULL, 'group')`);
        const fetchMock = makeFetch();
        fetchMock.mockResolvedValueOnce(
          telegramResponse(429, {
            ok: false,
            description: 'Too Many Requests: retry after 1',
            parameters: { retry_after: 1 },
          }),
        );
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          makeTransport(fetchMock, env),
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const first = await outbox.send({
          chatId: '-100555',
          text: 'karta',
          source: 'bot.group_card',
          cardOrderId: '81',
        });
        expect(first.status).toBe('queued');
        await db.query(
          `UPDATE notification_schema.telegram_outbox SET next_attempt_at = now()`,
        );
        fetchMock.mockResolvedValueOnce(okResponse());
        expect(await outbox.processDue()).toBe(1);
        const [card]: Array<{ message_id: string | null }> = await db.query(
          `SELECT message_id FROM notification_schema.telegram_order_cards
            WHERE order_id = 81 AND chat_id = '-100555'`,
        );
        expect(card.message_id).not.toBeNull();
      });

      it('⭐ kassir «⏳» kechikib yuborildi: karta hali chiqmagan → qoralamaga bog`lanadi; karta chiqib bo`lgan → kechikkan «⏳» o`chiriladi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        const runner = db.createQueryRunner();
        try {
          await new TelegramCashierDrafts1716000000285().up(runner);
        } finally {
          await runner.release();
        }
        const fresh = '11111111-1111-4111-8111-111111111111';
        const carded = '22222222-2222-4222-8222-222222222222';
        await db.query(
          `DELETE FROM notification_schema.telegram_cashier_drafts WHERE id IN ($1, $2)`,
          [fresh, carded],
        );
        await db.query(
          `INSERT INTO notification_schema.telegram_cashier_drafts
             (id, chat_id, actor_user_id, status, message_id)
           VALUES ($1, '777', 5, 'parsing', NULL), ($2, '777', 5, 'preview', 900)`,
          [fresh, carded],
        );
        const fetchMock = makeFetch();
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          makeTransport(fetchMock, env),
          makeChannels() as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        // 1) Birinchi urinish yiqiladi (429), keyin yuboriladi — karta hali yo'q.
        fetchMock.mockResolvedValueOnce(
          telegramResponse(429, {
            ok: false,
            description: 'Too Many Requests: retry after 1',
            parameters: { retry_after: 1 },
          }),
        );
        const late = await outbox.send({
          chatId: '777',
          text: '⏳',
          source: 'bot.reply',
          cashierDraftId: fresh,
        });
        expect(late.status).toBe('queued');
        await db.query(
          `UPDATE notification_schema.telegram_outbox SET next_attempt_at = now()`,
        );
        fetchMock.mockResolvedValueOnce(okResponse({ message_id: 501 }));
        expect(await outbox.processDue()).toBe(1);
        let [draft]: Array<{ message_id: string | null }> = await db.query(
          `SELECT message_id FROM notification_schema.telegram_cashier_drafts WHERE id = $1`,
          [fresh],
        );
        expect(String(draft.message_id)).toBe('501');

        // 2) Karta allaqachon alohida chiqqan (message_id = 900) — kechikkan
        // «⏳» o'chiriladi, kartaning xabari o'zgarmaydi.
        fetchMock.mockResolvedValueOnce(okResponse({ message_id: 502 }));
        fetchMock.mockResolvedValueOnce(okResponse(true));
        await outbox.send({
          chatId: '777',
          text: '⏳',
          source: 'bot.reply',
          cashierDraftId: carded,
        });
        [draft] = await db.query(
          `SELECT message_id FROM notification_schema.telegram_cashier_drafts WHERE id = $1`,
          [carded],
        );
        expect(String(draft.message_id)).toBe('900');
        const methods = fetchMock.mock.calls.map(([url]) =>
          String(url).split('/').at(-1),
        );
        expect(methods.at(-1)).toBe('deleteMessage');
        expect(sentBodies(fetchMock).at(-1)).toMatchObject({
          chat_id: '777',
          message_id: 502,
        });
      });
    });

    describe('kanal nofaol (9HIaV80X #1)', () => {
      it('⭐ guruh qatorlari is_active=false, admin xabari bitta', async () => {
        const dispatch = jest.fn().mockResolvedValue({});
        const channels = new BotChannelService(
          db.getRepository(TelegramMarket),
          sessions(),
          { log: jest.fn().mockResolvedValue(undefined) } as never,
          { get: () => ({ dispatch }) } as never,
        );
        const result = await channels.markInactive(
          '-100555',
          'elchi',
          'kicked',
        );
        expect(result.deactivated).toBe(1);
        const [row]: Array<{ is_active: boolean }> = await db.query(
          `SELECT is_active FROM notification_schema.telegram_markets WHERE group_id = '-100555'`,
        );
        expect(row.is_active).toBe(false);
        // (G085w5Qr) sabab + vaqt qatorda.
        const [reasonRow]: Array<{
          inactive_reason: string;
          inactive_at: Date | null;
        }> = await db.query(
          `SELECT inactive_reason, inactive_at FROM notification_schema.telegram_markets WHERE group_id = '-100555'`,
        );
        expect(reasonRow.inactive_reason).toBe('kicked');
        expect(reasonRow.inactive_at).not.toBeNull();
        // CHECK: ro'yxatda yo'q sabab yozilmaydi.
        await expect(
          db.query(
            `UPDATE notification_schema.telegram_markets SET inactive_reason = 'boshqa' WHERE group_id = '-100555'`,
          ),
        ).rejects.toThrow(/CHK_TG_MARKET_INACTIVE_REASON/);
        // 150 qayta up — xavfsiz; down → up qayta tiklaydi (ma'lumot NULL).
        const reasonRunner = db.createQueryRunner();
        try {
          const reasonMigration =
            new TelegramMarketInactiveReason1716000000150();
          await reasonMigration.up(reasonRunner);
          await reasonMigration.down(reasonRunner);
          await reasonMigration.up(reasonRunner);
        } finally {
          await reasonRunner.release();
        }
        // Admin xabari bitta + (BOT-3 #6) market egasiga bitta.
        expect(dispatch).toHaveBeenCalledTimes(2);
        expect(dispatch.mock.calls.map(([dto]) => dto.type)).toEqual([
          'telegram.channel_inactive',
          'telegram.market_channel_inactive',
        ]);
        // Takror — o'zgarish yo'q, qayta xabar yo'q.
        expect(
          (await channels.markInactive('-100555', 'elchi', 'kicked'))
            .deactivated,
        ).toBe(0);
        expect(dispatch).toHaveBeenCalledTimes(2);
      });
    });

    describe('BOT-3 #6 — supergroup migratsiyasi (BotChannelService.migrateChat)', () => {
      beforeAll(async () => {
        const runner = db.createQueryRunner();
        try {
          await new TelegramChats1716000000126().up(runner);
          // (248) filial guruhi ustunlari — TelegramChat entity ularni o'qiydi.
          await new TelegramBranchChats1716000000248().up(runner);
          // (#595 ko'rib chiqish) karta qatorlari ham haqiqiy jadvalda.
          await new TelegramOrderCards1716000000122().up(runner);
        } finally {
          await runner.release();
        }
      });
      const channelsFor = (dispatch = jest.fn().mockResolvedValue({})) =>
        new BotChannelService(
          db.getRepository(TelegramMarket),
          {} as never,
          { log: jest.fn().mockResolvedValue(undefined) } as never,
          { get: () => ({ dispatch }) } as never,
        );

      it('⭐ ulanish (trigger telegram_chats ham) va navbatdagi xabarlar yangi id`ga; `sending` (boshqa urinishda) — faqat chat_id, holati tegilmaydi; yuborilganlar tegilmaydi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (9, '-100900', 'create')`);
        await db.query(`
          INSERT INTO notification_schema.telegram_outbox (bot_slug, chat_id, payload, status)
          VALUES ('elchi', '-100900', '{"text":"a"}', 'pending'),
                 ('elchi', '-100900', '{"text":"b"}', 'sending'),
                 ('elchi', '-100900', '{}', 'sent')`);
        const channels = new BotChannelService(
          db.getRepository(TelegramMarket),
          {} as never,
          { log: jest.fn().mockResolvedValue(undefined) } as never,
          {} as never,
        );
        const moved = await channels.migrateChat('-100900', '-1009009');
        expect(moved).toEqual({ markets: 1, outbox: 2 });
        const [market]: Array<{ group_id: string }> = await db.query(
          `SELECT group_id FROM notification_schema.telegram_markets WHERE market_id = 9`,
        );
        expect(market.group_id).toBe('-1009009');
        const [chat]: Array<{ chat_id: string; is_active: boolean }> =
          await db.query(
            `SELECT chat_id, is_active FROM notification_schema.telegram_chats
              WHERE owner_id = 9`,
          );
        expect(chat).toEqual({ chat_id: '-1009009', is_active: true });
        const outbox: Array<{ chat_id: string; status: string }> =
          await db.query(
            `SELECT chat_id, status FROM notification_schema.telegram_outbox ORDER BY id`,
          );
        expect(outbox).toEqual([
          { chat_id: '-1009009', status: 'pending' },
          // Ikkinchi ishchi uni olmaydi — xabar ikki marta ketmaydi.
          { chat_id: '-1009009', status: 'sending' },
          { chat_id: '-100900', status: 'sent' },
        ]);
        // Takror (kiruvchi xabar ham keldi) — idempotent.
        expect(await channels.migrateChat('-100900', '-1009009')).toEqual({
          markets: 0,
          outbox: 0,
        });
      });

      it('⭐ eski guruh kartalari KO`CHIRILMAYDI (message_id supergroup`da yaroqsiz) — o`chiriladi; yangi chatdagi karta tegilmaydi', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind, status)
          VALUES (71, '-100910', '11', 'group', 'new'),
                 (72, '-100910', '12', 'group', 'new'),
                 (72, '-1009109', '13', 'group', 'new')`);
        await channelsFor().migrateChat('-100910', '-1009109');
        const cards: Array<{ order_id: string; chat_id: string }> =
          await db.query(
            `SELECT order_id::text, chat_id FROM notification_schema.telegram_order_cards
              WHERE order_id IN (71, 72) ORDER BY order_id, chat_id`,
          );
        expect(cards).toEqual([{ order_id: '72', chat_id: '-1009109' }]);
      });

      it('⭐ ikki parallel migrate (javob + kiruvchi xabar) — xatosiz, natija bir xil', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (12, '-100920', 'create')`);
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind, status)
          VALUES (73, '-100920', '14', 'group', 'new')`);
        const results = await Promise.all([
          channelsFor().migrateChat('-100920', '-1009209'),
          channelsFor().migrateChat('-100920', '-1009209'),
        ]);
        expect(results.reduce((sum, r) => sum + r.markets, 0)).toBe(1);
        const [market]: Array<{ group_id: string }> = await db.query(
          `SELECT group_id FROM notification_schema.telegram_markets WHERE market_id = 12`,
        );
        expect(market.group_id).toBe('-1009209');
      });

      it('⭐ «not enough rights» bilan nofaol guruh — bot qayta member/administrator bo`lsa O`ZI qayta faol; chiqarilgan (kicked) — yo`q; market egasiga xabar', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (13, '-100930', 'create'), (14, '-100940', 'create')`);
        const dispatch = jest.fn().mockResolvedValue({});
        const channels = channelsFor(dispatch);
        await channels.markInactive('-100930', 'elchi', 'blocked_on_send');
        await channels.markInactive('-100940', 'elchi', 'kicked');
        // Admin + market egasi (shaxsiy Telegram) xabari.
        expect(dispatch).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'telegram.market_channel_inactive',
            recipient_ids: ['13'],
            // «Profil → Telegram guruhi» — qayta ulash shu yerda.
            link: '/profile',
          }),
        );
        await channels.markActive('-100930', 'elchi');
        await channels.markActive('-100940', 'elchi');
        const rows: Array<{
          market_id: string;
          is_active: boolean;
          inactive_reason: string | null;
        }> = await db.query(
          `SELECT market_id::text, is_active, inactive_reason
             FROM notification_schema.telegram_markets
            WHERE market_id IN (13, 14) ORDER BY market_id`,
        );
        expect(rows).toEqual([
          { market_id: '13', is_active: true, inactive_reason: null },
          { market_id: '14', is_active: false, inactive_reason: 'kicked' },
        ]);
        const [chat]: Array<{ is_active: boolean }> = await db.query(
          `SELECT is_active FROM notification_schema.telegram_chats WHERE chat_id = '-100930'`,
        );
        expect(chat.is_active).toBe(true);
      });

      it('⭐ huquq olingani uchun nofaol guruhdan bot keyin CHIQARILSA — sabab `kicked` ga o`zgaradi, bot qayta qo`shilsa o`zi YOQILMAYDI (egasining kodi chetlab o`tilmaydi)', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (15, '-100950', 'create')`);
        const dispatch = jest.fn().mockResolvedValue({});
        const channels = channelsFor(dispatch);
        await channels.markInactive('-100950', 'elchi', 'blocked_on_send');
        const kicked = await channels.markInactive(
          '-100950',
          'elchi',
          'kicked',
        );
        expect(kicked.deactivated).toBe(1);
        // Market egasiga ikkinchi xabar to'g'ri sabab bilan.
        expect(dispatch.mock.calls.at(-1)?.[0]).toEqual(
          expect.objectContaining({
            type: 'telegram.market_channel_inactive',
            data: expect.objectContaining({ reason: 'kicked' }),
          }),
        );
        await channels.markActive('-100950', 'elchi');
        const [row]: Array<{ is_active: boolean; inactive_reason: string }> =
          await db.query(
            `SELECT is_active, inactive_reason FROM notification_schema.telegram_markets WHERE market_id = 15`,
          );
        expect(row).toEqual({ is_active: false, inactive_reason: 'kicked' });
      });
    });

    describe('BOT-3 #4 — karta band qilish (OrderCardSyncService, haqiqiy SQL)', () => {
      const cardFor = (orderId: string, status = 'new') => ({
        id: orderId,
        order_number: `EL-${orderId}`,
        // 98 — supergroup testi, boshqa market.
        market_id: orderId === '98' ? '16' : '11',
        status,
        total_price: 1000,
        district_name: 'Asaka',
        operator: null,
        show_customer_pii: false,
        customer_name: null,
        customer_phone: null,
      });
      const make = (
        fetchMock = makeFetch(),
        status = 'new',
        channels: unknown = makeChannels(),
      ) => {
        const env = {
          TELEGRAM_BOT_TOKEN: '1234567890:ENV_TOKEN_aaaaaaaaaaaaaaaaaaaaaaaaa',
        };
        const transport = makeTransport(fetchMock, env);
        const outbox = new BotOutboxService(
          db.getRepository(TelegramOutbox),
          transport,
          channels as never,
          {
            get: (key: string) => (env as Record<string, unknown>)[key],
          } as never,
        );
        const current = { status };
        const orders = {
          send: jest.fn((_p: unknown, payload: { order_id: string }) =>
            of({ data: cardFor(payload.order_id, current.status) }),
          ),
        };
        const sync = new OrderCardSyncService(
          db,
          orders as never,
          outbox,
          transport,
          { refreshCardForChat: jest.fn() } as never,
          { log: jest.fn().mockResolvedValue(undefined) } as never,
          { get: () => undefined } as never,
        );
        /** Hodisa + karta ishchisining bitta aylanishi. */
        const run = async (event: OrderStatusEvent) => {
          await sync.sync(event);
          return sync.processDue();
        };
        return { sync, run, outbox, transport, fetchMock, current };
      };
      const creation = (orderId: string) => ({
        order_id: orderId,
        from_status: 'created',
        to_status: 'new',
        market_id: '11',
      });
      const cardRow = async (orderId: string) => {
        const rows: Array<{
          message_id: string | null;
          waiting: boolean;
          status: string | null;
        }> = await db.query(
          `SELECT message_id, sync_requested_at IS NOT NULL AS waiting, status
             FROM notification_schema.telegram_order_cards
            WHERE order_id = $1 AND chat_id = '-100111'`,
          [orderId],
        );
        return rows[0];
      };
      const rateLimited = () =>
        telegramResponse(429, {
          ok: false,
          description: 'Too Many Requests: retry after 1',
          parameters: { retry_after: 1 },
        });
      const due = () =>
        db.query(
          `UPDATE notification_schema.telegram_outbox SET next_attempt_at = now()`,
        );

      beforeAll(async () => {
        const runner = db.createQueryRunner();
        try {
          await new TelegramChats1716000000126().up(runner);
          // (248) filial guruhi ustunlari — TelegramChat entity ularni o'qiydi.
          await new TelegramBranchChats1716000000248().up(runner);
        } finally {
          await runner.release();
        }
        // Trigger telegram_chats ga ham yozadi (market 11, create guruhi).
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (11, '-100111', 'create')`);
      });
      beforeEach(async () => {
        await db.query(`DELETE FROM notification_schema.telegram_outbox`);
      });

      it('⭐ band qilish → 429 navbatda → worker 400 (dead) — band qilish qatori o`chadi', async () => {
        const fetchMock = makeFetch();
        fetchMock.mockResolvedValueOnce(rateLimited()).mockResolvedValueOnce(
          telegramResponse(400, {
            ok: false,
            description: 'Bad Request: chat not found',
          }),
        );
        const { run, outbox } = make(fetchMock);
        await run(creation('91'));
        expect(await cardRow('91')).toMatchObject({ message_id: null });
        await due();
        expect(await outbox.processDue()).toBe(1);
        expect(await cardRow('91')).toBeUndefined();
      });

      it('⭐ navbatda turganda holat o`zgardi — belgi qoladi; outbox yuborgach karta OXIRGI holatga tahrirlanadi', async () => {
        const fetchMock = makeFetch();
        fetchMock.mockResolvedValueOnce(rateLimited());
        const { sync, run, outbox, transport, current } = make(fetchMock);
        await run(creation('92'));
        current.status = 'sold';
        const sold = { order_id: '92', from_status: 'new', to_status: 'sold' };
        expect(await run(sold)).toMatchObject({ sent: 0, edited: 0 });
        expect(await cardRow('92')).toMatchObject({
          message_id: null,
          waiting: true,
        });
        await due();
        // 429 dan keyin karta navbati ham shu guruhda tinadi.
        transport.now = () => Date.now() + 10_000;
        expect(await outbox.processDue()).toBe(1);
        expect((await sync.processDue()).edited).toBe(1);
        expect(await cardRow('92')).toMatchObject({
          status: 'sold',
          waiting: false,
        });
        const methods = fetchMock.mock.calls.map(([url]) =>
          String(url).split('/').pop(),
        );
        expect(methods).toEqual([
          'sendMessage',
          'sendMessage',
          'editMessageText',
        ]);
      });

      it('⭐ yuborish boshlanmay qolgan band qilish (jarayon o`lgan) — keyingi hodisada karta yuboriladi', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind)
          VALUES (93, '-100111', NULL, 'group')`);
        const { run, fetchMock } = make();
        expect((await run(creation('93'))).sent).toBe(1);
        expect((await cardRow('93'))?.message_id).not.toBeNull();
        expect((await run(creation('93'))).sent).toBe(0);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });

      it.each(['pending', 'sending', 'sent'])(
        '⭐ karta xabari outbox`da `%s` (message_id hali yo`q) — ikkinchi karta yuborilmaydi',
        async (status) => {
          await db.query(`
            DELETE FROM notification_schema.telegram_order_cards WHERE order_id = 97`);
          await db.query(`
            INSERT INTO notification_schema.telegram_order_cards
              (order_id, chat_id, message_id, kind, updated_at)
            VALUES (97, '-100111', NULL, 'group', now() - interval '10 minutes')`);
          await db.query(
            `INSERT INTO notification_schema.telegram_outbox
               (bot_slug, chat_id, payload, status, card_order_id, next_attempt_at)
             VALUES ('elchi', '-100111', '{"text":"k"}', $1, 97, now() + interval '1 hour')`,
            [status],
          );
          const { run, fetchMock } = make();
          expect((await run(creation('97'))).sent).toBe(0);
          expect(fetchMock).not.toHaveBeenCalled();
          expect(await cardRow('97')).toMatchObject({ message_id: null });
        },
      );

      it('⭐ (2026-12-20, staging 504) 83 ta karta birdan o`zgardi — hodisalar Telegram`siz tugaydi, ikkinchi guruh darhol yangilanadi, hammasi oxir-oqibat yetadi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_order_cards`);
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (11, '-100112', 'create')`);
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind)
          SELECT 5000 + n, '-100111', n, 'group' FROM generate_series(1, 83) n
          UNION ALL SELECT 5900, '-100112', 900, 'group'`);
        const { sync, transport, fetchMock } = make(makeFetch(), 'cancelled');
        let clock = Date.now();
        transport.now = () => clock;
        const ids = [...Array.from({ length: 83 }, (_, i) => 5001 + i), 5900];
        await Promise.all(
          ids.map((id) =>
            sync.sync({ order_id: String(id), to_status: 'cancelled' }),
          ),
        );
        expect(fetchMock).not.toHaveBeenCalled();
        const edited = (chatId: string) =>
          sentBodies(fetchMock).filter((body) => body.chat_id === chatId);
        await sync.processDue();
        expect(edited('-100112')).toHaveLength(1);
        expect(edited('-100111').length).toBeLessThan(20);
        expect(transport.sleep).not.toHaveBeenCalled();
        for (let i = 0; i < 400 && edited('-100111').length < 83; i += 1) {
          clock += 3_000;
          await sync.processDue();
        }
        expect(
          new Set(edited('-100111').map((body) => String(body.message_id)))
            .size,
        ).toBe(83);
        const [left]: Array<{ n: number }> = await db.query(
          `SELECT count(*)::int AS n FROM notification_schema.telegram_order_cards
            WHERE sync_requested_at IS NOT NULL`,
        );
        expect(left.n).toBe(0);
      });

      it('⭐ #599: yuborilmagan karta (band qilish) supergroup migratsiyasiga uriladi — message_id YANGI chat ostida, takror yaratish hodisasi hech narsa yubormaydi', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_markets (market_id, group_id, group_type)
          VALUES (16, '-100160', 'create')`);
        const fetchMock = makeFetch();
        fetchMock
          .mockResolvedValueOnce(
            telegramResponse(400, {
              ok: false,
              description:
                'Bad Request: group chat was upgraded to a supergroup chat',
              parameters: { migrate_to_chat_id: -1001609 },
            }),
          )
          .mockResolvedValue(okResponse({ message_id: 5151 }));
        const channels = new BotChannelService(
          db.getRepository(TelegramMarket),
          {} as never,
          { log: jest.fn().mockResolvedValue(undefined) } as never,
          {} as never,
        );
        const { run } = make(fetchMock, 'new', channels);
        const event = {
          order_id: '98',
          from_status: 'created',
          to_status: 'new',
          market_id: '16',
        };
        expect((await run(event)).sent).toBe(1);
        const cards: Array<{ chat_id: string; message_id: string | null }> =
          await db.query(
            `SELECT chat_id, message_id FROM notification_schema.telegram_order_cards
              WHERE order_id = 98`,
          );
        expect(cards).toEqual([{ chat_id: '-1001609', message_id: '5151' }]);
        // Takror yaratish hodisasi (telegram_chats ham yangi id'da) — yuborilmaydi.
        expect((await run(event)).sent).toBe(0);
        const sends = fetchMock.mock.calls.filter(([url]) =>
          String(url).endsWith('/sendMessage'),
        );
        expect(sends).toHaveLength(2);
      });

      it('tozalovchi: 1 soatdan eski yetim band qilish o`chadi; navbatdagisi (outbox yoki karta ishchisi) qoladi', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_order_cards
            (order_id, chat_id, message_id, kind, updated_at, sync_requested_at)
          SELECT id, '-100111', NULL, 'group', now() - interval '2 hours', mark
            FROM (VALUES (95, NULL::timestamptz), (96, NULL), (98, now()), (99, now())) t(id, mark)`);
        // 96 — hali yuborilmagan; 99 — yuborilgan, lekin message_id yozilmagan.
        await db.query(`
          INSERT INTO notification_schema.telegram_outbox
            (bot_slug, chat_id, payload, status, card_order_id)
          VALUES ('elchi', '-100111', '{"text":"k"}', 'pending', 96),
                 ('elchi', '-100111', '{}', 'sent', 99)`);
        const result = await new BotMaintenanceService(db).prune();
        expect(result.cardClaims).toBe(2);
        expect(await cardRow('95')).toBeUndefined();
        expect(await cardRow('99')).toBeUndefined();
        expect(await cardRow('96')).toBeDefined();
        expect(await cardRow('98')).toBeDefined();
      });
    });

    describe('BOT-3b — AI fondagi ishchi (telegram_ai_drafts)', () => {
      const makeAi = (parse: jest.Mock, env: Record<string, string> = {}) => {
        const outboxSend = jest.fn().mockResolvedValue({
          id: '1',
          status: 'sent',
          result: { message_id: 77 },
        });
        const ai = new AiOrderService(
          db.getRepository(TelegramAiDraft),
          { request: parse } as never,
          {
            create: jest.fn().mockResolvedValue('a:1234567890abcdef'),
            attachMessage: jest.fn().mockResolvedValue(undefined),
          } as never,
          {
            editMessage: jest.fn().mockResolvedValue(false),
            describe: () => 'err',
          } as never,
          { get: (key: string) => env[key] } as never,
          { send: outboxSend } as never,
        );
        return { ai, outboxSend };
      };
      /** Shaxsiy chat konteksti (AI handleri kabi) — `ai.start` uchun. */
      const privateCtx = (
        outboxSend: jest.Mock,
        updateId: number,
        text: string,
      ) =>
        ({
          chatId: '40',
          fromId: '40',
          isPrivate: true,
          update: {
            update_id: updateId,
            message: {
              message_id: updateId,
              chat: { id: 40, type: 'private' },
              text,
            },
          },
          reply: (body: string) => outboxSend({ chatId: '40', text: body }),
        }) as never;
      const insert = (
        id: string,
        status: string,
        ageMs: number,
        worker: boolean,
      ) =>
        db.query(
          `INSERT INTO notification_schema.telegram_ai_drafts
             (id, chat_id, actor_user_id, status, input, updated_at, worker_at)
           VALUES ($1, '40', 40, $2, '{"text": "x"}',
                   now() - ($3::int * interval '1 millisecond'),
                   CASE WHEN $4 THEN now() - ($3::int * interval '1 millisecond') END)`,
          [id, status, ageMs, worker],
        );

      it('⭐ ishchi olganiga 4 daqiqadan oshgan parsing → failed + «🔁 Qayta urinish»; creating → preview; yangisi tegilmaydi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        await insert(
          '00000000-0000-4000-8000-000000000001',
          'parsing',
          5 * 60_000,
          true,
        );
        await insert(
          '00000000-0000-4000-8000-000000000002',
          'creating',
          5 * 60_000,
          true,
        );
        await insert(
          '00000000-0000-4000-8000-000000000003',
          'parsing',
          30_000,
          true,
        );
        const parse = jest.fn();
        const { ai, outboxSend } = makeAi(parse);
        await ai.tick();
        await ai.idle();
        const rows: Array<{ id: string; status: string }> = await db.query(
          `SELECT id, status FROM notification_schema.telegram_ai_drafts ORDER BY id`,
        );
        expect(rows.map((r) => r.status)).toEqual([
          'failed',
          'preview',
          'parsing',
        ]);
        const texts = outboxSend.mock.calls.map(([m]) => String(m.text));
        expect(texts).toContain(AI_STALE_TEXT);
        // Qotgan qoralama uchun AI QAYTA chaqirilmaydi.
        expect(parse).not.toHaveBeenCalled();
      });

      it('⭐ yig‘ish: 3 ta ketma-ket xabar (2 tasi telefonsiz) — bitta qoralama, bitta AI chaqiruvi, yig‘ish yopiladi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        const parse = jest.fn().mockResolvedValue({
          status: 200,
          body: { data: { ok: true, orders: [] } },
        });
        // Oyna keng: sekin CI runner'da xabarlar orasidagi DB so'rovi
        // 150 ms dan oshib, taymer oraliq tekshiruvdan oldin yonib qolardi.
        const { ai, outboxSend } = makeAi(parse, {
          BOT_AI_COLLECT_MS: '1000',
        });
        const parts: Array<[number, string, boolean]> = [
          [8101, 'Feruza opa, atir 50ml 2 ta, 300 ming', true],
          [8102, '+998 90 123 45 67', true],
          [8103, 'Andijon Asaka, Navoiy ko‘chasi 5', true],
        ];
        for (const [updateId, text, strong] of parts) {
          await ai.start(
            privateCtx(outboxSend, updateId, text),
            '40',
            { text },
            'market',
            { strong },
          );
        }
        const [open]: Array<{ worker_at: Date | null; collecting: string }> =
          await db.query(
            `SELECT worker_at, input->'meta'->>'collecting' AS collecting
               FROM notification_schema.telegram_ai_drafts`,
          );
        expect(open).toEqual({ worker_at: null, collecting: 'true' });
        await ai.idle();
        expect(parse).toHaveBeenCalledTimes(1);
        const form = parse.mock.calls[0][3] as FormData;
        expect(form.get('text')).toBe(parts.map(([, t]) => t).join('\n\n'));
        const rows: Array<{
          status: string;
          collecting: string | null;
          parts: number;
        }> = await db.query(
          `SELECT status, input->'meta'->>'collecting' AS collecting,
                  jsonb_array_length(input->'meta'->'parts')::int AS parts
             FROM notification_schema.telegram_ai_drafts`,
        );
        expect(rows).toEqual([{ status: 'empty', collecting: null, parts: 3 }]);
      });

      it('⭐ yig‘ish: faqat telefonsiz matn — AI chaqirilmaydi, ko‘rsatma, qoralama empty', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        const parse = jest.fn();
        const { ai, outboxSend } = makeAi(parse, { BOT_AI_COLLECT_MS: '100' });
        await ai.start(
          privateCtx(outboxSend, 8201, 'Assalomu alaykum'),
          '40',
          { text: 'Assalomu alaykum' },
          'market',
          { strong: false },
        );
        await ai.idle();
        expect(parse).not.toHaveBeenCalled();
        expect(outboxSend.mock.calls.map(([m]) => String(m.text))).toEqual([
          AI_HINT_TEXT,
        ]);
        const [row]: Array<{ status: string }> = await db.query(
          `SELECT status FROM notification_schema.telegram_ai_drafts`,
        );
        expect(row.status).toBe('empty');
      });

      it('⭐ olinmagan qoralamani ishchi BIR marta oladi (ikki replika — bitta AI chaqiruvi)', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        await insert(
          '00000000-0000-4000-8000-000000000010',
          'parsing',
          10_000,
          false,
        );
        const parse = jest.fn().mockResolvedValue({
          status: 200,
          body: { data: { ok: true, orders: [] } },
        });
        const a = makeAi(parse);
        const b = makeAi(parse);
        await Promise.all([a.ai.tick(), b.ai.tick()]);
        await Promise.all([a.ai.idle(), b.ai.idle()]);
        expect(parse).toHaveBeenCalledTimes(1);
        const [row]: Array<{ status: string }> = await db.query(
          `SELECT status FROM notification_schema.telegram_ai_drafts`,
        );
        expect(row.status).toBe('empty');
      });

      it('⭐ navbatdagi (worker_at NULL) eski qoralama FAILED qilinmaydi — ishchi oladi; 5 s dan yangisi tegilmaydi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        await insert(
          '00000000-0000-4000-8000-000000000020',
          'parsing',
          10 * 60_000,
          false,
        );
        await insert(
          '00000000-0000-4000-8000-000000000021',
          'parsing',
          1_000,
          false,
        );
        const parse = jest.fn().mockResolvedValue({
          status: 200,
          body: { data: { ok: true, orders: [] } },
        });
        const { ai } = makeAi(parse);
        await ai.tick();
        await ai.idle();
        expect(parse).toHaveBeenCalledTimes(1);
        const rows: Array<{ status: string; worker_at: Date | null }> =
          await db.query(
            `SELECT status, worker_at FROM notification_schema.telegram_ai_drafts ORDER BY id`,
          );
        expect(rows.map((r) => r.status)).toEqual(['empty', 'parsing']);
        // Tugagan da'vo bo'shaydi; yangisi hali olinmagan.
        expect(rows.map((r) => r.worker_at)).toEqual([null, null]);
      });

      it('⭐ qotgan deb tiklangan qoralamaning KECH natijasi tashlanadi (da’vo tokeni) — holat va xabar o‘zgarmaydi', async () => {
        await db.query(`DELETE FROM notification_schema.telegram_ai_drafts`);
        await insert(
          '00000000-0000-4000-8000-000000000030',
          'parsing',
          10_000,
          false,
        );
        let release: (v: unknown) => void = () => undefined;
        const parse = jest.fn(
          () =>
            new Promise((resolve) => {
              release = resolve;
            }),
        );
        const { ai, outboxSend } = makeAi(parse);
        await ai.tick();
        // AI ishlayotganda: tiklash (boshqa replika) → failed, keyin qayta urinish da'vosi.
        await db.query(
          `UPDATE notification_schema.telegram_ai_drafts
              SET status = 'failed', worker_at = NULL, worker_token = NULL`,
        );
        release({
          status: 200,
          body: { data: { ok: true, orders: [] } },
        });
        await ai.idle();
        const [row]: Array<{ status: string }> = await db.query(
          `SELECT status FROM notification_schema.telegram_ai_drafts`,
        );
        expect(row.status).toBe('failed');
        expect(outboxSend).not.toHaveBeenCalled();
      });
    });

    describe('replikalararo ketma-ketlik (GL2GgtEc #3)', () => {
      it('⭐ ikki "replika" bitta chatning ishini ustma-ust bajarmaydi', async () => {
        const replicaA = new ChatSequencer(db);
        const replicaB = new ChatSequencer(db);
        const events: string[] = [];
        const task = (name: string) => async () => {
          events.push(`${name}:start`);
          await new Promise((resolve) => setTimeout(resolve, 150));
          events.push(`${name}:end`);
        };
        await Promise.all([
          replicaA.run('900030', task('A')),
          replicaB.run('900030', task('B')),
        ]);
        expect(events).toHaveLength(4);
        // Ikkinchisi birinchisi tugagandan KEYIN boshlanadi.
        expect(events[1]).toMatch(/:end$/);
        expect(events[0].split(':')[0]).toBe(events[1].split(':')[0]);
        // (BOT-3b) qulf bo'shatildi — qator qolmaydi.
        const left: unknown[] = await db.query(
          `SELECT 1 FROM notification_schema.telegram_chat_locks WHERE chat_id = '900030'`,
        );
        expect(left).toEqual([]);
      });

      it('⭐ BOT-3b: ish davomida qulf DB ulanishini (ochiq tranzaksiyani) USHLAMAYDI', async () => {
        const sequencer = new ChatSequencer(db);
        let during: Array<{ n: string }> = [];
        await sequencer.run('900031', async () => {
          during = await db.query(
            `SELECT count(*)::text AS n FROM pg_stat_activity
              WHERE datname = current_database()
                AND state = 'idle in transaction'`,
          );
          const [row]: Array<{ owner: string }> = await db.query(
            `SELECT owner FROM notification_schema.telegram_chat_locks WHERE chat_id = '900031'`,
          );
          expect(row?.owner).toBeTruthy();
        });
        expect(during[0]?.n).toBe('0');
      });

      it('BOT-3b: egasi yiqilgan qulf muddati o`tgach olinadi', async () => {
        await db.query(`
          INSERT INTO notification_schema.telegram_chat_locks (chat_id, owner, lock_until)
          VALUES ('900032', 'dead-replica', now() - interval '1 second')`);
        const ran = jest.fn().mockResolvedValue(undefined);
        await expect(new ChatSequencer(db).run('900032', ran)).resolves.toBe(
          'done',
        );
        expect(ran).toHaveBeenCalledTimes(1);
      });

      it('BOT-3b: o‘zi qoldirgan (bo‘shatilmagan) qulfni ayni replika kutmasdan qayta oladi', async () => {
        const sequencer = new ChatSequencer(db);
        const owner = (sequencer as unknown as { owner: string }).owner;
        await db.query(
          `INSERT INTO notification_schema.telegram_chat_locks (chat_id, owner, lock_until)
           VALUES ('900033', $1, now() + interval '1 minute')`,
          [owner],
        );
        const startedAt = Date.now();
        const ran = jest.fn().mockResolvedValue(undefined);
        await expect(sequencer.run('900033', ran)).resolves.toBe('done');
        expect(ran).toHaveBeenCalledTimes(1);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
      });
    });
  },
);
