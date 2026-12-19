import { DataSource } from 'typeorm';
import { CreateSmsOutbox1716000000054 } from '../../../../migrations/1716000000054-CreateSmsOutbox';
import { CreateSmsProviderTemplatesConsent1716000000055 } from '../../../../migrations/1716000000055-CreateSmsProviderTemplatesConsent';
import { EncryptSmsSender1716000000068 } from '../../../../migrations/1716000000068-EncryptSmsSender';
import { SmsOutboxConsentIdentity1716000000069 } from '../../../../migrations/1716000000069-SmsOutboxConsentIdentity';
import { SmsTempPasswordTemplate1716000000195 } from '../../../../migrations/1716000000195-SmsTempPasswordTemplate';
import { SmsOutbox } from '../entities/sms-outbox.entity';
import { Notification } from '../entities/notification.entity';
import { SmsConfigService } from './sms-config.service';
import { SmsBlockedError, SmsGateService } from './sms-gate.service';
import {
  SMS_MAX_ATTEMPTS,
  SmsDuplicateError,
  SmsOutboxService,
} from './sms-outbox.service';
import { SmsOutboxScheduler } from './sms-outbox.scheduler';
import { SmsUndeliveredService } from './sms-undelivered.service';

/**
 * 3fRbyadQ / 8auPBa1O — HAQIQIY Postgres'da (faqat lokal test bazasi):
 * migratsiyalar (054/055/068/069 up+down), UNIQUE client_message_id, kvota
 * poygasi, FOR UPDATE SKIP LOCKED + advisory lock, terminal holat, xarajat
 * hisobotining Toshkent kuni. Real SMS YO'Q — adapter soxta.
 *
 *   SMS_PG_TEST_URI=postgres://postgres@127.0.0.1:55442/elchi_sms_test npx jest sms-outbox.pg
 */
const uri = process.env.SMS_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_sms_test'
  );
})();

