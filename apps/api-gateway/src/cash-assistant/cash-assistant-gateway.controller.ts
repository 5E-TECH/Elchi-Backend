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
  CASHBOX_RECEIPT_MAX_BYTES,
  CASH_INTENT_MAX_CARDS,
  CASH_INTENT_MAX_CATEGORIES,
  Cashbox_type,
  FINANCE_CASH_ASSISTANT_PRECHECK,
  Roles as RoleEnum,
  matchesDeclaredType,
  stripImageMetadata,
  type AiCashIntentReceipt,
  type AiCashIntentResponse,
  type CashAssistantPrecheckResult,
  type CashIntentCardRef,
  type CashIntentCategoryRef,
  type CashIntentOperation,
} from '@app/common';
import { BotCashierRequired } from '../auth/bot-cashier.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { prepareReceiptAiImage } from '../finance-gateway.controller';
import {
  CashAssistantCandidatesQueryDto,
  CashAssistantParseRequestDto,
  CashAssistantParseSwaggerDto,
} from './cash-assistant.dto';

/** AI javobini kutish (bot 70 s kutadi). */
export const CASH_ASSISTANT_AI_TIMEOUT_MS = 60_000;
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

export type CashAssistantCandidateType = 'market' | 'courier' | 'branch';

export interface CashAssistantCandidate {
  type: CashAssistantCandidateType;
  id: string;
  name: string;
  /** Kontragent kassasi qoldig'i (market — HQ qarzi, kuryer — topshirishi kerak). */
  balance: number | null;
}

/** Qaysi amalda kimni qidiramiz (xarajat — firma izohga, qidiruv yo'q). */
export const CANDIDATE_TYPE_BY_OPERATION: Partial<
  Record<CashIntentOperation, CashAssistantCandidateType>
> = {
  market_payment: 'market',
  courier_receive: 'courier',
  branch_receive: 'branch',
};

const CASHBOX_TYPE_BY_CANDIDATE: Record<
  CashAssistantCandidateType,
  Cashbox_type
> = {
  market: Cashbox_type.FOR_MARKET,
  courier: Cashbox_type.FOR_COURIER,
  branch: Cashbox_type.BRANCH,
};

