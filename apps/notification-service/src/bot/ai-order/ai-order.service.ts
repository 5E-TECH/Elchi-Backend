import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  cabinetBaseUrl,
  cabinetLinks,
  AI_BOT_IMAGE_MAX_BYTES,
  AI_TEXT_MAX_CHARS,
  deterministicUuid,
  escapeTelegramHtml,
  formatOrderNumber,
} from '@app/common';
import {
  TelegramAiDraft,
  TelegramAiDraftInput,
  TelegramAiDraftMeta,
  TelegramAiDraftPart,
  TelegramAiDraftStatus,
} from '../../entities/telegram-ai-draft.entity';
import { BotActionsService } from '../bot-actions.service';
import {
  BotGatewayClient,
  BOT_PASSWORD_CHANGE_TEXT,
  BotPasswordChangeRequiredError,
} from '../bot-gateway.client';
import { BotOutboxService } from '../bot-outbox.service';
import { BotSessionService } from '../bot-session.service';
import { BotTransportService } from '../bot-transport.service';
import type { BotContext } from '../handlers/bot-context';
import type { InlineKeyboardButton } from '../telegram.types';
import {
  AI_ACK_SERVER_ASKED_TEXT,
  AI_EDITS_NOT_APPLIED_TEXT,
  type ConfirmExtra,
  outcomeUnknown,
  AiAckEntry,
  aiBatchCounts,
  aiBatchSummaryText,
  aiOrderCardText,
  aiPreviewCard,
  confirmAttempted,
  confirmSendable,
  editedAfterAttempt,
  markConfirmAttempted,
  AiPreviewOrder,
  ackPromptText,
  ackTargets,
  aiPreviewText,
  isCreatable,
  isFullyAcked,
  toConfirmOrder,
} from './ai-preview';
import {
  AI_SEARCH_BAD_QUERY_TEXT,
  AI_SEARCH_FAILED_TEXT,
  AI_SEARCH_MAX_CHARS,
  AI_SEARCH_MIN_CHARS,
  AI_PICK_PAGE_SIZE,
  AI_SEARCH_PROMPT_TEXT,
  type AiPickSource,
  applyKeepName,
  applyProductPick,
  applySearchResults,
  findItem,
  itemOptions,
  needsPick,
  optionLabel,
  pickEntries,
  pickEntryLabel,
  pickerText,
  productOptions,
  productPageFromSearch,
} from './ai-product-pick';
import {
  AI_DISTRICT_LOAD_FAILED_TEXT,
  AI_DISTRICT_MAX_ENTRIES,
  AI_EDIT_INPUT_TTL_MS,
  AI_EDIT_MAX_ITEMS,
  endsEditInput,
  AI_ADD_MAX_ITEMS,
  type AiEditField,
  applyAddItemPlaceholder,
  applyDeliverToggle,
  applyDistrictPick,
  applyPlacePick,
  applyQtyDelta,
  applyRegionPick,
  applyRemoveItem,
  AI_REGION_LOAD_FAILED_TEXT,
  itemMenuText,
  regionPickerText,
  regionsFromResponse,
  regionsFromStored,
  applyFieldEdit,
  districtCandidates,
  districtPickerText,
  districtsFromResponse,
  editMenuText,
  editPromptText,
  fixHeader,
  fixPromptText,
  priceCheckText,
  priceOkLabel,
  smallPriceToConfirm,
  applyPriceConfirm,
  fixSteps,
  isEditField,
  needsDistrict,
  parseEditValue,
  storedDistrictOptions,
} from './ai-order-edit';
import {
  AI_PLACE_BAD_QUERY_TEXT,
  AI_PLACE_MAX_CHARS,
  AI_PLACE_MIN_CHARS,
  type AiPlaceOption,
  matchPlaces,
  matchRegions,
  placeLabel,
  placeNotFoundText,
  placeOptionsOf,
  placeOptionsText,
  placesFromResponse,
} from './ai-place-pick';
import {
  AI_BALANCE_RETRY_TEXT,
  WALLET_DENY_EMOJI,
  isWalletDenyReason,
  walletInfoOf,
  walletPreviewLine,
} from './ai-wallet-text';
import {
  AI_OPERATOR_NONE_TEXT,
  AI_OPERATOR_PHONE_RETRY_TEXT,
  AI_OPERATOR_REJECTED_LOCKED_TEXT,
  AI_OPERATOR_REJECTED_TEXT,
  AI_RETRY_ALL_HINT_TEXT,
  AI_RETRY_HINT_TEXT,
  canChooseOperator,
  chosenOperatorId,
  isOperatorRejected,
  isPhoneRetry,
  isRetryableResult,
  metaOf,
  needsProfilePhone,
  operatorButtonLabel,
  operatorPhoneOf,
  operatorPickerText,
  operatorsFromResponse,
  profileOf,
  storedOperators,
  userReason,
} from './ai-order-operator';

export const AI_ORDER_ACTIONS = {
  confirm: 'ai.ok',
  /** AI ack: «Baribir yaratamanmi?» → «✅ Ha, yaratish». */
  ack: 'ai.ack',
  /** AI ack: «↩️ Yo‘q, orqaga» — preview'ga qaytadi, hech narsa yaratilmaydi. */
  back: 'ai.back',
  /** «✏️ Tuzatish» — tuzatish menyusi (bir nechta buyurtmada — avval tanlash). */
  fix: 'ai.fix',
  cancel: 'ai.no',
  retry: 'ai.retry',
  /** Katalogda topilmagan mahsulot: tanlash oynasini ochish. */
  item: 'ai.item',
  /** Tanlash oynasi: nomzod / qidiruv natijasini tanlash. */
  pick: 'ai.pick',
  /** Tanlash oynasi: «🔎 Qidirish» — keyingi matn qidiruv so'rovi. */
  find: 'ai.find',
  /** Tanlash oynasi: «📝 Nomi bilan qoldirish». */
  keep: 'ai.keep',
  /** Tuzatish: shu buyurtmaning maydonlar menyusi. */
  edit: 'ai.edit',
  /** Tuzatish: maydon tanlandi — keyingi matn yangi qiymat. */
  field: 'ai.field',
  /** Tuman tanlash oynasi (nomzodlar yoki viloyat tumanlari). */
  district: 'ai.dist',
  /** Tuman tanlandi. */
  districtPick: 'ai.dpick',
  /** «🎧 Operator» tanlash oynasi (faqat market). */
  operator: 'ai.op',
  /** Operator tanlandi (`{k, oid}`) yoki «Tanlamaslik» (`{k: -1}`). */
  operatorPick: 'ai.opick',
  /** Tuzatish: yetkazish turi uyga ↔ markazga (`{o}`). */
  deliver: 'ai.dlv',
  /** Tuzatish: viloyatlar ro'yxati (`{o}`). */
  region: 'ai.reg',
  /** Viloyat tanlandi (`{o, k, rid}`) — keyin shu viloyat tumanlari. */
  regionPick: 'ai.rpick',
  /** Mahsulot qatori menyusi: soni ±, almashtirish, o'chirish (`{o, i}`). */
  itemMenu: 'ai.imenu',
  /** Soni ±1 (`{o, i, d}`). */
  qty: 'ai.qty',
  /** Mahsulot qatorini o'chirish (`{o, i}`). */
  removeItem: 'ai.irm',
  /** «➕ Mahsulot qo'shish» (`{o}`). */
  addItem: 'ai.iadd',
  /** Qidiruv / katalog sahifasi (`{o, i, p}`). */
  page: 'ai.pg',
  /** «📚 Katalog» — butun katalog, 1-sahifa (`{o, i}`). */
  catalog: 'ai.cat',
  /** «🛠» usta: «⏭ Keyingi buyurtma» — shu buyurtmani o'tkazib yuborish (`{o}`). */
  fixNext: 'ai.fxn',
  /** «🛠» usta: «📋 Boshqa tuzatish» — buyurtma tanlash / maydonlar menyusi. */
  fixAll: 'ai.fxa',
  /** Tuman nomi yozildi — topilgan nomzodlardan biri (`{o, k, did}`). */
  placePick: 'ai.ppick',
  priceOk: 'ai.pok',
  /** Xulosa: «✅ Hammasini yaratish» — guruhdagi hamma tayyor kartalar. */
  confirmAll: 'ai.all',
  /** Xulosa: «❌ Hammasini bekor qilish» — guruhdagi ochiq kartalar. */
  cancelAll: 'ai.xall',
} as const;

/**
 * Kartalar guruhi (ega 2026-12-09): yangi tahlil kartalari shu chatdagi
 * oxirgi ochiq guruhga qo'shiladi (xulosa pastga ko'chadi), agar u shu
 * vaqt ichida o'zgargan bo'lsa; aks holda yangi guruh.
 */
const AI_BATCH_JOIN_MS = 30 * 60_000;
/** Xulosa hisobidagi kartalar chegarasi. */
const AI_BATCH_MAX_CARDS = 100;

/** Hamma tumanlar (`GET /district`) keshi — geografik ro'yxat, PII yo'q. */
const AI_PLACES_TTL_MS = 10 * 60_000;

/**
 * «🛠» tuzatish ustasi rejimi: `{}` — tugma payload'idagi `w: 1` dan
 * (davomi), `done` — hozirgina tayyor bo'lgan buyurtma (sarlavhada «✅»).
 * `null` — oddiy (ustasiz) tuzatish: tanlovdan keyin karta qayta.
 */
export type AiFixMode = { done?: number } | null;

/** Tugma payload'i → usta rejimi (`w: 1`). */
export const fixModeOf = (
  payload: Record<string, unknown> | null | undefined,
): AiFixMode => (payload?.w === 1 ? {} : null);

/**
 * Operator matn kiritishini kutish (`telegram_sessions.state.ai_input`):
 * faqat id/indekslar va maydon kaliti (PII yo'q). Shundan eski kutish
 * e'tiborsiz.
 */
export const AI_INPUT_TTL_MS = 15 * 60_000;

interface AiInputState {
  draft_id: string;
  /**
   * `search` — mahsulot qidiruvi; `edit` — maydonning yangi qiymati;
   * `place` — tuman nomi (tuman / viloyat oynasi ochiq).
   */
  kind: 'search' | 'edit' | 'place';
  o: number;
  /** Item o'rni (search / qty); boshqa maydonlarda -1. */
  i: number;
  /** `edit` da maydon. */
  f?: AiEditField;
  /** «🛠» usta rejimi: qiymat saqlangach keyingi bo'shliq so'raladi. */
  w?: boolean;
  at: number;
}

const inputStateOf = (value: unknown): AiInputState | null => {
  const v = value as Partial<AiInputState> | null;
  if (
    !v ||
    typeof v.draft_id !== 'string' ||
    (v.kind !== 'search' &&
      v.kind !== 'place' &&
      !(v.kind === 'edit' && isEditField(v.f))) ||
    !Number.isInteger(v.o) ||
    !Number.isInteger(v.i) ||
    typeof v.at !== 'number'
  ) {
    return null;
  }
  return v as AiInputState;
};

/**
 * Qidiruv kutilayotganda yangi buyurtma matni: ko'p qatorli yoki harf VA
 * 7+ raqam (ism + telefon). Shtrix-kod (8–14 raqam) va Elchi kodi
 * (`ELC-P-<n>`) — qidiruv so'rovi (pullik ai-parse emas).
 */
export function endsSearch(text: string): boolean {
  const trimmed = text.trim();
  if (/^(?:\d{8,14}|ELC-P-\d+)$/i.test(trimmed)) return false;
  return (
    /\n/.test(trimmed) ||
    (/\p{L}/u.test(trimmed) && (trimmed.match(/\d/g) ?? []).length >= 7)
  );
}

/** Kutish turi bo'yicha: matn yangi buyurtma bo'lsa kutish tugaydi. */
const endsInput = (input: AiInputState, text: string): boolean =>
  input.kind === 'edit'
    ? endsEditInput(input.f!, text)
    : input.kind === 'place'
      ? // Tuman nomi — manzil qoidasi (ko'p qator / telefon — yangi buyurtma).
        endsEditInput('address', text)
      : endsSearch(text);

/** Chatda saqlanadigan vaqtinchalik izohlar soni (eskisi o'chirilmay qoladi). */
const AI_NOTES_MAX = 10;
/** Sessiyadagi izoh id'lari (`ai_notes`) — faqat musbat butun sonlar. */
const notesOf = (value: unknown): number[] =>
  Array.isArray(value)
    ? value.filter((id): id is number => Number.isInteger(id) && id > 0)
    : [];

/** Kutish muddati: qidiruv 15 daqiqa, maydon qiymati / tuman nomi 5 daqiqa. */
const inputTtl = (input: AiInputState): number =>
  input.kind === 'search' ? AI_INPUT_TTL_MS : AI_EDIT_INPUT_TTL_MS;

export const AI_WORKING_TEXT = '⏳ AI buyurtmani o‘qiyapti… (1 daqiqagacha)';
export const AI_EXPIRED_TEXT =
  '⏳ Bu ro‘yxat eskirgan — matnni qayta yuboring.';
export const AI_EMPTY_TEXT =
  '🤷 Matndan buyurtma topilmadi — mijoz ismi, telefoni, manzili, mahsulot va narxini yozib yuboring.';
export const AI_NETWORK_TEXT =
  '❌ AI bilan aloqa bo‘lmadi. Matningiz saqlangan — «🔁 Qayta urinish» ni bosing.';
export const AI_CANCELLED_TEXT = '❌ Bekor qilindi — hech narsa yaratilmadi.';
/** Bekor, lekin avval yuborilgan buyurtma bor (qisman / noma'lum natija). */
export const AI_CANCELLED_PARTIAL_TEXT =
  '❌ Qoralama yopildi. ⚠️ Yuborilgan buyurtmalarning bir qismi yaratilgan bo‘lishi mumkin — «Yangi buyurtmalar»ni tekshiring, matnni qayta yubormang.';
/** Tuzatish: bir nechta buyurtma — qaysi biri. */
export const AI_EDIT_CHOOSE_TEXT =
  '✏️ Qaysi buyurtmani tuzatamiz? (Boshqa o‘zgarishlar — matnni tuzatib qayta yuboring yoki kabinetda yarating.)';
export const AI_CREATING_TEXT = '⏳ Buyurtmalar yaratilmoqda…';
export const AI_ALREADY_CREATED_TEXT = 'ℹ️ Bu ro‘yxat allaqachon yaratilgan.';
export const AI_CONFIRM_FAILED_TEXT =
  '❌ Javob olinmadi — «✅ Yaratish» ni qayta bosing (takroriy buyurtma yaratilmaydi).';
/** (AI ack S3) 503 `AI_CHECKS_UNAVAILABLE` — hech narsa yaratilmadi. */
export const AI_CHECKS_RETRY_TEXT =
  '⏳ AI tekshiruvlari hozircha tayyor emas — birozdan so‘ng qayta urinib ko‘ring («✅ Yaratish»). Hech narsa yaratilmadi.';
/** (AI ack S3) 400 `AI_DRAFT_*` — server AI natijasini topmadi. */
export const AI_DRAFT_GONE_TEXT =
  '❌ AI natijasi topilmadi — matnni qayta yuboring yoki buyurtmani kabinetda yarating. Hech narsa yaratilmadi.';
/** (AI ack B3) Tasdiqlanmagan ogohlantirishli buyurtma yuborilmadi. */
export const AI_UNACKED_SKIPPED_TEXT =
  'AI ogohlantirishi tasdiqlanmagan — kabinetda yarating';

/** (BOT-3b) `AI_STALE_AFTER_MS` (4 daqiqa) dan eski `parsing` — ishchi yiqilgan / qotgan. */
export const AI_STALE_TEXT =
  '⏳ AI javobi kechikdi. Matningiz saqlangan — «🔁 Qayta urinish» ni bosing.';

/**
 * (BOT-3b) Shundan eski (ishchi olgan) `parsing` / `creating` — qotgan,
 * tiklanadi. Eng yomon budjetdan (getFile + 429 kutish + yuklab olish +
 * token + ai-parse 95 s ≈ 3 daqiqa) katta; baribir kech natija da'vo tokeni
 * bilan tashlanadi.
 */
export const AI_STALE_AFTER_MS = 4 * 60_000;
/** Takroriy matn oynasi: shundan yangi ayni matn AI ga qayta yuborilmaydi. */
export const AI_DUPLICATE_WINDOW_MS = 10 * 60_000;
export const AI_DUPLICATE_TEXT =
  '♻️ Bu matn yaqinda tahlil qilingan — natija pastda (AI qayta chaqirilmadi).';
export const AI_DUPLICATE_PARSING_TEXT =
  '⏳ Bu matn hozir tahlil qilinmoqda — natijani kuting.';
/** Yangi qoralamani zaxira tick shuncha kutadi (start «⏳» message_id ni yozsin). */
const AI_TICK_MIN_AGE_MS = 5_000;

/**
 * Ketma-ket xabarlarni BITTA qoralamaga yig'ish (ega 2026-12-07: «forward
 * qilsa ham, bitta matnda yozsa ham bot tushunsin»). Bir nechta xabar forward
 * qilinsa yoki albom tashlansa Telegram har birini alohida update qilib
 * yuboradi — avval har xabar alohida tahlil qilinardi (telefoni yo'q qismi
 * «📝 Buyurtma yaratish…» ko'rsatmasini olardi, buyurtma bo'linib ketardi).
 * Endi oxirgi xabardan keyin shuncha jimlik bo'lsa hammasi birga AI'ga
 * ketadi (bitta AI chaqiruvi). `BOT_AI_COLLECT_MS` (0 — o'chiq).
 */
export const AI_COLLECT_DEFAULT_MS = 2_500;
/** Zaxira tick (5 s jimlik) undan oldin olmasin. */
const AI_COLLECT_MAX_MS = 4_000;
/** Yig'ish shundan uzoq ochiq turmaydi (to'xtovsiz oqim — yangi qoralama). */
const AI_COLLECT_MAX_AGE_MS = 60_000;
/** Bitta yig'ishdagi rasmlar (Telegram albomi ≤ 10). */
export const AI_COLLECT_MAX_FILES = 10;
/** Bitta yig'ishdagi xabarlar. */
export const AI_COLLECT_MAX_PARTS = 50;
export const aiCollectedText = (parts: number) =>
  `⏳ ${parts} ta xabar birga o‘qilyapti… (1 daqiqagacha)`;

/** Buyurtma matni emas (salomlashish va h.k.) — telefon raqami kabi 7+ raqam yo'q. */
export const looksLikeOrder = (text: string) =>
  (text.match(/\d/g) ?? []).length >= 7;

/**
 * Matnda telefon raqami bor: ajratgichli raqamlar bo'lagi 9 ta raqam
 * (90 123 45 67) yoki 998 bilan 12 ta. Narx («1 500 000») — telefon emas.
 * Telefonli har xabar — alohida buyurtma, alohida tahlil (Beepost kabi).
 */
export const hasPhoneNumber = (text: string): boolean =>
  (text.match(/\+?\d[\d\s\-()]{6,20}\d/g) ?? []).some((chunk) => {
    const digits = chunk.replace(/\D/g, '');
    return (
      digits.length === 9 || (digits.length === 12 && digits.startsWith('998'))
    );
  });

export const AI_HINT_TEXT =
  '📝 Buyurtma yaratish: mijoz ismi, telefoni, manzili, mahsulot va narxini yuboring — bitta xabarda yoki ketma-ket bir nechta xabarda (forward ham bo‘ladi), yoki rasm tashlang. Buyruqlar: /status <id>, /balans, /ai, /help.';

/** Yig'ilgan qismlar Telegram tartibida (message_id, keyin update_id). */
export const collectedText = (parts: TelegramAiDraftPart[]): string =>
  [...parts]
    .sort((a, b) => a.m - b.m || a.u - b.u)
    .map((part) => part.t)
    .filter(Boolean)
    .join('\n\n');
/** (BOT-3b) Bir replikada bir vaqtda ishlanadigan AI qoralamalar. */
export const AI_WORKER_PARALLEL = 5;

const PARSE_TIMEOUT_MS = 95_000;
const CONFIRM_TIMEOUT_MS = 90_000;
/** Server sababi: qayta urinish ma'noli (aks holda — kabinet). */
const RETRYABLE_REASONS = new Set(['network', 'ai_error']);
/**
 * `preview` ga faqat shu holatlardan o'tiladi: yakunlangan (`created`,
 * `cancelled`, …) qoralama HECH QACHON qaytmaydi — masalan natija xabari
 * yuborilmay qolsa (show xatosi) buyurtma allaqachon yaratilgan.
 */
