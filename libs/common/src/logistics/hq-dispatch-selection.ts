import { formatOrderRef } from '../order/order-number';

/**
 * BOSH OFIS POCHTASINI JO'NATISH — TANLOV VA QOLDIQ QOIDALARI (Trello ZQ5cb1KC,
 * 1-bosqich, ega 2026-12-26).
 *
 * Muammo: «Pochtani jo'natish» faqat tanlanganlarni jo'natardi, qolganlari
 * Bosh ofisdagi «Yangi» pochtada JIM qolardi; «Barchasini tanlash» bilan esa
 * qopda yo'q posilka ham «jo'natildi» bo'lib ketardi.
 *
 * Qoidalar (filialga ham, HQ kuryeriga ham — ikkalasi Bosh ofis jo'natishi):
 *  1. Har tanlangan buyurtma QANDAY tanlangani so'rovda aytiladi:
 *     `scanned_order_ids` (QR skan), `manual_order_ids` (QR o'qilmadi — EL
 *     raqami qo'lda kiritildi). Qolgani — SKANSIZ tanlangan («Barchasini
 *     tanlash», katakcha). Belgi yo'q so'rov (eski sahifa, API) — hammasi
 *     skansiz: chetlab o'tib bo'lmaydi.
 *  2. Skansiz tanlov faqat superadminga va faqat sabab bilan
 *     (`unscanned_reason`); aks holda butun so'rov rad etiladi.
 *  3. Pochtada tanlanmay qolgan HAR BIR buyurtma (`left_behind.order_ids`)
 *     sabab bilan tan olinadi (`left_behind.reason`, «Boshqa» — izoh bilan).
 *     Tan olinmagan qoldiq bo'lsa (sahifa ochilgandan keyin pochtaga yangi
 *     buyurtma tushgan yoki eski sahifa) — 409, hech narsa jo'natilmaydi:
 *     sahifa yangilanadi va operator qoldiqni ko'radi.
 *
 * Sabab, xodim va vaqt har bir buyurtma tarixiga yoziladi
 * (`order.post_dispatch.annotate`).
 */

/**
 * Qoldirish sabablari. ⚠️ Ro'yxat egadan hali YAKUNIY tasdiqlanmagan
 * (2026-12-26) — o'zgarsa faqat shu yerda (va FE `locales/.../mails.json`
 * `detailPage.dispatchCheck.reasons`) o'zgartiriladi.
 */
export const POST_LEFT_BEHIND_REASONS = [
  'not_found',
  'damaged',
  'next_bag',
  'other',
] as const;
export type PostLeftBehindReason = (typeof POST_LEFT_BEHIND_REASONS)[number];

/** Tarix yozuvidagi matn (o'zbekcha — tarix matnlari shunday yoziladi). */
export const POST_LEFT_BEHIND_REASON_LABELS: Record<
  PostLeftBehindReason,
  string
> = {
  not_found: 'Posilka topilmadi',
  damaged: 'Shikastlangan',
  next_bag: 'Keyingi qop bilan',
  other: 'Boshqa',
};

/** «Boshqa» sababidagi izoh va superadmin sababining eng qisqa uzunligi. */
export const POST_DISPATCH_REASON_MIN_LENGTH = 3;
/** Izoh / sabab matnining eng uzun uzunligi (tarix matni). */
export const POST_DISPATCH_REASON_MAX_LENGTH = 500;

/** `order_tracking.action` — jo'natishdagi tarix yozuvlari. */
export const POST_TRACKING_ACTIONS = {
  LEFT_BEHIND: 'post_left_behind',
  UNSCANNED_SELECTED: 'post_unscanned_selected',
  MANUAL_ENTRY: 'post_manual_entry',
  /**
   * ZQ5cb1KC TC8: Bosh ofisda qoldirilgan (skanerlanmagan) buyurtma filial
   * qabulida skanerlanib, shu filialga olindi — «Bosh ofis skanerlamagan».
   */
  HQ_UNSCANNED_RECEIVED: 'post_hq_unscanned_received',
} as const;

/**
 * ZQ5cb1KC TC8 — filial skanerida Bosh ofis qoldig'i (`data.reason`).
 *  - `hq_leftover_not_found`: bu QR Bosh ofisda qoldirilgan buyurtma emas
 *    (yoki o'chirilgan) — filial xodimiga boshqa ma'lumot berilmaydi;
 *  - `hq_leftover_other_region`: buyurtma boshqa viloyatga tegishli
 *    (`details.region`), shu filial qabul qila olmaydi;
 *  - `hq_leftover_manager_only`: qabulni faqat filial menejeri qiladi.
 */
export const HQ_LEFTOVER_REASONS = {
  NOT_FOUND: 'hq_leftover_not_found',
  OTHER_REGION: 'hq_leftover_other_region',
  MANAGER_ONLY: 'hq_leftover_manager_only',
} as const;

