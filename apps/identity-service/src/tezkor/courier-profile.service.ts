import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { TezkorCourierProfileView } from '@app/common';
import { CourierDevice } from '../entities/courier-device.entity';
import { CourierProfile } from '../entities/courier-profile.entity';
import { User } from '../entities/user.entity';

const ID_RE = /^[1-9]\d{0,18}$/;

const quotePath = (path: string) =>
  path
    .split('.')
    .map((part) => `"${part.replace(/"/g, '""')}"`)
    .join('.');

const iso = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

/**
 * Elchi Tezkor (BE-03 PR-A) — `identity.courier_profile.get`: dispatch
 * (smena, preflight) va keyinchalik qo'lda rejim (DP-09) uchun kuryer
 * profili + tasdiqlangan qurilma. Shaxsiy maydonlar (JShShIR, karta,
 * favqulodda kontakt) javobga KIRMAYDI. Gateway'da HTTP yo'q.
 *
 * Profil qatori yo'q — `exists: false` (dispatch 403
 * `TEZKOR_COURIER_NOT_APPROVED`, `reason = no_profile`).
 */
@Injectable()
export class CourierProfileService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(CourierProfile)
    private readonly profiles: Repository<CourierProfile>,
    @InjectRepository(CourierDevice)
    private readonly devices: Repository<CourierDevice>,
  ) {}

  async get(payload: {
    courier_id?: unknown;
  }): Promise<TezkorCourierProfileView> {
    const raw = payload?.courier_id;
    const courierId =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim()
        : '';
    if (!ID_RE.test(courierId)) {
      throw new RpcException({
        statusCode: 400,
        message: "courier_id noto'g'ri",
        data: null,
      });
    }
    const users = quotePath(this.users.metadata.tablePath);
    const [user] = await this.users.query<
      Array<{ status: string; is_deleted: boolean }>
    >(
      `SELECT "status"::text AS status, "is_deleted"
         FROM ${users}
        WHERE "id" = $1 AND "role" = 'courier'`,
      [courierId],
    );
    const userActive = Boolean(
      user && !user.is_deleted && user.status === 'active',
    );
    const profile = await this.profiles.findOne({
      where: { courier_id: courierId },
    });
    const device = profile
      ? await this.devices.findOne({
          where: { courier_id: courierId, status: 'approved' },
        })
      : null;
    return {
      courier_id: courierId,
      exists: Boolean(profile),
      user_active: userActive,
      employment_type: profile?.employment_type ?? null,
      transport: profile?.transport ?? null,
      level: profile ? Number(profile.level) : null,
      cash_limit: profile ? Number(profile.cash_limit ?? 0) : 0,
      home_branch_id: profile?.home_branch_id ?? null,
      thermo_bag_approved: profile?.thermo_bag_approved === true,
      sanitary_valid_until: profile?.sanitary_valid_until ?? null,
      staff_liability_contract: profile?.staff_liability_contract === true,
      application_status: profile?.application_status ?? null,
      status: profile?.status ?? null,
      blocked_until: iso(profile?.blocked_until),
      approved_at: iso(profile?.approved_at),
      approved_device_id: device?.device_id ?? null,
    };
  }
}
