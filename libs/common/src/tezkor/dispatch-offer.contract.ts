import { Roles } from '../../enums';
import { tashkentClock } from './city-calendar';
import type {
  CityDispatchSnapshot,
  CityServiceLevel,
  CitySizeClass,
} from './city-order.contract';
import { haversineMeters } from './city-pricing';
import {
  effectiveCourierCodBlockReasons,
  type CourierCodBlockReason,
} from './courier-work-state';
import type {
  DispatchSettings,
  TezkorCourierProfileView,
  TezkorCourierTransport,
} from './dispatch.contract';

/**
 * ELCHI TEZKOR — TANLASH, TAKLIFLAR VA BIRIKTIRISH (BE-03 PR-B; texnik
 * dizayn v0.2 «dispatch-service» 3.2 – 3.6, K-03, T-03 / T-04 / T-05).
 *
 * Toza funksiyalar (DB/RMQ'siz — jadval testlari bilan):
 *  - `evaluateDispatchCandidate` — 1-qadam filtri (10 shart);
 *  - `classifyManualAssign` — dispetcher biriktirishida qaysi shart
 *    chetlab o'tiladi (yumshoq), qaysi biri hech qachon (qattiq);
 *  - `dispatchScore` / `rankDispatchCandidates` — ball (kichigi yaxshi);
 *  - `planDispatchRadius` — radius 3 → 5 → 8 km jadvali;
 *  - `dispatchEscalateAt`, `dispatchJobFromSnapshot`,
 *    `buildDispatchEarningSnapshot`.
 */

/* ─── RPC / hodisa nomlari ───────────────────────────────────────────── */

/** gateway → dispatch RPC'lari (`DISPATCH` navbati). */
export const TEZKOR_DISPATCH_OFFER_CMD = {
  /** `GET /tezkor/courier/offers/current`. */
  offerCurrent: 'dispatch.offer.current',
  /** `POST /tezkor/courier/offers/:id/accept` (T-04). */
  offerAccept: 'dispatch.offer.accept',
  /** `POST /tezkor/courier/offers/:id/reject`. */
  offerReject: 'dispatch.offer.reject',
  /** `POST /tezkor/courier/orders/:id/ack` — shtat kuryeri «Ko'rdim, boshladim». */
  orderAck: 'dispatch.order.ack',
  /** `POST /tezkor/courier/orders/:id/decline` — T-05 «Bajara olmayman». */
  orderDecline: 'dispatch.order.decline',
  /** `GET /tezkor/dispatch/jobs`. */
  jobList: 'dispatch.job.list',
  /** `GET /tezkor/dispatch/jobs/:orderId` — ish va takliflar tarixi. */
  jobGet: 'dispatch.job.get',
  /** `POST /tezkor/dispatch/jobs/:orderId/assign` — qo'lda biriktirish. */
  jobAssignManual: 'dispatch.job.assign_manual',
  /**
   * `POST /tezkor/dispatch/jobs/:orderId/unassign` — dispetcher T-05
   * (sabab majburiy; PR-C: J-06 «Ko'rdim» bosilmadi, E-05 aloqa yo'q).
   */
  jobUnassign: 'dispatch.job.unassign',
} as const;

/**
 * finance → dispatch: kuryer COD bloki sabablari o'zgardi (dizayn nomi).
 * Payload: `{ courier_id, reasons: string[] }` (to'liq to'plam) yoki
 * `{ courier_id, reason, blocked: boolean }` (bitta sabab). Ichki RPC
 * sifatida ham ishlaydi (testlar, qo'lda tuzatish).
 */
export const TEZKOR_DISPATCH_COD_BLOCK_CHANGED =
  'dispatch.courier.cod_block_changed';

/** dispatch → gateway `realtime.notify` hodisalari (kuryer `user:<id>` xonasi). */
export const TEZKOR_DISPATCH_REALTIME_EVENTS = {
  /** Yangi taklif: `{ offer_id, order_id, expires_at, kind }` — ilova `offers/current` ni o'qiydi. */
  offerNew: 'tezkor.offer.new',
  /** Taklif olib qo'yildi (muddati o'tdi / buyurtma bekor / dispetcher): `{ offer_id, order_id, reason }`. */
  offerWithdrawn: 'tezkor.offer.withdrawn',
  /** Shtat kuryeriga taklifsiz biriktirildi: `{ order_id, ack_due_at }`. */
  orderAssigned: 'tezkor.order.assigned',
  /** Biriktirilgan buyurtma bekor qilindi: `{ order_id }`. */
  orderCancelled: 'tezkor.order.cancelled',
  /** Dispetcherlarga (`role:dispatcher` …): T-03 eskalatsiya `{ order_id }`. */
  jobEscalated: 'tezkor.dispatch.escalated',
  /* ─── PR-C ─── */
  /** Kuryerdan biriktirish olindi (dispetcher T-05 / E-05 / boshqa kuryer): `{ order_id, reason }`. */
  orderUnassigned: 'tezkor.order.unassigned',
  /**
   * Kuryer holati tizim tomonidan o'zgardi (J-02 / J-07 / J-08):
   * `{ work_state, reason, break_ends_at?, active_orders?, cash_on_hand? }`.
   */
  courierState: 'tezkor.courier.state',
  /** Dispetcherlarga: J-06 shtat kuryeri «Ko'rdim, boshladim» ni bosmadi. */
  jobAckOverdue: 'tezkor.dispatch.ack_overdue',
  /** Dispetcherlarga: J-02 / E-05 «aloqa yo'q» (`stage`: alert | escalated | released | restored | acked). */
  gpsAlert: 'tezkor.dispatch.gps_alert',
  /** Dispetcherlarga: J-08 ish kuni oxiri (E-18 ro'yxati). */
  dayEnd: 'tezkor.dispatch.day_end',
} as const;