const MIGRATIONS = [
  new CreateSmsOutbox1716000000054(),
  new CreateSmsProviderTemplatesConsent1716000000055(),
  new EncryptSmsSender1716000000068(),
  new SmsOutboxConsentIdentity1716000000069(),
  new SmsTempPasswordTemplate1716000000195(),
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(localTestDatabase ? describe : describe.skip)(
  'sms_outbox — lokal Postgres (3fRbyadQ, 8auPBa1O)',
  () => {
    // To'liq jest parallel yukida migratsiyalar 5 s dan oshishi mumkin.
    jest.setTimeout(30_000);
    let db: DataSource;
    let env: Record<string, unknown>;
    const config = new SmsConfigService({
      get: (key: string) => env[key],
    } as never);
    const consent = {
      partition: <T>(recipients: T[]) =>
        Promise.resolve({ allowed: recipients, blocked: [] as T[] }),
      appendOptOut: (text: string) => `${text}\nRad etish: https://e.uz/s/x`,
    };
    let service: SmsOutboxService;

    const tx = {
      to: '+998901234567',
      text: 'Buyurtma yetkazildi',
      messageClass: 'transactional' as const,
    };
    const rows = (): Promise<Array<Record<string, any>>> =>
      db.query('SELECT * FROM notification_schema.sms_outbox ORDER BY id');

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: 'notification_schema',
        entities: [SmsOutbox, Notification],
        extra: { max: 10 },
      });
      await db.initialize();
      await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
      const runner = db.createQueryRunner();
      try {
        for (const migration of MIGRATIONS) await migration.up(runner);
      } finally {
        await runner.release();
      }
      service = new SmsOutboxService(
        db.getRepository(SmsOutbox),
        db.getRepository(Notification),
        db,
        config,
        new SmsGateService(config, db.getRepository(SmsOutbox)),
        consent as never,
      );
    });

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query('DROP SCHEMA IF EXISTS notification_schema CASCADE');
        await db.destroy();
      }
    });

    beforeEach(async () => {
      env = {
        SMS_ENABLED: 'true',
        SMS_DAILY_CAP: '500',
        SMS_MAX_FANOUT: '200',
        SMS_TARIFF_TRANSACTIONAL: '95',
        SMS_TARIFF_PROMO: '175',
      };
      await db.query('TRUNCATE notification_schema.sms_outbox');
    });

    it('TC1: jadval yaratiladi, client_message_id UNIQUE indeks, (status, next_retry_at) indeks', async () => {
      const indexes: Array<{ indexname: string; indexdef: string }> =
        await db.query(
          `SELECT indexname, indexdef FROM pg_indexes
            WHERE schemaname = 'notification_schema' AND tablename = 'sms_outbox'`,
        );
      const byName = new Map(indexes.map((i) => [i.indexname, i.indexdef]));
      expect(byName.get('UQ_SMS_OUTBOX_CLIENT_MESSAGE_ID')).toMatch(
        /CREATE UNIQUE INDEX .*\(client_message_id\)/,
      );
      expect(byName.get('IDX_SMS_OUTBOX_RETRY')).toMatch(
        /\(status, next_retry_at\)/,
      );
    });

    it('TC2: qayta urinish ustunlari sync_queue bilan bir xil nom va turda', async () => {
      const columns: Array<{
        column_name: string;
        data_type: string;
        column_default: string | null;
      }> = await db.query(
        `SELECT column_name, data_type, column_default FROM information_schema.columns
          WHERE table_schema = 'notification_schema' AND table_name = 'sms_outbox'`,
      );
      const types = Object.fromEntries(
        columns.map((c) => [c.column_name, c.data_type]),
      );
      expect(types).toMatchObject({
        status: 'character varying',
        attempts: 'integer',
        retry_count: 'integer',
        max_attempts: 'integer',
        last_error: 'text',
        last_response: 'jsonb',
        next_retry_at: 'timestamp with time zone',
      });
      expect(
        columns.find((c) => c.column_name === 'max_attempts')?.column_default,
      ).toBe('3');
    });

    it('TC8: bir xil client_message_id ikkinchi marta — DB constraint rad etadi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'notif-1' }]);
      await expect(
        service.enqueue([{ ...tx, clientMessageId: 'notif-1' }]),
      ).rejects.toBeInstanceOf(SmsDuplicateError);
      // Xom INSERT ham (servisni chetlab) — constraint darajasida.
      await expect(
        db.query(
          `INSERT INTO notification_schema.sms_outbox
             (to_phone, text, message_class, parts, encoding, provider, client_message_id)
           VALUES ('+998901234567', 't', 'transactional', 1, 'GSM-7', 'eskiz', 'notif-1')`,
        ),
      ).rejects.toMatchObject({ code: '23505' });
      expect(await rows()).toHaveLength(1);
    });

    it('2026-12-19 BE-15: chaqiruvchi tranzaksiyasida takror — tranzaksiya BUZILMAYDI, oldingi va keyingi yozuvlar qoladi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'notif-dup' }]);
      await db.transaction(async (manager) => {
        await service.enqueue([{ ...tx, clientMessageId: 'notif-before' }], {
          manager,
        });
        await expect(
          service.enqueue([{ ...tx, clientMessageId: 'notif-dup' }], {
            manager,
          }),
        ).rejects.toBeInstanceOf(SmsDuplicateError);
        // Ilgari shu yerda «current transaction is aborted» chiqardi.
        await service.enqueue([{ ...tx, clientMessageId: 'notif-after' }], {
          manager,
        });
      });
      const ids = (await rows()).map(
        (row: { client_message_id: string }) => row.client_message_id,
      );
      expect(ids.sort()).toEqual(['notif-after', 'notif-before', 'notif-dup']);
    });

    it('2026-12-19 BE-12: «oʻ», ‘ ’ va « » GSM-7 ga almashtiriladi — bitta bo‘lak', async () => {
      await service.enqueue([
        {
          ...tx,
          text: 'Buyurtma «EL-1» yoʻlda — ‘ertaga’ keladi…',
          clientMessageId: 'notif-gsm',
        },
      ]);
      const [row] = await db.query(
        `SELECT text, encoding, parts FROM notification_schema.sms_outbox WHERE client_message_id = 'notif-gsm'`,
      );
      expect(row).toMatchObject({
        text: `Buyurtma "EL-1" yo'lda - 'ertaga' keladi...`,
        encoding: 'GSM-7',
        parts: 1,
      });
    });

    it('TC6: kvota POYGASIZ — parallel 6 ta enqueue, chegara 4 → aniq 4 qator, qolgani daily_cap_exceeded', async () => {
      env.SMS_DAILY_CAP = '4';
      const results = await Promise.allSettled(
        Array.from({ length: 6 }, (_, index) =>
          service.enqueue([{ ...tx, clientMessageId: `race-${index}` }]),
        ),
      );
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(SmsBlockedError);
        expect(r.reason).toMatchObject({ reason: 'daily_cap_exceeded' });
      }
      expect(await rows()).toHaveLength(4);
    });

    // ==================== rkz0yBxr — OTP alohida oqim ====================

    const otp = (id: string) => ({
      to: '+998901234567',
      text: 'Elchi tasdiqlash kodi: 123456',
      messageClass: 'security' as const,
      senderProfile: 'otp' as const,
      clientMessageId: id,
    });

    it('rkz0yBxr: umumiy kvota (reklama/tranzaksion) TUGAGAN bo‘lsa ham OTP ketadi — kvotalar alohida', async () => {
      env.SMS_DAILY_CAP = '2';
      env.SMS_OTP_DAILY_CAP = '2';
      await service.enqueue([
        { ...tx, clientMessageId: 'g-1' },
        { ...tx, clientMessageId: 'g-2' },
      ]);
      await expect(
        service.enqueue([{ ...tx, clientMessageId: 'g-3' }]),
      ).rejects.toMatchObject({ reason: 'daily_cap_exceeded' });
      // Umumiy kvota to'la — OTP baribir navbatga tushadi.
      await service.enqueue([otp('otp-1')]);
      await service.enqueue([otp('otp-2')]);
      // OTP kvotasi ham o'ziniki: 3-kod rad, umumiy oqimga ta'sir yo'q.
      await expect(service.enqueue([otp('otp-3')])).rejects.toMatchObject({
        reason: 'daily_cap_exceeded',
        details: { stream: 'otp', cap: 2 },
      });
      const stored = await rows();
      expect(stored.map((row) => row.client_message_id).sort()).toEqual(
        ['g-1', 'g-2', 'otp-1', 'otp-2'].sort(),
      );
    });

    it('rkz0yBxr: OTP hujumi (OTP kvotasi to‘la) tranzaksion SMS’ni to‘xtatmaydi', async () => {
      env.SMS_DAILY_CAP = '5';
      env.SMS_OTP_DAILY_CAP = '1';
      await service.enqueue([otp('otp-a')]);
      await expect(service.enqueue([otp('otp-b')])).rejects.toMatchObject({
        reason: 'daily_cap_exceeded',
      });
      await expect(
        service.enqueue([{ ...tx, clientMessageId: 'after-otp' }]),
      ).resolves.toMatchObject({ queued: [expect.any(Object)] });
    });

    it('rkz0yBxr: OTP navbat boshida — oldinroq turgan reklama/tranzaksion qatorlardan OLDIN egallanadi', async () => {
      await service.enqueue(
        Array.from({ length: 5 }, (_, i) => ({
          ...tx,
          clientMessageId: `bulk-${i}`,
        })),
      );
      await sleep(5);
      await service.enqueue([otp('otp-late')]);
      const [first] = await service.claimDue(1);
      expect(first.client_message_id).toBe('otp-late');
      expect(first.message_class).toBe('security');
    });

    const promo = (id: string) => ({
      to: '+998903333333',
      text: 'Kuzgi chegirma 20%',
      messageClass: 'promo' as const,
      clientMessageId: id,
    });

    it('3fRbyadQ TC6: reklama + tranzaksion BIRGA umumiy kvotani to‘ldiradi → keyingi reklama ham, tranzaksion ham FAIL-CLOSED (DB’da qator yo‘q); OTP o‘z kvotasi bilan ketadi', async () => {
      env.SMS_DAILY_CAP = '3';
      env.SMS_OTP_DAILY_CAP = '1';
      // Reklama ichki chegarasi bu testda umumiy kvotaga teng (BE-7 alohida testda).
      env.SMS_PROMO_DAILY_CAP = '3';
      await service.enqueue([promo('p-1'), { ...tx, clientMessageId: 'g-1' }]);
      await service.enqueue([promo('p-2')]);
      for (const next of [promo('p-3'), { ...tx, clientMessageId: 'g-2' }]) {
        const error = await service.enqueue([next]).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SmsBlockedError);
        expect(error).toMatchObject({
          reason: 'daily_cap_exceeded',
          details: { used: 3, requested: 1, cap: 3, stream: 'general' },
        });
      }
      // Kvota to'la — OTP baribir navbatga (alohida oqim), keyin OTP ham o'z chegarasida.
      await service.enqueue([otp('otp-1')]);
      await expect(service.enqueue([otp('otp-2')])).rejects.toMatchObject({
        reason: 'daily_cap_exceeded',
        details: { stream: 'otp', cap: 1 },
      });
      const stored = await rows();
      expect(stored.map((row) => row.client_message_id).sort()).toEqual(
        ['g-1', 'otp-1', 'p-1', 'p-2'].sort(),
      );
    });

    it('2026-12-19 BE-7: reklama umumiy kvotaning yarmidan oshmaydi; buyurtma SMS’i o‘tadi; yetmagan yiqilganlar sanalmaydi', async () => {
      env.SMS_DAILY_CAP = '4';
      delete env.SMS_PROMO_DAILY_CAP;
      await service.enqueue([promo('bp-1'), promo('bp-2')]);
      await expect(service.enqueue([promo('bp-3')])).rejects.toMatchObject({
        reason: 'daily_cap_exceeded',
        details: { stream: 'promo', cap: 2, used: 2 },
      });
      // Xizmat SMS'lari uchun joy qolgan.
      await service.enqueue([{ ...tx, clientMessageId: 'bt-1' }]);
      await service.enqueue([{ ...tx, clientMessageId: 'bt-2' }]);
      await expect(
        service.enqueue([{ ...tx, clientMessageId: 'bt-3' }]),
      ).rejects.toMatchObject({ details: { stream: 'general', used: 4 } });
      // Provayderga yetmay yiqilgan (bekor qilingan) qator kvotani bo'shatadi.
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'failed', last_error = 'cancelled: campaign cancelled' WHERE client_message_id = 'bp-2'`,
      );
      await service.enqueue([{ ...tx, clientMessageId: 'bt-4' }]);
      // Provayder qabul qilib keyin rad etgani — sanaladi (pul ketgan).
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'failed', sent_at = NOW() WHERE client_message_id = 'bt-1'`,
      );
      await expect(
        service.enqueue([{ ...tx, clientMessageId: 'bt-5' }]),
      ).rejects.toMatchObject({ details: { stream: 'general', used: 4 } });
    });

    it('sVByLMnt TC8: tunda (Toshkent 02:00) OTP va tranzaksion SHU tikda yuboriladi, reklama 09:00 gacha navbatda (tashlanmaydi)', async () => {
      const tashkent = (iso: string) => new Date(`${iso}+05:00`);
      const night = tashkent('2026-10-14T02:00:00');
      await service.enqueue(
        [
          promo('night-promo'),
          { ...tx, clientMessageId: 'night-tx' },
          otp('night-otp'),
        ],
        { now: night },
      );
      const sent: Array<{ id: string; profile: string }> = [];
      const registry = {
        resolve: (profile: string) =>
          Promise.resolve({
            send: (input: { clientMessageId: string }) => {
              sent.push({ id: input.clientMessageId, profile });
              return Promise.resolve({
                providerMessageId: `p-${input.clientMessageId}`,
              });
            },
          }),
        callbackUrl: () => null,
      };
      const scheduler = new SmsOutboxScheduler(
        config,
        service,
        registry as never,
        { addCronJob: jest.fn() } as never,
        db,
        consent as never,
        new SmsGateService(config, db.getRepository(SmsOutbox)),
      );

      expect(await scheduler.tick(night)).toEqual({
        processed: 2,
        sent: 2,
        failed: 0,
      });
      // OTP navbat boshida va o'z ('otp') akkaunti bilan.
      expect(sent).toEqual([
        { id: 'night-otp', profile: 'otp' },
        { id: 'night-tx', profile: 'default' },
      ]);
      const byId = new Map(
        (await rows()).map((row) => [row.client_message_id, row]),
      );
      expect(byId.get('night-promo')).toMatchObject({
        status: 'pending',
        attempts: 0,
      });
      expect(new Date(byId.get('night-promo')!.scheduled_at as string)).toEqual(
        tashkent('2026-10-14T09:00:00'),
      );

      // 08:59 — hali taqiq: reklama egallanmaydi ham.
      expect(await scheduler.tick(tashkent('2026-10-14T08:59:00'))).toEqual({
        processed: 0,
        sent: 0,
        failed: 0,
      });
      // 09:00 — reklama ketadi.
      expect(await scheduler.tick(tashkent('2026-10-14T09:00:00'))).toEqual({
        processed: 1,
        sent: 1,
        failed: 0,
      });
      expect(sent.map((item) => item.id)).toEqual([
        'night-otp',
        'night-tx',
        'night-promo',
      ]);
    });

    it('TC9: ikki parallel claimDue bitta qatorni ikki marta OLMAYDI (FOR UPDATE SKIP LOCKED)', async () => {
      await service.enqueue(
        Array.from({ length: 20 }, (_, i) => ({
          ...tx,
          clientMessageId: `claim-${i}`,
        })),
      );
      const [a, b] = await Promise.all([
        service.claimDue(15),
        service.claimDue(15),
      ]);
      const ids = [...a, ...b].map((row) => String(row.id));
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(20);
      expect((await rows()).every((row) => row.status === 'processing')).toBe(
        true,
      );
    });

    it('TC9: ikki scheduler nusxasi bir vaqtda — advisory lock, har SMS ATIGI BIR marta yuboriladi', async () => {
      await service.enqueue(
        Array.from({ length: 5 }, (_, i) => ({
          ...tx,
          clientMessageId: `tick-${i}`,
        })),
      );
      const sent: string[] = [];
      const adapter = {
        send: async (input: { clientMessageId: string }) => {
          await sleep(30);
          sent.push(input.clientMessageId);
          return { providerMessageId: `p-${input.clientMessageId}` };
        },
      };
      const registry = {
        resolve: () => Promise.resolve(adapter),
        callbackUrl: () => null,
      };
      const make = () =>
        new SmsOutboxScheduler(
          config,
          service,
          registry as never,
          { addCronJob: jest.fn() } as never,
          db,
          consent as never,
          new SmsGateService(config, db.getRepository(SmsOutbox)),
        );
      const [first, second] = await Promise.all([make().tick(), make().tick()]);
      const results = [first, second];
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(results.find((r) => r !== null)).toEqual({
        processed: 5,
        sent: 5,
        failed: 0,
      });
      expect(sent.sort()).toEqual(
        ['tick-0', 'tick-1', 'tick-2', 'tick-3', 'tick-4'].sort(),
      );
      // 8auPBa1O TC1 (mock adapter): provider_message_id sms_outbox ga yoziladi.
      const stored = await rows();
      expect(stored.every((row) => row.status === 'sent')).toBe(true);
      expect(stored.map((row) => row.provider_message_id).sort()).toEqual(
        sent.map((id) => `p-${id}`).sort(),
      );
      // Qulf bo'shatilgan: keyingi tick bemalol oladi.
      const [lock] = await db.query(
        `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'`,
      );
      expect(lock.n).toBe(0);
    });

    it('TC10 (2026-12-19: 6 urinish): hammasi muvaffaqiyatsiz → terminal failed, boshqa egallanmaydi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'fail-1' }]);
      for (let attempt = 1; attempt <= SMS_MAX_ATTEMPTS; attempt += 1) {
        const [claimed] = await service.claimDue(
          10,
          new Date(Date.now() + attempt * 3_600_000),
        );
        expect(claimed).toBeDefined();
        await service.markFailed(claimed, 'HTTP 503', true);
      }
      const [row] = await rows();
      expect(row).toMatchObject({
        status: 'failed',
        attempts: SMS_MAX_ATTEMPTS,
        next_retry_at: null,
      });
      expect(
        await service.claimDue(10, new Date(Date.now() + 86_400_000)),
      ).toEqual([]);
    });

    it("TC10/TC11: 'processing' da qotgan qator qayta olinadi, lekin urinish sanaladi — cheksiz emas", async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'stuck-1' }]);
      await db.query(
        `UPDATE notification_schema.sms_outbox
            SET status = 'processing', attempts = max_attempts - 2, updated_at = NOW() - interval '1 hour'`,
      );
      const [recovered] = await service.claimDue(10);
      expect(recovered).toMatchObject({ attempts: SMS_MAX_ATTEMPTS - 1 });
      await db.query(
        `UPDATE notification_schema.sms_outbox SET updated_at = NOW() - interval '1 hour'`,
      );
      expect(await service.claimDue(10)).toEqual([]);
      const [row] = await rows();
      expect(row).toMatchObject({
        status: 'failed',
        attempts: SMS_MAX_ATTEMPTS,
      });
    });

    it('aidsxJ2H: vaqtinchalik parol — qabul qilingach / qotib terminal bo‘lganda DB’da ochiq parol QOLMAYDI', async () => {
      const password = 'Ab3dEf7hJk9m';
      const secret = {
        to: '+998901234567',
        text: `parol: ${password} .`,
        redactedText: 'parol: •••• .',
        messageClass: 'security' as const,
      };
      await service.enqueue([secret]);
      const [accepted] = await service.claimDue(10);
      await service.markAccepted(accepted, 'p-1', { echo: password });

      await service.enqueue([secret]);
      const [stuck] = await service.claimDue(10);
      await db.query(
        `UPDATE notification_schema.sms_outbox
            SET attempts = max_attempts - 1, updated_at = NOW() - INTERVAL '1 hour'
          WHERE id = $1`,
        [stuck.id],
      );
      expect(await service.claimDue(10)).toEqual([]);

      const rows: Array<Record<string, unknown>> = await db.query(
        `SELECT status, text, last_response FROM notification_schema.sms_outbox ORDER BY id`,
      );
      expect(rows.map((row) => row.status)).toEqual(['sent', 'failed']);
      expect(rows.map((row) => row.text)).toEqual([
        'parol: •••• .',
        'parol: •••• .',
      ]);
      expect(JSON.stringify(rows)).not.toContain(password);
    });

    it('2026-12-19 BE-5: hisob xatosi — urinish sarflanmaydi, 15 daqiqagacha qayta olinmaydi, keyin yana', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'acc-1' }]);
      const now = new Date();
      const [claimed] = await service.claimDue(10, now);
      expect(
        await service.deferAccountError(
          claimed,
          'Eskiz: balans yetarli emas',
          null,
          now,
        ),
      ).toBe(false);
      const [row] = await rows();
      expect(row).toMatchObject({ status: 'pending', attempts: 0 });
      expect(
        await service.claimDue(10, new Date(now.getTime() + 14 * 60_000)),
      ).toEqual([]);
      const [again] = await service.claimDue(
        10,
        new Date(now.getTime() + 15 * 60_000),
      );
      expect(again).toMatchObject({ client_message_id: 'acc-1', attempts: 0 });
    });

    it('TC11 (shutdown): releaseClaimed urinish sarflamaydi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'rel-1' }]);
      const [claimed] = await service.claimDue(10);
      await service.releaseClaimed([String(claimed.id)]);
      const [row] = await rows();
      expect(row).toMatchObject({ status: 'pending', attempts: 0 });
    });

    it('sVByLMnt #3: deferUntil — qator taqiq tugashigacha egallanmaydi, urinish sarflanmaydi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'defer-1' }]);
      const [claimed] = await service.claimDue(10);
      const until = new Date(Date.now() + 3_600_000);
      await service.deferUntil(String(claimed.id), until);
      expect(await service.claimDue(10)).toEqual([]);
      const [row] = await rows();
      expect(row).toMatchObject({ status: 'pending', attempts: 0 });
      expect(new Date(row.scheduled_at as string)).toEqual(until);
      expect(
        await service.claimDue(10, new Date(until.getTime() + 1)),
      ).toHaveLength(1);
    });

    it('8auPBa1O TC11: xarajat hisoboti Toshkent kuni bo‘yicha jami SMS va so‘m', async () => {
      await service.enqueue([
        { ...tx, clientMessageId: 'r-1' },
        { ...tx, clientMessageId: 'r-2', text: 'a'.repeat(200) },
        { ...tx, clientMessageId: 'r-3' },
        { ...tx, clientMessageId: 'r-4' },
        { ...tx, clientMessageId: 'r-5' },
      ]);
      // Toshkent 13-okt 23:30 (=18:30Z) va 14-okt 00:30 (=13-okt 19:30Z) — UTC
      // bo'yicha bitta kun, Toshkent bo'yicha IKKI kun.
      // r-1 — provayder qabul qilgan, DLR kelmagan (48 soatdan eski → no_report).
      await db.query(
        `UPDATE notification_schema.sms_outbox SET created_at = '2026-10-13T18:30:00Z', status = 'sent', sent_at = '2026-10-13T18:30:05Z' WHERE client_message_id = 'r-1'`,
      );
      await db.query(
        `UPDATE notification_schema.sms_outbox SET created_at = '2026-10-13T19:30:00Z', status = 'delivered', sent_at = '2026-10-13T19:30:05Z', dlr_status = 'delivered' WHERE client_message_id IN ('r-2', 'r-3')`,
      );
      // (2026-12-19 BE-14) r-4 — provayderga YETMAGAN (bekor/rozilik/staging):
      // pul YO'Q. r-5 — qabul qilingan, keyin DLR rad: pul BOR (provayder oladi).
      await db.query(
        `UPDATE notification_schema.sms_outbox SET created_at = '2026-10-13T19:40:00Z', status = 'failed', last_error = 'cancelled: campaign cancelled' WHERE client_message_id = 'r-4'`,
      );
      await db.query(
        `UPDATE notification_schema.sms_outbox SET created_at = '2026-10-13T19:45:00Z', status = 'failed', sent_at = '2026-10-13T19:45:05Z', dlr_status = 'not_delivered' WHERE client_message_id = 'r-5'`,
      );
      const report = await service.costReport(
        new Date('2026-10-12T19:00:00Z'),
        new Date('2026-10-14T19:00:00Z'),
      );
      expect(report.days).toEqual([
        expect.objectContaining({
          day: '2026-10-13',
          message_class: 'transactional',
          total: 1,
          parts: 1,
          cost: 95,
          no_report: 1,
        }),
        expect.objectContaining({
          day: '2026-10-14',
          message_class: 'transactional',
          total: 4,
          delivered: 2,
          failed: 2,
          not_sent: 1,
          no_report: 0,
          // r-2 (2) + r-3 (1) + r-5 (1); r-4 provayderga yetmagan.
          parts: 4,
          cost: 380,
        }),
      ]);
      expect(report.months).toEqual([
        expect.objectContaining({ month: '2026-10', total: 5, cost: 475 }),
      ]);
      expect(report.by_class).toEqual([
        expect.objectContaining({
          message_class: 'transactional',
          total: 5,
          delivered: 2,
          not_sent: 1,
        }),
      ]);
      expect(report.totals).toMatchObject({
        total: 5,
        cost: 475,
        untariffed: 0,
        not_sent: 1,
        no_report: 1,
        // yetkazish foizi faqat provayderga yetganlar orasida: 2 / (2 + 1).
        success_rate: 66.7,
        tariff_configured: true,
      });
    });

    it('2026-12-19 BE-8: dlrHealth — oxirgi sutka (2 soatdan eski) qabul qilinganlar va hisobot kelganlari', async () => {
      await service.enqueue([
        { ...tx, clientMessageId: 'h-1' },
        { ...tx, clientMessageId: 'h-2' },
        { ...tx, clientMessageId: 'h-3' },
        { ...tx, clientMessageId: 'h-4' },
      ]);
      const now = new Date('2026-10-14T12:00:00Z');
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'sent', sent_at = '2026-10-14T06:00:00Z' WHERE client_message_id IN ('h-1', 'h-2')`,
      );
      await db.query(
        `UPDATE notification_schema.sms_outbox SET dlr_status = 'delivered' WHERE client_message_id = 'h-2'`,
      );
      // 1 soat oldin — hisobot hali kelishi mumkin, sanalmaydi.
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'sent', sent_at = '2026-10-14T11:00:00Z' WHERE client_message_id = 'h-3'`,
      );
      // 2 kun oldin — oynadan tashqarida.
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'sent', sent_at = '2026-10-12T06:00:00Z' WHERE client_message_id = 'h-4'`,
      );
      expect(await service.dlrHealth(now)).toEqual({
        accepted: 2,
        reported: 1,
      });
    });

    it('2026-12-19 BE-10: yetkazilmaganlar ro‘yxati — sabab, qidiruv, OTP matni yashirin; qayta yuborish bir marta', async () => {
      const undelivered = new SmsUndeliveredService(db, service);
      await service.enqueue([
        { ...tx, clientMessageId: 'u-dlr', to: '+998901112233' },
        { ...tx, clientMessageId: 'u-cancel', to: '+998907776655' },
        otp('u-otp'),
        { ...tx, clientMessageId: 'u-ok' },
      ]);
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'failed', last_error = 'DLR: REJECTED', sent_at = NOW() WHERE client_message_id = 'u-dlr'`,
      );
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'failed', last_error = 'cancelled: campaign cancelled' WHERE client_message_id = 'u-cancel'`,
      );
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'failed', last_error = 'Eskiz 500' WHERE client_message_id = 'u-otp'`,
      );
      const all = await undelivered.list({});
      expect(all.meta.total).toBe(3);
      const byReason = Object.fromEntries(
        all.items.map((item) => [item.reason, item]),
      );
      expect(byReason.not_delivered).toMatchObject({
        retryable: true,
        text: 'Buyurtma yetkazildi',
      });
      expect(byReason.cancelled).toMatchObject({
        retryable: false,
        not_retryable_reason: 'reason',
      });
      const otpItem = all.items.find(
        (item) => item.message_class === 'security',
      );
      expect(otpItem).toMatchObject({
        text: null,
        retryable: false,
        not_retryable_reason: 'security',
      });

      const found = await undelivered.list({ search: '90 777-66' });
      expect(found.items.map((item) => item.reason)).toEqual(['cancelled']);

      const dlrId = byReason.not_delivered.id;
      const retried = await undelivered.retry(dlrId, '1');
      expect(retried.retried_from).toBe(dlrId);
      const [copy] = await db.query(
        `SELECT status, text, client_message_id FROM notification_schema.sms_outbox WHERE id = $1`,
        [retried.id],
      );
      expect(copy).toMatchObject({
        status: 'pending',
        text: 'Buyurtma yetkazildi',
        client_message_id: `retry:${dlrId}`,
      });
      const conflict = (promise: Promise<unknown>) =>
        expect(promise).rejects.toMatchObject({
          error: expect.objectContaining({ statusCode: 409 }),
        });
      await conflict(undelivered.retry(dlrId, '1'));
      const after = await undelivered.list({});
      expect(after.items.find((item) => item.id === dlrId)).toMatchObject({
        retried_id: retried.id,
        retryable: false,
      });
      await conflict(undelivered.retry(byReason.cancelled.id, '1'));
      await conflict(undelivered.retry(otpItem!.id, '1'));
    });

    it('countWaiting — faqat shu akkaunt orqali hali yuborilmaganlar', async () => {
      await service.enqueue([
        { ...tx, clientMessageId: 'w-1' },
        { ...tx, clientMessageId: 'w-2' },
        otp('w-otp'),
      ]);
      await db.query(
        `UPDATE notification_schema.sms_outbox SET status = 'sent' WHERE client_message_id = 'w-2'`,
      );
      expect(await service.countWaiting('default')).toBe(1);
      expect(await service.countWaiting('otp')).toBe(1);
    });

    it('2026-12-19 BE-14: DLR dagi haqiqiy bo‘lak soni (Eskiz sms_count) narxni to‘g‘rilaydi', async () => {
      await service.enqueue([{ ...tx, clientMessageId: 'parts-1' }]);
      const [claimed] = await service.claimDue(10);
      await service.markAccepted(claimed, 'p-1', null);
      expect(
        await service.applyDeliveryReport({
          clientMessageId: 'parts-1',
          status: 'delivered',
          providerStatus: 'DELIVRD',
          at: new Date(),
          parts: 2,
        }),
      ).toBe(true);
      const [row] = await rows();
      expect(row).toMatchObject({ parts: 2, cost: '190.00' });
    });

    it('down(): 069 → 054 teskari tartibda jadvallarni olib tashlaydi, up qayta ishlaydi', async () => {
      const runner = db.createQueryRunner();
      try {
        for (const migration of [...MIGRATIONS].reverse())
          await migration.down(runner);
        const [left] = await db.query(
          `SELECT count(*)::int AS n FROM information_schema.tables
            WHERE table_schema = 'notification_schema'
              AND table_name IN ('sms_outbox', 'sms_provider_accounts', 'sms_templates', 'customer_consent', 'sms_campaigns')`,
        );
        expect(left.n).toBe(0);
        for (const migration of MIGRATIONS) await migration.up(runner);
      } finally {
        await runner.release();
      }
    });
  },
);
