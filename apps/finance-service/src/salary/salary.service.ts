import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { DataSource, EntityManager, In } from 'typeorm';
import {
  ActivityAction,
  ActivityLogService,
  BranchOwnership,
  Cashbox_type,
  computeSalaryAccrual,
  effectiveSalaryPayer,
  ExpenseCategory,
  FinancialSource_type,
  isSalariedRole,
  latestDueSalaryPeriod,
  normalizePaymentDay,
  Operation_type,
  PaymentMethod,
  paymentDayFromHireDate,
  rmqSend,
  Roles,
  SALARY_PATTERNS,
  SALARY_PAYMENT_METHODS,
  SalaryEntryKind,
  SalaryPayer,
  salaryPaymentDate,
  salaryPeriodEndingIn,
  Source_type,
  Status,
  tashkentDateKey,
  type SalaryPaymentMethod,
  type SalaryPeriod,
  type SalaryRateSegment,
} from '@app/common';
import { FinanceServiceService } from '../finance-service.service';
import { SalaryEntry } from '../entities/salary-entry.entity';
import { UserSalary } from '../entities/user-salary.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';

/**
 * Maosh hisobi va to'lovi (ega 2026-12-07, Bepost modeli).
 *
 *  • Har xodimning hisobi (`user_salaries.have_to_pay`): oylik davri tugagan
 *    kuni hisoblanadi (+), to'lansa kamayadi (−). Musbat — kompaniya xodimga
 *    qarz, manfiy — avans (ega: «balansdan ortiq to'lash mumkin»).
 *  • Kim to'laydi: superadmin/admin — Asosiy kassadan (naqd / karta) yoki
 *    superadmin — bankdan (kassasiz); menejer — o'z filiali kassasidan, faqat
 *    maoshini filial to'laydigan o'z filiali xodimlariga.
 *  • O'zimizning filial kassasidan to'langan maosh — HQ puli: HQ xarajati
 *    (daftar) va filialning HQ oldidagi qarzi shuncha kamayadi
 *    (`branch_to_hq` advance). Hamkor filial — o'z puli: daftarga yozilmaydi.
 *  • Maoshni o'zgartirish bu yerda yo'q (identity, faqat superadmin).
 */

type Requester = { id?: string | number | null; roles?: string[] } | undefined;

export interface SalaryRecipient {
  id: string;
  name: string;
  phone_number: string | null;
  role: string;
  status: string;
  is_deleted: boolean;
  salary: number;
  payment_day: number | null;
  hired_at: string | null;
  salary_payer: string | null;
  salary_segments: SalaryRateSegment[];
}

interface BranchInfo {
  id: string;
  name: string | null;
  type: string | null;
  ownership: string | null;
}

interface PaymentSource {
  kind: 'main' | 'branch' | 'bank';
  branch: BranchInfo | null;
  /** Kompaniya daftariga (P&L) yoziladimi: MAIN, bank, o'zimizning filial. */
  ledger: boolean;
}

const ID_RE = /^\d+$/;
const MONEY_MAX = 10_000_000_000;
const MAX_CATCHUP_PERIODS = 24;
const BRANCH_LOOKUP_CHUNK = 500;
/** Kunlik oylik hisoblash qulfi (replikalar orasida bitta). */
export const SALARY_ACCRUAL_LOCK_KEY = 716_000_000_280;
const SYSTEM_REQUESTER = { id: 'system', roles: ['superadmin'] };
const MAIN_CASHBOX_USER_ID = '0';

function reject(status: number, message: string): never {
  throw new RpcException({ statusCode: status, message });
}

const round2 = (value: number) => Math.round(value * 100) / 100;

const dateKey = (value: unknown): string | null => {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
};

const rolesOf = (requester: Requester): Set<string> =>
  new Set(
    (requester?.roles ?? []).map((role) => String(role ?? '').toLowerCase()),
  );

const requesterIdOf = (requester: Requester): string | null => {
  const id = String(requester?.id ?? '').trim();
  return ID_RE.test(id) ? id : null;
};

const previousPeriod = (period: SalaryPeriod, paymentDay: number) => {
  const year = Number(period.key.slice(0, 4));
  const month = Number(period.key.slice(5, 7));
  return salaryPeriodEndingIn(
    month === 1 ? year - 1 : year,
    month === 1 ? 12 : month - 1,
    paymentDay,
  );
};

@Injectable()
export class SalaryService {
  private readonly logger = new Logger(SalaryService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly finance: FinanceServiceService,
    private readonly activityLog: ActivityLogService,
    @Optional()
    @Inject('IDENTITY')
    private readonly identityClient?: ClientProxy,
    @Optional()
    @Inject('BRANCH')
    private readonly branchClient?: ClientProxy,
  ) {}

  // ------------------------------------------------------------ parsers

