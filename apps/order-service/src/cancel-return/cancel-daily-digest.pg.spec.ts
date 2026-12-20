/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { OutboxEvent, OutboxService } from '@app/common';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';
import { CancelReturnHandoverReminder1716000000174 } from '../../../../migrations/1716000000174-CancelReturnHandoverReminder';
import {
  CANCEL_DAILY_DIGEST_LOCK,
  CancelDailyDigestService,
} from './cancel-daily-digest.service';
import { CancelDailyDigestScheduler } from './cancel-daily-digest.scheduler';
import {
  cancelDailyDigestSlot,
  readCancelDailyDigestConfig,
} from './cancel-daily-digest';

/**
 * Kunlik bekorlar jamlanmasi HAQIQIY Postgres'da (ega, 2026-12-20: «marketlarga
 * kuniga bir marta bugun kelgan jami bekor buyurtmalari haqida»):
 *   - market bo'yicha BITTA outbox yozuvi; yangilik yo'q — xabar yo'q;
 *   - kecha 20:00 dan keyingi bekor bugun sanaladi, ertaga qayta sanalmaydi;
 *   - `cancelled → cancelled (sent)`, bekorligi qaytarilgan, yashirin
 *     (intake_hidden), o'chirilgan — sanalmaydi; ombor posilkasi — olib
 *     ketiladiganlar orasida yo'q;
 *   - ikki replika / qayta ishga tushish — o'sha barqaror id (bitta xabar);
 *   - outbox yiqilsa — belgi ham qaytadi.
 *
 * O'z vaqtinchalik bazasi (oxirida o'chiriladi); URI faqat ulanish uchun:
 *   CANCEL_DIGEST_PG_TEST_URI=postgres://postgres@127.0.0.1:<port>/elchi_e_test
 */
const uri = process.env.CANCEL_DIGEST_PG_TEST_URI;
const isLocal = (() => {
  if (!uri) return false;
  return ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname);
})();

type Row = Record<string, any>;

const ORDER = 'order_schema';
const BRANCH = 'branch_schema';
const HQ_ID = '1';
const DAY_MS = 24 * 60 * 60 * 1000;
/** Toshkent vaqti → Date. */
const tashkent = (iso: string) => new Date(`${iso}+05:00`);
const NOW = tashkent('2026-12-20T20:03:00');
const CONFIG = readCancelDailyDigestConfig(() => undefined);
const slotAt = (now: Date) => cancelDailyDigestSlot(now, CONFIG)!;

