/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/no-unsafe-assignment -- spec mock'lari: async soxta implementatsiyalar */
import { RpcException } from '@nestjs/microservices';
import type { DataSource } from 'typeorm';
import type { TezkorCourierProfileView } from '@app/common';
import type { DispatchExternalsService } from '../common/dispatch-externals.service';
import type { DispatchSettingsService } from '../common/dispatch-settings.service';
import { DISPATCH_SETTINGS_DEFAULTS } from '@app/common';
import { CourierShiftService } from './courier-shift.service';

/**
 * Elchi Tezkor (BE-03 PR-A) — `CourierShiftService` kirish sharti (DB'siz):
 * tasdiqlangan profil, faol akkaunt, pilot — faqat HQ kuryeri. Smena,
 * tanaffus va preflight qoidalari haqiqiy SQL bilan —
 * `dispatch-core.pg.spec.ts`.
 */
const PROFILE: TezkorCourierProfileView = {
  courier_id: '77',
  exists: true,
  user_active: true,
  employment_type: 'self_employed',
  transport: 'bike',
  level: 1,
  cash_limit: 500_000,
  home_branch_id: '1',
  thermo_bag_approved: false,
  sanitary_valid_until: null,
  staff_liability_contract: false,
  application_status: 'approved',
  status: 'active',
  blocked_until: null,
  approved_at: '2026-12-01T00:00:00.000Z',
  approved_device_id: 'dev-0001',
};

function setup(
  opts: {
    profile?: Partial<TezkorCourierProfileView>;
    tezkor?: Record<string, unknown>;
    hq?: string | null;
  } = {},
) {
  const query = jest.fn().mockResolvedValue([]);
  const dataSource = {
    getMetadata: () => ({ tablePath: 'dispatch_schema.courier_state' }),
    query,
    manager: { query },
    transaction: jest.fn(),
  } as unknown as DataSource;
  const externals = {
    courierProfile: jest.fn(async () => ({ ...PROFILE, ...opts.profile })),
    tezkorSettings: jest.fn(async () => opts.tezkor ?? {}),
    hqBranchId: jest.fn(async () => (opts.hq === undefined ? '1' : opts.hq)),
  };
  const settings = {
    current: jest.fn(async () => ({ ...DISPATCH_SETTINGS_DEFAULTS })),
  };
  const service = new CourierShiftService(
    dataSource,
    externals as unknown as DispatchExternalsService,
    settings as unknown as DispatchSettingsService,
  );
  service.now = () => new Date('2026-12-23T07:00:00Z');
  return { service, externals, dataSource, query };
}

const errorOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(RpcException);
    return (error as RpcException).getError() as Record<string, unknown>;
  }
  throw new Error('RpcException kutilgan edi');
};

const DEVICE = {
  device_id: 'dev-0001',
  app_version: '1.0.0',
  location_permission: 'always',
  gps_enabled: true,
  gps_accuracy_m: 10,
  notifications_enabled: true,
  battery_optimization_disabled: true,
  autostart_enabled: true,
  battery_pct: 90,
  is_charging: false,
  mock_location: false,
};

describe('CourierShiftService — kirish sharti (403 TEZKOR_COURIER_NOT_APPROVED)', () => {
  it.each([
    ['user_inactive', { user_active: false }],
    ['no_profile', { exists: false, application_status: null }],
    ['application_not_approved', { application_status: 'submitted' }],
  ] as const)('⭐ %s', async (reason, profile) => {
    const { service, query } = setup({ profile });
    expect(
      await errorOf(service.preflight({ courier_id: '77', device: DEVICE })),
    ).toMatchObject({
      statusCode: 403,
      code: 'TEZKOR_COURIER_NOT_APPROVED',
      reason,
    });
    // DB'ga hech narsa yozilmaydi.
    expect(query).not.toHaveBeenCalled();
  });

  it('⭐ pilot (hq_couriers_only sukut true): HQ kuryeri emas — pilot_hq_only', async () => {
    const other = setup({ profile: { home_branch_id: '5' } });
    expect(await errorOf(other.service.assertEligible('77'))).toMatchObject({
      code: 'TEZKOR_COURIER_NOT_APPROVED',
      reason: 'pilot_hq_only',
    });
    const noBranch = setup({ profile: { home_branch_id: null } });
    expect(await errorOf(noBranch.service.assertEligible('77'))).toMatchObject({
      reason: 'pilot_hq_only',
    });
    const noHq = setup({ hq: null });
    expect(await errorOf(noHq.service.assertEligible('77'))).toMatchObject({
      reason: 'pilot_hq_only',
    });
  });

  it('pilot o‘chiq (hq_couriers_only=false) — boshqa filial kuryeri ham', async () => {
    const ctx = setup({
      profile: { home_branch_id: '5' },
      tezkor: { pilot: { hq_couriers_only: false } },
    });
    await expect(ctx.service.assertEligible('77')).resolves.toMatchObject({
      profile: { home_branch_id: '5' },
    });
    expect(ctx.externals.hqBranchId).not.toHaveBeenCalled();
  });

  it('HQ kuryeri — o‘tadi', async () => {
    await expect(setup().service.assertEligible('77')).resolves.toBeDefined();
  });

  it('noto‘g‘ri courier_id / device_id — 400', async () => {
    const { service } = setup();
    expect(
      await errorOf(service.preflight({ courier_id: 'abc', device: DEVICE })),
    ).toMatchObject({ statusCode: 400, field: 'courier_id' });
    expect(
      await errorOf(
        service.preflight({
          courier_id: '77',
          device: { ...DEVICE, device_id: 'x' },
        }),
      ),
    ).toMatchObject({ statusCode: 400, field: 'device_id' });
    expect(
      await errorOf(service.start({ courier_id: '77', device_id: '' })),
    ).toMatchObject({ statusCode: 400, field: 'device_id' });
  });

  it('⭐ holat (GET state) — 403 emas, `eligibility.ok=false` bilan', async () => {
    const { service } = setup({ profile: { application_status: 'draft' } });
    const res = (await service.state({ courier_id: '77' })) as {
      data: Record<string, unknown>;
    };
    expect(res.data).toMatchObject({
      work_state: 'offline',
      shift: null,
      eligibility: { ok: false, reason: 'application_not_approved' },
      no_offer_reasons: expect.arrayContaining(['not_on_shift']),
      cod_allowed: true,
    });
  });

  it('identity ishlamasa — xato o‘tadi (holatda ham yutilmaydi)', async () => {
    const { service, externals } = setup();
    externals.courierProfile.mockRejectedValueOnce(
      new RpcException({ statusCode: 503, message: 'down' }),
    );
    expect(await errorOf(service.state({ courier_id: '77' }))).toMatchObject({
      statusCode: 503,
    });
  });
});

describe('CourierShiftService.parseDevice', () => {
  it('noma’lum ruxsat — denied; batareya 0…100; mock faqat true', () => {
    const { service } = setup();
    expect(
      service.parseDevice({
        ...DEVICE,
        location_permission: 'sometimes',
        battery_pct: 150,
        mock_location: 'yes',
        autostart_enabled: 'x',
      }),
    ).toMatchObject({
      location_permission: 'denied',
      battery_pct: 100,
      mock_location: false,
      autostart_enabled: null,
    });
  });
});