/**
 * gateway J-35 → panel (`role:*` xonalari): `{ auto_dispatch: 'on' | 'off',
 * dispatch: { reachable, healthy, reasons[] }, changed_at }`. dispatch-service
 * EMAS, gateway o'zi chiqaradi (DP-09).
 */
export const TEZKOR_SYSTEM_STATUS_EVENT = 'tezkor.system.status';

/** `tezkor.offer.withdrawn.reason`. */
export const DISPATCH_OFFER_WITHDRAW_REASONS = [
  'expired',
  'order_cancelled',
  'reassigned',
  'courier_unavailable',
] as const;
export type DispatchOfferWithdrawReason =
  (typeof DISPATCH_OFFER_WITHDRAW_REASONS)[number];

/* ─── xato kodlari ───────────────────────────────────────────────────── */

/** Javobdagi `code` (`PUBLIC_ERROR_CODES` ga kiritilgan). */
export const TEZKOR_DISPATCH_OFFER_ERROR_CODES = {
  /** 404 — taklif yo'q yoki boshqa kuryerniki. */
  OFFER_NOT_FOUND: 'TEZKOR_OFFER_NOT_FOUND',
  /** 409 — taklif muddati o'tgan yoki olib qo'yilgan. */
  OFFER_EXPIRED: 'TEZKOR_OFFER_EXPIRED',
  /** 409 — buyurtma boshqa kuryerga biriktirilgan. */
  OFFER_ALREADY_TAKEN: 'TEZKOR_OFFER_ALREADY_TAKEN',
  /** 409 — ish qidiruvda emas (`status`: bekor / biriktirilgan / yakunlangan). */
  JOB_NOT_SEARCHING: 'TEZKOR_JOB_NOT_SEARCHING',
  /** 404 — dispatch ishi yo'q. */
  JOB_NOT_FOUND: 'TEZKOR_JOB_NOT_FOUND',
  /** 409 — kuryer shartlarga mos emas (`reasons[]`). */
  COURIER_NOT_ELIGIBLE: 'TEZKOR_COURIER_NOT_ELIGIBLE',
  /** 409 — naqd buyurtma, kuryerda COD bloki (`reasons[]`) — hech kim chetlab o'tmaydi. */
  COD_BLOCKED: 'TEZKOR_COD_BLOCKED',
  /** 409 — naqd limiti (`cash_on_hand`, `max_cash_exposure`, `cash_limit`, `max_override_pct`). */
  CASH_LIMIT_EXCEEDED: 'TEZKOR_CASH_LIMIT_EXCEEDED',
  /** 403 — limitdan oshirish faqat katta dispetcher (sabab bilan). */
  CASH_OVERRIDE_FORBIDDEN: 'TEZKOR_CASH_OVERRIDE_FORBIDDEN',
  /** 409 — transport buyurtma o'lchamiga / masofasiga mos emas (`transport`, `size_class`). */
  TRANSPORT_SIZE_MISMATCH: 'TEZKOR_TRANSPORT_SIZE_MISMATCH',
  /** 409 — buyurtma bu kuryerga biriktirilmagan (ack / decline). */
  ORDER_NOT_ASSIGNED: 'TEZKOR_ORDER_NOT_ASSIGNED',
  /**
   * 409 — dispetcher T-05 faqat tovar olinguncha (`city_status = assigned`);
   * keyingisi — boshqa amal (`city_status`).
   */
  UNASSIGN_NOT_ALLOWED: 'TEZKOR_UNASSIGN_NOT_ALLOWED',
  /** 404 — kuryerda ochiq «aloqa yo'q» (E-05) ogohlantirishi yo'q. */
  GPS_ALERT_NOT_FOUND: 'TEZKOR_GPS_ALERT_NOT_FOUND',
} as const;

