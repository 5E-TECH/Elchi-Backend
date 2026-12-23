/* eslint-disable @typescript-eslint/require-await -- spec mock'lari: async soxta implementatsiyalar */
import { RpcException } from '@nestjs/microservices';
import type { DataSource } from 'typeorm';
import { DISPATCH_SETTINGS_DEFAULTS } from '@app/common';
import type { DispatchExternalsService } from '../common/dispatch-externals.service';
import type { DispatchSettingsService } from '../common/dispatch-settings.service';
import { CourierLocationService } from './courier-location.service';

/**
 * Elchi Tezkor (BE-03 PR-A) — GPS qabul qilish (DB so'rovlari soxta):
 * paket chegarasi, smena yo'q, bitta INSERT, mock → `fraud_signal`,
 * bo'lim yo'q — o'z-o'zini tiklash. Haqiqiy bo'limlar — pg spec.
 */
const NOW = new Date('2026-12-23T07:00:00Z');
const at = (seconds: number) =>
  new Date(NOW.getTime() + seconds * 1000).toISOString();
const point = (seconds: number, extra: Record<string, unknown> = {}) => ({
  lat: 41.311081,
  lng: 69.240562,
  accuracy_m: 8,
  device_time: at(seconds),
  ...extra,
});

function setup(state: Record<string, unknown> | null) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  let insertFailures = 0;
  const query = jest.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    if (sql.includes('LEFT JOIN')) return state ? [state] : [];
    if (sql.includes('INSERT INTO') && sql.includes('unnest')) {
      if (insertFailures > 0) {
        insertFailures -= 1;
        throw Object.assign(
          new Error(
            'no partition of relation "courier_location" found for row',
          ),
          { code: '23514' },
        );
      }
      // Birinchi nuqta takror (PK) deb hisoblanadi.
      return (params[2] as string[]).slice(1).map((t) => ({ recorded_at: t }));
    }
    if (sql.includes('courier_location_maintain')) {
      return [
        { action: 'created', partition_name: 'courier_location_p20261223' },
      ];
    }
    return [];
  });
  const dataSource = {
    getMetadata: () => ({ tablePath: 'dispatch_schema.courier_location' }),
    options: { schema: 'dispatch_schema' },
    query,
  } as unknown as DataSource;
  const settings = {
    current: jest.fn(async () => ({ ...DISPATCH_SETTINGS_DEFAULTS })),
  };
  const externals = {
    tezkorSettingsStrict: jest.fn(async () => ({ ok: true, payload: {} })),
  };
  const service = new CourierLocationService(
    dataSource,
    settings as unknown as DispatchSettingsService,
    externals as unknown as DispatchExternalsService,
  );
  service.now = () => NOW;
  return {
    service,
    calls,
    externals,
    failInsert: (n: number) => {
      insertFailures = n;
    },
  };
}

const OPEN = {
  shift_id: '5',
  work_state: 'online',
  lat: null,
  lng: null,
  last_gps_at: null,
  started_at: new Date('2026-12-23T04:00:00Z'),
  ended_at: null,
};

describe('CourierLocationService.ingest', () => {
  it('⭐ 20 tadan ko‘p nuqta — 400', async () => {
    const { service } = setup(OPEN);
    await expect(
      service.ingest({
        courier_id: '7',
        points: Array.from({ length: 21 }, (_, i) => point(-i)),
      }),
    ).rejects.toBeInstanceOf(RpcException);
  });

  it('smena ochiq emas — hech narsa yozilmaydi, rejected.no_shift', async () => {
    const { service, calls } = setup(null);
    const res = (await service.ingest({
      courier_id: '7',
      points: [point(-1), point(-2)],
    })) as { data: Record<string, unknown> };
    expect(res.data).toMatchObject({
      accepted: 0,
      shift_open: false,
      rejected: { no_shift: 2 },
    });
    expect(calls).toHaveLength(1);
  });

  it('⭐ bitta INSERT; takror (PK) — duplicates; eng yangi nuqta holatga', async () => {
    const { service, calls } = setup(OPEN);
    const res = (await service.ingest({
      courier_id: '7',
      points: [point(-10), point(-30), point(-20, { accuracy_m: 500 })],
    })) as { data: Record<string, unknown> };
    expect(res.data).toMatchObject({
      accepted: 1,
      duplicates: 1,
      rejected: { low_accuracy: 1 },
      shift_open: true,
    });
    const inserts = calls.filter((c) => c.sql.includes('unnest'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params[2]).toEqual([at(-30), at(-10)]);
    const update = calls.find((c) => c.sql.includes('"last_seen_at" = $2'))!;
    expect(update.params[3]).toEqual(new Date(at(-10)));
    expect(update.params[2]).toBe(false);
    expect(calls.some((c) => c.sql.includes('"subject_type"'))).toBe(false);
  });

  it('⭐ is_mock — trekka emas, fraud_signal (mock_location) + mock_suspected', async () => {
    const { service, calls } = setup(OPEN);
    const res = (await service.ingest({
      courier_id: '7',
      points: [point(-5, { is_mock: true })],
    })) as { data: Record<string, unknown> };
    expect(res.data).toMatchObject({ accepted: 0, rejected: { mock: 1 } });
    expect(calls.some((c) => c.sql.includes('unnest'))).toBe(false);
    const signal = calls.find((c) => c.sql.includes('"subject_type"'))!;
    expect(signal.params[0]).toBe('7');
    expect(signal.params[1]).toBe('mock_location');
    expect(JSON.parse(signal.params[2] as string)).toMatchObject({
      count: 1,
      shift_id: '5',
    });
    const update = calls.find((c) => c.sql.includes('"last_seen_at" = $2'))!;
    expect(update.params[2]).toBe(true);
  });

  it('bo‘lim yo‘q — bo‘limlar yaratiladi (o‘chirishsiz) va bir marta qayta', async () => {
    const { service, calls, failInsert, externals } = setup(OPEN);
    failInsert(1);
    const res = (await service.ingest({
      courier_id: '7',
      points: [point(-3), point(-2)],
    })) as { data: Record<string, unknown> };
    expect(res.data).toMatchObject({ accepted: 1, duplicates: 1 });
    const maintain = calls.find((c) =>
      c.sql.includes('courier_location_maintain'),
    )!;
    // dropExpired=false — retention = maksimum (hech narsa o'chmaydi).
    expect(maintain.params[1]).toBe(3650);
    expect(externals.tezkorSettingsStrict).not.toHaveBeenCalled();
  });
});

describe('CourierLocationService.maintainPartitions', () => {
  it('saqlash muddati storage’dan; o‘qib bo‘lmasa — o‘chirmaydi', async () => {
    const ok = setup(OPEN);
    ok.externals.tezkorSettingsStrict.mockResolvedValueOnce({
      ok: true,
      payload: { gps_retention_days: 120 },
    });
    expect(await ok.service.maintainPartitions()).toMatchObject({
      retention_days: 120,
      created: ['courier_location_p20261223'],
    });
    const call = ok.calls.find((c) => c.sql.includes('maintain'))!;
    expect(call.sql).toContain('"dispatch_schema"."courier_location_maintain"');
    expect(call.params.slice(0, 2)).toEqual([3, 120]);

    const down = setup(OPEN);
    down.externals.tezkorSettingsStrict.mockResolvedValueOnce({
      ok: false,
      payload: null,
    });
    expect(await down.service.maintainPartitions()).toMatchObject({
      retention_days: null,
    });
    expect(down.calls.find((c) => c.sql.includes('maintain'))!.params[1]).toBe(
      3650,
    );
  });
});
