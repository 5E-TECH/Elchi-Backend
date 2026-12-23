/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import { RpcException } from '@nestjs/microservices';
import { PATTERN_METADATA } from '@nestjs/microservices/constants';
import { of, throwError, TimeoutError } from 'rxjs';
import {
  ActivityAction,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_SETTINGS_CMD,
  TEZKOR_SETTINGS_ERROR_CODES,
  TEZKOR_SETTINGS_GROUPS,
  checkTezkorSettingsPayload,
} from '@app/common';
import { TezkorSettings } from '../entities/tezkor-settings.entity';
import { TezkorSettingsController } from './tezkor-settings.controller';
import { TezkorSettingsService } from './tezkor-settings.service';

/**
 * Elchi Tezkor (BE-01) — deploy'siz sozlamalar: taklif finance'da
 * `settings_change` so'rovini yaratadi (sozlama o'zgarmaydi), tasdiqlangan
 * o'zgarish (`apply`) yangi versiyani faol qiladi va eskisini o'chiradi,
 * `approval_id` bo'yicha idempotent.
 */
const ADMIN = { id: '7', roles: ['admin'] };

function createWorld(seed: Partial<TezkorSettings>[] = []) {
  let seq = 0;
  let rows: TezkorSettings[] = seed.map((row) => ({
    id: String(++seq),
    approval_id: null,
    created_by: null,
    created_at: new Date('2026-12-22T00:00:00.000Z'),
    effective_from: new Date('2026-12-22T00:00:00.000Z'),
    ...row,
  }));
  const clone = (row: TezkorSettings): TezkorSettings => ({ ...row });
  const matches = (row: TezkorSettings, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(
      ([key, value]) => String((row as never)[key]) === String(value),
    );
  const sortBy = (list: TezkorSettings[], order?: Record<string, string>) =>
    order?.version
      ? [...list].sort((a, b) => b.version - a.version)
      : [...list].sort((a, b) => Number(a.id) - Number(b.id));

  const repo = {
    find: jest.fn(
      (options: {
        where?: Record<string, unknown>;
        order?: Record<string, string>;
        take?: number;
      }) =>
        Promise.resolve(
          sortBy(
            rows.filter((row) => matches(row, options.where)),
            options.order,
          )
            .slice(0, options.take ?? rows.length)
            .map(clone),
        ),
    ),
    findOne: jest.fn(
      (options: {
        where?: Record<string, unknown>;
        order?: Record<string, string>;
      }) => {
        const found = sortBy(
          rows.filter((row) => matches(row, options.where)),
          options.order,
        )[0];
        return Promise.resolve(found ? clone(found) : null);
      },
    ),
    update: jest.fn((where: { id: string }, patch: Partial<TezkorSettings>) => {
      rows = rows.map((row) =>
        row.id === where.id ? { ...row, ...patch } : row,
      );
      return Promise.resolve({ affected: 1 });
    }),
    create: jest.fn((data: Partial<TezkorSettings>) => ({ ...data })),
    save: jest.fn((entity: TezkorSettings) => {
      // DB: UQ_TEZKOR_SETTINGS_ACTIVE (guruhda bitta faol qator).
      if (
        entity.is_active &&
        rows.some((row) => row.group === entity.group && row.is_active)
      ) {
        return Promise.reject(new Error('UQ_TEZKOR_SETTINGS_ACTIVE'));
      }
      entity.id = String(++seq);
      entity.created_at = new Date('2026-12-22T10:00:00.000Z');
      rows.push(clone(entity));
      return Promise.resolve(entity);
    }),
  };
  const query = jest.fn(() => Promise.resolve([]));
  const manager = { getRepository: () => repo, query };
  const dataSource = {
    getRepository: () => repo,
    transaction: jest.fn((work: (m: typeof manager) => unknown) =>
      Promise.resolve(work(manager)),
    ),
  };
  const activityLog = { logWithin: jest.fn(() => Promise.resolve({})) };
  const financeSend = jest.fn((_pattern: unknown, payload: any) =>
    of({
      statusCode: 201,
      message: "Tasdiq so'rovi yaratildi",
      data: { id: '12', status: 'pending', ...payload },
    }),
  );
  const service = new TezkorSettingsService(
    dataSource as never,
    activityLog as never,
    { send: financeSend } as never,
  );
  return { service, financeSend, activityLog, query, rows: () => rows };
}

const pilotV1 = {
  group: 'pilot' as const,
  version: 1,
  payload: { hq_couriers_only: true },
  is_active: true,
};

async function rpcError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgandi');
}