/** Taklifni rad etish sabablari (`dispatch_offer.reject_reason`). */
export const DISPATCH_OFFER_REJECT_REASONS = [
  'far',
  'too_big',
  'too_much_cash',
  'other',
] as const;
export type DispatchOfferRejectReason =
  (typeof DISPATCH_OFFER_REJECT_REASONS)[number];

/** T-05 «Bajara olmayman» sabablari (`city_order_status_log.reason_code`). */
export const DISPATCH_DECLINE_REASONS = [
  'transport_broken',
  'too_far',
  'personal',
  'health',
  'other',
] as const;
export type DispatchDeclineReason = (typeof DISPATCH_DECLINE_REASONS)[number];

/**
 * Dispetcher / tizim T-05 sabablari (`city_order_status_log.reason_code`):
 * `no_ack` — J-06 «Ko'rdim» bosilmadi, `gps_lost` — E-05 aloqa yo'q
 * (tizim J-02 da ham shu), `courier_request` — kuryer qo'ng'iroq qilib
 * so'radi, `other` — izoh bilan.
 */
export const DISPATCH_UNASSIGN_REASONS = [
  'no_ack',
  'gps_lost',
  'courier_request',
  'other',
] as const;
export type DispatchUnassignReason = (typeof DISPATCH_UNASSIGN_REASONS)[number];

/* ─── rollar ─────────────────────────────────────────────────────────── */

/** Dispetcher ishlar ro'yxati / qo'lda biriktirish. */
export const TEZKOR_DISPATCH_JOB_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.DISPATCHER,
  Roles.SENIOR_DISPATCHER,
]);
/** Naqd limitidan oshirish (sabab bilan, ≤ `cash_override_max_pct`). */
export const TEZKOR_CASH_OVERRIDE_ROLES: readonly Roles[] = Object.freeze([
  Roles.SUPERADMIN,
  Roles.ADMIN,
  Roles.SENIOR_DISPATCHER,
]);

/* ─── 1-qadam filtri ─────────────────────────────────────────────────── */

/**
 * Nomzod chiqarib tashlanish sabablari (dizayn 3.2; tartib — shartlar
 * tartibida). `mock_suspected` BU YERDA YO'Q: ega qarori (2026-12-22) —
 * avtomatik firibgarlik detektorlari pilotdan keyin; soxta GPS gumoni
 * kuryerni avtomatik chiqarmaydi (faqat `fraud_signal` + dispetcher).
 */
export const DISPATCH_CANDIDATE_REJECT_REASONS = [
  /** (1) smena ochiq emas (`offline` / `shift_id` yo'q). */
  'not_on_shift',
  /** (1) tanaffus, favqulodda holat yoki bloklangan. */
  'not_available',
  /** (1) oxirgi signal `gps_fresh_seconds` dan eski / koordinata yo'q. */
  'gps_stale',
  /** (1) smena qurilmasi tasdiqlangan qurilma emas. */
  'device_not_approved',
  /** Profil tasdiqlanmagan / akkaunt faol emas / profil bloklangan. */
  'profile_not_approved',
  /** Pilot: faqat bosh filial (HQ) kuryerlari. */
  'pilot_hq_only',
  /** (2) transport o'lchamga mos emas. */
  'transport_size',
  /** (2) piyoda: yo'l masofasi `foot_max_route_km` dan uzun. */
  'foot_too_far',
  /** (3) issiqlik sumkasi tasdiqlanmagan yoki sanitariya muddati o'tgan. */
  'thermo_required',
  /** (4) naqd buyurtma, kuryerda COD bloki. */
  'cod_blocked',
  /** (5) qo'ldagi naqd + buyurtma xavfi > limit. */
  'cash_limit',
  /** (6) faol buyurtmalar chegarasida (Tezkor + hub + qaytarish). */
  'busy',
  /** (6)/(7) tezkor buyurtma — kuryerda hech qanday faol buyurtma bo'lmasin. */
  'express_busy',
  /** (8) kuryerda boshqa ochiq taklif bor. */
  'pending_offer',
  /** (8) shu ishda oldin taklif qilingan / rad etgan / «Bajara olmayman». */
  'excluded',
  /** (9) olish nuqtasi joriy radiusdan uzoq. */
  'outside_radius',
  /** (10) ish kuni tugagan (`calendar.work_end`, 21:00) — yangi taklif yo'q. */
  'after_cutoff',
] as const;
export type DispatchCandidateRejectReason =
  (typeof DISPATCH_CANDIDATE_REJECT_REASONS)[number];

/**
 * Qo'lda biriktirishda dispetcher chetlab o'tadigan (yumshoq) shartlar.
 * Qolganlari — qattiq; `cash_limit` — faqat katta dispetcher, sabab bilan,
 * ≤ `cash_override_max_pct` (`classifyManualAssign`).
 */
