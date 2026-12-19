import {
  SALARY_VIA_PAYOUT_MESSAGE,
  escapeTelegramHtml,
  type AiCashIntentReceipt,
  type CashIntentCardRef,
  type CashIntentCategoryRef,
  type CashIntentConvertDirection,
  type CashIntentMethod,
  type CashIntentOperation,
} from '@app/common';
import { ExpenseCategory } from '@app/common/enums';

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — sof funksiyalar: qoralama
 * ko'rinishi, yetishmayotgan maydonlar, summa o'qish, endpoint so'rovi va
 * shubhali holat sabablari. Pul yozuvi faqat MAVJUD endpointlar orqali.
 */

const esc = escapeTelegramHtml;

export type CashierOperation = CashIntentOperation;
export type CashierMethod = CashIntentMethod;
export type CashierCounterpartyType = 'market' | 'courier' | 'branch' | 'staff';

export interface CashierRef {
  id: string;
  title: string;
  balance?: number | null;
}

export interface CashierCandidate {
  type: CashierCounterpartyType;
  id: string;
  name: string;
  balance: number | null;
  /** Gateway: nom faqat o'xshash (aniq ham, yaqin ham emas) — avtomatik tanlanmaydi. */
  weak?: boolean;
}

export interface CashierChecks {
  duplicate_photo: boolean;
  duplicate_reference: boolean;
  similar_recent: Array<{
    kind: string;
    id: string;
    amount: number;
    created_at: string;
    comment: string | null;
  }>;
  amount_mismatch: boolean;
  receipt_card_match: { side: string; card_id: string } | null;
  card_mismatch: boolean;
}

export interface CashierReceiptSettings {
  manual_expense?: { photo_required?: boolean };
  hq_transfer?: { photo_required?: boolean };
}

export interface CashierCounterpartyMatch {
  kind: 'switched' | 'other_type' | 'ambiguous' | 'not_found' | 'guessed';
  /** Izoh faqat shu amalda ko'rinadi (admin amalni o'zgartirsa — yo'q). */
  operation: CashierOperation;
  types: CashierCounterpartyType[];
  /** Aniq mos yo'q, faqat yaqin nom (kirillda / harf xatosi). */
  near?: boolean;
}

export type CashierCardSlot = 'card' | 'from_card' | 'to_card';

/** Gateway: karta nega tanlanmagani va ehtimoliy kartalar (tugmalarda oldin). */
export interface CashierCardMatch {
  reason: 'unnamed' | 'ambiguous' | 'receipt_conflict';
  card_ids: string[];
}

/**
 * (ega 2026-12-19) Nom ham kartaga, ham kuryer / filial / marketga mos —
 * bot avval qaysi biri ekanini so'raydi (`direction`: pul shu nomdan / nomga).
 */
export interface CashierNameConflict {
  name: string;
  direction: 'from' | 'to';
  card_ids: string[];
  types: CashierCounterpartyType[];
}

/** `POST /finance/cash-assistant/parse` javobining saqlanadigan qismi. */
export interface CashierParse {
  ai_error: string | null;
  receipt: AiCashIntentReceipt | null;
  checks: CashierChecks | null;
  candidates: CashierCandidate[];
  /** «Marketga o'tkazma» da pul tushgan market qidiruvi natijasi. */
  market_candidates?: CashierCandidate[];
  /**
   * (2026-12-17) Gateway kontragent nomini market / kuryer / filial
   * ro'yxatidan qidirgan natija — kartada izoh (eski qoralamada yo'q).
   */
  counterparty_match?: CashierCounterpartyMatch | null;
  /** (2026-12-19) Aniq aytilmagan kartalar (eski qoralamada yo'q). */
  card_match?: Partial<Record<CashierCardSlot, CashierCardMatch>> | null;
  name_conflict?: CashierNameConflict | null;
  /** «📋 Ro'yxatdan tanlash» ning oxirgi sahifasi (tanlov shu yerdan ham). */
  list_candidates?: CashierCandidate[];
  categories: CashIntentCategoryRef[];
  cards: CashIntentCardRef[];
  receipt_settings: CashierReceiptSettings | null;
  photo_sha256: string | null;
  confidence: number | null;
}

/** Tahrirlanadigan joriy qiymatlar (tasdiqda shu yuboriladi). */
export interface CashierProposal {
  operation: CashierOperation;
  /** Admin MATNIDAGI summa (AI o'qigan). */
  typed_amount: number | null;
  /** Chekdagi summa. */
  receipt_amount: number | null;
  /** Ikkalasi farq qilsa admin tanlovi (ega qarori 4). */
  amount_choice: 'typed' | 'receipt' | null;
  /** «✏️ Summa» bilan qo'lda kiritilgan — hammasidan ustun. */
  manual_amount: number | null;
  method: CashierMethod | null;
  convert_direction: CashIntentConvertDirection | null;
  category_id: string | null;
  card_id: string | null;
  from_card_id: string | null;
  to_card_id: string | null;
  /** Tanlangan market / kuryer / filial / xodim. */
  counterparty: CashierRef | null;
  /** AI o'qigan nom (xarajatda — firma, izohga yoziladi). */
  counterparty_query: string | null;
  /** «Marketga o'tkazma» da pul tushgan market. */
  market: CashierRef | null;
  /** AI o'qigan market nomi («Farg'ona - 8810» → «8810»), tanlanmagan bo'lsa ko'rinadi. */
  market_query?: string | null;
  comment: string | null;
  /**
   * AI «Xodimlar oyligi» (`salary`) kategoriyasini tanlagan edi — bot uni
   * qabul qilmaydi (`category_id` bo'sh), karta maosh ilovada to'lanishini
   * aytadi (BE #863: kassa chiqimi `salary` bilan rad etiladi).
   */
  salary_hint?: boolean;
  /** «Kamola» — karta yoki kuryer ekani hal bo'ldi (tugma yoki qo'lda tuzatish). */
  name_checked?: boolean;
  /** Admin nomni almashtirgan bo'lsa — bot dastlab o'qigan nom («» — yo'q edi). */
  read_name?: string;
  /** Admin o'zi yozgan izoh. */
  manual_comment?: string;
  /** Admin qo'lda o'zgartirganlari — davom xabarida yo'qolmasin. */
  picked?: CashierPicked;
}

export type CashierPickKey =
  | 'operation'
  | 'method'
  | 'convert_direction'
  | 'category_id'
  | 'card_id'
  | 'from_card_id'
  | 'to_card_id'
  | 'counterparty'
  | 'market';

/** `from` — bot o'qigani (nom bo'lsa — o'qilgan nom), `to` — admin tanlagani. */
export interface CashierPick {
  from: string | null;
  to: string | CashierRef;
  type?: CashierCounterpartyType;
  /** Kartada: o'sha paytdagi ehtimoliy kartalar (o'qilgani o'zgarganini bilish uchun). */
  hint?: string;
}
export type CashierPicked = Partial<Record<CashierPickKey, CashierPick>>;

/** Yopilgan kartadan davom xabariga o'tadigan qo'lda tanlovlar. */
export type CashierCarry = Pick<
  CashierProposal,
  | 'picked'
  | 'manual_amount'
  | 'amount_choice'
  | 'name_checked'
  | 'read_name'
  | 'manual_comment'
  | 'counterparty_query'
> & { conflict_name: string | null };

/**
 * Maosh xarajat qilib yozilmaydi: finance `salary` kategoriyali kassa
 * chiqimini 400 bilan rad etadi. (ega 2026-12-19) Botda alohida amal bor —
 * «Maosh / avans» (`salary_payment`, ilovadagi «Maosh to'lash» yo'li).
 */
export const CASHIER_SALARY_TEXT =
  "💼 Maosh xarajat qilib yozilmaydi. «✏️ Tuzatish» → «🔀 Amal turi» → «💼 Maosh / avans» ni tanlang: xodim tanlanadi, summa uning maosh hisobidan ayriladi. Boshqa xarajat bo'lsa — boshqa kategoriya tanlang.";

/** Kategoriya daftarda `salary` («Xodimlar oyligi») — bot orqali chiqim yo'q. */
export function isSalaryCategory(
  categories: readonly CashIntentCategoryRef[],
  id: string | null | undefined,
): boolean {
  if (!id) return false;
  return categories.some(
    (c) => c.id === id && c.ledger_category === ExpenseCategory.SALARY,
  );
}

/** Botda tanlash mumkin bo'lgan kategoriyalar (maoshsiz). */
export function pickableCategories(
  categories: readonly CashIntentCategoryRef[],
): CashIntentCategoryRef[] {
  return categories.filter((c) => c.ledger_category !== ExpenseCategory.SALARY);
}

/** Server rad etgan sabab — maosh kategoriyasi (eski qoralama, ro'yxatda belgisiz). */
export function isSalaryRejection(message: string): boolean {
  return Boolean(message) && message.includes(SALARY_VIA_PAYOUT_MESSAGE);
}

export const OPERATION_LABELS: Record<CashierOperation, string> = {
  expense: '💸 Xarajat (kassadan chiqim)',
  market_payment: "🏪 Marketga to'lov",
  courier_receive: '🛵 Kuryerdan qabul',
  branch_receive: '🏢 Filialdan qabul',
  salary_payment: '💼 Maosh / avans',
  card_transfer: "🔁 Kartadan kartaga o'tkazma",
  card_convert: '💱 Karta ↔ naqd',
  unknown: '❔ Aniqlanmadi',
};

/**
 * (ega 2026-12-17) Karta rangi — BOSH KASSAGA ta'sir: 🟥 xarajat, 🟧 marketga
 * to'lov (chiqim), 🟫 xodimga maosh / avans (chiqim), 🟩 kuryer / filialdan
 * kirim, 🟦 o'tkazma (bosh kassaga tegmaydi), 🟪 kartalar orasida / naqd ↔
 * karta, ⬜ aniqlanmagan / bekor.
 * Xodim kartani o'qimasdan bir qarashda ajratadi; AI xato qilsa rang
 * «kutilganidek emas» bo'lib ko'rinadi.
 */
export interface CashierLook {
  mark: string;
  title: string;
  effect: string;
  sign: '−' | '+' | '';
}

/** Kuryer / filialdan «Marketga o'tkazma» (Click marketga). */
export const isMarketTransfer = (
  p: Pick<CashierProposal, 'operation' | 'method'>,
): boolean =>
  p.method === 'card_to_market' &&
  (p.operation === 'courier_receive' || p.operation === 'branch_receive');