describe('Tezkor BE-01 — sozlamalarni o‘qish', () => {
  it('list: har guruh — faol qator yoki kod sukuti (is_default)', async () => {
    const w = createWorld([pilotV1]);
    const res: any = await w.service.list();

    expect(res.data.items.map((item: any) => item.group)).toEqual([
      ...TEZKOR_SETTINGS_GROUPS,
    ]);
    const pilot = res.data.items.find((item: any) => item.group === 'pilot');
    expect(pilot).toMatchObject({
      version: 1,
      payload: { hq_couriers_only: true },
      is_default: false,
    });
    const dispatch = res.data.items.find(
      (item: any) => item.group === 'dispatch',
    );
    expect(dispatch).toMatchObject({
      version: 0,
      payload: {},
      is_default: true,
    });
  });

  it('get: noma’lum guruh — 400 TEZKOR_SETTINGS_GROUP_INVALID', async () => {
    const w = createWorld();
    expect(await rpcError(w.service.get({ group: 'boss' }))).toMatchObject({
      statusCode: 400,
      code: TEZKOR_SETTINGS_ERROR_CODES.GROUP_INVALID,
    });
  });

  it('get: qatorsiz pilot — kod sukuti `hq_couriers_only: true`', async () => {
    const w = createWorld();
    const res: any = await w.service.get({ group: 'pilot' });
    expect(res.data).toMatchObject({
      group: 'pilot',
      active: { version: 0, payload: { hq_couriers_only: true } },
      versions: [],
    });
  });
});

describe('Tezkor BE-01 — taklif (propose)', () => {
  it('⭐ finance’da settings_change so‘rovi yaratiladi, sozlama O‘ZGARMAYDI', async () => {
    const w = createWorld([pilotV1]);
    const res: any = await w.service.propose({
      group: 'pilot',
      payload: { hq_couriers_only: false },
      reason: 'Filial kuryerlari ham',
      requester: ADMIN,
    });

    expect(res.statusCode).toBe(201);
    expect(w.financeSend).toHaveBeenCalledTimes(1);
    const [pattern, payload] = w.financeSend.mock.calls[0];
    expect(pattern).toEqual({ cmd: TEZKOR_APPROVAL_CMD.create });
    expect(payload).toMatchObject({
      kind: 'settings_change',
      entity_type: 'tezkor_settings',
      entity_id: 'pilot',
      payload: {
        group: 'pilot',
        payload: { hq_couriers_only: false },
        base_version: 1,
      },
      reason: 'Filial kuryerlari ham',
      requester: ADMIN,
      single_pending: true,
    });
    expect(w.rows()).toHaveLength(1);
    expect(w.rows()[0]).toMatchObject({ version: 1, is_active: true });
  });

  it.each([
    ['pilot: noma’lum kalit', 'pilot', { hq_couriers_only: true, x: 1 }, 'x'],
    [
      'pilot: tur noto‘g‘ri',
      'pilot',
      { hq_couriers_only: 'yes' },
      'hq_couriers_only',
    ],
    ['pilot: majburiy kalit yo‘q', 'pilot', {}, 'hq_couriers_only'],
    ['massiv', 'cutoff', [1], 'payload'],
    ['camelCase kalit', 'cutoff', { cutOff: '18:00' }, 'cutOff'],
  ])(
    '%s — 400 TEZKOR_SETTINGS_PAYLOAD_INVALID, finance chaqirilmaydi',
    async (_label, group, payload, field) => {
      const w = createWorld([pilotV1]);
      const err = await rpcError(
        w.service.propose({
          group,
          payload,
          reason: 'sabab',
          requester: ADMIN,
        }),
      );
      expect(err).toMatchObject({
        statusCode: 400,
        code: TEZKOR_SETTINGS_ERROR_CODES.PAYLOAD_INVALID,
        field,
      });
      expect(w.financeSend).not.toHaveBeenCalled();
    },
  );

  it('finance xatosi (409 APPROVAL_PENDING_EXISTS) o‘zgarishsiz uzatiladi; timeout — 503', async () => {
    const w = createWorld([pilotV1]);
    w.financeSend.mockImplementationOnce(() =>
      throwError(() => ({
        statusCode: 409,
        message: 'ochiq so‘rov bor',
        code: 'APPROVAL_PENDING_EXISTS',
        approval_id: '12',
      })),
    );
    expect(
      await rpcError(
        w.service.propose({
          group: 'pilot',
          payload: { hq_couriers_only: false },
          reason: 'sabab',
          requester: ADMIN,
        }),
      ),
    ).toMatchObject({
      statusCode: 409,
      code: 'APPROVAL_PENDING_EXISTS',
      approval_id: '12',
    });

    w.financeSend.mockImplementationOnce(() =>
      throwError(() => new TimeoutError()),
    );
    expect(
      await rpcError(
        w.service.propose({
          group: 'pilot',
          payload: { hq_couriers_only: false },
          reason: 'sabab',
          requester: ADMIN,
        }),
      ),
    ).toMatchObject({ statusCode: 503 });
    // Yaratish idempotent emas — transport xatosida qayta yuborilmaydi.
    expect(w.financeSend).toHaveBeenCalledTimes(2);
  });
});

