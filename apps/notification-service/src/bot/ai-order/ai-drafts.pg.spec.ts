import { DataSource } from 'typeorm';
import { TelegramAiDrafts1716000000128 } from '../../../../../migrations/1716000000128-TelegramAiDrafts';
import { TelegramChatLocksAiWorker1716000000190 } from '../../../../../migrations/1716000000190-TelegramChatLocksAiWorker';
import { TelegramAiDraft } from '../../entities/telegram-ai-draft.entity';
import { AiOrderService } from './ai-order.service';

/**
 * e7KhaeOO — AI qoralamasi HAQIQIY Postgres'da (faqat lokal test bazasi):
 * migratsiya 128, "✅ Yaratish" parallel bosilsa `preview → creating` faqat
 * BITTA da'vo, muddati o'tgan qoralama da'vo qilinmaydi, tozalash PII'ni
 * o'chiradi.
 *
 *   BOT_PG_TEST_URI=postgres://postgres@127.0.0.1:55443/elchi_bot_test npx jest ai-drafts.pg
 */
const uri = process.env.BOT_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return ['127.0.0.1', 'localhost'].includes(url.hostname);
})();
const DB = 'elchi_ai_drafts_test';

(localTestDatabase ? describe : describe.skip)(
  'telegram_ai_drafts — lokal Postgres (e7KhaeOO)',
  () => {
    jest.setTimeout(30_000);
    let db: DataSource;
    let claim: (
      id: string,
      from: string[],
      to: string,
    ) => Promise<TelegramAiDraft | null>;
    /** Har buyurtma alohida karta (ega 2026-12-09) — xom SQL yo'llari. */
    let cardsApi: {
      splitCards: (
        draft: TelegramAiDraft,
        batch: string,
      ) => Promise<TelegramAiDraft[] | null>;
      activeBatch: (draft: TelegramAiDraft) => Promise<string | null>;
      batchCards: (chatId: string, batch: string) => Promise<TelegramAiDraft[]>;
      mergeMeta: (id: string, patch: Record<string, unknown>) => Promise<void>;
    };

    beforeAll(async () => {
      const admin = new DataSource({ type: 'postgres', url: uri });
      await admin.initialize();
      const exists: unknown[] = await admin.query(
        `SELECT 1 FROM pg_database WHERE datname = $1`,
        [DB],
      );
      if (!exists.length) await admin.query(`CREATE DATABASE ${DB}`);
      await admin.destroy();
      const url = new URL(uri!);
      url.pathname = `/${DB}`;
      db = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: 'notification_schema',
        entities: [TelegramAiDraft],
        extra: { max: 10 },
      });
      await db.initialize();
      await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
      await db.query('CREATE SCHEMA notification_schema');
      const runner = db.createQueryRunner();
      try {
        await new TelegramAiDrafts1716000000128().up(runner);
        await new TelegramAiDrafts1716000000128().up(runner);
        // (BOT-3b) worker_at ustuni — da'vo uni NULL qiladi.
        await new TelegramChatLocksAiWorker1716000000190().up(runner);
      } finally {
        await runner.release();
      }
      const service = new AiOrderService(
        db.getRepository(TelegramAiDraft),
        {} as never,
        {} as never,
        {} as never,
        { get: () => undefined } as never,
        {} as never,
      );
      cardsApi = service as unknown as typeof cardsApi;
      claim = (id, from, to) =>
        (
          service as unknown as {
            claim: (
              i: string,
              f: string[],
              t: string,
            ) => Promise<TelegramAiDraft | null>;
          }
        ).claim(id, from, to);
    });

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
        await db.destroy();
      }
    });

    const insert = async (id: string, expired = false) => {
      await db.query(
        `INSERT INTO notification_schema.telegram_ai_drafts
           (id, chat_id, actor_user_id, status, input, orders, expires_at)
         VALUES ($1, '40', 40, 'preview', '{"text":"Ali +998901234567"}'::jsonb,
                 '[{"index":0,"customer_name":"Ali"}]'::jsonb,
                 ${expired ? "now() - interval '1 minute'" : "now() + interval '24 hours'"})`,
        [id],
      );
    };

    it('⭐ "Yaratish" 5 marta parallel — faqat BITTA da’vo (preview → creating), jsonb tiklanadi', async () => {
      const id = '0f0f0f0f-0000-4000-8000-000000000001';
      await insert(id);
      const results = await Promise.all(
        Array.from({ length: 5 }, () => claim(id, ['preview'], 'creating')),
      );
      const won = results.filter(Boolean);
      expect(won).toHaveLength(1);
      expect(won[0]).toEqual(
        expect.objectContaining({
          status: 'creating',
          orders: [{ index: 0, customer_name: 'Ali' }],
        }),
      );
    });

    it('muddati o‘tgan qoralama — da’vo qilinmaydi ("eskirgan")', async () => {
      const id = '0f0f0f0f-0000-4000-8000-000000000002';
      await insert(id, true);
      expect(await claim(id, ['preview'], 'creating')).toBeNull();
    });

    describe('alohida kartalar (ega 2026-12-09)', () => {
      const PARENT = '0f0f0f0f-0000-4000-8000-0000000000c1';
      const OTHER = '0f0f0f0f-0000-4000-8000-0000000000c2';
      const AI_DRAFT = '0f0f0f0f-0000-4000-8000-0000000000a1';
      const row = (id: string) =>
        db.getRepository(TelegramAiDraft).findOneByOrFail({ id });

      beforeAll(async () => {
        await db.query(
          `INSERT INTO notification_schema.telegram_ai_drafts
             (id, chat_id, actor_user_id, status, ai_draft_id, input, orders, expires_at)
           VALUES ($1, '77', 40, 'preview', $2,
                   '{"text":"uchta","meta":{"parts":[{"u":1,"m":1,"t":"uchta"}],"wallet":{"x":1}}}'::jsonb,
                   '[{"index":0,"customer_name":"Ali"},{"index":1,"customer_name":"Vali"},{"index":2,"customer_name":"Gani"}]'::jsonb,
                   now() + interval '24 hours')`,
          [PARENT, AI_DRAFT],
        );
      });

      it('⭐ splitCards: har buyurtma o‘z qatori, asl indeks, ai_draft_id; ota — birinchi buyurtma', async () => {
        const parent = await row(PARENT);
        const cards = await cardsApi.splitCards(parent, PARENT);
        expect(cards).toHaveLength(3);
        const stored = await cardsApi.batchCards('77', PARENT);
        expect(stored.map((d) => d.id)).toEqual(cards!.map((d) => d.id));
        expect(
          stored.map((d) => (d.orders as Array<{ index: number }>)[0].index),
        ).toEqual([0, 1, 2]);
        expect(stored.every((d) => d.orders!.length === 1)).toBe(true);
        expect(stored.every((d) => d.ai_draft_id === AI_DRAFT)).toBe(true);
        expect(stored.map((d) => d.status)).toEqual([
          'preview',
          'preview',
          'preview',
        ]);
        expect(stored[0].input.meta).toEqual(
          expect.objectContaining({
            batch: PARENT,
            of: 3,
            cards: cards!.map((d) => d.id),
            wallet: { x: 1 },
          }),
        );
        // Bola kartada xabar bo'laklari / ro'yxat yo'q.
        expect(stored[1].input.meta).toEqual({
          batch: PARENT,
          of: 3,
          wallet: { x: 1 },
        });
        // Qayta chaqiruv (takror) — yangi qator yaratmaydi.
        expect(
          await cardsApi.splitCards(await row(PARENT), PARENT),
        ).toHaveLength(3);
        expect(await cardsApi.batchCards('77', PARENT)).toHaveLength(3);
      });

      it('mergeMeta: meta kalitlari qo‘shiladi, qolgani saqlanadi', async () => {
        await cardsApi.mergeMeta(PARENT, { summary_id: '205' });
        const meta = (await row(PARENT)).input.meta!;
        expect(meta.summary_id).toBe('205');
        expect(meta.batch).toBe(PARENT);
        expect(meta.parts).toHaveLength(1);
        expect((await row(PARENT)).input.text).toBe('uchta');
      });

      it('activeBatch: shu chatdagi ochiq guruh; boshqa chat / eski / yopilgani — yo‘q', async () => {
        await db.query(
          `INSERT INTO notification_schema.telegram_ai_drafts
             (id, chat_id, actor_user_id, status, input, expires_at)
           VALUES ($1, '77', 40, 'parsing', '{}'::jsonb, now() + interval '24 hours')`,
          [OTHER],
        );
        const next = await row(OTHER);
        expect(await cardsApi.activeBatch(next)).toBe(PARENT);
        expect(
          await cardsApi.activeBatch({ ...next, chat_id: '78' }),
        ).toBeNull();
        expect(
          await cardsApi.activeBatch({ ...next, actor_user_id: '41' }),
        ).toBeNull();
        // 30 daqiqadan eski guruhga qo'shilmaydi.
        await db.query(
          `UPDATE notification_schema.telegram_ai_drafts
              SET updated_at = now() - interval '31 minutes'
            WHERE chat_id = '77' AND id <> $1`,
          [OTHER],
        );
        expect(await cardsApi.activeBatch(next)).toBeNull();
        await db.query(
          `UPDATE notification_schema.telegram_ai_drafts
              SET updated_at = now(), status = 'cancelled'
            WHERE chat_id = '77' AND id <> $1`,
          [OTHER],
        );
        expect(await cardsApi.activeBatch(next)).toBeNull();
        // Bekor qilingan kartalar ham xulosada sanaladi.
        expect(await cardsApi.batchCards('77', PARENT)).toHaveLength(3);
        expect(await cardsApi.batchCards('77', 'yomon-id')).toEqual([]);
      });
    });

    it('tozalash: muddati o‘tganlar (PII) o‘chadi, faollar qoladi', async () => {
      await db.query(
        `DELETE FROM notification_schema.telegram_ai_drafts WHERE chat_id = '77'`,
      );
      await db.query(
        `DELETE FROM "notification_schema"."telegram_ai_drafts" WHERE "expires_at" < now()`,
      );
      const rows: Array<{ id: string }> = await db.query(
        `SELECT id::text FROM notification_schema.telegram_ai_drafts ORDER BY id`,
      );
      expect(rows.map((row) => row.id)).toEqual([
        '0f0f0f0f-0000-4000-8000-000000000001',
      ]);
    });
  },
);