/** Qidiruvni buzadigan umumiy so'zlar («Jasur kuryer» → «Jasur»). */
const GENERIC_WORDS_RE =
  /(?<![\p{L}\p{N}])(kuryer|kurier|courier|курьер|filial|филиал|branch|market|маркет|do['ʻ‘’]?kon|магазин|firma|фирма)\p{L}*/giu;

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

/** O'zbekcha kelishik/ko'plik qo'shimchasi («-ga», «-dan», «-ning»…) olib tashlanadi. */
const UZ_SUFFIX_RE = /(larga|lardan|larni|ning|dagi|dan|ga|ka|qa|ni|da)$/u;

function uzStem(word: string): string | null {
  const stem = word.replace(UZ_SUFFIX_RE, '');
  return stem !== word && stem.length >= 3 ? stem : null;
}

/** Nomni so'zlarga: kichik harf, qo'shtirnoqsiz, umumiy so'zlarsiz («market», «kuryer»…). */
function nameWords(value: string): string[] {
  return value
    .toLowerCase()
    .replace(/[«»"'`ʻ‘’]/g, '')
    .replace(GENERIC_WORDS_RE, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * AI o'qigan nom nomzod NOMIDA yaxlit so'z(lar) sifatida bormi («8810» →
 * «8810», «Jasur» → «Jasur Aliyev», «8810ga» → «8810»). Qidiruv telefon
 * raqami bo'yicha ham topadi — amal turini faqat nom mosligi o'zgartiradi.
 */
export function isStrongNameMatch(
  query: string | null,
  candidateName: string,
): boolean {
  const wanted = nameWords(String(query ?? ''));
  const have = new Set(nameWords(candidateName));
  if (!wanted.length || !have.size) return false;
  return wanted.every((word) => {
    if (have.has(word)) return true;
    const stem = uzStem(word);
    return stem !== null && have.has(stem);
  });
}

export const OPERATION_BY_CANDIDATE: Record<
  CashAssistantCandidateType,
  CashIntentOperation
> = {
  market: 'market_payment',
  courier: 'courier_receive',
  branch: 'branch_receive',
};

const CANDIDATE_TYPES: readonly CashAssistantCandidateType[] = [
  'market',
  'courier',
  'branch',
];
/** Bizga pul keladigan tomonlar (kuryer, filial) — yo'nalish bir xil. */
const INFLOW_TYPES: ReadonlySet<CashAssistantCandidateType> = new Set([
  'courier',
  'branch',
]);

/**
 * (ega 2026-12-17) Kontragent nomi ro'yxatlarda qayerda topilgani — bot
 * kartada izoh beradi. `operation` — yakuniy amal (admin amalni o'zgartirsa
 * izoh ko'rinmaydi).
 *   - `switched` — nom shu turda topildi, amal shunga o'zgardi;
 *   - `other_type` — nom boshqa turda bor, amal o'zgarmadi (yo'nalish yoki
 *     kategoriya boshqa) — admin «Tuzatish» bilan o'zgartiradi;
 *   - `ambiguous` — bir nechta turda bor;
 *   - `not_found` — xarajatda: market / kuryer / filial orasida yo'q.
 */
export interface CounterpartyMatch {
  kind: 'switched' | 'other_type' | 'ambiguous' | 'not_found';
  operation: CashIntentOperation;
  types: CashAssistantCandidateType[];
}

/**
 * AI amal turini nomdan bilmaydi («8810 firmaga …» — «firma» so'zi bilan
 * xarajat deydi). Nom ro'yxatda aniq topilsa — amal to'g'rilanadi, faqat
 * pul YO'NALISHI saqlansa: xarajat (chiqim) → marketga to'lov (chiqim, AI
 * kategoriya tanlamagan bo'lsa); kuryer ↔ filial qabuli (kirim); noma'lum —
 * topilgan tur. Chiqimni kirimga hech qachon aylantirmaydi.
 */
export function resolveCounterpartyOperation(input: {
  operation: CashIntentOperation;
  category_id: string | null;
  /** Nom aniq mos kelgan turlar. */
  strong: readonly CashAssistantCandidateType[];
  /** Hamma qidiruv xatosiz tugadi. */
  searched: boolean;
}): { operation: CashIntentOperation; match: CounterpartyMatch | null } {
  const { operation } = input;
  const strong = CANDIDATE_TYPES.filter((t) => input.strong.includes(t));
  const loose = operation === 'expense' || operation === 'unknown';
  if (!strong.length) {
    return {
      operation,
      match:
        operation === 'expense' && input.searched
          ? { kind: 'not_found', operation, types: [] }
          : null,
    };
  }
  const own = CANDIDATE_TYPE_BY_OPERATION[operation];
  if (own && strong.includes(own)) return { operation, match: null };
  if (strong.length > 1) {
    return {
      operation,
      match: loose ? { kind: 'ambiguous', operation, types: strong } : null,
    };
  }
  const type = strong[0];
  const canSwitch =
    operation === 'unknown' ||
    (operation === 'expense' && type === 'market' && !input.category_id) ||
    (own !== undefined && INFLOW_TYPES.has(own) && INFLOW_TYPES.has(type));
  if (canSwitch) {
    const target = OPERATION_BY_CANDIDATE[type];
    return {
      operation: target,
      match: { kind: 'switched', operation: target, types: [type] },
    };
  }
  return { operation, match: { kind: 'other_type', operation, types: [type] } };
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
  return order.flatMap((type) => {
    const rows = byType.get(type) ?? [];
    const strong = rows.filter((row) =>
      isStrongNameMatch(proposal.counterparty_name, row.name),
    );
    const rest = rows.filter((row) => !strong.includes(row));
    return [...strong, ...rest].slice(0, CANDIDATE_LIMIT);
  });
}

/**
 * Bot kassir yordamchisi (ega 2026-12-07) — admin matni / chek rasmi → kassa
 * amali TAKLIFI. HECH NARSA YOZMAYDI: pul faqat admin botda tasdiqlagach,
 * bot MAVJUD endpointlarni (`PATCH /finance/cashbox/spend` va h.k.) shu
 * adminning tokeni bilan chaqirganda yoziladi.
 */
@ApiTags('Finance')
@Controller('finance/cash-assistant')
export class CashAssistantGatewayController {
  private readonly logger = new Logger('CashAssistant');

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
      "FAQAT Telegram bot tokeni (`auth: 'telegram'`, `bot_cashier: true` — superadmin «Xodimlar» da yoqadi), rol superadmin/admin; boshqasi — 403. HECH NARSA YOZMAYDI. Multipart: `text` (≤ 1000) va/yoki `photo` (jpeg/png/webp ≤ 5 MB, saqlanmaydi). Javob `data`: `proposal` (operation: expense | market_payment | courier_receive | branch_receive | card_transfer | card_convert | unknown; amount — MATNDAGI summa; method cash|card|card_to_market; convert_direction; category_id; card_id; from_card_id; to_card_id; counterparty_name; comment; confidence) yoki `null` + `ai_error`; `receipt` (chekdan: amount, currency, date, recipient/payer name + card_last4, bank, reference) | null; `candidates` (`{ type: market|courier|branch, id, name, balance }` — yakuniy amal turiniki avval, keyin boshqa turlar, har turdan ≤ 5; nomi aniq moslari oldinda); `counterparty_match` (`{ kind: switched|other_type|ambiguous|not_found, operation, types }` | null — kontragent nomi market / kuryer / filial ro'yxatida qayerda topildi; `switched` — `proposal.operation` shu sababli o'zgardi, pul yo'nalishi saqlanadi); `checks` (`duplicate_photo`, `duplicate_reference`, `similar_recent` — HQ asosiy kassada 24 soatda shu tur/summa, `amount_mismatch` — chekdagi ≠ yozilgan, `receipt_card_match`, `card_mismatch`); `receipt_settings`; `categories`, `cards` (HQ asosiy kassa — tahrirlash menyusi uchun); `photo_sha256`.",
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
    const image = photo?.buffer?.length ? this.readPhoto(photo) : null;
    if (!text && !image) {
      throw new BadRequestException('Matn yoki chek rasmi kerak');
    }
    // Ro'yxatlar bo'lmasa ham AI ishlaydi (kategoriya / karta — null, bot so'raydi).
    const [categories, cards, receiptSettings] = await Promise.all([
      this.loadCategories().catch(() => [] as CashIntentCategoryRef[]),
      this.loadCards().catch(() => [] as CashIntentCardRef[]),
      this.rpc<{ data?: unknown }>(
        this.financeClient,
        'finance.receipt.settings.get',
        {},
      )
        .then((r) => r?.data ?? null)
        .catch(() => null),
    ]);
    const ai = await this.callAi({
      text,
      image,
      categories,
      cards,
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
          counterparty_match: null,
          checks: null,
          receipt_settings: receiptSettings,
          categories,
          cards,
          photo_sha256: image?.sha256 ?? null,
        },
      };
    }
    const proposal = { ...ai };
    // Kontragent nomi market / kuryer / filial ro'yxatida — amal turi shundan.
    const lookup = await this.lookupCounterparty(
      proposal.operation,
      proposal.counterparty_name,
      user,
    );
    const resolved = resolveCounterpartyOperation({
      operation: proposal.operation,
      category_id: proposal.category_id,
      strong: lookup.strong,
      searched: lookup.searched,
    });
    if (resolved.operation !== proposal.operation) {
      proposal.operation = resolved.operation;
      // Marketga to'lov / qabulda xarajat kategoriyasi yo'q.
      proposal.category_id = null;
    }
    proposal.method ??= inferMethodFromText(text, proposal.operation);
    const candidates = orderCandidates(lookup.byType, proposal);
    const local = receiptChecks({
      operation: proposal.operation,
      method: proposal.method,
      amount: proposal.amount,
      receipt: proposal.receipt,
      cards,
    });
    // Chekdagi kartamiz aniq bo'lsa va AI tanlamagan bo'lsa — to'ldiramiz.
    if (local.receipt_card_match) {
      const { side, card_id } = local.receipt_card_match;
      if (proposal.operation === 'card_transfer') {
        if (side === 'payer') proposal.from_card_id ??= card_id;
        else proposal.to_card_id ??= card_id;
      } else {
        proposal.card_id ??= card_id;
      }
    }
    const amounts = [proposal.amount, proposal.receipt?.amount].filter(
      (v): v is number => typeof v === 'number' && v > 0,
    );
    const precheck = await this.rpc<
      { data?: CashAssistantPrecheckResult } | CashAssistantPrecheckResult
    >(this.financeClient, FINANCE_CASH_ASSISTANT_PRECHECK, {
      operation: proposal.operation,
      amounts,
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
        counterparty_match: resolved.match,
        checks,
        receipt_settings: receiptSettings,
        categories,
        cards,
        photo_sha256: image?.sha256 ?? null,
      },
    };
  }

  /** `POST /finance/receipts` bilan bir xil tekshiruv; sha256 — saqlanadigan fayl bilan bir xil. */
  private readPhoto(photo: { buffer?: Buffer; mimetype?: string }) {
    const buffer = photo.buffer as Buffer;
    const mime = String(photo.mimetype ?? '').toLowerCase();
    if (!MIME_TYPES.has(mime)) {
      throw new BadRequestException(
        'Faqat jpeg, png yoki webp rasm qabul qilinadi',
      );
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
        // Bot `salary` kategoriyani tanlovdan chiqaradi (maosh — «Maosh to'lash»).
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
      "FAQAT Telegram bot tokeni (`bot_cashier: true`), rol superadmin/admin. `type`: market | courier | branch (faqat faol filiallar); `search` — 2–60 belgi. Javob `data.items` (≤ 5): `{ type, id, name, balance }` (balance — kassa qoldig'i yoki null). Xato — bo'sh ro'yxat. Hech narsa yozmaydi.",
  })
  async candidates(
    @Req() req: { user: JwtUser },
    @Query() query: CashAssistantCandidatesQueryDto,
  ) {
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
  ): Promise<{
    byType: Map<CashAssistantCandidateType, CashAssistantCandidate[]>;
    strong: CashAssistantCandidateType[];
    searched: boolean;
  }> {
    const byType = new Map<
      CashAssistantCandidateType,
      CashAssistantCandidate[]
    >();
    const strong: CashAssistantCandidateType[] = [];
    if (
      !counterpartySearchTerms(name).length ||
      operation === 'card_transfer' ||
      operation === 'card_convert'
    ) {
      return { byType, strong, searched: false };
    }
    let searched = true;
    const take = async (types: readonly CashAssistantCandidateType[]) => {
      const found = await Promise.all(
        types.map((type) => this.candidatesOrNull(type, name, user)),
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
        }
      });
    };
    const own = CANDIDATE_TYPE_BY_OPERATION[operation];
    if (own) await take([own]);
    if (!own || !strong.includes(own)) {
      await take(CANDIDATE_TYPES.filter((type) => type !== own));
    }
    return { byType, strong, searched };
  }

  private async candidatesFor(
    type: CashAssistantCandidateType,
    name: string | null,
    user: JwtUser,
  ): Promise<CashAssistantCandidate[]> {
    return (await this.candidatesOrNull(type, name, user)) ?? [];
  }

  /** ≤ 5 nomzod qoldig'i bilan; qidiruv xatosi — `null` («topilmadi» emas). */
  private async candidatesOrNull(
    type: CashAssistantCandidateType,
    name: string | null,
    user: JwtUser,
  ): Promise<CashAssistantCandidate[] | null> {
    try {
      let rows: Array<{ id: string; name: string }> = [];
      for (const term of counterpartySearchTerms(name)) {
        rows = await this.searchCounterparty(type, term, user);
        if (rows.length) break;
      }
      if (!rows.length) return [];
      const balances = await this.balancesOf(
        type,
        rows.map((r) => r.id),
      );
      return rows.map((row) => ({
        type,
        id: row.id,
        name: row.name,
        balance: balances.get(row.id) ?? null,
      }));
    } catch {
      return null;
    }
  }

  private async searchCounterparty(
    type: CashAssistantCandidateType,
    search: string,
    user: JwtUser,
  ): Promise<Array<{ id: string; name: string }>> {
    const query = { search, page: 1, limit: CANDIDATE_LIMIT };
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
      .slice(0, CANDIDATE_LIMIT)
      .map((row: Record<string, unknown>) => ({
        id: String(row.id),
        name: String(row.name),
      }));
  }

  private async balancesOf(
    type: CashAssistantCandidateType,
    ids: string[],
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    try {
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
