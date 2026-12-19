import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Logger,
  Optional,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ClientProxy } from '@nestjs/microservices';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { memoryStorage } from 'multer';
import { createHash } from 'node:crypto';
import { firstValueFrom, timeout } from 'rxjs';
import {
  AI_CASH_INTENT_PATTERN,
  AI_SPEECH_TRANSCRIBE_PATTERN,
  CASHBOX_RECEIPT_MAX_BYTES,
  SPEECH_AUDIO_MAX_BYTES,
  normalizeKeyterms,
  normalizeSpeechMime,
  CASH_INTENT_MAX_CARDS,
  CASH_INTENT_MAX_CATEGORIES,
  CASH_INTENT_MAX_NAMES,
  Cashbox_type,
  ExpenseCategory,
  FINANCE_CASH_ASSISTANT_PRECHECK,
  SALARY_PATTERNS,
  Roles as RoleEnum,
  matchesDeclaredType,
  stripImageMetadata,
  type AiCashIntentReceipt,
  type AiCashIntentResponse,
  type AiSpeechTranscribeResponse,
  type CashAssistantPrecheckResult,
  type CashIntentCardRef,
  type CashIntentNameRef,
  type CashIntentCategoryRef,
  type CashIntentOperation,
} from '@app/common';
import { BotCashierRequired } from '../auth/bot-cashier.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { prepareReceiptAiImage } from '../finance-gateway.controller';
import {
  PDF_MIME,
  PDF_RECEIPT_UNREADABLE_MESSAGE,
  RECEIPT_FILE_TYPE_MESSAGE,
  isPdfUpload,
  pdfFirstPageToPng,
} from './pdf-receipt';
import {
  cardLooksLikePerson,
  counterpartyLooksLikeCard,
  isCardNameOnly,
  resolveCards,
  type CashAssistantNameConflict,
} from './card-match';
import {
  SOUND_HINT_MIN,
  SOUND_MARGIN,
  SOUND_SIMILAR_MIN,
  bestScoreInText,
  isSoundMatch,
  soundName,
  soundScore,
  textQueries,
  type SoundName,
} from './name-sound';
import { GENERIC_WORDS_RE, nameWords, uzStem } from './name-words';
import {
  hasPurpose,
  hasSalaryWord,
  isPlaceOnly,
  isPlainWord,
  isTwinName,
  someoneTook,
} from './plain-words';
import {
  CashAssistantCandidatesQueryDto,
  CashAssistantParseRequestDto,
  CashAssistantParseSwaggerDto,
  CashAssistantTranscribeSwaggerDto,
} from './cash-assistant.dto';

/** AI javobini kutish (bot 70 s kutadi). */
export const CASH_ASSISTANT_AI_TIMEOUT_MS = 60_000;
/** Ovoz → matn kutish (ai-service provayderga 25 s gacha beradi). */
export const CASH_ASSISTANT_STT_TIMEOUT_MS = 35_000;
export const SPEECH_AUDIO_TYPE_MESSAGE =
  'Faqat ovozli xabar qabul qilinadi (ogg, mp3, m4a, aac, webm, wav)';
const RPC_TIMEOUT_MS = 8_000;
const CANDIDATE_LIMIT = 5;
/** Chek summasi va yozilgan summa farqi shundan katta bo'lsa — «farq». */
const AMOUNT_TOLERANCE = 1;
const MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

interface JwtUser {
  sub: string;
  role?: string;
  roles?: string[];
}

/** `staff` — maoshini bosh ofis to'laydigan xodim («Maosh to'lash» ro'yxati). */
export type CashAssistantCandidateType =
  'market' | 'courier' | 'branch' | 'staff';

export interface CashAssistantCandidate {
  type: CashAssistantCandidateType;
  id: string;
  name: string;
  /**
   * Kontragent kassasi qoldig'i (market — HQ qarzi, kuryer — topshirishi
   * kerak); xodimda — maosh hisobi (musbat — unga qarzimiz, manfiy — avans).
   */
  balance: number | null;
  /**
   * Faqat o'xshash (ro'yxatdan taxminiy, aniq ham yaqin ham emas) — ehtimol
   * boshqa odam: bot uni yagona bo'lsa ham avtomatik tanlamaydi.
   */
  weak?: true;
}

/** Qaysi amalda kimni qidiramiz (xarajat — firma izohga, qidiruv yo'q). */
export const CANDIDATE_TYPE_BY_OPERATION: Partial<
  Record<CashIntentOperation, CashAssistantCandidateType>
> = {
  market_payment: 'market',
  courier_receive: 'courier',
  branch_receive: 'branch',
  salary_payment: 'staff',
};

const CASHBOX_TYPE_BY_CANDIDATE: Record<
  Exclude<CashAssistantCandidateType, 'staff'>,
  Cashbox_type
> = {
  market: Cashbox_type.FOR_MARKET,
  courier: Cashbox_type.FOR_COURIER,
  branch: Cashbox_type.BRANCH,
};

