import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CreatePushSubscriptions1716000000052 } from '../../../../migrations/1716000000052-CreatePushSubscriptions';
import { WebPushVapidKeys1716000000304 } from '../../../../migrations/1716000000304-WebPushVapidKeys';
import { WebPushVapidKey } from '../entities/web-push-vapid-key.entity';
import { VapidKeysService } from './vapid-keys.service';

/**
 * HAQIQIY Postgres — server kaliti birinchi startda yaratiladi va bitta bo'lib
 * qoladi (migratsiya 304). FAQAT lokal test bazasida, oddiy `jest` da skip:
 *
 *   NOTIFICATION_PG_TEST_URI=postgres://postgres@127.0.0.1:55443/elchi_push_test \
 *     npx jest apps/notification-service/src/push/vapid-keys.pg.spec.ts --runInBand
 */
const uri = process.env.NOTIFICATION_PG_TEST_URI;
const isLocal = (() => {
  if (!uri) return false;
  try {
    return ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname);
  } catch {
    return false;
  }
})();

const KEYS = 'notification_schema.web_push_vapid_keys';
// Faqat shu spec uchun, haqiqiy sir emas.
const SECRET = 'pg-test-secret-'.repeat(3);
const NEW_SECRET = 'pg-test-new-secret-'.repeat(3);