/** Rad etish kodlari (`data.reason`). */
export const HQ_DISPATCH_REJECTIONS = {
  UNSCANNED_FORBIDDEN: 'unscanned_selection_forbidden',
  UNSCANNED_REASON_REQUIRED: 'unscanned_reason_required',
  LEFT_BEHIND_REASON_REQUIRED: 'left_behind_reason_required',
  LEFT_BEHIND_UNACKNOWLEDGED: 'post_orders_changed',
} as const;

export type HqDispatchSelectionInput = {
  scanned_order_ids?: unknown;
  manual_order_ids?: unknown;
  unscanned_reason?: unknown;
  left_behind?: unknown;
};

export type HqDispatchSelectionPlan = {
  scannedIds: string[];
  manualIds: string[];
  /** Skansiz tanlanganlar (superadmin, sabab bilan). */
  unscannedIds: string[];
  unscannedReason: string | null;
  /** Pochtada qoladiganlar (tanlanmagan). */
  leftBehindIds: string[];
  leftBehind: {
    reason: PostLeftBehindReason;
    label: string;
    note: string | null;
  } | null;
};

export type HqDispatchSelectionRejection = {
  status: 400 | 403 | 409;
  reason: (typeof HQ_DISPATCH_REJECTIONS)[keyof typeof HQ_DISPATCH_REJECTIONS];
  message: string;
  details: Record<string, unknown>;
};

export type HqDispatchSelectionResult =
  | { ok: true; plan: HqDispatchSelectionPlan }
  | { ok: false; rejection: HqDispatchSelectionRejection };

const MESSAGE_ID_LIMIT = 10;

/** Kanonik id: «064» = «64»; noto'g'ri qiymat — bo'sh satr. */
const canonicalId = (value: unknown): string => {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  if (!/^\d+$/.test(text)) return '';
  const stripped = text.replace(/^0+/, '');
  return stripped === '' ? '' : stripped;
};

const idSet = (value: unknown): Set<string> =>
  new Set(
    (Array.isArray(value) ? (value as unknown[]) : [])
      .map(canonicalId)
      .filter(Boolean),
  );

const cleanText = (value: unknown): string =>
  typeof value === 'string'
    ? value
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, POST_DISPATCH_REASON_MAX_LENGTH)
    : '';

const refs = (ids: readonly string[]): string => {
  const shown = ids.slice(0, MESSAGE_ID_LIMIT).map((id) => formatOrderRef(id));
  const rest = ids.length - MESSAGE_ID_LIMIT;
  return rest > 0 ? `${shown.join(', ')} (+${rest} ta)` : shown.join(', ');
};

export const isPostLeftBehindReason = (
  value: unknown,
): value is PostLeftBehindReason =>
  typeof value === 'string' &&
  (POST_LEFT_BEHIND_REASONS as readonly string[]).includes(value);

/** So'rovchi superadminmi (rol satrlari kichik harfda keladi). */
export const isSuperadminRequester = (roles: unknown): boolean =>
  Array.isArray(roles) &&
  roles.some(
    (role) =>
      String(role ?? '')
        .trim()
        .toLowerCase() === 'superadmin',
  );

/**
 * Tanlov va qoldiqni tekshiradi (hech narsa yozmaydi). `selectedIds` —
 * kanonik, takrorsiz, hammasi shu pochtada (chaqiruvchi avval tekshirgan);
 * `postOrderIds` — pochtadagi o'chirilmagan buyurtmalar.
 */
