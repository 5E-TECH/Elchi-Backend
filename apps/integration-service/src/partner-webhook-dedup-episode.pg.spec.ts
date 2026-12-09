import { randomUUID } from 'node:crypto';
import { DataSource, type QueryRunner } from 'typeorm';
import { CreatePartnerWebhookOutbox1716000000023 } from '../../../migrations/1716000000023-CreatePartnerWebhookOutbox';
import { PartnerWebhookDedupPending1716000000024 } from '../../../migrations/1716000000024-PartnerWebhookDedupPending';
import { WebhookDurationMs1716000000034 } from '../../../migrations/1716000000034-WebhookDurationMs';
import { AddPartnerWebhookOutboxProcessingStartedAt1716000000049 } from '../../../migrations/1716000000049-AddPartnerWebhookOutboxProcessingStartedAt';
import { PartnerWebhookDedupEpisode1716000000288 } from '../../../migrations/1716000000288-PartnerWebhookDedupEpisode';
import { PartnerWebhookOutbox } from './entities/partner-webhook-outbox.entity';
import { IntegrationServiceService } from './integration-service.service';

/**
 * E7 — migratsiya 288 + `enqueuePartnerWebhook` HAQIQIY Postgres'da
 * (INTEGRATION_PG_TEST_URI bo'lmasa skip; alohida vaqtinchalik BAZA).
 *
 *  • 288 dan oldin: `waiting` (pending) bor ekan, rollbackdan keyingi
 *    `waiting` qisman unique indeksga uriladi — hodisa yo'qolardi;
 *  • 288: `dedup_after_id` bilan u o'tadi, ayni o'tishning takrori esa
 *    hamon to'siladi (haqiqiy 23505 → `skipped: duplicate`);
 *  • mavjud qatorlar `0` oladi; down() ikki uchuvchi `waiting` bo'lsa to'xtaydi.
 */
const pgUri = process.env.INTEGRATION_PG_TEST_URI;
const describePg = pgUri ? describe : describe.skip;