export function cardLook(
  p: Pick<CashierProposal, 'operation' | 'method' | 'convert_direction'>,
): CashierLook {
  if (isMarketTransfer(p)) {
    return {
      mark: '🟦',
      title:
        p.operation === 'courier_receive'
          ? "O'tkazma: kuryer → market"
          : "O'tkazma: filial → market",
      effect: 'bosh kassaga tegmaydi',
      sign: '',
    };
  }
  switch (p.operation) {
    case 'expense':
      return {
        mark: '🟥',
        title: 'Xarajat',
        effect: 'bosh kassadan chiqadi',
        sign: '−',
      };
    case 'market_payment':
      return {
        mark: '🟧',
        title: "Marketga to'lov",
        effect: 'bosh kassadan chiqadi, market qarzi yopiladi',
        sign: '−',
      };
    case 'salary_payment':
      return {
        mark: '🟫',
        title: 'Maosh / avans',
        effect: 'bosh kassadan chiqadi, xodim maosh hisobidan ayriladi',
        sign: '−',
      };
    case 'courier_receive':
      return {
        mark: '🟩',
        title: 'Kuryerdan kirim',
        effect: 'bosh kassaga kiradi',
        sign: '+',
      };
    case 'branch_receive':
      return {
        mark: '🟩',
        title: 'Filialdan kirim',
        effect: 'bosh kassaga kiradi',
        sign: '+',
      };
    case 'card_transfer':
      return {
        mark: '🟪',
        title: 'Kartadan kartaga',
        effect: "kartalar orasida, jami o'zgarmaydi",
        sign: '',
      };
    case 'card_convert':
      return {
        mark: '🟪',
        title:
          p.convert_direction === 'card_to_cash'
            ? 'Karta → naqd'
            : p.convert_direction === 'cash_to_card'
              ? 'Naqd → karta'
              : 'Naqd ↔ karta',
        effect: "kassa ichida, jami o'zgarmaydi",
        sign: '',
      };
    default:
      return {
        mark: '⬜',
        title: 'Amal aniqlanmadi',
        effect: 'amal turini tanlang',
        sign: '',
      };
  }
}

/** Kartaning ikki birinchi qatori: rangli sarlavha va ishorali summa. */
export function bannerLines(
  p: Pick<CashierProposal, 'operation' | 'method' | 'convert_direction'>,
  amount: number | null,
  mark?: string,
): [string, string] {
  const look = cardLook(p);
  const sum =
    amount === null
      ? 'Summa: — (yozilmagan)'
      : `${look.sign ? `${look.sign} ` : ''}${formatSum(amount)} so'm`;
  return [
    `${(mark ?? look.mark).repeat(3)} <b>${esc(look.title)}</b>`,
    `<b>${sum}</b> — ${look.effect}`,
  ];
}

/** Bekor qilingan karta — kulrang sarlavha, summa ustidan chiziq. */
export function cancelledBanner(p: CashierProposal | null): string | null {
  if (!p?.operation) return null;
  const look = cardLook(p);
  const amount = effectiveAmount(p);
  return [
    `${'⬜'.repeat(3)} <b>${esc(look.title)}</b> — bekor qilindi`,
    ...(amount === null ? [] : [`<s>${formatSum(amount)} so'm</s>`]),
  ].join('\n');
}

