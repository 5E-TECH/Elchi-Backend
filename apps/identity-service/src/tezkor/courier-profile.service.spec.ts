/* eslint-disable @typescript-eslint/require-await -- spec mock'lari: async soxta implementatsiyalar */
import { RpcException } from '@nestjs/microservices';
import type { Repository } from 'typeorm';
import type { CourierDevice } from '../entities/courier-device.entity';
import type { CourierProfile } from '../entities/courier-profile.entity';
import type { User } from '../entities/user.entity';
import { CourierProfileService } from './courier-profile.service';

/**
 * Elchi Tezkor (BE-03 PR-A) — `identity.courier_profile.get`: profil +
 * tasdiqlangan qurilma; shaxsiy maydonlar (JShShIR, karta, favqulodda
 * kontakt) javobga KIRMAYDI.
 */
function setup(
  user: Record<string, unknown> | null,
  profile: Partial<CourierProfile> | null,
  device: Partial<CourierDevice> | null = null,
) {
  const users = {
    metadata: { tablePath: 'identity_schema.admins' },
    query: jest.fn(async () => (user ? [user] : [])),
  };
  const profiles = { findOne: jest.fn(async () => profile) };
  const devices = { findOne: jest.fn(async () => device) };
  const service = new CourierProfileService(
    users as unknown as Repository<User>,
    profiles as unknown as Repository<CourierProfile>,
    devices as unknown as Repository<CourierDevice>,
  );
  return { service, users, profiles, devices };
}

describe('CourierProfileService.get', () => {
  it('⭐ tasdiqlangan profil + qurilma; PII yo‘q', async () => {
    const { service, devices } = setup(
      { status: 'active', is_deleted: false },
      {
        courier_id: '7',
        employment_type: 'staff',
        transport: 'moto',
        level: 2,
        cash_limit: 1_000_000,
        home_branch_id: '1',
        thermo_bag_approved: true,
        sanitary_valid_until: '2027-01-01',
        staff_liability_contract: true,
        application_status: 'approved',
        status: 'active',
        blocked_until: null,
        approved_at: new Date('2026-12-01T00:00:00Z'),
        emergency_contact_phone: '+998901112233',
        pinfl_enc: 'secret',
        payout_card_enc: 'secret',
      },
      { device_id: 'dev-0001', status: 'approved' },
    );
    const view = await service.get({ courier_id: 7 });
    expect(view).toMatchObject({
      courier_id: '7',
      exists: true,
      user_active: true,
      employment_type: 'staff',
      cash_limit: 1_000_000,
      home_branch_id: '1',
      application_status: 'approved',
      approved_at: '2026-12-01T00:00:00.000Z',
      approved_device_id: 'dev-0001',
    });
    const json = JSON.stringify(view);
    expect(json).not.toContain('secret');
    expect(json).not.toContain('+998');
    expect(devices.findOne).toHaveBeenCalledWith({
      where: { courier_id: '7', status: 'approved' },
    });
  });

  it('profil yo‘q — exists=false, qurilma so‘ralmaydi', async () => {
    const { service, devices } = setup(
      { status: 'active', is_deleted: false },
      null,
    );
    expect(await service.get({ courier_id: '7' })).toMatchObject({
      exists: false,
      user_active: true,
      application_status: null,
      approved_device_id: null,
      cash_limit: 0,
    });
    expect(devices.findOne).not.toHaveBeenCalled();
  });

  it('o‘chirilgan / faol emas / kuryer emas — user_active=false', async () => {
    expect(
      (
        await setup(
          { status: 'inactive', is_deleted: false },
          null,
        ).service.get({
          courier_id: '7',
        })
      ).user_active,
    ).toBe(false);
    expect(
      (
        await setup({ status: 'active', is_deleted: true }, null).service.get({
          courier_id: '7',
        })
      ).user_active,
    ).toBe(false);
    expect(
      (await setup(null, null).service.get({ courier_id: '7' })).user_active,
    ).toBe(false);
  });

  it('noto‘g‘ri courier_id — 400', async () => {
    await expect(
      setup(null, null).service.get({ courier_id: '0' }),
    ).rejects.toBeInstanceOf(RpcException);
  });
});