(isLocal ? describe : describe.skip)(
  'Kunlik bekorlar jamlanmasi (pg, 2026-12-20)',
  () => {
    const dbName = `spec_cdigest_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;

    const q = async (sql: string, params?: unknown[]): Promise<Row[]> => {
      const rows: Row[] = await db.query(sql, params);
      return rows;
    };

    const insertOrder = async (values: Row = {}): Promise<string> => {
      const row = {
        market_id: '37',
        customer_id: '500',
        status: 'cancelled',
        holder_type: 'COURIER',
        holder_courier_id: '26',
        post_id: '900',
        last_handover_at: tashkent('2026-12-15T10:00:00'),
        ...values,
      };
      const keys = Object.keys(row);
      const [inserted] = await q(
        `INSERT INTO "${ORDER}"."orders" (${keys.map((k) => `"${k}"`).join(', ')})
         VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING "id"::text AS "id"`,
        keys.map((k) => row[k as keyof typeof row]),
      );
      return String(inserted.id);
    };

    const track = (
      orderId: string,
      from: string | null,
      to: string,
      at: string,
      action: string | null = null,
    ) =>
      q(
        `INSERT INTO "${ORDER}"."order_tracking"
           ("order_id", "from_status", "to_status", "action", "changed_by",
            "changed_by_role", "created_at")
         VALUES ($1, $2, $3, $4, '9', 'courier', $5)`,
        [orderId, from, to, action, tashkent(at)],
      );

    /** Kuryerda turgan, `at` da bekor bo'lgan buyurtma. */
    const cancelledAt = async (at: string, values: Row = {}) => {
      const id = await insertOrder(values);
      await track(id, 'waiting', 'cancelled', at);
      return id;
    };

    /** Ofis/filialda turgan bekor: oldin bekor bo'lgan, `at` da qabul qilingan. */
    const arrivedAt = async (at: string, values: Row = {}) => {
      const id = await insertOrder({
        holder_type: 'HQ',
        holder_courier_id: null,
        ...values,
      });
      await track(id, 'waiting', 'cancelled', '2026-12-10T12:00:00');
      await track(
        id,
        'cancelled (sent)',
        'cancelled',
        at,
        'cancelled_post_received',
      );
      return id;
    };

    const outboxRows = () =>
      q(
        `SELECT "target", "pattern", "payload" FROM "${ORDER}"."outbox_events" ORDER BY "id"`,
      );

    const notifiedAt = async (id: string) => {
      const [row] = await q(
        `SELECT "handover_notified_at", "handover_escalated_at", "status"::text AS status
           FROM "${ORDER}"."orders" WHERE "id" = $1`,
        [id],
      );
      return row;
    };

    const makeService = (outbox?: OutboxService) =>
      new CancelDailyDigestService(
        db.getRepository(Order),
        db.getRepository(OrderTracking),
        outbox ?? new OutboxService(db.getRepository(OutboxEvent)),
        { getHqBranchId: () => Promise.resolve(HQ_ID) } as never,
      );

    beforeAll(async () => {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      admin = new DataSource({ type: 'postgres', url: uri });
      await admin.initialize();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(uri!);
      url.pathname = `/${dbName}`;
      db = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: ORDER,
        entities: [
          Order,
          OrderItem,
          OrderTracking,
          OrderCustodyEvent,
          Branch,
          OutboxEvent,
        ],
        synchronize: false,
        extra: { max: 6 },
      });
      await db.initialize();
      await db.query(`CREATE SCHEMA "${ORDER}"`);
      await db.query(`CREATE SCHEMA "${BRANCH}"`);
      await db.synchronize();
      await db.query(
        `INSERT INTO "${BRANCH}"."branches" ("id", "name") VALUES
           (${HQ_ID}, 'Bosh ofis <HQ>'), (10, 'Navoiy filiali')`,
      );
    }, 60_000);

    afterAll(async () => {
      jest.restoreAllMocks();
      if (db?.isInitialized) await db.destroy();
      if (!admin?.isInitialized) return;
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.destroy();
    });

    beforeEach(async () => {
      await q(`DELETE FROM "${ORDER}"."outbox_events"`);
      await q(`DELETE FROM "${ORDER}"."order_tracking"`);
      await q(`DELETE FROM "${ORDER}"."orders"`);
    });

    it('⭐ market bo‘yicha BITTA xabar: bekorlar, yetib kelganlar va joylar; yangiligi yo‘q marketga — xabar yo‘q', async () => {
      // Market 37: 2 ta bekor (kuryerda), 2 ta ofisga / 1 ta filialga keldi,
      // 1 tasi filialda 5 kundan beri (faqat «tayyor» ga kiradi).
      await cancelledAt('2026-12-20T11:00:00');
      await cancelledAt('2026-12-20T15:30:00');
      await arrivedAt('2026-12-20T09:00:00');
      await arrivedAt('2026-12-20T18:00:00');
      await arrivedAt('2026-12-20T12:00:00', {
        holder_type: 'BRANCH',
        holder_branch_id: '10',
      });
      const old = await arrivedAt('2026-12-15T12:00:00', {
        holder_type: 'BRANCH',
        holder_branch_id: '10',
      });
      // Market 38: faqat eskidan kutayotgani bor — bugun gap yo'q.
      const silent = await arrivedAt('2026-12-15T12:00:00', {
        market_id: '38',
      });
      // Market 39: bekor yo'q, faqat ofisga keldi.
      await arrivedAt('2026-12-20T10:00:00', { market_id: '39' });

      await expect(makeService().run(slotAt(NOW), NOW)).resolves.toEqual({
        locked: true,
        markets: 2,
        marked: 5,
      });

      const rows = await outboxRows();
      expect(rows.map((row) => [row.target, row.pattern])).toEqual([
        ['NOTIFICATION', 'notification.dispatch'],
        ['NOTIFICATION', 'notification.dispatch'],
      ]);
      const [m37, m39] = rows.map((row) => row.payload);
      expect(m37).toMatchObject({
        type: 'order.cancel_daily_digest',
        priority: 'normal',
        title: 'Bugungi bekorlar: 2 ta',
        recipient_ids: ['37'],
        group_key: 'cancel_daily:37:2026-12-20',
        channels: ['in_app', 'realtime', 'push', 'telegram'],
        link: '/new-orders/cancelled/37',
        data: { cancelled: 2, arrived: 3, waiting: 4 },
        telegram: { market_id: '37', group_type: 'cancel' },
      });
      expect(m37.body).toBe(
        "2 ta buyurtma bekor bo'ldi, 3 ta bekor buyurtma ofis yoki filialga yetib keldi (kecha 20:00 dan beri). " +
          'Olib ketishga tayyor: 4 ta (Bosh ofis <HQ>: 2, Navoiy filiali: 2).',
      );
      // Telegram — HTML: joy nomi escape qilinadi.
      expect(m37.telegram.text).toContain('• Bosh ofis &lt;HQ&gt;: 2 ta');
      expect(m39).toMatchObject({
        title: 'Ofis yoki filialga 1 ta bekor buyurtma keldi',
        recipient_ids: ['39'],
        data: { cancelled: 0, arrived: 1, waiting: 1 },
      });

      // Xabar olgan marketning kutayotganlari belgilanadi; holat o'zgarmaydi.
      expect(await notifiedAt(old)).toMatchObject({
        handover_notified_at: NOW,
        handover_escalated_at: null,
        status: 'cancelled',
      });
      expect((await notifiedAt(silent)).handover_notified_at).toBeNull();
    });

    it('⭐ kecha 21:00 dagi bekor — bugungi jamlanmada BIR marta, ertangisida yo‘q; 20:01 dagisi — ertaga', async () => {
      await cancelledAt('2026-12-19T21:00:00');
      // Chegara: aynan kecha 20:00 — bugunniki; 19:59 — kechaniki edi.
      await cancelledAt('2026-12-19T20:00:00');
      await cancelledAt('2026-12-19T19:59:00');
      await cancelledAt('2026-12-20T20:01:00', { market_id: '38' });

      await makeService().run(slotAt(NOW), NOW);
      const today = (await outboxRows()).map((row) => row.payload);
      expect(today.map((p) => [p.data.market_id, p.data.cancelled])).toEqual([
        ['37', 2],
      ]);

      await q(`DELETE FROM "${ORDER}"."outbox_events"`);
      const tomorrow = new Date(NOW.getTime() + DAY_MS);
      await makeService().run(slotAt(tomorrow), tomorrow);
      const next = (await outboxRows()).map((row) => row.payload);
      expect(next.map((p) => [p.data.market_id, p.data.cancelled])).toEqual([
        ['38', 1],
      ]);
    });

    it('⭐ qayta sanalmaydi: bekor pochta bosqichlari, bekorligi qaytarilgan, ikki marta bekor; yashirin / o‘chirilgan — umuman yo‘q', async () => {
      // Kechagi bekor bugun pochtaga chiqdi va qabul qilinmay qaytdi.
      const sent = await insertOrder({ status: 'cancelled (sent)' });
      await track(sent, 'waiting', 'cancelled', '2026-12-18T12:00:00');
      await track(
        sent,
        'cancelled',
        'cancelled (sent)',
        '2026-12-20T09:00:00',
        'cancelled_sent',
      );
      await track(
        sent,
        'cancelled (sent)',
        'cancelled',
        '2026-12-20T10:00:00',
        'cancelled_post_unreceived',
      );
      // Bugun bekor bo'ldi, keyin qaytarildi — hozir yana yetkazilmoqda.
      await cancelledAt('2026-12-20T09:00:00', { status: 'waiting' });
      // Bekor → qaytarildi → yana bekor: BITTA buyurtma.
      const twice = await cancelledAt('2026-12-20T09:00:00');
      await track(twice, 'cancelled', 'waiting', '2026-12-20T10:00:00');
      await track(twice, 'waiting', 'cancelled', '2026-12-20T11:00:00');
      // Qisman sotuv qoldig'i: bekor holatda yaratiladi (from yo'q).
      const remainder = await insertOrder();
      await track(remainder, null, 'cancelled', '2026-12-20T12:00:00');
      // Bugun bekor bo'lib, shu kuni marketga ham topshirilgan — sanaladi.
      await cancelledAt('2026-12-20T12:30:00', {
        status: 'closed',
        holder_type: 'MARKET',
        holder_courier_id: null,
      });
      await cancelledAt('2026-12-20T09:00:00', { intake_hidden: true });
      await cancelledAt('2026-12-20T09:00:00', { is_deleted: true });
      await arrivedAt('2026-12-20T09:00:00', { intake_hidden: true });

      await makeService().run(slotAt(NOW), NOW);
      const [row, ...rest] = await outboxRows();
      expect(rest).toEqual([]);
      expect(row.payload.data).toMatchObject({
        cancelled: 3,
        arrived: 0,
        waiting: 0,
      });
      expect(row.payload.body).toBe(
        "3 ta buyurtma bekor bo'ldi (kecha 20:00 dan beri).",
      );
    });

    it('ombor posilkasi marketga emas, omborga qaytadi — «yetib keldi» va «tayyor» ga kirmaydi', async () => {
      await arrivedAt('2026-12-20T09:00:00', {
        fulfillment_source: 'WAREHOUSE',
      });
      await expect(makeService().run(slotAt(NOW), NOW)).resolves.toMatchObject({
        markets: 0,
        marked: 0,
      });
      expect(await outboxRows()).toEqual([]);
    });

    it('⭐ scheduler ikki marta va ikki replikada — har xabarning id si bir xil (notification-service ikkinchisini tashlaydi)', async () => {
      await cancelledAt('2026-12-20T11:00:00');
      const scheduler = () =>
        new CancelDailyDigestScheduler(makeService(), {
          get: () => undefined,
        } as never);

      const first = scheduler();
      await first.tick(NOW);
      expect(await outboxRows()).toHaveLength(1);
      // Shu jarayonda keyingi tik — DB'ga ham bormaydi.
      const later = new Date(NOW.getTime() + 10 * 60_000);
      await expect(first.tick(later)).resolves.toBeNull();
      expect(await outboxRows()).toHaveLength(1);

      // Qayta ishga tushgan servis va parallel replika.
      await Promise.all([scheduler().tick(later), scheduler().tick(later)]);
      const ids = (await outboxRows()).map(
        (row) => row.payload.client_request_id,
      );
      expect(ids.length).toBeGreaterThan(1);
      expect(new Set(ids).size).toBe(1);
    });

    it('boshqa replika ishlayapti (qulf band) — hech narsa, keyingi tikda qayta uriniladi', async () => {
      await cancelledAt('2026-12-20T11:00:00');
      const scheduler = new CancelDailyDigestScheduler(makeService(), {
        get: () => undefined,
      } as never);
      const runner = db.createQueryRunner();
      await runner.connect();
      await runner.startTransaction();
      try {
        await runner.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          CANCEL_DAILY_DIGEST_LOCK,
        ]);
        await expect(scheduler.tick(NOW)).resolves.toEqual({
          locked: false,
          markets: 0,
          marked: 0,
        });
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
      expect(await outboxRows()).toEqual([]);
      await expect(
        scheduler.tick(new Date(NOW.getTime() + 10 * 60_000)),
      ).resolves.toMatchObject({ locked: true, markets: 1 });
    });

    it('outbox yozuvi yiqilsa — belgi ham yo‘q (rollback), keyingi tikda yuboriladi', async () => {
      const waiting = await arrivedAt('2026-12-20T09:00:00');
      const failing = {
        enqueue: jest.fn().mockRejectedValue(new Error('outbox down')),
      } as unknown as OutboxService;
      await expect(makeService(failing).run(slotAt(NOW), NOW)).rejects.toThrow(
        'outbox down',
      );
      expect((await notifiedAt(waiting)).handover_notified_at).toBeNull();
      await expect(makeService().run(slotAt(NOW), NOW)).resolves.toMatchObject({
        markets: 1,
        marked: 1,
      });
    });

    it('handover_notified_at — BIRINCHI marta aytilgan payt: keyingi kungi jamlanma ustiga yozmaydi', async () => {
      const waiting = await arrivedAt('2026-12-20T09:00:00');
      await makeService().run(slotAt(NOW), NOW);
      await cancelledAt('2026-12-21T09:00:00');
      const tomorrow = new Date(NOW.getTime() + DAY_MS);
      await expect(
        makeService().run(slotAt(tomorrow), tomorrow),
      ).resolves.toMatchObject({ markets: 1, marked: 0 });
      expect((await notifiedAt(waiting)).handover_notified_at).toEqual(NOW);
    });

    // Eski eslatma bilan birga yozilgan edi; ustunlar va indeks QOLADI.
    it('migratsiya 174: down → ustun va indeks yo‘q; up (2 marta) → bor', async () => {
      const migration = new CancelReturnHandoverReminder1716000000174(ORDER);
      const columns = () =>
        q(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = 'orders'
              AND column_name IN ('handover_notified_at', 'handover_escalated_at')
            ORDER BY column_name`,
          [ORDER],
        );
      const index = () =>
        q(
          `SELECT indexdef FROM pg_indexes
            WHERE schemaname = $1 AND indexname = 'IDX_orders_cancel_return_waiting'`,
          [ORDER],
        );
      const runner = db.createQueryRunner();
      try {
        await migration.down(runner);
        expect(await columns()).toEqual([]);
        expect(await index()).toEqual([]);
        await migration.up(runner);
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      expect((await columns()).map((row) => row.column_name)).toEqual([
        'handover_escalated_at',
        'handover_notified_at',
      ]);
      expect((await index())[0].indexdef).toContain('(market_id)');
    });
  },
);