const nameClip = (value: unknown, max: number): string => {
  const text =
    typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

/**
 * (ega 2026-12-17) «Tasdiqlash» o'rniga AYNAN bajariladigan amal — xodim
 * bosayotgan paytda o'qiydi (oxirgi tekshiruv): «✅ To'lash: eBaazar —
 * 15 000 naqd». Uzun nom qisqartiriladi (kartaning o'zida to'liq).
 */
export function confirmLabel(
  p: CashierProposal,
  parse: Pick<CashierParse, 'cards'>,
): string {
  const amount = effectiveAmount(p);
  const sum = amount === null ? '' : formatSum(amount);
  const how =
    p.method === 'cash' ? ' naqd' : p.method === 'card' ? ' karta' : '';
  const who = nameClip(p.counterparty?.title, 14);
  let label: string;
  if (isMarketTransfer(p)) {
    label = `O'tkazish: ${nameClip(p.counterparty?.title, 12)} → ${nameClip(p.market?.title, 12)} ${sum}`;
  } else {
    switch (p.operation) {
      case 'expense':
        label = `Xarajat yozish: ${sum}${how}`;
        break;
      case 'market_payment':
        label = `To'lash: ${who} — ${sum}${how}`;
        break;
      case 'salary_payment':
        label = `Maosh: ${who} — ${sum}${how}`;
        break;
      case 'courier_receive':
      case 'branch_receive':
        label = `Qabul qilish: ${who} — ${sum}${how}`;
        break;
      case 'card_transfer':
        label = `O'tkazish: ${nameClip(cardName(parse.cards, p.from_card_id), 12)} → ${nameClip(cardName(parse.cards, p.to_card_id), 12)} ${sum}`;
        break;
      case 'card_convert':
        label =
          p.convert_direction === 'card_to_cash'
            ? `Kartadan naqdga: ${sum}`
            : `Naqdni kartaga: ${sum}`;
        break;
      default:
        label = 'Tasdiqlash';
    }
  }
  return `✅ ${label}`.replace(/\s+/g, ' ').trim();
}

const cardName = (
  cards: readonly CashIntentCardRef[] | undefined,
  id: string | null | undefined,
): string => {
  if (!id) return '?';
  const card = (cards ?? []).find((c) => c.id === id);
  return card?.name || (card?.last4 ? `*${card.last4}` : `#${id}`);
};

/**
 * (2026-12-17) Matnda boshqa kun («kecha», «15-dekabr») — amal BUGUNGI sana
 * bilan yoziladi (kunlik hisobotda boshqa kunga tushadi). «kechasi» (tunda)
 * — sana emas.
 */
const OTHER_DAY_RE =
  /(^|[^\p{L}])(kecha|kechagi|o['ʻ’‘`]?tgan\s+(?:kun|kuni|hafta|oy)|oldingi\s+kun|avvalgi\s+kun|вчера|позавчера|кеча|ўтган\s+кун|\d{1,2}[\s-]?(?:yanvar|fevral|mart(?!a)|aprel|may|iyun|iyul|avgust|sentabr|sentyabr|oktabr|oktyabr|noyabr|dekabr|январ|феврал|март|апрел|май|июн|июл|август|сентябр|октябр|ноябр|декабр)\p{L}*)(?![\p{L}])/iu;

export function otherDayMention(
  text: string | null | undefined,
): string | null {
  const match = OTHER_DAY_RE.exec(String(text ?? ''));
  return match ? match[2] : null;
}

export const METHOD_LABELS: Record<CashierMethod, string> = {
  cash: '💵 Naqd',
  card: '💳 Karta',
  card_to_market: "🏪 Marketga o'tkazma",
};

export const CONVERT_LABELS: Record<CashIntentConvertDirection, string> = {
  card_to_cash: '💳→💵 Kartadan naqdga',
  cash_to_card: '💵→💳 Naqddan kartaga',
};

export const COUNTERPARTY_TYPE: Partial<
  Record<CashierOperation, CashierCounterpartyType>
> = {
  market_payment: 'market',
  courier_receive: 'courier',
  branch_receive: 'branch',
  salary_payment: 'staff',
};

export const OPERATION_BY_TYPE: Record<
  CashierCounterpartyType,
  CashierOperation
> = {
  market: 'market_payment',
  courier: 'courier_receive',
  branch: 'branch_receive',
  staff: 'salary_payment',
};

export const COUNTERPARTY_LABELS: Record<CashierCounterpartyType, string> = {
  market: 'Market',
  courier: 'Kuryer',
  branch: 'Filial',
  staff: 'Xodim',
};

/** Shu summadan katta amal — superadminga xabar (env bilan o'zgaradi). */
export const BOT_CASHIER_ALERT_AMOUNT_DEFAULT = 10_000_000;
/** Chek shu kundan eski bo'lsa — shubhali. */
export const RECEIPT_OLD_DAYS = 3;
/** Summalar farqi shundan katta bo'lsa — «farq» (gateway bilan bir xil). */
const AMOUNT_TOLERANCE = 1;
/** Izohga qo'shiladigan belgi (kassa tarixi va eksportda ko'rinadi). */
export const BOT_COMMENT_SUFFIX = ' · Telegram bot';
const COMMENT_MAX = 250;

const isNum = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);

/** 1500000 → «1 500 000» (kasr bo'lsa — 2 xonagacha). */
export function formatSum(value: number | null | undefined): string {
  if (!isNum(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  const [int, frac] = Math.abs(rounded).toFixed(2).split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${rounded < 0 ? '−' : ''}${grouped}${frac === '00' ? '' : `,${frac}`}`;
}

/**
 * Admin yozgan summa: «2 mln», «1,5 mln», «500 ming», «500k», «yarim
 * million», «1 500 000», «1.500.000», «2000000 so'm». Tushunarsiz — null.
 */
export function parseUzAmount(raw: string): number | null {
  const text = String(raw ?? '')
    .toLowerCase()
    .replace(/so['ʻ‘’`]?m|сум|sum|uzs/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return null;
  if (/^(yarim|ярим)\s*(mln|million|миллион|млн)$/u.test(text)) {
    return 500_000;
  }
  const match =
    /^(\d+(?:[ .,]\d+)*)\s*(mlrd|milliard|миллиард|млрд|mln|million|миллион|млн|m|ming|минг|тыс|k|к)?\.?$/u.exec(
      text,
    );
  if (!match) return null;
  const unit = match[2] ?? '';
  let numText = match[1];
  let value: number;
  if (unit) {
    // «1,5 mln» / «1.5 mln» — kasr; «1 500 ming» — guruh.
    const decimal = /^(\d+)[.,](\d{1,2})$/.exec(numText);
    value = decimal
      ? Number(`${decimal[1]}.${decimal[2]}`)
      : Number(numText.replace(/[ .,]/g, ''));
    const mult = /^(mlrd|milliard|миллиард|млрд)$/u.test(unit)
      ? 1e9
      : /^(mln|million|миллион|млн|m)$/u.test(unit)
        ? 1e6
        : 1e3;
    value *= mult;
  } else {
    // Faqat 3 xonali guruhlar ajratgich bilan («1 500 000», «1.500.000»);
    // «150000,50» — kasr.
    const cents = /^(.*\d)[.,](\d{1,2})$/.exec(numText);
    let fraction = 0;
    if (cents && !/^\d{1,3}([ .,]\d{3})+$/.test(numText)) {
      numText = cents[1];
      fraction = Number(`0.${cents[2]}`);
    }
    if (!/^\d+$/.test(numText) && !/^\d{1,3}([ .,]\d{3})+$/.test(numText)) {
      return null;
    }
    value = Number(numText.replace(/[ .,]/g, '')) + fraction;
  }
  if (!Number.isFinite(value) || value <= 0 || value >= 1e15) return null;
  return Math.round(value * 100) / 100;
}

/** Amalda ishlatiladigan summa (qo'lda > tanlov > yozilgan > chekdagi). */
export function effectiveAmount(p: CashierProposal): number | null {
  if (isNum(p.manual_amount) && p.manual_amount > 0) return p.manual_amount;
  if (needsAmountChoice(p)) return null;
  if (p.amount_choice === 'receipt' && isNum(p.receipt_amount)) {
    return p.receipt_amount;
  }
  if (isNum(p.typed_amount) && p.typed_amount > 0) return p.typed_amount;
  if (isNum(p.receipt_amount) && p.receipt_amount > 0) return p.receipt_amount;
  return null;
}

/** Chekdagi ≠ yozilgan va admin hali tanlamagan (ega qarori 4). */
export function amountsDiffer(p: CashierProposal): boolean {
  return (
    isNum(p.typed_amount) &&
    isNum(p.receipt_amount) &&
    Math.abs(p.typed_amount - p.receipt_amount) > AMOUNT_TOLERANCE
  );
}

export function needsAmountChoice(p: CashierProposal): boolean {
  return (
    amountsDiffer(p) &&
    !(isNum(p.manual_amount) && p.manual_amount > 0) &&
    p.amount_choice === null
  );
}

/** Amal uchun ruxsat etilgan usullar. */
export function methodsFor(operation: CashierOperation): CashierMethod[] {
  switch (operation) {
    case 'expense':
    case 'market_payment':
    case 'salary_payment':
      return ['cash', 'card'];
    case 'courier_receive':
    case 'branch_receive':
      return ['cash', 'card', 'card_to_market'];
    default:
      return [];
  }
}

/** Qaysi chek turi biriktiriladi (yo'q — null; API qabul qilmaydi). */
export function receiptKindFor(
  p: CashierProposal,
): 'manual_expense' | 'courier_to_hq' | 'branch_to_hq' | null {
  if (p.operation === 'expense' && p.method === 'card') return 'manual_expense';
  const transfer = p.method === 'card' || p.method === 'card_to_market';
  if (p.operation === 'courier_receive' && transfer) return 'courier_to_hq';
  if (p.operation === 'branch_receive' && transfer) return 'branch_to_hq';
  return null;
}

/** Sozlama bo'yicha chek rasmi majburiymi (rasm yo'q bo'lsa tasdiq yo'q). */
export function receiptRequired(
  p: CashierProposal,
  settings: CashierReceiptSettings | null,
): boolean {
  const kind = receiptKindFor(p);
  if (!kind || !settings) return false;
  return kind === 'manual_expense'
    ? settings.manual_expense?.photo_required === true
    : settings.hq_transfer?.photo_required === true;
}

export type CashierField =
  | 'name_kind'
  | 'operation'
  | 'amount'
  | 'amount_choice'
  | 'method'
  | 'category'
  | 'card'
  | 'from_card'
  | 'to_card'
  | 'convert_direction'
  | 'counterparty'
  | 'market'
  | 'receipt'
  | 'salary';

export const FIELD_LABELS: Record<CashierField, string> = {
  name_kind: 'nom kimniki — karta yoki kontragent',
  operation: 'amal turi',
  amount: 'summa',
  amount_choice: 'qaysi summa (chekdagi yoki yozilgan)',
  method: "to'lov usuli",
  category: 'xarajat kategoriyasi',
  card: 'qaysi karta',
  from_card: 'qaysi kartadan',
  to_card: 'qaysi kartaga',
  convert_direction: "yo'nalish (kartadan naqdga yoki aksincha)",
  counterparty: 'kim (market / kuryer / filial / xodim)',
  market: "pul tushgan market («Marketga o'tkazma»)",
  receipt: "chek rasmi (sozlama bo'yicha majburiy — rasm bilan qayta yuboring)",
  salary: 'boshqa kategoriya (maosh — alohida amal)',
};

/**
 * (ega 2026-12-19) Usul «Karta», lekin qaysi karta ekani noma'lum: ilgari
 * jimgina Asosiy kartaga yozilardi. Kartalar ro'yxati olinmagan yoki bitta
 * bo'lsa — so'ralmaydi.
 */
export function needsCard(
  p: Pick<CashierProposal, 'method' | 'card_id'>,
  cards: readonly CashIntentCardRef[] | undefined,
): boolean {
  return p.method === 'card' && !p.card_id && (cards?.length ?? 0) > 1;
}

/** Tugmalar tartibi: ehtimoliy kartalar, keyin Asosiy karta, keyin qolgani. */
export function orderCards(
  parse: Pick<CashierParse, 'cards' | 'card_match' | 'name_conflict'>,
  slot: CashierCardSlot,
): CashIntentCardRef[] {
  const first = [
    ...(parse.card_match?.[slot]?.card_ids ?? []),
    ...(parse.name_conflict?.card_ids ?? []),
  ];
  const rank = (card: CashIntentCardRef) => {
    const i = first.indexOf(card.id);
    return i >= 0 ? i : first.length + (card.is_default ? 0 : 1);
  };
  return [...parse.cards].sort((a, b) => rank(a) - rank(b));
}

/** Karta nega so'ralayotgani (kartadagi izoh). */
export function cardNote(
  p: CashierProposal,
  parse: Pick<CashierParse, 'cards' | 'card_match'>,
  missing: readonly CashierField[],
): string | null {
  const slot = (['from_card', 'to_card', 'card'] as const).find(
    (key) => missing.includes(key) && parse.card_match?.[key],
  );
  const match = slot ? parse.card_match?.[slot] : null;
  if (!match) return null;
  const names = match.card_ids
    .map((id) => cardTitle(parse.cards, id))
    .filter((name): name is string => !!name)
    .slice(0, 4)
    .map((name) => `«${name}»`)
    .join(', ');
  switch (match.reason) {
    case 'ambiguous':
      return `Aytilgan nomga bir nechta karta mos: ${names} — qaysi biri ekanini tanlang.`;
    case 'receipt_conflict':
      return `Chekdagi karta bilan yozilgan karta boshqa-boshqa: ${names} — to'g'risini tanlang.`;
    default:
      return names
        ? `Karta aniq aytilmadi. Ehtimol: ${names} — tugmadan tanlang.`
        : 'Karta aytilmadi yoki tanilmadi — tugmadan tanlang.';
  }
}

/** «Kamola» — karta yoki kuryer? Savol matni. */
export function nameConflictText(conflict: CashierNameConflict): string {
  const where = conflict.types.map((t) => TYPE_PLURAL[t]).join(' va ');
  return `«${clip(conflict.name, 60)}» nomi kartalaringizda ham, ${where} ro'yxatida ham bor. Qaysi birini nazarda tutdingiz?`;
}

/**
 * «Kamola — karta yoki kuryer?» javobi. `card`: pul yo'nalishi bo'yicha karta
 * qo'yiladi, amal turi tanlanadi (AI uni odam deb o'qigan bo'lsa). Kontragent:
 * shu turdagi amal, karta tomoni — ikkinchi (aniq aytilgan) karta.
 */
export function resolveNameConflict(
  p: CashierProposal,
  conflict: CashierNameConflict,
  choice: 'card' | CashierCounterpartyType,
  candidates: CashierCandidate[],
): CashierProposal {
  const done = { ...p, name_checked: true };
  const isWho = COUNTERPARTY_TYPE[p.operation] !== undefined;
  if (choice === 'card') {
    if (!isWho) return done;
    const id = conflict.card_ids.length === 1 ? conflict.card_ids[0] : null;
    return {
      ...withOperation(done, 'unknown', candidates),
      counterparty: null,
      counterparty_query: null,
      card_id: conflict.direction === 'from' ? id : null,
      from_card_id: conflict.direction === 'from' ? id : p.card_id,
      to_card_id: conflict.direction === 'to' ? id : p.card_id,
    };
  }
  const operation = OPERATION_BY_TYPE[choice];
  if (isWho) return withOperation(done, operation, candidates);
  const notNamed = (id: string | null) =>
    id && !conflict.card_ids.includes(id) ? id : null;
  const other =
    p.operation === 'card_transfer'
      ? notNamed(conflict.direction === 'from' ? p.to_card_id : p.from_card_id)
      : notNamed(p.card_id);
  const next = withOperation(
    { ...done, counterparty_query: conflict.name },
    operation,
    candidates,
  );
  return {
    ...next,
    method:
      p.operation === 'card_transfer'
        ? 'card'
        : p.operation === 'card_convert'
          ? 'cash'
          : next.method,
    card_id: other,
    from_card_id: null,
    to_card_id: null,
    category_id: null,
  };
}

/** Tasdiqdan oldin to'ldirilishi shart bo'lgan maydonlar. */
export function missingFields(
  p: CashierProposal,
  ctx: {
    hasPhoto: boolean;
    settings: CashierReceiptSettings | null;
    /** Qoralama kategoriyalari — `salary` tanlangan bo'lsa tasdiq yo'q. */
    categories?: readonly CashIntentCategoryRef[];
    /** Bosh ofis kartalari — bir nechta bo'lsa qaysi biri ekani shart. */
    cards?: readonly CashIntentCardRef[];
    conflict?: CashierNameConflict | null;
  },
): CashierField[] {
  const out: CashierField[] = [];
  if (ctx.conflict && !p.name_checked) return ['name_kind'];
  if (p.operation === 'unknown') return ['operation'];
  if (needsAmountChoice(p)) out.push('amount_choice');
  else if (effectiveAmount(p) === null) out.push('amount');
  switch (p.operation) {
    case 'expense':
      if (!p.category_id) out.push('category');
      else if (isSalaryCategory(ctx.categories ?? [], p.category_id)) {
        out.push('salary');
      }
      if (!p.method || !methodsFor('expense').includes(p.method)) {
        out.push('method');
      }
      if (needsCard(p, ctx.cards)) out.push('card');
      break;
    case 'market_payment':
    case 'courier_receive':
    case 'branch_receive':
    case 'salary_payment':
      if (!p.counterparty) out.push('counterparty');
      if (!p.method || !methodsFor(p.operation).includes(p.method)) {
        out.push('method');
      }
      if (p.method === 'card_to_market' && !p.market) out.push('market');
      if (needsCard(p, ctx.cards)) out.push('card');
      break;
    case 'card_transfer':
      if (!p.from_card_id) out.push('from_card');
      if (!p.to_card_id || p.to_card_id === p.from_card_id) {
        out.push('to_card');
      }
      break;
    case 'card_convert':
      if (!p.convert_direction) out.push('convert_direction');
      if (!p.card_id) out.push('card');
      break;
  }
  if (receiptRequired(p, ctx.settings) && !ctx.hasPhoto) out.push('receipt');
  return out;
}

const clip = (value: unknown, max: number): string =>
  typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, max)
    : '';

/**
 * Kassa tarixidagi izoh: xarajatda firma nomi ham (kontragent maydoni yo'q —
 * ega qabul qilgan sukut), oxirida « · Telegram bot».
 */
export function buildComment(p: CashierProposal): string {
  const parts: string[] = [];
  const firm = clip(p.counterparty_query, 80);
  const comment = clip(p.comment, 160);
  if (p.operation === 'expense' && firm) parts.push(firm);
  if (comment && comment.toLowerCase() !== firm.toLowerCase()) {
    parts.push(comment);
  }
  const base =
    parts.join(' — ') ||
    // Finance oldiga «Maosh: <xodim> — » qo'shadi.
    (p.operation === 'salary_payment'
      ? 'maosh hisobidan'
      : OPERATION_LABELS[p.operation].replace(/^\S+\s/, ''));
  return `${base.slice(0, COMMENT_MAX - BOT_COMMENT_SUFFIX.length)}${BOT_COMMENT_SUFFIX}`;
}

export interface CashierRequest {
  method: 'POST' | 'PATCH';
  path: string;
  body: Record<string, unknown>;
}

const apiMethod = (m: CashierMethod | null) =>
  m === 'card' ? 'click' : m === 'card_to_market' ? 'click_to_market' : 'cash';

/** Tasdiq → MAVJUD endpoint so'rovi (yetishmovchilik bo'lsa — null). */
export function buildOperationRequest(
  p: CashierProposal,
  receiptId: string | null,
): CashierRequest | null {
  const amount = effectiveAmount(p);
  if (amount === null) return null;
  const comment = buildComment(p);
  const payMethod = apiMethod(p.method);
  const withCard =
    payMethod === 'click' && p.card_id ? { card_id: p.card_id } : {};
  const withReceipt =
    receiptId && receiptKindFor(p) ? { receipt_id: receiptId } : {};
  switch (p.operation) {
    case 'expense':
      if (!p.category_id) return null;
      return {
        method: 'PATCH',
        path: '/finance/cashbox/spend',
        body: {
          amount,
          type: payMethod,
          expense_category_id: p.category_id,
          comment,
          ...withCard,
          ...withReceipt,
        },
      };
    case 'market_payment':
      if (!p.counterparty) return null;
      return {
        method: 'POST',
        path: '/finance/cashbox/payment/market',
        body: {
          market_id: p.counterparty.id,
          amount,
          payment_method: payMethod,
          comment,
          ...withCard,
        },
      };
    case 'courier_receive':
    case 'branch_receive': {
      if (!p.counterparty) return null;
      const toMarket =
        payMethod === 'click_to_market' && p.market
          ? { market_id: p.market.id }
          : {};
      if (payMethod === 'click_to_market' && !p.market) return null;
      return p.operation === 'courier_receive'
        ? {
            method: 'POST',
            path: '/finance/cashbox/payment/courier',
            body: {
              courier_id: p.counterparty.id,
              amount,
              payment_method: payMethod,
              comment,
              ...toMarket,
              ...withCard,
              ...withReceipt,
            },
          }
        : {
            method: 'POST',
            path: '/finance/cashbox/payment/branch-to-main',
            body: {
              branch_id: p.counterparty.id,
              amount,
              payment_method: payMethod,
              comment,
              ...toMarket,
              ...withCard,
              ...withReceipt,
            },
          };
    }
    case 'salary_payment':
      if (!p.counterparty) return null;
      return {
        method: 'POST',
        path: '/finance/salaries/pay',
        body: {
          user_id: p.counterparty.id,
          amount,
          method: payMethod,
          comment,
          ...withCard,
        },
      };
    case 'card_transfer':
      if (!p.from_card_id || !p.to_card_id) return null;
      return {
        method: 'POST',
        path: '/finance/cashbox/cards/transfer',
        body: {
          from_card_id: p.from_card_id,
          to_card_id: p.to_card_id,
          amount,
          comment,
        },
      };
    case 'card_convert':
      if (!p.card_id || !p.convert_direction) return null;
      return {
        method: 'POST',
        path: '/finance/cashbox/cards/convert',
        body: {
          type: p.convert_direction,
          card_id: p.card_id,
          amount,
          comment,
        },
      };
    default:
      return null;
  }
}

/** «06.12.2026 18:40», «2026-12-06», «06/12/26» → Date (UTC sana). */
export function parseReceiptDate(text: string | null): Date | null {
  const raw = String(text ?? '');
  const dmy = /(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})/.exec(raw);
  const ymd = /(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(raw);
  let y: number;
  let m: number;
  let d: number;
  if (ymd) {
    [y, m, d] = [Number(ymd[1]), Number(ymd[2]), Number(ymd[3])];
  } else if (dmy) {
    [d, m, y] = [Number(dmy[1]), Number(dmy[2]), Number(dmy[3])];
    if (y < 100) y += 2000;
  } else {
    return null;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Superadminga xabar sabablari (bo'sh — shubha yo'q; ega qarori 3). */
export function suspicionReasons(input: {
  proposal: CashierProposal;
  parse: CashierParse;
  amount: number;
  alertAmount: number;
  now: Date;
}): string[] {
  const { proposal: p, parse } = input;
  const reasons: string[] = [];
  if (amountsDiffer(p)) {
    reasons.push(
      `chekdagi summa (${formatSum(p.receipt_amount)}) yozilganidan (${formatSum(p.typed_amount)}) farq qildi — ${formatSum(input.amount)} tanlandi`,
    );
  }
  if (parse.checks?.duplicate_photo)
    reasons.push('chek rasmi avval ishlatilgan');
  if (parse.checks?.duplicate_reference) {
    reasons.push('chekdagi tranzaksiya raqami avval ishlatilgan');
  }
  if (parse.checks?.card_mismatch) {
    reasons.push('chekdagi karta bosh ofis kartalariga mos emas');
  }
  if (parse.checks?.similar_recent?.length) {
    reasons.push("so'nggi 24 soatda shunday summali amal bor");
  }
  const date = parseReceiptDate(parse.receipt?.date ?? null);
  if (
    date &&
    input.now.getTime() - date.getTime() > (RECEIPT_OLD_DAYS + 1) * 86_400_000
  ) {
    reasons.push(`chek sanasi ${RECEIPT_OLD_DAYS} kundan eski`);
  }
  if (input.amount >= input.alertAmount) {
    reasons.push(`katta summa (≥ ${formatSum(input.alertAmount)})`);
  }
  return reasons;
}

const cardTitle = (cards: CashIntentCardRef[], id: string | null) => {
  if (!id) return null;
  const card = cards.find((c) => c.id === id);
  if (!card) return `#${id}`;
  return `${card.name}${card.last4 ? ` (*${card.last4})` : ''}`;
};

const categoryTitle = (list: CashIntentCategoryRef[], id: string | null) =>
  id ? (list.find((c) => c.id === id)?.name ?? `#${id}`) : null;

const timeOf = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  // Toshkent (UTC+5) — kassir ko'radigan vaqt.
  const t = new Date(d.getTime() + 5 * 3_600_000);
  const p2 = (n: number) => String(n).padStart(2, '0');
  return `${p2(t.getUTCDate())}.${p2(t.getUTCMonth() + 1)} ${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`;
};

/** Ogohlantirishlar (karta ostida; tasdiqni to'smaydi). */
export function warningLines(
  p: CashierProposal,
  parse: CashierParse,
  now: Date = new Date(),
): string[] {
  const lines: string[] = [];
  if (amountsDiffer(p)) {
    lines.push(
      `Chekdagi summa (${formatSum(p.receipt_amount)}) yozilganidan (${formatSum(p.typed_amount)}) farq qiladi`,
    );
  }
  if (parse.checks?.duplicate_photo)
    lines.push('Bu chek rasmi avval ishlatilgan');
  if (parse.checks?.duplicate_reference) {
    lines.push('Chekdagi tranzaksiya raqami avval ishlatilgan');
  }
  if (parse.checks?.card_mismatch) {
    lines.push('Chekdagi karta bosh ofis kartalariga mos emas');
  }
  for (const row of parse.checks?.similar_recent ?? []) {
    lines.push(
      `So'nggi 24 soatda shunday amal bor: ${timeOf(row.created_at)}, ${formatSum(row.amount)}${row.comment ? ` — ${clip(row.comment, 60)}` : ''}`,
    );
  }
  // (2026-12-18 staging sinovi) Eski chek superadminga xabar sababi edi,
  // lekin kartada ko'rinmasdi — admin tasdiqlashdan OLDIN ko'rsin.
  const date = parseReceiptDate(parse.receipt?.date ?? null);
  if (
    date &&
    now.getTime() - date.getTime() > (RECEIPT_OLD_DAYS + 1) * 86_400_000
  ) {
    lines.push(
      `Chek sanasi (${clip(String(parse.receipt?.date ?? ''), 20)}) ${RECEIPT_OLD_DAYS} kundan eski — shu chek avval kiritilmaganini tekshiring`,
    );
  }
  const balance = overBalanceLine(p);
  if (balance) lines.push(balance);
  return lines;
}

/**
 * (2026-12-18 staging sinovi) Summa kontragent kassasidan ko'p — server
 * tasdiqdan KEYIN rad etardi («qoldig'idan oshib ketdi»). Kartada oldindan:
 * kuryer — har doim rad etiladi; market / filial — faqat qarzga ishlasa o'tadi.
 */
export function overBalanceLine(p: CashierProposal): string | null {
  const type = COUNTERPARTY_TYPE[p.operation];
  const amount = effectiveAmount(p);
  const balance = p.counterparty?.balance;
  // Maoshda ortig'i — avans (ruxsat), izohi `salaryNotes` da.
  if (type === 'staff') return null;
  if (!type || !isNum(amount) || !isNum(balance) || amount <= balance) {
    return null;
  }
  const title = clip(p.counterparty?.title ?? '', 60);
  if (type === 'courier') {
    return `Kuryer «${title}» kassasida ${formatSum(balance)} — ${formatSum(amount)} qabul qilib bo'lmaydi (kassadagidan ko'p). Summani yoki kuryerni tekshiring`;
  }
  const label = type === 'market' ? 'Market' : 'Filial';
  return `${label} «${title}» kassasida ${formatSum(balance)} — summa undan ko'p, kassasi ${formatSum(balance - amount)} bo'ladi. ${label} qarzga ishlamasa, server rad etadi`;
}

/** Xodim maosh hisobi qoldig'i: musbat — unga qarzimiz, manfiy — avans. */
export function salaryBalanceText(balance: number): string {
  if (balance > 0) return `unga qarzimiz ${formatSum(balance)} so'm`;
  return balance < 0
    ? `avans olgan ${formatSum(-balance)} so'm`
    : 'maosh hisobi 0';
}

const BONUS_RE = /(?<!\p{L})(bonus|mukofot|premiya|премия|бонус|мукофот)/iu;

/** (ega 2026-12-19) Maosh / avans: to'lovdan keyin xodim hisobi qancha bo'ladi. */
export function salaryNotes(
  p: CashierProposal,
  text?: string | null,
): string[] {
  if (p.operation !== 'salary_payment') return [];
  const out: string[] = [];
  const amount = effectiveAmount(p);
  const balance = p.counterparty?.balance;
  if (isNum(amount) && isNum(balance)) {
    const after = Math.round((balance - amount) * 100) / 100;
    out.push(
      after < 0
        ? `To'lovdan keyin ${formatSum(-after)} so'm avans bo'ladi — keyingi oyligidan ushlanadi.`
        : after > 0
          ? `To'lovdan keyin unga qarzimiz ${formatSum(after)} so'm qoladi.`
          : "To'lovdan keyin maosh hisobi 0 bo'ladi — qarz ham, avans ham qolmaydi.",
    );
  }
  if (BONUS_RE.test(String(text ?? ''))) {
    out.push(
      "Bu summa maosh hisobidan AYRILADI. Maoshdan tashqari mukofot bo'lsa — superadmin avval xodim sahifasidagi «Maosh hisobi» da shuncha qo'shib qo'ysin.",
    );
  }
  return out;
}

/** Qoralama kartasi (HTML). `notice` — tepada (xato / natija). */
export function renderPreview(input: {
  proposal: CashierProposal;
  parse: CashierParse;
  hasPhoto: boolean;
  notice?: string | null;
  /** Adminning asl matni — «kecha» kabi boshqa kun eslatmasi uchun. */
  sourceText?: string | null;
  /** Albomdagi izohsiz rasm. */
  album?: boolean;
  /** (2026-12-18) Chek PDF bo'lib kelgan — 1-sahifasi rasm qilib biriktiriladi. */
  pdf?: boolean;
  /** Eski chek ogohlantirishi uchun «hozir» (testlarda qat'iy sana). */
  now?: Date;
  /** (ega 2026-12-18) Ovozli buyruqdan eshitilgan matn — admin tekshirsin. */
  voice?: string | null;
  /** (ega 2026-12-18) Davom xabari — oldingi xabar matni (karta shu ikkisidan). */
  followUp?: string | null;
  /** Natijasi noma'lum (qayta yuboriladi) — yangi savol berilmaydi. */
  locked?: boolean;
}): string {
  const { proposal: p, parse } = input;
  const lines: string[] = [];
  // Eslatma oddiy matn (server xabari ham) — HTML kartaga escape qilinadi.
  if (input.notice) lines.push(esc(input.notice), '');
  // (ega 2026-12-17) Birinchi qator — rangli sarlavha: chatlar ro'yxati va
  // bildirishnomada ham amal turi va summa darhol ko'rinadi.
  lines.push(...bannerLines(p, effectiveAmount(p)), '');
  if (input.followUp) {
    lines.push(
      `↪️ <i>Oldingi xabar bilan birga:</i> «${esc(clip(input.followUp, 200))}»`,
    );
    if (!input.voice) lines.push('');
  }
  if (input.voice) {
    lines.push(`🎙 <i>Eshitildi:</i> «${esc(clip(input.voice, 300))}»`, '');
  }
  if (p.operation === 'card_transfer') {
    lines.push(
      `Kartadan: ${esc(cardTitle(parse.cards, p.from_card_id) ?? '❓ tanlang')}`,
      `Kartaga: ${esc(cardTitle(parse.cards, p.to_card_id) ?? '❓ tanlang')}`,
    );
  } else if (p.operation === 'card_convert') {
    lines.push(
      `Yo'nalish: ${p.convert_direction ? CONVERT_LABELS[p.convert_direction] : '—'}`,
      `Karta: ${esc(cardTitle(parse.cards, p.card_id) ?? '❓ tanlang')}`,
    );
  } else if (p.operation !== 'unknown') {
    const method = p.method ? METHOD_LABELS[p.method] : '—';
    const unknownCard = needsCard(p, input.locked ? [] : parse.cards)
      ? '❓ qaysi karta? tanlang'
      : 'Asosiy karta';
    const card =
      p.method === 'card'
        ? ` — ${esc(cardTitle(parse.cards, p.card_id) ?? unknownCard)}`
        : '';
    lines.push(`Usul: ${method}${card}`);
  }
  if (p.operation === 'expense') {
    lines.push(
      `Kategoriya: ${esc(categoryTitle(parse.categories, p.category_id) ?? '—')}`,
    );
    const salary = p.category_id
      ? isSalaryCategory(parse.categories, p.category_id)
      : p.salary_hint === true;
    if (salary && input.notice !== CASHIER_SALARY_TEXT) {
      lines.push(`<b>${esc(CASHIER_SALARY_TEXT)}</b>`);
    }
    if (p.counterparty_query) lines.push(`Kimga: ${esc(p.counterparty_query)}`);
  }
  const type = COUNTERPARTY_TYPE[p.operation];
  if (type) {
    const who = p.counterparty
      ? `${esc(p.counterparty.title)}${isNum(p.counterparty.balance) ? ` <i>(${type === 'staff' ? salaryBalanceText(p.counterparty.balance) : `kassasi: ${formatSum(p.counterparty.balance)}`})</i>` : ''}`
      : p.counterparty_query
        ? `❓ «${esc(p.counterparty_query)}» — tanlang`
        : '—';
    lines.push(`${COUNTERPARTY_LABELS[type]}: ${who}`);
  }
  const note = counterpartyNote(p, parse.counterparty_match, parse.candidates);
  if (note) lines.push(`ℹ️ <i>${esc(note)}</i>`);
  for (const line of salaryNotes(p, input.sourceText ?? input.voice)) {
    lines.push(`ℹ️ <i>${esc(line)}</i>`);
  }
  if (p.method === 'card_to_market') {
    const market = p.market
      ? `${esc(p.market.title)}${isNum(p.market.balance) ? ` <i>(kassasi: ${formatSum(p.market.balance)})</i>` : ''}`
      : p.market_query
        ? `❓ «${esc(p.market_query)}» — tanlang`
        : '—';
    lines.push(`Pul tushgan market: ${market}`);
    const transfer = transferNote(p);
    if (transfer) lines.push(`ℹ️ <i>${esc(transfer)}</i>`);
  }
  if (p.comment) lines.push(`Izoh: ${esc(clip(p.comment, 160))}`);
  if (input.album) {
    lines.push(
      '🖼 <i>Albomdagi rasm: Telegram izohni faqat birinchi rasmga yozadi — bu chek uchun kim / kimga va summani tekshiring.</i>',
    );
  }
  const r = parse.receipt;
  if (r) {
    const bits = [
      isNum(r.amount)
        ? `${formatSum(r.amount)} ${esc(r.currency ?? '')}`.trim()
        : null,
      r.date ? esc(r.date) : null,
      r.bank ? esc(r.bank) : null,
      r.payer_card_last4 ? `to'lovchi *${esc(r.payer_card_last4)}` : null,
      r.recipient_card_last4 ? `oluvchi *${esc(r.recipient_card_last4)}` : null,
      r.reference ? `№ ${esc(r.reference)}` : null,
    ].filter(Boolean);
    lines.push(`📎 Chek: ${bits.join(' · ') || "o'qilmadi"}`);
  } else if (input.hasPhoto) {
    lines.push(
      input.pdf
        ? "📎 PDF: chek sifatida o'qilmadi"
        : "📎 Rasm: chek sifatida o'qilmadi",
    );
  }
  // (2026-12-17) Chek qayerga ketadi — xodim adashmasin: chek sozlamasi
  // yoqiq karta / o'tkazma amalida kassa amaliga biriktiriladi; qolganida
  // faqat o'qiladi (summa, karta, takror tekshiruvi), saqlanmaydi.
  if (input.hasPhoto && p.operation !== 'unknown') {
    lines.push(
      receiptRequired(p, parse.receipt_settings)
        ? input.pdf
          ? '📎 <i>PDF chek (1-sahifasi rasm qilib) kassa amaliga biriktiriladi.</i>'
          : '📎 <i>Chek rasmi kassa amaliga biriktiriladi.</i>'
        : receiptKindFor(p)
          ? "📎 <i>Chek faqat o'qildi — chek sozlamasi o'chiq, kassa tarixiga biriktirilmaydi.</i>"
          : "📎 <i>Chek faqat o'qildi — bu amal turida kassa tarixiga biriktirilmaydi.</i>",
    );
  }
  const warnings = warningLines(p, parse, input.now ?? new Date());
  const otherDay = otherDayMention(input.sourceText ?? input.voice);
  if (otherDay) {
    warnings.push(
      `Matnda «${otherDay}» — amal BUGUNGI sana bilan yoziladi (kunlik hisobotda bugungi kunga tushadi)`,
    );
  }
  if (warnings.length) {
    lines.push('', '⚠️ <b>Diqqat:</b>', ...warnings.map((w) => `• ${esc(w)}`));
  }
  const missing = missingFields(p, {
    hasPhoto: input.hasPhoto,
    settings: parse.receipt_settings,
    categories: parse.categories,
    ...(input.locked
      ? {}
      : { cards: parse.cards, conflict: parse.name_conflict }),
  });
  if (missing.includes('name_kind') && parse.name_conflict) {
    lines.push('', `❓ <b>${esc(nameConflictText(parse.name_conflict))}</b>`);
    return lines.join('\n');
  }
  const why = cardNote(p, parse, missing);
  if (why) lines.push('', `💳 <i>${esc(why)}</i>`);
  if (missing.length) {
    lines.push(
      '',
      `❗ <b>Yetishmaydi:</b> ${missing.map((f) => FIELD_LABELS[f]).join(', ')}`,
    );
  } else {
    lines.push(
      '',
      "Hammasi to'g'ri bo'lsa — pastdagi yashil ✅ tugmani bosing.",
    );
  }
  return lines.join('\n');
}

/**
 * (ega 2026-12-17) «Farg'ona - 8810»: pul kuryer / filial hisobidan
 * ayiriladi va marketga to'langan bo'ladi — ikkala hisob ham o'zgaradi.
 */
export function transferNote(p: CashierProposal): string | null {
  const type = COUNTERPARTY_TYPE[p.operation];
  if (p.method !== 'card_to_market' || !type || !p.counterparty || !p.market) {
    return null;
  }
  return `${COUNTERPARTY_LABELS[type]} «${clip(p.counterparty.title, 60)}» hisobidan ayiriladi va «${clip(p.market.title, 60)}» marketiga to'langan deb yoziladi — ikkala hisobda ham.`;
}

const DONE_TIME = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Tashkent',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

/**
 * Bajarilgan amal kartasi (tugmasiz) — chatda TARIX bo'lib qoladi (ega
 * 2026-12-17: «tasdiqlanganlari detallari bilan chatda saqlansin»).
 */
export function renderDone(input: {
  proposal: CashierProposal;
  parse: CashierParse;
  amount: number;
  /** Chek rasmi kassa amaliga biriktirildi. */
  receiptAttached?: boolean;
  doneAt?: Date;
  /** Maosh: to'lovdan keyingi qoldiq (server javobidan). */
  salaryBalance?: number | null;
}): string {
  const { proposal: p, parse } = input;
  const lines = [
    ...bannerLines(p, input.amount),
    '✅ <b>Kassaga yozildi</b>',
    '',
  ];
  if (p.operation === 'card_transfer') {
    lines.push(
      `Kartadan: ${esc(cardTitle(parse.cards, p.from_card_id) ?? '—')}`,
      `Kartaga: ${esc(cardTitle(parse.cards, p.to_card_id) ?? '—')}`,
    );
  } else if (p.operation === 'card_convert') {
    lines.push(
      `Yo'nalish: ${p.convert_direction ? CONVERT_LABELS[p.convert_direction] : '—'}`,
      `Karta: ${esc(cardTitle(parse.cards, p.card_id) ?? '—')}`,
    );
  } else if (p.method) {
    const card =
      p.method === 'card'
        ? ` — ${esc(cardTitle(parse.cards, p.card_id) ?? 'Asosiy karta')}`
        : '';
    lines.push(`Usul: ${METHOD_LABELS[p.method]}${card}`);
  }
  const type = COUNTERPARTY_TYPE[p.operation];
  if (type && p.counterparty) {
    lines.push(`${COUNTERPARTY_LABELS[type]}: ${esc(p.counterparty.title)}`);
  }
  if (type === 'staff' && isNum(input.salaryBalance)) {
    lines.push(`Endi: ${salaryBalanceText(input.salaryBalance)}`);
  }
  if (p.method === 'card_to_market' && p.market) {
    lines.push(`Pul tushgan market: ${esc(p.market.title)}`);
  }
  if (p.operation === 'expense') {
    lines.push(
      `Kategoriya: ${esc(categoryTitle(parse.categories, p.category_id) ?? '—')}`,
    );
    if (p.counterparty_query) lines.push(`Kimga: ${esc(p.counterparty_query)}`);
  }
  lines.push(`Izoh: ${esc(buildComment(p))}`);
  if (input.receiptAttached) lines.push('📎 Chek biriktirildi');
  lines.push(`🕒 ${DONE_TIME.format(input.doneAt ?? new Date())}`);
  return lines.join('\n');
}

/** Summa bor: «500 ming», «2 mln», «300k», «150000», «1 500 000» («8810» — nom bo'lishi mumkin). */
const AMOUNT_IN_TEXT_RE =
  /(\d+(?:[.,]\d+)?\s*(mln|million|mlrd|ming|k\b|млн|тыс|минг)|\d{5,}|\d{1,3}(?:[ .,]\d{3})+|yarim\s+(mln|million|милл))/iu;

/**
 * (ega 2026-12-17) Bitta xabarda bir nechta amal — har qatorda summa bo'lsa
 * (masalan «Farg'ona - 8810 500 ming» / «Andijon - Alion 300 ming») har
 * qator alohida karta. Bitta amal bir necha qatorga yozilgan bo'lsa (summa
 * faqat bir qatorda) — bo'linmaydi.
 */
export function splitOperations(text: string): string[] {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 10) return [text];
  return lines.every((line) => AMOUNT_IN_TEXT_RE.test(line)) ? lines : [text];
}

/**
 * Bot nom kutayotganda yangi amal yozildi («Farg'ona - 8810 500 ming») —
 * nom deb olinmaydi (aks holda xabarlar chalkashadi), yangi karta ochiladi.
 */
export function looksLikeNewOperation(text: string): boolean {
  return AMOUNT_IN_TEXT_RE.test(text) || text.includes('\n');
}

/**
 * (2026-12-19) Aniq tuzatish: «yo'q, 3 mln edi», «xato, Barakashopga»,
 * «to'g'risi naqd». Faqat xabar BOSHIDA — «kartadan emas, naqd 500 ming
 * berdim» yangi amal bo'lishi mumkin, u ochiq kartani yopib yubormasin.
 */
const SMALL_TALK_RE =
  /^(?:\P{L}*|(?:ok\p{L}*|ha|xa|rahmat|raxmat|xo['ʻ’‘`]?p|mayli|bo['ʻ’‘`]?ldi|zo['ʻ’‘`]?r|bekor|kerak\s*emas|рахмат|ҳа|хўп|бўлди|бекор|керак\s*эмас|спасибо|да|не\s*надо)(?=$|[^\p{L}'ʻ’‘`]).*)$/isu;
/** «rahmat», «ok», «bekor», 👍 — tuzatish emas (AI chaqirilmaydi). */
export const isSmallTalk = (text: string): boolean =>
  !/\d/.test(text) && SMALL_TALK_RE.test(text.trim());

const CORRECTION_RE =
  /^\s*(?:yo['ʻ’‘`]?q|xato|adashdim|adashibman|to['ʻ’‘`]?g['ʻ’‘`]?ri(?:si|la\p{L}*)|tuzat\p{L}*|йўқ|йук|нет|хато|ошибка|исправь)(?=[^\p{L}'ʻ’‘`])[^\p{L}\d]*(.*)$/isu;
export function isCorrection(text: string): boolean {
  const rest = CORRECTION_RE.exec(text)?.[1]?.trim() ?? '';
  return /[\p{L}\d]{2}|\d/u.test(rest) && !isSmallTalk(rest);
}

/** Gateway javobidan qisqa server matni (xato kartasi uchun). */
export function serverMessage(body: unknown): string {
  const message = (body as { message?: unknown } | null)?.message;
  if (typeof message === 'string') return message.slice(0, 300);
  if (Array.isArray(message)) {
    return message
      .filter((m): m is string => typeof m === 'string')
      .join('; ')
      .slice(0, 300);
  }
  return '';
}

const strOf = (v: unknown): string | null =>
  typeof v === 'string' && v.trim()
    ? v.trim()
    : typeof v === 'number' && Number.isFinite(v)
      ? String(v)
      : null;

const numOf = (v: unknown): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return isNum(n) ? n : null;
};

const oneOf = <T extends string>(v: unknown, list: readonly T[]): T | null =>
  typeof v === 'string' && (list as readonly string[]).includes(v)
    ? (v as T)
    : null;

const OPERATIONS: readonly CashierOperation[] = [
  'expense',
  'market_payment',
  'courier_receive',
  'branch_receive',
  'salary_payment',
  'card_transfer',
  'card_convert',
  'unknown',
];
const METHODS: readonly CashierMethod[] = ['cash', 'card', 'card_to_market'];
const DIRECTIONS: readonly CashIntentConvertDirection[] = [
  'card_to_cash',
  'cash_to_card',
];
const CANDIDATE_TYPES: readonly CashierCounterpartyType[] = [
  'market',
  'courier',
  'branch',
  'staff',
];

/** Gateway nomzodlari (`{type,id,name,balance}`) — noto'g'risi tashlanadi. */
export function candidatesOf(value: unknown): CashierCandidate[] {
  if (!Array.isArray(value)) return [];
  const out: CashierCandidate[] = [];
  for (const row of value as Array<Record<string, unknown>>) {
    const type = oneOf(row?.type, CANDIDATE_TYPES);
    const id = strOf(row?.id);
    const name = strOf(row?.name);
    if (!type || !id || !name) continue;
    out.push({
      type,
      id,
      name: name.slice(0, 80),
      balance: numOf(row?.balance),
      ...(row?.weak === true ? { weak: true } : {}),
    });
  }
  // Gateway har turdan ≤ 5 beradi (amal o'zgarsa — boshqa turdan tanlanadi).
  return out.slice(0, 20);
}

const MATCH_KINDS: readonly CashierCounterpartyMatch['kind'][] = [
  'switched',
  'other_type',
  'ambiguous',
  'not_found',
  'guessed',
];

/** Gateway `counterparty_match` — noto'g'ri bo'lsa `null`. */
export function counterpartyMatchOf(
  value: unknown,
): CashierCounterpartyMatch | null {
  const row = (value ?? null) as Record<string, unknown> | null;
  const kind = oneOf(row?.kind, MATCH_KINDS);
  const operation = oneOf(row?.operation, OPERATIONS);
  if (!kind || !operation) return null;
  const types = Array.isArray(row?.types)
    ? (row.types as unknown[])
        .map((t) => oneOf(t, CANDIDATE_TYPES))
        .filter((t): t is CashierCounterpartyType => t !== null)
    : [];
  return {
    kind,
    operation,
    types,
    ...(row?.near === true ? { near: true } : {}),
  };
}

const TYPE_PLURAL: Record<CashierCounterpartyType, string> = {
  market: 'marketlar',
  courier: 'kuryerlar',
  branch: 'filiallar',
  staff: 'xodimlar',
};
const TYPE_WORD: Record<CashierCounterpartyType, string> = {
  market: 'market',
  courier: 'kuryer',
  branch: 'filial',
  staff: 'xodim',
};
const FIX_OPERATION_HINT = '✏️ Tuzatish → 🔀 Amal turi';

/**
 * Kartadagi izoh: kontragent nomi qaysi ro'yxatda topilgani (amal turi
 * nimadan olingani). Admin amalni o'zgartirgan bo'lsa — yo'q.
 */
export function counterpartyNote(
  p: CashierProposal,
  match: CashierCounterpartyMatch | null | undefined,
  /** Gateway nomzodlari — xarajatda «o'xshash» nomlar (faqat o'xshash, `weak`). */
  similar: readonly CashierCandidate[] = [],
): string | null {
  if (!match || match.operation !== p.operation || !p.counterparty_query) {
    return null;
  }
  const name = `«${clip(p.counterparty_query, 60)}»`;
  const [type] = match.types;
  if (p.operation === 'salary_payment' && !match.types.includes('staff')) {
    // Maosh, lekin nom «Maosh to'lash» ro'yxatida yo'q (tanlangan bo'lsa — jim).
    if (p.counterparty) return null;
    const why =
      "maosh ro'yxatida yo'q: unga maosh belgilanmagan yoki maoshini filial to'laydi";
    return type && match.kind !== 'not_found'
      ? `${name} ${TYPE_PLURAL[type]} ro'yxatida bor, lekin ${why}. Boshqa amal bo'lsa — ${FIX_OPERATION_HINT}.`
      : `${name} ${why}. Nomini to'liq yozing yoki ro'yxatdan tanlang; oddiy xarajat bo'lsa — ${FIX_OPERATION_HINT}.`;
  }
  if (match.kind === 'other_type' && type === 'staff') {
    return `${name} — xodim${match.near ? ' (yaqin nom)' : ''}. Maoshidan yoki avans bo'lsa — ${FIX_OPERATION_HINT} → Maosh / avans.`;
  }
  if (match.near) {
    // (staging 2026-12-18) «Эбазар» ~ «eBaazar»: aniq emas — admin tekshirsin.
    const where = type ? `${TYPE_PLURAL[type]} ro'yxatida` : '';
    switch (match.kind) {
      case 'switched':
        return type
          ? `${name} — ${where} yaqin nom bor (kirillda yoki xato yozilgan bo'lishi mumkin), shuning uchun «${OPERATION_LABELS[p.operation].replace(/^\S+\s/, '')}». Nomni tekshiring.`
          : null;
      case 'other_type':
        return type
          ? `${name} — ${where} yaqin nom bor. ${COUNTERPARTY_LABELS[type]} bilan amal bo'lsa — ${FIX_OPERATION_HINT}.`
          : null;
      case 'ambiguous':
        return `${name} — yaqin nom bir nechta ro'yxatda bor (${match.types.map((t) => TYPE_WORD[t]).join(', ')}) — amal turini tekshiring: ${FIX_OPERATION_HINT}.`;
      case 'guessed':
        // Amal turi to'g'ri, nom talaffuzidan topildi (admin boshqasini
        // tanlagan bo'lsa — izoh yo'q).
        return p.counterparty &&
          similar.some((c) => !c.weak && c.id === p.counterparty?.id)
          ? `${name} — «${clip(p.counterparty.title, 60)}» deb tushunildi. Boshqa bo'lsa — nomini yozing yoki ayting.`
          : null;
      default:
        return null;
    }
  }
  switch (match.kind) {
    case 'switched':
      return type
        ? `${name} ${TYPE_PLURAL[type]} ro'yxatida topildi — shuning uchun «${OPERATION_LABELS[p.operation].replace(/^\S+\s/, '')}».${type === 'staff' ? ` Maoshidan bo'lmasa — ${FIX_OPERATION_HINT}.` : ''}`
        : null;
    case 'other_type':
      return type
        ? `${name} ${TYPE_PLURAL[type]} ro'yxatida ham bor. ${COUNTERPARTY_LABELS[type]} bilan amal bo'lsa — ${FIX_OPERATION_HINT}.`
        : null;
    case 'ambiguous':
      return `${name} bir nechta ro'yxatda bor (${match.types.map((t) => TYPE_WORD[t]).join(', ')}) — amal turini tekshiring: ${FIX_OPERATION_HINT}.`;
    case 'not_found': {
      // (ega 2026-12-18) «Baraka MChJ» — market «Barakashop» o'xshash: admin
      // nomni bitta xabar bilan tuzatadi (davom xabari kartani yangilaydi).
      const like = similar
        .filter((c) => c.type !== 'branch' && c.name.trim())
        .slice(0, 2);
      if (!like.length) {
        return `${name} nomli market, kuryer, filial yoki xodim topilmadi — firma xarajati deb olindi. Market yoki xodim bo'lsa — ${FIX_OPERATION_HINT}.`;
      }
      const names = like
        .map((c) => `«${clip(c.name, 40)}» (${TYPE_WORD[c.type]})`)
        .join(', ');
      return `${name} nomli market, kuryer, filial yoki xodim topilmadi — firma xarajati deb olindi. O'xshash: ${names}. Shu bo'lsa — nomini yozing yoki ayting («${clip(like[0].name, 40)}ga berdim»), karta tuzatiladi.`;
    }
    default:
      return null;
  }
}

const CARD_SLOTS: readonly CashierCardSlot[] = ['card', 'from_card', 'to_card'];
const CARD_REASONS: readonly CashierCardMatch['reason'][] = [
  'unnamed',
  'ambiguous',
  'receipt_conflict',
];
const idList = (value: unknown): string[] =>
  Array.isArray(value)
    ? (value as unknown[]).map(strOf).filter((id): id is string => id !== null)
    : [];

/** Gateway `card_match` — noto'g'ri qismi tashlanadi. */
export function cardMatchOf(value: unknown): CashierParse['card_match'] {
  const row = (value ?? null) as Record<string, unknown> | null;
  const out: Partial<Record<CashierCardSlot, CashierCardMatch>> = {};
  for (const slot of CARD_SLOTS) {
    const item = (row?.[slot] ?? null) as Record<string, unknown> | null;
    const reason = oneOf(item?.reason, CARD_REASONS);
    if (reason) out[slot] = { reason, card_ids: idList(item?.card_ids) };
  }
  return Object.keys(out).length ? out : null;
}

/** Gateway `name_conflict` — to'liq bo'lmasa `null` (savol berilmaydi). */
export function nameConflictOf(value: unknown): CashierNameConflict | null {
  const row = (value ?? null) as Record<string, unknown> | null;
  const name = strOf(row?.name)?.slice(0, 80);
  const direction = oneOf(row?.direction, ['from', 'to'] as const);
  const card_ids = idList(row?.card_ids);
  const types = idList(row?.types)
    .map((t) => oneOf(t, CANDIDATE_TYPES))
    .filter((t): t is CashierCounterpartyType => t !== null);
  return name && direction && card_ids.length && types.length
    ? { name, direction, card_ids, types }
    : null;
}

/** Gateway kategoriyalari (`{id,name,ledger_category}`) — noto'g'risi tashlanadi. */
export function categoriesOf(value: unknown): CashIntentCategoryRef[] {
  if (!Array.isArray(value)) return [];
  const out: CashIntentCategoryRef[] = [];
  for (const row of value as Array<Record<string, unknown>>) {
    const id = strOf(row?.id);
    const name = strOf(row?.name);
    if (!id || !name) continue;
    const ledger = strOf(row?.ledger_category);
    out.push({ id, name, ...(ledger ? { ledger_category: ledger } : {}) });
  }
  return out;
}

/** `POST /finance/cash-assistant/parse` `data` → saqlanadigan tahlil. */
export function parseFromResponse(data: Record<string, unknown>): CashierParse {
  const proposal = (data.proposal ?? null) as Record<string, unknown> | null;
  return {
    ai_error: strOf(data.ai_error),
    receipt: (data.receipt ?? null) as AiCashIntentReceipt | null,
    checks: (data.checks ?? null) as CashierChecks | null,
    candidates: candidatesOf(data.candidates),
    market_candidates: candidatesOf(data.market_candidates).filter(
      (c) => c.type === 'market',
    ),
    counterparty_match: counterpartyMatchOf(data.counterparty_match),
    card_match: cardMatchOf(data.card_match),
    name_conflict: nameConflictOf(data.name_conflict),
    categories: categoriesOf(data.categories),
    cards: Array.isArray(data.cards) ? (data.cards as CashIntentCardRef[]) : [],
    receipt_settings: data.receipt_settings ?? null,
    photo_sha256: strOf(data.photo_sha256),
    confidence: numOf(proposal?.confidence),
  };
}

const normName = (v: string) =>
  v
    .toLowerCase()
    .replace(/[«»"'`ʻ‘’]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/**
 * Nomzodlardan avtomatik tanlov: ishonchli (`weak` emas) yagona nomzod yoki nomi AYNAN mos yagona
 * nomzod. Aks holda admin tugma bilan tanlaydi (pul noto'g'ri odamga
 * yozilmasin — tasdiq kartasida nom baribir ko'rinadi). (staging 2026-12-18)
 * Yagona nomzod faqat o'xshash bo'lsa (`weak`: «Kamol aka» → «… Shodiyor
 * aka») — tanlanmaydi, admin tugma bilan tasdiqlaydi.
 */
export function autoPick(
  candidates: CashierCandidate[],
  query: string | null,
): CashierCandidate | null {
  // (ega 2026-12-19) «yumii» → «YOUME»: gateway aniq g'olibdan boshqasini `weak`
  // qiladi — o'xshashlari bo'lsa ham o'sha tanlanadi (kartada izoh bilan).
  const solid = candidates.filter((c) => !c.weak);
  if (solid.length === 1) return solid[0];
  const q = query ? normName(query) : '';
  if (!q) return null;
  const exact = candidates.filter((c) => normName(c.name) === q);
  return exact.length === 1 ? exact[0] : null;
}

export const refOf = (c: CashierCandidate): CashierRef => ({
  id: c.id,
  title: c.name,
  balance: c.balance,
});

/** AI taklifi → tahrirlanadigan boshlang'ich qiymatlar. */
export function proposalFromParse(
  data: Record<string, unknown>,
  parse: CashierParse,
): CashierProposal {
  const raw = (data.proposal ?? {}) as Record<string, unknown>;
  const operation = oneOf(raw.operation, OPERATIONS) ?? 'unknown';
  const cardIds = new Set(parse.cards.map((c) => c.id));
  // Maosh kategoriyasi taklif qilinmaydi — karta «Maosh / avans» ni aytadi.
  const categoryIds = new Set(
    pickableCategories(parse.categories).map((c) => c.id),
  );
  const rawCategory = strOf(raw.category_id);
  const salaryHint = isSalaryCategory(parse.categories, rawCategory);
  const card = (v: unknown) => {
    const id = strOf(v);
    return id && cardIds.has(id) ? id : null;
  };
  const method = oneOf(raw.method, METHODS);
  const query = strOf(raw.counterparty_name)?.slice(0, 80) ?? null;
  const type = COUNTERPARTY_TYPE[operation];
  const picked = type
    ? autoPick(
        parse.candidates.filter((c) => c.type === type),
        query,
      )
    : null;
  const typed = numOf(raw.amount);
  const receiptAmount = numOf(parse.receipt?.amount);
  const marketQuery = strOf(raw.market_name)?.slice(0, 80) ?? null;
  const allowed =
    method && methodsFor(operation).includes(method) ? method : null;
  const market =
    allowed === 'card_to_market'
      ? autoPick(parse.market_candidates ?? [], marketQuery)
      : null;
  return {
    operation,
    typed_amount: typed !== null && typed > 0 ? typed : null,
    receipt_amount:
      receiptAmount !== null && receiptAmount > 0 ? receiptAmount : null,
    amount_choice: null,
    manual_amount: null,
    method: allowed,
    convert_direction: oneOf(raw.convert_direction, DIRECTIONS),
    category_id:
      rawCategory && categoryIds.has(rawCategory) ? rawCategory : null,
    card_id: card(raw.card_id),
    from_card_id: card(raw.from_card_id),
    to_card_id: card(raw.to_card_id),
    counterparty: picked ? refOf(picked) : null,
    counterparty_query: query,
    market: market ? refOf(market) : null,
    market_query: marketQuery,
    comment: strOf(raw.comment)?.slice(0, 200) ?? null,
    ...(salaryHint ? { salary_hint: true } : {}),
  };
}

/**
 * Amal turi o'zgardi — unga tegishli bo'lmagan maydonlar tozalanadi
 * (summa, izoh va firma nomi qoladi).
 */
export function withOperation(
  p: CashierProposal,
  operation: CashierOperation,
  candidates: CashierCandidate[],
): CashierProposal {
  if (p.operation === operation) return p;
  const type = COUNTERPARTY_TYPE[operation];
  const keepWho = type && type === COUNTERPARTY_TYPE[p.operation];
  const picked =
    type && !keepWho
      ? autoPick(
          candidates.filter((c) => c.type === type),
          p.counterparty_query,
        )
      : null;
  return {
    ...p,
    operation,
    method:
      p.method && methodsFor(operation).includes(p.method) ? p.method : null,
    counterparty: keepWho ? p.counterparty : picked ? refOf(picked) : null,
    market: methodsFor(operation).includes('card_to_market') ? p.market : null,
  };
}

const PICK_KEYS: readonly CashierPickKey[] = [
  'operation',
  'method',
  'convert_direction',
  'category_id',
  'card_id',
  'from_card_id',
  'to_card_id',
  'counterparty',
  'market',
];
const SLOT_BY_KEY: Partial<Record<CashierPickKey, CashierCardSlot>> = {
  card_id: 'card',
  from_card_id: 'from_card',
  to_card_id: 'to_card',
};

/** Bot o'qigan qiymat: kontragent / marketda — matndagi nom. */
const readingOf = (p: CashierProposal, key: CashierPickKey): string | null => {
  if (key === 'counterparty') {
    return normName(p.read_name ?? p.counterparty_query ?? '');
  }
  if (key === 'market') return normName(p.market_query ?? '');
  return p[key];
};
const cardHint = (
  parse: Pick<CashierParse, 'card_match'>,
  key: CashierPickKey,
): string => {
  const slot = SLOT_BY_KEY[key];
  return slot ? (parse.card_match?.[slot]?.card_ids ?? []).join(',') : '';
};

/** Admin tugma yoki yozuv bilan nimani o'zgartirganini eslab qoladi. */
export function recordPicks(
  prev: CashierProposal,
  next: CashierProposal,
  parse: Pick<CashierParse, 'card_match'>,
): CashierProposal {
  const picked: CashierPicked = { ...(prev.picked ?? {}) };
  const idOf = (v: string | CashierRef | null) =>
    v && typeof v === 'object' ? v.id : v;
  for (const key of PICK_KEYS) {
    const to = next[key];
    if (!to || idOf(prev[key]) === idOf(to)) continue;
    const type =
      key === 'counterparty' ? COUNTERPARTY_TYPE[next.operation] : undefined;
    picked[key] = {
      from: picked[key] ? picked[key].from : readingOf(prev, key),
      to,
      ...(type ? { type } : {}),
      ...(SLOT_BY_KEY[key] ? { hint: cardHint(parse, key) } : {}),
    };
  }
  const renamed =
    prev.read_name === undefined &&
    normName(prev.counterparty_query ?? '') !==
      normName(next.counterparty_query ?? '');
  return {
    ...next,
    ...(Object.keys(picked).length ? { picked } : {}),
    ...(renamed ? { read_name: prev.counterparty_query ?? '' } : {}),
  };
}

/** Yopilayotgan kartadan olib o'tiladigan tanlovlar (yo'q bo'lsa `null`). */
export function carryOf(
  p: CashierProposal | null,
  parse: Pick<CashierParse, 'name_conflict'> | null,
): CashierCarry | null {
  if (!p) return null;
  if (
    !p.picked &&
    !p.name_checked &&
    p.read_name === undefined &&
    !p.manual_comment &&
    p.manual_amount === null &&
    p.amount_choice === null
  ) {
    return null;
  }
  return {
    ...(p.picked ? { picked: p.picked } : {}),
    ...(p.name_checked ? { name_checked: true } : {}),
    ...(p.read_name === undefined ? {} : { read_name: p.read_name }),
    ...(p.manual_comment ? { manual_comment: p.manual_comment } : {}),
    counterparty_query: p.counterparty_query,
    manual_amount: p.manual_amount,
    amount_choice: p.amount_choice,
    conflict_name: parse?.name_conflict?.name ?? null,
  };
}

const METHOD_IN_TEXT_RE =
  /(naqd|нақд|накд|налич|cash|kart|карт|click|clik|klik|клик|payme|пейми|humo|xumo|хумо|uzcard|узкард|plastik|пластик)/iu;

/**
 * (2026-12-19) Davom xabari («yo'q, Barakashopga») qayta tahlil qilinadi va
 * tugma bilan tanlanganlar (karta, summa, kategoriya, kim…) yo'qolardi.
 * Tanlov faqat bot o'sha maydonni YANA AVVALGIDEK o'qigan bo'lsa qaytariladi —
 * tuzatish xabari uni o'zgartirgan yoki tilga olgan bo'lsa, xabar ustun.
 */
export function applyCarry(
  fresh: CashierProposal,
  carry: CashierCarry,
  parse: CashierParse,
  /** Faqat tuzatish xabari (oldingi matnsiz). */
  ownText: string,
): CashierProposal {
  const picked = carry.picked ?? {};
  let p = { ...fresh };
  const still = (key: CashierPickKey) => {
    const pick = picked[key];
    return pick && readingOf(fresh, key) === pick.from ? pick : null;
  };
  const sameName =
    !parse.name_conflict ||
    normName(parse.name_conflict.name) === normName(carry.conflict_name ?? '');
  if (carry.name_checked && sameName) p.name_checked = true;
  if (
    carry.read_name !== undefined &&
    normName(p.counterparty_query ?? '') === normName(carry.read_name)
  ) {
    p = {
      ...p,
      counterparty: null,
      counterparty_query: carry.counterparty_query,
      read_name: carry.read_name,
    };
  }
  const op = still('operation');
  if (op) p = withOperation(p, op.to as CashierOperation, parse.candidates);
  const own = ownText.toLowerCase();
  const saysCard = parse.cards.some((card) =>
    normName(card.name)
      .split(' ')
      .some((word) => word.length >= 3 && normName(own).includes(word)),
  );
  if (!METHOD_IN_TEXT_RE.test(own) && !saysCard) {
    const method = still('method')?.to as CashierMethod | undefined;
    if (method && methodsFor(p.operation).includes(method)) p.method = method;
    for (const key of ['card_id', 'from_card_id', 'to_card_id'] as const) {
      const pick = still(key);
      if (
        pick &&
        pick.hint === cardHint(parse, key) &&
        parse.cards.some((card) => card.id === pick.to)
      ) {
        p[key] = pick.to as string;
      }
    }
  }
  const direction = still('convert_direction');
  if (direction) {
    p.convert_direction = direction.to as CashIntentConvertDirection;
  }
  const category = still('category_id');
  if (
    category &&
    pickableCategories(parse.categories).some((c) => c.id === category.to)
  ) {
    p.category_id = category.to as string;
  }
  const who = still('counterparty');
  if (who && who.type === COUNTERPARTY_TYPE[p.operation]) {
    p.counterparty = who.to as CashierRef;
  }
  const market = still('market');
  if (market && p.method === 'card_to_market') {
    p.market = market.to as CashierRef;
  }
  // Qo'lda kiritilgan summa o'z kuchida — tuzatishda yangi summa aytilmasa.
  if (!AMOUNT_IN_TEXT_RE.test(own)) {
    p.manual_amount = carry.manual_amount;
    p.amount_choice = carry.amount_choice;
  }
  // Qo'lda yozilgan izoh — tuzatish izoh haqida bo'lmasa, o'zgarmaydi.
  if (carry.manual_comment && !/izoh|изоҳ|коммент/iu.test(own)) {
    p.comment = carry.manual_comment;
    p.manual_comment = carry.manual_comment;
  }
  return Object.keys(picked).length ? { ...p, picked } : p;
}
