import { Roles } from '../../enums';

/**
 * ELCHI TEZKOR — UMUMIY 2 BOSQICHLI TASDIQ (BE-01, TZ v0.2 «Rollar» 3.1).
 *
 * Birinchi xodim so'rov yaratadi (sabab majburiy), IKKINCHI xodim tasdiqlaydi
 * yoki rad etadi; bir xil foydalanuvchi — `403 APPROVAL_SAME_USER` (DB'da ham
 * CHECK `approved_by <> requested_by`). Tasdiqlanmaguncha pul yoki sozlama
 * O'ZGARMAYDI: amal faqat tasdiqdan keyin, shu tur uchun ro'yxatdan o'tgan
 * bajaruvchi (finance-service `TezkorApprovalExecutors`) orqali bajariladi.
 *
 * Jadval: `finance_schema.approval_request` (migratsiya 1716000000305).
 * Egasi — finance-service; boshqa servislar faqat RMQ orqali
 * (`TEZKOR_APPROVAL_CMD`).
 */

/** `approval_request.kind` (DB CHECK bilan bir xil ro'yxat — Q-04). */
export const TEZKOR_APPROVAL_KINDS = [
  't1_paid',
  'day_close',
  'compensation',
  'rollback',
  'act_close',
  'tariff_change',
  'settings_change',
  'level_config',
  'deposit_deduction',
  'courier_payout',
  'click_payme',
] as const;
export type TezkorApprovalKind = (typeof TEZKOR_APPROVAL_KINDS)[number];

export const isTezkorApprovalKind = (
  value: unknown,
): value is TezkorApprovalKind =>
  typeof value === 'string' &&
  (TEZKOR_APPROVAL_KINDS as readonly string[]).includes(value);

/** `approval_request.status`: `pending` → `approved` | `rejected` | `cancelled`. */
export const TEZKOR_APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
] as const;
export type TezkorApprovalStatus = (typeof TEZKOR_APPROVAL_STATUSES)[number];

export const isTezkorApprovalStatus = (
  value: unknown,
): value is TezkorApprovalStatus =>
  typeof value === 'string' &&
  (TEZKOR_APPROVAL_STATUSES as readonly string[]).includes(value);

/** O'zbekcha tur nomi (jurnal gapi, FE yorlig'i). */
export const TEZKOR_APPROVAL_KIND_LABELS: Readonly<
  Record<TezkorApprovalKind, string>
> = Object.freeze({
  t1_paid: 'T+1 «To‘landi»',
  day_close: 'Kunni yopish',
  compensation: 'Kompensatsiya',
  rollback: 'Topshirishni tuzatish',
  act_close: 'Tafovut aktini yopish',
  tariff_change: 'Tarif o‘zgarishi',
  settings_change: 'Sozlama o‘zgarishi',
  level_config: 'Darajalar jadvali',
  deposit_deduction: 'Depozitdan ushlash',
  courier_payout: 'Kuryer vedomosti',
  click_payme: 'Click/Payme tasdig‘i',
});

/**
 * Qaysi rol qaysi turdagi so'rovni TASDIQLAY / RAD ETA oladi (TZ 3.1
 * matritsasi): tarif, darajalar va sozlamalar — admin; pul turlari — moliya.
 * Superadmin hammasini. Ro'yxatda yo'q rol — `403 APPROVAL_ROLE_FORBIDDEN`.
 */
const ADMIN_APPROVERS: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
]);
const FINANCE_APPROVERS: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.FINANCE,
]);
export const TEZKOR_APPROVAL_APPROVER_ROLES: Readonly<
  Record<TezkorApprovalKind, readonly Roles[]>
> = Object.freeze({
  t1_paid: FINANCE_APPROVERS,
  day_close: FINANCE_APPROVERS,
  compensation: FINANCE_APPROVERS,
  rollback: FINANCE_APPROVERS,
  act_close: FINANCE_APPROVERS,
  tariff_change: ADMIN_APPROVERS,
  settings_change: ADMIN_APPROVERS,
  level_config: ADMIN_APPROVERS,
  deposit_deduction: FINANCE_APPROVERS,
  courier_payout: FINANCE_APPROVERS,
  click_payme: FINANCE_APPROVERS,
});