  private parseId(value: unknown, field: string): string {
    const id = typeof value === 'number' ? String(value) : value;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      reject(400, `${field} noto'g'ri`);
    }
    return id as string;
  }

  private parseAmount(value: unknown, { signed = false } = {}): number {
    const amount = Number(value);
    if (
      !Number.isFinite(amount) ||
      Math.abs(amount) > MONEY_MAX ||
      (signed ? amount === 0 : amount <= 0) ||
      Math.round(amount * 100) !== amount * 100
    ) {
      reject(
        400,
        signed
          ? "Summa 0 bo'lmagan son bo'lishi kerak"
          : "Summa musbat son bo'lishi kerak",
      );
    }
    return amount;
  }

  private parseKey(value: unknown): string {
    const key = String(value ?? '').trim();
    if (!key || key.length > 200) {
      reject(400, "Idempotency-Key 1-200 belgi bo'lishi kerak");
    }
    return key;
  }

  private parseComment(value: unknown, required = false): string | null {
    const comment = typeof value === 'string' ? value.trim() : '';
    if (required && comment.length < 3) {
      reject(400, 'Izoh majburiy (kamida 3 belgi)');
    }
    return comment ? comment.slice(0, 500) : null;
  }

  // ------------------------------------------------------------ lookups

  async fetchRecipients(input: {
    include_ids?: string[];
    user_ids?: string[];
  }): Promise<SalaryRecipient[]> {
    if (!this.identityClient) {
      reject(503, 'Foydalanuvchi xizmati ulanmagan');
    }
    const response = await rmqSend<{ data?: SalaryRecipient[] }>(
      this.identityClient as ClientProxy,
      { cmd: SALARY_PATTERNS.RECIPIENTS },
      input,
      { timeoutMs: 8000, retries: 1 },
    );
    const data = (response as { data?: unknown })?.data ?? response;
    return Array.isArray(data) ? (data as SalaryRecipient[]) : [];
  }

  /** Xodimlarning hozirgi filiali (tur va egalik bilan); filialsiz — null. */
  async branchesOf(userIds: string[]): Promise<Map<string, BranchInfo | null>> {
    const result = new Map<string, BranchInfo | null>();
    const ids = [...new Set(userIds.filter((id) => ID_RE.test(id)))];
    if (!ids.length) return result;
    if (!this.branchClient) {
      reject(503, 'Filial xizmati ulanmagan');
    }
    for (let i = 0; i < ids.length; i += BRANCH_LOOKUP_CHUNK) {
      const chunk = ids.slice(i, i + BRANCH_LOOKUP_CHUNK);
      const response = await rmqSend<{ data?: unknown }>(
        this.branchClient as ClientProxy,
        { cmd: 'branch.user.find_by_user_ids' },
        { user_ids: chunk, requester: SYSTEM_REQUESTER },
        { timeoutMs: 8000, retries: 1 },
      );
      const rows = (response as { data?: unknown })?.data;
      for (const row of Array.isArray(rows) ? rows : []) {
        const userId = String((row as { user_id?: unknown })?.user_id ?? '');
        const branch = (row as { branch?: Partial<BranchInfo> | null })
          ?.branch;
        result.set(
          userId,
          branch?.id
            ? {
                id: String(branch.id),
                name: branch.name ?? null,
                type: branch.type ?? null,
                ownership: branch.ownership ?? null,
              }
            : null,
        );
      }
    }
    return result;
  }

  private async branchById(branchId: string): Promise<BranchInfo | null> {
    if (!this.branchClient || !ID_RE.test(branchId)) return null;
    const response = await rmqSend<{ data?: unknown }>(
      this.branchClient,
      { cmd: 'branch.find_by_id' },
      { id: branchId, requester: SYSTEM_REQUESTER },
      { timeoutMs: 5000, retries: 1 },
    );
    const branch = ((response as { data?: unknown })?.data ?? null) as {
      id?: unknown;
      name?: unknown;
      type?: unknown;
      ownership?: unknown;
    } | null;
    if (!branch?.id) return null;
    return {
      id: String(branch.id),
      name: typeof branch.name === 'string' ? branch.name : null,
      type: typeof branch.type === 'string' ? branch.type : null,
      ownership: typeof branch.ownership === 'string' ? branch.ownership : null,
    };
  }

  private payerOf(
    recipient: Pick<SalaryRecipient, 'salary_payer'>,
    branch: BranchInfo | null | undefined,
  ): SalaryPayer {
    return effectiveSalaryPayer({
      explicit: recipient.salary_payer,
      branch: branch ?? null,
    });
  }

  // ------------------------------------------------------------ account

  /** Hisob qatori (yo'q bo'lsa — yaratiladi) qulf ostida. */
  private async lockAccount(
    manager: EntityManager,
    userId: string,
  ): Promise<UserSalary> {
    await manager
      .createQueryBuilder()
      .insert()
      .into(UserSalary)
      .values({
        user_id: userId,
        salary_amount: 0,
        have_to_pay: 0,
        payment_day: 1,
        accrual_start: new Date(),
      })
      .orIgnore()
      .execute();
    const account = await manager.findOne(UserSalary, {
      where: { user_id: userId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!account) reject(500, 'Maosh hisobi topilmadi');
    return account as UserSalary;
  }

  /**
   * Hisobga yozuv (qulf ostida, `dedup_key` takrorini qayta yozmaydi).
   * `created: false` — avval yozilgan.
   */
  private async applyEntryInTx(
    manager: EntityManager,
    entry: Partial<SalaryEntry> & {
      user_id: string;
      kind: SalaryEntryKind;
      amount: number;
      dedup_key: string;
    },
    account?: UserSalary,
  ): Promise<{ entry: SalaryEntry; account: UserSalary; created: boolean }> {
    const locked = account ?? (await this.lockAccount(manager, entry.user_id));
    const existing = await manager.findOne(SalaryEntry, {
      where: { dedup_key: entry.dedup_key },
    });
    if (existing) return { entry: existing, account: locked, created: false };
    const balance = round2(Number(locked.have_to_pay ?? 0) + entry.amount);
    const saved = await manager.save(
      manager.create(SalaryEntry, { ...entry, balance_after: balance }),
    );
    locked.have_to_pay = balance;
    await manager.save(locked);
    return { entry: saved, account: locked, created: true };
  }

  // ------------------------------------------------------------ accrual

  /**
   * Bitta xodim uchun yetib kelgan davrlar oyligini hisoblash (idempotent).
   * Faol bo'lmagan / o'chirilgan xodim — hisoblanmaydi, faqat «hisoblangan
   * kun» suriladi (qaytib faollashsa o'tgan oylar yig'ilib qolmasin).
   */
  async accrueRecipient(
    recipient: SalaryRecipient,
    now: Date = new Date(),
  ): Promise<number> {
    if (!isSalariedRole(recipient.role)) return 0;
    const paymentDay =
      normalizePaymentDay(recipient.payment_day) ??
      (recipient.hired_at ? paymentDayFromHireDate(recipient.hired_at) : null);
    if (!paymentDay) return 0;
    const today = tashkentDateKey(now);
    const active =
      !recipient.is_deleted && recipient.status === Status.ACTIVE;

    return this.dataSource.transaction(async (manager) => {
      const account = await this.lockAccount(manager, recipient.id);
      const lastEnd = dateKey(account.last_accrued_end);
      const accrualStart = tashkentDateKey(
        account.accrual_start instanceof Date
          ? account.accrual_start
          : new Date(account.accrual_start ?? now),
      );

      const periods: SalaryPeriod[] = [];
      let period = latestDueSalaryPeriod(today, paymentDay);
      while (periods.length < MAX_CATCHUP_PERIODS) {
        if (lastEnd ? period.end <= lastEnd : period.end < accrualStart) break;
        periods.unshift(period);
        period = previousPeriod(period, paymentDay);
      }
      if (!periods.length) return 0;

      let accrued = 0;
      let cursor = lastEnd;
      for (const due of periods) {
        if (active) {
          const result = computeSalaryAccrual({
            period: due,
            hiredAt: recipient.hired_at,
            currentSalary: Number(recipient.salary ?? 0),
            segments: recipient.salary_segments,
            accrueFrom: cursor,
          });
          if (result.amount > 0) {
            const base = cursor ?? due.start;
            const from =
              recipient.hired_at && recipient.hired_at > base
                ? recipient.hired_at
                : base;
            const applied = await this.applyEntryInTx(
              manager,
              {
                user_id: recipient.id,
                kind: SalaryEntryKind.ACCRUAL,
                amount: result.amount,
                period: due.key,
                period_start: from,
                period_end: due.end,
                worked_days: result.worked_days,
                period_days: result.period_days,
                rate: result.rate,
                comment: null,
                created_by: null,
                dedup_key: `accrual:${recipient.id}:${due.end}`,
              },
              account,
            );
            if (applied.created) accrued += 1;
          }
        }
        cursor = due.end;
        account.last_accrued_period = due.key;
        account.last_accrued_end = due.end;
      }
      account.salary_amount = Number(recipient.salary ?? 0);
      account.payment_day = paymentDay;
      await manager.save(account);
      return accrued;
    });
  }

  /** Hamma xodim (kunlik cron va ishga tushganda). */
  async accrueAll(now: Date = new Date()): Promise<{
    locked: boolean;
    users: number;
    entries: number;
    failed: number;
  }> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let locked = false;
    try {
      const rows: Array<{ ok?: boolean }> = await runner.query(
        'SELECT pg_try_advisory_lock($1::bigint) AS ok',
        [SALARY_ACCRUAL_LOCK_KEY],
      );
      locked = rows?.[0]?.ok === true;
      if (!locked) return { locked, users: 0, entries: 0, failed: 0 };
      const accounts = await this.dataSource
        .getRepository(UserSalary)
        .find({ select: ['user_id'] });
      const recipients = await this.fetchRecipients({
        include_ids: accounts.map((row) => String(row.user_id)),
      });
      let entries = 0;
      let failed = 0;
      for (const recipient of recipients) {
        try {
          entries += await this.accrueRecipient(recipient, now);
        } catch (error) {
          failed += 1;
          this.logger.error(
            `Oylik hisoblanmadi (user ${recipient.id}): ${(error as Error)?.message}`,
          );
        }
      }
      return { locked, users: recipients.length, entries, failed };
    } finally {
      if (locked) {
        await runner
          .query('SELECT pg_advisory_unlock($1::bigint)', [
            SALARY_ACCRUAL_LOCK_KEY,
          ])
          .catch(() => undefined);
      }
      await runner.release();
    }
  }

  private async accrueQuietly(recipients: SalaryRecipient[]): Promise<void> {
    for (const recipient of recipients) {
      try {
        await this.accrueRecipient(recipient);
      } catch (error) {
        this.logger.warn(
          `Oylik (ro'yxat oldidan) hisoblanmadi (user ${recipient.id}): ${(error as Error)?.message}`,
        );
      }
    }
  }

  // ------------------------------------------------------------ list

  /**
   * Maosh ro'yxati: `main` — maoshini HQ to'laydiganlar (superadmin, admin);
   * `branch` — maoshini filial to'laydigan shu filial xodimlari (menejer —
   * faqat o'z filiali; superadmin/admin — istalgan filial).
   */
  async list(input: {
    scope?: unknown;
    branch_id?: unknown;
    requester?: Requester;
  }) {
    const roles = rolesOf(input?.requester);
    const privileged = roles.has(Roles.SUPERADMIN) || roles.has(Roles.ADMIN);
    const scope = input?.scope === 'branch' ? 'branch' : 'main';
    let branchId: string | null = null;
    if (scope === 'main') {
      if (!privileged) reject(403, "Asosiy kassa maoshlarini ko'rishga ruxsat yo'q");
    } else if (privileged) {
      branchId = this.parseId(input?.branch_id, 'branch_id');
    } else if (roles.has(Roles.MANAGER)) {
      const managerId = requesterIdOf(input?.requester);
      if (!managerId) reject(403, "Ruxsat yo'q");
      const own = (await this.branchesOf([managerId as string])).get(
        managerId as string,
      );
      if (!own) reject(403, 'Siz hech qaysi filialga biriktirilmagansiz');
      branchId = (own as BranchInfo).id;
      if (
        input?.branch_id != null &&
        String(input.branch_id) !== '' &&
        String(input.branch_id) !== branchId
      ) {
        reject(403, "Faqat o'z filialingiz xodimlari maoshini ko'ra olasiz");
      }
    } else {
      reject(403, "Ruxsat yo'q");
    }

    const accountRepo = this.dataSource.getRepository(UserSalary);
    const withBalance = await accountRepo
      .createQueryBuilder('s')
      .select('s.user_id', 'user_id')
      .where('s.have_to_pay <> 0')
      .andWhere('s.is_deleted = false')
      .getRawMany<{ user_id: string }>();
    const recipients = (
      await this.fetchRecipients({
        include_ids: withBalance.map((row) => String(row.user_id)),
      })
    ).filter((recipient) => isSalariedRole(recipient.role));
    const branches = await this.branchesOf(recipients.map((r) => r.id));
    const visible = recipients.filter((recipient) => {
      const branch = branches.get(recipient.id) ?? null;
      const payer = this.payerOf(recipient, branch);
      return scope === 'main'
        ? payer === SalaryPayer.HQ
        : payer === SalaryPayer.BRANCH && branch?.id === branchId;
    });

    await this.accrueQuietly(visible);

    const ids = visible.map((recipient) => recipient.id);
    const accounts = ids.length
      ? await accountRepo.find({ where: { user_id: In(ids) } })
      : [];
    const accountByUser = new Map(
      accounts.map((row) => [String(row.user_id), row]),
    );
    const lastPayments = await this.lastPayments(ids);
    const today = tashkentDateKey();

    const rows = visible
      .map((recipient) => {
        const branch = branches.get(recipient.id) ?? null;
        const account = accountByUser.get(recipient.id);
        const paymentDay =
          normalizePaymentDay(recipient.payment_day) ??
          (recipient.hired_at
            ? paymentDayFromHireDate(recipient.hired_at)
            : null);
        return {
          user_id: recipient.id,
          name: recipient.name,
          role: recipient.role,
          phone_number: recipient.phone_number,
          status: recipient.status,
          is_deleted: recipient.is_deleted,
          salary: Number(recipient.salary ?? 0),
          payment_day: paymentDay,
          hired_at: recipient.hired_at,
          payer: this.payerOf(recipient, branch),
          payer_explicit: recipient.salary_payer ?? null,
          branch: branch
            ? { id: branch.id, name: branch.name, ownership: branch.ownership }
            : null,
          balance: Number(account?.have_to_pay ?? 0),
          last_accrued_period: account?.last_accrued_period ?? null,
          next_payment_date: paymentDay
            ? this.nextPaymentDate(today, paymentDay)
            : null,
          last_payment: lastPayments.get(recipient.id) ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      statusCode: 200,
      message: 'Maosh ro`yxati',
      data: {
        scope,
        branch_id: branchId,
        rows,
        totals: {
          count: rows.length,
          balance: round2(rows.reduce((sum, row) => sum + row.balance, 0)),
          debt: round2(
            rows.reduce((sum, row) => sum + Math.max(row.balance, 0), 0),
          ),
        },
      },
    };
  }

  private nextPaymentDate(today: string, paymentDay: number): string {
    const year = Number(today.slice(0, 4));
    const month = Number(today.slice(5, 7));
    const thisMonth = salaryPaymentDate(year, month, paymentDay);
    if (thisMonth > today) return thisMonth;
    return salaryPaymentDate(
      month === 12 ? year + 1 : year,
      month === 12 ? 1 : month + 1,
      paymentDay,
    );
  }

  private async lastPayments(userIds: string[]) {
    const result = new Map<
      string,
      { amount: number; date: Date; method: string | null }
    >();
    if (!userIds.length) return result;
    const rows = await this.dataSource
      .getRepository(SalaryEntry)
      .createQueryBuilder('e')
      .select('e.user_id', 'user_id')
      .addSelect('e.amount', 'amount')
      .addSelect('e.createdAt', 'created_at')
      .addSelect('e.payment_method', 'payment_method')
      .distinctOn(['e.user_id'])
      .where('e.user_id IN (:...userIds)', { userIds })
      .andWhere('e.kind = :kind', { kind: SalaryEntryKind.PAYMENT })
      .andWhere('e.is_deleted = false')
      // Qaytarilgan to'lov «Oxirgi to'lov» emas — undan oldingi amaldagisi
      // ko'rsatiladi (hisob sahifasidagi «Qaytarilgan» belgisi bilan bir xil:
      // `reverses_entry_id` shu to'lovga ishora qiladigan yozuv bor-yo'qligi).
      .andWhere((qb) => {
        const reversal = qb
          .subQuery()
          .select('1')
          .from(SalaryEntry, 'r')
          .where('r.reverses_entry_id = e.id')
          .getQuery();
        return `NOT EXISTS ${reversal}`;
      })
      .orderBy('e.user_id')
      .addOrderBy('e.id', 'DESC')
      .getRawMany<{
        user_id: string;
        amount: string;
        created_at: Date;
        payment_method: string | null;
      }>();
    for (const row of rows) {
      result.set(String(row.user_id), {
        amount: Math.abs(Number(row.amount)),
        date: row.created_at,
        method: row.payment_method,
      });
    }
    return result;
  }

  // ------------------------------------------------------------ access

  /**
   * Xodim hisobini kim ko'radi: superadmin, admin — hammasini; menejer — o'z
   * filiali xodimlarini; har kim — o'zinikini.
   */
  private async assertCanView(
    requester: Requester,
    userId: string,
  ): Promise<void> {
    const roles = rolesOf(requester);
    if (roles.has(Roles.SUPERADMIN) || roles.has(Roles.ADMIN)) return;
    const requesterId = requesterIdOf(requester);
    if (requesterId && requesterId === userId) return;
    if (roles.has(Roles.MANAGER) && requesterId) {
      const branches = await this.branchesOf([requesterId, userId]);
      const own = branches.get(requesterId);
      const target = branches.get(userId);
      if (own && target && own.id === target.id) return;
    }
    reject(403, "Bu xodim maoshini ko'rishga ruxsat yo'q");
  }

  /** Bitta xodimning maosh hisobi: shartlar, qoldiq, yozuvlar. */
  async account(input: {
    user_id?: unknown;
    limit?: unknown;
    requester?: Requester;
  }) {
    const userId = this.parseId(input?.user_id, 'user_id');
    await this.assertCanView(input?.requester, userId);
    const [recipient] = await this.fetchRecipients({ user_ids: [userId] });
    if (!recipient) reject(404, 'Xodim topilmadi');
    const branch = (await this.branchesOf([userId])).get(userId) ?? null;

    if (isSalariedRole(recipient.role)) {
      await this.accrueQuietly([recipient]);
    }

    const limit = Math.min(Math.max(Number(input?.limit) || 200, 1), 500);
    const account = await this.dataSource
      .getRepository(UserSalary)
      .findOne({ where: { user_id: userId } });
    const entries = await this.dataSource.getRepository(SalaryEntry).find({
      where: { user_id: userId, isDeleted: false },
      order: { id: 'DESC' },
      take: limit,
    });
    const reversed = new Set(
      entries
        .map((entry) => entry.reverses_entry_id)
        .filter((id): id is string => Boolean(id))
        .map(String),
    );
    if (entries.length) {
      const olderReversals = await this.dataSource
        .getRepository(SalaryEntry)
        .find({
          select: ['reverses_entry_id'],
          where: {
            reverses_entry_id: In(entries.map((entry) => String(entry.id))),
          },
        });
      for (const row of olderReversals) {
        if (row.reverses_entry_id) reversed.add(String(row.reverses_entry_id));
      }
    }
    const actorIds = [
      ...new Set(
        entries
          .map((entry) => entry.created_by)
          .filter((id): id is string => Boolean(id))
          .map(String),
      ),
    ];
    const actors = actorIds.length
      ? await this.fetchRecipients({ user_ids: actorIds }).catch(() => [])
      : [];
    const actorById = new Map(actors.map((actor) => [actor.id, actor]));
    const paymentDay =
      normalizePaymentDay(recipient.payment_day) ??
      (recipient.hired_at ? paymentDayFromHireDate(recipient.hired_at) : null);

    return {
      statusCode: 200,
      message: 'Maosh hisobi',
      data: {
        user: {
          id: recipient.id,
          name: recipient.name,
          role: recipient.role,
          status: recipient.status,
          salary: Number(recipient.salary ?? 0),
          payment_day: paymentDay,
          hired_at: recipient.hired_at,
          payer: this.payerOf(recipient, branch),
          payer_explicit: recipient.salary_payer ?? null,
          branch: branch
            ? { id: branch.id, name: branch.name, ownership: branch.ownership }
            : null,
        },
        balance: Number(account?.have_to_pay ?? 0),
        last_accrued_period: account?.last_accrued_period ?? null,
        next_payment_date: paymentDay
          ? this.nextPaymentDate(tashkentDateKey(), paymentDay)
          : null,
        entries: entries.map((entry) => {
          const actor = entry.created_by
            ? actorById.get(String(entry.created_by))
            : undefined;
          return {
            id: String(entry.id),
            kind: entry.kind,
            amount: Number(entry.amount),
            balance_after: Number(entry.balance_after),
            period: entry.period,
            period_start: dateKey(entry.period_start),
            period_end: dateKey(entry.period_end),
            worked_days: entry.worked_days,
            period_days: entry.period_days,
            rate: entry.rate === null ? null : Number(entry.rate),
            payment_method: entry.payment_method,
            cashbox_type: entry.cashbox_type,
            branch_id: entry.branch_id ? String(entry.branch_id) : null,
            reverses_entry_id: entry.reverses_entry_id
              ? String(entry.reverses_entry_id)
              : null,
            reversed: reversed.has(String(entry.id)),
            comment: entry.comment,
            created_at: entry.createdAt,
            created_by: entry.created_by
              ? {
                  id: String(entry.created_by),
                  name: actor?.name ?? null,
                  role: actor?.role ?? null,
                }
              : null,
          };
        }),
      },
    };
  }

  // ------------------------------------------------------------ pay

  /**
   * To'lov manbasi: bank — faqat superadmin; menejer — o'z filiali kassasi
   * (xodim shu filialda va maoshini filial to'laydi); superadmin/admin —
   * Asosiy kassa (maoshini HQ to'laydigan xodim, o'zi ham).
   */
  private async resolveSource(
    requester: Requester,
    recipient: SalaryRecipient,
    method: SalaryPaymentMethod,
  ): Promise<PaymentSource> {
    const roles = rolesOf(requester);
    const requesterId = requesterIdOf(requester);
    const privileged = roles.has(Roles.SUPERADMIN) || roles.has(Roles.ADMIN);
    const lookup = [recipient.id];
    if (!privileged && requesterId) lookup.push(requesterId);
    const branches = await this.branchesOf(lookup);
    const targetBranch = branches.get(recipient.id) ?? null;
    const payer = this.payerOf(recipient, targetBranch);

    if (method === 'bank') {
      if (!roles.has(Roles.SUPERADMIN)) {
        reject(403, "Bank orqali maoshni faqat superadmin yozadi");
      }
      if (payer !== SalaryPayer.HQ) {
        reject(400, "Bu xodim maoshini filial to'laydi");
      }
      return { kind: 'bank', branch: null, ledger: true };
    }
    if (privileged) {
      if (payer !== SalaryPayer.HQ) {
        reject(
          400,
          "Bu xodim maoshini filial to'laydi — filial kassasidan to'lanadi",
        );
      }
      return { kind: 'main', branch: null, ledger: true };
    }
    if (roles.has(Roles.MANAGER) && requesterId) {
      const own = branches.get(requesterId) ?? null;
      if (!own) reject(403, 'Siz hech qaysi filialga biriktirilmagansiz');
      if (!targetBranch || targetBranch.id !== (own as BranchInfo).id) {
        reject(403, "Faqat o'z filialingiz xodimlariga maosh to'lay olasiz");
      }
      if (payer !== SalaryPayer.BRANCH) {
        reject(
          403,
          "Bu xodim maoshini bosh ofis to'laydi — filial kassasidan to'lanmaydi",
        );
      }
      const ownership = String(
        (own as BranchInfo).ownership ?? '',
      ).toLowerCase();
      return {
        kind: 'branch',
        branch: own as BranchInfo,
        ledger: ownership !== BranchOwnership.PARTNER,
      };
    }
    return reject(403, "Maosh to'lashga ruxsat yo'q");
  }

  async pay(input: {
    user_id?: unknown;
    amount?: unknown;
    method?: unknown;
    card_id?: unknown;
    comment?: unknown;
    idempotency_key?: unknown;
    requester?: Requester;
  }) {
    const userId = this.parseId(input?.user_id, 'user_id');
    const amount = this.parseAmount(input?.amount);
    const method = String(input?.method ?? '') as SalaryPaymentMethod;
    if (!SALARY_PAYMENT_METHODS.includes(method)) {
      reject(400, "To'lov usuli: cash, click yoki bank");
    }
    const key = this.parseKey(input?.idempotency_key);
    const comment = this.parseComment(input?.comment);
    const requesterId = requesterIdOf(input?.requester);
    if (!requesterId) reject(403, "Ruxsat yo'q");
    const cardId =
      input?.card_id != null && String(input.card_id) !== ''
        ? this.parseId(input.card_id, 'card_id')
        : null;
    if (cardId && method !== 'click') {
      reject(400, "Karta faqat karta (click) to'lovida tanlanadi");
    }

    const dedupKey = `payment:${requesterId}:${key}`;
    const replay = await this.findEntry(dedupKey);
    if (replay) return this.paymentReply(replay, true);

    const [recipient] = await this.fetchRecipients({ user_ids: [userId] });
    if (!recipient) reject(404, 'Xodim topilmadi');
    if (!isSalariedRole(recipient.role)) {
      reject(400, 'Bu foydalanuvchi maosh olmaydi');
    }
    const source = await this.resolveSource(
      input?.requester,
      recipient,
      method,
    );

    // Hisob joriy — to'lovdan oldin yetib kelgan oylik qo'shilsin.
    await this.accrueQuietly([recipient]);

    const label = `Maosh: ${recipient.name}`;
    const ledgerComment = comment ? `${label} — ${comment}` : label;
    const out: {
      entry: SalaryEntry | null;
      advance: Record<string, unknown> | null;
    } = { entry: null, advance: null };

    if (source.kind === 'bank') {
      out.entry = await this.dataSource.transaction(async (manager) => {
        const applied = await this.applyEntryInTx(manager, {
          user_id: userId,
          kind: SalaryEntryKind.PAYMENT,
          amount: -amount,
          payment_method: 'bank',
          cashbox_type: null,
          branch_id: null,
          comment,
          created_by: requesterId,
          dedup_key: dedupKey,
        });
        if (applied.created) {
          await this.finance.appendSalaryLedgerInTx(manager, {
            amount: -amount,
            dedup_key: `salary-entry:${String(applied.entry.id)}`,
            related_user_id: userId,
            comment: ledgerComment,
            created_by: requesterId,
          });
        }
        return applied.entry;
      });
    } else {
      const isBranch = source.kind === 'branch';
      const branchId = isBranch ? (source.branch as BranchInfo).id : null;
      const response = await this.finance.updateBalance(
        {
          user_id: isBranch ? (branchId as string) : MAIN_CASHBOX_USER_ID,
          cashbox_type: isBranch ? Cashbox_type.BRANCH : Cashbox_type.MAIN,
          amount,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.SALARY,
          source_id: userId,
          dedup_epoch: `salary:${requesterId}:${key}`,
          source_user_id: userId,
          payment_method:
            method === 'click' ? PaymentMethod.CLICK : PaymentMethod.CASH,
          comment: ledgerComment,
          created_by: requesterId as string,
          allow_negative: false,
          require_open_shift: true,
          ...(cardId ? { card_id: cardId } : {}),
        },
        {
          internalSalary: true,
          financialLedger: source.ledger
            ? {
                amount: -amount,
                source_type: FinancialSource_type.SALARY,
                comment: ledgerComment,
                related_user_id: userId,
                expense_category: ExpenseCategory.SALARY,
              }
            : undefined,
          inTx: async (manager, { history }) => {
            const applied = await this.applyEntryInTx(manager, {
              user_id: userId,
              kind: SalaryEntryKind.PAYMENT,
              amount: -amount,
              payment_method: method,
              cashbox_type: isBranch ? Cashbox_type.BRANCH : Cashbox_type.MAIN,
              branch_id: branchId,
              cashbox_history_id: String(history.id),
              comment,
              created_by: requesterId,
              dedup_key: dedupKey,
            });
            out.entry = applied.entry;
            if (isBranch && source.ledger && applied.created) {
              // O'zimizning filial: HQ puli maoshga ketdi — filialning HQ
              // oldidagi qarzi shuncha kamayadi (pul HQ'ga topshirilgandek).
              out.advance = await this.finance.enqueueSalaryBranchAdvanceInTx(
                manager,
                branchId as string,
                amount,
                requesterId,
                `salary-payment:${String(history.id)}`,
              );
            }
          },
        },
      );
      const data = (response as { data?: { idempotent?: boolean } })?.data;
      if (data?.idempotent) {
        const existing = await this.findEntry(dedupKey);
        if (existing) return this.paymentReply(existing, true);
      }
      if (out.advance) {
        await this.finance.publishSettlementAdvanceNow(out.advance);
      }
    }

    if (!out.entry) reject(500, "Maosh to'lovi yozilmadi");
    const entry = out.entry;
    await this.activityLog
      .log({
        entity_type: 'SalaryEntry',
        entity_id: String(entry.id),
        action: ActivityAction.CREATED,
        new_value: {
          kind: entry.kind,
          amount: Number(entry.amount),
          balance_after: Number(entry.balance_after),
          payment_method: entry.payment_method,
          cashbox_type: entry.cashbox_type,
        },
        user_id: requesterId,
        metadata: { salary_user_id: userId, branch_id: entry.branch_id },
      })
      .catch(() => undefined);
    return this.paymentReply(entry, false);
  }

  private findEntry(dedupKey: string) {
    return this.dataSource
      .getRepository(SalaryEntry)
      .findOne({ where: { dedup_key: dedupKey } });
  }

  private paymentReply(entry: SalaryEntry, idempotent: boolean) {
    const balanceAfter = Number(entry.balance_after);
    return {
      statusCode: idempotent ? HttpStatus.OK : HttpStatus.CREATED,
      message: idempotent
        ? "Maosh to'lovi allaqachon yozilgan (takroriy so'rov)"
        : "Maosh to'landi",
      data: {
        entry: {
          id: String(entry.id),
          user_id: String(entry.user_id),
          kind: entry.kind,
          amount: Number(entry.amount),
          balance_after: balanceAfter,
          payment_method: entry.payment_method,
          cashbox_type: entry.cashbox_type,
          branch_id: entry.branch_id ? String(entry.branch_id) : null,
          created_at: entry.createdAt,
        },
        balance_after: balanceAfter,
        /** Qoldiqdan ortiq to'landi — xodim avans oldi. */
        advance: balanceAfter < 0,
        idempotent,
      },
    };
  }

  // ------------------------------------------------------------ reverse

  /**
   * Superadmin: to'lovni qaytarish. Asosiy kassa va bank — pul qaytadi (kassa
   * kirimi / daftar +), hamkor filial — filial kassasiga. O'zimizning filial
   * to'lovi (HQ qarzi bilan bog'liq) qaytarilmaydi — tuzatish bilan.
   */
  async reverse(input: {
    entry_id?: unknown;
    comment?: unknown;
    requester?: Requester;
  }) {
    if (!rolesOf(input?.requester).has(Roles.SUPERADMIN)) {
      reject(403, "To'lovni faqat superadmin qaytaradi");
    }
    const requesterId = requesterIdOf(input?.requester);
    const entryId = this.parseId(input?.entry_id, 'entry_id');
    const comment = this.parseComment(input?.comment, true);
    const original = await this.dataSource
      .getRepository(SalaryEntry)
      .findOne({ where: { id: entryId } });
    if (!original || original.kind !== SalaryEntryKind.PAYMENT) {
      reject(404, "Maosh to'lovi topilmadi");
    }
    const payment = original as SalaryEntry;
    const dedupKey = `reversal:${entryId}`;
    const replay = await this.findEntry(dedupKey);
    if (replay) return this.paymentReply(replay, true);

    const amount = Math.abs(Number(payment.amount));
    const userId = String(payment.user_id);
    const ledgerComment = `Maosh to'lovi qaytarildi — ${comment}`;
    const reversal = {
      user_id: userId,
      kind: SalaryEntryKind.REVERSAL,
      amount,
      payment_method: payment.payment_method,
      cashbox_type: payment.cashbox_type,
      branch_id: payment.branch_id,
      reverses_entry_id: entryId,
      comment,
      created_by: requesterId,
      dedup_key: dedupKey,
    };
    const out: { entry: SalaryEntry | null } = { entry: null };

    if (payment.payment_method === 'bank' || !payment.cashbox_type) {
      out.entry = await this.dataSource.transaction(async (manager) => {
        const applied = await this.applyEntryInTx(manager, reversal);
        if (applied.created) {
          await this.finance.appendSalaryLedgerInTx(manager, {
            amount,
            dedup_key: `salary-entry:${String(applied.entry.id)}`,
            related_user_id: userId,
            comment: ledgerComment,
            created_by: requesterId,
          });
        }
        return applied.entry;
      });
    } else {
      const isBranch = payment.cashbox_type === Cashbox_type.BRANCH;
      let ledger = true;
      if (isBranch) {
        const branch = await this.branchById(String(payment.branch_id ?? ''));
        if (
          String(branch?.ownership ?? '').toLowerCase() !==
          BranchOwnership.PARTNER
        ) {
          reject(
            400,
            "Filial kassasidan to'langan maosh qaytarilmaydi (bosh ofis qarzi bilan bog'liq) — superadmin tuzatishi bilan to'g'rilang",
          );
        }
        ledger = false;
      }
      const history = payment.cashbox_history_id
        ? await this.dataSource.getRepository(CashboxHistory).findOne({
            where: { id: String(payment.cashbox_history_id) },
          })
        : null;
      const response = await this.finance.updateBalance(
        {
          user_id: isBranch
            ? String(payment.branch_id)
            : MAIN_CASHBOX_USER_ID,
          cashbox_type: isBranch ? Cashbox_type.BRANCH : Cashbox_type.MAIN,
          amount,
          operation_type: Operation_type.INCOME,
          source_type: Source_type.SALARY,
          source_id: userId,
          dedup_epoch: dedupKey,
          source_user_id: userId,
          payment_method:
            payment.payment_method === 'click'
              ? PaymentMethod.CLICK
              : PaymentMethod.CASH,
          comment: ledgerComment,
          created_by: requesterId as string,
          require_open_shift: true,
          ...(history?.card_id ? { card_id: String(history.card_id) } : {}),
        },
        {
          internalSalary: true,
          financialLedger: ledger
            ? {
                amount,
                source_type: FinancialSource_type.SALARY,
                comment: ledgerComment,
                related_user_id: userId,
                expense_category: ExpenseCategory.SALARY,
              }
            : undefined,
          inTx: async (manager, { history: incomeHistory }) => {
            const applied = await this.applyEntryInTx(manager, {
              ...reversal,
              cashbox_history_id: String(incomeHistory.id),
            });
            out.entry = applied.entry;
          },
        },
      );
      const data = (response as { data?: { idempotent?: boolean } })?.data;
      if (data?.idempotent) {
        const existing = await this.findEntry(dedupKey);
        if (existing) return this.paymentReply(existing, true);
      }
    }
    if (!out.entry) reject(500, 'Qaytarish yozilmadi');
    const entry = out.entry;
    await this.activityLog
      .log({
        entity_type: 'SalaryEntry',
        entity_id: String(entry.id),
        action: ActivityAction.CREATED,
        new_value: {
          kind: entry.kind,
          amount: Number(entry.amount),
          reverses_entry_id: entryId,
        },
        user_id: requesterId,
        metadata: { salary_user_id: userId },
      })
      .catch(() => undefined);
    return this.paymentReply(entry, false);
  }

  // ------------------------------------------------------------ adjust

  /**
   * Superadmin tuzatishi (pul harakatisiz): + xodimga qo'shimcha (bonus,
   * hisob xatosi), − ushlab qolish. Izoh majburiy.
   */
  async adjust(input: {
    user_id?: unknown;
    amount?: unknown;
    comment?: unknown;
    idempotency_key?: unknown;
    requester?: Requester;
  }) {
    if (!rolesOf(input?.requester).has(Roles.SUPERADMIN)) {
      reject(403, 'Maosh hisobini faqat superadmin tuzatadi');
    }
    const requesterId = requesterIdOf(input?.requester);
    const userId = this.parseId(input?.user_id, 'user_id');
    const amount = this.parseAmount(input?.amount, { signed: true });
    const comment = this.parseComment(input?.comment, true);
    const key = this.parseKey(input?.idempotency_key);
    const dedupKey = `adjustment:${requesterId}:${key}`;
    const replay = await this.findEntry(dedupKey);
    if (replay) return this.paymentReply(replay, true);
    const [recipient] = await this.fetchRecipients({ user_ids: [userId] });
    if (!recipient || !isSalariedRole(recipient.role)) {
      reject(404, 'Xodim topilmadi');
    }
    const entry = await this.dataSource.transaction(async (manager) => {
      const applied = await this.applyEntryInTx(manager, {
        user_id: userId,
        kind: SalaryEntryKind.ADJUSTMENT,
        amount,
        comment,
        created_by: requesterId,
        dedup_key: dedupKey,
      });
      return applied.entry;
    });
    await this.activityLog
      .log({
        entity_type: 'SalaryEntry',
        entity_id: String(entry.id),
        action: ActivityAction.CREATED,
        new_value: { kind: entry.kind, amount: Number(entry.amount) },
        user_id: requesterId,
        metadata: { salary_user_id: userId },
      })
      .catch(() => undefined);
    return this.paymentReply(entry, false);
  }
}