/**
 * ai-confirm natija kodlari (gateway `AiConfirmFailureCode`), ular bo'lsa
 * buyurtma ANIQ yaratilmagan. Ro'yxatda YO'Q kodlar (`timeout_unknown`,
 * `duplicate_in_progress`, kelajakdagi / noma'lum kod) yoki natija yo'q —
 * NOMA'LUM: buyurtma belgilanadi, botda tuzatish yopiladi.
 */
const NOT_CREATED_CODES: ReadonlySet<string> = new Set([
  // AI hamyon (ega 2026-12-06): balans yetmadi / AI o'chiq / qarz chegarasi.
  'ai_balance_insufficient',
  'ai_disabled',
  'ai_debt_limit',
  'validation_unavailable',
  'not_started',
  'create_failed',
  'intake_closed',
  'duplicate_in_batch',
  'duplicate_recent',
  'district_not_found',
  'district_mismatch',
  'product_not_found',
  'product_foreign',
]);

const PREVIEW_FROM_STATUSES: TelegramAiDraftStatus[] = [
  'parsing',
  'creating',
  'preview',
];

const str = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

/** Karta chiqqan tahlildagi buyurtmalar soni («2/3»); bilinmasa 1. */
const cardTotalOf = (draft: TelegramAiDraft): number => {
  const of = Math.trunc(Number(metaOf(draft.input).of));
  return Number.isFinite(of) && of > 1 ? of : 1;
};

/** Karta boshqa kartaning guruhiga qo'shilgan (guruhda yolg'iz emas). */
const inForeignBatch = (draft: TelegramAiDraft): boolean => {
  const batch = metaOf(draft.input).batch;
  return Boolean(batch && batch !== draft.id);
};

const isUniqueViolation = (error: unknown): boolean => {
  const e = error as { code?: string; driverError?: { code?: string } };
  return e?.code === '23505' || e?.driverError?.code === '23505';
};

const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) return [];
  return (Array.isArray(result[0]) ? result[0] : result) as T[];
};

/** EL-<id+100000> — mijozga ko'rinadigan raqam (order-service bilan bir xil). */
const orderNumber = (id: unknown) => formatOrderNumber(id) ?? `#${str(id)}`;

interface ParseData {
  ok?: boolean;
  orders?: AiPreviewOrder[];
  draft_id?: string;
  reason?: string;
  message?: string;
  /** AI hamyon holati (`AI_BILLING_ENABLED=true`, market/operator). */
  wallet?: unknown;
}

/** (AI ack) ai-confirm xato tanasi (gateway filtri — `code` + ro'yxatlar). */
interface ConfirmErrorBody {
  message?: unknown;
  code?: unknown;
  orders?: unknown;
}

/** «✅ Ha, yaratish» payload'idagi `acks` — faqat to'g'ri shakldagi yozuvlar. */
const ackEntriesOf = (value: unknown): AiAckEntry[] | null => {
  if (!Array.isArray(value)) return null;
  return value.flatMap((entry: unknown) => {
    const e = entry as { index?: unknown; codes?: unknown } | null;
    if (!e || !Number.isInteger(e.index) || !Array.isArray(e.codes)) return [];
    return [
      {
        index: e.index as number,
        codes: e.codes.filter((c): c is string => typeof c === 'string'),
      },
    ];
  });
};

interface ConfirmResult {
  index: number;
  ok: boolean;
  order_id?: string;
  /** Xato kodi (`create_failed`, `validation_unavailable`, …). */
  code?: string;
  reason?: string;
  /** #722: mashina o'qiydigan sabab (`ORDER_CREATE_ERROR_CODES`, ok:false). */
  reason_code?: string;
  idempotent_replay?: boolean;
  /** Ega 2026-12-09: buyurtma market guruhida tasdiqni kutadi (`created`). */
  awaiting_market_confirm?: boolean;
}

/** Ega 2026-12-09: yaratilgan, lekin market guruhida tasdiq kutayotgan buyurtma. */
export const AI_GROUP_CONFIRM_LINE =
  '📨 Market guruhiga tasdiqlash uchun yuborildi — tasdiqlanmaguncha Elchi qabul qilmaydi.';

/**
 * (e7KhaeOO) Bot — AI buyurtma oqimining faqat CHAQIRUVCHISI (transport + UX):
 * ekstraksiya botda YOZILMAYDI. Mavjud endpointlar operatorning O'Z JWT'si
 * bilan: `POST /orders/ai-parse` (preview, hech narsa yaratmaydi) va
 * `POST /orders/ai-confirm` (yaratish: server qayta tekshiradi, market_id
 * operatorning `user.market_id` sidan, dublikat — `ai:<market>:<draft>:<index>`).
 *
 * Qoralama DB'da (`telegram_ai_drafts`) — restartdan keyin tugma ishlaydi.
 * "✅ Yaratish" ikki marta bosilsa: `preview → creating` shartli UPDATE —
 * faqat bittasi o'tadi (server dedupe — ikkinchi qatlam). Xato xabarlari
 * serverniki (`message`), bot o'zi AI matni yasamaydi.
 */
/*
 * (BOT-3b) AI FONDA. Avval ai-parse (95 s gacha) va ai-confirm (90 s gacha)
 * bot update'i ichida — chat qulfi va RMQ xabari ostida — bajarilardi:
 * ack ish oxirida bo'lgani uchun AI to'lqinida kuryer tugmalari ham
 * kutardi, xato bo'lsa router update'ni QAYTA ishlab AI'ni ikki marta
 * chaqirardi. Endi update «⏳» xabari bilan darhol tugaydi; qoralamani
 * fondagi ishchi oladi (`worker_at`), QAYTA URINMAYDI (xato — «🔁 Qayta
 * urinish» tugmasi). Qoralama id'si update'dan deterministik — takror
 * update ikkinchi qoralama ochmaydi. `AI_STALE_AFTER_MS` (4 daqiqa) dan eski
 * `parsing` / `creating` (ishchi yiqilgan) tiklanadi.
 */
@Injectable()
export class AiOrderService implements OnModuleDestroy {
  private readonly logger = new Logger(AiOrderService.name);
  private readonly inflight = new Set<Promise<void>>();
  /** Shu replikada `created` ni yozgan (yoki yozishda yiqilgan) ishlar. */
  private readonly finishingCreated = new WeakSet<TelegramAiDraft>();
  /** Yig'ilayotgan qoralamalar: jimlik taymeri (yangi xabar — qayta boshlanadi). */
  private readonly collectTimers = new Map<
    string,
    { promise: Promise<void>; cancel: () => void }
  >();
  private collectWindowMs: number | null = null;
  /**
   * Kartalarni chiqarish chat bo'yicha ketma-ket (shu replikada): parallel
   * tahlillar bitta guruhga qo'shilsin, xulosa ikki marta chiqmasin.
   */
  private readonly publishing = new Map<string, Promise<void>>();
  /** Hamma tumanlar (yozib tanlash uchun), `AI_PLACES_TTL_MS` keshlanadi. */
  private placesCache: { at: number; places: AiPlaceOption[] } | null = null;
  private ticking = false;
  private stopped = false;

  constructor(
    @InjectRepository(TelegramAiDraft)
    private readonly drafts: Repository<TelegramAiDraft>,
    private readonly gateway: BotGatewayClient,
    private readonly actions: BotActionsService,
    private readonly transport: BotTransportService,
    private readonly config: ConfigService,
    private readonly outbox: BotOutboxService,
    // Ixtiyoriy: matn kiritishini kutish (🔎 Qidirish). Eski spec'lar usiz quradi.
    @Optional() private readonly sessions?: BotSessionService,
  ) {}

  onModuleDestroy() {
    this.stopped = true;
    // Yig'ilayotgan qoralamalar DB'da qoladi — zaxira tick (boshqa replika
    // yoki restartdan keyin) jimlikdan so'ng oladi.
    for (const pending of this.collectTimers.values()) pending.cancel();
    this.collectTimers.clear();
  }

  /** Fondagi ishlar (va yig'ish taymerlari) tugashini kutadi (testlar va shutdown uchun). */
  async idle(): Promise<void> {
    while (this.inflight.size || this.collectTimers.size) {
      await Promise.allSettled([
        ...this.inflight,
        ...[...this.collectTimers.values()].map((pending) => pending.promise),
      ]);
    }
  }

  /** Yig'ish oynasi (ms): `BOT_AI_COLLECT_MS`, sukut 2 500; 0 — o'chiq. */
  get collectMs(): number {
    if (this.collectWindowMs === null) {
      const raw = this.config.get<string | number>('BOT_AI_COLLECT_MS');
      const value =
        raw === undefined || raw === null || String(raw).trim() === ''
          ? AI_COLLECT_DEFAULT_MS
          : Number(raw);
      this.collectWindowMs = Number.isFinite(value)
        ? Math.min(Math.max(Math.trunc(value), 0), AI_COLLECT_MAX_MS)
        : AI_COLLECT_DEFAULT_MS;
    }
    return this.collectWindowMs;
  }

  /**
   * Har buyurtma alohida karta (ega 2026-12-09). `BOT_AI_ORDER_CARDS=0` —
   * eski ko'rinish (bitta ro'yxat, telefonli xabarlar ham bitta tahlilda).
   */
  get orderCards(): boolean {
    const raw = this.config.get<string | number | boolean>(
      'BOT_AI_ORDER_CARDS',
    );
    return !/^(0|false|off|no)$/i.test(String(raw ?? '').trim());
  }