describePg(
  'E7 — partner_webhook_outbox dedup davri (288) — haqiqiy Postgres',
  () => {
    const dbName = `spec_e7_pwo_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    let admin: DataSource;
    let db: DataSource;
    const m288 = new PartnerWebhookDedupEpisode1716000000288();

    const run = async (fn: (runner: QueryRunner) => Promise<void>) => {
      const runner = db.createQueryRunner();
      try {
        await fn(runner);
      } finally {
        await runner.release();
      }
    };
    const rawInsert = (status: string, rowStatus = 'pending') =>
      db.query(
        `INSERT INTO integration_schema.partner_webhook_outbox
         (partner_id, order_id, external_order_id, event_type, new_status, payload, status)
       VALUES (7, 900, 'RZ-1001', 'shipment.status_changed', $1, '{}'::jsonb, $2)`,
        [status, rowStatus],
      );
    const indexDef = async (): Promise<string | null> => {
      const rows: Array<{ indexdef: string }> = await db.query(
        `SELECT indexdef FROM pg_indexes
        WHERE schemaname = 'integration_schema' AND indexname = 'IDX_PWO_DEDUP'`,
      );
      return rows[0]?.indexdef ?? null;
    };
    const makeSvc = () => {
      const svc: any = Object.create(IntegrationServiceService.prototype);
      svc.partnerShipmentRefRepo = {
        findOne: () =>
          Promise.resolve({
            partner_id: '7',
            external_order_id: 'RZ-1001',
            order_id: '900',
          }),
      };
      svc.partnerWebhookOutboxRepo = db.getRepository(PartnerWebhookOutbox);
      svc.partnerRepo = {
        findOne: () => Promise.resolve({ id: '7', status_map: null }),
      };
      svc.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
      // Qatorlar `pending` da qolsin (hamkor serveri javob bermayotgan holat).
      svc.processPendingPartnerWebhooks = () => Promise.resolve();
      return svc as IntegrationServiceService;
    };
    const emit = (svc: IntegrationServiceService, status: string) =>
      svc.enqueuePartnerWebhook({
        order_id: '900',
        new_status: status,
      }) as Promise<{
        statusCode: number;
        data: Record<string, unknown>;
      }>;
    const statuses = async (): Promise<Array<[string, string]>> =>
      (
        await db.query<Array<{ new_status: string; d: string }>>(
          `SELECT new_status, dedup_after_id::text AS d
           FROM integration_schema.partner_webhook_outbox ORDER BY id`,
        )
      ).map((r) => [r.new_status, r.d]);

    beforeAll(async () => {
      admin = new DataSource({ type: 'postgres', url: pgUri });
      await admin.initialize();
      await admin.query(`CREATE DATABASE "${dbName}"`);
      const url = new URL(pgUri!);
      url.pathname = `/${dbName}`;
      db = new DataSource({
        type: 'postgres',
        url: url.toString(),
        schema: 'integration_schema',
        entities: [PartnerWebhookOutbox],
        synchronize: false,
      });
      await db.initialize();
      await db.query('CREATE SCHEMA IF NOT EXISTS "integration_schema"');
      await run((r) => new CreatePartnerWebhookOutbox1716000000023().up(r));
      await run((r) => new PartnerWebhookDedupPending1716000000024().up(r));
      await run((r) => new WebhookDurationMs1716000000034().up(r));
      await run((r) =>
        new AddPartnerWebhookOutboxProcessingStartedAt1716000000049().up(r),
      );
    }, 60_000);

    afterAll(async () => {
      if (db?.isInitialized) await db.destroy();
      if (admin?.isInitialized) {
        await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
        await admin.destroy();
      }
    });

    it('288 dan OLDIN: uchuvchi `waiting` bor ekan, rollbackdan keyingi `waiting` YOZILMAYDI — muammo', async () => {
      await rawInsert('waiting');
      await rawInsert('sold');
      await expect(rawInsert('waiting')).rejects.toThrow(/duplicate key/);
      await db.query('TRUNCATE integration_schema.partner_webhook_outbox');
    });

    describe('288 qo`llangandan keyin', () => {
      beforeAll(async () => {
        // Mavjud uchuvchi qator — migratsiyadan keyin `0` olishi kerak.
        await rawInsert('received');
        await run((r) => m288.up(r));
      });

      it('mavjud qator `dedup_after_id = 0`; indeks 4 ustunli va qisman', async () => {
        expect(await statuses()).toEqual([['received', '0']]);
        expect(await indexDef()).toMatch(
          /UNIQUE INDEX .*\(partner_id, order_id, new_status, dedup_after_id\) WHERE/,
        );
      });

      it('⭐ waiting → sold → rollback → waiting: hammasi navbatda; takroriy emit — skip', async () => {
        await db.query('TRUNCATE integration_schema.partner_webhook_outbox');
        const svc = makeSvc();

        expect((await emit(svc, 'waiting')).statusCode).toBe(201);
        expect((await emit(svc, 'sold')).statusCode).toBe(201);
        expect((await emit(svc, 'waiting')).statusCode).toBe(201);
        const dup = await emit(svc, 'waiting');

        expect(dup.data).toEqual({ skipped: 'duplicate' });
        const rows = await statuses();
        expect(rows.map(([s]) => s)).toEqual(['waiting', 'sold', 'waiting']);
        // Oxirgi `waiting` davri — `sold` qatori.
        const ids: Array<{ id: string }> = await db.query(
          `SELECT id::text AS id FROM integration_schema.partner_webhook_outbox ORDER BY id`,
        );
        expect(rows[2][1]).toBe(ids[1].id);
      });

      it('down(): ikki uchuvchi `waiting` bo`lsa to`xtaydi (jimgina o`chirmaydi); yetkazilgach o`tadi', async () => {
        await expect(run((r) => m288.down(r))).rejects.toThrow(
          /could not create unique index/,
        );
        await db.query(
          `UPDATE integration_schema.partner_webhook_outbox SET status = 'completed'
          WHERE new_status = 'waiting'`,
        );
        await run((r) => m288.down(r));
        expect(await indexDef()).toMatch(
          /\(partner_id, order_id, new_status\) WHERE/,
        );
        // Qayta up — idempotent.
        await run((r) => m288.up(r));
        expect(await indexDef()).toContain('dedup_after_id');
      });
    });
  },
);