(isLocal ? describe : describe.skip)(
  'web_push_vapid_keys — server kaliti (lokal PG)',
  () => {
    const sources: DataSource[] = [];
    let ds: DataSource;
    const subscriptionsMigration = new CreatePushSubscriptions1716000000052();
    const migration = new WebPushVapidKeys1716000000304();

    /** Alohida ulanishlar to'plami — alohida servis nusxasi. */
    const instance = async () => {
      const source = new DataSource({
        type: 'postgres',
        url: uri,
        schema: 'notification_schema',
        entities: [WebPushVapidKey],
      });
      sources.push(source);
      return source.initialize();
    };

    const service = (source: DataSource, secret = SECRET, previous = '') =>
      new VapidKeysService(
        {
          get: (key: string) =>
            ({
              INTEGRATION_CREDENTIAL_SECRET: secret,
              INTEGRATION_CREDENTIAL_SECRET_PREVIOUS: previous,
            })[key],
        } as never,
        source,
      );

    const rows = (): Promise<
      Array<{ public_key: string; private_key_enc: string }>
    > => ds.query(`SELECT * FROM ${KEYS} ORDER BY id`);

    const migrate = async (direction: 'up' | 'down') => {
      const runner = ds.createQueryRunner();
      try {
        await migration[direction](runner);
      } finally {
        await runner.release();
      }
    };

    beforeAll(async () => {
      for (const level of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation();
      }
      ds = await instance();
      await ds.query('CREATE SCHEMA IF NOT EXISTS notification_schema');
      await ds.query(
        'DROP TABLE IF EXISTS notification_schema.push_subscriptions CASCADE',
      );
      await ds.query(`DROP TABLE IF EXISTS ${KEYS}`);
      const runner = ds.createQueryRunner();
      try {
        await subscriptionsMigration.up(runner);
      } finally {
        await runner.release();
      }
      await migrate('up');
    });

    beforeEach(() => ds.query(`TRUNCATE ${KEYS}`));

    afterAll(async () => {
      jest.restoreAllMocks();
      if (ds?.isInitialized) {
        await migrate('down');
        await ds.query(
          'DROP TABLE IF EXISTS notification_schema.push_subscriptions CASCADE',
        );
      }
      for (const source of sources) {
        if (source.isInitialized) await source.destroy();
      }
    });

    it('migratsiya 304 qayta yurgizilsa ham, qaytarilsa ham xatosiz', async () => {
      await migrate('up');
      await migrate('down');
      const [{ key_table, fp }]: Array<{ key_table: string; fp: string }> =
        await ds.query(
          `SELECT to_regclass('${KEYS}') AS key_table,
                  (SELECT count(*) FROM information_schema.columns
                    WHERE table_schema = 'notification_schema'
                      AND table_name = 'push_subscriptions'
                      AND column_name = 'vapid_key_fp')::text AS fp`,
        );
      expect(key_table).toBeNull();
      expect(fp).toBe('0');
      await migrate('up');
    });

    it('birinchi startda yaratiladi (shifrlangan), qayta startda O‘SHA kalit', async () => {
      const first = await service(ds).load();
      const second = await service(ds).load();

      expect(first.status).toBe('ready');
      expect(second).toEqual(first);
      const saved = await rows();
      expect(saved).toHaveLength(1);
      if (first.status !== 'ready') throw new Error('unreachable');
      expect(saved[0].public_key).toBe(first.keys.publicKey);
      expect(JSON.stringify(saved)).not.toContain(first.keys.privateKey);
    });

    it('ikki nusxa birga ko‘tarilsa ham kalit bitta', async () => {
      const copies = [ds, await instance(), await instance()];
      for (let round = 0; round < 5; round += 1) {
        await ds.query(`TRUNCATE ${KEYS}`);
        const results = await Promise.all(
          copies.map((source) => service(source).load()),
        );
        expect(results.map((result) => result.status)).toEqual([
          'ready',
          'ready',
          'ready',
        ]);
        expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
        expect(await rows()).toHaveLength(1);
      }
    });

    it('baza indeksi ham ikkinchi faol kalitni qo‘ymaydi', async () => {
      await service(ds).load();
      await expect(
        ds.query(
          `INSERT INTO ${KEYS} (app_env, public_key, private_key_enc)
           SELECT app_env, 'x', 'y' FROM ${KEYS}`,
        ),
      ).rejects.toThrow(/UQ_WEB_PUSH_VAPID_ACTIVE/);
    });

    it('boshqa nusxa qulfda qotib qolsa — start 5 s dan ko‘p kutmaydi (`retry`)', async () => {
      const other = await instance();
      const runner = other.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(
          "SELECT pg_advisory_xact_lock(hashtext('notification.web_push.vapid'))",
        );
        const startedAt = Date.now();
        await expect(service(ds).load()).resolves.toMatchObject({
          status: 'retry',
        });
        expect(Date.now() - startedAt).toBeLessThan(8_000);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
      await expect(service(ds).load()).resolves.toMatchObject({
        status: 'ready',
      });
    }, 15_000);

    it('sir almashdi: PREVIOUS bilan kalit o‘sha va qayta shifrlanadi, keyin eskisiz ham ochiladi', async () => {
      const before = await service(ds).load();
      const [{ private_key_enc: oldEnc }] = await rows();

      expect(await service(ds, NEW_SECRET, SECRET).load()).toEqual(before);
      const [{ private_key_enc: newEnc }] = await rows();
      expect(newEnc).not.toBe(oldEnc);
      expect(await service(ds, NEW_SECRET).load()).toEqual(before);
    });

    it('sir yo‘qolgan — push o‘chiq, qator o‘zgarmaydi; `retired_at` qo‘yilgach yangi kalit', async () => {
      await service(ds).load();
      const before = await rows();
      await expect(service(ds, NEW_SECRET).load()).resolves.toEqual({
        status: 'disabled',
      });
      expect(await rows()).toEqual(before);

      await ds.query(`UPDATE ${KEYS} SET retired_at = now()`);
      const fresh = await service(ds, NEW_SECRET).load();
      if (fresh.status !== 'ready') throw new Error('kalit yaratilmadi');
      expect(fresh.keys.publicKey).not.toBe(before[0].public_key);
      expect(await rows()).toHaveLength(2);
    });

    it('jadval hali yo‘q (migratsiya yurmagan) — servis yiqilmaydi, `retry`', async () => {
      await migrate('down');
      try {
        await expect(service(ds).load()).resolves.toMatchObject({
          status: 'retry',
        });
      } finally {
        await migrate('up');
      }
    });
  },
);