  /**
   * Ega 2026-12-09 (BeePost kabi): market bot guruhi ulangan bo'lsa —
   * buyurtmalar guruhda tasdiqlanguncha `created` (Elchi xodimlari
   * ko'rmaydi). Kill switch: `BOT_AI_GROUP_CONFIRM=0`. Xato — tasdiqsiz
   * (avvalgidek darhol Elchi qabuliga).
   */
  private async awaitsGroupConfirm(ctx: BotContext): Promise<boolean> {
    const raw = this.config.get<string | number | boolean>(
      'BOT_AI_GROUP_CONFIRM',
    );
    if (/^(0|false|off|no)$/i.test(String(raw ?? '').trim())) return false;
    const actor = await Promise.resolve(ctx.actor?.()).catch(() => null);
    const marketId =
      actor?.role === 'market'
        ? str(actor.user_id)
        : actor?.role === 'market_operator'
          ? str(actor.market_id)
          : '';
    if (!/^\d{1,20}$/.test(marketId)) return false;
    try {
      const rows = rowsOf<{ found: number }>(
        await this.drafts.query(
          `SELECT 1 AS "found"
             FROM "notification_schema"."telegram_chats"
            WHERE "owner_type" = 'market' AND "owner_id" = $1
              AND "scope" = 'create' AND "is_active" = true
              AND "chat_type" IN ('group', 'channel')
            LIMIT 1`,
          [marketId],
        ),
      );
      return rows.length > 0;
    } catch (error) {
      this.logger.warn(
        `market ${marketId} guruhi o'qilmadi — tasdiqsiz yaratiladi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  get cabinetUrl(): string {
    return cabinetBaseUrl(this.config.get<string>('ELCHI_CABINET_URL'));
  }

  cabinetCreateButton(): InlineKeyboardButton {
    return {
      text: '🌐 Kabinetda yaratish',
      // (PIJN1lGp) «Buyurtma yaratish» sahifasi (avvalgi yo'l mavjud emas edi).
      url: cabinetLinks(this.cabinetUrl).orderCreate(),
    };
  }

  /**
   * Yangi qoralama: "⏳" xabari, keyin FONDA ai-parse → preview (yoki xato).
   * Id update'dan deterministik: router update'ni qayta ishlasa ham ikkinchi
   * qoralama (va ikkinchi AI chaqiruvi) bo'lmaydi.
   */
  async start(
    ctx: BotContext,
    actorUserId: string,
    input: TelegramAiDraftInput,
    /** Aktor roli — «🎧 Operator» tanlovi faqat market uchun. */
    role?: string,
    options: {
      /**
       * `false` — buyurtmaga o'xshamagan matn (telefonsiz qism): yig'ishga
       * jim qo'shiladi, «⏳» chiqmaydi; yig'ilgan matnda ham telefon
       * bo'lmasa AI chaqirilmaydi, ko'rsatma beriladi.
       */
      strong?: boolean;
    } = {},
  ): Promise<void> {
    const strong = options.strong !== false;
    const collect = this.collectMs > 0;
    const part: TelegramAiDraftPart = {
      u: Number(ctx.update?.update_id) || 0,
      m: Number(ctx.update?.message?.message_id) || 0,
      t: str(input.text).trim(),
      ...(hasPhoneNumber(str(input.text)) ? { p: 1 as const } : {}),
    };
    // Forward / albom / bo'lib yuborilgan buyurtma: hali AI'ga ketmagan
    // ochiq qoralamaga qo'shiladi (bitta tahlil, bitta karta).
    if (
      collect &&
      (await this.appendToOpen(ctx, actorUserId, input, part, strong))
    ) {
      return;
    }
    // Takroriy matn: shu chatda 10 daqiqa ichida AYNAN shu matn tahlil
    // qilingan / qilinmoqda — AI qayta chaqirilmaydi (pul va vaqt), natija
    // pastga qayta chiqadi.
    if (strong && (await this.reuseRecentDraft(ctx, actorUserId, input))) {
      return;
    }
    const meta: TelegramAiDraftMeta = {
      ...(role ? { role } : {}),
      ...(collect ? { collecting: true, parts: [part] } : {}),
    };
    const draft: Partial<TelegramAiDraft> = {
      id: deterministicUuid(
        `telegram-ai-draft:${ctx.chatId}:${str(ctx.update?.update_id)}`,
      ),
      chat_id: ctx.chatId,
      actor_user_id: actorUserId,
      status: 'parsing',
      input: { ...input, ...(Object.keys(meta).length ? { meta } : {}) },
    };
    try {
      await this.drafts.insert(draft as never);
    } catch (error) {
      if (isUniqueViolation(error)) return;
      throw error;
    }
    if (strong) await this.replyWorking(ctx, draft);
    if (collect) this.scheduleCollect(String(draft.id));
    else this.schedule(String(draft.id), 'parsing');
  }

  /** «⏳ AI buyurtmani o'qiyapti…» va uning message_id si (natija shu xabarga). */
  private async replyWorking(
    ctx: BotContext,
    draft: Partial<TelegramAiDraft>,
  ): Promise<void> {
    const working = await ctx.reply(AI_WORKING_TEXT);
    const messageId = working.result?.message_id;
    if (messageId) {
      draft.message_id = String(messageId);
      await this.drafts.update(
        { id: draft.id },
        { message_id: String(messageId) },
      );
    }
  }

  /**
   * Shu chat + aktorning hali ishchi olmagan, yig'ilayotgan qoralamasiga
   * xabarni qo'shadi. `true` — qo'shildi (yoki takror update / ayni matn —
   * jim o'tkazildi). Chegaradan oshsa (matn, rasm, xabar soni, yosh) yoki
   * ishchi allaqachon olgan bo'lsa — `false`, yangi qoralama ochiladi.
   * Bitta chatning update'lari ChatSequencer'da ketma-ket; ishchi bilan
   * poyga — shartli UPDATE (`worker_at IS NULL`, qismlar soni).
   */
  private async appendToOpen(
    ctx: BotContext,
    actorUserId: string,
    input: TelegramAiDraftInput,
    part: TelegramAiDraftPart,
    strong: boolean,
  ): Promise<boolean> {
    let open: TelegramAiDraft | null;
    try {
      open =
        rowsOf<TelegramAiDraft>(
          await this.drafts.query(
            `SELECT * FROM "notification_schema"."telegram_ai_drafts"
              WHERE "chat_id" = $1 AND "actor_user_id" = $2
                AND "status" = 'parsing' AND "worker_at" IS NULL
                AND "expires_at" > now()
                AND ("input"->'meta'->>'collecting') = 'true'
                AND "created_at" > now() - ($3::int * interval '1 millisecond')
              ORDER BY "created_at" DESC
              LIMIT 1`,
            [ctx.chatId, actorUserId, AI_COLLECT_MAX_AGE_MS],
          ),
        )[0] ?? null;
    } catch (error) {
      this.logger.warn(
        `ai draft: yig'ish qoralamasi o'qilmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    if (!open) return false;
    const current: TelegramAiDraftInput = open.input ?? {};
    const meta: TelegramAiDraftMeta = current.meta ?? {};
    const parts = Array.isArray(meta.parts) ? meta.parts : [];
    const newFiles = input.files ?? [];
    // Router update'ni qayta ishladi — ikkinchi marta qo'shilmaydi.
    if (part.u && parts.some((p) => p.u === part.u)) return true;
    // Ayni matn ikki marta (qayta yuborish / ikki marta forward) — bitta.
    if (!newFiles.length && part.t && parts.some((p) => p.t === part.t)) {
      return true;
    }
    // Telefonli ikkinchi xabar — boshqa buyurtma (ega 2026-12-09, Beepost
    // kabi): o'z qoralamasi, o'z tahlili va kartasi. Telefonsiz bo'lak
    // (manzil, mahsulot) va rasmlar ochiq qoralamaga qo'shilaveradi.
    if (this.orderCards && part.p && parts.some((p) => p.p)) return false;
    const files = [...(current.files ?? []), ...newFiles];
    const nextParts = [...parts, part];
    const text = collectedText(nextParts);
    if (
      files.length > AI_COLLECT_MAX_FILES ||
      nextParts.length > AI_COLLECT_MAX_PARTS ||
      text.length > AI_TEXT_MAX_CHARS
    ) {
      return false;
    }
    const nextInput: TelegramAiDraftInput = {
      ...current,
      ...(text ? { text } : {}),
      ...(files.length ? { files } : {}),
      meta: { ...meta, parts: nextParts },
    };
    let appended: unknown[];
    try {
      appended = rowsOf(
        await this.drafts.query(
          `UPDATE "notification_schema"."telegram_ai_drafts"
              SET "input" = $2::jsonb, "updated_at" = now()
            WHERE "id" = $1 AND "status" = 'parsing' AND "worker_at" IS NULL
              AND "expires_at" > now()
              AND ("input"->'meta'->>'collecting') = 'true'
              AND jsonb_array_length(COALESCE("input"->'meta'->'parts', '[]'::jsonb)) = $3
          RETURNING "id"`,
          [open.id, JSON.stringify(nextInput), parts.length],
        ),
      );
    } catch (error) {
      this.logger.warn(
        `ai draft ${open.id}: xabar qo'shilmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    if (!appended.length) return false;
    // Avval faqat telefonsiz qism kelgan (jim) — endi buyurtma ko'rindi.
    if (strong && !open.message_id) await this.replyWorking(ctx, open);
    this.scheduleCollect(open.id);
    return true;
  }

  /**
   * Yig'ish taymeri: oxirgi xabardan `collectMs` jimlikdan keyin ishchi
   * oladi. Yangi xabar qo'shilsa taymer qaytadan boshlanadi. Boshqa
   * replikada qo'shilgan bo'lsa da'vo jimlik sharti bilan rad etiladi —
   * o'sha replikaning o'z taymeri (yoki zaxira tick) oladi.
   */
  private scheduleCollect(draftId: string): void {
    if (this.stopped) return;
    this.collectTimers.get(draftId)?.cancel();
    let done: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      done = resolve;
    });
    const window = this.collectMs;
    const timer = setTimeout(() => {
      if (this.collectTimers.get(draftId)?.promise === promise) {
        this.collectTimers.delete(draftId);
      }
      this.schedule(draftId, 'parsing', window);
      done();
    }, window);
    timer.unref?.();
    this.collectTimers.set(draftId, {
      promise,
      cancel: () => {
        clearTimeout(timer);
        done();
      },
    });
  }

  /**
   * Faqat matnli kirish (rasm emas): shu chat + aktor, oxirgi
   * `AI_DUPLICATE_WINDOW_MS` ichida ayni matn — `parsing` bo'lsa kutish
   * xabari, `preview` bo'lsa karta yangi xabar bo'lib qayta. `true` —
   * javob berildi, yangi qoralama ochilmaydi.
   */
  private async reuseRecentDraft(
    ctx: BotContext,
    actorUserId: string,
    input: TelegramAiDraftInput,
  ): Promise<boolean> {
    const text = str(input.text).trim();
    if (!text || (input.files ?? []).length) return false;
    let recent: TelegramAiDraft | null;
    try {
      recent =
        rowsOf<TelegramAiDraft>(
          await this.drafts.query(
            `SELECT * FROM "notification_schema"."telegram_ai_drafts"
            WHERE "chat_id" = $1 AND "actor_user_id" = $2
              AND "status" IN ('parsing', 'preview')
              AND "expires_at" > now()
              AND "created_at" > now() - ($3::int * interval '1 millisecond')
              AND jsonb_array_length(COALESCE("input"->'files', '[]'::jsonb)) = 0
              AND btrim("input"->>'text') = $4
            ORDER BY "created_at" DESC
            LIMIT 1`,
            [ctx.chatId, actorUserId, AI_DUPLICATE_WINDOW_MS, text],
          ),
        )[0] ?? null;
    } catch (error) {
      this.logger.warn(
        `ai draft: takror tekshiruvi ishlamadi — ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
    if (!recent) return false;
    if (recent.status === 'parsing') {
      await ctx.reply(AI_DUPLICATE_PARSING_TEXT);
      return true;
    }
    await ctx.reply(AI_DUPLICATE_TEXT);
    // Bir nechta buyurtmali tahlil — uning hamma ochiq kartalari pastga.
    const siblings: TelegramAiDraft[] = [];
    for (const id of (metaOf(recent.input).cards ?? []).filter(
      (id) => id !== recent.id,
    )) {
      const row = await this.drafts.findOne({ where: { id } });
      if (row?.status === 'preview') siblings.push(row);
    }
    await this.dropCard(ctx, recent);
    await this.showPreview(ctx, recent);
    for (const card of siblings) {
      await this.dropCard(ctx, card);
      await this.renderCard(ctx, card);
    }
    const batch = metaOf(recent.input).batch;
    if (batch) await this.placeSummary(ctx, batch, true);
    return true;
  }

  /** `🔁 Qayta urinish` — saqlangan kirish bilan (failed → parsing), fonda. */
  async retry(ctx: BotContext, draftId: string): Promise<void> {
    const draft = await this.claim(draftId, ['failed'], 'parsing');
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.show(ctx, draft, AI_WORKING_TEXT, []);
    this.schedule(draft.id, 'parsing');
  }

  /** Shu replikada darhol fonda ishlash (interval — zaxira / restartdan keyin). */
  private schedule(
    draftId: string,
    status: 'parsing' | 'creating',
    /** Yig'ish oynasi: oxirgi xabardan shuncha jimlik bo'lmasa olinmaydi. */
    quietMs = 0,
  ): void {
    if (this.stopped) return;
    // Replikadagi AI parallelligi chegarasi: band bo'lsa qoralama navbatda
    // qoladi (`worker_at` NULL) — zaxira tick bo'shaganda oladi.
    if (this.inflight.size >= AI_WORKER_PARALLEL) return;
    const job: Promise<void> = this.claimAndWork(draftId, status, quietMs)
      .catch((error: unknown) =>
        this.logger.error(
          `ai draft ${draftId}: fondagi ish — ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        this.inflight.delete(job);
      });
    this.inflight.add(job);
  }

  private async claimAndWork(
    draftId: string,
    status: 'parsing' | 'creating',
    quietMs = 0,
  ): Promise<void> {
    // Da'vo yig'ishni yopadi (`meta.collecting` o'chadi) — keyingi xabar
    // yangi qoralama ochadi. Jimlik sharti taymer kechikishiga 20% zaxira.
    const rows = rowsOf<TelegramAiDraft>(
      await this.drafts.query(
        `UPDATE "notification_schema"."telegram_ai_drafts"
            SET "worker_at" = now(), "worker_token" = gen_random_uuid(),
                "updated_at" = now(),
                "input" = "input" #- '{meta,collecting}'
          WHERE "id" = $1 AND "status" = $2 AND "worker_at" IS NULL
            AND "expires_at" > now()
            AND ($3::int = 0
                 OR "updated_at" <= now() - ($3::int * interval '1 millisecond'))
        RETURNING *`,
        [draftId, status, Math.floor(quietMs * 0.8)],
      ),
    );
    if (rows[0]) await this.work(rows[0]);
  }

  /** Bitta qoralama: parse yoki confirm. QAYTA URINMAYDI — xato tugma bilan. */
  private async work(draft: TelegramAiDraft): Promise<void> {
    const ctx = this.workerContext(draft);
    // Ish bosqichi (da'vo paytidagi holat). `draft.status` muvaffaqiyatli
    // `finish` dan keyin yangilanadi — catch bosqichni SHUNDAN oladi, joriy
    // holatdan EMAS (aks holda `created` qoralama `fail` ga tushardi).
    const phase = draft.status;
    try {
      if (phase === 'creating') await this.runConfirm(ctx, draft);
      else await this.runParse(ctx, draft);
    } catch (error) {
      this.logger.warn(
        `ai draft ${draft.id}: ${phase} — ${this.transport.describe(error)}`,
      );
      await this.recover(ctx, draft, phase);
    }
  }

  /**
   * Ishchi xatosidan keyin holatni tiklash:
   *  - confirm, yakuniy yozuv bo'lmagan — natija noma'lum: preview + belgi;
   *  - confirm, natija aniq yozilgan (`preview`: 409 / tasdiq oynasi) — xabar
   *    yiqilgan, belgisiz preview;
   *  - confirm, `created` (yoki preview'ga qaytarish rad etildi va qoralama
   *    yaratilgan) — saqlangan natija yangi xabar bilan (dublikat bo'lmasin);
   *  - parse, natija yozilmagan — «🔁 Qayta urinish»; yozilgan (preview /
   *    empty) — `failed` ga AYLANTIRILMAYDI, faqat karta qayta (best-effort).
   */
  private async recover(
    ctx: BotContext,
    draft: TelegramAiDraft,
    phase: TelegramAiDraftStatus,
  ): Promise<void> {
    if (phase === 'creating') {
      if (draft.status === 'creating' || draft.status === 'preview') {
        const shown = await this.backToPreview(
          ctx,
          draft,
          AI_CONFIRM_FAILED_TEXT,
          draft.status === 'creating',
        );
        if (shown) return;
      }
      // Natija faqat SHU ish `created` ni yozgan (yoki yozish yiqilgan)
      // bo'lsa qayta yuboriladi — boshqa replika yaratib, o'zi ko'rsatgan
      // bo'lsa operator «✅ … yaratildi» ni ikki marta olmasin.
      if (!this.finishingCreated.has(draft)) return;
      const row = await this.drafts.findOne({ where: { id: draft.id } });
      if (row?.status === 'created') await this.showCreated(ctx, row);
      return;
    }
    if (draft.status === phase) {
      await this.fail(ctx, draft, AI_NETWORK_TEXT, true);
      return;
    }
    if (draft.status === 'preview') {
      await this.publishCards(ctx, draft).catch((error: unknown) =>
        this.logger.warn(
          `ai draft ${draft.id}: preview qayta ko'rsatilmadi — ${this.transport.describe(error)}`,
        ),
      );
    }
  }

  /**
   * Fondagi ishchi uchun kontekst: AI faqat SHAXSIY chatda (handler
   * `isPrivate`), ya'ni chat id = Telegram aktori id'si.
   */
  private workerContext(draft: TelegramAiDraft): BotContext {
    const chatId = String(draft.chat_id);
    return {
      chatId,
      fromId: chatId,
      isPrivate: true,
      reply: (text, extra) =>
        this.outbox.send({
          chatId,
          text,
          parse_mode: extra?.parse_mode,
          reply_markup: extra?.reply_markup,
          source: 'bot.ai_order',
        }),
    } as BotContext;
  }

  /**
   * (BOT-3b) Zaxira: restart / boshqa replika yiqilganidan keyin olinmay
   * qolgan qoralamalar va `AI_STALE_AFTER_MS` dan eski qotganlar.
   */
  @Interval('telegram-ai-worker', 5_000)
  async tick(): Promise<number> {
    if (this.ticking || this.stopped) return 0;
    this.ticking = true;
    try {
      await this.recoverStale();
      const capacity = AI_WORKER_PARALLEL - this.inflight.size;
      if (capacity <= 0) return 0;
      const rows = rowsOf<TelegramAiDraft>(
        await this.drafts.query(
          `UPDATE "notification_schema"."telegram_ai_drafts" d
              SET "worker_at" = now(), "worker_token" = gen_random_uuid(),
                  "updated_at" = now(),
                  "input" = d."input" #- '{meta,collecting}'
            WHERE d."id" IN (
                  SELECT "id" FROM "notification_schema"."telegram_ai_drafts"
                   WHERE "status" IN ('parsing', 'creating')
                     AND "worker_at" IS NULL AND "expires_at" > now()
                     AND "updated_at" < now() - ($2::int * interval '1 millisecond')
                   ORDER BY "updated_at"
                   LIMIT $1
                   FOR UPDATE SKIP LOCKED)
          RETURNING d.*`,
          [capacity, AI_TICK_MIN_AGE_MS],
        ),
      );
      for (const row of rows) {
        const job: Promise<void> = this.work(row).finally(() => {
          this.inflight.delete(job);
        });
        this.inflight.add(job);
      }
      return rows.length;
    } catch (error) {
      this.logger.error(
        `AI ishchisi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  /** `AI_STALE_AFTER_MS` (4 daqiqa) dan eski parsing → «🔁 Qayta urinish»; creating → preview. */
  private async recoverStale(): Promise<void> {
    const rows = rowsOf<TelegramAiDraft & { old_status: string }>(
      await this.drafts.query(
        `WITH stale AS (
           SELECT "id", "status" AS "old_status"
             FROM "notification_schema"."telegram_ai_drafts"
            WHERE "status" IN ('parsing', 'creating')
              AND "worker_at" IS NOT NULL
              AND "worker_at" < now() - ($1::int * interval '1 millisecond')
              AND "expires_at" > now()
            FOR UPDATE SKIP LOCKED)
         UPDATE "notification_schema"."telegram_ai_drafts" d
            SET "status" = CASE WHEN s."old_status" = 'parsing' THEN 'failed' ELSE 'preview' END,
                "worker_at" = NULL, "worker_token" = NULL, "updated_at" = now()
           FROM stale s
          WHERE d."id" = s."id"
        RETURNING d.*, s."old_status"`,
        [AI_STALE_AFTER_MS],
      ),
    );
    for (const row of rows) {
      const ctx = this.workerContext(row);
      try {
        if (row.old_status === 'creating') {
          // Qotgan ai-confirm — server yaratgan bo'lishi mumkin.
          await this.backToPreview(ctx, row, AI_CONFIRM_FAILED_TEXT, true);
        } else {
          await this.fail(ctx, row, AI_STALE_TEXT, true);
        }
      } catch (error) {
        this.logger.warn(
          `ai draft ${row.id}: qotgan holatni tiklab bo'lmadi — ${this.transport.describe(error)}`,
        );
      }
    }
  }

  async runParse(ctx: BotContext, draft: TelegramAiDraft): Promise<void> {
    const telegramId = ctx.fromId ?? ctx.chatId;
    const form = new FormData();
    const text = str(draft.input?.text).trim();
    const parts = draft.input?.meta?.parts;
    if (Array.isArray(parts)) {
      // Yig'ilgan xabarlarda ham telefon raqami yo'q (salom, savol…) — AI
      // chaqirilmaydi (pul va vaqt), ko'rsatma beriladi.
      if (!(draft.input?.files ?? []).length && !looksLikeOrder(text)) {
        if (!(await this.finish(draft, { status: 'empty' }))) return;
        await this.show(ctx, draft, AI_HINT_TEXT, []);
        return;
      }
      // Bir nechta xabar bitta tahlilga ketdi — odam bilsin.
      if (parts.length > 1 && draft.message_id) {
        await this.transport
          .editMessage(ctx.chatId, String(draft.message_id), {
            text: aiCollectedText(parts.length),
            reply_markup: { inline_keyboard: [] },
          })
          .catch(() => false);
      }
    }
    if (text) form.append('text', text);
    try {
      for (const file of draft.input?.files ?? []) {
        const downloaded = await this.transport.downloadFile(
          file.file_id,
          AI_BOT_IMAGE_MAX_BYTES,
        );
        // WHMAIqyo: WebP ham (gateway ruxsat ro'yxati bilan bir xil).
        const mime =
          file.mime === 'image/png' || /\.png$/i.test(downloaded.file_path)
            ? 'image/png'
            : file.mime === 'image/webp' ||
                /\.webp$/i.test(downloaded.file_path)
              ? 'image/webp'
              : 'image/jpeg';
        const ext =
          mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
        form.append(
          'images',
          new Blob([new Uint8Array(downloaded.buffer)], { type: mime }),
          `image.${ext}`,
        );
      }
    } catch (error) {
      this.logger.warn(
        `ai draft ${draft.id}: rasm yuklanmadi — ${this.transport.describe(error)}`,
      );
      await this.fail(
        ctx,
        draft,
        "❌ Rasmni yuklab bo'lmadi — qayta urinib ko'ring.",
        true,
      );
      return;
    }

    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        telegramId,
        'POST',
        '/orders/ai-parse',
        form,
        {
          timeoutMs: PARSE_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // Parol almashtirish shart — «⏳» xabari aniq ko'rsatma va
      // «🔁 Qayta urinish» bilan almashtiriladi (tugmasiz qotib qolmaydi);
      // router'ga qaytarilmaydi — ko'rsatma ikki marta chiqmasin.
      if (error instanceof BotPasswordChangeRequiredError) {
        await this.fail(ctx, draft, BOT_PASSWORD_CHANGE_TEXT, true);
        return;
      }
      this.logger.warn(
        `ai draft ${draft.id}: ai-parse — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.fail(ctx, draft, AI_NETWORK_TEXT, true);
      return;
    }
    const body = res.body as { data?: ParseData; message?: unknown } | null;
    if (res.status >= 400) {
      const message = str(body?.message);
      await this.fail(
        ctx,
        draft,
        res.status === 429
          ? '⏳ Juda ko‘p so‘rov — birozdan so‘ng «🔁 Qayta urinish» ni bosing.'
          : `❌ ${message || 'So‘rov qabul qilinmadi'}`,
        res.status === 429 || res.status >= 500,
      );
      return;
    }
    const data = body?.data ?? {};
    if (data.ok !== true) {
      const reason = str(data.reason);
      // AI hamyon rad etdi (balans yo'q / AI o'chiq / qarz / kunlik limit) —
      // matn serverniki (summalar bilan); qayta urinish emas, «🌐 Kabinetda
      // yaratish» (qo'lda yaratish yo'li).
      const emoji = isWalletDenyReason(reason)
        ? WALLET_DENY_EMOJI[reason]
        : '❌';
      await this.fail(
        ctx,
        draft,
        `${emoji} ${str(data.message) || 'AI javob bermadi'}`,
        RETRYABLE_REASONS.has(reason),
      );
      return;
    }
    const orders = Array.isArray(data.orders) ? data.orders : [];
    if (!orders.length) {
      if (!(await this.finish(draft, { status: 'empty' }))) return;
      await this.show(ctx, draft, AI_EMPTY_TEXT, []);
      return;
    }
    // «🎧 Operator» tanlovi — faqat market (market operatori operator_id
    // YUBORMAYDI, FE shartnomasi). Ro'yxat olinmasa — tanlov yo'q.
    const withOperators = await this.withSelectableOperators(telegramId, draft);
    // AI hamyon holati (server javobi) — preview ostidagi balans qatori.
    const wallet = walletInfoOf(data.wallet);
    const input: TelegramAiDraftInput = wallet
      ? {
          ...withOperators,
          meta: {
            ...(withOperators.meta ?? {}),
            wallet: wallet as unknown as Record<string, unknown>,
          },
        }
      : withOperators;
    if (
      !(await this.finish(draft, {
        status: 'preview',
        orders,
        ai_draft_id: str(data.draft_id) || null,
        error: null,
        input,
      }))
    ) {
      return;
    }
    draft.orders = orders;
    draft.input = input;
    // Bo'linadigan kartalar ham shu AI natijasiga bog'lanadi (ai-confirm
    // `draft_id` + `ai_item_index`).
    draft.ai_draft_id = str(data.draft_id) || null;
    await this.publishCards(ctx, draft);
  }

  /**
   * `✅ Yaratish`: preview → creating (faqat bitta bosish o'tadi), "⏳" va
   * ai-confirm FONDA.
   * AI ack (ega qarori 2026-11-14): tayyor buyurtmada bloklovchi tekshiruv
   * (tuman aniq emas / summa farq qiladi) bo'lsa, avval «Baribir
   * yaratamanmi?» — qoralama `preview` da qoladi, yaratish faqat
   * `✅ Ha, yaratish` (`ack`) dan keyin.
   */
  async confirm(ctx: BotContext, draftId: string): Promise<void> {
    if (await this.askAckConfirm(ctx, draftId)) return;
    await this.startCreating(ctx, draftId, []);
  }

  /**
   * AI ack: «✅ Ha, yaratish» — operator oynada RO'YXATLANGAN
   * ogohlantirishlarni ko'rdi. `acks` — AYNAN o'sha ro'yxat (tugma
   * payload'i); ai-confirm `ack_checks` faqat shulardan (B3). Eski tugma
   * (`acks` yo'q, deploy'dan oldin) — oyna qayta ko'rsatiladi.
   */
  async confirmAcked(
    ctx: BotContext,
    draftId: string,
    acks?: unknown,
  ): Promise<void> {
    const entries = ackEntriesOf(acks);
    if (!entries) {
      if (await this.askAckConfirm(ctx, draftId)) return;
      await this.startCreating(ctx, draftId, []);
      return;
    }
    await this.startCreating(ctx, draftId, entries);
  }

  /**
   * AI ack: «↩️ Yo‘q, orqaga» — preview tugmalari bilan qaytadi. Mahsulot
   * tanlash / qidiruv oynasidagi «↩️ Orqaga» ham shu (kutilgan matn bekor).
   */
  async backFromAck(ctx: BotContext, draftId: string): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.renderCard(ctx, draft);
  }

  /** Bloklovchi tekshiruv bo'lsa qayta so'raydi (`true` — so'raldi). */
  private async askAckConfirm(
    ctx: BotContext,
    draftId: string,
  ): Promise<boolean> {
    const draft = await this.previewDraft(draftId);
    if (!draft) return false;
    return this.showAckPrompt(ctx, draft);
  }

  /**
   * (AI ack B3/S3) «Baribir yaratamanmi?» oynasi: har tasdiqlanadigan 🟢
   * buyurtma ANIQ ro'yxatda (bloklovchi qatorlari bilan). «✅ Ha, yaratish»
   * payload'i — AYNAN shu ro'yxat (`acks`), ya'ni operator ko'rmagan
   * ogohlantirish hech qachon tasdiqlanmaydi. Ro'yxat sig'masa «Ha» yo'q —
   * kabinet. `extra` — server 409 da so'ragan kodlar (preview `index` →
   * kodlar). `false` — tasdiq kerak emas.
   */
  private async showAckPrompt(
    ctx: BotContext,
    draft: TelegramAiDraft,
    extra?: ReadonlyMap<number, readonly string[]>,
    intro?: string,
  ): Promise<boolean> {
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const targets = ackTargets(previews, extra);
    if (targets.length === 0) return false;
    const { text, fits } = ackPromptText(targets, intro);
    const back = await this.button(
      ctx,
      draft,
      '↩️ Yo‘q, orqaga',
      AI_ORDER_ACTIONS.back,
    );
    const rows: InlineKeyboardButton[][] = fits
      ? [
          [
            await this.button(
              ctx,
              draft,
              '✅ Ha, yaratish',
              AI_ORDER_ACTIONS.ack,
              {
                acks: targets.map(({ order, codes }): AiAckEntry => ({
                  index: order.index,
                  codes,
                })),
              },
            ),
            back,
          ],
        ]
      : [[this.cabinetCreateButton()], [back]];
    await this.show(ctx, draft, text, rows, 'HTML');
    return true;
  }

  /** Muddati o'tmagan `preview` holatidagi qoralama (aks holda null). */
  private async previewDraft(draftId: string): Promise<TelegramAiDraft | null> {
    if (!/^[0-9a-f-]{36}$/i.test(draftId)) return null;
    const draft = await this.drafts.findOne({ where: { id: draftId } });
    if (
      !draft ||
      draft.status !== 'preview' ||
      new Date(draft.expires_at).getTime() <= Date.now()
    ) {
      return null;
    }
    return draft;
  }

  private async startCreating(
    ctx: BotContext,
    draftId: string,
    acks: AiAckEntry[],
  ) {
    const draft = await this.claim(draftId, ['preview'], 'creating');
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    // (AI ack B3) Shu bosishdagi tasdiq — avvalgilari o'chiriladi: operator
    // ko'rgan ro'yxatdagi kodlargina `acked_checks` bo'ladi.
    const ackByIndex = new Map(acks.map((a) => [a.index, a.codes]));
    draft.orders = ((draft.orders ?? []) as AiPreviewOrder[]).map((order) => {
      const rest: AiPreviewOrder = { ...order };
      delete rest.acked_checks;
      const codes = ackByIndex.get(order.index);
      return codes?.length ? { ...rest, acked_checks: codes } : rest;
    });
    // Rol «✅» paytidagi aktordan (qoralama yaratilgandan keyin o'zgargan
    // bo'lishi mumkin) — operator_id faqat hozir market bo'lsa yuboriladi.
    const actor = await Promise.resolve(ctx.actor?.()).catch(() => null);
    const meta = metaOf(draft.input);
    const groupConfirm = await this.awaitsGroupConfirm(ctx);
    if (
      (actor?.role && actor.role !== meta.role) ||
      groupConfirm !== (meta.group_confirm === true)
    ) {
      const next: TelegramAiDraftMeta = {
        ...meta,
        ...(actor?.role ? { role: actor.role } : {}),
      };
      if (groupConfirm) next.group_confirm = true;
      else delete next.group_confirm;
      draft.input = { ...(draft.input ?? {}), meta: next };
    }
    await this.drafts.update({ id: draft.id }, {
      orders: draft.orders,
      input: draft.input,
    } as never);
    await this.show(ctx, draft, AI_CREATING_TEXT, []);
    this.schedule(draft.id, 'creating');
    await this.refreshSummary(ctx, draft);
  }

  private async runConfirm(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    // (AI ack B3) Bloklovchi ogohlantirishi operatorga KO'RSATILIB
    // tasdiqlanmagan buyurtma yuborilmaydi — «kabinetda yarating».
    const ready = confirmSendable(previews);
    if (ready.length === 0) {
      // Hammasi tasdiq kutadi (masalan eski tugma) — oyna qayta.
      if (!(await this.finish(draft, { status: 'preview' }))) return;
      if (!(await this.showAckPrompt(ctx, draft))) {
        await this.backToPreview(ctx, draft, AI_CONFIRM_FAILED_TEXT);
      }
      return;
    }
    const telegramId = ctx.fromId ?? ctx.chatId;
    const meta = metaOf(draft.input);
    // ODAM tanlovi / aktor profili — model chiqishidan EMAS.
    const extra: ConfirmExtra = { operator_id: chosenOperatorId(meta) };
    let res: { status: number; body: unknown };
    try {
      extra.operator_phone = await this.operatorPhoneFor(telegramId, meta);
      res = await this.gateway.request(
        telegramId,
        'POST',
        '/orders/ai-confirm',
        {
          request_id: deterministicUuid(`telegram-ai:${draft.id}`),
          orders: ready.map((order) =>
            toConfirmOrder(order, draft.ai_draft_id, extra),
          ),
          ...(meta.group_confirm ? { await_group_confirm: true } : {}),
        },
        { timeoutMs: CONFIRM_TIMEOUT_MS },
      );
    } catch (error) {
      // Parol almashtirilgach «✅ Yaratish» ni qayta bosish mumkin bo'lsin:
      // «Yaratilmoqda…» xabari ko'rsatma + preview tugmalari bilan almashadi.
      if (error instanceof BotPasswordChangeRequiredError) {
        await this.backToPreview(ctx, draft, BOT_PASSWORD_CHANGE_TEXT);
        return;
      }
      this.logger.warn(
        `ai draft ${draft.id}: ai-confirm — ${error instanceof Error ? error.message : 'error'}`,
      );
      // Timeout / tarmoq — server yaratgan bo'lishi mumkin.
      await this.backToPreview(ctx, draft, AI_CONFIRM_FAILED_TEXT, true);
      return;
    }
    const body = res.body as
      ({ data?: { results?: ConfirmResult[] } } & ConfirmErrorBody) | null;
    if (
      res.status >= 400 &&
      (await this.handleAckError(ctx, draft, ready, res.status, body))
    ) {
      return;
    }
    if (res.status >= 400 || !Array.isArray(body?.data?.results)) {
      // 5xx / tushunarsiz 2xx — natija noma'lum; 4xx — server rad etdi.
      const unknown = res.status >= 500 || res.status < 400;
      await this.backToPreview(
        ctx,
        draft,
        unknown
          ? AI_CONFIRM_FAILED_TEXT
          : `❌ ${str(body?.message) || 'So‘rov qabul qilinmadi'}`,
        unknown,
      );
      return;
    }
    const results = body.data.results;
    if (results.some((result) => isRetryableResult(meta, result))) {
      await this.retryableResults(ctx, draft, ready, results, meta, extra);
      return;
    }
    // `recover` uchun: `created` yozuvini SHU ish qildi (yoki yozish yiqildi).
    this.finishingCreated.add(draft);
    if (
      !(await this.finish(draft, {
        status: 'created',
        results,
      }))
    ) {
      this.finishingCreated.delete(draft);
      return;
    }
    const { text, skipped } = this.createdSummary(previews, results, extra);
    await this.show(
      ctx,
      draft,
      text,
      skipped ? [[this.cabinetCreateButton()]] : [],
    );
    await this.refreshSummary(ctx, draft);
  }

  /**
   * ai-confirm natijasi matni (saqlangan `orders` + `results` dan — xabar
   * yuborilmay qolsa ham qayta tiklanadi). `skipped` — kabinetda
   * yaratiladigan buyurtma bor.
   */
  private createdSummary(
    previews: AiPreviewOrder[],
    results: ConfirmResult[],
    /** Shu urinishdagi odam tanlovi (takroriy javob izini solishtirish uchun). */
    extra: ConfirmExtra = {},
  ): { text: string; skipped: boolean } {
    const creatable = previews.filter(isCreatable);
    const ready = creatable.filter(isFullyAcked);
    const unacked = creatable.filter((order) => !isFullyAcked(order));
    const lines = results.flatMap((result) => {
      const order = ready[result.index];
      const n = (order?.index ?? result.index) + 1;
      if (!result.ok)
        return [`❌ ${n}) ${userReason(result.reason) || 'yaratilmadi'}`];
      // Bitta buyurtma kartasi — qaysi mijozniki ekani ko'rinsin.
      const who =
        this.orderCards && previews.length === 1 && str(order?.customer_name)
          ? ` — ${str(order?.customer_name).slice(0, 60)}`
          : '';
      const line = `✅ ${n}) Buyurtma ${orderNumber(result.order_id)} ${result.idempotent_replay ? 'avval yaratilgan' : 'yaratildi'}${who}`;
      // Takroriy javob — server birinchi urinish yukini qaytardi; undan
      // keyin qoralama o'zgargan bo'lsa tuzatishlar buyurtmada YO'Q.
      return result.idempotent_replay &&
        order &&
        editedAfterAttempt(order, extra)
        ? [line, AI_EDITS_NOT_APPLIED_TEXT.replace(/^⚠️ /, `⚠️ ${n}) `)]
        : [line];
    });
    for (const order of unacked) {
      lines.push(`⚠️ ${order.index + 1}) ${AI_UNACKED_SKIPPED_TEXT}`);
    }
    const incomplete = previews.length - creatable.length;
    if (incomplete > 0) {
      lines.push(
        `🟠 ${incomplete} ta buyurtma kamchilik bilan — kabinetda yarating.`,
      );
    }
    if (results.some((result) => result.ok && result.awaiting_market_confirm)) {
      lines.push(AI_GROUP_CONFIRM_LINE);
    }
    return {
      text: lines.join('\n'),
      skipped: incomplete + unacked.length > 0,
    };
  }

  /**
   * Market: tanlanadigan operatorlar (`GET /market-operators/selectable`,
   * aktor JWT) `input.meta` ga. Market operatori / xato / bo'sh — tanlov
   * yo'q (avvalgi meta tozalanadi).
   */
  private async withSelectableOperators(
    telegramId: string,
    draft: TelegramAiDraft,
  ): Promise<TelegramAiDraftInput> {
    const meta: TelegramAiDraftMeta = { ...metaOf(draft.input) };
    delete meta.operators;
    delete meta.operators_total;
    delete meta.operator_id;
    delete meta.operator_name;
    if (canChooseOperator(meta)) {
      try {
        const res = await this.gateway.request(
          telegramId,
          'GET',
          '/market-operators/selectable',
        );
        const { options, total } =
          res.status < 400
            ? operatorsFromResponse(res.body)
            : { options: [], total: 0 };
        if (options.length) {
          meta.operators = options;
          meta.operators_total = total;
        }
      } catch (error) {
        // Ixtiyoriy qism: preview baribir ko'rsatiladi (parol talabi bo'lsa
        // «✅ Yaratish» aniq ko'rsatma beradi).
        this.logger.warn(
          `ai draft ${draft.id}: operatorlar ro'yxati — ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    return { ...(draft.input ?? {}), meta };
  }