export const DISPATCH_MANUAL_SOFT_REASONS: readonly DispatchCandidateRejectReason[] =
  Object.freeze(['gps_stale', 'outside_radius', 'excluded', 'after_cutoff']);

/** Tanlash uchun ish (buyurtma) maydonlari. */
export interface DispatchCandidateJob {
  service_level: CityServiceLevel;
  size_class: CitySizeClass;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  /** Yo'l masofasi, m (yo'q — to'g'ri chiziq × 1,4). */
  distance_m: number | null;
  cod_amount: number;
  max_cash_exposure: number;
  requires_thermo: boolean;
  excluded_courier_ids: readonly string[];
}

/** `courier_state` dan kerakli maydonlar. */
export interface DispatchCandidateState {
  courier_id: string;
  work_state: string;
  shift_id: string | null;
  lat: number | null;
  lng: number | null;
  last_seen_at: Date | string | null;
  device_id: string | null;
  cash_on_hand: number;
  cod_block_reasons: unknown;
  active_city_orders: number;
  active_hub_orders: number;
  has_returning: boolean;
  pending_offer_id: string | null;
}

export type DispatchCandidateProfile = Pick<
  TezkorCourierProfileView,
  | 'exists'
  | 'user_active'
  | 'employment_type'
  | 'transport'
  | 'cash_limit'
  | 'home_branch_id'
  | 'thermo_bag_approved'
  | 'sanitary_valid_until'
  | 'staff_liability_contract'
  | 'application_status'
  | 'status'
  | 'blocked_until'
  | 'approved_device_id'
>;

export interface DispatchCandidateInput {
  now: Date;
  job: DispatchCandidateJob;
  state: DispatchCandidateState;
  /** null — profil o'qilmadi (identity javob bermadi) → `profile_not_approved`. */
  profile: DispatchCandidateProfile | null;
  radiusM: number;
  settings: Pick<
    DispatchSettings,
    'gps_fresh_seconds' | 'max_active_city_orders' | 'foot_max_route_km'
  >;
  /** Pilot: faqat HQ kuryerlari (`tezkor_settings.pilot.hq_couriers_only`). */
  pilotHqOnly: boolean;
  hqBranchId: string | null;
  /** (10) yangi taklif oynasi ochiqmi (`calendar.work_end` gacha). */
  offerWindowOpen: boolean;
}

export interface DispatchCandidateResult {
  eligible: boolean;
  reasons: DispatchCandidateRejectReason[];
  /** Kuryer → olish nuqtasi, to'g'ri chiziq, m (koordinata yo'q — null). */
  pickup_distance_m: number | null;
  cod_block_reasons: CourierCodBlockReason[];
}

/** Transport → ko'tara oladigan o'lchamlar (dizayn 3.2 (2)). */
export const DISPATCH_TRANSPORT_SIZES: Readonly<
  Record<TezkorCourierTransport, readonly CitySizeClass[]>
> = Object.freeze({
  foot: Object.freeze(['S'] as CitySizeClass[]),
  bike: Object.freeze(['S', 'M'] as CitySizeClass[]),
  moto: Object.freeze(['S', 'M'] as CitySizeClass[]),
  car: Object.freeze(['S', 'M', 'L'] as CitySizeClass[]),
});

/** Shahar ichida o'rtacha tezlik, m/s (to'g'ri chiziq ETA zaxirasi). */
export const DISPATCH_TRANSPORT_SPEED_MPS: Readonly<
  Record<TezkorCourierTransport, number>
> = Object.freeze({ foot: 1.3, bike: 4, moto: 7, car: 6 });

/** To'g'ri chiziq → yo'l koeffitsienti (narx zaxirasi bilan bir xil). */
export const DISPATCH_STRAIGHT_LINE_COEFFICIENT = 1.4;

const num = (value: unknown): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const hasCoords = (lat: unknown, lng: unknown): boolean =>
  lat !== null &&
  lat !== undefined &&
  lng !== null &&
  lng !== undefined &&
  Number.isFinite(Number(lat)) &&
  Number.isFinite(Number(lng));

/** Buyurtma COD (kuryer naqd oladi): naqd to'lov yoki oluvchi to'laydigan haq. */
export const dispatchJobIsCod = (job: { cod_amount: unknown }): boolean =>
  num(job.cod_amount) > 0;

/** Faol buyurtmalar: Tezkor + hub (og'irlik 1) + qaytarish. */
export const dispatchActiveOrders = (
  state: Pick<
    DispatchCandidateState,
    'active_city_orders' | 'active_hub_orders' | 'has_returning'
  >,
): number =>
  num(state.active_city_orders) +
  num(state.active_hub_orders) +
  (state.has_returning ? 1 : 0);

