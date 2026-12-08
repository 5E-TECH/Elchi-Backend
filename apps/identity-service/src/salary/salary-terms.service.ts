import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { RpcException } from '@nestjs/microservices';
import { In, Repository } from 'typeorm';
import { Roles, SALARIED_ROLES, Status } from '@app/common';
import { errorRes, successRes } from '../../../../libs/common/helpers/response';
import { User } from '../entities/user.entity';
import { SalaryChange } from '../entities/salary-change.entity';
import { salarySegmentsFromChanges } from './salary-terms';

const MAX_IDS = 2000;

const toIdList = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const raw of value) {
    const id = String(raw ?? '').trim();
    if (/^\d+$/.test(id)) ids.add(id);
    if (ids.size >= MAX_IDS) break;
  }
  return [...ids];
};

const dateKey = (value: unknown): string | null => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
};

export interface SalaryRecipient {
  id: string;
  name: string;
  phone_number: string | null;
  role: Roles;
  status: Status;
  is_deleted: boolean;
  salary: number;
  payment_day: number | null;
  hired_at: string | null;
  salary_payer: string | null;
  salary_segments: Array<{ effective_from: string; amount: number }>;
}

/**
 * (2026-12-07) Maosh shartlari — finance (oylik hisobi, maosh ro'yxati) va
 * gateway (xodim sahifasidagi tarix) uchun ichki so'rovlar.
 */
@Injectable()
export class SalaryTermsService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(SalaryChange)
    private readonly changes: Repository<SalaryChange>,
  ) {}

  /**
   * Maosh oluvchilar: maoshi 0 dan katta faol xodimlar (maosh oladigan
   * rollar) + `include_ids` (qoldig'i bor — bloklangan yoki maoshi
   * olib tashlangan bo'lsa ham). `user_ids` berilsa — faqat shular.
   */
  async recipients(input: { include_ids?: unknown; user_ids?: unknown }) {
    const onlyIds = toIdList(input?.user_ids);
    const includeIds = toIdList(input?.include_ids);
    const qb = this.users
      .createQueryBuilder('u')
      .select([
        'u.id',
        'u.name',
        'u.phone_number',
        'u.role',
        'u.status',
        'u.isDeleted',
        'u.salary',
        'u.payment_day',
        'u.hired_at',
        'u.salary_payer',
      ]);
    if (Array.isArray(input?.user_ids)) {
      if (!onlyIds.length) return successRes([], 200, 'ok');
      qb.where('u.id IN (:...onlyIds)', { onlyIds });
    } else {
      qb.where(
        `(u.role IN (:...roles) AND u.isDeleted = false AND u.status = :active AND u.salary > 0)` +
          (includeIds.length ? ' OR u.id IN (:...includeIds)' : ''),
        {
          roles: [...SALARIED_ROLES],
          active: Status.ACTIVE,
          ...(includeIds.length ? { includeIds } : {}),
        },
      );
    }
    const users = await qb.orderBy('u.id', 'ASC').getMany();
    const ids = users.map((user) => String(user.id));
    const changeRows = ids.length
      ? await this.changes.find({
          where: { user_id: In(ids), isDeleted: false },
          order: { user_id: 'ASC', effective_from: 'ASC', id: 'ASC' },
        })
      : [];
    const byUser = new Map<string, SalaryChange[]>();
    for (const row of changeRows) {
      const key = String(row.user_id);
      const list = byUser.get(key) ?? [];
      list.push({ ...row, effective_from: dateKey(row.effective_from) ?? '' });
      byUser.set(key, list);
    }
    const data: SalaryRecipient[] = users.map((user) => ({
      id: String(user.id),
      name: user.name,
      phone_number: user.phone_number ?? null,
      role: user.role,
      status: user.status,
      is_deleted: Boolean(user.isDeleted),
      salary: Number(user.salary ?? 0),
      payment_day: user.payment_day ?? null,
      hired_at: dateKey(user.hired_at),
      salary_payer: user.salary_payer ?? null,
      salary_segments: salarySegmentsFromChanges(
        byUser.get(String(user.id)) ?? [],
      ),
    }));
    return successRes(data, 200, 'ok');
  }

  /** Bitta xodimning maosh shartlari o'zgarishi tarixi (yangisi birinchi). */
  async changesOf(input: { user_id?: unknown }) {
    const userId = String(input?.user_id ?? '').trim();
    if (!/^\d+$/.test(userId)) {
      throw new RpcException(errorRes('user_id noto`g`ri', 400));
    }
    const rows = await this.changes.find({
      where: { user_id: userId, isDeleted: false },
      order: { effective_from: 'DESC', id: 'DESC' },
      take: 500,
    });
    const actorIds = [
      ...new Set(
        rows
          .map((row) => row.changed_by)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const actors = actorIds.length
      ? await this.users.find({
          where: { id: In(actorIds) },
          select: ['id', 'name', 'role'],
        })
      : [];
    const actorById = new Map(
      actors.map((actor) => [String(actor.id), actor]),
    );
    const data = rows.map((row) => {
      const actor = row.changed_by
        ? actorById.get(String(row.changed_by))
        : undefined;
      return {
        id: String(row.id),
        kind: row.kind,
        old_salary: row.old_salary,
        new_salary: row.new_salary,
        old_payment_day: row.old_payment_day,
        new_payment_day: row.new_payment_day,
        old_payer: row.old_payer,
        new_payer: row.new_payer,
        old_hired_at: dateKey(row.old_hired_at),
        new_hired_at: dateKey(row.new_hired_at),
        effective_from: dateKey(row.effective_from),
        reason: row.reason,
        created_at: row.createdAt,
        changed_by: row.changed_by
          ? {
              id: String(row.changed_by),
              name: actor?.name ?? null,
              role: actor?.role ?? null,
            }
          : null,
      };
    });
    return successRes(data, 200, 'ok');
  }
}
