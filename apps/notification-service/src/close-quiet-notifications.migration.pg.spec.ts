import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { NOTIFICATION_TYPES } from '@app/common';
import {
  CLOSED_NOTIFICATION_TYPES,
  CloseQuietNotifications1716000000301,
} from '../../../migrations/1716000000301-CloseQuietNotifications';

/**
 * Migratsiya 301 — endi o'qilmagan qator ochmaydigan turlarning eski
 * o'qilmaganlari «o'qilgan» bo'ladi; qolgan hamma narsa joyida. HAQIQIY
 * Postgres, o'z vaqtinchalik bazasi (oxirida o'chiriladi);
 * `NOTIFICATION_PG_TEST_URI` faqat ulanish uchun.
 */
const pgUri = process.env.NOTIFICATION_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

it('ro‘yxat katalog bilan mos: hamma quiet / none tur va olib tashlangan eslatma', () => {
  const quiet = NOTIFICATION_TYPES.filter((entry) => entry.inbox !== 'row').map(
    (entry) => entry.key,
  );
  expect([...CLOSED_NOTIFICATION_TYPES].sort()).toEqual(
    [...quiet, 'order.cancel_return_reminder'].sort(),
  );
});

describePg('Migratsiya 301 — eski o‘qilmaganlarni yopish', () => {
  const dbName = `spec_nquiet_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
  let admin: DataSource;
  let db: DataSource;

  const run = async (batch?: number) => {
    const runner = db.createQueryRunner();
    try {
      await new CloseQuietNotifications1716000000301(batch).up(runner);
    } finally {
      await runner.release();
    }
  };

  const rows = (): Promise<
    Array<{ type: string; is_read: boolean; read_at: Date | null }>
  > =>
    db.query(
      `SELECT "type", "is_read", "read_at"
         FROM "notification_schema"."notifications" ORDER BY "id"`,
    );

  const insert = (type: string, isRead = false, readAt: Date | null = null) =>
    db.query(
      `INSERT INTO "notification_schema"."notifications"
         ("recipient_id", "type", "title", "is_read", "read_at")
       VALUES (37, $1, 'T', $2, $3)`,
      [type, isRead, readAt],
    );

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url: pgUri });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(pgUri!);
    url.pathname = `/${dbName}`;
    db = new DataSource({ type: 'postgres', url: url.toString() });
    await db.initialize();
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (!admin?.isInitialized) return;
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await admin.destroy();
  });

  it('jadval yo‘q (yangi baza) — xatosiz o‘tadi', async () => {
    await expect(run()).resolves.toBeUndefined();
  });

  it('⭐ faqat ro‘yxatdagi turlarning o‘qilmaganlari; muhim xabarlar va eski read_at o‘zgarmaydi; hech narsa o‘chmaydi; takror — bo‘sh', async () => {
    await db.query(`
      CREATE SCHEMA "notification_schema";
      CREATE TABLE "notification_schema"."notifications" (
        "id" BIGSERIAL PRIMARY KEY,
        "recipient_id" BIGINT NOT NULL,
        "type" VARCHAR NOT NULL,
        "title" VARCHAR NOT NULL,
        "is_read" BOOLEAN NOT NULL DEFAULT false,
        "read_at" TIMESTAMPTZ
      );
    `);
    const before = new Date('2026-12-01T00:00:00Z');
    for (const type of CLOSED_NOTIFICATION_TYPES) await insert(type);
    await insert('order.cancelled', true, before);
    await insert('finance.payment_received');
    await insert('order.sold_cheaper');
    await insert('order.cancel_daily_digest');

    // Partiya 3 ta — sahifalash hech qaysi qatorni tashlab ketmaydi.
    await run(3);

    const after = await rows();
    expect(after).toHaveLength(CLOSED_NOTIFICATION_TYPES.length + 4);
    const closed = after.slice(0, CLOSED_NOTIFICATION_TYPES.length);
    expect(closed.every((row) => row.is_read && row.read_at)).toBe(true);
    expect(after.slice(CLOSED_NOTIFICATION_TYPES.length)).toEqual([
      { type: 'order.cancelled', is_read: true, read_at: before },
      { type: 'finance.payment_received', is_read: false, read_at: null },
      { type: 'order.sold_cheaper', is_read: false, read_at: null },
      { type: 'order.cancel_daily_digest', is_read: false, read_at: null },
    ]);

    await run();
    expect(await rows()).toEqual(after);
  });
});