/** Yo'l masofasi: ma'lum bo'lsa — o'zi, aks holda to'g'ri chiziq × 1,4. */
export function dispatchRouteDistanceM(
  job: Pick<
    DispatchCandidateJob,
    'distance_m' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng'
  >,
): number | null {
  if (job.distance_m !== null && job.distance_m !== undefined) {
    const value = Number(job.distance_m);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  if (!hasCoords(job.dropoff_lat, job.dropoff_lng)) return null;
  return Math.round(
    haversineMeters(
      { lat: Number(job.pickup_lat), lng: Number(job.pickup_lng) },
      { lat: Number(job.dropoff_lat), lng: Number(job.dropoff_lng) },
    ) * DISPATCH_STRAIGHT_LINE_COEFFICIENT,
  );
}

/**
 * 1-qadam filtri (dizayn 3.2). Hamma sabablar yig'iladi (UI va qo'lda
 * biriktirish uchun), `eligible` — sabab yo'q.
 */
export function evaluateDispatchCandidate(
  input: DispatchCandidateInput,
): DispatchCandidateResult {
  const { job, state, profile, settings, now } = input;
  const reasons = new Set<DispatchCandidateRejectReason>();

  // (1) smena, holat, signal, qurilma
  if (state.work_state === 'offline' || !state.shift_id) {
    reasons.add('not_on_shift');
  } else if (state.work_state !== 'online' && state.work_state !== 'on_order') {
    reasons.add('not_available');
  }
  const lastSeen = state.last_seen_at
    ? new Date(state.last_seen_at).getTime()
    : NaN;
  if (
    !Number.isFinite(lastSeen) ||
    now.getTime() - lastSeen > settings.gps_fresh_seconds * 1000 ||
    !hasCoords(state.lat, state.lng)
  ) {
    reasons.add('gps_stale');
  }

  // profil (tasdiq, akkaunt, blok) va qurilma
  const blockedUntil = profile?.blocked_until
    ? new Date(profile.blocked_until).getTime()
    : NaN;
  if (
    !profile ||
    !profile.exists ||
    !profile.user_active ||
    profile.application_status !== 'approved' ||
    (profile.status !== null && profile.status !== 'active') ||
    (Number.isFinite(blockedUntil) && blockedUntil > now.getTime())
  ) {
    reasons.add('profile_not_approved');
  }
  if (
    !profile?.approved_device_id ||
    !state.device_id ||
    profile.approved_device_id !== state.device_id
  ) {
    reasons.add('device_not_approved');
  }
  if (
    input.pilotHqOnly &&
    (!input.hqBranchId || profile?.home_branch_id !== input.hqBranchId)
  ) {
    reasons.add('pilot_hq_only');
  }

  // (2) transport ↔ o'lcham, piyoda masofasi
  const transport = profile?.transport ?? null;
  const sizes = transport ? DISPATCH_TRANSPORT_SIZES[transport] : undefined;
  if (!sizes || !sizes.includes(job.size_class)) {
    reasons.add('transport_size');
  }
  if (transport === 'foot') {
    const route = dispatchRouteDistanceM(job);
    if (route !== null && route > settings.foot_max_route_km * 1000) {
      reasons.add('foot_too_far');
    }
  }

  // (3) issiqlik sumkasi + sanitariya (Toshkent sanasi)
  if (job.requires_thermo) {
    const today = tashkentClock(now).date;
    const sanitary = profile?.sanitary_valid_until
      ? String(profile.sanitary_valid_until).slice(0, 10)
      : null;
    if (!profile?.thermo_bag_approved || !sanitary || sanitary < today) {
      reasons.add('thermo_required');
    }
  }

  // (4) COD bloki — naqd buyurtmada
  const codReasons = effectiveCourierCodBlockReasons({
    stored: state.cod_block_reasons,
    employmentType: profile?.employment_type ?? null,
    staffLiabilityContract: profile?.staff_liability_contract ?? null,
  });
  if (dispatchJobIsCod(job) && codReasons.length > 0) {
    reasons.add('cod_blocked');
  }

  // (5) naqd limiti
  if (
    num(state.cash_on_hand) + num(job.max_cash_exposure) >
    num(profile?.cash_limit)
  ) {
    reasons.add('cash_limit');
  }

  // (6)/(7) faol buyurtmalar; qaytarayotgan kuryer faol hisoblanadi
  const active = dispatchActiveOrders(state);
  if (active >= settings.max_active_city_orders) reasons.add('busy');
  if (job.service_level === 'express' && active > 0) {
    reasons.add('express_busy');
  }

  // (8) boshqa ochiq taklif / shu ishda oldin
  if (state.pending_offer_id) reasons.add('pending_offer');
  if (job.excluded_courier_ids.includes(state.courier_id)) {
    reasons.add('excluded');
  }

  // (9) radius
  let pickupDistance: number | null = null;
  if (hasCoords(state.lat, state.lng)) {
    pickupDistance = Math.round(
      haversineMeters(
        { lat: Number(state.lat), lng: Number(state.lng) },
        { lat: Number(job.pickup_lat), lng: Number(job.pickup_lng) },
      ),
    );
  }
  if (pickupDistance === null || pickupDistance > input.radiusM) {
    reasons.add('outside_radius');
  }

  // (10) ish kuni oxiri
  if (!input.offerWindowOpen) reasons.add('after_cutoff');

  const ordered = DISPATCH_CANDIDATE_REJECT_REASONS.filter((reason) =>
    reasons.has(reason),
  );
  return {
    eligible: ordered.length === 0,
    reasons: ordered,
    pickup_distance_m: pickupDistance,
    cod_block_reasons: codReasons,
  };
}

/* ─── qo'lda biriktirish ─────────────────────────────────────────────── */

export type DispatchManualAssignDecision =
  | {
      ok: true;
      cash_override: boolean;
      overridden: DispatchCandidateRejectReason[];
    }
  | {
      ok: false;
      statusCode: 403 | 409;
      code: (typeof TEZKOR_DISPATCH_OFFER_ERROR_CODES)[keyof typeof TEZKOR_DISPATCH_OFFER_ERROR_CODES];
      reasons: DispatchCandidateRejectReason[];
      max_override_pct?: number;
    };

/**
 * Dispetcher biriktirishi (T-04, dizayn): COD bloki va transport — hech kim
 * chetlab o'tmaydi (409); naqd limitidan oshirish — faqat katta dispetcher
 * (va admin), sabab bilan, limitning ≤ `maxOverridePct` % igacha (aks holda
 * 403 / 409); radius, signal eskirgani, oldingi rad etish va ish kuni oxiri —
 * yumshoq; qolgan shartlar (smena, holat, profil, qurilma, band) — qattiq.
 */
export function classifyManualAssign(input: {
  evaluation: DispatchCandidateResult;
  role: string;
  overrideReason?: string | null;
  cashOnHand: number;
  maxCashExposure: number;
  cashLimit: number;
  maxOverridePct: number;
}): DispatchManualAssignDecision {
  const reasons = input.evaluation.reasons;
  const C = TEZKOR_DISPATCH_OFFER_ERROR_CODES;
  if (reasons.includes('cod_blocked')) {
    return { ok: false, statusCode: 409, code: C.COD_BLOCKED, reasons };
  }
  if (reasons.includes('transport_size') || reasons.includes('foot_too_far')) {
    return {
      ok: false,
      statusCode: 409,
      code: C.TRANSPORT_SIZE_MISMATCH,
      reasons,
    };
  }
  const hard = reasons.filter(
    (reason) =>
      reason !== 'cash_limit' && !DISPATCH_MANUAL_SOFT_REASONS.includes(reason),
  );
  if (hard.length) {
    return {
      ok: false,
      statusCode: 409,
      code: C.COURIER_NOT_ELIGIBLE,
      reasons: hard,
    };
  }
  const overridden = reasons.filter((reason) =>
    DISPATCH_MANUAL_SOFT_REASONS.includes(reason),
  );
  if (!reasons.includes('cash_limit')) {
    return { ok: true, cash_override: false, overridden };
  }
  const reason = String(input.overrideReason ?? '').trim();
  if (!reason) {
    return {
      ok: false,
      statusCode: 409,
      code: C.CASH_LIMIT_EXCEEDED,
      reasons: ['cash_limit'],
      max_override_pct: input.maxOverridePct,
    };
  }
  if (!(TEZKOR_CASH_OVERRIDE_ROLES as readonly string[]).includes(input.role)) {
    return {
      ok: false,
      statusCode: 403,
      code: C.CASH_OVERRIDE_FORBIDDEN,
      reasons: ['cash_limit'],
    };
  }
  const ceiling = num(input.cashLimit) * (1 + input.maxOverridePct / 100);
  if (num(input.cashOnHand) + num(input.maxCashExposure) > ceiling) {
    return {
      ok: false,
      statusCode: 409,
      code: C.CASH_LIMIT_EXCEEDED,
      reasons: ['cash_limit'],
      max_override_pct: input.maxOverridePct,
    };
  }
  return {
    ok: true,
    cash_override: true,
    overridden: [...overridden, 'cash_limit'],
  };
}

/* ─── ball ───────────────────────────────────────────────────────────── */

export interface DispatchScoreInput {
  courier_id: string;
  /** Olish nuqtasigacha ETA, s (Yandex matritsasi yoki to'g'ri chiziq). */
  eta_seconds: number;
  eta_source: 'yandex' | 'straight_line';
  /** Reyting 1…5 (MVP'da yo'q — `w_rating = 0`). */
  rating: number | null;
  /** Bugun biriktirilgan Tezkor buyurtmalar. */
  today_orders: number;
  /** Qabul foizi 0…1 (oxirgi N taklif; shtat — 1). */
  acceptance_rate: number;
}

export interface DispatchScored extends DispatchScoreInput {
  score: number;
}

export type DispatchScoreWeights = Pick<
  DispatchSettings,
  'score_w_eta' | 'score_w_rating' | 'score_w_today' | 'score_w_acceptance'
>;

/**
 * Ball (kichigi yaxshi; dizayn 3.3):
 *   w1·ETA_daqiqa + w2·(5 − reyting) + w3·bugungi_buyurtmalar − w4·qabul_foizi
 */
export function dispatchScore(
  input: DispatchScoreInput,
  weights: DispatchScoreWeights,
): number {
  const etaMin = Math.max(0, num(input.eta_seconds)) / 60;
  const rating = input.rating === null ? 5 : num(input.rating);
  const acceptance = Math.min(1, Math.max(0, num(input.acceptance_rate)));
  const score =
    weights.score_w_eta * etaMin +
    weights.score_w_rating * (5 - rating) +
    weights.score_w_today * Math.max(0, num(input.today_orders)) -
    weights.score_w_acceptance * acceptance;
  return Math.round(score * 1000) / 1000;
}

/** Tartib: ball ↑, ETA ↑, `courier_id` ↑ (barqaror). */
export function rankDispatchCandidates(
  list: readonly DispatchScoreInput[],
  weights: DispatchScoreWeights,
): DispatchScored[] {
  return list
    .map((item) => ({ ...item, score: dispatchScore(item, weights) }))
    .sort(
      (a, b) =>
        a.score - b.score ||
        a.eta_seconds - b.eta_seconds ||
        (BigInt(a.courier_id) < BigInt(b.courier_id) ? -1 : 1),
    );
}

/** To'g'ri chiziq ETA, s (transport tezligi, koeffitsient 1,4). */
export function straightLineEtaSeconds(
  distanceM: number,
  transport: TezkorCourierTransport | null,
): number {
  const speed = DISPATCH_TRANSPORT_SPEED_MPS[transport ?? 'bike'];
  return Math.round(
    (Math.max(0, distanceM) * DISPATCH_STRAIGHT_LINE_COEFFICIENT) / speed,
  );
}

/* ─── radius va vaqtlar ──────────────────────────────────────────────── */

export interface DispatchRadiusPlan {
  radius_m: number;
  radius_attempts: number;
  expanded: boolean;
  at_max: boolean;
}

/**
 * Radius jadvali (dizayn: 3 → 5 → 8 km, har 3 urinishdan keyin, darhol
 * yangi tur). Shu radiusda nomzod qolmasa (`noCandidates`) — kutmasdan
 * keyingi bosqich. Eng katta radiusda qoladi.
 */
export function planDispatchRadius(input: {
  radiusM: number;
  radiusAttempts: number;
  steps: readonly number[];
  attemptsPerRadius: number;
  noCandidates?: boolean;
}): DispatchRadiusPlan {
  const steps = input.steps.length ? input.steps : [input.radiusM];
  const max = steps[steps.length - 1];
  const current = Math.min(Math.max(input.radiusM, steps[0]), max);
  const next = steps.find((step) => step > current) ?? null;
  const exhausted =
    input.noCandidates === true ||
    input.radiusAttempts >= input.attemptsPerRadius;
  if (exhausted && next !== null) {
    return {
      radius_m: next,
      radius_attempts: 0,
      expanded: true,
      at_max: next === max,
    };
  }
  return {
    radius_m: current,
    radius_attempts: input.radiusAttempts,
    expanded: false,
    at_max: current === max,
  };
}

/** T-03 chegarasi: yaratilgan vaqt + standart / tezkor daqiqalari. */
export function dispatchEscalateAt(
  createdAt: Date,
  serviceLevel: CityServiceLevel,
  settings: Pick<
    DispatchSettings,
    'escalate_standard_minutes' | 'escalate_express_minutes'
  >,
): Date {
  const minutes =
    serviceLevel === 'express'
      ? settings.escalate_express_minutes
      : settings.escalate_standard_minutes;
  return new Date(createdAt.getTime() + minutes * 60_000);
}

/** (10) Yangi taklif oynasi: Toshkent vaqti `work_end` dan oldin. */
export function dispatchOfferWindowOpen(
  now: Date,
  calendar: { work_end: number },
): boolean {
  return tashkentClock(now).minutes < calendar.work_end;
}

/* ─── ish surati va daromad ──────────────────────────────────────────── */

/** `dispatch_job` qatori uchun qiymatlar (buyurtma suratidan). */
export interface DispatchJobSeed {
  order_id: string;
  market_id: string;
  /** Kattasi oldin: tezkor 1, standart 0. */
  priority: number;
  service_level: CityServiceLevel;
  size_class: CitySizeClass;
  pickup_point_id: string | null;
  pickup_lat: number;
  pickup_lng: number;
  pickup_district_id: string | null;
  dropoff_lat: number | null;
  dropoff_lng: number | null;
  dropoff_district_id: string | null;
  payment_method: string;
  cod_amount: number;
  max_cash_exposure: number;
  requires_thermo: boolean;
  distance_m: number | null;
  delivery_fee: number | null;
  created_at: Date;
}

const SNAPSHOT_REQUIRED: ReadonlyArray<keyof CityDispatchSnapshot> = [
  'order_id',
  'market_id',
  'service_level',
  'size_class',
  'pickup_lat',
  'pickup_lng',
  'payment_method',
  'cod_amount',
];

/** Hodisa to'liq suratmi (eski hodisa — `dispatchSnapshots` dan o'qiladi). */
export function isCompleteDispatchSnapshot(
  value: unknown,
): value is CityDispatchSnapshot {
  if (!value || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  return SNAPSHOT_REQUIRED.every(
    (key) => source[key] !== undefined && source[key] !== null,
  );
}

const optionalId = (value: unknown): string | null =>
  typeof value === 'string' && value !== ''
    ? value
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : null;
const optionalNum = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * Surat → ish: `max_cash_exposure = max(COD, e'lon qilingan qiymat)`,
 * oziq-ovqat → issiqlik sumkasi talab qilinadi.
 */
export function dispatchJobFromSnapshot(
  snapshot: CityDispatchSnapshot,
): DispatchJobSeed {
  const cod = Math.max(0, num(snapshot.cod_amount));
  const declared = Math.max(0, num(snapshot.declared_value));
  const created = new Date(snapshot.created_at);
  return {
    order_id: String(snapshot.order_id),
    market_id: String(snapshot.market_id),
    priority: snapshot.service_level === 'express' ? 1 : 0,
    service_level: snapshot.service_level,
    size_class: snapshot.size_class,
    pickup_point_id: optionalId(snapshot.pickup_point_id),
    pickup_lat: num(snapshot.pickup_lat),
    pickup_lng: num(snapshot.pickup_lng),
    pickup_district_id: optionalId(snapshot.pickup_district_id),
    dropoff_lat: optionalNum(snapshot.dropoff_lat),
    dropoff_lng: optionalNum(snapshot.dropoff_lng),
    dropoff_district_id: optionalId(snapshot.dropoff_district_id),
    payment_method: String(snapshot.payment_method),
    cod_amount: cod,
    max_cash_exposure: Math.max(cod, declared),
    requires_thermo: snapshot.is_food === true,
    distance_m: optionalNum(snapshot.distance_m),
    delivery_fee: optionalNum(snapshot.delivery_fee),
    created_at: Number.isFinite(created.getTime()) ? created : new Date(),
  };
}

/**
 * Taklifdagi daromad surati (`dispatch_offer.earning_snapshot` →
 * `city_order.courier_earning_snapshot`). Kuryer haqi komponentlari
 * (bazaviy, km, bo'sh yo'l, tezkor ulushi …) `city_tariff_version.params`
 * da hali yo'q (BE-02 tarif admini) — `amount: null`, `status:
 * 'tariff_pending'`; kuryer masofalar va qo'lga oladigan naqdni ko'radi.
 * Komponentlar paydo bo'lganda shu funksiya to'ldiradi (surat — taklif
 * paytida qotiriladi va keyin kamaymaydi).
 */
export interface DispatchEarningSnapshot {
  currency: 'UZS';
  status: 'tariff_pending';
  amount: number | null;
  components: Record<string, number>;
  pickup_distance_m: number | null;
  route_distance_m: number | null;
  service_level: CityServiceLevel;
  /** Qabul qilsa qo'lda bo'ladigan naqd (oluvchidan). */
  cash_to_collect: number;
}

export function buildDispatchEarningSnapshot(input: {
  job: Pick<
    DispatchCandidateJob,
    | 'service_level'
    | 'cod_amount'
    | 'distance_m'
    | 'pickup_lat'
    | 'pickup_lng'
    | 'dropoff_lat'
    | 'dropoff_lng'
  >;
  pickupDistanceM: number | null;
}): DispatchEarningSnapshot {
  return {
    currency: 'UZS',
    status: 'tariff_pending',
    amount: null,
    components: {},
    pickup_distance_m: input.pickupDistanceM,
    route_distance_m: dispatchRouteDistanceM(input.job),
    service_level: input.job.service_level,
    cash_to_collect: Math.max(0, num(input.job.cod_amount)),
  };
}