export function planHqDispatchSelection(args: {
  selectedIds: readonly string[];
  postOrderIds: readonly string[];
  input: HqDispatchSelectionInput | null | undefined;
  isSuperadmin: boolean;
}): HqDispatchSelectionResult {
  const input = args.input ?? {};
  const selected = new Set(args.selectedIds);
  const manual = [...idSet(input.manual_order_ids)].filter((id) =>
    selected.has(id),
  );
  const manualSet = new Set(manual);
  const scanned = [...idSet(input.scanned_order_ids)].filter(
    (id) => selected.has(id) && !manualSet.has(id),
  );
  const scannedSet = new Set(scanned);
  const unscanned = args.selectedIds.filter(
    (id) => !scannedSet.has(id) && !manualSet.has(id),
  );

  let unscannedReason: string | null = null;
  if (unscanned.length) {
    if (!args.isSuperadmin) {
      return {
        ok: false,
        rejection: {
          status: 403,
          reason: HQ_DISPATCH_REJECTIONS.UNSCANNED_FORBIDDEN,
          message:
            `${unscanned.length} ta buyurtma skanerlanmasdan tanlangan: ${refs(unscanned)}. ` +
            "Bosh ofis jo'natishida buyurtma faqat QR skan yoki EL raqamini qo'lda kiritish bilan tanlanadi — sahifani yangilab, posilkalarni skanerlang. Hech narsa jo'natilmadi",
          details: { order_ids: unscanned },
        },
      };
    }
    unscannedReason = cleanText(input.unscanned_reason);
    if (unscannedReason.length < POST_DISPATCH_REASON_MIN_LENGTH) {
      return {
        ok: false,
        rejection: {
          status: 400,
          reason: HQ_DISPATCH_REJECTIONS.UNSCANNED_REASON_REQUIRED,
          message: `${unscanned.length} ta buyurtma skanerlanmasdan tanlangan — jo'natish uchun sababini yozing. Hech narsa jo'natilmadi`,
          details: { order_ids: unscanned },
        },
      };
    }
  }

  const leftBehindIds = Array.from(
    new Set(args.postOrderIds.map(canonicalId).filter(Boolean)),
  ).filter((id) => !selected.has(id));
  let leftBehind: HqDispatchSelectionPlan['leftBehind'] = null;
  if (leftBehindIds.length) {
    const raw =
      input.left_behind && typeof input.left_behind === 'object'
        ? (input.left_behind as Record<string, unknown>)
        : null;
    const acknowledged = idSet(raw?.order_ids);
    const unacknowledged = leftBehindIds.filter((id) => !acknowledged.has(id));
    if (raw && acknowledged.size && unacknowledged.length) {
      return {
        ok: false,
        rejection: {
          status: 409,
          reason: HQ_DISPATCH_REJECTIONS.LEFT_BEHIND_UNACKNOWLEDGED,
          message:
            `Pochtaga yangi buyurtma tushgan: ${refs(unacknowledged)}. ` +
            "Sahifa yangilandi — ularni ham skanerlang yoki sabab bilan qoldiring. Hech narsa jo'natilmadi",
          details: { order_ids: unacknowledged },
        },
      };
    }
    const reason = raw?.reason;
    const note = cleanText(raw?.note);
    const invalid =
      !raw ||
      !acknowledged.size ||
      !isPostLeftBehindReason(reason) ||
      (reason === 'other' && note.length < POST_DISPATCH_REASON_MIN_LENGTH);
    if (invalid) {
      return {
        ok: false,
        rejection: {
          status: 400,
          reason: HQ_DISPATCH_REJECTIONS.LEFT_BEHIND_REASON_REQUIRED,
          message:
            `Pochtada ${leftBehindIds.length} ta buyurtma skanerlanmay qoladi: ${refs(leftBehindIds)}. ` +
            "Ularni skanerlang yoki qoldirish sababini tanlang («Boshqa» — izoh bilan). Hech narsa jo'natilmadi",
          details: { order_ids: leftBehindIds },
        },
      };
    }
    leftBehind = {
      reason,
      label: POST_LEFT_BEHIND_REASON_LABELS[reason],
      note: note || null,
    };
  }

  return {
    ok: true,
    plan: {
      scannedIds: scanned,
      manualIds: manual,
      unscannedIds: unscanned,
      unscannedReason,
      leftBehindIds,
      leftBehind,
    },
  };
}

/**
 * Tarix yozuvi uchun buyruq (`order.post_dispatch.annotate`) — faqat
 * haqiqatda jo'natilgan (skansiz / qo'lda) va pochtada qolgan buyurtmalar.
 * Yozadigan narsa bo'lmasa — `null`.
 */
export function buildPostDispatchAnnotation(args: {
  postId: string;
  plan: HqDispatchSelectionPlan;
  movedIds: readonly string[];
  destination: { kind: 'branch' | 'courier'; id: string };
  requester: { id?: string; roles?: string[] } | undefined;
}): Record<string, unknown> | null {
  const moved = new Set(args.movedIds);
  const unscanned = args.plan.unscannedIds.filter((id) => moved.has(id));
  const manual = args.plan.manualIds.filter((id) => moved.has(id));
  const leftBehind = args.plan.leftBehind ? args.plan.leftBehindIds : [];
  if (!unscanned.length && !manual.length && !leftBehind.length) return null;
  return {
    post_id: args.postId,
    destination: args.destination,
    requester: {
      id: String(args.requester?.id ?? ''),
      roles: args.requester?.roles ?? [],
    },
    ...(unscanned.length
      ? {
          unscanned: {
            order_ids: unscanned,
            reason: args.plan.unscannedReason,
          },
        }
      : {}),
    ...(manual.length ? { manual: { order_ids: manual } } : {}),
    ...(leftBehind.length && args.plan.leftBehind
      ? {
          left_behind: {
            order_ids: leftBehind,
            reason: args.plan.leftBehind.reason,
            note: args.plan.leftBehind.note,
          },
        }
      : {}),
  };
}

/**
 * RMQ xabaridan tanlov maydonlari — HAR DOIM obyekt (maydonlar bo'lmasa ham):
 * xizmat tekshiruvi `undefined` ni «ichki chaqiruv» deb o'tkazib yuboradi,
 * controller esa doim shu funksiyadan o'tkazadi.
 */
export function hqDispatchSelectionOf(data: unknown): HqDispatchSelectionInput {
  const source =
    data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  return {
    scanned_order_ids: source.scanned_order_ids,
    manual_order_ids: source.manual_order_ids,
    unscanned_reason: source.unscanned_reason,
    left_behind: source.left_behind,
  };
}
