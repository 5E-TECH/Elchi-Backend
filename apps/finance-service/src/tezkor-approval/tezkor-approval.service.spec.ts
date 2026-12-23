/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { RpcException } from '@nestjs/microservices';
import { PATTERN_METADATA } from '@nestjs/microservices/constants';
import {
  ActivityAction,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_APPROVAL_ERROR_CODES,
  TEZKOR_CITY_ADMIN_CMD,
  TEZKOR_SETTINGS_CMD,
} from '@app/common';
import { ApprovalRequest } from '../entities/approval-request.entity';
import { TezkorApprovalController } from './tezkor-approval.controller';
import { TezkorApprovalExecutors } from './tezkor-approval.executors';
import { TezkorApprovalService } from './tezkor-approval.service';

/**
 * Elchi Tezkor (BE-01) — umumiy 2 bosqichli tasdiq: so'rovchi o'zi
 * tasdiqlay olmaydi (403 APPROVAL_SAME_USER), faqat `pending` o'zgaradi (409),
 * bekorni faqat so'rovchi qiladi, takroriy qaror idempotent, har o'tish
 * jurnalga tranzaksiya ichida yoziladi, `settings_change` tasdig'i outbox
 * orqali order-service'ga ketadi.
 *
 * Xotiradagi soxta repozitoriy: `transaction` xato bo'lsa qatorlar avvalgi
 * holatiga qaytadi (Postgres ROLLBACK kabi).
 */
const ADMIN_A = { id: '7', roles: ['admin'] };
const ADMIN_B = { id: '8', roles: ['admin'] };
const FINANCE = { id: '9', roles: ['finance'] };
const SUPERADMIN = { id: '1', roles: ['superadmin'] };

type Row = ApprovalRequest;

function createWorld() {
  let rows: Row[] = [];
  let seq = 0;

  const matches = (row: Row, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(
      ([key, value]) => String((row as never)[key]) === String(value),
    );
  const clone = (row: Row): Row => ({
    ...row,
    payload: JSON.parse(JSON.stringify(row.payload ?? {})),
  });

  const repo = {
    create: jest.fn((data: Partial<Row>) => ({ ...data }) as Row),
    save: jest.fn((entity: Row) => {
      if (
        entity.approved_by !== null &&
        entity.approved_by !== undefined &&
        String(entity.approved_by) === String(entity.requested_by)
      ) {
        // DB CHECK `CHK_APPROVAL_REQUEST_NOT_SELF`.
        return Promise.reject(new Error('CHK_APPROVAL_REQUEST_NOT_SELF'));
      }
      if (!entity.id) {
        entity.id = String(++seq);
        entity.requested_at = new Date('2026-12-22T09:00:00.000Z');
        rows.push(clone(entity));
      } else {
        rows = rows.map((row) => (row.id === entity.id ? clone(entity) : row));
      }
      return Promise.resolve(entity);
    }),
    findOne: jest.fn(
      (options: {
        where?: Record<string, unknown>;
        order?: Record<string, string>;
      }) => {
        const found = rows
          .filter((row) => matches(row, options.where))
          .sort((a, b) => Number(b.id) - Number(a.id))[0];
        return Promise.resolve(found ? clone(found) : null);
      },
    ),
    findAndCount: jest.fn(
      (options: {
        where?: Record<string, unknown>;
        skip?: number;
        take?: number;
      }) => {
        const all = rows
          .filter((row) => matches(row, options.where))
          .sort((a, b) => Number(b.id) - Number(a.id));
        const page = all.slice(
          options.skip ?? 0,
          (options.skip ?? 0) + (options.take ?? all.length),
        );
        return Promise.resolve([page.map(clone), all.length]);
      },
    ),
  };

  const query = jest.fn(() => Promise.resolve([]));
  const manager = { getRepository: () => repo, query };
  const dataSource = {
    getRepository: () => repo,
    transaction: jest.fn(async (work: (m: typeof manager) => unknown) => {
      const snapshot = rows.map(clone);
      const seqBefore = seq;
      try {
        return await work(manager);
      } catch (error) {
        rows = snapshot;
        seq = seqBefore;
        throw error;
      }
    }),
  };
  const activityLog = { logWithin: jest.fn(() => Promise.resolve({})) };
  const outbox = { enqueue: jest.fn(() => Promise.resolve({})) };
  const executors = new TezkorApprovalExecutors(outbox as never);
  const service = new TezkorApprovalService(
    dataSource as never,
    activityLog as never,
    executors,
  );
  return {
    service,
    executors,
    outbox,
    activityLog,
    query,
    rows: () => rows,
  };
}

async function rpcError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgandi');
}