describe('Tezkor BE-01 — tasdiqlangan o‘zgarishni qo‘llash (apply)', () => {
  const applyInput = {
    approval_id: '12',
    group: 'pilot',
    payload: { hq_couriers_only: false },
    requested_by: '7',
    approved_by: '8',
    approved_at: '2026-12-22T11:00:00.000Z',
  };

  it('⭐ yangi versiya faol, eskisi o‘chadi (tarixda qoladi), jurnal tranzaksiyada', async () => {
    const w = createWorld([pilotV1]);
    const res: any = await w.service.apply(applyInput);

    expect(res.data).toMatchObject({
      group: 'pilot',
      version: 2,
      payload: { hq_couriers_only: false },
      approval_id: '12',
      created_by: '7',
      is_active: true,
      effective_from: '2026-12-22T11:00:00.000Z',
    });
    const rows = w.rows();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.version === 1)).toMatchObject({
      is_active: false,
      payload: { hq_couriers_only: true },
    });
    expect(rows.filter((row) => row.is_active)).toHaveLength(1);
    expect(w.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['tezkor_settings:pilot'],
    );
    expect(w.activityLog.logWithin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        entity_type: 'TezkorSettings',
        action: ActivityAction.UPDATED,
        old_value: { version: 1, payload: { hq_couriers_only: true } },
        new_value: { version: 2, payload: { hq_couriers_only: false } },
        user_id: '8',
        description:
          'Tezkor sozlamasi «pilot» — 2-versiya kuchga kirdi (tasdiq #12)',
      }),
    );

    const after: any = await w.service.get({ group: 'pilot' });
    expect(after.data.active).toMatchObject({ version: 2, is_active: true });
    expect(after.data.versions.map((v: any) => v.version)).toEqual([2, 1]);
  });

  it('⭐ takroriy qo‘llash (outbox qayta yubordi) — idempotent, yangi versiya yo‘q', async () => {
    const w = createWorld([pilotV1]);
    await w.service.apply(applyInput);
    const again: any = await w.service.apply(applyInput);

    expect(again.data).toMatchObject({ version: 2, idempotent: true });
    expect(w.rows()).toHaveLength(2);
    expect(w.activityLog.logWithin).toHaveBeenCalledTimes(1);
  });

  it('qatorsiz guruhga birinchi o‘zgarish — 1-versiya', async () => {
    const w = createWorld();
    const res: any = await w.service.apply({
      ...applyInput,
      group: 'dispatch',
      payload: { escalation_minutes: 5 },
    });
    expect(res.data).toMatchObject({
      group: 'dispatch',
      version: 1,
      is_active: true,
    });
  });

  it('noto‘g‘ri approval_id / guruh / qiymat — 400, hech narsa yozilmaydi', async () => {
    const w = createWorld([pilotV1]);
    for (const patch of [
      { approval_id: 'abc' },
      { group: 'boss' },
      { payload: { hq_couriers_only: 'no' } },
    ]) {
      expect(
        await rpcError(w.service.apply({ ...applyInput, ...patch })),
      ).toMatchObject({ statusCode: 400 });
    }
    expect(w.rows()).toHaveLength(1);
  });
});

describe('Tezkor BE-01 — order controller naqshlari', () => {
  const handler = (name: string) =>
    Object.getOwnPropertyDescriptor(TezkorSettingsController.prototype, name)
      ?.value as (...args: unknown[]) => Promise<unknown>;

  it.each([
    ['list', TEZKOR_SETTINGS_CMD.list],
    ['get', TEZKOR_SETTINGS_CMD.get],
    ['propose', TEZKOR_SETTINGS_CMD.propose],
    ['apply', TEZKOR_SETTINGS_CMD.apply],
  ])('%s → %s', (name, cmd) => {
    expect(Reflect.getMetadata(PATTERN_METADATA, handler(name))).toEqual([
      { cmd },
    ]);
  });
});

describe('checkTezkorSettingsPayload', () => {
  it('pilot — aniq sxema; sxemasiz guruh — istalgan snake_case obyekt', () => {
    expect(
      checkTezkorSettingsPayload('pilot', { hq_couriers_only: false }),
    ).toEqual({ ok: true, value: { hq_couriers_only: false } });
    expect(
      checkTezkorSettingsPayload('sms', { sender: 'Elchi', limits: [1, 2] }),
    ).toMatchObject({ ok: true });
    expect(
      checkTezkorSettingsPayload('sms', { big: 'x'.repeat(20_000) }),
    ).toMatchObject({ ok: false, field: 'payload' });
    expect(checkTezkorSettingsPayload('sms', null)).toMatchObject({
      ok: false,
      field: 'payload',
    });
  });
});