export function counterpartySearchTerms(name: string | null): string[] {
  const raw = String(name ?? '')
    .replace(/[%_\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  if (!raw) return [];
  const cleaned = raw
    .replace(GENERIC_WORDS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const primary = cleaned.length >= 2 ? cleaned : raw;
  const words = primary.split(' ').filter((w) => w.length >= 3);
  const longest = words.sort((a, b) => b.length - a.length)[0];
  const terms = longest && longest !== primary ? [primary, longest] : [primary];
  // Bitta so'z «8810ga», «Jasurdan» — qo'shimchasiz o'zak bilan ham (oxirida).
  const stem = primary.includes(' ') ? null : uzStem(primary);
  return stem && !terms.includes(stem) ? [...terms, stem] : terms;
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      next[j] = Math.min(
        prev[j] + 1,
        next[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    prev = next;
  }
  return prev[b.length];
}

/** AI tanlagan nom shunchalik o'xshasa — bot o'zi tanlaydi (aks holda so'raydi). */
export const AI_PICK_SOUND_MIN = 0.72;

/** Yaqin nom uchun chegara: «Fargana» ~ «Farg'ona» (0.86), «Jasr» ~ «Jasur» (0.8). */
export const NAME_SIMILARITY_MIN = 0.6;

/**
 * (ega 2026-12-17) Xato yozilgan nom: «Fargona», «Andjon», «Фаргона» —
 * har so'zning eng yaqin so'zi (Levenshtein), boshi mos — 0.9. 0..1.
 */
export function nameSimilarity(query: string | null, name: string): number {
  const wanted = nameWords(String(query ?? '')).map((w) => uzStem(w) ?? w);
  const have = nameWords(name);
  if (!wanted.length || !have.length) return 0;
  const best = wanted.map((word) =>
    Math.max(
      ...have.map((other) => {
        if (other === word) return 1;
        if (word.length >= 3 && other.startsWith(word)) return 0.9;
        return (
          1 - levenshtein(word, other) / Math.max(word.length, other.length)
        );
      }),
    ),
  );
  return best.reduce((sum, v) => sum + v, 0) / best.length;
}

/** Amal turini almashtirishga yetadigan yaqinlik (faqat harf xatosi). */
export const NEAR_NAME_MIN = 0.8;

/**
 * (staging 2026-12-18) Aniq mos yo'q, lekin nom ro'yxatdagisiga juda yaqin:
 * kirillda yoki bitta harf xato («Эбазар» ~ «eBaazar», «Andjon» ~
 * «Andijon»). Har so'z ≥ 4 harf va Levenshtein bo'yicha ≥ 0.8 — faqat boshi
 * mos («Ali» ~ «Alion», «Jas» ~ «Jasur») yaqin hisoblanmaydi.
 */
export function isNearNameMatch(
  query: string | null,
  candidateName: string,
): boolean {
  const wanted = nameWords(String(query ?? ''));
  const have = nameWords(candidateName);
  if (!wanted.length || !have.length) return false;
  return wanted.every((word) =>
    [word, uzStem(word)]
      .filter((form): form is string => !!form && form.length >= 4)
      .some((form) =>
        have.some(
          (other) =>
            1 -
              levenshtein(form, other) / Math.max(form.length, other.length) >=
            NEAR_NAME_MIN,
        ),
      ),
  );
}

/** Ro'yxat (yaqin nom va «📋 Ro'yxatdan tanlash») uchun ko'pi bilan shuncha qator. */
const LIST_FETCH_LIMIT = 500;
export const CANDIDATE_PAGE_SIZE = 8;

/** Summa («500», «2mln», «300k») — nom emas. */
const AMOUNT_TOKEN_RE =
  /^\d[\d.,]*(mln|million|ming|k|so['ʻ‘’]?m|sum|сум|тыс|млн)?$/iu;
/** Pul va usul so'zlari — «Farg'ona - 8810 500 ming click» dan nomni ajratishda tashlanadi. */
const FILLER_WORD_RE =
  /^(mln|million|ming|so['ʻ‘’]?m|sum|сум|тыс|млн|naqd|click|clik|klik|karta|kartadan|kartaga|payme|uzum|orqali|bilan|o['ʻ‘’]?tkazildi|o['ʻ‘’]?tkazdi|tashladi|tashlandi|berildi|berdi)$/iu;

/**
 * «Farg'ona - 8810 500 ming» / «Jasur → Alion» — chapda kimdan (kuryer /
 * filial), o'ngda market (birinchi so'z, raqam ham bo'lishi mumkin). AI
 * `market_name` bermasa — zaxira; natija ro'yxatlar bilan TASDIQLANSA
 * ishlatiladi.
 */
export function dashPair(text: string): { from: string; to: string } | null {
  const line = String(text ?? '').split(/\r?\n/)[0] ?? '';
  const match = /^(.*?\S)\s*(?:->|=>|→|[-–—]+)\s*(\S.*)$/u.exec(line);
  if (!match) return null;
  const from = match[1]
    .split(/\s+/)
    .filter(
      (token) =>
        token && !AMOUNT_TOKEN_RE.test(token) && !FILLER_WORD_RE.test(token),
    )
    .join(' ')
    .slice(0, 60);
  const to = match[2]
    .split(/\s+/)
    .find((token) => token && !FILLER_WORD_RE.test(token));
  return from.length >= 2 && to && to.length >= 2
    ? { from, to: to.slice(0, 60) }
    : null;
}

/**
 * AI o'qigan nom nomzod NOMIDA yaxlit so'z(lar) sifatida bormi («8810» →
 * «8810», «Jasur» → «Jasur Aliyev», «8810ga» → «8810», «Farg'ona» →
 * «Fargʻona»). Qidiruv telefon raqami bo'yicha ham topadi — amal turini
 * faqat nom mosligi o'zgartiradi.
 */
export function isStrongNameMatch(
  query: string | null,
  candidateName: string,
): boolean {
  const wanted = nameWords(String(query ?? ''));
  const haveWords = nameWords(candidateName);
  const have = new Set(haveWords);
  if (!wanted.length || !have.size) return false;
  // (ega 2026-12-18) Bo'sh joy farqi — bitta nom: «Baraka shop» = «Barakashop»
  // (ovozdan ham shunday yoziladi), «Barakashopga» = «Baraka Shop».
  const joined = wanted.join('');
  const joinedHave = haveWords.join('');
  if (
    (wanted.length > 1 || haveWords.length > 1) &&
    joined.length >= 4 &&
    [joined, uzStem(joined)].some(
      (form) => !!form && (form === joinedHave || have.has(form)),
    )
  ) {
    return true;
  }
  return wanted.every((word) => {
    if (have.has(word)) return true;
    const stem = uzStem(word);
    return stem !== null && have.has(stem);
  });
}

/** Nom emas: summa, usul va amal so'zlari — o'xshash nom qidirilmaydi. */
const NOT_NAME_RE =
  /^(degan|deb|bugun|kecha|pul|puli|uchun|bilan|orqali|karta\p{L}*|naqd\p{L}*|ber(dim|di|dik|ildi|ing)?|ol(dim|di|dik|indi|ing)?|o?tkaz\p{L}*|topshir\p{L}*|tola\p{L}*|ayir\p{L}*|chiq\p{L}*|yoz\p{L}*|xarajat\p{L}*|bir|ikki|uch|tort|besh|olti|yetti|sakkiz|toqqiz|on|yigirma|ottiz|qirq|ellik|oltmish|yetmish|sakson|toqson|yuz|yarim|milyon|kerak|va|yana|shu|bu|men|u|tuzatish)$/iu;
export const isNotNameWord = (word: string): boolean =>
  /^\d/.test(word)
    ? AMOUNT_TOKEN_RE.test(word) && !/^\d{3,6}$/.test(word)
    : FILLER_WORD_RE.test(word) || NOT_NAME_RE.test(word) || isPlainWord(word);

/** Nom bo'yicha topilgan qatorlar: aniq, talaffuzi bir xil yoki faqat o'xshash. */
interface NameRow {
  id: string;
  name: string;
  weak?: true;
}

/**
 * (ega 2026-12-19) Nomzodlarni saralaydi: aniq mos → talaffuzi / yozilishi
 * yaqin → faqat o'xshash (`weak`). Yaqinlar ichida aniq g'olib bo'lsa
 * («yumii» → «YOUME» 0.95, keyingisi 0.63), qolganlari `weak` — bot g'olibni
 * o'zi tanlaydi; teng bo'lsa — admin tanlaydi.
 */
export function rankByName(
  name: string | null,
  rows: ReadonlyArray<{ id: string; name: string; sound?: SoundName }>,
): NameRow[] {
  const scored = rows.map((row) => {
    const sound = row.sound ?? soundName(row.name);
    const exact = isStrongNameMatch(name, row.name);
    return {
      row: { id: row.id, name: row.name },
      exact,
      near:
        !exact &&
        !isTwinName(name, row.name) &&
        (isNearNameMatch(name, row.name) || isSoundMatch(name, sound)),
      score: Math.max(nameSimilarity(name, row.name), soundScore(name, sound)),
    };
  });
  const group = (x: (typeof scored)[number]) => (x.exact ? 2 : x.near ? 1 : 0);
  scored.sort((a, b) => group(b) - group(a) || b.score - a.score);
  const top = scored[0];
  return scored.map((x) => {
    const solid =
      group(x) > 0 &&
      group(x) === group(top) &&
      (x.exact || top.score - x.score < SOUND_MARGIN);
    return solid ? x.row : { ...x.row, weak: true as const };
  });
}

/**
 * AI o'xshash nomlar ro'yxatidan tanlagani. Aniq mos nom bo'lsa — o'zgarmaydi
 * (admin yozgani ustun). Aks holda u birinchi; talaffuzi ham yetarli yaqin
 * bo'lsa — yagona tanlov, aks holda faqat taklif (`weak`).
 */
export function withAiPick(
  name: string | null,
  rows: readonly NameRow[],
  pick: { id: string; name: string } | null,
): NameRow[] {
  if (!pick || rows.some((row) => isStrongNameMatch(name, row.name))) {
    return [...rows];
  }
  const trusted =
    !isTwinName(name, pick.name) &&
    soundScore(name, pick.name) >= AI_PICK_SOUND_MIN;
  const first: NameRow = {
    id: pick.id,
    name: pick.name,
    ...(trusted ? {} : { weak: true as const }),
  };
  const rest = rows
    .filter((row) => row.id !== pick.id)
    .map((row) => (trusted ? { ...row, weak: true as const } : row));
  return [first, ...rest];
}

export const OPERATION_BY_CANDIDATE: Record<
  CashAssistantCandidateType,
  CashIntentOperation
> = {
  market: 'market_payment',
  courier: 'courier_receive',
  branch: 'branch_receive',
  staff: 'salary_payment',
};

const CANDIDATE_TYPES: readonly CashAssistantCandidateType[] = [
  'market',
  'courier',
  'branch',
  'staff',
];
/** Bizga pul keladigan tomonlar (kuryer, filial) — yo'nalish bir xil. */
const INFLOW_TYPES: ReadonlySet<CashAssistantCandidateType> = new Set([
  'courier',
  'branch',
]);
/** Bosh kassadan pul chiqadigan, kontragenti bor amallar. */
const OUTFLOW_OPERATIONS: ReadonlySet<CashIntentOperation> = new Set([
  'expense',
  'market_payment',
  'salary_payment',
]);

/**
 * (ega 2026-12-17) Kontragent nomi ro'yxatlarda qayerda topilgani — bot
 * kartada izoh beradi. `operation` — yakuniy amal (admin amalni o'zgartirsa
 * izoh ko'rinmaydi).
 *   - `switched` — nom shu turda topildi, amal shunga o'zgardi (maoshda —
 *     AI o'zi tanlagan, lekin matnda «oylik» / «avans» yo'q bo'lsa ham);
 *   - `other_type` — nom boshqa turda bor, amal o'zgarmadi (yo'nalish yoki
 *     kategoriya boshqa) — admin «Tuzatish» bilan o'zgartiradi;
 *   - `ambiguous` — bir nechta turda bor;
 *   - `not_found` — xarajatda: hech qaysi ro'yxatda yo'q; maoshda — maosh
 *     ro'yxatida yo'q;
 *   - `guessed` — (2026-12-19) amal to'g'ri, lekin nom aniq emas, talaffuzi
 *     yoki yozilishi bo'yicha topildi («yumii» → «YOUME») — doim `near: true`.
 * `near: true` — aniq mos yo'q, faqat yaqin nom (kirill / harf xatosi) —
 * bot «nomni tekshiring» deydi.
 */
export interface CounterpartyMatch {
  kind: 'switched' | 'other_type' | 'ambiguous' | 'not_found' | 'guessed';
  operation: CashIntentOperation;
  types: CashAssistantCandidateType[];
  near?: true;
}

/**
 * AI amal turini nomdan bilmaydi («8810 firmaga …» — «firma» so'zi bilan
 * xarajat deydi). Nom ro'yxatda aniq topilsa — amal to'g'rilanadi, faqat
 * pul YO'NALISHI saqlansa: xarajat (chiqim) → marketga to'lov (chiqim, AI
 * kategoriya tanlamagan bo'lsa); kuryer ↔ filial qabuli (kirim); noma'lum —
 * topilgan tur. Chiqimni kirimga hech qachon aylantirmaydi.
 *
 * (ega 2026-12-19) Xodim: «Shaxriyorga 100 ming berdim» — xarajat emas, uning
 * maosh hisobidan. Maqsad aytilgan bo'lsa («benzin uchun») — xarajatligicha.
 */
export function resolveCounterpartyOperation(input: {
  operation: CashIntentOperation;
  category_id: string | null;
  /** Nom aniq mos kelgan turlar. */
  strong: readonly CashAssistantCandidateType[];
  /** Hamma qidiruv xatosiz tugadi. */
  searched: boolean;
  /**
   * Nom faqat YAQIN mos kelgan turlar (kirill / harf xatosi) — aniq mos
   * hech qaysi turda bo'lmasa, xuddi aniqdek ishlatiladi (`near: true`).
   */
  near?: readonly CashAssistantCandidateType[];
  /** Matnda «oylik», «maosh», «avans» bor. */
  salary?: boolean;
  /** Matnda pul nimaga berilgani aytilgan. */
  purpose?: boolean;
}): { operation: CashIntentOperation; match: CounterpartyMatch | null } {
  const { operation, salary = false } = input;
  const outflow = OUTFLOW_OPERATIONS.has(operation);
  // Kuryerning o'zi xodim: pul UNGA berilyapti — kuryerdan qabul emas.
  const listed = (types: readonly CashAssistantCandidateType[] = []) =>
    CANDIDATE_TYPES.filter(
      (t) =>
        types.includes(t) &&
        !(outflow && types.includes('staff') && INFLOW_TYPES.has(t)),
    );
  const exact = listed(input.strong);
  const strong = exact.length ? exact : listed(input.near);
  const flag = exact.length || !strong.length ? {} : { near: true as const };
  const loose = operation === 'expense' || operation === 'unknown';
  if (!strong.length) {
    return {
      operation,
      match:
        (operation === 'expense' || operation === 'salary_payment') &&
        input.searched
          ? { kind: 'not_found', operation, types: [] }
          : null,
    };
  }
  const own = CANDIDATE_TYPE_BY_OPERATION[operation];
  if (own && strong.includes(own)) {
    // (staging 2026-12-20) «X ga 1000 so'm berdim»: AI darrov «maosh» dedi,
    // lekin oylik / avans so'zi yo'q — bu taxmin, kartada sababi aytilsin.
    if (operation === 'salary_payment' && !salary && exact.length) {
      return {
        operation,
        match:
          strong.length > 1
            ? { kind: 'ambiguous', operation, types: strong }
            : { kind: 'switched', operation, types: ['staff'] },
      };
    }
    return {
      operation,
      match: exact.length
        ? null
        : { kind: 'guessed', operation, types: [own], near: true },
    };
  }
  // «Kamolaga avans»: market ham, xodim ham bor — «avans» xodimniki.
  const toStaff =
    salary && strong.includes('staff') && (outflow || operation === 'unknown');
  if (strong.length > 1 && !toStaff) {
    return {
      operation,
      match:
        loose || operation === 'salary_payment'
          ? { kind: 'ambiguous', operation, types: strong, ...flag }
          : null,
    };
  }
  const type = toStaff ? 'staff' : strong[0];
  const canSwitch =
    operation === 'unknown' ||
    toStaff ||
    (operation === 'expense' && type === 'market' && !input.category_id) ||
    (operation === 'expense' &&
      type === 'staff' &&
      !input.category_id &&
      !input.purpose) ||
    (operation === 'market_payment' && type === 'staff' && !input.purpose) ||
    (operation === 'salary_payment' && type === 'market' && !salary) ||
    (own !== undefined && INFLOW_TYPES.has(own) && INFLOW_TYPES.has(type));
  if (canSwitch) {
    const target = OPERATION_BY_CANDIDATE[type];
    return {
      operation: target,
      match: { kind: 'switched', operation: target, types: [type], ...flag },
    };
  }
  return {
    operation,
    match: { kind: 'other_type', operation, types: [type], ...flag },
  };
}

/**
 * (ega 2026-12-17) «Marketga o'tkazma»: kuryer yoki filial pulni
 * to'g'ridan-to'g'ri market kartasiga o'tkazgan («Farg'ona - 8810»). Pul
 * ikkala hisobdan ayiriladi (kuryer / filial qarzi va HQ ning marketga
 * qarzi) — mavjud `click_to_market` yo'li. Kimdan nomi kuryer YOKI filialda
 * aniq topilsa — o'sha qabul; bo'lmasa AI ning qabul turi (yo'q bo'lsa —
 * kuryerdan qabul, admin kartada tanlaydi).
 */
export function resolveTransferOperation(input: {
  operation: CashIntentOperation;
  strong: readonly CashAssistantCandidateType[];
  /** Aniq mos yo'q — talaffuzi / yozilishi yaqin turlar. */
  near?: readonly CashAssistantCandidateType[];
}): { operation: CashIntentOperation; match: CounterpartyMatch | null } {
  const inflowOf = (types: readonly CashAssistantCandidateType[] = []) =>
    CANDIDATE_TYPES.filter(
      (type) => INFLOW_TYPES.has(type) && types.includes(type),
    );
  const exact = inflowOf(input.strong);
  const inflow = exact.length ? exact : inflowOf(input.near);
  const flag = exact.length ? {} : { near: true as const };
  if (inflow.length === 1) {
    const target = OPERATION_BY_CANDIDATE[inflow[0]];
    const same = target === input.operation;
    return {
      operation: target,
      match:
        same && exact.length
          ? null
          : {
              kind: same ? 'guessed' : 'switched',
              operation: target,
              types: inflow,
              ...flag,
            },
    };
  }
  const operation =
    input.operation === 'courier_receive' ||
    input.operation === 'branch_receive'
      ? input.operation
      : 'courier_receive';
  return {
    operation,
    match:
      inflow.length > 1
        ? { kind: 'ambiguous', operation, types: inflow, ...flag }
        : null,
  };
}

/**
 * (staging sinovi 2026-12-17) AI oddiy marketga to'lovda ham `market_name`
 * ni to'ldiradi («eBaazar ga 15 ming naqd berdim» → o'tkazma bo'lib
 * qolgan edi). «Marketga o'tkazma» faqat: kimdan (kuryer / filial) nomi bor
 * va market nomidan boshqa, AI qabul turi + `card_to_market` degan, matnda
 * «naqd» yo'q (o'tkazma faqat Click / karta).
 */
export function acceptsTransfer(input: {
  operation: CashIntentOperation;
  method: string | null;
  counterparty_name: string | null;
  market_name: string | null;
  text: string;
}): boolean {
  const from = String(input.counterparty_name ?? '').trim();
  const to = String(input.market_name ?? '').trim();
  if (!from || !to) return false;
  if (isStrongNameMatch(from, to) || isStrongNameMatch(to, from)) return false;
  if (input.method !== 'card_to_market') return false;
  if (
    input.operation !== 'courier_receive' &&
    input.operation !== 'branch_receive'
  ) {
    return false;
  }
  return inferMethodFromText(input.text, input.operation) !== 'cash';
}

/**
 * (staging sinovi 2026-12-17) AI nomni qisqartiradi: «Chilonzor filiali
 * (Bahodir)» → «Bahodir», «TEST Claude Rizo Kuryer» → «Rizo» — bot esa
 * nomi aynan «Bahodir» bo'lgan BOSHQA filialni tanlab yuborardi. Matnda
 * nomzodning TO'LIQ nomi (har so'zi, qo'shimchasi bilan ham) bo'lsa va u AI
 * nomidan uzun bo'lsa — o'sha to'liq nom (bir nechta teng uzun bo'lsa —
 * o'zgarmaydi, admin tanlaydi).
 */
export function fullNameFromText(
  text: string,
  rows: readonly CashAssistantCandidate[],
  current: string | null,
): string | null {
  // «kuryer» / «filial» ham hisobga olinadi: «… Rizo Kuryer» ≠ «… Rizo Filial Kuryer».
  const words = new Set<string>();
  for (const word of nameWords(text, true)) {
    words.add(word);
    const stem = uzStem(word);
    if (stem) words.add(stem);
  }
  const contained = rows
    .map((row) => ({ row, parts: nameWords(row.name, true) }))
    .filter(
      ({ parts }) => parts.length > 0 && parts.every((p) => words.has(p)),
    );
  if (!contained.length) return null;
  const longest = Math.max(...contained.map((c) => c.parts.length));
  const best = contained.filter((c) => c.parts.length === longest);
  if (best.length !== 1) return null;
  return longest > nameWords(String(current ?? ''), true).length
    ? best[0].row.name
    : null;
}

/** Nomi aniq moslari oldinda, ≤ 5. */
export function strongFirst(
  rows: readonly CashAssistantCandidate[],
  name: string | null,
): CashAssistantCandidate[] {
  const strong = rows.filter((row) => isStrongNameMatch(name, row.name));
  const rest = rows.filter((row) => !strong.includes(row));
  return [...strong, ...rest].slice(0, CANDIDATE_LIMIT);
}

const CASH_WORD_RE = /(?<![\p{L}])(naqd|нақд|налич|налик|cash|кэш|кеш)/iu;
const CARD_WORD_RE =
  /(?<![\p{L}])(karta|карт|click|клик|payme|пейми|uzum|перевод|o['ʻ‘’]?tkaz)/iu;

/**
 * AI usulni qoldirib ketsa (2026-12-17 staging: «… 150 ming naqd» — usul
 * bo'sh) — matndagi aniq so'z: faqat bittasi bo'lsa («kartadan naqd» — yo'q).
 */
export function inferMethodFromText(
  text: string,
  operation: CashIntentOperation,
): 'cash' | 'card' | null {
  if (
    ![
      'expense',
      'market_payment',
      'courier_receive',
      'branch_receive',
      'salary_payment',
    ].includes(operation)
  ) {
    return null;
  }
  const cash = CASH_WORD_RE.test(text);
  const card = CARD_WORD_RE.test(text);
  if (cash === card) return null;
  return cash ? 'cash' : 'card';
}

export interface CashAssistantChecks {
  duplicate_photo: boolean;
  duplicate_reference: boolean;
  similar_recent: CashAssistantPrecheckResult['similar_recent'];
  /** Chekdagi summa ≠ yozilgan summa (ikkalasi bor) — admin tanlaydi (ega qarori 4). */
  amount_mismatch: boolean;
  /** Chekdagi kartamiz tomoni HQ kartalaridan biriga mos (bo'lsa). */
  receipt_card_match: { side: 'recipient' | 'payer'; card_id: string } | null;
  /** Chekda bizning tomon kartasi bor, lekin HQ kartalariga mos emas. */
  card_mismatch: boolean;
}

/**
 * Chekdagi qaysi tomon BIZNING (HQ) kartamiz: qabulda — oluvchi, to'lovda —
 * to'lovchi; `card_to_market` (pul market kartasiga) va karta↔naqd — tekshirilmaydi.
 */
export function ourReceiptSides(
  operation: CashIntentOperation,
  method: string | null,
): Array<'recipient' | 'payer'> {
  if (method === 'card_to_market' || method === 'cash') return [];
  switch (operation) {
    case 'courier_receive':
    case 'branch_receive':
      return ['recipient'];
    case 'expense':
    case 'market_payment':
    case 'salary_payment':
      return ['payer'];
    case 'card_transfer':
      return ['payer', 'recipient'];
    default:
      return [];
  }
}

export function receiptChecks(input: {
  operation: CashIntentOperation;
  method: string | null;
  amount: number | null;
  receipt: AiCashIntentReceipt | null;
  cards: readonly CashIntentCardRef[];
}): Pick<
  CashAssistantChecks,
  'amount_mismatch' | 'receipt_card_match' | 'card_mismatch'
> {
  const { receipt } = input;
  const amount_mismatch =
    !!receipt &&
    receipt.amount !== null &&
    input.amount !== null &&
    Math.abs(receipt.amount - input.amount) > AMOUNT_TOLERANCE;
  let receipt_card_match: CashAssistantChecks['receipt_card_match'] = null;
  let card_mismatch = false;
  const known = input.cards.filter((card) => card.last4);
  if (receipt && known.length) {
    for (const side of ourReceiptSides(input.operation, input.method)) {
      const last4 =
        side === 'recipient'
          ? receipt.recipient_card_last4
          : receipt.payer_card_last4;
      if (!last4) continue;
      const card = known.find((c) => c.last4 === last4);
      if (card) {
        receipt_card_match ??= { side, card_id: card.id };
      } else {
        card_mismatch = true;
      }
    }
  }
  return { amount_mismatch, receipt_card_match, card_mismatch };
}

/**
 * Botga nomzodlar: yakuniy amal turiniki avval, keyin qolganlari (admin
 * amalni «Tuzatish» bilan o'zgartirsa — bot shulardan tanlaydi). Har turda
 * nomi aniq moslari oldinda; har turdan ≤ 5.
 */
export function orderCandidates(
  byType: ReadonlyMap<CashAssistantCandidateType, CashAssistantCandidate[]>,
  proposal: {
    operation: CashIntentOperation;
    counterparty_name: string | null;
  },
): CashAssistantCandidate[] {
  const own = CANDIDATE_TYPE_BY_OPERATION[proposal.operation];
  const order = own
    ? [own, ...CANDIDATE_TYPES.filter((type) => type !== own)]
    : [...CANDIDATE_TYPES];
  return order.flatMap((type) =>
    strongFirst(byType.get(type) ?? [], proposal.counterparty_name),
  );
}

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin matni / chek rasmi → kassa
 * amali TAKLIFI. HECH NARSA YOZMAYDI: pul faqat admin botda tasdiqlagach,
 * bot MAVJUD endpointlarni (`PATCH /finance/cashbox/spend` va h.k.) shu
 * adminning tokeni bilan chaqirganda yoziladi.
 */
/** Nomlar ro'yxati shuncha vaqt xotirada turadi (yangi market 1 daqiqada chiqadi). */
export const DIRECTORY_TTL_MS = 60_000;

interface DirectoryRow {
  id: string;
  name: string;
  sound: SoundName;
}

/** «Maosh to'lash» ro'yxatidagi xodim. */
interface StaffRow {
  id: string;
  name: string;
  balance: number | null;
}

@ApiTags('Finance')
@Controller('finance/cash-assistant')
export class CashAssistantGatewayController {
  private readonly logger = new Logger('CashAssistant');
  /** Nomlar ro'yxati (faqat id va nom) — har xabarda qayta so'ralmasin. */
  private readonly directory = new Map<
    CashAssistantCandidateType,
    { at: number; rows: DirectoryRow[] }
  >();

  constructor(
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    @Optional() @Inject('AI') private readonly aiClient?: ClientProxy,
  ) {}

  private rpc<T>(
    client: ClientProxy,
    cmd: string,
    payload: object,
    ms = RPC_TIMEOUT_MS,
  ): Promise<T> {
    return firstValueFrom(client.send<T>({ cmd }, payload).pipe(timeout(ms)));
  }

  private roles(user: JwtUser): string[] {
    return Array.from(
      new Set(
        [...(Array.isArray(user?.roles) ? user.roles : []), user?.role]
          .map((r) =>
            String(r ?? '')
              .trim()
              .toLowerCase(),
          )
          .filter(Boolean),
      ),
    );
  }

  @Post('parse')
  @HttpCode(200)
  // Faqat superadmin yoqqan bot tokeni (veb tokeni ham 403 — AI xarajati).
  @BotCashierRequired()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: CashAssistantParseSwaggerDto })
  @ApiOperation({
    summary: '(Bot kassir yordamchisi) Matn / chek → kassa amali taklifi',
    description:
      "FAQAT Telegram bot tokeni (`auth: 'telegram'`, `bot_cashier: true` — superadmin «Xodimlar» da yoqadi), rol superadmin/admin; boshqasi — 403. HECH NARSA YOZMAYDI. Multipart: `text` (≤ 1000) va/yoki `photo` (jpeg/png/webp yoki PDF ≤ 5 MB, saqlanmaydi; PDF — 1-sahifasi rasm qilib o'qiladi). Javob `data`: `proposal` (operation: expense | market_payment | courier_receive | branch_receive | salary_payment | card_transfer | card_convert | unknown; amount — MATNDAGI summa; method cash|card|card_to_market; convert_direction; category_id; card_id; from_card_id; to_card_id; counterparty_name; comment; confidence) yoki `null` + `ai_error`; `receipt` (chekdan: amount, currency, date, recipient/payer name + card_last4, bank, reference) | null; `candidates` (`{ type: market|courier|branch|staff, id, name, balance, weak? }`; `staff` — maoshini bosh ofis to'laydigan xodim, uning `balance` i — maosh hisobi: musbat — unga qarzimiz, manfiy — avans; yakuniy amal turiniki avval, keyin boshqa turlar, har turdan ≤ 5; nomi aniq moslari oldinda; `weak: true` — nom so'z bo'yicha ham, yaqin yozilish bo'yicha ham mos emas (faqat o'xshash) — bot o'zi tanlamaydi; «aka», «opa» kabi hurmat so'zlari nomga kirmaydi); `counterparty_match` (`{ kind: switched|other_type|ambiguous|not_found|guessed, operation, types, near? }` | null — kontragent nomi market / kuryer / filial / xodim ro'yxatida qayerda topildi; `switched` — `proposal.operation` shu sababli o'zgardi (yoki `salary_payment`, matnda «oylik» / «avans» so'zi yo'q), pul yo'nalishi saqlanadi; `near: true` — aniq mos yo'q, faqat yaqin nom: kirillda, harf xatosi yoki talaffuzi bo'yicha («yumii» → «YOUME»); `guessed` — amal to'g'ri, nom shunday taxmin qilindi. Nomzodlardan aniq g'olib bo'lsa, qolganlari `weak`); `card_match` (`{ card?, from_card?, to_card?: { reason: unnamed|ambiguous|receipt_conflict, card_ids } }` | null — karta faqat matnda (nomi, banki, oxirgi 4 raqami) yoki chekda aniq bo'lsa tanlanadi, aks holda tegishli `*card_id` — null va shu yerda sababi, ehtimoliy kartalari bilan; HQ da bitta karta bo'lsa — o'sha); `name_conflict` (`{ name, direction: from|to, card_ids, types }` | null — nom ham kartaga, ham kuryer / filial / market / xodimga mos, qaysi biri ekani aniq emas — bot so'raydi); `checks` (`duplicate_photo`, `duplicate_reference`, `similar_recent` — HQ asosiy kassada 24 soatda shu tur/summa, `amount_mismatch` — chekdagi ≠ yozilgan, `receipt_card_match`, `card_mismatch`); `receipt_settings`; `categories`, `cards` (HQ asosiy kassa — tahrirlash menyusi uchun); `photo_sha256`.",
  })
  @UseInterceptors(
    FileInterceptor('photo', {
      storage: memoryStorage(),
      limits: { fileSize: 2 * CASHBOX_RECEIPT_MAX_BYTES, files: 1 },
    }),
  )
  async parse(
    @Req() req: { user: JwtUser },
    @Body() dto: CashAssistantParseRequestDto,
    @UploadedFile()
    photo: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    const user = req.user;
    const text = String(dto?.text ?? '').trim();
    const image = photo?.buffer?.length ? await this.readPhoto(photo) : null;
    if (!text && !image) {
      throw new BadRequestException('Matn yoki chek rasmi kerak');
    }
    // Ro'yxatlar bo'lmasa ham AI ishlaydi (kategoriya / karta — null, bot so'raydi).
    const [categories, cards, receiptSettings, names] = await Promise.all([
      this.loadCategories().catch(() => [] as CashIntentCategoryRef[]),
      this.loadCards().catch(() => [] as CashIntentCardRef[]),
      this.rpc<{ data?: unknown }>(
        this.financeClient,
        'finance.receipt.settings.get',
        {},
      )
        .then((r) => r?.data ?? null)
        .catch(() => null),
      this.namesLikeText(text, user),
    ]);
    const ai = await this.callAi({
      text,
      image,
      categories,
      cards,
      names,
      user,
    });
    if (!ai.ok) {
      return {
        statusCode: 200,
        message: 'Cash assistant proposal',
        data: {
          proposal: null,
          ai_error: ai.reason,
          receipt: null,
          candidates: [],
          market_candidates: [],
          counterparty_match: null,
          card_match: null,
          name_conflict: null,
          checks: null,
          receipt_settings: receiptSettings,
          categories,
          cards,
          photo_sha256: image?.sha256 ?? null,
        },
      };
    }
    const proposal = {
      ...ai,
      market_name: ai.market_name ?? null,
      counterparty_ref: ai.counterparty_ref ?? null,
      market_ref: ai.market_ref ?? null,
    };
    // AI `market_name` — faqat haqiqiy o'tkazmada; aks holda u to'lov oluvchi.
    if (proposal.market_name && !acceptsTransfer({ ...proposal, text })) {
      proposal.counterparty_name ??= proposal.market_name;
      proposal.counterparty_ref ??= proposal.market_ref;
      proposal.market_name = null;
    }
    // AI ro'yxatdan tanlagan, lekin nomni yozmagan bo'lsa — ro'yxatdagi nom.
    proposal.counterparty_name ??= proposal.counterparty_ref?.name ?? null;
    const salary = hasSalaryWord(text);
    const purpose = hasPurpose(text);
    // «ujin uchun 100 ming magazinga berdim» — «magazin» nom emas.
    if (isPlaceOnly(proposal.counterparty_name)) {
      proposal.counterparty_name = null;
      proposal.counterparty_ref = null;
      if (proposal.operation === 'market_payment' && purpose) {
        proposal.operation = 'expense';
      }
    }
    // «Xodimlar oyligi» kategoriyasi — kassa chiqimi emas, maosh hisobidan.
    const salaryCategory = categories.some(
      (c) =>
        c.id === proposal.category_id &&
        c.ledger_category === ExpenseCategory.SALARY,
    );
    // «Shaxriyor 100 ming oldi» — u bizdan oldi: qabul emas.
    const tookFromUs =
      someoneTook(text) &&
      (proposal.operation === 'courier_receive' ||
        proposal.operation === 'branch_receive');
    if ((proposal.operation === 'expense' && salaryCategory) || tookFromUs) {
      proposal.operation = 'salary_payment';
      proposal.category_id = null;
      proposal.market_name = null;
      proposal.market_ref = null;
    }
    // (ega 2026-12-19) «Kamola kartasidan 500 ming reklama» — «Kamola» karta.
    if (
      (proposal.operation === 'expense' ||
        proposal.operation === 'salary_payment') &&
      isCardNameOnly(text, proposal.counterparty_name, cards)
    ) {
      proposal.counterparty_name = null;
      proposal.counterparty_ref = null;
    }
    // Kontragent nomi market / kuryer / filial ro'yxatida — amal turi shundan.
    let lookup = await this.lookupCounterparty(
      proposal.operation,
      proposal.counterparty_name,
      user,
      proposal.counterparty_ref,
    );
    // «Farg'ona - 8810»: kimdan (kuryer / filial) → qaysi marketga.
    let marketRows: CashAssistantCandidate[] = [];
    if (proposal.market_name) {
      marketRows =
        (await this.candidatesOrNull(
          'market',
          proposal.market_name,
          user,
          proposal.market_ref,
        )) ?? [];
    } else {
      const pair = dashPair(text);
      // «A - B … naqd» — o'tkazma emas (faqat Click / karta).
      if (pair && inferMethodFromText(text, 'courier_receive') !== 'cash') {
        const [source, rows] = await Promise.all([
          this.lookupCounterparty('courier_receive', pair.from, user),
          this.candidatesOrNull('market', pair.to, user),
        ]);
        // Faqat ikkala tomon ro'yxatda aniq topilsa (aks holda AI natijasi).
        if (
          source.strong.some((type) => INFLOW_TYPES.has(type)) &&
          rows?.some((row) => isStrongNameMatch(pair.to, row.name))
        ) {
          proposal.counterparty_name = pair.from;
          proposal.market_name = pair.to;
          lookup = source;
          marketRows = rows;
        }
      }
    }
    const resolved = proposal.market_name
      ? resolveTransferOperation({
          operation: proposal.operation,
          strong: lookup.strong,
          near: lookup.near,
        })
      : resolveCounterpartyOperation({
          operation: proposal.operation,
          category_id: proposal.category_id,
          strong: lookup.strong,
          near: lookup.near,
          searched: lookup.searched,
          salary,
          purpose,
        });
    if (proposal.market_name) proposal.method = 'card_to_market';
    if (resolved.operation !== proposal.operation) {
      proposal.operation = resolved.operation;
      // Marketga to'lov / maosh / qabulda xarajat kategoriyasi yo'q.
      proposal.category_id = null;
    }
    proposal.method ??= inferMethodFromText(text, proposal.operation);
    // AI qisqartirgan nom → matndagi to'liq nom (bot aniq nomzodni tanlaydi).
    const ownType = CANDIDATE_TYPE_BY_OPERATION[proposal.operation];
    if (ownType) {
      proposal.counterparty_name =
        fullNameFromText(
          text,
          lookup.byType.get(ownType) ?? [],
          proposal.counterparty_name,
        ) ?? proposal.counterparty_name;
    }
    if (proposal.market_name) {
      proposal.market_name =
        fullNameFromText(text, marketRows, proposal.market_name) ??
        proposal.market_name;
    }
    const local = receiptChecks({
      operation: proposal.operation,
      method: proposal.method,
      amount: proposal.amount,
      receipt: proposal.receipt,
      cards,
    });
    // (ega 2026-12-19) Karta faqat matnda yoki chekda aniq bo'lsa tanlanadi —
    // aks holda bo'sh qoladi va bot «Qaysi karta?» deb so'raydi.
    const known =
      proposal.operation === 'expense' ||
      lookup.strong.length > 0 ||
      lookup.near.length > 0;
    const resolvedCards = resolveCards({
      text,
      operation: proposal.operation,
      method: proposal.method,
      cards,
      picked: proposal,
      counterpartyNames: [
        known ? proposal.counterparty_name : null,
        proposal.market_name,
      ],
      receiptLast4: {
        payer: proposal.receipt?.payer_card_last4 ?? null,
        recipient: proposal.receipt?.recipient_card_last4 ?? null,
      },
    });
    proposal.card_id = resolvedCards.card_id;
    proposal.from_card_id = resolvedCards.from_card_id;
    proposal.to_card_id = resolvedCards.to_card_id;
    // Karta aytilgan («Humodan 500 ming ijara») — usul ham karta.
    if (
      !proposal.method &&
      cards.length > 1 &&
      proposal.card_id &&
      (proposal.operation === 'expense' ||
        CANDIDATE_TYPE_BY_OPERATION[proposal.operation]) &&
      !CASH_WORD_RE.test(text)
    ) {
      proposal.method = 'card';
    }
    const conflict = await this.nameConflict({
      text,
      proposal,
      cards,
      strong: lookup.strong,
      user,
    });
    if (conflict) {
      // Bot «kuryer / filial / market» tanlansa — nomzod shu ro'yxatdan.
      for (const [type, rows] of conflict.rows) lookup.byType.set(type, rows);
    }
    const candidates = orderCandidates(
      lookup.byType,
      conflict?.rows.size
        ? { ...proposal, counterparty_name: conflict.value.name }
        : proposal,
    );
    const amounts = [proposal.amount, proposal.receipt?.amount].filter(
      (v): v is number => typeof v === 'number' && v > 0,
    );
    const toStaff = proposal.operation === 'salary_payment';
    const staffIds = candidates
      .filter((c) => c.type === 'staff' && !c.weak)
      .map((c) => c.id);
    const precheck = await this.rpc<
      { data?: CashAssistantPrecheckResult } | CashAssistantPrecheckResult
    >(this.financeClient, FINANCE_CASH_ASSISTANT_PRECHECK, {
      operation: proposal.operation,
      // Oylik kuni hammaga bir xil summa to'lanadi — takror faqat shu xodim
      // bo'yicha (kimligi noma'lum bo'lsa — tekshirilmaydi).
      amounts: toStaff && !staffIds.length ? [] : amounts,
      ...(toStaff ? { source_user_ids: staffIds } : {}),
      file_sha256: image?.sha256 ?? null,
      receipt_reference: proposal.receipt?.reference ?? null,
    })
      .then((r) =>
        r && 'data' in r && r.data
          ? r.data
          : (r as CashAssistantPrecheckResult),
      )
      .catch(() => null);
    const fields = {
      operation: proposal.operation,
      amount: proposal.amount,
      method: proposal.method,
      convert_direction: proposal.convert_direction,
      category_id: proposal.category_id,
      card_id: proposal.card_id,
      from_card_id: proposal.from_card_id,
      to_card_id: proposal.to_card_id,
      counterparty_name: proposal.counterparty_name,
      market_name: proposal.market_name,
      comment: proposal.comment,
      confidence: proposal.confidence,
    };
    const checks: CashAssistantChecks = {
      duplicate_photo: precheck?.duplicate_photo === true,
      duplicate_reference: precheck?.duplicate_reference === true,
      similar_recent: Array.isArray(precheck?.similar_recent)
        ? precheck.similar_recent
        : [],
      ...local,
    };
    return {
      statusCode: 200,
      message: 'Cash assistant proposal',
      data: {
        proposal: fields,
        ai_error: null,
        receipt: proposal.receipt,
        candidates,
        market_candidates: strongFirst(marketRows, proposal.market_name),
        counterparty_match: resolved.match,
        card_match: resolvedCards.match,
        name_conflict: conflict?.value ?? null,
        checks,
        receipt_settings: receiptSettings,
        categories,
        cards,
        photo_sha256: image?.sha256 ?? null,
      },
    };
  }

  /**
   * `POST /finance/receipts` bilan bir xil tekshiruv; sha256 — saqlanadigan
   * fayl bilan bir xil. PDF chek — 1-sahifasi PNG (chek yuklashdagidek).
   */
  private async readPhoto(photo: { buffer?: Buffer; mimetype?: string }) {
    let buffer = photo.buffer as Buffer;
    let mime = String(photo.mimetype ?? '').toLowerCase();
    if (isPdfUpload(mime, buffer)) {
      if (buffer.length > CASHBOX_RECEIPT_MAX_BYTES) {
        throw new BadRequestException('Fayl hajmi 5 MB dan oshmasligi kerak');
      }
      const png = await pdfFirstPageToPng(buffer);
      if (!png) throw new BadRequestException(PDF_RECEIPT_UNREADABLE_MESSAGE);
      buffer = png;
      mime = 'image/png';
    } else if (mime === PDF_MIME) {
      // PDF deb e'lon qilingan, mazmuni PDF emas (buzilgan / boshqa fayl).
      throw new BadRequestException(PDF_RECEIPT_UNREADABLE_MESSAGE);
    }
    if (!MIME_TYPES.has(mime)) {
      throw new BadRequestException(RECEIPT_FILE_TYPE_MESSAGE);
    }
    if (buffer.length > CASHBOX_RECEIPT_MAX_BYTES) {
      throw new BadRequestException('Rasm hajmi 5 MB dan oshmasligi kerak');
    }
    if (!matchesDeclaredType(buffer, mime)) {
      throw new BadRequestException(
        "Fayl mazmuni e'lon qilingan turga mos emas",
      );
    }
    const clean = stripImageMetadata(buffer, mime);
    if (!clean) {
      throw new BadRequestException("Rasm buzilgan yoki o'qib bo'lmaydi");
    }
    return {
      clean,
      mime,
      sha256: createHash('sha256').update(clean).digest('hex'),
    };
  }

  private async callAi(input: {
    text: string;
    image: { clean: Buffer; mime: string } | null;
    categories: CashIntentCategoryRef[];
    cards: CashIntentCardRef[];
    names: CashIntentNameRef[];
    user: JwtUser;
  }): Promise<AiCashIntentResponse> {
    if (!this.aiClient) return { ok: false, reason: 'disabled' };
    let imagePart = {};
    if (input.image) {
      const prepared = await prepareReceiptAiImage(
        input.image.clean.toString('base64'),
        input.image.mime,
      );
      if ('reason' in prepared) {
        throw new BadRequestException(
          prepared.reason === 'too_large'
            ? 'Rasm juda katta — kichikroq skrinshot yuboring'
            : "Rasm buzilgan yoki o'qib bo'lmaydi",
        );
      }
      imagePart = {
        image_base64: prepared.image_base64,
        media_type: prepared.media_type,
      };
    }
    try {
      return await firstValueFrom(
        this.aiClient
          .send<AiCashIntentResponse>(
            { cmd: AI_CASH_INTENT_PATTERN },
            {
              text: input.text || null,
              ...imagePart,
              categories: input.categories,
              cards: input.cards,
              names: input.names,
              requester: {
                id: String(input.user?.sub ?? ''),
                roles: this.roles(input.user),
              },
              trace_id: `u${String(input.user?.sub ?? '')}`,
              deadline_at: Date.now() + CASH_ASSISTANT_AI_TIMEOUT_MS - 5000,
            },
          )
          .pipe(timeout(CASH_ASSISTANT_AI_TIMEOUT_MS)),
      );
    } catch {
      // Logga faqat foydalanuvchi ID (matn / rasm YO'Q).
      this.logger.warn(`cash_intent xatosi user=${String(input.user?.sub)}`);
      return { ok: false, reason: 'network' };
    }
  }

  private async loadCategories(): Promise<CashIntentCategoryRef[]> {
    const res = await this.rpc<{ data?: { items?: unknown } }>(
      this.financeClient,
      'finance.cashbox.expense_categories.list',
      { include_deleted: false },
    );
    const items = Array.isArray(res?.data?.items) ? res.data.items : [];
    return items
      .filter(
        (row: Record<string, unknown>) =>
          row?.is_deleted !== true && row?.id != null && row?.name,
      )
      .slice(0, CASH_INTENT_MAX_CATEGORIES)
      .map((row: Record<string, unknown>) => ({
        id: String(row.id),
        name: String(row.name),
        // `salary` kategoriya tanlovda yo'q — u `salary_payment` amali bo'ladi.
        ledger_category:
          typeof row.ledger_category === 'string' ? row.ledger_category : null,
      }));
  }

  /** HQ asosiy kassa kartalari (faollari) — `branch_id` siz = asosiy kassa. */
  private async loadCards(): Promise<CashIntentCardRef[]> {
    const res = await this.rpc<{ data?: { cards?: unknown } }>(
      this.financeClient,
      'finance.cashbox.cards.list',
      { include_inactive: false },
    );
    const items = Array.isArray(res?.data?.cards) ? res.data.cards : [];
    return items
      .filter(
        (row: Record<string, unknown>) =>
          row?.id != null && row?.name && row?.is_active !== false,
      )
      .slice(0, CASH_INTENT_MAX_CARDS)
      .map((row: Record<string, unknown>) => ({
        id: String(row.id),
        name: String(row.name),
        last4:
          typeof row.last4 === 'string' && /^\d{4}$/.test(row.last4)
            ? row.last4
            : null,
        bank_name: typeof row.bank_name === 'string' ? row.bank_name : null,
        is_default: row.is_default === true,
      }));
  }

  /**
   * (ega 2026-12-18) Ovozli buyruq: Telegram ovozi → MATN (ElevenLabs
   * Scribe, ai-service). Hech narsa yozmaydi; matnni bot `parse` ga beradi.
   * Himoya `parse` bilan bir xil (faqat yoqilgan bot tokeni, SA/admin).
   */
  @Post('transcribe')
  @HttpCode(200)
  @BotCashierRequired()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: CashAssistantTranscribeSwaggerDto })
  @ApiOperation({
    summary: '(Bot kassir yordamchisi) Ovozli xabar → matn',
    description:
      "FAQAT Telegram bot tokeni (`bot_cashier: true`), rol superadmin/admin; boshqasi — 403. HECH NARSA YOZMAYDI, ovoz saqlanmaydi. Multipart `audio` (ogg/opus, mp3, m4a, aac, webm, wav; ≤ 2 MB). Javob `data`: `{ text, language, duration_seconds }`; matnga aylantirib bo'lmasa `{ text: null, error }` — `error`: `disabled` (ovozli buyruq yoqilmagan — server kaliti yo'q), `invalid_audio` (ovozni o'qib bo'lmadi), `rate_limited`, `network`. `text` bo'sh satr — ovozda gap eshitilmadi.",
  })
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: SPEECH_AUDIO_MAX_BYTES, files: 1 },
    }),
  )
  async transcribe(
    @Req() req: { user: JwtUser },
    @UploadedFile()
    audio: { buffer?: Buffer; mimetype?: string; size?: number } | undefined,
  ) {
    if (!audio?.buffer?.length) {
      throw new BadRequestException('Ovozli xabar (audio) kerak');
    }
    const mime = normalizeSpeechMime(audio.mimetype);
    if (!mime) throw new BadRequestException(SPEECH_AUDIO_TYPE_MESSAGE);
    if (audio.buffer.length > SPEECH_AUDIO_MAX_BYTES) {
      throw new BadRequestException("Ovozli xabar 2 MB gacha bo'lishi kerak");
    }
    const result = await this.callSpeech(audio.buffer, mime, req.user);
    if (!result.ok) {
      return {
        statusCode: 200,
        message: 'Cash assistant transcript',
        data: { text: null, error: result.reason },
      };
    }
    return {
      statusCode: 200,
      message: 'Cash assistant transcript',
      data: {
        text: result.text,
        language: result.language,
        duration_seconds: result.duration_seconds,
      },
    };
  }

  private async callSpeech(
    audio: Buffer,
    mime: string,
    user: JwtUser,
  ): Promise<AiSpeechTranscribeResponse> {
    if (!this.aiClient) return { ok: false, reason: 'disabled' };
    const keyterms = await this.speechKeyterms(user);
    try {
      return await firstValueFrom(
        this.aiClient
          .send<AiSpeechTranscribeResponse>(
            { cmd: AI_SPEECH_TRANSCRIBE_PATTERN },
            {
              audio_base64: audio.toString('base64'),
              mime,
              keyterms,
              requester: {
                id: String(user?.sub ?? ''),
                roles: this.roles(user),
              },
              trace_id: `u${String(user?.sub ?? '')}`,
              deadline_at: Date.now() + CASH_ASSISTANT_STT_TIMEOUT_MS - 3000,
            },
          )
          .pipe(timeout(CASH_ASSISTANT_STT_TIMEOUT_MS)),
      );
    } catch {
      // Logga faqat foydalanuvchi ID (ovoz / matn YO'Q).
      this.logger.warn(`speech xatosi user=${String(user?.sub)}`);
      return { ok: false, reason: 'network' };
    }
  }

  /**
   * Bot tahrirlashda kontragentni NOMI bilan qayta qidiradi (AI emas):
   * market / kuryer / filial, ≤ 5 ta, kassa qoldig'i bilan. Hech narsa
   * yozmaydi; himoya `parse` bilan bir xil (faqat yoqilgan bot tokeni).
   */
  @Get('candidates')
  @BotCashierRequired()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(RoleEnum.SUPERADMIN, RoleEnum.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '(Bot kassir yordamchisi) Kontragentni nomi bilan qidirish',
    description:
      "FAQAT Telegram bot tokeni (`bot_cashier: true`), rol superadmin/admin. `type`: market | courier | branch (faqat faol filiallar) | staff (maoshini bosh ofis to'laydigan xodimlar; `balance` — maosh hisobi). `search` (2–60 belgi) — nom bo'yicha; topilmasa — eng yaqin nomlar (xato yozilgan, tutuq belgisisiz, kirillda). Javob `data.items` (≤ 5): `{ type, id, name, balance, weak? }` (balance — kassa qoldig'i yoki null; `weak: true` — nom faqat o'xshash, bot o'zi tanlamaydi). `search` siz — ro'yxat: nom bo'yicha tartib, `page` (1 dan), sahifada 8 ta; javob `{ items, page, has_more }`. Xato — bo'sh ro'yxat. Hech narsa yozmaydi.",
  })
  async candidates(
    @Req() req: { user: JwtUser },
    @Query() query: CashAssistantCandidatesQueryDto,
  ) {
    if (!query.search) {
      // (ega 2026-12-17) «📋 Ro'yxatdan tanlash»: nom bo'yicha tartiblangan sahifa.
      const page = Math.max(1, Number(query.page) || 1);
      try {
        const all = (
          await this.searchCounterparty(
            query.type,
            null,
            req.user,
            LIST_FETCH_LIMIT,
          )
        ).sort((a, b) =>
          // Oddiy lotin tartibi (veb ro'yxatlari kabi): «uz» da Ch / Sh
          // alifbo oxirida — «Chilonzor» oxirgi sahifaga tushib qolardi.
          a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }),
        );
        const slice = all.slice(
          (page - 1) * CANDIDATE_PAGE_SIZE,
          page * CANDIDATE_PAGE_SIZE,
        );
        return {
          statusCode: 200,
          message: 'Cash assistant candidates',
          data: {
            items: await this.withBalances(query.type, slice, req.user),
            page,
            has_more: all.length > page * CANDIDATE_PAGE_SIZE,
          },
        };
      } catch {
        return {
          statusCode: 200,
          message: 'Cash assistant candidates',
          data: { items: [], page, has_more: false },
        };
      }
    }
    const items = await this.candidatesFor(query.type, query.search, req.user);
    return {
      statusCode: 200,
      message: 'Cash assistant candidates',
      data: { items },
    };
  }

  /**
   * Kontragent nomini qidirish (amal turini to'g'rilash va bot tahriri uchun):
   * amalning o'z turi avval; unda aniq mos yo'q bo'lsa (yoki xarajat /
   * noma'lum) — qolgan turlar ham. Kartalar amallarida qidiruv yo'q.
   */
  private async lookupCounterparty(
    operation: CashIntentOperation,
    name: string | null,
    user: JwtUser,
    /** AI o'xshash nomlar ro'yxatidan tanlagani. */
    pick: CashIntentNameRef | null = null,
  ): Promise<{
    byType: Map<CashAssistantCandidateType, CashAssistantCandidate[]>;
    strong: CashAssistantCandidateType[];
    /** Aniq mos yo'q, faqat yaqin nom bor turlar (kirill / harf xatosi). */
    near: CashAssistantCandidateType[];
    searched: boolean;
  }> {
    const byType = new Map<
      CashAssistantCandidateType,
      CashAssistantCandidate[]
    >();
    const strong: CashAssistantCandidateType[] = [];
    const near: CashAssistantCandidateType[] = [];
    if (
      !counterpartySearchTerms(name).length ||
      operation === 'card_transfer' ||
      operation === 'card_convert'
    ) {
      return { byType, strong, near, searched: false };
    }
    let searched = true;
    const take = async (types: readonly CashAssistantCandidateType[]) => {
      const found = await Promise.all(
        types.map((type) =>
          this.candidatesOrNull(
            type,
            name,
            user,
            pick?.type === type ? pick : null,
          ),
        ),
      );
      types.forEach((type, i) => {
        const rows = found[i];
        if (rows === null) {
          searched = false;
          return;
        }
        byType.set(type, rows);
        if (rows.some((row) => isStrongNameMatch(name, row.name))) {
          strong.push(type);
        } else if (rows.some((row) => !row.weak)) {
          near.push(type);
        }
      });
    };
    const own = CANDIDATE_TYPE_BY_OPERATION[operation];
    if (own) await take([own]);
    if (!own || !strong.includes(own)) {
      await take(CANDIDATE_TYPES.filter((type) => type !== own));
    }
    // Bir nechta ro'yxatda yaqin nom bor — AI matn ma'nosidan tanlagani.
    if (!strong.length && near.length > 1 && pick && near.includes(pick.type)) {
      near.splice(0, near.length, pick.type);
    }
    return { byType, strong, near, searched };
  }

  /**
   * (ega 2026-12-19) Nom ham kartaga, ham kuryer / filial / marketga mos va
   * matndan qaysi biri ekani aniq emas — bot avval shuni so'raydi.
   */
  private async nameConflict(input: {
    text: string;
    proposal: {
      operation: CashIntentOperation;
      convert_direction: string | null;
      category_id: string | null;
      counterparty_name: string | null;
      market_name: string | null;
      card_id: string | null;
      from_card_id: string | null;
      to_card_id: string | null;
    };
    cards: readonly CashIntentCardRef[];
    strong: readonly CashAssistantCandidateType[];
    user: JwtUser;
  }): Promise<{
    value: CashAssistantNameConflict;
    rows: Map<CashAssistantCandidateType, CashAssistantCandidate[]>;
  } | null> {
    const { text, proposal: p, cards, strong } = input;
    const rows = new Map<
      CashAssistantCandidateType,
      CashAssistantCandidate[]
    >();
    if (p.market_name) return null;
    // «Kamolaga avans» — karta emas, odam.
    if (p.operation === 'salary_payment' && hasSalaryWord(text)) return null;
    const own = CANDIDATE_TYPE_BY_OPERATION[p.operation];
    if (own) {
      // AI nomni kontragent deb o'qigan.
      const types = strong.filter(
        (type) =>
          type === own || (INFLOW_TYPES.has(own) && INFLOW_TYPES.has(type)),
      );
      const card_ids = types.length
        ? counterpartyLooksLikeCard({
            text,
            name: p.counterparty_name,
            cards,
            cardId: p.card_id,
          })
        : [];
      return card_ids.length
        ? {
            value: {
              name: String(p.counterparty_name),
              direction: INFLOW_TYPES.has(own) ? 'from' : 'to',
              card_ids,
              types,
            },
            rows,
          }
        : null;
    }
    // AI nomni karta deb o'qigan — shu nomda kuryer / filial / market bormi.
    const sides: Array<['from' | 'to', string | null]> =
      p.operation === 'card_transfer'
        ? [
            ['from', p.from_card_id],
            ['to', p.to_card_id],
          ]
        : p.operation === 'card_convert'
          ? [
              [
                p.convert_direction === 'cash_to_card' ? 'to' : 'from',
                p.card_id,
              ],
            ]
          : p.operation === 'expense' && !p.category_id && !p.counterparty_name
            ? [['from', p.card_id]]
            : [];
    for (const [direction, id] of sides) {
      const name = cardLooksLikePerson(text, id, cards);
      if (!name || !id) continue;
      const types: CashAssistantCandidateType[] =
        direction === 'to' ? ['market', 'staff'] : ['courier', 'branch'];
      const found = await Promise.all(
        types.map((type) => this.strongCandidates(type, name, input.user)),
      );
      types.forEach((type, i) => {
        if (found[i].length) rows.set(type, found[i]);
      });
      if (rows.size) {
        return {
          value: { name, direction, card_ids: [id], types: [...rows.keys()] },
          rows,
        };
      }
    }
    return null;
  }

  /** Nomi aniq mos nomzodlar (o'xshashlari emas); qidiruv xatosi — bo'sh. */
  private async strongCandidates(
    type: CashAssistantCandidateType,
    name: string,
    user: JwtUser,
  ): Promise<CashAssistantCandidate[]> {
    try {
      for (const term of counterpartySearchTerms(name)) {
        const found = (await this.searchCounterparty(type, term, user)).filter(
          (row) => isStrongNameMatch(name, row.name),
        );
        if (found.length) return await this.withBalances(type, found, user);
      }
    } catch {
      // qidiruv ishlamasa — savolsiz davom etadi (kartada nom ko'rinadi)
    }
    return [];
  }

  private async candidatesFor(
    type: CashAssistantCandidateType,
    name: string | null,
    user: JwtUser,
  ): Promise<CashAssistantCandidate[]> {
    return (await this.candidatesOrNull(type, name, user)) ?? [];
  }

  /**
   * ≤ 5 nomzod qoldig'i bilan; qidiruv xatosi — `null` («topilmadi» emas).
   * Aniq mos nom bo'lmasa — butun ro'yxatdan talaffuzi yoki yozilishi yaqin
   * nomlar («yumii» → «YOUME», «Фаргона» → «Farg'ona»); bot faqat aniq
   * g'olibni o'zi tanlaydi, qolgani `weak` (staging 2026-12-18 qoidasi).
   */
  private async candidatesOrNull(
    type: CashAssistantCandidateType,
    name: string | null,
    user: JwtUser,
    pick: CashIntentNameRef | null = null,
  ): Promise<CashAssistantCandidate[] | null> {
    const terms = counterpartySearchTerms(name);
    try {
      let rows: Array<{ id: string; name: string }> = [];
      for (const term of terms) {
        rows = await this.searchCounterparty(type, term, user);
        if (rows.length) break;
      }
      if (
        terms.length &&
        !rows.some((row) => isStrongNameMatch(name, row.name))
      ) {
        // Qidiruvdan topilgani bo'lsa, ro'yxat xatosi uni yo'qotmasin.
        const all = await this.directoryOf(type, user).catch((error) => {
          if (rows.length) return [] as DirectoryRow[];
          throw error;
        });
        const found = new Set(rows.map((row) => row.id));
        rows = [
          ...rows,
          ...all.filter(
            (row) =>
              !found.has(row.id) &&
              (nameSimilarity(name, row.name) >= NAME_SIMILARITY_MIN ||
                soundScore(name, row.sound) >= SOUND_SIMILAR_MIN),
          ),
        ];
      }
      return await this.withBalances(
        type,
        withAiPick(name, rankByName(name, rows), pick).slice(
          0,
          CANDIDATE_LIMIT,
        ),
        user,
      );
    } catch {
      return null;
    }
  }

  /** Turdagi hamma nomlar (≤ 500), 1 daqiqa xotirada. Xato — chaqiruvchiga. */
  private async directoryOf(
    type: CashAssistantCandidateType,
    user: JwtUser,
  ): Promise<DirectoryRow[]> {
    const cached = this.directory.get(type);
    if (cached && Date.now() - cached.at < DIRECTORY_TTL_MS) return cached.rows;
    const rows = (
      await this.searchCounterparty(type, null, user, LIST_FETCH_LIMIT)
    ).map((row) => ({ ...row, sound: soundName(row.name) }));
    this.directory.set(type, { at: Date.now(), rows });
    return rows;
  }

  /**
   * Matndagi so'zlarga talaffuzi eng yaqin nomlar — AI shulardan tanlaydi.
   * Ro'yxat ishlamasa — bo'sh (AI nomni o'zi yozadi, kod keyin qidiradi).
   */
  private async namesLikeText(
    text: string,
    user: JwtUser,
  ): Promise<CashIntentNameRef[]> {
    const queries = textQueries(text, isNotNameWord);
    if (!queries.length) return [];
    const lists = await Promise.all(
      CANDIDATE_TYPES.map((type) =>
        this.directoryOf(type, user)
          .then((rows) => rows.map((row) => ({ type, row })))
          .catch(() => []),
      ),
    );
    return lists
      .flat()
      .map(({ type, row }) => ({
        ref: { type, id: row.id, name: row.name },
        score: bestScoreInText(queries, row.sound),
      }))
      .filter((x) => x.score >= SOUND_HINT_MIN)
      .sort((a, b) => b.score - a.score)
      .slice(0, CASH_INTENT_MAX_NAMES)
      .map((x) => x.ref);
  }

  /** Ovozda uchrashi mumkin nomlar — provayder ularni to'g'ri yozsin. */
  private async speechKeyterms(user: JwtUser): Promise<string[]> {
    const [cards, ...lists] = await Promise.all([
      this.loadCards()
        .then((rows) => rows.map((card) => card.name))
        .catch(() => [] as string[]),
      ...CANDIDATE_TYPES.map((type) =>
        this.directoryOf(type, user)
          .then((rows) => rows.map((row) => row.name))
          .catch(() => [] as string[]),
      ),
    ]);
    const [markets = [], couriers = [], branches = [], staff = []] = lists;
    return normalizeKeyterms([
      ...cards,
      ...branches,
      ...markets,
      ...couriers,
      ...staff,
    ]);
  }

  private async withBalances(
    type: CashAssistantCandidateType,
    rows: Array<{ id: string; name: string; weak?: true }>,
    user: JwtUser,
  ): Promise<CashAssistantCandidate[]> {
    if (!rows.length) return [];
    const balances = await this.balancesOf(
      type,
      rows.map((r) => r.id),
      user,
    );
    return rows.map((row) => ({
      type,
      id: row.id,
      name: row.name,
      balance: balances.get(row.id) ?? null,
      ...(row.weak ? { weak: true as const } : {}),
    }));
  }

  /** `search: null` — hammasi (yaqin nom va ro'yxat uchun, ≤ `limit`). */
  private async searchCounterparty(
    type: CashAssistantCandidateType,
    search: string | null,
    user: JwtUser,
    limit = CANDIDATE_LIMIT,
  ): Promise<Array<{ id: string; name: string }>> {
    if (type === 'staff') {
      // Maosh ro'yxatida qidiruv yo'q — nomlar (1 daqiqa xotirada) ichidan.
      if (!search) return (await this.staffRows(user)).slice(0, limit);
      const term = nameWords(search).join(' ');
      return (await this.directoryOf('staff', user))
        .filter(
          (row) =>
            isStrongNameMatch(search, row.name) ||
            (term.length >= 3 && nameWords(row.name).join(' ').includes(term)),
        )
        .slice(0, limit)
        .map(({ id, name }) => ({ id, name }));
    }
    const query = { ...(search ? { search } : {}), page: 1, limit };
    const res =
      type === 'branch'
        ? await this.rpc<{ data?: { items?: unknown } }>(
            this.branchClient,
            'branch.find_all',
            {
              requester: {
                id: String(user?.sub ?? ''),
                roles: this.roles(user),
                branch_id: null,
              },
              query: { ...query, status: 'active' },
            },
          )
        : await this.rpc<{ data?: { items?: unknown } }>(
            this.identityClient,
            type === 'market'
              ? 'identity.market.find_all'
              : 'identity.courier.find_all',
            { query },
          );
    const items = Array.isArray(res?.data?.items) ? res.data.items : [];
    return items
      .filter((row: Record<string, unknown>) => row?.id != null && row?.name)
      .slice(0, limit)
      .map((row: Record<string, unknown>) => ({
        id: String(row.id),
        name: String(row.name),
      }));
  }

  /**
   * Maoshini bosh ofis to'laydigan xodimlar — ilovadagi «Maosh to'lash»
   * ro'yxati bilan bir xil (maoshi yo'q yoki filial to'laydiganlar unda yo'q).
   */
  private async staffRows(user: JwtUser): Promise<StaffRow[]> {
    const res = await this.rpc<{ data?: { rows?: unknown } }>(
      this.financeClient,
      SALARY_PATTERNS.LIST,
      {
        scope: 'main',
        requester: { id: String(user?.sub ?? ''), roles: this.roles(user) },
      },
    );
    const rows = Array.isArray(res?.data?.rows) ? res.data.rows : [];
    return (rows as Array<Record<string, unknown>>)
      .filter(
        (row) =>
          row?.name &&
          row.is_deleted !== true &&
          (typeof row.user_id === 'string' || typeof row.user_id === 'number'),
      )
      .map((row) => ({
        id: String(row.user_id as string | number),
        name: String(row.name as string),
        balance: Number.isFinite(Number(row.balance ?? Number.NaN))
          ? Number(row.balance)
          : null,
      }));
  }

  private async balancesOf(
    type: CashAssistantCandidateType,
    ids: string[],
    user: JwtUser,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    try {
      if (type === 'staff') {
        for (const row of await this.staffRows(user)) {
          if (row.balance !== null && ids.includes(row.id)) {
            out.set(row.id, row.balance);
          }
        }
        return out;
      }
      const res = await this.rpc<{ data?: { items?: unknown } }>(
        this.financeClient,
        'finance.cashbox.find_by_users',
        { user_ids: ids, cashbox_type: CASHBOX_TYPE_BY_CANDIDATE[type] },
      );
      const rows = Array.isArray(res?.data?.items) ? res.data.items : [];
      for (const row of rows as Array<Record<string, unknown>>) {
        const balance = Number(row?.balance);
        const owner =
          typeof row?.user_id === 'string' || typeof row?.user_id === 'number'
            ? String(row.user_id)
            : '';
        if (owner && Number.isFinite(balance)) out.set(owner, balance);
      }
    } catch {
      // qoldiqsiz ham ishlaydi
    }
    return out;
  }
}
