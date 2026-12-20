import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CreateNotifications1716000000008 } from '../../../../migrations/1716000000008-CreateNotifications';
import { TelegramDmJobs1716000000302 } from '../../../../migrations/1716000000302-TelegramDmJobs';
import { Notification } from '../entities/notification.entity';
import { TelegramDmService } from './telegram-dm.service';
import {
  DM_MAX_ATTEMPTS,
  DM_MAX_CRASHES,
  TelegramDmWorker,
} from './telegram-dm.worker';

const rmqSendMock = jest.fn();
jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return { ...actual, rmqSend: (...args: unknown[]) => rmqSendMock(...args) };
});

/**
 * 2026-12-20 — shaxsiy Telegram xabarlari navbati (`telegram_dm_jobs`),
 * HAQIQIY Postgres (faqat lokal test bazasi):
 *
 *   BOT_PG_TEST_URI=postgres://postgres@127.0.0.1:55443/elchi_bot_test \
 *     npx jest telegram-dm.worker.pg --runInBand
 * (spec yonma-yon `elchi_dm_jobs_test` bazasini yaratadi.)
 */
const uri = process.env.BOT_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  return ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname);
})();
const DB = 'elchi_dm_jobs_test';

(localTestDatabase ? describe : describe.skip)(
  'TelegramDmWorker — lokal Postgres',
  () => {
    jest.setTimeout(30_000);
    let db: DataSource;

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
        entities: [Notification],
        extra: { max: 10 },
      });
      await db.initialize();
      await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
      const runner = db.createQueryRunner();
      try {
        await new CreateNotifications1716000000008().up(runner);
        const jobs = new TelegramDmJobs1716000000302();
        await jobs.up(runner);
        await jobs.up(runner);
        await jobs.down(runner);
        await jobs.up(runner);
      } finally {
        await runner.release();
      }
    });

    beforeEach(async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await db.query(
        `TRUNCATE notification_schema.notifications, notification_schema.telegram_dm_jobs`,
      );
      // Chat id = 5550000 + foydalanuvchi id.
      rmqSendMock
        .mockReset()
        .mockImplementation(
          (
            _client: unknown,
            _pattern: unknown,
            payload: { user_ids?: string[] },
          ) =>
            Promise.resolve({
              data: Object.fromEntries(
                (payload.user_ids ?? []).map((id) => [
                  id,
                  String(5550000 + Number(id)),
                ]),
              ),
            }),
        );
    });

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
        await db.destroy();
      }
      jest.restoreAllMocks();
    });

    const insert = async (
      recipient: number,
      title: string,
      media = false,
    ): Promise<string> => {
      const [row]: Array<{ id: string }> = await db.query(
        `INSERT INTO notification_schema.notifications
           (recipient_id, type, title, data, delivery)
         VALUES ($1, 'order.sold', $2, $3::jsonb, '{"telegram":"queued"}')
         RETURNING id::text AS id`,
        [
          recipient,
          title,
          JSON.stringify(media ? { telegram_media: ['k'] } : {}),
        ],
      );
      return row.id;
    };
    const status = async (id: string) => {
      const [row]: Array<{ delivery: Record<string, string> }> = await db.query(
        `SELECT delivery FROM notification_schema.notifications WHERE id = $1`,
        [id],
      );
      return row.delivery;
    };
    const jobs = async (): Promise<
      Array<{ id: string; claimed: boolean; attempts: number }>
    > =>
      db.query(
        `SELECT notification_id::text AS id, claimed_at IS NOT NULL AS claimed, attempts
           FROM notification_schema.telegram_dm_jobs ORDER BY notification_id`,
      );
    const make = () => {
      const texts: string[] = [];
      const sendDirectToGroup = jest.fn(
        (input: { message: string; group_id: string }): Promise<unknown> => {
          texts.push(input.message);
          return Promise.resolve({ status: 'sent', result: { message_id: 1 } });
        },
      );
      const dm = new TelegramDmService(
        db.getRepository(Notification),
        {} as never,
        { sendDirectToGroup } as never,
        { get: () => 'bot' } as never,
        {} as never,
        {} as never,
      );
      return {
        dm,
        worker: new TelegramDmWorker(db, dm),
        texts,
        sendDirectToGroup,
      };
    };
    const flush = async (ready: () => boolean) => {
      for (let i = 0; i < 400 && !ready(); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(ready()).toBe(true);
    };

    it('⭐ dispatch bilan bitta tranzaksiyada: rollback → xabar yo`q; commit → yuboriladi, ish yopiladi', async () => {
      const { dm, worker, texts } = make();
      const id = await insert(1, 'Salom');
      await db
        .transaction(async (manager) => {
          await dm.enqueue(manager, [id]);
          throw new Error('rollback');
        })
        .catch(() => undefined);
      expect(await worker.processDue()).toBe(0);
      await db.transaction((manager) => dm.enqueue(manager, [id]));
      expect(await worker.processDue()).toBe(1);
      expect(texts).toEqual(['Salom']);
      expect(await status(id)).toMatchObject({ telegram: 'sent' });
      expect(await jobs()).toEqual([]);
    });

    it('⭐ ikki ishchi bir vaqtda — har xabar BIR marta', async () => {
      const first = make();
      const second = make();
      const ids: string[] = [];
      for (let i = 1; i <= 40; i += 1) ids.push(await insert(i, `m${i}`));
      await first.dm.enqueue(db.manager, ids);
      const counts = await Promise.all([
        first.worker.processDue(),
        second.worker.processDue(),
      ]);
      expect(counts[0] + counts[1]).toBe(40);
      const all = [...first.texts, ...second.texts];
      expect(new Set(all).size).toBe(40);
      expect(all).toHaveLength(40);
    });

    it('⭐ katta video ketayotganda matnli xabarlar kutmaydi', async () => {
      const { dm, worker, texts, sendDirectToGroup } = make();
      let release: () => void = () => undefined;
      sendDirectToGroup.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ status: 'sent', result: null });
          }),
      );
      const video = await insert(1, 'video', true);
      await dm.enqueue(db.manager, [video]);
      const slow = worker.processDue();
      await flush(() => sendDirectToGroup.mock.calls.length === 1);
      const text = await insert(2, 'matn');
      await dm.enqueue(db.manager, [text]);
      // Keyingi aylanish (2 s) band yo'lakni kutmaydi.
      expect(await worker.processDue()).toBe(1);
      expect(texts).toEqual(['matn']);
      expect(await status(video)).toMatchObject({ telegram: 'sending' });
      release();
      expect(await slow).toBe(1);
      expect(await status(video)).toMatchObject({ telegram: 'sent' });
    });

    it('⭐ bir odamning 60 ta xabari boshqalarni kuttirmaydi; o`zinikilar tartib bilan', async () => {
      const { dm, worker, texts } = make();
      const ids: string[] = [];
      for (let i = 1; i <= 60; i += 1) ids.push(await insert(1, `a${i}`));
      for (let i = 2; i <= 6; i += 1) ids.push(await insert(i, `b${i}`));
      await dm.enqueue(db.manager, ids);
      await worker.processDue();
      expect(texts).toHaveLength(65);
      const last = Math.max(
        ...[2, 3, 4, 5, 6].map((i) => texts.indexOf(`b${i}`)),
      );
      expect(last).toBeLessThan(10);
    });

    it('⭐ identity javob bermadi — xabar yo`qolmaydi, kechikib ketadi; uzoq bo`lsa `failed`', async () => {
      const { dm, worker, texts } = make();
      const id = await insert(1, 'Salom');
      await dm.enqueue(db.manager, [id]);
      const healthy = rmqSendMock.getMockImplementation()!;
      rmqSendMock.mockRejectedValue(new Error('timeout'));
      await worker.processDue();
      expect(await status(id)).toMatchObject({ telegram: 'queued' });
      expect(await jobs()).toEqual([{ id, claimed: false, attempts: 1 }]);
      // Muddati kelmaguncha urinilmaydi.
      rmqSendMock.mockImplementation(healthy);
      expect(await worker.processDue()).toBe(0);
      const due = () =>
        db.query(
          `UPDATE notification_schema.telegram_dm_jobs SET next_attempt_at = now()`,
        );
      await due();
      expect(await worker.processDue()).toBe(1);
      expect(texts).toEqual(['Salom']);

      rmqSendMock.mockRejectedValue(new Error('timeout'));
      await dm.enqueue(db.manager, [id]);
      for (let i = 0; i <= DM_MAX_ATTEMPTS; i += 1) {
        await due();
        await worker.processDue();
      }
      expect(await jobs()).toEqual([]);
      expect(await status(id)).toMatchObject({
        telegram: 'failed',
        telegram_error: 'delivery_unavailable',
      });
    });

    it('⭐ jarayon yuborish paytida o`ldi — 2 daqiqadan keyin qayta olinadi; yakunlangani qayta ketmaydi; qayta-qayta yiqitsa to`xtaydi', async () => {
      const { dm, worker, texts } = make();
      const lost = await insert(1, 'yo`qolgan');
      const done = await insert(2, 'ketgan');
      const poison = await insert(3, 'zaharli');
      await dm.enqueue(db.manager, [lost, done, poison]);
      await db.query(
        `UPDATE notification_schema.telegram_dm_jobs
            SET claimed_at = now(), attempts = CASE WHEN notification_id = $1 THEN $2::int ELSE 1 END`,
        [poison, DM_MAX_CRASHES],
      );
      await db.query(
        `UPDATE notification_schema.notifications
            SET delivery = jsonb_build_object('telegram', CASE WHEN id = $1 THEN 'sent' ELSE 'sending' END)`,
        [done],
      );
      expect(await worker.processDue()).toBe(0);
      await db.query(
        `UPDATE notification_schema.telegram_dm_jobs SET claimed_at = now() - interval '3 minutes'`,
      );
      await worker.processDue();
      expect(texts).toEqual(['yo`qolgan']);
      expect(await status(lost)).toMatchObject({ telegram: 'sent' });
      expect(await status(poison)).toMatchObject({ telegram: 'failed' });
      expect(await jobs()).toEqual([]);
    });

    it('⭐ xabar ketdi, ishni yopish yiqildi — ikkinchi marta yuborilmaydi', async () => {
      const { dm, worker, texts } = make();
      const id = await insert(1, 'Salom');
      await dm.enqueue(db.manager, [id]);
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const query = db.query.bind(db) as typeof db.query;
      const spy = jest
        .spyOn(db, 'query')
        .mockImplementation((sql: string, params?: unknown[]) =>
          /^\s*DELETE/.test(sql)
            ? Promise.reject(new Error('baza uzildi'))
            : query(sql, params),
        );
      await worker.processDue();
      spy.mockRestore();
      expect(await jobs()).toEqual([{ id, claimed: true, attempts: 1 }]);
      expect(await worker.processDue()).toBe(0);
      await db.query(
        `UPDATE notification_schema.telegram_dm_jobs SET claimed_at = now() - interval '3 minutes'`,
      );
      await worker.processDue();
      expect(texts).toEqual(['Salom']);
      expect(await status(id)).toMatchObject({ telegram: 'sent' });
      expect(await jobs()).toEqual([]);
    });

    it('⭐ yuborilayotganda qator yangi matn bilan qayta navbatga tushdi — yangisi ham ketadi', async () => {
      const { dm, worker, texts, sendDirectToGroup } = make();
      const id = await insert(1, 'eski');
      await dm.enqueue(db.manager, [id]);
      sendDirectToGroup.mockImplementationOnce(async (input) => {
        texts.push(input.message);
        await db.query(
          `UPDATE notification_schema.notifications
              SET title = 'yangi', delivery = '{"telegram":"queued"}' WHERE id = $1`,
          [id],
        );
        await dm.enqueue(db.manager, [id]);
        return { status: 'sent', result: null };
      });
      expect(await worker.processDue()).toBe(2);
      expect(texts).toEqual(['eski', 'yangi']);
      expect(await jobs()).toEqual([]);
    });

    it('eski navbat hodisasi (deploy paytida qolgan) — ishchi navbatiga o`tadi; yuborilgani o`tmaydi', async () => {
      const { dm, worker, texts } = make();
      const waiting = await insert(1, 'kutayotgan');
      const sent = await insert(2, 'ketgan');
      await db.query(
        `UPDATE notification_schema.notifications
            SET delivery = '{"telegram":"sent"}' WHERE id = $1`,
        [sent],
      );
      await dm.adopt({ notification_ids: [waiting, sent, 'x'] });
      await dm.adopt({ notification_ids: [waiting] });
      expect(await worker.processDue()).toBe(1);
      expect(texts).toEqual(['kutayotgan']);
    });

    it('to`xtashda ketayotgan xabar kutiladi, yangisi olinmaydi', async () => {
      const { dm, worker, texts, sendDirectToGroup } = make();
      let release: () => void = () => undefined;
      sendDirectToGroup.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ status: 'sent', result: null });
          }),
      );
      const first = await insert(1, 'birinchi');
      const second = await insert(1, 'ikkinchi');
      await dm.enqueue(db.manager, [first, second]);
      const run = worker.processDue();
      await flush(() => sendDirectToGroup.mock.calls.length === 1);
      let stopped = false;
      const stop = worker.onModuleDestroy().then(() => (stopped = true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      release();
      await Promise.all([stop, run]);
      expect(texts).toEqual([]);
      expect((await jobs()).map((job) => job.id)).toEqual([second]);
    });
  },
);