const settingsRequest = (requester = ADMIN_A) => ({
  kind: 'settings_change',
  entity_type: 'tezkor_settings',
  entity_id: 'pilot',
  payload: {
    group: 'pilot',
    payload: { hq_couriers_only: false },
    base_version: 1,
  },
  reason: 'Pilot filial kuryerlariga kengayadi',
  requester,
  single_pending: true,
});

describe('Tezkor BE-01 — 2 bosqichli tasdiq: yaratish', () => {
  it('⭐ yaratiladi: pending, so‘rovchi yoziladi, jurnal tranzaksiyada', async () => {
    const w = createWorld();
    const res: any = await w.service.create(settingsRequest());

    expect(res.statusCode).toBe(201);
    expect(res.data).toMatchObject({
      id: '1',
      kind: 'settings_change',
      status: 'pending',
      requested_by: '7',
      approved_by: null,
      reason: 'Pilot filial kuryerlariga kengayadi',
    });
    expect(w.activityLog.logWithin).toHaveBeenCalledTimes(1);
    expect(w.activityLog.logWithin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entity_type: 'TezkorApproval',
        entity_id: '1',
        action: ActivityAction.CREATED,
        user_id: '7',
      }),
    );
    // single_pending — advisory lock olinadi.
    expect(w.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['tezkor_approval:settings_change:tezkor_settings:pilot'],
    );
  });

  it.each([
    ['sabab yo‘q', { reason: undefined }],
    ['sabab juda qisqa', { reason: '  a ' }],
    ['noma‘lum tur', { kind: 'boss' }],
    ['payload massiv', { payload: [1, 2] }],
    ['entity_id bo‘sh', { entity_id: '' }],
  ])('%s — 400, hech narsa yozilmaydi', async (_label, patch) => {
    const w = createWorld();
    const err = await rpcError(
      w.service.create({ ...settingsRequest(), ...patch }),
    );
    expect(err.statusCode).toBe(400);
    expect(w.rows()).toHaveLength(0);
  });

  it('bajaruvchisi ulanmagan tur — 400 APPROVAL_KIND_NOT_SUPPORTED', async () => {
    const w = createWorld();
    const err = await rpcError(
      w.service.create({
        ...settingsRequest(),
        kind: 't1_paid',
        entity_type: 't1_registry',
        entity_id: '5',
      }),
    );
    expect(err).toMatchObject({
      statusCode: 400,
      code: TEZKOR_APPROVAL_ERROR_CODES.KIND_NOT_SUPPORTED,
    });
    expect(w.executors.supportedKinds()).toEqual([
      'settings_change',
      'tariff_change',
    ]);
  });

  it('so‘rovchisiz — 403', async () => {
    const w = createWorld();
    const err = await rpcError(
      w.service.create({ ...settingsRequest(), requester: undefined }),
    );
    expect(err.statusCode).toBe(403);
  });

  it('⭐ shu guruhga ochiq so‘rov bor — 409 APPROVAL_PENDING_EXISTS (approval_id)', async () => {
    const w = createWorld();
    await w.service.create(settingsRequest());
    const err = await rpcError(w.service.create(settingsRequest(ADMIN_B)));
    expect(err).toMatchObject({
      statusCode: 409,
      code: TEZKOR_APPROVAL_ERROR_CODES.PENDING_EXISTS,
      approval_id: '1',
    });
    expect(w.rows()).toHaveLength(1);
  });
});