  /**
   * ai-confirm `operator_phone` — aktor profilidan (`GET /auth/my-profile`),
   * faqat kerak bo'lishi mumkin bo'lsa (`needsProfilePhone`). Xato — raqamsiz
   * (server majburiy bo'lsa sababini qaytaradi). Parol xatosi — yuqoriga.
   */
  private async operatorPhoneFor(
    telegramId: string,
    meta: TelegramAiDraftMeta,
  ): Promise<string | null> {
    if (!needsProfilePhone(meta)) return null;
    // Qoralama bo'yicha kesh (har «✅» da profil so'ralmasin); faqat
    // muvaffaqiyatli javob keshlanadi — vaqtinchalik xato qayta so'raladi.
    if (!meta.profile) {
      try {
        const res = await this.gateway.request(
          telegramId,
          'GET',
          '/auth/my-profile',
        );
        if (res.status < 400) {
          meta.profile = profileOf(
            (res.body as { data?: unknown } | null)?.data,
          );
        }
      } catch (error) {
        if (error instanceof BotPasswordChangeRequiredError) throw error;
        this.logger.warn(
          `ai-confirm: profil raqami — ${error instanceof Error ? error.message : 'error'}`,
        );
      }
    }
    return operatorPhoneOf(meta, meta.profile ?? null);
  }

  /**
   * Natijada qayta «✅» bilan hal bo'ladigan xato bor (`isRetryableResult` —
   * hammasi server kalitidan OLDIN, buyurtma ANIQ yaratilmagan): qoralama
   * `created` EMAS — preview'ga qaytadi. Javob kelgan va YARATILGAN
   * buyurtmalar belgilanadi (`confirm_order_id` — «✅ Yaratilgan», tuzatish
   * yopiq, keyingi bosishda server kaliti bilan takrorlanmaydi); yaratilmagan
   * buyurtmalar belgisiz — tuzatsa bo'ladi. Rad etilgan operator tanlovi
   * olib tashlanadi va ro'yxat yangilanadi.
   */
  private async retryableResults(
    ctx: BotContext,
    draft: TelegramAiDraft,
    sent: AiPreviewOrder[],
    results: ConfirmResult[],
    meta: TelegramAiDraftMeta,
    extra: ConfirmExtra,
  ): Promise<void> {
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const phoneRetry = results.some((result) => isPhoneRetry(meta, result));
    const operatorRejected = results.some((result) =>
      isOperatorRejected(meta, result),
    );
    // Yuborilgan har buyurtma: YARATILGAN (order_id) / ANIQ yaratilmagan
    // (`NOT_CREATED_CODES`) / qolgani — natija NOMA'LUM (timeout_unknown,
    // duplicate_in_progress, noma'lum kod, natija yo'q): belgi bilan
    // (`confirm_order_id` siz) — tuzatish yopiq, chunki server kaliti
    // birinchi yukni qaytaradi (#713/#714 B1).
    const created = new Map<number, string>();
    const unknown = new Set<number>();
    sent.forEach((order, i) => {
      const result = results.find((r) => r.index === i);
      if (result?.ok && str(result.order_id)) {
        created.set(order.index, str(result.order_id));
      } else if (
        !result ||
        result.ok ||
        !NOT_CREATED_CODES.has(str(result.code))
      ) {
        unknown.add(order.index);
      }
    });
    let input: TelegramAiDraftInput = {
      ...(draft.input ?? {}),
      meta: { ...meta, ...(phoneRetry ? { operator_phone_needed: true } : {}) },
    };
    if (operatorRejected) {
      // Tanlov olib tashlanadi, ro'yxat yangilanadi (operator o'chirilgan /
      // nofaol bo'lishi mumkin).
      input = await this.withSelectableOperators(ctx.fromId ?? ctx.chatId, {
        ...draft,
        input,
      });
    }
    const orders = markConfirmAttempted(
      previews,
      sent.filter(
        (order) => created.has(order.index) || unknown.has(order.index),
      ),
      Date.now(),
      extra,
      created,
    );
    if (!(await this.finish(draft, { status: 'preview', orders, input }))) {
      return;
    }
    draft.orders = orders;
    draft.input = input;
    const { text } = this.createdSummary(previews, results, extra);
    await this.show(
      ctx,
      draft,
      [
        text,
        '',
        ...(phoneRetry ? [AI_OPERATOR_PHONE_RETRY_TEXT] : []),
        // Matnlar BUTUN qoralama bo'yicha (shu urinish emas): oldingi
        // urinishdan qolgan belgilar ham hisobga olinadi. Natijasi noma'lum
        // buyurtma bo'lsa «🎧 Operator» yopiq — matn shunga mos.
        ...(operatorRejected
          ? [
              orders.some(outcomeUnknown)
                ? AI_OPERATOR_REJECTED_LOCKED_TEXT
                : AI_OPERATOR_REJECTED_TEXT,
            ]
          : []),
        // AI hamyon: balans yetmagan buyurtmalar qoralamada qoladi.
        ...(results.some((r) => str(r.code) === 'ai_balance_insufficient')
          ? [AI_BALANCE_RETRY_TEXT]
          : []),
        orders.some(confirmAttempted)
          ? AI_RETRY_HINT_TEXT
          : AI_RETRY_ALL_HINT_TEXT,
      ].join('\n'),
      await this.previewRows(ctx, draft),
    );
  }

