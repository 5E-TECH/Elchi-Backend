import { Logger } from '@nestjs/common';
import { of } from 'rxjs';
import { DataSource } from 'typeorm';
import { Order } from '../entities/order.entity';
import { OrderItem } from '../entities/order-item.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { Branch } from '../entities/branch.entity';
import { PartnerIntakeExemptionService } from './partner-intake-exemption.service';

/**
 * P0-3 (ega 2026-12-09) — qop skani ozodligi HAQIQIY Postgres'da:
 * `isScanExempt` `receiveExternalByScan` QABUL QILADIGAN posilkalarni
 * (qop tokeni YOKI posilka tokeni; NEW + EXTERNAL + o'chirilmagan) topadi va
 * HAMMASI ozod marketlarniki bo'lsagina `true`. `where` massivi (OR) + `In`
 * + `bigint market_id` — mock buni ushlamaydi.
 *
 * Faqat lokal `/elchi_e_test` (CI: warehouse-postgres-specs):
 *   ORDER_WAREHOUSE_PG_TEST_URI=postgres://postgres@127.0.0.1:5432/elchi_e_test
 */
const uri = process.env.ORDER_WAREHOUSE_PG_TEST_URI;
const localTestDatabase = (() => {
  if (!uri) return false;
  const url = new URL(uri);
  return (
    ['127.0.0.1', 'localhost'].includes(url.hostname) &&
    url.pathname === '/elchi_e_test'
  );
})();

const SCHEMA = `p03_intake_exempt_${process.pid}`;
const RIZO_MARKET = '500';
const OTHER_MARKET = '777';

type Row = {
  qr: string;
  batch?: string | null;
  market?: string;
  status?: string;
  source?: 'external' | 'internal';
  deleted?: boolean;
};

(localTestDatabase ? describe : describe.skip)(
  'P0-3 — isScanExempt, haqiqiy Postgres (pg)',
  () => {
    let db: DataSource;
    let service: PartnerIntakeExemptionService;

    const insert = async (row: Row) => {
      await db.query(
        `INSERT INTO "${SCHEMA}".orders
           (market_id, customer_id, status, source, qr_code_token,
            external_batch_token, is_deleted)
         VALUES ($1, 801, $2, $3, $4, $5, $6)`,
        [
          row.market ?? RIZO_MARKET,
          row.status ?? 'new',
          row.source ?? 'external',
          row.qr,
          row.batch ?? null,
          row.deleted ?? false,
        ],
      );
    };

    beforeAll(async () => {
      db = new DataSource({
        type: 'postgres',
        url: uri,
        schema: SCHEMA,
        entities: [Order, OrderItem, OrderTracking, OrderCustodyEvent, Branch],
      });
      await db.initialize();
      await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
      await db.query(`CREATE SCHEMA "${SCHEMA}"`);
      await db.query('CREATE SCHEMA IF NOT EXISTS "branch_schema"');
      await db.synchronize();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      // integration-service: faqat Rizo marketi ozod.
      const integration = {
        send: () => of({ data: { market_ids: [RIZO_MARKET] } }),
      };
      service = new PartnerIntakeExemptionService(
        db.getRepository(Order),
        integration as never,
      );
    }, 30_000);

    afterAll(async () => {
      if (db?.isInitialized) {
        await db.query(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
        await db.destroy();
      }
    });

    beforeEach(async () => {
      await db.query(`TRUNCATE "${SCHEMA}".orders CASCADE`);
    });

    it('⭐ Rizo qopi (3 posilka, qop tokeni) — true', async () => {
      for (const qr of ['r-1', 'r-2', 'r-3']) {
        await insert({ qr, batch: 'QOP-R' });
      }
      await expect(service.isScanExempt(['QOP-R'])).resolves.toBe(true);
    });

    it('Rizo posilkasi o`z tokeni bilan — true', async () => {
      await insert({ qr: 'r-1', batch: 'QOP-R' });
      await expect(service.isScanExempt(['r-1'])).resolves.toBe(true);
    });

    it('⭐ boshqa market qopi — false', async () => {
      await insert({ qr: 'o-1', batch: 'QOP-O', market: OTHER_MARKET });
      await expect(service.isScanExempt(['QOP-O'])).resolves.toBe(false);
    });

    it('⭐ aralash skan (Rizo qopi + boshqa market posilkasi) — false', async () => {
      await insert({ qr: 'r-1', batch: 'QOP-R' });
      await insert({ qr: 'o-1', market: OTHER_MARKET });
      await expect(service.isScanExempt(['QOP-R', 'o-1'])).resolves.toBe(false);
    });

    it('Rizo qopiga begona market posilkasi aralashgan (bir xil qop tokeni) — false', async () => {
      await insert({ qr: 'r-1', batch: 'QOP-X' });
      await insert({ qr: 'o-1', batch: 'QOP-X', market: OTHER_MARKET });
      await expect(service.isScanExempt(['QOP-X'])).resolves.toBe(false);
    });

    it('qabul qilinmaydiganlar hisobga olinmaydi (received / o`chirilgan / ichki)', async () => {
      await insert({ qr: 'r-1', batch: 'QOP-R' });
      // Boshqa marketning shu qopdagi, lekin QABUL QILINMAYDIGAN posilkalari:
      await insert({
        qr: 'o-1',
        batch: 'QOP-R',
        market: OTHER_MARKET,
        status: 'received',
      });
      await insert({
        qr: 'o-2',
        batch: 'QOP-R',
        market: OTHER_MARKET,
        deleted: true,
      });
      await insert({
        qr: 'o-3',
        batch: 'QOP-R',
        market: OTHER_MARKET,
        source: 'internal',
      });
      await expect(service.isScanExempt(['QOP-R'])).resolves.toBe(true);
    });

    it('qabul qilinadigan narsa yo`q (allaqachon received / topilmadi) — false', async () => {
      await insert({ qr: 'r-1', batch: 'QOP-R', status: 'received' });
      await expect(service.isScanExempt(['QOP-R'])).resolves.toBe(false);
      await expect(service.isScanExempt(['yoq'])).resolves.toBe(false);
    });
  },
);