/** Gateway `/tezkor/approvals*` ga kira oladigan rollar (ko'rish + qaror). */
export const TEZKOR_APPROVAL_VIEW_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.FINANCE,
  Roles.SENIOR_DISPATCHER,
]);

/** finance-service RMQ buyruqlari (`finance.tezkor.approval.*`). */
export const TEZKOR_APPROVAL_CMD = {
  /** Servislar (masalan order-service sozlama taklifi) so'rov yaratadi. */
  create: 'finance.tezkor.approval.create',
  list: 'finance.tezkor.approval.list',
  get: 'finance.tezkor.approval.get',
  approve: 'finance.tezkor.approval.approve',
  reject: 'finance.tezkor.approval.reject',
  /** Faqat so'rov egasi (requested_by). */
  cancel: 'finance.tezkor.approval.cancel',
} as const;

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga ham kiritilgan). */
export const TEZKOR_APPROVAL_ERROR_CODES = {
  /** 403 — so'rovchi o'z so'rovini tasdiqlay / rad eta olmaydi. */
  SAME_USER: 'APPROVAL_SAME_USER',
  /** 409 — so'rov `pending` emas; `status` — joriy holat. */
  NOT_PENDING: 'APPROVAL_NOT_PENDING',
  /** 404 — so'rov topilmadi. */
  NOT_FOUND: 'APPROVAL_NOT_FOUND',
  /** 403 — bekor qilishni faqat so'rov egasi qila oladi. */
  NOT_REQUESTER: 'APPROVAL_NOT_REQUESTER',
  /** 403 — bu rol shu turdagi so'rovni tasdiqlay olmaydi. */
  ROLE_FORBIDDEN: 'APPROVAL_ROLE_FORBIDDEN',
  /** 409 — shu obyekt uchun ochiq so'rov bor; `approval_id`. */
  PENDING_EXISTS: 'APPROVAL_PENDING_EXISTS',
  /** 400 — tur uchun bajaruvchi hali ulanmagan (keyingi epiklar). */
  KIND_NOT_SUPPORTED: 'APPROVAL_KIND_NOT_SUPPORTED',
} as const;

export type TezkorApprovalErrorCode =
  (typeof TEZKOR_APPROVAL_ERROR_CODES)[keyof typeof TEZKOR_APPROVAL_ERROR_CODES];

export const TEZKOR_APPROVAL_REASON_MIN = 3;
export const TEZKOR_APPROVAL_REASON_MAX = 1000;
/** `payload` JSON ko'rinishida eng ko'pi (bayt) — jadval axlatxonaga aylanmasin. */
export const TEZKOR_APPROVAL_PAYLOAD_MAX_BYTES = 32_768;
export const TEZKOR_APPROVAL_PAGE_LIMIT_DEFAULT = 20;
export const TEZKOR_APPROVAL_PAGE_LIMIT_MAX = 100;

/** RMQ payload'idagi so'rovchi (gateway imzolaydi — `requester` kaliti). */
export interface TezkorRequester {
  id: string;
  roles: string[];
}

/** `finance.tezkor.approval.create` kirishi. */
export interface TezkorApprovalCreateInput {
  kind?: unknown;
  entity_type?: unknown;
  entity_id?: unknown;
  payload?: unknown;
  reason?: unknown;
  requester?: TezkorRequester;
  /**
   * `true` — shu (kind, entity_type, entity_id) uchun ochiq so'rov bo'lsa
   * yangisi yaratilmaydi (`409 APPROVAL_PENDING_EXISTS`). Sozlama kabi
   * «oxirgi holat» turlarida ikki parallel taklif bir-birini yozib
   * yubormasin.
   */
  single_pending?: unknown;
}

/** Tasdiq so'rovining tashqi ko'rinishi (RMQ va HTTP javobi). */
export interface TezkorApprovalView {
  id: string;
  kind: TezkorApprovalKind;
  entity_type: string;
  entity_id: string;
  payload: Record<string, unknown>;
  reason: string;
  status: TezkorApprovalStatus;
  requested_by: string;
  requested_at: string;
  approved_by: string | null;
  approved_at: string | null;
  reject_reason: string | null;
  decided_by: string | null;
  decided_at: string | null;
}