  /** «🎧 Operator» — tanlash oynasi (faqat market, belgisiz qoralama). */
  async openOperators(ctx: BotContext, draftId: string): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    const meta = metaOf(draft.input);
    const options = storedOperators(meta);
    if (
      !canChooseOperator(meta) ||
      !options.length ||
      ((draft.orders ?? []) as AiPreviewOrder[]).some(outcomeUnknown)
    ) {
      await this.showPreview(ctx, draft);
      return;
    }
    const current = str(meta.operator_id);
    const rows: InlineKeyboardButton[][] = [];
    for (const [k, option] of options.entries()) {
      rows.push([
        await this.button(
          ctx,
          draft,
          `${option.id === current ? '• ' : ''}${option.name}`,
          AI_ORDER_ACTIONS.operatorPick,
          // `oid` — ro'yxat almashgan eski tugma boshqa operatorni qo'ymasin.
          { k, oid: option.id },
        ),
      ]);
    }
    rows.push(
      [
        await this.button(
          ctx,
          draft,
          AI_OPERATOR_NONE_TEXT,
          AI_ORDER_ACTIONS.operatorPick,
          { k: -1 },
        ),
      ],
      [await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)],
    );
    await this.show(
      ctx,
      draft,
      operatorPickerText(
        meta,
        ((draft.orders ?? []) as AiPreviewOrder[]).some(
          (o) => o.confirm_order_id,
        ),
      ),
      rows,
      'HTML',
    );
  }

  /**
   * Operator tanlandi (`k`, `oid`) yoki «🚫 Tanlamaslik» (`k: -1`) →
   * `meta.operator_id`, preview qayta. Natijasi noma'lum urinish bo'lsa —
   * o'zgartirilmaydi (server birinchi yukni eslaydi).
   */
  async pickOperator(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    const meta = metaOf(draft.input);
    if (
      !canChooseOperator(meta) ||
      ((draft.orders ?? []) as AiPreviewOrder[]).some(outcomeUnknown)
    ) {
      await this.showPreview(ctx, draft);
      return;
    }
    let next: TelegramAiDraftMeta;
    if (payload.k === -1) {
      next = { ...meta, operator_id: null, operator_name: null };
    } else {
      const option = Number.isInteger(payload.k)
        ? storedOperators(meta)[payload.k as number]
        : undefined;
      if (!option || option.id !== payload.oid) {
        await this.openOperators(ctx, draftId);
        return;
      }
      next = { ...meta, operator_id: option.id, operator_name: option.name };
    }
    const input = { ...(draft.input ?? {}), meta: next };
    // Qoida WHERE ichida (versiya/vaqt tengligi emas — SQL now() mikrosekund
    // aniqligi JS Date bilan hech qachon teng chiqmasdi): `preview` va
    // natijasi NOMA'LUM buyurtma (confirm_attempted_at bor, confirm_order_id
    // yo'q) YO'Q. O'qishdan keyin orada «✅» → noma'lum natija bo'lsa tanlov
    // yozilmaydi — belgilangan buyurtma operatori o'zgarmasin. Faqat
    // `meta.operator_id` / `meta.operator_name` yoziladi (jsonb `||`):
    // `input` ning qolgani (masalan parallel yozilgan profil keshi, ro'yxat)
    // eski nusxa bilan ustidan yozilmaydi.
    const rows = rowsOf<{ id: string }>(
      await this.drafts.query(
        `UPDATE "notification_schema"."telegram_ai_drafts"
            SET "input" = jsonb_set(COALESCE("input", '{}'::jsonb), '{meta}',
                  COALESCE("input"->'meta', '{}'::jsonb) || $2::jsonb),
                "updated_at" = now()
          WHERE "id" = $1 AND "status" = 'preview' AND "expires_at" > now()
            AND NOT EXISTS (
              SELECT 1 FROM jsonb_array_elements(COALESCE("orders", '[]'::jsonb)) o
               WHERE o->>'confirm_attempted_at' IS NOT NULL
                 AND o->>'confirm_order_id' IS NULL)
        RETURNING "id"`,
        [
          draft.id,
          JSON.stringify({
            operator_id: next.operator_id ?? null,
            operator_name: next.operator_name ?? null,
          }),
        ],
      ),
    );
    if (!rows.length) {
      // Qoralama hali `preview` bo'lsa — joriy karta (u noma'lum natijali
      // buyurtmani ko'rsatadi); «eskirgan, qayta yuboring» DEYILMAYDI —
      // qayta yuborish dublikat yaratardi.
      const fresh = await this.previewDraft(draft.id);
      if (fresh) await this.showPreview(ctx, fresh);
      else await this.explainState(ctx, draft.id);
      return;
    }
    draft.input = input;
    await this.showPreview(ctx, draft);
  }

  /**
   * Buyurtmalar YARATILGAN, lekin natija xabari ko'rsatilmadi (show
   * yiqildi) — «⏳ Yaratilmoqda…» da qolmasin va operator matnni qayta
   * yuborib dublikat yaratmasin: saqlangan natija YANGI xabar bilan; bu
   * ham yiqilsa — «allaqachon yaratilgan» + kabinet havolasi.
   */
  private async showCreated(
    ctx: BotContext,
    row: TelegramAiDraft,
  ): Promise<void> {
    const results = Array.isArray(row.results)
      ? (row.results as ConfirmResult[])
      : [];
    try {
      const { text } = this.createdSummary(
        (row.orders ?? []) as AiPreviewOrder[],
        results,
        { operator_id: chosenOperatorId(metaOf(row.input)) },
      );
      await ctx.reply(text || AI_ALREADY_CREATED_TEXT, {
        reply_markup: { inline_keyboard: [[this.cabinetCreateButton()]] },
      });
    } catch (error) {
      this.logger.warn(
        `ai draft ${row.id}: natija xabari — ${this.transport.describe(error)}`,
      );
      await ctx
        .reply(AI_ALREADY_CREATED_TEXT, {
          reply_markup: { inline_keyboard: [[this.cabinetCreateButton()]] },
        })
        .catch(() => undefined);
    }
  }

  /**
   * (AI ack S3) ai-confirm AI ack xatolari — server matni EMAS, tushunarli
   * o'zbekcha javob. `true` — xato shu yerda hal qilindi.
   *  - 409 `CHECKS_NOT_ACKNOWLEDGED`: server `orders[].index` (yuborilgan
   *    ro'yxatdagi o'rin) → preview buyurtmasi; `missing` kodlari bilan
   *    oyna qayta ko'rsatiladi («✅ Ha» — aynan shu kodlar yuboriladi);
   *  - 503 `AI_CHECKS_UNAVAILABLE`: «birozdan so‘ng qayta urinib ko‘ring»;
   *  - 400 `AI_DRAFT_*`: AI natijasi topilmadi — qayta yuboring / kabinet.
   */
  private async handleAckError(
    ctx: BotContext,
    draft: TelegramAiDraft,
    sent: AiPreviewOrder[],
    status: number,
    body: ConfirmErrorBody | null,
  ): Promise<boolean> {
    const code = str(body?.code);
    if (status === 409 && code === 'CHECKS_NOT_ACKNOWLEDGED') {
      const extra = new Map<number, string[]>();
      for (const entry of Array.isArray(body?.orders) ? body.orders : []) {
        const e = entry as { index?: unknown; missing?: unknown } | null;
        const order = Number.isInteger(e?.index)
          ? sent[e?.index as number]
          : undefined;
        if (!order || !Array.isArray(e?.missing)) continue;
        extra.set(
          order.index,
          e.missing.filter((c): c is string => typeof c === 'string'),
        );
      }
      if (!(await this.finish(draft, { status: 'preview' }))) return true;
      if (
        !(await this.showAckPrompt(ctx, draft, extra, AI_ACK_SERVER_ASKED_TEXT))
      ) {
        await this.backToPreview(ctx, draft, AI_CONFIRM_FAILED_TEXT);
      }
      return true;
    }
    if (status === 503 && code === 'AI_CHECKS_UNAVAILABLE') {
      await this.backToPreview(ctx, draft, AI_CHECKS_RETRY_TEXT);
      return true;
    }
    if (status === 400 && code.startsWith('AI_DRAFT_')) {
      await this.fail(ctx, draft, AI_DRAFT_GONE_TEXT, false);
      return true;
    }
    return false;
  }

  /**
   * `❌ Bekor` — preview yopiladi. Avval ai-confirm'ga yuborilgan buyurtma
   * bo'lsa (natijasi noma'lum yoki qisman yaratilgan) «hech narsa
   * yaratilmadi» DEYILMAYDI: yaratilganlari ro'yxati + «Yangi
   * buyurtmalar»ni tekshiring — operator matnni qayta yuborib dublikat
   * yaratmasin.
   */
  async close(ctx: BotContext, draftId: string) {
    await this.clearInput(ctx);
    const draft = await this.claim(
      draftId,
      ['preview', 'failed', 'empty'],
      'cancelled',
    );
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.showCancelled(ctx, draft);
    await this.refreshSummary(ctx, draft);
  }

  /** Bekor qilingan karta: guruhdagi karta — qaysi buyurtma olib tashlangani. */
  private async showCancelled(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    if (orders.some(confirmAttempted)) {
      await this.show(ctx, draft, this.cancelledText(orders), [
        [this.cabinetCreateButton()],
      ]);
      return;
    }
    const total = cardTotalOf(draft);
    const text =
      orders.length === 1 && (total > 1 || inForeignBatch(draft))
        ? `🗑 Buyurtma${total > 1 ? ` ${orders[0].index + 1}/${total}` : ''}${str(orders[0].customer_name) ? ` — ${str(orders[0].customer_name).slice(0, 60)}` : ''} olib tashlandi, yaratilmadi.`
        : AI_CANCELLED_TEXT;
    await this.show(ctx, draft, text, []);
  }

  /**
   * `✏️ Tuzatish` — qoralama ochiq qoladi. 🟠 buyurtmada botda to'ldirsa
   * bo'ladigan bo'shliq bo'lsa — «🛠» usta (Beepost kabi): birinchi
   * shunday buyurtmaning birinchi bo'shlig'i so'raladi. Aks holda: bitta
   * buyurtma — darhol maydonlar menyusi, bir nechta — avval tanlash.
   */
  async editMenu(ctx: BotContext, draftId: string): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    const orders = this.editableShown(draft);
    const first = orders.find((o) => fixSteps(o).length);
    if (first) {
      await this.showFixStep(ctx, draft, first, null);
      return;
    }
    await this.showEditChooser(ctx, draft, orders);
  }

  /** «📋 Boshqa tuzatish» — ustadan chiqib buyurtma / maydon tanlash. */
  async editChooser(ctx: BotContext, draftId: string): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.showEditChooser(ctx, draft, this.editableShown(draft));
  }

  /**
   * Kartada TO'LIQ ko'rinadiganlar (avval kesish, keyin filtr — indekslar
   * karta bilan mos). Natijasi noma'lum urinishdagi (belgili) buyurtma botda
   * tuzatilmaydi.
   */
  private editableShown(draft: TelegramAiDraft): AiPreviewOrder[] {
    const all = (draft.orders ?? []) as AiPreviewOrder[];
    return all
      .slice(0, aiPreviewCard(all).shown)
      .filter((o) => !confirmAttempted(o));
  }

  /** Hammasi belgili — karta qayta; bitta qolsa — darhol uning menyusi. */
  private async showEditChooser(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orders: AiPreviewOrder[],
  ): Promise<void> {
    if (!orders.length) {
      await this.showPreview(ctx, draft);
      return;
    }
    if (orders.length === 1) {
      await this.showEditMenu(ctx, draft, orders[0]);
      return;
    }
    const rows: InlineKeyboardButton[][] = [];
    for (const order of orders) {
      rows.push([
        await this.button(
          ctx,
          draft,
          `${order.index + 1}) ${isCreatable(order) ? '🟢' : '🟠'} ${str(order.customer_name).slice(0, 30) || '—'}`,
          AI_ORDER_ACTIONS.edit,
          { o: order.index },
        ),
      ]);
    }
    rows.push([
      await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back),
    ]);
    await this.show(ctx, draft, AI_EDIT_CHOOSE_TEXT, rows);
  }

  /**
   * «🛠» usta: buyurtmaning birinchi bo'shlig'i — ism / telefon / narx
   * (keyingi matn qiymat), joy (tuman, nomzod yo'q bo'lsa avval viloyat)
   * yoki mahsulot (katalogdan). Bo'shliq qolmagan bo'lsa — karta.
   */
  private async showFixStep(
    ctx: BotContext,
    draft: TelegramAiDraft,
    order: AiPreviewOrder,
    done: number | null,
  ): Promise<void> {
    const steps = fixSteps(order);
    const fix: AiFixMode = done === null ? {} : { done };
    switch (steps[0]) {
      case undefined:
        await this.showPreview(ctx, draft);
        return;
      case 'place':
        // Nomzod / viloyat yo'q bo'lsa `openDistrict` viloyatlarni ochadi.
        await this.openDistrict(ctx, draft.id, order.index, fix);
        return;
      case 'item': {
        const pending = (order.items ?? []).findIndex(
          (item) => item?.pending_add === true,
        );
        if (pending >= 0) {
          await this.openItem(ctx, draft.id, order.index, pending, fix);
        } else {
          await this.addItem(ctx, draft.id, order.index, fix);
        }
        return;
      }
      default: {
        const field = steps[0];
        if (!this.sessions) {
          await this.showEditMenu(ctx, draft, order);
          return;
        }
        const state: AiInputState = {
          draft_id: draft.id,
          kind: 'edit',
          o: order.index,
          i: -1,
          f: field,
          w: true,
          at: Date.now(),
        };
        await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
          state: { ...s.state, ai_input: state },
        }));
        // Kichik narx: to'g'risini yozish yoki «✅ Ha, … to'g'ri».
        const small = field === 'price' ? smallPriceToConfirm(order) : null;
        const head = fixHeader(order, steps, done);
        await this.show(
          ctx,
          draft,
          small === null
            ? fixPromptText(head, field)
            : priceCheckText(head, small),
          [
            ...(small === null
              ? []
              : [
                  [
                    await this.button(
                      ctx,
                      draft,
                      priceOkLabel(small),
                      AI_ORDER_ACTIONS.priceOk,
                      { o: order.index, p: small, w: 1 },
                    ),
                  ],
                ]),
            ...(await this.fixNavRows(ctx, draft, order)),
          ],
          'HTML',
        );
      }
    }
  }

  /**
   * Usta tugmalari: «⏭ Keyingi buyurtma» (keyin bo'shlig'i bor buyurtma
   * bo'lsa), «📋 Boshqa tuzatish» (ustadan chiqish), «↩️ Orqaga» (karta).
   */
  private async fixNavRows(
    ctx: BotContext,
    draft: TelegramAiDraft,
    order: AiPreviewOrder,
  ): Promise<InlineKeyboardButton[][]> {
    const rows: InlineKeyboardButton[][] = [];
    if (
      this.editableShown(draft).some(
        (o) => o.index > order.index && fixSteps(o).length,
      )
    ) {
      rows.push([
        await this.button(
          ctx,
          draft,
          '⏭ Keyingi buyurtma',
          AI_ORDER_ACTIONS.fixNext,
          { o: order.index },
        ),
      ]);
    }
    rows.push([
      await this.button(
        ctx,
        draft,
        '📋 Boshqa tuzatish',
        AI_ORDER_ACTIONS.fixAll,
      ),
      await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back),
    ]);
    return rows;
  }

  /**
   * Usta davomi (qiymat saqlangach): shu buyurtmaning keyingi bo'shlig'i;
   * u to'lgan bo'lsa — KEYINGI (indeksi kattaroq) bo'shliqli buyurtma
   * («⏭» bilan o'tkazilgani qayta so'ralmaydi); qolmasa — karta.
   */
  private async continueFix(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: number,
  ): Promise<void> {
    const orders = this.editableShown(draft);
    const same = orders.find((o) => o.index === orderIndex);
    if (same && fixSteps(same).length) {
      await this.showFixStep(ctx, draft, same, null);
      return;
    }
    const next = orders.find((o) => o.index > orderIndex && fixSteps(o).length);
    if (!next) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.showFixStep(
      ctx,
      draft,
      next,
      same && isCreatable(same) ? orderIndex : null,
    );
  }

  /** «⏭ Keyingi buyurtma» — shu buyurtma 🟠 qoladi, keyingisi so'raladi. */
  async skipFix(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    const after = Number.isInteger(orderIndex) ? (orderIndex as number) : -1;
    const next = this.editableShown(draft).find(
      (o) => o.index > after && fixSteps(o).length,
    );
    if (next) {
      await this.showFixStep(ctx, draft, next, null);
      return;
    }
    await this.showPreview(ctx, draft);
  }

  /** Tanlangan buyurtmaning maydonlar menyusi. */
  async editOrder(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    const order = ((draft.orders ?? []) as AiPreviewOrder[]).find(
      (o) => o.index === orderIndex,
    );
    if (!order) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.showEditMenu(ctx, draft, order);
  }

  /**
   * Maydon tanlandi (`f`, qty uchun `i`) — so'rov matni, keyingi oddiy
   * matn yangi qiymat (`ai_input`).
   */
  async editField(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const order = ((draft.orders ?? []) as AiPreviewOrder[]).find(
      (o) => o.index === payload.o,
    );
    const field = payload.f;
    const itemIndex = field === 'qty' ? payload.i : -1;
    if (
      !order ||
      !isEditField(field) ||
      !Number.isInteger(itemIndex) ||
      (field === 'qty' && !order.items?.[itemIndex as number]) ||
      !this.sessions
    ) {
      await this.showPreview(ctx, draft);
      return;
    }
    const state: AiInputState = {
      draft_id: draft.id,
      kind: 'edit',
      o: order.index,
      i: itemIndex as number,
      f: field,
      at: Date.now(),
    };
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
      state: { ...s.state, ai_input: state },
    }));
    await this.show(
      ctx,
      draft,
      editPromptText(order, field, itemIndex as number),
      [[await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)]],
      'HTML',
    );
  }

  /** Kutilgan qiymat: tekshirish → saqlash → preview (yangi xabar). */
  private async editInput(
    ctx: BotContext,
    draft: TelegramAiDraft,
    input: AiInputState,
    text: string,
  ): Promise<boolean> {
    const field = input.f as AiEditField;
    const parsed = parseEditValue(field, text);
    if (!parsed.ok) {
      // Kutish davom etadi — operator qayta yozadi yoki «↩️ Orqaga».
      await this.consumeAnswer(ctx, draft);
      await this.note(ctx, parsed.error);
      return true;
    }
    const orders = applyFieldEdit(
      (draft.orders ?? []) as AiPreviewOrder[],
      input.o,
      field,
      input.i,
      parsed.value,
    );
    if (!orders) {
      await this.clearInput(ctx);
      return false;
    }
    // Javob qabul qilindi — u va eski izohlar o'chiriladi (chat toza).
    const inPlace = await this.consumeAnswer(ctx, draft);
    await this.clearInput(ctx);
    if (!(await this.saveOrders(draft, orders))) {
      await this.explainState(ctx, draft.id);
      return true;
    }
    await this.moveCard(ctx, draft, inPlace);
    if (input.w === true) {
      await this.continueFix(ctx, draft, input.o);
      return true;
    }
    await this.showPreview(ctx, draft);
    return true;
  }

  /**
   * «📍 Tuman» (Beepost kabi — tugmalar): AI nomzodlari ⭐ bilan tepada,
   * ostida buyurtma viloyatining HAMMA tumanlari (`GET /district?region_id`,
   * operator JWT, qoralamada saqlanadi) — AI adashsa ham bitta bosish.
   * Viloyat ham, nomzod ham yo'q — darhol viloyatlar ro'yxati.
   * Usta rejimida (`fix`): sarlavha va usta tugmalari.
   */
  async openDistrict(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    let orders = (draft.orders ?? []) as AiPreviewOrder[];
    let order = orders.find((o) => o.index === orderIndex);
    if (!order) {
      await this.showPreview(ctx, draft);
      return;
    }
    const regionId = str(order.region_id);
    const knownRegion = /^\d{1,20}$/.test(regionId);
    const candidates = districtCandidates(order);
    if (!candidates.length && !knownRegion) {
      await this.openRegions(ctx, draft.id, order.index, fix);
      return;
    }
    const bottom = async (
      current: AiPreviewOrder,
    ): Promise<InlineKeyboardButton[][]> => [
      [
        await this.button(
          ctx,
          draft,
          '🗺 Boshqa viloyat',
          AI_ORDER_ACTIONS.region,
          { o: current.index, ...(fix ? { w: 1 } : {}) },
        ),
      ],
      ...(fix
        ? await this.fixNavRows(ctx, draft, current)
        : [
            [await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)],
          ]),
    ];
    let regional = storedDistrictOptions(order);
    if (!regional.length && knownRegion) {
      let res: { status: number; body: unknown };
      try {
        res = await this.gateway.request(
          ctx.fromId ?? ctx.chatId,
          'GET',
          `/district?region_id=${regionId}`,
        );
      } catch (error) {
        if (error instanceof BotPasswordChangeRequiredError) throw error;
        this.logger.warn(
          `ai draft ${draft.id}: tumanlar ro'yxati — ${error instanceof Error ? error.message : 'error'}`,
        );
        res = { status: 503, body: null };
      }
      const loaded =
        res.status < 400
          ? districtsFromResponse(res.body, order.region_name ?? null)
          : { options: [], total: 0 };
      regional = loaded.options;
      // Ro'yxat kelmadi: nomzodlar bo'lsa — faqat ular, aks holda xato.
      if (!regional.length && !candidates.length) {
        await this.show(
          ctx,
          draft,
          AI_DISTRICT_LOAD_FAILED_TEXT,
          await bottom(order),
        );
        await this.awaitPlace(ctx, draft, order.index, fix);
        return;
      }
      if (regional.length) {
        orders = orders.map((o) =>
          o.index === order!.index
            ? {
                ...o,
                district_options: regional,
                district_options_total: loaded.total,
              }
            : o,
        );
        if (!(await this.saveOrders(draft, orders))) {
          await this.explainState(ctx, draft.id);
          return;
        }
        order = orders.find((o) => o.index === orderIndex)!;
      }
    }
    const current = str(order.district_id);
    const mark = (id: string) => (id === current ? '• ' : '');
    const ref = { o: order.index, ...(fix ? { w: 1 } : {}) };
    const rows: InlineKeyboardButton[][] = [];
    // AI nomzodlari — ⭐, bittadan (boshqa viloyatdagisi viloyati bilan).
    const regionName = str(order.region_name).trim();
    for (const [k, option] of candidates.entries()) {
      const where =
        option.region_name && option.region_name.trim() !== regionName
          ? ` (${option.region_name})`
          : '';
      rows.push([
        await this.button(
          ctx,
          draft,
          `⭐ ${mark(option.id)}${option.name}${where}`,
          AI_ORDER_ACTIONS.districtPick,
          { ...ref, s: 'c', k, did: option.id },
        ),
      ]);
    }
    // Viloyatning hamma tumanlari (nomzodlardan tashqari) — ikkitadan.
    const rest = [...regional.entries()].filter(
      ([, option]) => !candidates.some((c) => c.id === option.id),
    );
    for (let n = 0; n < rest.length; n += 2) {
      const row: InlineKeyboardButton[] = [];
      for (const [k, option] of rest.slice(n, n + 2)) {
        row.push(
          await this.button(
            ctx,
            draft,
            `${mark(option.id)}${option.name}`,
            AI_ORDER_ACTIONS.districtPick,
            { ...ref, s: 'r', k, did: option.id },
          ),
        );
      }
      rows.push(row);
    }
    rows.push(...(await bottom(order)));
    const picker = districtPickerText(order, {
      candidates: candidates.length > 0,
      regional: regional.length > 0,
    });
    await this.show(
      ctx,
      draft,
      fix
        ? `${fixHeader(order, fixSteps(order), fix.done)}\n\n${picker}`
        : picker,
      rows,
      'HTML',
    );
    // Ro'yxatdan tanlash yoki tuman nomini yozish.
    await this.awaitPlace(ctx, draft, order.index, fix);
  }

  /**
   * Tuman tanlandi → `district_id` (operator tahriri: AI taklifidan farq
   * qilsa `district_low_confidence` tasdiq so'ramaydi — server ham), preview.
   */
  async pickDistrict(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    const order = orders.find((o) => o.index === payload.o);
    const list = !order
      ? []
      : payload.s === 'r'
        ? storedDistrictOptions(order)
        : districtCandidates(order);
    // `did` — tugma ko'rsatgan tuman; ro'yxat almashgan bo'lsa yozilmaydi.
    const candidate = Number.isInteger(payload.k)
      ? list[payload.k as number]
      : undefined;
    const option =
      candidate && candidate.id === payload.did ? candidate : undefined;
    const next =
      order && option ? applyDistrictPick(orders, order.index, option) : null;
    if (order && fixModeOf(payload)) {
      if (next && !(await this.saveOrders(draft, next))) {
        await this.explainState(ctx, draft.id);
        return;
      }
      await this.continueFix(ctx, draft, order.index);
      return;
    }
    await this.saveAndShow(ctx, draft, next);
  }

  /** Maydonlar menyusi: ism / telefon / manzil / izoh / soni / tuman. */
  private async showEditMenu(
    ctx: BotContext,
    draft: TelegramAiDraft,
    order: AiPreviewOrder,
  ): Promise<void> {
    const o = order.index;
    const field = (text: string, f: AiEditField, i = -1) =>
      this.button(ctx, draft, text, AI_ORDER_ACTIONS.field, {
        o,
        f,
        ...(f === 'qty' ? { i } : {}),
      });
    const rows: InlineKeyboardButton[][] = [
      [await field('👤 Ism', 'name'), await field('📞 Telefon', 'phone')],
      [await field('🏠 Manzil', 'address'), await field('💬 Izoh', 'comment')],
      [
        await field('💰 Narx', 'price'),
        await this.button(
          ctx,
          draft,
          order.where_deliver === 'center'
            ? '🏢 Markazga → 🏠'
            : '🏠 Uyga → 🏢',
          AI_ORDER_ACTIONS.deliver,
          { o },
        ),
      ],
    ];
    rows.push([
      await this.button(ctx, draft, '🗺 Viloyat', AI_ORDER_ACTIONS.region, {
        o,
      }),
      await this.button(ctx, draft, '📍 Tuman', AI_ORDER_ACTIONS.district, {
        o,
      }),
    ]);
    // Mahsulot qatorlari: menyusi — soni ±, almashtirish, o'chirish.
    for (const [i, item] of (order.items ?? [])
      .slice(0, AI_EDIT_MAX_ITEMS)
      .entries()) {
      rows.push([
        await this.button(
          ctx,
          draft,
          `📦 ${str(item.resolved_name || item.name).slice(0, 28) || 'Mahsulot'} ×${Math.max(1, Math.trunc(Number(item.quantity ?? 1)))}`,
          AI_ORDER_ACTIONS.itemMenu,
          { o, i },
        ),
      ]);
    }
    if ((order.items ?? []).length < AI_ADD_MAX_ITEMS) {
      rows.push([
        await this.button(
          ctx,
          draft,
          "➕ Mahsulot qo'shish",
          AI_ORDER_ACTIONS.addItem,
          { o },
        ),
      ]);
    }
    rows.push(
      [await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)],
      [this.cabinetCreateButton()],
    );
    await this.show(ctx, draft, editMenuText(order), rows, 'HTML');
  }

  /** Saqlash va shu buyurtmaning tuzatish menyusiga qaytish. */
  private async saveAndEditMenu(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: number,
    orders: AiPreviewOrder[] | null,
  ): Promise<void> {
    if (orders && !(await this.saveOrders(draft, orders))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    const order = ((draft.orders ?? []) as AiPreviewOrder[]).find(
      (o) => o.index === orderIndex,
    );
    if (!order) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.showEditMenu(ctx, draft, order);
  }

  /** «🏠 Uyga ↔ 🏢 Markazga» — yetkazish turini almashtirish. */
  async toggleDeliver(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft || !Number.isInteger(orderIndex)) return;
    await this.saveAndEditMenu(
      ctx,
      draft,
      orderIndex as number,
      applyDeliverToggle(
        (draft.orders ?? []) as AiPreviewOrder[],
        orderIndex as number,
      ),
    );
  }

  /**
   * «🗺 Viloyat» — viloyatlar ro'yxati (`GET /region`, qoralamada saqlanadi).
   * Usta rejimida (`fix`) — sarlavha va usta tugmalari.
   */
  async openRegions(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    let orders = (draft.orders ?? []) as AiPreviewOrder[];
    let order = orders.find((o) => o.index === orderIndex);
    if (!order) {
      await this.showPreview(ctx, draft);
      return;
    }
    const bottom = async (
      current: AiPreviewOrder,
    ): Promise<InlineKeyboardButton[][]> =>
      fix
        ? this.fixNavRows(ctx, draft, current)
        : [
            [
              await this.button(
                ctx,
                draft,
                '↩️ Orqaga',
                AI_ORDER_ACTIONS.edit,
                {
                  o: current.index,
                },
              ),
            ],
          ];
    let options = regionsFromStored(order);
    if (!options.length) {
      let res: { status: number; body: unknown };
      try {
        res = await this.gateway.request(
          ctx.fromId ?? ctx.chatId,
          'GET',
          '/region',
        );
      } catch (error) {
        if (error instanceof BotPasswordChangeRequiredError) throw error;
        this.logger.warn(
          `ai draft ${draft.id}: viloyatlar ro'yxati — ${error instanceof Error ? error.message : 'error'}`,
        );
        res = { status: 503, body: null };
      }
      options = res.status < 400 ? regionsFromResponse(res.body) : [];
      if (!options.length) {
        await this.show(
          ctx,
          draft,
          AI_REGION_LOAD_FAILED_TEXT,
          await bottom(order),
        );
        await this.awaitPlace(ctx, draft, order.index, fix);
        return;
      }
      orders = orders.map((o) =>
        o.index === order!.index ? { ...o, region_options: options } : o,
      );
      if (!(await this.saveOrders(draft, orders))) {
        await this.explainState(ctx, draft.id);
        return;
      }
      order = orders.find((o) => o.index === orderIndex)!;
    }
    const current = str(order.region_id);
    const rows: InlineKeyboardButton[][] = [];
    for (let k = 0; k < options.length; k += 2) {
      const row: InlineKeyboardButton[] = [];
      for (const [j, option] of options.slice(k, k + 2).entries()) {
        row.push(
          await this.button(
            ctx,
            draft,
            `${option.id === current ? '• ' : ''}${option.name}`,
            AI_ORDER_ACTIONS.regionPick,
            {
              o: order.index,
              k: k + j,
              rid: option.id,
              ...(fix ? { w: 1 } : {}),
            },
          ),
        );
      }
      rows.push(row);
    }
    rows.push(...(await bottom(order)));
    const picker = regionPickerText(order);
    await this.show(
      ctx,
      draft,
      fix
        ? `${fixHeader(order, fixSteps(order), fix.done)}\n\n${picker}`
        : picker,
      rows,
      'HTML',
    );
    // Ro'yxatdan tanlash yoki tuman nomini yozish.
    await this.awaitPlace(ctx, draft, order.index, fix);
  }

  /** Viloyat tanlandi → tuman tozalanadi → shu viloyat tumanlari ochiladi. */
  async pickRegion(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    const order = orders.find((o) => o.index === payload.o);
    const list = order ? regionsFromStored(order) : [];
    const candidate = Number.isInteger(payload.k)
      ? list[payload.k as number]
      : undefined;
    const region =
      candidate && candidate.id === payload.rid ? candidate : undefined;
    const next =
      order && region ? applyRegionPick(orders, order.index, region) : null;
    const fix = fixModeOf(payload);
    if (!order || !next) {
      if (order && fix) {
        await this.continueFix(ctx, draft, order.index);
        return;
      }
      await this.saveAndShow(ctx, draft, null);
      return;
    }
    if (!(await this.saveOrders(draft, next))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    await this.openDistrict(ctx, draft.id, order.index, fix);
  }

  /** «📦 …» — mahsulot qatori menyusi: −/+, 🔄 Almashtirish, 🗑 O'chirish. */
  async openItemMenu(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    await this.showItemMenu(ctx, draft, payload.o, payload.i);
  }

  private async showItemMenu(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: unknown,
    itemIndex: unknown,
  ): Promise<void> {
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex,
      itemIndex,
    );
    if (!found) {
      await this.showPreview(ctx, draft);
      return;
    }
    const ref = { o: found.order.index, i: itemIndex as number };
    const qty = Math.max(1, Math.trunc(Number(found.item.quantity ?? 1)));
    const rows: InlineKeyboardButton[][] = [
      [
        await this.button(ctx, draft, '➖', AI_ORDER_ACTIONS.qty, {
          ...ref,
          d: -1,
        }),
        await this.button(ctx, draft, `🔢 ${qty}`, AI_ORDER_ACTIONS.field, {
          ...ref,
          f: 'qty',
        }),
        await this.button(ctx, draft, '➕', AI_ORDER_ACTIONS.qty, {
          ...ref,
          d: 1,
        }),
      ],
      [
        await this.button(
          ctx,
          draft,
          found.item.product_id ? '🔄 Almashtirish' : '🔎 Katalogdan tanlash',
          AI_ORDER_ACTIONS.item,
          ref,
        ),
      ],
    ];
    if ((found.order.items ?? []).length > 1) {
      rows.push([
        await this.button(
          ctx,
          draft,
          "🗑 O'chirish",
          AI_ORDER_ACTIONS.removeItem,
          ref,
        ),
      ]);
    }
    rows.push([
      await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.edit, {
        o: found.order.index,
      }),
    ]);
    await this.show(
      ctx,
      draft,
      itemMenuText(found.order, found.item),
      rows,
      'HTML',
    );
  }

  /** −/+ — soni (1…999), menyu qayta. */
  async changeQty(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const delta = payload.d === 1 || payload.d === -1 ? payload.d : 0;
    const orders =
      Number.isInteger(payload.o) && Number.isInteger(payload.i) && delta
        ? applyQtyDelta(
            (draft.orders ?? []) as AiPreviewOrder[],
            payload.o as number,
            payload.i as number,
            delta,
          )
        : null;
    if (orders && !(await this.saveOrders(draft, orders))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    await this.showItemMenu(ctx, draft, payload.o, payload.i);
  }

  /** «🗑 O'chirish» — mahsulot qatori (oxirgisi emas), tuzatish menyusi. */
  async removeItem(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft || !Number.isInteger(payload.o)) return;
    await this.saveAndEditMenu(
      ctx,
      draft,
      payload.o as number,
      Number.isInteger(payload.i)
        ? applyRemoveItem(
            (draft.orders ?? []) as AiPreviewOrder[],
            payload.o as number,
            payload.i as number,
          )
        : null,
    );
  }

  /** «➕ Mahsulot qo'shish» — yangi qator va katalogning 1-sahifasi. */
  async addItem(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft || !Number.isInteger(orderIndex)) return;
    const added = applyAddItemPlaceholder(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex as number,
    );
    if (!added) {
      await this.saveAndEditMenu(ctx, draft, orderIndex as number, null);
      return;
    }
    if (!(await this.saveOrders(draft, added.orders))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    await this.loadProductPage(
      ctx,
      draft,
      orderIndex as number,
      added.itemIndex,
      null,
      1,
      fix,
    );
  }

  /** «❓ … — tanlash»: shu item uchun nomzodlar oynasi. */
  async openItem(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    itemIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex,
      itemIndex,
    );
    if (!found) {
      await this.showPreview(ctx, draft);
      return;
    }
    // Har qanday qator (avto-mos kelgani ham — «🔄 Almashtirish»). AI
    // nomzodlari bo'lmasa — darhol katalogning 1-sahifasi.
    if (!productOptions(found.item.candidates).length) {
      await this.loadProductPage(
        ctx,
        draft,
        found.order.index,
        itemIndex as number,
        null,
        1,
        fix,
      );
      return;
    }
    await this.showPicker(
      ctx,
      draft,
      found.order,
      itemIndex as number,
      'c',
      undefined,
      fix,
    );
  }

  /**
   * Qidiruv / katalog sahifasi (`GET /product/my-products`, aktor JWT) →
   * qoralamaga → tanlash oynasi. `query` null — butun katalog.
   */
  private async loadProductPage(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: number,
    itemIndex: number,
    query: string | null,
    page: number,
    fix: AiFixMode = null,
  ): Promise<void> {
    const params = new URLSearchParams({
      page: String(Math.max(1, Math.trunc(page))),
      limit: String(AI_PICK_PAGE_SIZE),
    });
    if (query) params.set('search', query);
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        ctx.fromId ?? ctx.chatId,
        'GET',
        `/product/my-products?${params.toString()}`,
      );
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) throw error;
      this.logger.warn(
        `ai draft ${draft.id}: mahsulotlar ro'yxati — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.note(ctx, AI_SEARCH_FAILED_TEXT);
      return;
    }
    if (res.status >= 400) {
      await this.note(ctx, AI_SEARCH_FAILED_TEXT);
      return;
    }
    const { options, total } = productPageFromSearch(res.body);
    const orders = applySearchResults(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex,
      itemIndex,
      options,
      { query, page, total },
    );
    if (!(await this.saveOrders(draft, orders))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    const order = orders.find((o) => o.index === orderIndex);
    if (!order?.items?.[itemIndex]) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.showPicker(
      ctx,
      draft,
      order,
      itemIndex,
      's',
      query ?? undefined,
      fix,
    );
  }

  /** ◀️ ▶️ — joriy so'rovning boshqa sahifasi. */
  async pageProducts(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      payload.o,
      payload.i,
    );
    const page = Number(payload.p);
    if (!found || !Number.isInteger(page) || page < 1) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.loadProductPage(
      ctx,
      draft,
      found.order.index,
      payload.i as number,
      str(found.item.search_query) || null,
      page,
      fixModeOf(payload),
    );
  }

  /** «📚 Katalog» — butun katalog, 1-sahifa. */
  async browseCatalog(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    itemIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex,
      itemIndex,
    );
    if (!found) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.loadProductPage(
      ctx,
      draft,
      found.order.index,
      itemIndex as number,
      null,
      1,
      fix,
    );
  }

  /**
   * Nomzod / qidiruv natijasi tanlandi → `product_id`, preview qayta.
   * Payload'dagi `pid` ro'yxatdagi o'rin bilan mos kelmasa (eski qidiruv
   * xabarining tugmasi) — hech narsa yozilmaydi, joriy ro'yxat qayta.
   */
  async pickProduct(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown> | null | undefined,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload?.o);
    if (!draft) return;
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const orders = applyProductPick(
      previews,
      payload?.o,
      payload?.i,
      payload?.s,
      payload?.k,
      payload?.pid,
    );
    const found = findItem(previews, payload?.o, payload?.i);
    const fix = fixModeOf(payload);
    if (!orders && found) {
      await this.showPicker(
        ctx,
        draft,
        found.order,
        payload?.i as number,
        payload?.s === 's' ? 's' : 'c',
        undefined,
        fix,
      );
      return;
    }
    if (fix && found) {
      if (orders && !(await this.saveOrders(draft, orders))) {
        await this.explainState(ctx, draft.id);
        return;
      }
      await this.continueFix(ctx, draft, found.order.index);
      return;
    }
    await this.saveAndShow(ctx, draft, orders);
  }

  /**
   * Botda tuzatish mumkin bo'lgan qoralama: `preview` va buyurtma natijasi
   * noma'lum ai-confirm urinishida emas (aks holda karta qayta). `null` —
   * javob berildi.
   */
  private async editableDraft(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
  ): Promise<TelegramAiDraft | null> {
    const draft = await this.previewDraft(draftId);
    if (!draft) {
      await this.clearInput(ctx);
      await this.explainState(ctx, draftId);
      return null;
    }
    const order = ((draft.orders ?? []) as AiPreviewOrder[]).find(
      (o) => o.index === orderIndex,
    );
    if (confirmAttempted(order)) {
      await this.clearInput(ctx);
      await this.showPreview(ctx, draft);
      return null;
    }
    return draft;
  }

  /** «📝 Nomi bilan qoldirish» — katalogsiz yaratiladi, preview qayta. */
  async keepName(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    itemIndex: unknown,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const found = findItem(previews, orderIndex, itemIndex);
    // Faqat katalogda topilmagan AI qatori; tanlangan yoki qo'shilgan qator — yo'q.
    const orders =
      found && needsPick(found.item) && !found.item.pending_add
        ? applyKeepName(previews, orderIndex, itemIndex)
        : null;
    await this.saveAndShow(ctx, draft, orders);
  }

  /** «🔎 Qidirish» — keyingi oddiy matn shu item uchun qidiruv so'rovi. */
  async startSearch(
    ctx: BotContext,
    draftId: string,
    orderIndex: unknown,
    itemIndex: unknown,
    fix: AiFixMode = null,
  ): Promise<void> {
    const draft = await this.editableDraft(ctx, draftId, orderIndex);
    if (!draft) return;
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      orderIndex,
      itemIndex,
    );
    if (!found || !this.sessions) {
      await this.showPreview(ctx, draft);
      return;
    }
    await this.awaitSearch(
      ctx,
      draft,
      found.order.index,
      itemIndex as number,
      fix,
    );
    await this.show(ctx, draft, AI_SEARCH_PROMPT_TEXT, [
      [await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)],
    ]);
  }

  /**
   * Kutilgan matn (🔎 qidiruv so'rovi). `false` — kutish yo'q / eskirgan /
   * matn yangi buyurtmaga o'xshaydi: handler odatdagidek (AI) ishlaydi.
   */
  async handleInput(
    ctx: BotContext,
    actorUserId: string,
    text: string,
  ): Promise<boolean> {
    if (!this.sessions) return false;
    const session = await this.sessions.load(ctx.chatId, ctx.slug);
    const input = inputStateOf(session.state?.ai_input);
    if (!input) return false;
    if (Date.now() - input.at > inputTtl(input) || endsInput(input, text)) {
      await this.clearInput(ctx);
      return false;
    }
    const draft = await this.previewDraft(input.draft_id);
    // Qoralama shu aktor va shu chatniki bo'lishi shart (masalan chatga
    // boshqa akkaunt ulangan) — aks holda kutish bekor, matn odatdagidek.
    if (
      draft &&
      (String(draft.actor_user_id) !== String(actorUserId) ||
        String(draft.chat_id) !== String(ctx.chatId))
    ) {
      await this.clearInput(ctx);
      return false;
    }
    if (!draft) {
      // Eskirgan qoralama — tugmalardagi kabi aniq javob; boshqa holat
      // (yaratilgan / bekor) — matn odatdagidek ishlanadi.
      await this.clearInput(ctx);
      const row = await this.drafts.findOne({ where: { id: input.draft_id } });
      if (row && new Date(row.expires_at).getTime() > Date.now()) return false;
      await ctx.reply(AI_EXPIRED_TEXT);
      return true;
    }
    // Natijasi noma'lum urinishdagi buyurtma — tuzatish yopiq.
    if (
      confirmAttempted(
        ((draft.orders ?? []) as AiPreviewOrder[]).find(
          (o) => o.index === input.o,
        ),
      )
    ) {
      await this.clearInput(ctx);
      await this.dropCard(ctx, draft);
      await this.showPreview(ctx, draft);
      return true;
    }
    if (input.kind === 'place') return this.placeInput(ctx, draft, input, text);
    return input.kind === 'edit'
      ? this.editInput(ctx, draft, input, text)
      : this.searchInput(ctx, draft, input, text);
  }

  /** Tuman / viloyat oynasi ochiq — keyingi oddiy matn tuman nomi. */
  private async awaitPlace(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: number,
    fix: AiFixMode,
  ): Promise<void> {
    if (!this.sessions) return;
    const state: AiInputState = {
      draft_id: draft.id,
      kind: 'place',
      o: orderIndex,
      i: -1,
      ...(fix ? { w: true } : {}),
      at: Date.now(),
    };
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
      state: { ...s.state, ai_input: state },
    }));
  }

  /** Hamma tumanlar (viloyati bilan) — kesh yoki `GET /district`. */
  private async loadPlaces(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<AiPlaceOption[] | null> {
    const cached = this.placesCache;
    if (cached && Date.now() - cached.at < AI_PLACES_TTL_MS) {
      return cached.places;
    }
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        ctx.fromId ?? ctx.chatId,
        'GET',
        '/district',
      );
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) throw error;
      this.logger.warn(
        `ai draft ${draft.id}: tumanlar (hammasi) — ${error instanceof Error ? error.message : 'error'}`,
      );
      return null;
    }
    const places = res.status < 400 ? placesFromResponse(res.body) : [];
    if (!places.length) return null;
    this.placesCache = { at: Date.now(), places };
    return places;
  }

  /**
   * Yozilgan tuman nomi: aniq moslik — darhol (viloyati bilan) qo'yiladi;
   * yaqinlari — tugmalar; tuman emas, viloyat nomi — o'sha viloyat
   * tumanlari; hech narsa — izoh (kutish davom etadi).
   */
  private async placeInput(
    ctx: BotContext,
    draft: TelegramAiDraft,
    input: AiInputState,
    text: string,
  ): Promise<boolean> {
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const order = previews.find((o) => o.index === input.o);
    if (!order) {
      await this.clearInput(ctx);
      return false;
    }
    // Javob qabul qilindi — u va eski izohlar o'chiriladi (chat toza).
    const inPlace = await this.consumeAnswer(ctx, draft);
    const query = text.replace(/\s+/g, ' ').trim();
    if (
      query.length < AI_PLACE_MIN_CHARS ||
      query.length > AI_PLACE_MAX_CHARS
    ) {
      await this.note(ctx, AI_PLACE_BAD_QUERY_TEXT);
      return true;
    }
    const places = await this.loadPlaces(ctx, draft);
    if (!places) {
      await this.note(ctx, AI_DISTRICT_LOAD_FAILED_TEXT);
      return true;
    }
    const fix: AiFixMode = input.w === true ? {} : null;
    // Viloyat nomi yozilgan — o'sha viloyat tumanlari (bir nechta — viloyat
    // tanlash oynasi).
    const regions = matchRegions(query, places);
    if (regions.length > 1) {
      await this.moveCard(ctx, draft, inPlace);
      await this.openRegions(ctx, draft.id, order.index, fix);
      return true;
    }
    if (regions.length === 1) {
      const next = applyRegionPick(previews, order.index, regions[0]);
      if (!next || !(await this.saveOrders(draft, next))) {
        await this.clearInput(ctx);
        await this.explainState(ctx, draft.id);
        return true;
      }
      await this.moveCard(ctx, draft, inPlace);
      await this.openDistrict(ctx, draft.id, order.index, fix);
      return true;
    }
    const match = matchPlaces(query, places, str(order.region_id) || null);
    if (match.pick) {
      await this.clearInput(ctx);
      const next = applyPlacePick(previews, order.index, match.pick);
      if (!next || !(await this.saveOrders(draft, next))) {
        await this.explainState(ctx, draft.id);
        return true;
      }
      await this.moveCard(ctx, draft, inPlace);
      if (fix) await this.continueFix(ctx, draft, order.index);
      else await this.showPreview(ctx, draft);
      return true;
    }
    if (!match.options.length) {
      await this.note(ctx, placeNotFoundText(query));
      return true;
    }
    const next = previews.map((o) =>
      o.index === order.index ? { ...o, place_options: match.options } : o,
    );
    if (!(await this.saveOrders(draft, next))) {
      await this.clearInput(ctx);
      await this.explainState(ctx, draft.id);
      return true;
    }
    const current = next.find((o) => o.index === order.index)!;
    const rows: InlineKeyboardButton[][] = [];
    for (const [k, place] of match.options.entries()) {
      rows.push([
        await this.button(
          ctx,
          draft,
          placeLabel(place),
          AI_ORDER_ACTIONS.placePick,
          { o: order.index, k, did: place.id, ...(fix ? { w: 1 } : {}) },
        ),
      ]);
    }
    rows.push(
      ...(fix
        ? await this.fixNavRows(ctx, draft, current)
        : [
            [await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back)],
          ]),
    );
    const body = placeOptionsText(order.index, query);
    await this.moveCard(ctx, draft, inPlace);
    // Kutish davom etadi — operator boshqacha yozishi mumkin.
    await this.show(
      ctx,
      draft,
      fix
        ? `${fixHeader(current, fixSteps(current), fix.done)}\n\n${body}`
        : body,
      rows,
      'HTML',
    );
    return true;
  }

  /**
   * «✅ Ha, … to'g'ri» — kichik narx tasdiqlandi (`{o, p, w?}`; `p` — tugma
   * ko'rsatgan narx, o'zgargan bo'lsa yozilmaydi) → usta davom etadi.
   */
  async confirmPrice(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const order = previews.find((o) => o.index === payload.o);
    const next = order
      ? applyPriceConfirm(previews, order.index, payload.p)
      : null;
    if (order && fixModeOf(payload)) {
      if (next && !(await this.saveOrders(draft, next))) {
        await this.explainState(ctx, draft.id);
        return;
      }
      await this.continueFix(ctx, draft, order.index);
      return;
    }
    await this.saveAndShow(ctx, draft, next);
  }

  /** Yozilgan nom bo'yicha nomzod tanlandi (`{o, k, did}`) → tuman + viloyat. */
  async pickPlace(
    ctx: BotContext,
    draftId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.clearInput(ctx);
    const draft = await this.editableDraft(ctx, draftId, payload.o);
    if (!draft) return;
    const previews = (draft.orders ?? []) as AiPreviewOrder[];
    const order = previews.find((o) => o.index === payload.o);
    const list = order ? placeOptionsOf(order.place_options) : [];
    const candidate = Number.isInteger(payload.k)
      ? list[payload.k as number]
      : undefined;
    // `did` — tugma ko'rsatgan tuman; ro'yxat almashgan bo'lsa yozilmaydi.
    const place =
      candidate && candidate.id === payload.did ? candidate : undefined;
    const next =
      order && place ? applyPlacePick(previews, order.index, place) : null;
    if (order && fixModeOf(payload)) {
      if (next && !(await this.saveOrders(draft, next))) {
        await this.explainState(ctx, draft.id);
        return;
      }
      await this.continueFix(ctx, draft, order.index);
      return;
    }
    await this.saveAndShow(ctx, draft, next);
  }

  /** «🔎 Qidirish» so'rovi → my-products → natijalar oynasi. */
  private async searchInput(
    ctx: BotContext,
    draft: TelegramAiDraft,
    input: AiInputState,
    text: string,
  ): Promise<boolean> {
    const found = findItem(
      (draft.orders ?? []) as AiPreviewOrder[],
      input.o,
      input.i,
    );
    if (!found) {
      await this.clearInput(ctx);
      return false;
    }
    // Javob qabul qilindi — u va eski izohlar o'chiriladi (chat toza).
    const inPlace = await this.consumeAnswer(ctx, draft);
    const query = text.replace(/\s+/g, ' ').trim();
    if (
      query.length < AI_SEARCH_MIN_CHARS ||
      query.length > AI_SEARCH_MAX_CHARS
    ) {
      await this.note(ctx, AI_SEARCH_BAD_QUERY_TEXT);
      return true;
    }
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        ctx.fromId ?? ctx.chatId,
        'GET',
        `/product/my-products?search=${encodeURIComponent(query)}&page=1&limit=${AI_PICK_PAGE_SIZE}`,
      );
    } catch (error) {
      // Parol almashtirish — router aniq ko'rsatma beradi.
      if (error instanceof BotPasswordChangeRequiredError) throw error;
      this.logger.warn(
        `ai draft ${draft.id}: mahsulot qidiruvi — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.note(ctx, AI_SEARCH_FAILED_TEXT);
      return true;
    }
    if (res.status >= 400) {
      await this.note(ctx, AI_SEARCH_FAILED_TEXT);
      return true;
    }
    const { options: results, total } = productPageFromSearch(res.body);
    const orders = applySearchResults(
      (draft.orders ?? []) as AiPreviewOrder[],
      input.o,
      input.i,
      results,
      { query, page: 1, total },
    );
    if (!(await this.saveOrders(draft, orders))) {
      await this.clearInput(ctx);
      await this.explainState(ctx, draft.id);
      return true;
    }
    // Kutish davom etadi (`showPicker` qayta qo'yadi): operator darhol
    // boshqa nom yozishi mumkin.
    const order = orders.find((o) => o.index === input.o)!;
    await this.moveCard(ctx, draft, inPlace);
    await this.showPicker(
      ctx,
      draft,
      order,
      input.i,
      's',
      query,
      input.w === true ? {} : null,
    );
    return true;
  }

  /**
   * Tanlash oynasi: ro'yxat (AI nomzodlari ≤5 yoki qidiruv / katalog sahifasi
   * ≤8, narxi bilan) + ◀️ ▶️ + 🔎 Qidirish / 📚 Katalog + 📝 Nomi bilan (faqat
   * topilmagan AI qatori) + ↩️ Orqaga.
   */
  private async showPicker(
    ctx: BotContext,
    draft: TelegramAiDraft,
    order: AiPreviewOrder,
    itemIndex: number,
    source: AiPickSource,
    query?: string,
    fix: AiFixMode = null,
  ): Promise<void> {
    const item = order.items![itemIndex];
    const options = itemOptions(item, source);
    // Usta rejimi (`w`) hamma tugmada — tanlovdan keyin keyingi bo'shliq.
    const ref = { o: order.index, i: itemIndex, ...(fix ? { w: 1 } : {}) };
    const rows: InlineKeyboardButton[][] = [];
    for (const [k, option] of options.entries()) {
      rows.push([
        await this.button(
          ctx,
          draft,
          optionLabel(option),
          AI_ORDER_ACTIONS.pick,
          // `pid` — eski xabardagi tugma boshqa ro'yxatdan tanlamasin.
          { ...ref, s: source, k, pid: option.id },
        ),
      ]);
    }
    if (source === 's') {
      const page = Math.max(1, Math.trunc(Number(item.search_page) || 1));
      const total = Math.max(0, Math.trunc(Number(item.search_total) || 0));
      const nav: InlineKeyboardButton[] = [];
      if (page > 1) {
        nav.push(
          await this.button(ctx, draft, '◀️', AI_ORDER_ACTIONS.page, {
            ...ref,
            p: page - 1,
          }),
        );
      }
      if (page * AI_PICK_PAGE_SIZE < total) {
        nav.push(
          await this.button(ctx, draft, '▶️', AI_ORDER_ACTIONS.page, {
            ...ref,
            p: page + 1,
          }),
        );
      }
      if (nav.length) rows.push(nav);
    }
    const searching = source === 's' && Boolean(str(item.search_query));
    rows.push([
      await this.button(
        ctx,
        draft,
        searching ? '🔎 Qayta qidirish' : '🔎 Qidirish',
        AI_ORDER_ACTIONS.find,
        ref,
      ),
      await this.button(
        ctx,
        draft,
        '📚 Katalog',
        AI_ORDER_ACTIONS.catalog,
        ref,
      ),
    ]);
    // «Nomi bilan» — faqat katalogda topilmagan AI qatori (almashtirish /
    // qo'shishda emas); qo'shilgan qatorni o'chirish mumkin.
    if (!item.product_id && !item.pending_add) {
      rows.push([
        await this.button(
          ctx,
          draft,
          '📝 Nomi bilan qoldirish',
          AI_ORDER_ACTIONS.keep,
          ref,
        ),
      ]);
    }
    if (item.pending_add && (order.items ?? []).length > 1) {
      rows.push([
        await this.button(
          ctx,
          draft,
          "🗑 Qatorni o'chirish",
          AI_ORDER_ACTIONS.removeItem,
          ref,
        ),
      ]);
    }
    if (fix) {
      rows.push(...(await this.fixNavRows(ctx, draft, order)));
    } else {
      rows.push([
        await this.button(ctx, draft, '↩️ Orqaga', AI_ORDER_ACTIONS.back),
      ]);
    }
    const picker = pickerText(order, item, source, options, query);
    await this.show(
      ctx,
      draft,
      fix
        ? `${fixHeader(order, fixSteps(order), fix.done)}\n\n${picker}`
        : picker,
      rows,
      'HTML',
    );
    // Oyna ochiq turganda yozilgan nom — qidiruv («🔎» ni bosmasdan).
    await this.awaitSearch(ctx, draft, order.index, itemIndex, fix);
  }

  /** Keyingi oddiy matn — shu item uchun mahsulot qidiruvi. */
  private async awaitSearch(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orderIndex: number,
    itemIndex: number,
    fix: AiFixMode,
  ): Promise<void> {
    if (!this.sessions) return;
    const state: AiInputState = {
      draft_id: draft.id,
      kind: 'search',
      o: orderIndex,
      i: itemIndex,
      ...(fix ? { w: true } : {}),
      at: Date.now(),
    };
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
      state: { ...s.state, ai_input: state },
    }));
  }

  /** Preview kartasi (joriy `orders` bilan) va tugmalari. */
  private async showPreview(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    // Bir nechta buyurtmali (eski) qoralama — kartalarga bo'linadi.
    if (this.splittable(draft)) {
      await this.publishCards(ctx, draft);
      return;
    }
    await this.renderCard(ctx, draft);
    await this.refreshSummary(ctx, draft);
  }

  /** Karta (yoki eski ko'p buyurtmali ro'yxat) — matn va tugmalar. */
  private async renderCard(
    ctx: BotContext,
    draft: TelegramAiDraft,
    note?: string,
  ): Promise<void> {
    const text = this.previewText(draft);
    await this.show(
      ctx,
      draft,
      note ? `${text}\n\n${note}` : text,
      await this.previewRows(ctx, draft),
      'HTML',
    );
  }

  /**
   * Bitta buyurtma — Beepost kabi karta (ega 2026-12-09); bo'linmagan eski
   * qoralama — avvalgi ro'yxat. Hamyon qatori — faqat yakka kartada (guruhda
   * u xulosada).
   */
  private previewText(draft: TelegramAiDraft): string {
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    if (orders.length !== 1 || !this.orderCards) {
      return this.withWalletLine(draft, aiPreviewText(orders));
    }
    const total = cardTotalOf(draft);
    const text = aiOrderCardText(orders[0], total);
    return total > 1 ? text : this.withWalletLine(draft, text);
  }

  /** Bir nechta buyurtma, hali hech biri ai-confirm'ga yuborilmagan. */
  private splittable(draft: TelegramAiDraft): boolean {
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    return (
      this.orderCards &&
      draft.status === 'preview' &&
      orders.length > 1 &&
      !orders.some(confirmAttempted)
    );
  }

  /**
   * Tahlil natijasi — har buyurtma alohida karta (ega 2026-12-09, Beepost
   * kabi): bir nechta buyurtma bo'lsa qoralama bo'linadi (birinchisi shu
   * qoralamada, qolganlari yangi qoralamalarda — har biri o'z tugmalari,
   * ustasi va «✅ Yaratish» i bilan). Kartalar shu chatning ochiq guruhiga
   * qo'shiladi; guruhda 2+ karta bo'lsa xulosa eng pastga ko'chadi.
   * Chat bo'yicha ketma-ket (parallel tahlillar bitta guruhga).
   */
  private async publishCards(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    if (!this.orderCards) {
      await this.renderCard(ctx, draft);
      return;
    }
    const key = String(draft.chat_id ?? ctx.chatId);
    const run = (this.publishing.get(key) ?? Promise.resolve()).then(() =>
      this.doPublishCards(ctx, draft),
    );
    const tail = run.catch(() => undefined);
    this.publishing.set(key, tail);
    try {
      await run;
    } finally {
      if (this.publishing.get(key) === tail) this.publishing.delete(key);
    }
  }

  private async doPublishCards(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    const batch =
      metaOf(draft.input).batch ?? (await this.activeBatch(draft)) ?? draft.id;
    const cards = await this.splitCards(draft, batch);
    if (!cards) {
      // Orada holati o'zgardi (bekor / yaratilmoqda) — o'sha holat ko'rinadi.
      return;
    }
    for (const card of cards) await this.renderCard(ctx, card);
    await this.placeSummary(ctx, batch, true);
  }

  /**
   * Qoralamani kartalarga bo'ladi va guruhni yozadi. Bo'linmaydigan
   * (bitta buyurtma / yuborilgan) — o'zi; avval bo'lingan bo'lsa — o'zi va
   * undan chiqqan kartalar. `null` — qoralama orada `preview` dan chiqdi.
   * Bola kartalar id'si tahlil va buyurtma indeksidan deterministik
   * (tiklashda takror qo'shilmaydi); `index` saqlanadi (ai-confirm kaliti).
   */
  private async splitCards(
    draft: TelegramAiDraft,
    batch: string,
  ): Promise<TelegramAiDraft[] | null> {
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    const meta = metaOf(draft.input);
    if (!this.splittable(draft)) {
      if (meta.batch !== batch) {
        await this.mergeMeta(draft.id, { batch });
        draft.input = { ...(draft.input ?? {}), meta: { ...meta, batch } };
      }
      const siblings: TelegramAiDraft[] = [];
      for (const id of (meta.cards ?? []).filter((id) => id !== draft.id)) {
        const row = await this.drafts.findOne({ where: { id } });
        if (row?.status === 'preview') siblings.push(row);
      }
      return [draft, ...siblings];
    }
    const cardMeta: TelegramAiDraftMeta = { ...meta };
    delete cardMeta.parts;
    delete cardMeta.collecting;
    delete cardMeta.cards;
    delete cardMeta.summary_id;
    cardMeta.batch = batch;
    cardMeta.of = orders.length;
    const rest = orders.slice(1);
    const ids = rest.map((order) =>
      deterministicUuid(`telegram-ai-card:${draft.id}:${order.index}`),
    );
    for (const [k, order] of rest.entries()) {
      try {
        await this.drafts.insert({
          id: ids[k],
          chat_id: draft.chat_id,
          actor_user_id: draft.actor_user_id,
          status: 'preview',
          ai_draft_id: draft.ai_draft_id,
          orders: [order],
          input: { meta: cardMeta },
          expires_at: draft.expires_at,
        } as never);
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    }
    const input: TelegramAiDraftInput = {
      ...(draft.input ?? {}),
      meta: { ...meta, batch, of: orders.length, cards: [draft.id, ...ids] },
    };
    const res = await this.drafts.update({ id: draft.id, status: 'preview' }, {
      orders: [orders[0]],
      input,
      updated_at: new Date(),
    } as never);
    if (!res?.affected) {
      for (const id of ids) {
        await this.drafts
          .update({ id, status: 'preview' }, { status: 'cancelled' } as never)
          .catch(() => undefined);
      }
      return null;
    }
    draft.orders = [orders[0]];
    draft.input = input;
    const children: TelegramAiDraft[] = [];
    for (const id of ids) {
      const row = await this.drafts.findOne({ where: { id } });
      if (row) children.push(row);
    }
    return [draft, ...children];
  }

  /** Shu chatdagi oxirgi ochiq guruh (`AI_BATCH_JOIN_MS` ichida o'zgargan). */
  private async activeBatch(draft: TelegramAiDraft): Promise<string | null> {
    try {
      const row = rowsOf<{ batch: string | null }>(
        await this.drafts.query(
          `SELECT "input"->'meta'->>'batch' AS "batch"
             FROM "notification_schema"."telegram_ai_drafts"
            WHERE "chat_id" = $1 AND "actor_user_id" = $2 AND "id" <> $3
              AND "status" IN ('preview', 'creating')
              AND "expires_at" > now()
              AND ("input"->'meta'->>'batch') IS NOT NULL
              AND "updated_at" > now() - ($4::int * interval '1 millisecond')
            ORDER BY "updated_at" DESC
            LIMIT 1`,
          [draft.chat_id, draft.actor_user_id, draft.id, AI_BATCH_JOIN_MS],
        ),
      )[0];
      return row?.batch ?? null;
    } catch (error) {
      this.logger.warn(
        `ai draft ${draft.id}: ochiq guruh o'qilmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /** Guruh kartalari (yaratilish tartibida). */
  private async batchCards(
    chatId: string,
    batch: string,
  ): Promise<TelegramAiDraft[]> {
    if (!/^[0-9a-f-]{36}$/i.test(batch)) return [];
    return rowsOf<TelegramAiDraft>(
      await this.drafts.query(
        `SELECT * FROM "notification_schema"."telegram_ai_drafts"
          WHERE "chat_id" = $1 AND ("input"->'meta'->>'batch') = $2
            AND "expires_at" > now()
          ORDER BY "created_at", "id"
          LIMIT $3`,
        [chatId, batch, AI_BATCH_MAX_CARDS],
      ),
    );
  }

  /** `input.meta` ga kalitlar qo'shadi (atomar, holatdan qat'i nazar). */
  private async mergeMeta(
    draftId: string,
    patch: Partial<TelegramAiDraftMeta>,
  ): Promise<void> {
    await this.drafts.query(
      `UPDATE "notification_schema"."telegram_ai_drafts"
          SET "input" = COALESCE("input", '{}'::jsonb) || jsonb_build_object(
                'meta', COALESCE("input"->'meta', '{}'::jsonb) || $2::jsonb)
        WHERE "id" = $1`,
      [draftId, JSON.stringify(patch)],
    );
  }

  /** Karta holati o'zgardi — guruh xulosasi joyida yangilanadi. */
  private async refreshSummary(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    const batch = metaOf(draft.input).batch;
    if (batch) await this.placeSummary(ctx, batch, false);
  }

  /**
   * Guruh xulosasi (Beepost kabi): «📋 Jami / ✅ / 🟢 / 🟠» + «✅ Hammasini
   * yaratish (N)» va «❌ Hammasini bekor qilish». Faqat 2+ karta bo'lsa.
   * `relocate` — eski xulosa o'chiriladi, yangisi eng pastda (yangi kartalar
   * qo'shilganda); aks holda joyida tahrirlanadi. Xato — jim (kartalar
   * ishlayveradi).
   */
  private async placeSummary(
    ctx: BotContext,
    batch: string,
    relocate: boolean,
  ): Promise<void> {
    try {
      const head = await this.drafts.findOne({ where: { id: batch } });
      if (!head) return;
      const cards = await this.batchCards(String(head.chat_id), batch);
      if (cards.length < 2) return;
      const counts = aiBatchCounts(cards);
      const wallet = walletPreviewLine(
        walletInfoOf(metaOf(cards.at(-1)?.input).wallet),
      );
      const text = [
        aiBatchSummaryText(counts),
        ...(wallet ? [wallet] : []),
      ].join('\n\n');
      const rows: InlineKeyboardButton[][] = [];
      if (counts.ready) {
        rows.push([
          await this.button(
            ctx,
            head,
            `✅ Hammasini yaratish (${counts.ready})`,
            AI_ORDER_ACTIONS.confirmAll,
          ),
        ]);
      }
      if (counts.ready + counts.fix) {
        rows.push([
          await this.button(
            ctx,
            head,
            '❌ Hammasini bekor qilish',
            AI_ORDER_ACTIONS.cancelAll,
          ),
        ]);
      }
      const markup = { inline_keyboard: rows };
      const old = str(metaOf(head.input).summary_id);
      let messageId = '';
      if (old && !relocate) {
        const edited = await this.transport
          .editMessage(ctx.chatId, old, { text, reply_markup: markup })
          .catch(() => false);
        if (!edited) return;
        messageId = old;
      } else {
        if (old) await this.removeMessage(ctx, old);
        const sent = await ctx.reply(text, {
          ...(rows.length ? { reply_markup: markup } : {}),
        });
        messageId = sent.result?.message_id
          ? String(sent.result.message_id)
          : '';
        if (messageId) await this.mergeMeta(head.id, { summary_id: messageId });
      }
      const callbacks = rows
        .flat()
        .map((button) => button.callback_data)
        .filter((data): data is string => Boolean(data));
      if (callbacks.length && messageId) {
        await this.actions.attachMessage(callbacks, messageId);
      }
    } catch (error) {
      this.logger.warn(
        `ai guruh ${batch}: xulosa yangilanmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Xabarni o'chiradi; bo'lmasa (eski / huquq yo'q) — tugmalarini oladi. */
  private async removeMessage(
    ctx: BotContext,
    messageId: string,
  ): Promise<void> {
    const deleted =
      ctx.isPrivate &&
      (await this.transport
        .deleteMessage(ctx.chatId, messageId)
        .catch(() => false));
    if (deleted) return;
    await this.transport
      .editMessage(ctx.chatId, messageId, {
        reply_markup: { inline_keyboard: [] },
      })
      .catch(() => false);
  }

  /** «✅ Hammasini yaratish» — guruhdagi hamma tayyor kartalar (har biri o'zicha). */
  async confirmAll(ctx: BotContext, batch: string): Promise<void> {
    await this.clearInput(ctx);
    const cards = await this.batchCards(ctx.chatId, batch);
    for (const card of cards) {
      const orders = (card.orders ?? []) as AiPreviewOrder[];
      if (
        card.status === 'preview' &&
        orders.length === 1 &&
        isCreatable(orders[0]) &&
        !confirmAttempted(orders[0])
      ) {
        await this.confirm(ctx, card.id);
      }
    }
    await this.placeSummary(ctx, batch, false);
  }

  /** «❌ Hammasini bekor qilish» — guruhdagi hali ochiq kartalar. */
  async cancelAll(ctx: BotContext, batch: string): Promise<void> {
    await this.clearInput(ctx);
    const cards = await this.batchCards(ctx.chatId, batch);
    for (const card of cards) {
      if (card.status !== 'preview') continue;
      const claimed = await this.claim(card.id, ['preview'], 'cancelled');
      if (claimed) await this.showCancelled(ctx, claimed);
    }
    await this.placeSummary(ctx, batch, false);
  }

  /** O'zgargan `orders` → saqlash → preview. `null` — o'zgarish yo'q. */
  private async saveAndShow(
    ctx: BotContext,
    draft: TelegramAiDraft,
    orders: AiPreviewOrder[] | null,
  ): Promise<void> {
    if (orders && !(await this.saveOrders(draft, orders))) {
      await this.explainState(ctx, draft.id);
      return;
    }
    await this.showPreview(ctx, draft);
  }

  /**
   * Faqat hali `preview` dagi qoralamaga yoziladi: parallel «✅ Yaratish»
   * (`creating`) dan keyin tanlash yaratilayotgan ro'yxatni o'zgartirmaydi.
   */
  private async saveOrders(
    draft: TelegramAiDraft,
    orders: AiPreviewOrder[],
  ): Promise<boolean> {
    const res = await this.drafts.update(
      { id: draft.id, status: 'preview' },
      { orders, updated_at: new Date() },
    );
    if (!res?.affected) return false;
    draft.orders = orders;
    return true;
  }

  /**
   * Karta pastga (yangi xabar) ko'chadi: eski xabar o'chiriladi (chat
   * toza — bitta karta); o'chirib bo'lmasa (eski / huquq yo'q) — tugmalari
   * olib tashlanadi. `show` yangi xabar yuboradi.
   */
  private async dropCard(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<void> {
    if (!draft.message_id) return;
    const messageId = String(draft.message_id);
    draft.message_id = null;
    // Keyingi `show` (qayta o'qilgan qoralama bilan ham) o'chgan xabarni
    // tahrirlashga urinmasin — yangi xabar yuborsin.
    await this.drafts
      .update({ id: draft.id }, { message_id: null })
      .catch(() => undefined);
    const deleted =
      ctx.isPrivate &&
      (await this.transport
        .deleteMessage(ctx.chatId, messageId)
        .catch(() => false));
    if (deleted) return;
    await this.transport
      .editMessage(ctx.chatId, messageId, {
        reply_markup: { inline_keyboard: [] },
      })
      .catch(() => false);
  }

  /**
   * Operator javob yozgandan keyin: karta joyida qolsa (`inPlace`) —
   * o'sha xabar tahrirlanadi, aks holda pastga ko'chadi.
   */
  private async moveCard(
    ctx: BotContext,
    draft: TelegramAiDraft,
    inPlace: boolean,
  ): Promise<void> {
    if (!inPlace) await this.dropCard(ctx, draft);
  }

  /**
   * Chat tozaligi (Beepost kabi): kutilgan so'rovga operator yozgan javob
   * va oldingi izohlar («❌ …», «🤷 topilmadi») o'chiriladi — chatda bitta
   * karta qoladi. Faqat shaxsiy chat. `true` — karta hali eng pastda
   * (o'rtadagi hamma xabar o'chdi): joyida tahrirlash mumkin.
   */
  private async consumeAnswer(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<boolean> {
    if (!ctx.isPrivate) return false;
    const deleted = new Set<number>(await this.clearNotes(ctx));
    const answer = Number(ctx.update.message?.message_id);
    if (!Number.isInteger(answer) || answer <= 0) return false;
    const answerDeleted = await this.transport
      .deleteMessage(ctx.chatId, answer)
      .catch(() => false);
    const card = Number(draft.message_id);
    if (!answerDeleted || !Number.isInteger(card) || card <= 0) return false;
    if (answer <= card || answer - card > AI_NOTES_MAX + 1) return false;
    for (let id = card + 1; id < answer; id += 1) {
      if (!deleted.has(id)) return false;
    }
    return true;
  }

  /** Vaqtinchalik izoh (xato / topilmadi) — keyingi javobda o'chiriladi. */
  private async note(ctx: BotContext, text: string): Promise<void> {
    const sent = await ctx.reply(text);
    const id = Number(sent.result?.message_id);
    if (!this.sessions || !ctx.isPrivate || !Number.isInteger(id)) return;
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
      state: {
        ...s.state,
        ai_notes: [...notesOf(s.state?.ai_notes), id].slice(-AI_NOTES_MAX),
      },
    }));
  }

  /** Saqlangan izohlarni o'chiradi; o'chganlarining id'lari. */
  private async clearNotes(ctx: BotContext): Promise<number[]> {
    if (!this.sessions) return [];
    const session = await this.sessions.load(ctx.chatId, ctx.slug);
    const notes = notesOf(session.state?.ai_notes);
    if (!notes.length) return [];
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => {
      const state = { ...s.state };
      delete state.ai_notes;
      return { state };
    });
    const deleted: number[] = [];
    for (const id of notes) {
      if (
        await this.transport.deleteMessage(ctx.chatId, id).catch(() => false)
      ) {
        deleted.push(id);
      }
    }
    return deleted;
  }

  /** Kutilgan matn holatini va eski izohlarni tozalaydi (bo'lsa). */
  private async clearInput(ctx: BotContext): Promise<void> {
    if (!this.sessions) return;
    const session = await this.sessions.load(ctx.chatId, ctx.slug);
    if (notesOf(session.state?.ai_notes).length) await this.clearNotes(ctx);
    if (!session.state?.ai_input) return;
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => {
      const state = { ...s.state };
      delete state.ai_input;
      return { state };
    });
  }

  /**
   * Preview'ga qaytadi. `unknownOutcome` — ai-confirm natijasi noma'lum
   * (yuborilgan bo'lishi mumkin): yuborilgan buyurtmalar belgilanadi va
   * botda tuzatish yopiladi (server kaliti birinchi yukni qaytaradi).
   * Server aniq hech narsa yaratmagan holatlarda (409 / 503 / 4xx / parol)
   * belgi QO'YILMAYDI.
   */
  private async backToPreview(
    ctx: BotContext,
    draft: TelegramAiDraft,
    text: string,
    unknownOutcome = false,
  ): Promise<boolean> {
    const patch: Partial<Pick<TelegramAiDraft, 'status' | 'orders'>> = {
      status: 'preview',
    };
    if (unknownOutcome) {
      const previews = (draft.orders ?? []) as AiPreviewOrder[];
      patch.orders = markConfirmAttempted(
        previews,
        confirmSendable(previews),
        Date.now(),
        { operator_id: chosenOperatorId(metaOf(draft.input)) },
      );
    }
    if (!(await this.finish(draft, patch))) return false;
    if (patch.orders) draft.orders = patch.orders;
    await this.renderCard(ctx, draft, text);
    await this.refreshSummary(ctx, draft);
    return true;
  }

  /** AI hamyon qatori (bo'lsa) preview kartasi ostiga (HTML-escape). */
  private withWalletLine(draft: TelegramAiDraft, text: string): string {
    const line = walletPreviewLine(walletInfoOf(metaOf(draft.input).wallet));
    return line ? `${text}\n\n${escapeTelegramHtml(line)}` : text;
  }

  /**
   * Preview tugmalari: ✅ Yaratish (tayyor buyurtma bo'lsa) / «❓ … —
   * tanlash» (katalogda topilmagan mahsulotlar) / ✏️ Tuzatish / ❌ Bekor.
   */
  private async previewRows(
    ctx: BotContext,
    draft: TelegramAiDraft,
  ): Promise<InlineKeyboardButton[][]> {
    const orders = (draft.orders ?? []) as AiPreviewOrder[];
    const rows: InlineKeyboardButton[][] = [];
    if (orders.some(isCreatable)) {
      rows.push([
        await this.button(ctx, draft, '✅ Yaratish', AI_ORDER_ACTIONS.confirm),
      ]);
    }
    // Natijasi noma'lum urinishdagi (belgili) buyurtma — botda tuzatilmaydi
    // (keyingi «✅» da server birinchi yukni qaytaradi): uning 📍 / ❓
    // tugmalari yo'q. Yuborilmagan (belgisiz) buyurtmalar odatdagidek.
    // Avval kartada TO'LIQ ko'rinadiganlar (≤10 ta, ≤3900 belgi — aiPreviewCard),
    // keyin belgisizlar — tugma kartada yo'q buyurtmaga ishora qilmasin.
    const shown = orders.slice(0, aiPreviewCard(orders).shown);
    const editable = shown.filter((o) => !confirmAttempted(o));
    const locked = orders.some(confirmAttempted);
    const multi = orders.length > 1;
    // Tuman yo'q / AI ikkilangan — botda tanlanadi (viloyat ham noma'lum
    // bo'lsa — avval viloyat tugmalari).
    for (const order of editable
      .filter(needsDistrict)
      .slice(0, AI_DISTRICT_MAX_ENTRIES)) {
      rows.push([
        await this.button(
          ctx,
          draft,
          `📍 ${multi ? `${order.index + 1}) ` : ''}Tumanni tanlash`,
          AI_ORDER_ACTIONS.district,
          { o: order.index },
        ),
      ]);
    }
    for (const { order, itemIndex, item } of pickEntries(editable)) {
      rows.push([
        await this.button(
          ctx,
          draft,
          pickEntryLabel(order, item, multi),
          AI_ORDER_ACTIONS.item,
          { o: order.index, i: itemIndex },
        ),
      ]);
    }
    // «🎧 Operator» — faqat market, ro'yxat bo'lsa va natijasi noma'lum
    // urinish bo'lmasa (tanlov hamma buyurtmaga — belgilisiga ham tegardi).
    const meta = metaOf(draft.input);
    if (
      canChooseOperator(meta) &&
      storedOperators(meta).length &&
      !orders.some(outcomeUnknown)
    ) {
      rows.push([
        await this.button(
          ctx,
          draft,
          operatorButtonLabel(meta),
          AI_ORDER_ACTIONS.operator,
        ),
      ]);
    }
    // Guruhdagi karta — faqat shu buyurtma olib tashlanadi.
    const cancel = await this.button(
      ctx,
      draft,
      orders.length === 1 && (cardTotalOf(draft) > 1 || inForeignBatch(draft))
        ? '🗑 Olib tashlash'
        : '❌ Bekor',
      AI_ORDER_ACTIONS.cancel,
    );
    if (!locked) {
      return [
        ...rows,
        [
          await this.button(ctx, draft, '✏️ Tuzatish', AI_ORDER_ACTIONS.fix),
          cancel,
        ],
      ];
    }
    // Belgili buyurtma bor: ✏️ faqat belgisizlari bo'lsa; kabinet — doim.
    return [
      ...rows,
      editable.length
        ? [
            await this.button(ctx, draft, '✏️ Tuzatish', AI_ORDER_ACTIONS.fix),
            cancel,
          ]
        : [cancel],
      [this.cabinetCreateButton()],
    ];
  }

  private async fail(
    ctx: BotContext,
    draft: TelegramAiDraft,
    text: string,
    retryable: boolean,
  ) {
    if (
      !(await this.finish(draft, {
        status: 'failed',
        error: text.slice(0, 300),
      }))
    ) {
      return;
    }
    const rows: InlineKeyboardButton[][] = retryable
      ? [
          [
            await this.button(
              ctx,
              draft,
              '🔁 Qayta urinish',
              AI_ORDER_ACTIONS.retry,
            ),
            await this.button(ctx, draft, '❌ Bekor', AI_ORDER_ACTIONS.cancel),
          ],
        ]
      : [[this.cabinetCreateButton()]];
    await this.show(ctx, draft, text, rows);
  }

  /** Da'vo o'tmadi — nima uchun: eskirgan / yaratilmoqda / yaratilgan / bekor. */
  private async explainState(ctx: BotContext, draftId: string) {
    const draft = await this.drafts.findOne({ where: { id: draftId } });
    if (!draft || new Date(draft.expires_at).getTime() <= Date.now()) {
      await ctx.reply(AI_EXPIRED_TEXT);
      return;
    }
    const text: Partial<Record<TelegramAiDraftStatus, string>> = {
      creating: AI_CREATING_TEXT,
      parsing: AI_WORKING_TEXT,
      created: AI_ALREADY_CREATED_TEXT,
      cancelled: this.cancelledText((draft.orders ?? []) as AiPreviewOrder[]),
    };
    await ctx.reply(text[draft.status] ?? AI_EXPIRED_TEXT);
  }

  /**
   * Bekor qilingan qoralama matni: ai-confirm'ga yuborilgan buyurtma bo'lsa
   * (noma'lum / qisman) «hech narsa yaratilmadi» EMAS — ogohlantirish +
   * yaratilganlari.
   */
  private cancelledText(orders: AiPreviewOrder[]): string {
    if (!orders.some(confirmAttempted)) return AI_CANCELLED_TEXT;
    return [
      AI_CANCELLED_PARTIAL_TEXT,
      ...orders
        .filter((order) => order.confirm_order_id)
        .map(
          (order) =>
            `✅ ${order.index + 1}) Buyurtma ${orderNumber(order.confirm_order_id)} yaratilgan`,
        ),
    ].join('\n');
  }

  private async claim(
    draftId: string,
    from: TelegramAiDraftStatus[],
    to: TelegramAiDraftStatus,
  ): Promise<TelegramAiDraft | null> {
    if (!/^[0-9a-f-]{36}$/i.test(draftId)) return null;
    const rows = rowsOf<TelegramAiDraft>(
      await this.drafts.query(
        `UPDATE "notification_schema"."telegram_ai_drafts"
            SET "status" = $3, "worker_at" = NULL, "worker_token" = NULL,
                "updated_at" = now()
          WHERE "id" = $1 AND "status" = ANY($2::varchar[]) AND "expires_at" > now()
        RETURNING *`,
        [draftId, from, to],
      ),
    );
    return rows[0] ?? null;
  }

  /**
   * (BOT-3b) Yakuniy yozuv. Ishchi olgan qoralama — faqat da'vo tokeni hali
   * SHU ish bo'lsa (`worker_token`): qotgan deb tiklangan / qayta urinilgan
   * qoralamaning kech natijasi tashlanadi (xabar ham tahrirlanmaydi) — AI
   * natijasi ustidan yozilmaydi, buyurtma ikki marta yaratilmaydi. Da'vo
   * tugaydi (`worker_*` NULL). `false` — natija tashlandi.
   */
  private async finish(
    draft: TelegramAiDraft,
    patch: Partial<
      Pick<
        TelegramAiDraft,
        'status' | 'orders' | 'ai_draft_id' | 'error' | 'results' | 'input'
      >
    >,
  ): Promise<boolean> {
    const values = {
      ...patch,
      worker_at: null,
      worker_token: null,
      updated_at: new Date(),
    };
    if (
      patch.status === 'preview' &&
      !PREVIEW_FROM_STATUSES.includes(draft.status)
    ) {
      this.logger.warn(
        `ai draft ${draft.id}: preview'ga qaytarilmadi (qoralama ${draft.status})`,
      );
      return false;
    }
    const applied = () => {
      draft.worker_token = null;
      if (patch.status) draft.status = patch.status;
      return true;
    };
    if (!draft.worker_token) {
      // Da'vo bo'shatilgan (shu ish oldingi `finish` bilan) — yozuv faqat
      // qoralama hali biz bilgan holatda bo'lsa: orada yangi da'vo
      // (masalan «✅» → `creating`) yoki yakuniy holat ustidan yozilmaydi.
      const res = await this.drafts.update(
        { id: draft.id, status: draft.status },
        values as never,
      );
      if (res?.affected) return applied();
      this.logger.warn(
        `ai draft ${draft.id}: yozuv tashlandi (qoralama ${draft.status} emas)`,
      );
      return false;
    }
    const res = await this.drafts.update(
      {
        id: draft.id,
        worker_token: draft.worker_token,
        ...(patch.status === 'preview'
          ? { status: In(PREVIEW_FROM_STATUSES) }
          : {}),
      },
      values as never,
    );
    if (res?.affected) return applied();
    this.logger.warn(
      `ai draft ${draft.id}: natija kech keldi (qoralama boshqa holatda) — tashlandi`,
    );
    return false;
  }

  private async button(
    ctx: BotContext,
    draft: TelegramAiDraft,
    text: string,
    action: string,
    extra: Record<string, unknown> = {},
  ): Promise<InlineKeyboardButton> {
    return {
      text,
      callback_data: await this.actions.create({
        chatId: ctx.chatId,
        action,
        actorUserId: String(draft.actor_user_id),
        // (AI ack B3) `extra` — masalan «✅ Ha» ning `acks` ro'yxati (PII yo'q).
        payload: { ...extra, draft_id: draft.id },
        oneShot: false,
      }),
    };
  }

  /** Qoralama xabarini tahrirlaydi (bo'lmasa — yangi xabar), tugmalarni bog'laydi. */
  private async show(
    ctx: BotContext,
    draft: TelegramAiDraft,
    text: string,
    rows: InlineKeyboardButton[][],
    parseMode?: 'HTML',
  ): Promise<void> {
    const markup = { inline_keyboard: rows };
    let messageId = draft.message_id ? String(draft.message_id) : '';
    const edited = messageId
      ? await this.transport
          .editMessage(ctx.chatId, messageId, {
            text,
            reply_markup: markup,
            ...(parseMode ? { parse_mode: parseMode } : {}),
          })
          .catch(() => false)
      : false;
    if (!edited) {
      const sent = await ctx.reply(text, {
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(rows.length ? { reply_markup: markup } : {}),
      });
      messageId = sent.result?.message_id ? String(sent.result.message_id) : '';
      if (messageId) {
        draft.message_id = messageId;
        // Xabar YETKAZILDI — id ni saqlash yiqilsa ham `show` muvaffaqiyatli
        // (aks holda ishchi tiklashda natijani ikkinchi marta yuborardi).
        await this.drafts
          .update({ id: draft.id }, { message_id: messageId })
          .catch((error: unknown) =>
            this.logger.warn(
              `ai draft ${draft.id}: message_id saqlanmadi — ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
      }
    }
    const callbacks = rows
      .flat()
      .map((button) => button.callback_data)
      .filter((data): data is string => Boolean(data));
    if (callbacks.length && messageId) {
      await this.actions.attachMessage(callbacks, messageId);
    }
  }
}
