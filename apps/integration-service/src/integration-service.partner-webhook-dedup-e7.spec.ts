import { FindOperator } from 'typeorm';
import { IntegrationServiceService } from './integration-service.service';

/**
 * E7 (Rizo qop auditi, 2026-12-09) — webhook dedupi HODISANI yo'qotmasin.
 *
 * Outbox jadvali xotirada, `IDX_PWO_DEDUP` qisman unique indeksi bilan AYNI
 * qoida simulyatsiya qilinadi: `(partner_id, order_id, new_status,
 * dedup_after_id)` faqat `pending`/`processing` qatorlar ustida (migratsiya
 * 288). Ilgari indeks `dedup_after_id` siz edi.
 *
 * Asosiy holat: hamkor serveri vaqtincha javob bermayapti, `waiting` hali
 * `pending`. Kuryer sotadi (`sold`), operator rollback qiladi (`waiting`).
 * Oxirgi `waiting` ilgari «dublikat» deb tashlanardi — hamkor buyurtmani
 * sotilgan deb qolardi.
 */

type OutboxRow = {
  id: string;
  partner_id: string;
  order_id: string;
  new_status: string | null;
  dedup_after_id?: string;
  status: string;
  payload: Record<string, unknown>;
};

function uniqueViolation() {
  return Object.assign(new Error('duplicate key'), { code: '23505' });
}

function memoryOutbox() {
  const rows: OutboxRow[] = [];
  const inFlight = (r: OutboxRow) =>
    r.status === 'pending' || r.status === 'processing';
  const repo = {
    rows,
    create: jest.fn((x: Omit<OutboxRow, 'id'>) => ({ ...x })),
    save: jest.fn((x: Omit<OutboxRow, 'id'>) => {
      const dedup = String(x.dedup_after_id ?? '0');
      const clash = rows.some(
        (r) =>
          inFlight(r) &&
          inFlight(x as OutboxRow) &&
          r.partner_id === x.partner_id &&
          r.order_id === x.order_id &&
          r.new_status === x.new_status &&
          String(r.dedup_after_id ?? '0') === dedup,
      );
      if (clash) return Promise.reject(uniqueViolation());
      const row = { ...x, id: String(rows.length + 1) };
      rows.push(row);
      return Promise.resolve(row);
    }),
    findOne: jest.fn(
      ({
        where,
      }: {
        where: {
          partner_id: string;
          order_id: string;
          new_status: FindOperator<string>;
        };
      }) => {
        const not = where.new_status;
        expect(not).toBeInstanceOf(FindOperator);
        expect(not.type).toBe('not');
        const match = [...rows]
          .reverse()
          .find(
            (r) =>
              r.partner_id === where.partner_id &&
              r.order_id === where.order_id &&
              r.new_status !== null &&
              r.new_status !== not.value,
          );
        return Promise.resolve(match ? { id: match.id } : null);
      },
    ),
  };
  return repo;
}

function makeSvc(outbox = memoryOutbox()) {
  const svc: any = Object.create(IntegrationServiceService.prototype);
  svc.partnerShipmentRefRepo = {
    findOne: jest.fn(() =>
      Promise.resolve({
        partner_id: '7',
        external_order_id: 'RZ-1001',
        order_id: '900',
      }),
    ),
  };
  svc.partnerWebhookOutboxRepo = outbox;
  svc.partnerRepo = {
    findOne: jest.fn(() => Promise.resolve({ id: '7', status_map: null })),
  };
  svc.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
  // Darhol yetkazish urinishi — bu specda kerak emas (qatorlar `pending` da).
  svc.processPendingPartnerWebhooks = jest.fn(() => Promise.resolve());
  return { svc: svc as IntegrationServiceService, outbox };
}

const emit = (svc: IntegrationServiceService, status: string) =>
  svc.enqueuePartnerWebhook({
    order_id: '900',
    new_status: status,
  }) as Promise<{
    statusCode: number;
    data: Record<string, unknown>;
  }>;

describe('E7 — webhook dedupi faqat AYNI o`tishning takrorini tashlaydi', () => {
  it('⭐ waiting (pending) → sold → rollback → waiting: oxirgi `waiting` YO`QOLMAYDI', async () => {
    const { svc, outbox } = makeSvc();

    await emit(svc, 'waiting');
    await emit(svc, 'sold');
    const last = await emit(svc, 'waiting');

    expect(last.statusCode).toBe(201);
    expect(outbox.rows.map((r) => r.new_status)).toEqual([
      'waiting',
      'sold',
      'waiting',
    ]);
    // Davr belgilari: birinchi `waiting` — 0, `sold` — 1-qator, oxirgi
    // `waiting` — `sold` qatori (2).
    expect(outbox.rows.map((r) => r.dedup_after_id)).toEqual(['0', '1', '2']);
  });

  it('⭐ ayni o`tishning takroriy emiti (RMQ redelivery) — hamon tashlanadi', async () => {
    const { svc, outbox } = makeSvc();

    await emit(svc, 'waiting');
    const dup = await emit(svc, 'waiting');

    expect(dup.statusCode).toBe(200);
    expect(dup.data).toEqual({ skipped: 'duplicate' });
    expect(outbox.rows).toHaveLength(1);
  });

  it('sold → waiting → sold → sold(takror): oxirgisi tashlanadi, ikkinchi sotuv yetadi', async () => {
    const { svc, outbox } = makeSvc();

    await emit(svc, 'sold');
    await emit(svc, 'waiting');
    await emit(svc, 'sold');
    const dup = await emit(svc, 'sold');

    expect(dup.data).toEqual({ skipped: 'duplicate' });
    expect(outbox.rows.map((r) => r.new_status)).toEqual([
      'sold',
      'waiting',
      'sold',
    ]);
  });

  it('G2 saqlangan: yetkazilgan (`completed`) statusdan keyin ayni status yana o`tadi', async () => {
    const { svc, outbox } = makeSvc();

    await emit(svc, 'waiting');
    outbox.rows[0].status = 'completed';
    const again = await emit(svc, 'waiting');

    expect(again.statusCode).toBe(201);
    expect(outbox.rows).toHaveLength(2);
  });

  it('davr belgisi boshqa buyurtma/hamkor qatorlariga qaramaydi (so`rov sharti)', async () => {
    const { svc, outbox } = makeSvc();

    await emit(svc, 'waiting');

    expect(outbox.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ partner_id: '7', order_id: '900' }),
        order: { id: 'DESC' },
      }),
    );
  });

  it('fail-soft: davrni o`qib bo`lmasa `0` bilan baribir navbatga tushadi', async () => {
    const outbox = memoryOutbox();
    outbox.findOne.mockImplementationOnce(() =>
      Promise.reject(new Error('db down')),
    );
    const { svc } = makeSvc(outbox);

    const res = await emit(svc, 'sold');

    expect(res.statusCode).toBe(201);
    expect(outbox.rows[0].dedup_after_id).toBe('0');
  });
});