describe('Tezkor BE-01 — 2 bosqichli tasdiq: qaror', () => {
  const seeded = async () => {
    const w = createWorld();
    await w.service.create(settingsRequest(ADMIN_A));
    w.activityLog.logWithin.mockClear();
    return w;
  };

  it('⭐ so‘rovchi o‘zi tasdiqlasa — 403 APPROVAL_SAME_USER, holat o‘zgarmaydi', async () => {
    const w = await seeded();
    const err = await rpcError(
      w.service.approve({ id: '1', requester: ADMIN_A }),
    );
    expect(err).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.SAME_USER,
    });
    expect(w.rows()[0].status).toBe('pending');
    expect(w.outbox.enqueue).not.toHaveBeenCalled();
    expect(w.activityLog.logWithin).not.toHaveBeenCalled();
  });

  it('so‘rovchi o‘zi rad etsa ham — 403 APPROVAL_SAME_USER', async () => {
    const w = await seeded();
    const err = await rpcError(
      w.service.reject({ id: '1', reason: 'Kerak emas', requester: ADMIN_A }),
    );
    expect(err).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.SAME_USER,
    });
  });

  it('tur bo‘yicha huquq yo‘q (moliya sozlamani tasdiqlay olmaydi) — 403 APPROVAL_ROLE_FORBIDDEN', async () => {
    const w = await seeded();
    const err = await rpcError(
      w.service.approve({ id: '1', requester: FINANCE }),
    );
    expect(err).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.ROLE_FORBIDDEN,
    });
    expect(w.rows()[0].status).toBe('pending');
  });

  it('⭐ boshqa admin tasdiqlaydi: approved, outbox → order.tezkor.settings.apply, jurnal', async () => {
    const w = await seeded();
    const res: any = await w.service.approve({ id: '1', requester: ADMIN_B });

    expect(res.statusCode).toBe(200);
    expect(res.data).toMatchObject({
      status: 'approved',
      requested_by: '7',
      approved_by: '8',
      decided_by: '8',
    });
    expect(res.data.approved_at).toEqual(expect.any(String));
    expect(w.outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(w.outbox.enqueue).toHaveBeenCalledWith(
      'ORDER',
      TEZKOR_SETTINGS_CMD.apply,
      expect.objectContaining({
        approval_id: '1',
        group: 'pilot',
        payload: { hq_couriers_only: false },
        requested_by: '7',
        approved_by: '8',
      }),
      expect.objectContaining({ manager: expect.anything() }),
    );
    expect(w.activityLog.logWithin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entity_id: '1',
        action: ActivityAction.STATUS_CHANGE,
        old_value: { status: 'pending' },
        new_value: expect.objectContaining({
          status: 'approved',
          approved_by: '8',
        }),
        user_id: '8',
      }),
    );
  });

  it('⭐ takroriy tasdiq (o‘sha xodim) — o‘sha natija, idempotent, bajaruvchi qayta ishlamaydi', async () => {
    const w = await seeded();
    const first: any = await w.service.approve({ id: '1', requester: ADMIN_B });
    const again: any = await w.service.approve({ id: '1', requester: ADMIN_B });

    expect(again.statusCode).toBe(200);
    expect(again.data).toMatchObject({
      ...first.data,
      idempotent: true,
    });
    expect(w.outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(w.activityLog.logWithin).toHaveBeenCalledTimes(1);
  });

  it('⭐ pending emas: boshqa xodim tasdiqlagan / rad etilgan / bekor — 409 APPROVAL_NOT_PENDING (status)', async () => {
    const approved = await seeded();
    await approved.service.approve({ id: '1', requester: ADMIN_B });
    expect(
      await rpcError(
        approved.service.approve({ id: '1', requester: SUPERADMIN }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: TEZKOR_APPROVAL_ERROR_CODES.NOT_PENDING,
      status: 'approved',
    });
    expect(
      await rpcError(
        approved.service.reject({
          id: '1',
          reason: 'Kech qoldi',
          requester: SUPERADMIN,
        }),
      ),
    ).toMatchObject({ statusCode: 409, status: 'approved' });
    expect(
      await rpcError(approved.service.cancel({ id: '1', requester: ADMIN_A })),
    ).toMatchObject({ statusCode: 409, status: 'approved' });

    const rejected = await seeded();
    await rejected.service.reject({
      id: '1',
      reason: 'Muddati noto‘g‘ri',
      requester: ADMIN_B,
    });
    expect(
      await rpcError(rejected.service.approve({ id: '1', requester: ADMIN_B })),
    ).toMatchObject({ statusCode: 409, status: 'rejected' });
    expect(rejected.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('rad etish: sabab majburiy (400), keyin rejected + reject_reason, takror — idempotent', async () => {
    const w = await seeded();
    expect(
      await rpcError(
        w.service.reject({ id: '1', reason: ' ', requester: ADMIN_B }),
      ),
    ).toMatchObject({ statusCode: 400 });

    const res: any = await w.service.reject({
      id: '1',
      reason: 'Cut-off bilan kelishilmagan',
      requester: ADMIN_B,
    });
    expect(res.data).toMatchObject({
      status: 'rejected',
      reject_reason: 'Cut-off bilan kelishilmagan',
      approved_by: null,
      decided_by: '8',
    });
    const again: any = await w.service.reject({
      id: '1',
      reason: 'boshqa matn',
      requester: ADMIN_B,
    });
    expect(again.data).toMatchObject({
      status: 'rejected',
      reject_reason: 'Cut-off bilan kelishilmagan',
      idempotent: true,
    });
    expect(w.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('⭐ bekor qilish: faqat so‘rovchi — boshqasi 403 APPROVAL_NOT_REQUESTER', async () => {
    const w = await seeded();
    expect(
      await rpcError(w.service.cancel({ id: '1', requester: ADMIN_B })),
    ).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.NOT_REQUESTER,
    });
    expect(
      await rpcError(w.service.cancel({ id: '1', requester: SUPERADMIN })),
    ).toMatchObject({ statusCode: 403 });
    expect(w.rows()[0].status).toBe('pending');

    const res: any = await w.service.cancel({ id: '1', requester: ADMIN_A });
    expect(res.data).toMatchObject({
      status: 'cancelled',
      decided_by: '7',
      approved_by: null,
    });
    const again: any = await w.service.cancel({ id: '1', requester: ADMIN_A });
    expect(again.data).toMatchObject({ status: 'cancelled', idempotent: true });
    // Bekor qilingach yangi taklif yaratsa bo'ladi.
    const next: any = await w.service.create(settingsRequest(ADMIN_A));
    expect(next.data).toMatchObject({ id: '2', status: 'pending' });
  });

  it('bajaruvchi yiqilsa — tasdiq ham yozilmaydi (pending qoladi)', async () => {
    const w = await seeded();
    w.outbox.enqueue.mockRejectedValueOnce(new Error('outbox down'));
    await expect(
      w.service.approve({ id: '1', requester: ADMIN_B }),
    ).rejects.toThrow('outbox down');
    expect(w.rows()[0]).toMatchObject({ status: 'pending', approved_by: null });
  });

  it('topilmadi / id noto‘g‘ri — 404 APPROVAL_NOT_FOUND', async () => {
    const w = await seeded();
    for (const id of ['999', 'abc']) {
      expect(
        await rpcError(w.service.approve({ id, requester: ADMIN_B })),
      ).toMatchObject({
        statusCode: 404,
        code: TEZKOR_APPROVAL_ERROR_CODES.NOT_FOUND,
      });
    }
    expect(await rpcError(w.service.get({ id: '999' }))).toMatchObject({
      statusCode: 404,
    });
  });

  it('ro‘yxat: status/kind filtri, sahifalash, noto‘g‘ri filtr — 400', async () => {
    const w = await seeded();
    await w.service.approve({ id: '1', requester: ADMIN_B });
    await w.service.create(settingsRequest(ADMIN_A));

    const pending: any = await w.service.list({
      status: 'pending',
      kind: 'settings_change',
    });
    expect(pending.data.items.map((item: any) => item.id)).toEqual(['2']);
    expect(pending.data.pagination).toEqual({
      total: 1,
      page: 1,
      limit: 20,
      totalPages: 1,
    });
    const all: any = await w.service.list({ limit: 1, page: 2 });
    expect(all.data.items.map((item: any) => item.id)).toEqual(['1']);
    expect(all.data.pagination).toMatchObject({ total: 2, totalPages: 2 });

    expect(await rpcError(w.service.list({ status: 'done' }))).toMatchObject({
      statusCode: 400,
    });
  });
});

describe('Tezkor BE-02 PR-C — tariff_change bajaruvchisi', () => {
  const tariffRequest = (requester = ADMIN_A) => ({
    kind: 'tariff_change',
    entity_type: 'city_tariff',
    entity_id: 'city_km',
    payload: {
      tariff_version_id: '4',
      version: 3,
      params: { base_price: 15_000 },
      effective_from: '2027-01-01T00:00:00.000Z',
      base_tariff_version_id: '2',
    },
    reason: 'Yanvardan yangi tarif',
    requester,
    single_pending: true,
  });
  const seeded = async () => {
    const w = createWorld();
    const res: any = await w.service.create(tariffRequest(ADMIN_A));
    expect(res.statusCode).toBe(201);
    w.activityLog.logWithin.mockClear();
    return w;
  };

  it('⭐ yaratiladi (bajaruvchi ulangan) — 201', async () => {
    const w = await seeded();
    expect(w.rows()[0]).toMatchObject({
      kind: 'tariff_change',
      status: 'pending',
      entity_id: 'city_km',
    });
    expect(w.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('⭐ so‘rovchi o‘zi tasdiqlay olmaydi — 403 APPROVAL_SAME_USER, logistics’ga hech narsa', async () => {
    const w = await seeded();
    const err = await rpcError(
      w.service.approve({ id: '1', requester: ADMIN_A }),
    );
    expect(err).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.SAME_USER,
    });
    expect(w.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('moliya tarifni tasdiqlay olmaydi — 403 APPROVAL_ROLE_FORBIDDEN', async () => {
    const w = await seeded();
    const err = await rpcError(
      w.service.approve({ id: '1', requester: FINANCE }),
    );
    expect(err).toMatchObject({
      statusCode: 403,
      code: TEZKOR_APPROVAL_ERROR_CODES.ROLE_FORBIDDEN,
    });
  });

  it('⭐ boshqa admin tasdiqlaydi → outbox LOGISTICS `logistics.city.tariff.apply` (bitta tranzaksiyada)', async () => {
    const w = await seeded();
    await w.service.approve({ id: '1', requester: SUPERADMIN });
    expect(w.outbox.enqueue).toHaveBeenCalledTimes(1);
    expect(w.outbox.enqueue).toHaveBeenCalledWith(
      'LOGISTICS',
      TEZKOR_CITY_ADMIN_CMD.tariffApply,
      expect.objectContaining({
        approval_id: '1',
        tariff_version_id: '4',
        status: 'approved',
        effective_from: '2027-01-01T00:00:00.000Z',
        requested_by: '7',
        approved_by: '1',
        approved_at: expect.any(String),
      }),
      expect.objectContaining({ manager: expect.anything() }),
    );
    // Takroriy tasdiq — idempotent, outbox qayta yozilmaydi.
    await w.service.approve({ id: '1', requester: SUPERADMIN });
    expect(w.outbox.enqueue).toHaveBeenCalledTimes(1);
  });

  it('⭐ rad etilsa → outbox `logistics.city.tariff.release` (status rejected)', async () => {
    const w = await seeded();
    await w.service.reject({
      id: '1',
      reason: 'Raqamlar kelishilmagan',
      requester: ADMIN_B,
    });
    expect(w.outbox.enqueue).toHaveBeenCalledWith(
      'LOGISTICS',
      TEZKOR_CITY_ADMIN_CMD.tariffRelease,
      expect.objectContaining({
        approval_id: '1',
        tariff_version_id: '4',
        status: 'rejected',
      }),
      expect.objectContaining({ manager: expect.anything() }),
    );
  });

  it('⭐ so‘rovchi bekor qilsa → release (status cancelled)', async () => {
    const w = await seeded();
    await w.service.cancel({ id: '1', requester: ADMIN_A });
    expect(w.outbox.enqueue).toHaveBeenCalledWith(
      'LOGISTICS',
      TEZKOR_CITY_ADMIN_CMD.tariffRelease,
      expect.objectContaining({ status: 'cancelled', tariff_version_id: '4' }),
      expect.anything(),
    );
  });

  it('release yozilmasa — rad etish ham yozilmaydi (pending qoladi)', async () => {
    const w = await seeded();
    w.outbox.enqueue.mockRejectedValueOnce(new Error('outbox down'));
    await expect(
      w.service.reject({ id: '1', reason: 'Kerak emas', requester: ADMIN_B }),
    ).rejects.toThrow('outbox down');
    expect(w.rows()[0].status).toBe('pending');
  });

  it('settings_change rad etilsa — release yo‘q (outbox bo‘sh)', async () => {
    const w = createWorld();
    await w.service.create(settingsRequest(ADMIN_A));
    await w.service.reject({
      id: '1',
      reason: 'Kerak emas',
      requester: ADMIN_B,
    });
    expect(w.outbox.enqueue).not.toHaveBeenCalled();
  });
});

describe('Tezkor BE-01 — finance controller naqshlari', () => {
  const handler = (name: string) =>
    Object.getOwnPropertyDescriptor(TezkorApprovalController.prototype, name)
      ?.value as (...args: unknown[]) => Promise<unknown>;

  it.each([
    ['create', TEZKOR_APPROVAL_CMD.create],
    ['list', TEZKOR_APPROVAL_CMD.list],
    ['get', TEZKOR_APPROVAL_CMD.get],
    ['approve', TEZKOR_APPROVAL_CMD.approve],
    ['reject', TEZKOR_APPROVAL_CMD.reject],
    ['cancel', TEZKOR_APPROVAL_CMD.cancel],
  ])('%s → %s', (name, cmd) => {
    expect(Reflect.getMetadata(PATTERN_METADATA, handler(name))).toEqual([
      { cmd },
    ]);
  });

  it('approve: payload servisga o‘zgarishsiz uzatiladi', async () => {
    const approvals = { approve: jest.fn().mockResolvedValue('ok') };
    const rmqService = { ack: jest.fn(), nackForError: jest.fn() };
    await handler('approve').call(
      { rmqService, approvals },
      { id: '1', requester: ADMIN_B },
      {},
    );
    expect(approvals.approve).toHaveBeenCalledWith({
      id: '1',
      requester: ADMIN_B,
    });
  });
});
