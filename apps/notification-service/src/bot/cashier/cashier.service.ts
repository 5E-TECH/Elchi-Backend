import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModuleRef } from '@nestjs/core';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  IDEMPOTENCY_ERROR_CODES,
  SPEECH_AUDIO_MAX_BYTES,
  SPEECH_TEXT_MAX_CHARS,
  deterministicUuid,
  escapeTelegramHtml as esc,
  type CashIntentCardRef,
} from '@app/common';
import {
  TelegramCashierDraft,
  TelegramCashierDraftInput,
  TelegramCashierDraftStatus,
} from '../../entities/telegram-cashier-draft.entity';
import { NotificationInboxService } from '../../notification-inbox.service';
import { BotActionsService } from '../bot-actions.service';
import {
  BOT_PASSWORD_CHANGE_TEXT,
  BotGatewayClient,
  BotPasswordChangeRequiredError,
} from '../bot-gateway.client';
import { BotOutboxService } from '../bot-outbox.service';
import { BotSessionService } from '../bot-session.service';
import { BotTransportService } from '../bot-transport.service';
import type { BotContext } from '../handlers/bot-context';
import type { InlineKeyboardButton } from '../telegram.types';
import {
  BOT_CASHIER_ALERT_AMOUNT_DEFAULT,
  CASHIER_SALARY_TEXT,
  CONVERT_LABELS,
  COUNTERPARTY_LABELS,
  COUNTERPARTY_TYPE,
  METHOD_LABELS,
  OPERATION_BY_TYPE,
  OPERATION_LABELS,
  type CashierCandidate,
  type CashierCarry,
  type CashierCounterpartyType,
  type CashierMethod,
  type CashierOperation,
  type CashierParse,
  type CashierProposal,
  applyCarry,
  autoPick,
  buildComment,
  buildOperationRequest,
  candidatesOf,
  carryOf,
  effectiveAmount,
  formatSum,
  isCorrection,
  isSmallTalk,
  isSalaryRejection,
  methodsFor,
  missingFields,
  needsAmountChoice,
  orderCards,
  parseFromResponse,
  parseUzAmount,
  pickableCategories,
  proposalFromParse,
  receiptKindFor,
  receiptRequired,
  recordPicks,
  refOf,
  looksLikeNewOperation,
  cancelledBanner,
  confirmLabel,
  renderDone,
  renderPreview,
  resolveNameConflict,
  serverMessage,
  suspicionReasons,
  withOperation,
} from './cashier-text';

/** Tugma amallari (`callback_data` — `a:<id>`, holat DB'da). */
export const CASHIER_ACTIONS = {
  confirm: 'cs.ok',
  cancel: 'cs.no',
  /** Tuzatish menyusi / ro'yxatlar: payload `f` (op | method | card | from | to | dir | cat), `v` (sahifa). */
  edit: 'cs.ed',
  /** Ro'yxatdan qiymat: `f` (op | nk | m | card | from | to | dir | cat | ac), `v`. */
  set: 'cs.set',
  /** Nomzod tanlash: `f` (who | mk), `v` — id. */
  pick: 'cs.pick',
  /** Yozib kiritish: `f` (amount | comment | firm | who | mk). */
  input: 'cs.in',
  back: 'cs.back',
  retry: 'cs.retry',
} as const;

export const CASHIER_WORKING_TEXT =
  '⏳ AI kassa amalini o‘qiyapti… (1 daqiqagacha)';
/** (ega 2026-12-18) Ovozli buyruq matnlari. */
export const CASHIER_VOICE_WORKING_TEXT =
  '🎙 Ovozli xabarni tinglayapman… (1 daqiqagacha)';
export const CASHIER_VOICE_DISABLED_TEXT =
  '🎙 Ovozli buyruq hali yoqilmagan — amalni matn qilib yozing.';
export const CASHIER_VOICE_DOWNLOAD_TEXT =
  "❌ Ovozli xabarni yuklab bo'lmadi — «🔁 Qayta urinish» ni bosing.";
export const CASHIER_VOICE_NETWORK_TEXT =
  "⚠️ Ovozni matnga aylantirib bo'lmadi (aloqa xatosi) — «🔁 Qayta urinish» ni bosing yoki matn yozing.";
export const CASHIER_VOICE_UNREADABLE_TEXT =
  "🎙 Ovozni o'qib bo'lmadi — qayta yozib yuboring yoki matn yozing.";
export const CASHIER_VOICE_EMPTY_TEXT =
  '🎙 Ovozda gap eshitilmadi — mikrofonga yaqinroq qayta ayting yoki matn yozing.';
/** Eshitilgan matn (karta / javob boshida) — admin bot nima eshitganini ko'radi. */
export const heardLine = (text: string): string =>
  `🎙 Eshitildi: «${text.length > 300 ? `${text.slice(0, 299)}…` : text}»`;
export const CASHIER_VOICE_NOT_CASH_TEXT =
  "Bu kassa amaliga o'xshamadi — summa bilan qayta ayting (masalan «Baraka MChJ ga ijara ikki million naqd») yoki matn yozing.";
export const CASHIER_EXPIRED_TEXT =
  '⌛ Bu qoralama eskirgan — xabarni qayta yuboring.';
export const CASHIER_NETWORK_TEXT =
  '⚠️ AI javob bermadi (aloqa xatosi) — «🔁 Qayta urinish» ni bosing.';
export const CASHIER_STALE_TEXT =
  '⚠️ Tahlil juda uzoq cho‘zildi — «🔁 Qayta urinish» ni bosing.';
export const CASHIER_CANCELLED_TEXT =
  '❌ Bekor qilindi — kassaga hech narsa yozilmadi.';
export const CASHIER_CLOSED_UNKNOWN_TEXT =
  '❌ Yopildi. Oldingi yuborish natijasi noma’lum edi — kassa tarixini tekshiring.';
export const CASHIER_CONFIRMING_TEXT = '⏳ Kassaga yozilmoqda…';
export const CASHIER_ALREADY_DONE_TEXT =
  '✔️ Bu amal allaqachon kassaga yozilgan.';
export const CASHIER_CLOSED_TEXT = 'ℹ️ Bu qoralama yopilgan.';
export const CASHIER_UNKNOWN_TEXT =
  '⚠️ Server javobi kelmadi — amal yozilgan bo‘lishi mumkin. Kassa tarixini tekshiring yoki «🔁 Qayta yuborish» ni bosing (ikki marta yozilmaydi).';
export const CASHIER_NOT_ENABLED_TEXT =
  '🔒 Bot kassir yordamchisi siz uchun yoqilmagan, shuning uchun pul amallari yozilmaydi.\n\nSuperadmin saytda yoqadi: «AI yordamchi» → «Kirish huquqi» → ismingiz yonidagi kalit. Yoqilgach, xabarni qayta yuboring.';
/**
 * (2026-12-19, prod shikoyati) Yoqilgan kassirning pulga aloqasiz matni —
 * «Tushunarsiz buyruq» o'rniga nima yozish kerakligi aytiladi.
 */
export const CASHIER_NOT_CASH_TEXT =
  "🤔 Bu kassa amaliga o'xshamadi. Summasi bilan yozing, masalan: «Baraka MChJ ga ijara 2 mln naqd berdim», «Ujin uchun 100 ming naqd» yoki «Shaxriyorga 200 ming avans».\n\nBot hozircha savollarga javob bermaydi — faqat kassa amallarini yozadi.";
export const CASHIER_AI_DISABLED_TEXT =
  '❌ AI hozir o‘chiq — amalni panelda kiriting.';
export const CASHIER_EMPTY_TEXT =
  '🤔 Xabardan kassa amalini tushunmadim. Masalan: «Baraka MChJ ga ijara 2 mln naqd» yoki chek rasmini «kimdan kimga» izohi bilan yuboring.';
export const CASHIER_MISSING_TEXT =
  '❗ Avval yetishmayotgan maydonlarni to‘ldiring.';
export const CASHIER_INPUT_CANCELLED_TEXT = '↩️ Kiritish bekor qilindi.';
export const CASHIER_EDIT_OPEN_TEXT =
  "✏️ Xabar tahrirlandi, lekin karta ESKI matn bo'yicha qoldi. Kartadagi «✏️ Tuzatish» ni bosing yoki to'g'ri matnni yangi xabar qilib yuboring.";
export const CASHIER_EDIT_CLOSED_TEXT =
  "✏️ Xabar tahrirlandi — bot tahrirni o'qimaydi. To'g'ri matnni yangi xabar qilib yuboring.";
export const CASHIER_EDIT_DONE_TEXT =
  "⚠️ Bu xabar bo'yicha amal allaqachon kassaga yozilgan — tahrir hisobga olinmaydi. Xato bo'lsa, kassa tarixidan (web) tuzating.";
export const CASHIER_BAD_AMOUNT_TEXT =
  '🤔 Summani tushunmadim — masalan «2 mln», «500 ming» yoki «1 500 000» deb yozing (bekor qilish: «bekor»).';
export const CASHIER_NOT_FOUND_TEXT =
  '🔎 Topilmadi — boshqa nom yozing (bekor qilish: «bekor»).';
export const CASHIER_SEARCH_FAILED_TEXT =
  "⚠️ Qidirib bo'lmadi — birozdan so'ng qayta yozing.";
/** /start dagi qisqa ko'rsatma (faqat yoqilgan adminga). */
export const CASHIER_HINT_TEXT =
  '💼 <b>Kassir yordamchisi:</b> kimga qancha naqd berganingizni yozing (masalan «Baraka MChJ ga ijara 2 mln naqd», «Ujin uchun 100 ming naqd», «Shaxriyorga 200 ming avans») yoki karta o‘tkazmasi chekini rasm qilib «kimdan kimga» izohi bilan yuboring. 🎙 Ovozli xabar bilan ham aytsa bo‘ladi. Bot tushunib, tasdiqlashga ko‘rsatadi. Kassaga faqat ✅ Tasdiqlash dan keyin yoziladi.';

/** Tahrir kiritishi (summa / izoh / nom) shuncha kutiladi. */
export const CASHIER_INPUT_TTL_MS = 15 * 60_000;
/** Shundan eski `parsing` / `confirming` — qotgan (ishchi yiqilgan). */
export const CASHIER_STALE_AFTER_MS = 3 * 60_000;
/** Bot yuklab, gateway'ga beradigan rasm chegarasi (gateway ham 5 MB). */
export const CASHIER_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const TICK_MIN_AGE_MS = 5_000;
const WORKER_PARALLEL = 3;
const PARSE_TIMEOUT_MS = 75_000;
/** Gateway ovoz → matn kutishi 35 s + yuklash. */
const TRANSCRIBE_TIMEOUT_MS = 45_000;
const RECEIPT_TIMEOUT_MS = 30_000;
const OPERATION_TIMEOUT_MS = 30_000;
const SEARCH_TIMEOUT_MS = 10_000;
const CATEGORY_PAGE = 8;
const BUTTON_MAX = 40;
/** Kartada darhol chiqadigan karta tugmalari (qolgani — «Boshqa karta»). */
const CARD_BUTTONS = 6;
const CARD_NAME_MAX = 22;
const CARD_FIELDS = [
  ['from_card', 'from', '📤'],
  ['to_card', 'to', '📥'],
  ['card', 'card', '💳'],
] as const;

type InputField = 'amount' | 'comment' | 'firm' | 'who' | 'mk';
const INPUT_FIELDS: readonly InputField[] = [
  'amount',
  'comment',
  'firm',
  'who',
  'mk',
];

interface CashierInputState {
  draft_id: string;
  f: InputField;
  at: number;
}

/** `result` ustuni: urinish raqami (Idempotency-Key), noma'lum natija, chek turi. */
interface CashierResult {
  attempt?: number;
  unknown?: boolean;
  receipt_kind?: string | null;
  done_at?: string;
  amount?: number;
  idempotent?: boolean;
}

const str = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' ? String(value) : '';

const isUniqueViolation = (error: unknown): boolean => {
  const e = error as { code?: string; driverError?: { code?: string } };
  return e?.code === '23505' || e?.driverError?.code === '23505';
};

const rowsOf = <T>(result: unknown): T[] => {
  if (!Array.isArray(result)) return [];
  return (Array.isArray(result[0]) ? result[0] : result) as T[];
};

/** Karta uchun adminning asl matni (davom xabarida — oldingisi bilan). */
const sourceTextOf = (draft: TelegramCashierDraft): string =>
  [draft.input?.follow_up?.text, draft.input?.text]
    .map((part) => str(part).trim())
    .filter(Boolean)
    .join('\n');

const clipLabel = (text: string) =>
  text.length > BUTTON_MAX ? `${text.slice(0, BUTTON_MAX - 1)}…` : text;

const inputStateOf = (value: unknown): CashierInputState | null => {
  const v = value as Partial<CashierInputState> | null;
  if (!v || typeof v !== 'object') return null;
  if (typeof v.draft_id !== 'string' || typeof v.at !== 'number') return null;
  if (!INPUT_FIELDS.includes(v.f as InputField)) return null;
  return v as CashierInputState;
};

const endsInput = (text: string) =>
  /^(bekor|отмена|cancel|stop)$/i.test(text.trim());

/**
 * Summa so'zi. (2026-12-17) «ming\b» — «mingni», «minga» o'tmasdi; kirillcha
 * «минг», «ярим», «млрд» yo'q edi — «Эбазарга ўн беш минг бердим» ga bot
 * umuman javob bermasdi.
 * (2026-12-18, ovozli buyruq sinovi) Ovoz matni «milyon», «so'm» deb
 * yoziladi — «ikki milyon so'm» kassa amali deb tanilmasdi.
 */
const CASH_AMOUNT_WORD_RE =
  /(mln|mil+[iy]on|mlrd|ming|yarim|so['ʻ’‘`]m|мил+ион|млн|млрд|минг|ярим|тыс|сўм|сум)/i;
/**
 * (2026-12-17) Summasiz pul fe'li («eBaazarga pul berdim») — AI chaqiriladi,
 * karta «Summani yozish» ni so'raydi (avval bot jim edi).
 */
const CASH_VERB_RE =
  /(?:^|[^\p{L}])(?:(?:avans\p{L}*|oyli[gk]\p{L}*|maosh\p{L}*|аванс\p{L}*|ойли[гк]\p{L}*|маош\p{L}*)\s+(?:oldi|berildi|олди|берилди)|berdim|oldim|to['ʻ’‘`]?ladim|o['ʻ’‘`]?tkazdim|tashladim|qabul\s*qildim|xarajat|chiqim|kirim|бердим|олдим|тўладим|ўтказдим|ташладим|харажат|заплатил|получил|перевел|перевёл|отдал|взял)/iu;

/** Xabarda summa bor: raqam yoki summa so'zi («ming», «mln», «yarim»…). */
export const hasAmountHint = (text: string): boolean =>
  /\d/.test(text) || CASH_AMOUNT_WORD_RE.test(text);

/**
 * (ega 2026-12-18) Summasiz xabar shu daqiqalar ichidagi YAGONA ochiq
 * kartaning davomi (tuzatish) hisoblanadi: «Baraka MChJga 2 230 000 naqd
 * berdim» → «Barakashopga berdim».
 */
export const CASHIER_FOLLOW_UP_WINDOW_MIN = 15;
export const CASHIER_MERGED_TEXT =
  '↪️ Keyingi xabaringiz bilan birlashtirildi — yangi karta pastda.';

/** Oldingi xabar hali o'qilayotgan bo'lsa — davom xabari shuncha kutadi. */
export const CASHIER_PREVIOUS_WAIT_MS = 25_000;
export const CASHIER_CORRECT_DONE_TEXT =
  "⚠️ Oldingi amal kassaga yozib bo'lingan — uni bu yerdan tuzatib bo'lmaydi. Xato bo'lsa, kassa tarixidan (web) tuzating. Yangi amal bo'lsa — uni to'liq qayta yozing.";
export const CASHIER_CORRECT_MANY_TEXT =
  "🤔 Bir nechta ochiq karta bor. Qaysi birini tuzatish kerak bo'lsa, o'sha kartaga javob (Reply) qilib yozing.";

/** Kassa amaliga o'xshaydi: raqam, summa so'zi yoki pul fe'li (salom-xabarga AI chaqirilmaydi). */
export const looksLikeCash = (text: string): boolean =>
  /\d/.test(text) || CASH_AMOUNT_WORD_RE.test(text) || CASH_VERB_RE.test(text);

const NO_DRAFT_ID = '00000000-0000-0000-0000-000000000000';

/** `messageId` — shu karta yoki uni ochgan admin xabari. */
const isCardMessage = (row: TelegramCashierDraft, messageId: number) =>
  Number(row.message_id) === messageId ||
  Number(row.input?.message_id) === messageId;

const COUNTERPARTY_PATH: Record<CashierCounterpartyType, string> = {
  market: 'market',
  courier: 'courier',
  branch: 'branch',
  staff: 'staff',
};

const LIST_TITLES: Record<CashierCounterpartyType, string> = {
  market: 'Marketlar',
  courier: 'Kuryerlar',
  branch: 'Filiallar',
  staff: 'Xodimlar (maosh)',
};

const ALL_OPERATIONS: CashierOperation[] = [
  'expense',
  'market_payment',
  'courier_receive',
  'branch_receive',
  'salary_payment',
  'card_transfer',
  'card_convert',
];

const pairs = <T>(items: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += 2) out.push(items.slice(i, i + 2));
  return out;
};

/**
 * Bot kassir yordamchisi (ega 2026-12-07). Admin matni / chek rasmi →
 * «⏳» → FONDA `POST /finance/cash-assistant/parse` → tasdiq kartasi.
 * Bot o'zi pul YOZMAYDI: ✅ dan keyin MAVJUD endpoint adminning o'z tokeni
 * va `Idempotency-Key` (`tgc:<qoralama>:<urinish>`) bilan chaqiriladi.
 * Natija noma'lum (timeout / 5xx) — kalit o'zgarmaydi, tuzatish yopiladi:
 * «🔁 Qayta yuborish» server tomonda takror yozmaydi.
 */
@Injectable()
export class CashierService implements OnModuleDestroy {
  private readonly logger = new Logger(CashierService.name);
  private readonly inflight = new Set<Promise<void>>();
  private ticking = false;
  private stopped = false;
  /** Oldingi xabar tayyormi — tekshirish oralig'i (testda qisqartiriladi). */
  previousPollMs = 1_000;

  constructor(
    @InjectRepository(TelegramCashierDraft)
    private readonly drafts: Repository<TelegramCashierDraft>,
    private readonly gateway: BotGatewayClient,
    private readonly actions: BotActionsService,
    private readonly transport: BotTransportService,
    private readonly outbox: BotOutboxService,
    private readonly sessions: BotSessionService,
    private readonly config: ConfigService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  onModuleDestroy() {
    this.stopped = true;
  }

  /** Fondagi ishlar tugashini kutadi (testlar va shutdown uchun). */
  async idle(): Promise<void> {
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  /** `BOT_CASHIER_ALERT_AMOUNT` (sukut 10 000 000) — superadminga xabar chegarasi. */
  get alertAmount(): number {
    const raw = Number(this.config.get('BOT_CASHIER_ALERT_AMOUNT'));
    return Number.isFinite(raw) && raw > 0
      ? raw
      : BOT_CASHIER_ALERT_AMOUNT_DEFAULT;
  }

  // ───────────────────────── yangi qoralama ─────────────────────────

  /**
   * Yangi qoralama: «⏳», keyin FONDA tahlil. Id update'dan deterministik —
   * router update'ni qayta ishlasa ham ikkinchi AI chaqiruvi bo'lmaydi.
   */
  async start(
    ctx: BotContext,
    actorUserId: string,
    input: TelegramCashierDraftInput,
    /** Bitta xabardagi nechanchi amal (`splitOperations`) — 0 dan. */
    part = 0,
  ): Promise<void> {
    const id = deterministicUuid(
      `telegram-cashier-draft:${ctx.chatId}:${str(ctx.update?.update_id)}${part ? `:${part}` : ''}`,
    );
    // Karta adminning aynan shu xabariga javob bo'lib chiqadi (bir nechta
    // xabar / chek yuborilsa — qaysi karta qaysi xabarniki, chalkashmaydi).
    const sourceId = Number(ctx.update?.message?.message_id);
    const source = Number.isInteger(sourceId) && sourceId > 0 ? sourceId : null;
    const replyTo = Number(
      ctx.update?.message?.reply_to_message?.message_id ?? 0,
    );
    const origin: TelegramCashierDraftInput = {
      ...input,
      ...(source ? { message_id: source } : {}),
      ...(Number.isInteger(replyTo) && replyTo > 0
        ? { reply_to: replyTo }
        : {}),
    };
    try {
      await this.drafts.insert({
        id,
        chat_id: ctx.chatId,
        actor_user_id: actorUserId,
        status: 'parsing',
        input: origin,
      } as never);
    } catch (error) {
      if (isUniqueViolation(error)) return;
      throw error;
    }
    // Yangi xabar — oldingi qoralamaning kutilgan kiritishi bekor.
    await this.clearInput(ctx);
    const working = await ctx.reply(
      input.voice ? CASHIER_VOICE_WORKING_TEXT : CASHIER_WORKING_TEXT,
      {
        ...(source ? { reply_to_message_id: source } : {}),
        // Kechikib yuborilsa — outbox bog'laydi yoki (karta chiqqan) o'chiradi.
        cashier_draft_id: id,
      },
    );
    const messageId = working.result?.message_id;
    if (messageId) {
      await this.drafts.update({ id }, { message_id: String(messageId) });
    }
    this.schedule(id);
  }

  async retry(ctx: BotContext, draftId: string): Promise<void> {
    const draft = await this.claim(draftId, ['failed'], 'parsing');
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.show(ctx, draft, CASHIER_WORKING_TEXT, []);
    this.schedule(draft.id);
  }

  private schedule(draftId: string): void {
    if (this.stopped || this.inflight.size >= WORKER_PARALLEL) return;
    const job: Promise<void> = this.claimAndWork(draftId)
      .catch((error: unknown) =>
        this.logger.error(
          `cashier draft ${draftId}: fondagi ish — ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        this.inflight.delete(job);
      });
    this.inflight.add(job);
  }

  private async claimAndWork(draftId: string): Promise<void> {
    const rows = rowsOf<TelegramCashierDraft>(
      await this.drafts.query(
        `UPDATE "notification_schema"."telegram_cashier_drafts"
            SET "worker_at" = now(), "worker_token" = gen_random_uuid(),
                "updated_at" = now()
          WHERE "id" = $1 AND "status" = 'parsing' AND "worker_at" IS NULL
            AND "expires_at" > now()
        RETURNING *`,
        [draftId],
      ),
    );
    if (rows[0]) await this.work(rows[0]);
  }

  private async work(draft: TelegramCashierDraft): Promise<void> {
    const ctx = this.workerContext(draft);
    try {
      await this.runParse(ctx, draft);
    } catch (error) {
      this.logger.warn(
        `cashier draft ${draft.id}: tahlil — ${this.transport.describe(error)}`,
      );
      if (draft.status === 'parsing') {
        await this.fail(ctx, draft, CASHIER_NETWORK_TEXT, true).catch(
          () => undefined,
        );
      }
    }
  }

  /** Fondagi ishchi konteksti: faqat shaxsiy chat (chat id = Telegram aktori). */
  private workerContext(draft: TelegramCashierDraft): BotContext {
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
          reply_to_message_id: extra?.reply_to_message_id,
          source: 'bot.cashier',
        }),
    } as BotContext;
  }

  /** Zaxira: olinmay qolgan va qotgan qoralamalar (restart / boshqa replika). */
  @Interval('telegram-cashier-worker', 5_000)
  async tick(): Promise<number> {
    if (this.ticking || this.stopped) return 0;
    this.ticking = true;
    try {
      await this.recoverStale();
      const capacity = WORKER_PARALLEL - this.inflight.size;
      if (capacity <= 0) return 0;
      const rows = rowsOf<TelegramCashierDraft>(
        await this.drafts.query(
          `UPDATE "notification_schema"."telegram_cashier_drafts" d
              SET "worker_at" = now(), "worker_token" = gen_random_uuid(),
                  "updated_at" = now()
            WHERE d."id" IN (
                  SELECT "id" FROM "notification_schema"."telegram_cashier_drafts"
                   WHERE "status" = 'parsing' AND "worker_at" IS NULL
                     AND "expires_at" > now()
                     AND "updated_at" < now() - ($2::int * interval '1 millisecond')
                   ORDER BY "updated_at"
                   LIMIT $1
                   FOR UPDATE SKIP LOCKED)
          RETURNING d.*`,
          [capacity, TICK_MIN_AGE_MS],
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
        `Kassir ishchisi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Qotgan `parsing` → «🔁 Qayta urinish»; qotgan `confirming` (tasdiq
   * yiqilgan) → preview, natija NOMA'LUM: tuzatish yopiq, «🔁 Qayta yuborish»
   * ayni kalit bilan (server takror yozmaydi).
   */
  private async recoverStale(): Promise<void> {
    const rows = rowsOf<TelegramCashierDraft & { old_status: string }>(
      await this.drafts.query(
        `WITH stale AS (
           SELECT "id", "status" AS "old_status"
             FROM "notification_schema"."telegram_cashier_drafts"
            WHERE (("status" = 'parsing' AND "worker_at" IS NOT NULL
                    AND "worker_at" < now() - ($1::int * interval '1 millisecond'))
                OR ("status" = 'confirming'
                    AND "updated_at" < now() - ($1::int * interval '1 millisecond')))
              AND "expires_at" > now()
            FOR UPDATE SKIP LOCKED)
         UPDATE "notification_schema"."telegram_cashier_drafts" d
            SET "status" = CASE WHEN s."old_status" = 'parsing' THEN 'failed' ELSE 'preview' END,
                "result" = CASE WHEN s."old_status" = 'confirming'
                  THEN COALESCE(d."result", '{}'::jsonb) || '{"unknown": true}'::jsonb
                  ELSE d."result" END,
                "worker_at" = NULL, "worker_token" = NULL, "updated_at" = now()
           FROM stale s
          WHERE d."id" = s."id"
        RETURNING d.*, s."old_status"`,
        [CASHIER_STALE_AFTER_MS],
      ),
    );
    for (const row of rows) {
      const ctx = this.workerContext(row);
      try {
        if (row.old_status === 'confirming') {
          await this.showPreview(ctx, row, CASHIER_UNKNOWN_TEXT);
        } else {
          await this.show(ctx, row, CASHIER_STALE_TEXT, [
            [
              await this.button(ctx, row, '🔁 Qayta urinish', 'retry'),
              await this.button(ctx, row, '❌ Bekor', 'cancel'),
            ],
          ]);
        }
      } catch (error) {
        this.logger.warn(
          `cashier draft ${row.id}: qotgan holat tiklanmadi — ${this.transport.describe(error)}`,
        );
      }
    }
  }

  // ───────────────────────── tahlil ─────────────────────────

  /**
   * (ega 2026-12-18) Ovozli buyruq → matn. Matn qoralamaga BIR MARTA
   * saqlanadi (qayta urinishda STT qayta chaqirilmaydi); `false` — qoralama
   * yopildi / xato ko'rsatildi, tahlil davom etmaydi.
   */
  private async transcribeVoice(
    ctx: BotContext,
    draft: TelegramCashierDraft,
  ): Promise<boolean> {
    const voice = draft.input?.voice;
    if (!voice?.file_id || typeof draft.input?.transcript === 'string') {
      return true;
    }
    const telegramId = ctx.fromId ?? ctx.chatId;
    let audio: Buffer;
    try {
      audio = (
        await this.transport.downloadFile(voice.file_id, SPEECH_AUDIO_MAX_BYTES)
      ).buffer;
    } catch (error) {
      this.logger.warn(
        `cashier draft ${draft.id}: ovoz yuklanmadi — ${this.transport.describe(error)}`,
      );
      await this.fail(ctx, draft, CASHIER_VOICE_DOWNLOAD_TEXT, true);
      return false;
    }
    const form = new FormData();
    form.append(
      'audio',
      new Blob([new Uint8Array(audio)], { type: voice.mime }),
      'voice.ogg',
    );
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        telegramId,
        'POST',
        '/finance/cash-assistant/transcribe',
        form,
        { timeoutMs: TRANSCRIBE_TIMEOUT_MS },
      );
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) {
        await this.fail(ctx, draft, BOT_PASSWORD_CHANGE_TEXT, true);
        return false;
      }
      this.logger.warn(
        `cashier draft ${draft.id}: transcribe — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.fail(ctx, draft, CASHIER_VOICE_NETWORK_TEXT, true);
      return false;
    }
    const body = res.body as {
      data?: { text?: unknown; error?: unknown };
      message?: unknown;
    } | null;
    if (res.status === 403) {
      await this.fail(ctx, draft, CASHIER_NOT_ENABLED_TEXT, false);
      return false;
    }
    if (res.status >= 400) {
      await this.fail(
        ctx,
        draft,
        res.status === 429
          ? '⏳ Juda ko‘p so‘rov — birozdan so‘ng «🔁 Qayta urinish» ni bosing.'
          : `❌ ${serverMessage(body) || 'So‘rov qabul qilinmadi'}`,
        res.status === 429 || res.status >= 500,
      );
      return false;
    }
    const raw = body?.data?.text;
    if (typeof raw !== 'string') {
      const reason = str(body?.data?.error);
      if (reason === 'disabled') {
        await this.fail(ctx, draft, CASHIER_VOICE_DISABLED_TEXT, false);
      } else if (reason === 'invalid_audio') {
        await this.fail(ctx, draft, CASHIER_VOICE_UNREADABLE_TEXT, false);
      } else {
        await this.fail(ctx, draft, CASHIER_VOICE_NETWORK_TEXT, true);
      }
      return false;
    }
    const transcript = raw
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, SPEECH_TEXT_MAX_CHARS);
    if (!transcript) {
      if (await this.finish(draft, { status: 'cancelled' })) {
        await this.show(ctx, draft, CASHIER_VOICE_EMPTY_TEXT, []);
      }
      return false;
    }
    const input = { ...draft.input, text: transcript, transcript };
    const saved = await this.drafts.update(
      {
        id: draft.id,
        status: 'parsing',
        ...(draft.worker_token ? { worker_token: draft.worker_token } : {}),
      },
      { input, updated_at: new Date() },
    );
    if (!saved?.affected) return false;
    draft.input = input;
    // Salom / savol — Claude chaqirilmaydi (matn yo'li bilan bir xil qoida).
    if (
      !looksLikeCash(transcript) &&
      !(await this.correctsCard({
        chatId: draft.chat_id,
        actorId: draft.actor_user_id,
        text: transcript,
        replyTo: input.reply_to,
        draft,
      }))
    ) {
      if (await this.finish(draft, { status: 'cancelled' })) {
        await this.show(
          ctx,
          draft,
          `${heardLine(transcript)}\n\n${CASHIER_VOICE_NOT_CASH_TEXT}`,
          [],
        );
      }
      return false;
    }
    return true;
  }

  /** Shu chatdagi so'nggi ochiq va yozilgan kartalar (yangisi avval). */
  private async recentCards(q: {
    chatId: string;
    actorId: string;
    draft?: TelegramCashierDraft;
    status?: 'parsing';
  }): Promise<TelegramCashierDraft[]> {
    return rowsOf<TelegramCashierDraft>(
      await this.drafts.query(
        `SELECT * FROM "notification_schema"."telegram_cashier_drafts"
          WHERE "chat_id" = $1 AND "actor_user_id" = $2 AND "id" <> $3
            AND "status" = ANY($6::text[]) AND "expires_at" > now()
            AND "created_at" > now() - make_interval(mins => $4)
            AND "created_at" < $5
          ORDER BY "created_at" DESC
          LIMIT 20`,
        [
          q.chatId,
          q.actorId,
          q.draft?.id ?? NO_DRAFT_ID,
          CASHIER_FOLLOW_UP_WINDOW_MIN,
          q.draft?.created_at ?? new Date(),
          q.status ? [q.status] : ['preview', 'done'],
        ],
      ),
    );
  }

  /** Ikki xabar ketma-ket tez kelsa — oldingisi karta bo'lguncha kutiladi. */
  private async waitForPrevious(draft: TelegramCashierDraft): Promise<void> {
    const until = Date.now() + CASHIER_PREVIOUS_WAIT_MS;
    while (!this.stopped && Date.now() < until) {
      const busy = await this.recentCards({
        chatId: draft.chat_id,
        actorId: draft.actor_user_id,
        draft,
        status: 'parsing',
      });
      if (!busy.length) return;
      await new Promise((resolve) => setTimeout(resolve, this.previousPollMs));
    }
  }

  /**
   * Pul so'zi yo'q matn («yo'q, Barakashopga») tuzatishmi: «yo'q / xato…»
   * bilan boshlangan yoki kassir kartasiga javob — va yaqinda karta bor.
   */
  async correctsCard(q: {
    chatId: string;
    actorId: string;
    text: string;
    replyTo?: number;
    draft?: TelegramCashierDraft;
  }): Promise<boolean> {
    const corrects = isCorrection(q.text);
    if (!corrects && (!q.replyTo || isSmallTalk(q.text))) return false;
    if (q.draft) await this.waitForPrevious(q.draft);
    const recent = await this.recentCards(q);
    return q.replyTo
      ? recent.some((row) => isCardMessage(row, q.replyTo!))
      : recent.length > 0;
  }

  /**
   * (ega 2026-12-18) Davom xabari: summasiz matn / ovoz va shu chatda
   * {@link CASHIER_FOLLOW_UP_WINDOW_MIN} daqiqa ichida bitta ochiq karta —
   * oldingi karta yopiladi («birlashtirildi»), uning matni (va cheki) shu
   * qoralamaga o'tadi. Oldingi karta tasdiqlanayotgan / yopilgan bo'lsa —
   * birlashtirilmaydi (ikki marta yozilish xavfi yo'q).
   * (2026-12-19) «yo'q, 3 mln edi» yoki kartaga javob (reply) — summali bo'lsa
   * ham tuzatish; u kassaga yozilgan (`'done'`) yoki qaysi karta ekani
   * noaniq (`'many'`) bo'lsa — yangi karta emas, tushuntirish.
   */
  private async followUpContext(
    ctx: BotContext,
    draft: TelegramCashierDraft,
  ): Promise<TelegramCashierDraftInput['follow_up'] | 'done' | 'many'> {
    const input = draft.input ?? {};
    if (input.follow_up) return input.follow_up;
    const own = str(input.text).trim();
    if (!own || input.file || input.album) return null;
    const corrects = isCorrection(own);
    if (hasAmountHint(own) && !corrects && !input.reply_to) return null;
    await this.waitForPrevious(draft);
    const recent = await this.recentCards({
      chatId: draft.chat_id,
      actorId: draft.actor_user_id,
      draft,
    });
    const replied = input.reply_to
      ? recent.find((row) => isCardMessage(row, input.reply_to!))
      : undefined;
    // Summali javob («yo'q» siz) — faqat OCHIQ kartaga bo'lsa tuzatish.
    if (
      hasAmountHint(own) &&
      !corrects &&
      (!replied || replied.status === 'done')
    ) {
      return null;
    }
    if (replied?.status === 'done') return 'done';
    if (corrects && !replied && recent[0]?.status === 'done') return 'done';
    const open = recent.filter((row) => row.status === 'preview');
    const target = replied ?? (open.length === 1 ? open[0] : null);
    if (corrects && !target && open.length) return 'many';
    // Bir nechta ochiq karta — qaysi biriga tegishli noma'lum: alohida karta.
    // Yozilgani noma'lum (tasdiq javobi kelmagan) yoki cheki yuklangan karta
    // — tegilmaydi (ikki marta yozilish / takroriy chek xavfi).
    if (!target || this.locked(target) || target.receipt_id) return null;
    const prevText = str(target.input?.text).trim();
    const prevFile = target.input?.file?.file_id ? target.input.file : null;
    if (!prevText && !prevFile) return null;
    const closed = await this.claim(target.id, ['preview'], 'cancelled');
    if (!closed) return null;
    const carry = carryOf(
      closed.proposal ? this.proposalOf(closed) : null,
      closed.parse ? this.parseOf(closed) : null,
    );
    const followUp = {
      of: closed.id,
      text: prevText,
      file: prevFile,
      ...(carry ? { carry } : {}),
    };
    const next: TelegramCashierDraftInput = {
      ...input,
      follow_up: followUp,
      ...(prevFile ? { file: prevFile } : {}),
    };
    await this.drafts.update(
      {
        id: draft.id,
        status: 'parsing',
        ...(draft.worker_token ? { worker_token: draft.worker_token } : {}),
      },
      { input: next, updated_at: new Date() },
    );
    draft.input = next;
    await this.drafts.update(
      { id: closed.id },
      { result: { ...(closed.result ?? {}), merged_into: draft.id } },
    );
    const banner = cancelledBanner(
      closed.proposal ? this.proposalOf(closed) : null,
    );
    await this.show(
      ctx,
      closed,
      banner ? `${banner}\n${esc(CASHIER_MERGED_TEXT)}` : CASHIER_MERGED_TEXT,
      [],
      banner ? 'HTML' : undefined,
    );
    return followUp;
  }

  async runParse(ctx: BotContext, draft: TelegramCashierDraft): Promise<void> {
    if (!(await this.transcribeVoice(ctx, draft))) return;
    const telegramId = ctx.fromId ?? ctx.chatId;
    const form = new FormData();
    const own = str(draft.input?.text).trim();
    const followUp = await this.followUpContext(ctx, draft);
    if (followUp === 'done' || followUp === 'many') {
      if (await this.finish(draft, { status: 'cancelled' })) {
        const heard = draft.input?.transcript;
        await this.show(
          ctx,
          draft,
          `${heard ? `${heardLine(heard)}\n\n` : ''}${followUp === 'done' ? CASHIER_CORRECT_DONE_TEXT : CASHIER_CORRECT_MANY_TEXT}`,
          [],
        );
      }
      return;
    }
    // Oldingi xabar + «Tuzatish: …» — AI keyingisini ustun deb oladi.
    const text =
      followUp?.text && own
        ? `${followUp.text.slice(0, Math.max(0, 1000 - own.length - 12))}\nTuzatish: ${own}`
        : own;
    if (text) form.append('text', text);
    const file = draft.input?.file;
    if (file?.file_id) {
      try {
        const downloaded = await this.transport.downloadFile(
          file.file_id,
          CASHIER_IMAGE_MAX_BYTES,
        );
        const mime = this.mimeOf(file.mime, downloaded.file_path);
        form.append(
          'photo',
          new Blob([new Uint8Array(downloaded.buffer)], { type: mime }),
          this.fileNameOf(mime),
        );
      } catch (error) {
        this.logger.warn(
          `cashier draft ${draft.id}: rasm yuklanmadi — ${this.transport.describe(error)}`,
        );
        await this.fail(
          ctx,
          draft,
          "❌ Rasmni yuklab bo'lmadi — «🔁 Qayta urinish» ni bosing.",
          true,
        );
        return;
      }
    }
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        telegramId,
        'POST',
        '/finance/cash-assistant/parse',
        form,
        { timeoutMs: PARSE_TIMEOUT_MS },
      );
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) {
        await this.fail(ctx, draft, BOT_PASSWORD_CHANGE_TEXT, true);
        return;
      }
      this.logger.warn(
        `cashier draft ${draft.id}: parse — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.fail(ctx, draft, CASHIER_NETWORK_TEXT, true);
      return;
    }
    const body = res.body as {
      data?: Record<string, unknown>;
      message?: unknown;
    } | null;
    if (res.status === 403) {
      await this.fail(ctx, draft, CASHIER_NOT_ENABLED_TEXT, false);
      return;
    }
    if (res.status >= 400) {
      await this.fail(
        ctx,
        draft,
        res.status === 429
          ? '⏳ Juda ko‘p so‘rov — birozdan so‘ng «🔁 Qayta urinish» ni bosing.'
          : `❌ ${serverMessage(body) || 'So‘rov qabul qilinmadi'}`,
        res.status === 429 || res.status >= 500,
      );
      return;
    }
    const data = body?.data ?? {};
    const parse = parseFromResponse(data);
    if (!data.proposal) {
      const disabled = parse.ai_error === 'disabled';
      await this.fail(
        ctx,
        draft,
        disabled ? CASHIER_AI_DISABLED_TEXT : CASHIER_NETWORK_TEXT,
        !disabled,
      );
      return;
    }
    const fresh = proposalFromParse(data, parse);
    const proposal = followUp?.carry
      ? applyCarry(fresh, followUp.carry as CashierCarry, parse, own)
      : fresh;
    // Hech narsa tushunilmadi (amal ham, summa ham, chek ham yo'q) — karta emas, ko'rsatma.
    if (
      proposal.operation === 'unknown' &&
      proposal.typed_amount === null &&
      !parse.receipt
    ) {
      if (!(await this.finish(draft, { status: 'cancelled' }))) return;
      const heard = draft.input?.transcript;
      await this.show(
        ctx,
        draft,
        heard
          ? `${heardLine(heard)}\n\n${CASHIER_EMPTY_TEXT}`
          : CASHIER_EMPTY_TEXT,
        [],
      );
      return;
    }
    const patch = {
      status: 'preview' as const,
      parse: parse as unknown as Record<string, unknown>,
      proposal: proposal as unknown as Record<string, unknown>,
      result: { attempt: 0 },
      error: null,
    };
    if (!(await this.finish(draft, patch))) return;
    Object.assign(draft, patch);
    await this.showPreview(ctx, draft);
  }

  private mimeOf(declared: string | undefined, filePath: string): string {
    // (ega 2026-12-18) PDF chek — gateway 1-sahifasini rasmga aylantiradi.
    if (declared === 'application/pdf' || /\.pdf$/i.test(filePath)) {
      return 'application/pdf';
    }
    if (declared === 'image/png' || /\.png$/i.test(filePath))
      return 'image/png';
    if (declared === 'image/webp' || /\.webp$/i.test(filePath)) {
      return 'image/webp';
    }
    return 'image/jpeg';
  }

  private fileNameOf(mime: string): string {
    const ext =
      mime === 'application/pdf'
        ? 'pdf'
        : mime === 'image/png'
          ? 'png'
          : mime === 'image/webp'
            ? 'webp'
            : 'jpg';
    return `receipt.${ext}`;
  }

  // ───────────────────────── karta ─────────────────────────

  private proposalOf(draft: TelegramCashierDraft): CashierProposal {
    return draft.proposal as unknown as CashierProposal;
  }

  private parseOf(draft: TelegramCashierDraft): CashierParse {
    return draft.parse as unknown as CashierParse;
  }

  private resultOf(draft: TelegramCashierDraft): CashierResult {
    return draft.result ?? {};
  }

  private locked(draft: TelegramCashierDraft): boolean {
    return this.resultOf(draft).unknown === true;
  }

  private async showPreview(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    notice?: string | null,
  ): Promise<void> {
    const proposal = this.proposalOf(draft);
    const parse = this.parseOf(draft);
    const hasPhoto = Boolean(draft.input?.file?.file_id);
    const locked = this.locked(draft);
    const text = renderPreview({
      proposal,
      parse,
      hasPhoto,
      notice: notice ?? (locked ? CASHIER_UNKNOWN_TEXT : null),
      sourceText: sourceTextOf(draft),
      album: draft.input?.album === true,
      pdf: draft.input?.file?.mime === 'application/pdf',
      voice: draft.input?.transcript ?? null,
      followUp: draft.input?.follow_up?.text ?? null,
      locked,
    });
    const rows = await this.previewRows(ctx, draft, proposal, parse, hasPhoto);
    await this.show(ctx, draft, text, rows, 'HTML');
  }

  private async previewRows(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    p: CashierProposal,
    parse: CashierParse,
    hasPhoto: boolean,
  ): Promise<InlineKeyboardButton[][]> {
    const b = (
      text: string,
      action: keyof typeof CASHIER_ACTIONS,
      extra: Record<string, unknown> = {},
    ) => this.button(ctx, draft, text, action, extra);
    if (this.locked(draft)) {
      return [
        [
          await b('🔁 Qayta yuborish', 'confirm'),
          await b('❌ Yopish', 'cancel'),
        ],
      ];
    }
    const rows: InlineKeyboardButton[][] = [];
    const missing = missingFields(p, {
      hasPhoto,
      settings: parse.receipt_settings,
      categories: parse.categories,
      cards: parse.cards,
      conflict: parse.name_conflict,
    });
    // (ega 2026-12-19) «Kamola» — karta yoki kuryer? Avval shu savol.
    if (missing.includes('name_kind') && parse.name_conflict) {
      const { name, types } = parse.name_conflict;
      rows.push([
        await b(clipLabel(`💳 «${name}» kartasi`), 'set', {
          f: 'nk',
          v: 'card',
        }),
      ]);
      for (const type of types) {
        const mark = OPERATION_LABELS[OPERATION_BY_TYPE[type]].split(' ')[0];
        rows.push([
          await b(
            clipLabel(`${mark} ${COUNTERPARTY_LABELS[type]} «${name}»`),
            'set',
            { f: 'nk', v: type },
          ),
        ]);
      }
      rows.push([
        await b('✏️ Tuzatish', 'edit'),
        await this.button(ctx, draft, '❌ Bekor', 'cancel', {}, 'danger'),
      ]);
      return rows;
    }
    if (needsAmountChoice(p)) {
      rows.push([
        await b(`🧾 Chekdagi: ${formatSum(p.receipt_amount)}`, 'set', {
          f: 'ac',
          v: 'receipt',
        }),
        await b(`✍️ Men yozgan: ${formatSum(p.typed_amount)}`, 'set', {
          f: 'ac',
          v: 'typed',
        }),
      ]);
    }
    if (missing.includes('operation')) {
      for (const pair of pairs(ALL_OPERATIONS)) {
        rows.push(
          await Promise.all(
            pair.map((op) =>
              b(OPERATION_LABELS[op], 'set', { f: 'op', v: op }),
            ),
          ),
        );
      }
    }
    const type = COUNTERPARTY_TYPE[p.operation];
    if (type && !p.counterparty) {
      for (const c of parse.candidates.filter((x) => x.type === type)) {
        rows.push([
          await b(this.candidateLabel(c), 'pick', { f: 'who', v: c.id }),
        ]);
      }
      rows.push([
        await b(`🔎 ${COUNTERPARTY_LABELS[type]} nomini yozish`, 'input', {
          f: 'who',
        }),
        await b("📋 Ro'yxatdan tanlash", 'edit', { f: 'list', v: 'who:1' }),
      ]);
    }
    if (missing.includes('method')) {
      rows.push(
        await Promise.all(
          methodsFor(p.operation).map((m) =>
            b(METHOD_LABELS[m], 'set', { f: 'm', v: m }),
          ),
        ),
      );
    }
    if (missing.includes('market')) {
      for (const c of parse.market_candidates ?? []) {
        rows.push([
          await b(this.candidateLabel(c), 'pick', { f: 'mk', v: c.id }),
        ]);
      }
      rows.push([
        await b('🔎 Marketni yozish', 'input', { f: 'mk' }),
        await b("📋 Marketlar ro'yxati", 'edit', { f: 'list', v: 'mk:1' }),
      ]);
    }
    if (missing.includes('category') || missing.includes('salary')) {
      const label = missing.includes('salary')
        ? '🗂 Boshqa kategoriya'
        : '🗂 Kategoriyani tanlash';
      rows.push([await b(label, 'edit', { f: 'cat', v: 0 })]);
    }
    if (missing.includes('amount')) {
      rows.push([await b('✍️ Summani yozish', 'input', { f: 'amount' })]);
    }
    if (missing.includes('convert_direction')) {
      rows.push([
        await b(CONVERT_LABELS.card_to_cash, 'set', {
          f: 'dir',
          v: 'card_to_cash',
        }),
        await b(CONVERT_LABELS.cash_to_card, 'set', {
          f: 'dir',
          v: 'cash_to_card',
        }),
      ]);
    }
    // (ega 2026-12-19) Karta noma'lum — kartalar darhol tugma bo'lib chiqadi
    // (o'tkazmada avval «qaysi kartadan», keyin «qaysi kartaga»).
    const slot = CARD_FIELDS.find(([field]) => missing.includes(field));
    if (slot) {
      const [field, f, mark] = slot;
      const list = orderCards(parse, field).filter(
        (card) => field !== 'to_card' || card.id !== p.from_card_id,
      );
      for (const card of list.slice(0, CARD_BUTTONS)) {
        rows.push([
          await b(this.cardLabel(card, mark), 'set', { f, v: card.id }),
        ]);
      }
      if (list.length > CARD_BUTTONS || !list.length) {
        rows.push([await b('💳 Boshqa karta', 'edit', { f })]);
      }
    }
    // (ega 2026-12-17) Tasdiqlash — alohida qator, yashil, AYNAN amal bilan
    // («✅ To'lash: eBaazar — 15 000 naqd»); Bekor — qizil.
    if (!missing.length) {
      rows.push([
        await this.button(
          ctx,
          draft,
          confirmLabel(p, parse),
          'confirm',
          {},
          'success',
        ),
      ]);
    }
    rows.push([
      await b('✏️ Tuzatish', 'edit'),
      await this.button(ctx, draft, '❌ Bekor', 'cancel', {}, 'danger'),
    ]);
    return rows;
  }

  private cardLabel(card: CashIntentCardRef, mark?: string): string {
    const tail = `${card.last4 ? ` *${card.last4}` : ''}${card.is_default ? ' ⭐' : ''}`;
    // Nomi bir xil kartalar ajralsin — bank nomi ham.
    const bank =
      card.bank_name && !card.name.includes(card.bank_name)
        ? ` · ${card.bank_name}`
        : '';
    const name =
      card.name.length > CARD_NAME_MAX
        ? `${card.name.slice(0, CARD_NAME_MAX - 1)}…`
        : card.name;
    return clipLabel(`${mark ? `${mark} ` : ''}${name}${tail}${bank}`);
  }

  private candidateLabel(c: CashierCandidate): string {
    const balance =
      typeof c.balance === 'number' ? ` · ${formatSum(c.balance)}` : '';
    return clipLabel(`${c.name}${balance}`);
  }

  // ───────────────────────── tuzatish ─────────────────────────

  /** Tahrirlash mumkin bo'lgan qoralama (preview, muddati o'tmagan, qulfsiz). */
  private async editable(
    ctx: BotContext,
    draftId: string,
    allowLocked = false,
  ): Promise<TelegramCashierDraft | null> {
    const draft = /^[0-9a-f-]{36}$/i.test(draftId)
      ? await this.drafts.findOne({ where: { id: draftId } })
      : null;
    if (
      !draft ||
      draft.status !== 'preview' ||
      new Date(draft.expires_at).getTime() <= Date.now()
    ) {
      await this.explainState(ctx, draftId, draft);
      return null;
    }
    if (!allowLocked && this.locked(draft)) {
      await this.showPreview(ctx, draft);
      return null;
    }
    return draft;
  }

  /** «✏️ Tuzatish» menyusi va ro'yxatlar (amal, usul, karta, yo'nalish, kategoriya). */
  async editMenu(
    ctx: BotContext,
    draftId: string,
    field?: unknown,
    value?: unknown,
  ): Promise<void> {
    const draft = await this.editable(ctx, draftId);
    if (!draft) return;
    const p = this.proposalOf(draft);
    const parse = this.parseOf(draft);
    const b = (
      text: string,
      action: keyof typeof CASHIER_ACTIONS,
      extra: Record<string, unknown> = {},
    ) => this.button(ctx, draft, text, action, extra);
    const back = [await b('↩️ Orqaga', 'back')];
    const f = str(field);
    if (f === 'op') {
      const rows: InlineKeyboardButton[][] = [];
      for (const pair of pairs(ALL_OPERATIONS)) {
        rows.push(
          await Promise.all(
            pair.map((op) =>
              b(OPERATION_LABELS[op], 'set', { f: 'op', v: op }),
            ),
          ),
        );
      }
      await this.show(ctx, draft, '🔀 Amal turini tanlang:', [...rows, back]);
      return;
    }
    if (f === 'list') {
      // v: «who:2» / «mk:1» — kimdan / pul tushgan market, sahifa.
      const [target, page] = str(value).split(':');
      await this.showList(
        ctx,
        draft,
        target === 'mk' ? 'mk' : 'who',
        Number(page) || 1,
      );
      return;
    }
    if (f === 'method') {
      const methods = methodsFor(p.operation);
      const rows = [
        await Promise.all(
          methods.map((m) => b(METHOD_LABELS[m], 'set', { f: 'm', v: m })),
        ),
      ];
      await this.show(ctx, draft, "💳 To'lov usulini tanlang:", [
        ...rows,
        back,
      ]);
      return;
    }
    if (f === 'dir') {
      await this.show(ctx, draft, "💱 Yo'nalishni tanlang:", [
        [
          await b(CONVERT_LABELS.card_to_cash, 'set', {
            f: 'dir',
            v: 'card_to_cash',
          }),
          await b(CONVERT_LABELS.cash_to_card, 'set', {
            f: 'dir',
            v: 'cash_to_card',
          }),
        ],
        back,
      ]);
      return;
    }
    if (f === 'card' || f === 'from' || f === 'to') {
      if (!parse.cards.length) {
        await this.showPreview(
          ctx,
          draft,
          '⚠️ Bosh ofis kartalari ro‘yxati olinmadi.',
        );
        return;
      }
      const rows: InlineKeyboardButton[][] = [];
      const slot = f === 'from' ? 'from_card' : f === 'to' ? 'to_card' : 'card';
      for (const card of orderCards(parse, slot)) {
        rows.push([await b(this.cardLabel(card), 'set', { f, v: card.id })]);
      }
      const title =
        f === 'from'
          ? '📤 Qaysi kartadan?'
          : f === 'to'
            ? '📥 Qaysi kartaga?'
            : '💳 Kartani tanlang:';
      await this.show(ctx, draft, title, [...rows, back]);
      return;
    }
    if (f === 'cat') {
      // Maosh («Xodimlar oyligi») ro'yxatda yo'q — u alohida amal («Maosh / avans»).
      const list = pickableCategories(parse.categories);
      const total = list.length;
      if (!total) {
        await this.showPreview(
          ctx,
          draft,
          '⚠️ Xarajat kategoriyalari olinmadi — panelda kiriting.',
        );
        return;
      }
      const pages = Math.ceil(total / CATEGORY_PAGE);
      const page = Math.min(
        Math.max(Math.trunc(Number(value) || 0), 0),
        pages - 1,
      );
      const rows: InlineKeyboardButton[][] = [];
      for (const cat of list.slice(
        page * CATEGORY_PAGE,
        (page + 1) * CATEGORY_PAGE,
      )) {
        rows.push([
          await b(clipLabel(cat.name), 'set', { f: 'cat', v: cat.id }),
        ]);
      }
      const nav: InlineKeyboardButton[] = [];
      if (page > 0) nav.push(await b('⬅️', 'edit', { f: 'cat', v: page - 1 }));
      if (page < pages - 1) {
        nav.push(await b('➡️', 'edit', { f: 'cat', v: page + 1 }));
      }
      if (nav.length) rows.push(nav);
      await this.show(
        ctx,
        draft,
        `🗂 Xarajat kategoriyasini tanlang (${page + 1}/${pages}):`,
        [...rows, back],
      );
      return;
    }
    // Asosiy tuzatish menyusi.
    const items: InlineKeyboardButton[] = [
      await b('🔀 Amal turi', 'edit', { f: 'op' }),
      await b('💰 Summa', 'input', { f: 'amount' }),
    ];
    if (methodsFor(p.operation).length) {
      items.push(await b('💳 Usul', 'edit', { f: 'method' }));
    }
    if (p.method === 'card' || p.operation === 'card_convert') {
      items.push(await b('💳 Karta', 'edit', { f: 'card' }));
    }
    if (p.operation === 'card_convert') {
      items.push(await b("💱 Yo'nalish", 'edit', { f: 'dir' }));
    }
    if (p.operation === 'card_transfer') {
      items.push(await b('📤 Kartadan', 'edit', { f: 'from' }));
      items.push(await b('📥 Kartaga', 'edit', { f: 'to' }));
    }
    if (p.operation === 'expense') {
      items.push(await b('🗂 Kategoriya', 'edit', { f: 'cat', v: 0 }));
      items.push(await b('🏷 Kimga (firma)', 'input', { f: 'firm' }));
    }
    const type = COUNTERPARTY_TYPE[p.operation];
    if (type) {
      items.push(
        await b(`👤 ${COUNTERPARTY_LABELS[type]}`, 'input', { f: 'who' }),
      );
    }
    if (p.method === 'card_to_market') {
      items.push(await b('🏪 Pul tushgan market', 'input', { f: 'mk' }));
    }
    items.push(await b('📝 Izoh', 'input', { f: 'comment' }));
    await this.show(
      ctx,
      draft,
      // (2026-12-18) Asosiy karta bilan bir xil matn — PDF / albom / boshqa kun
      // eslatmasi tuzatish menyusida yo'qolmasin.
      `${renderPreview({
        proposal: p,
        parse,
        hasPhoto: Boolean(draft.input?.file?.file_id),
        sourceText: sourceTextOf(draft),
        album: draft.input?.album === true,
        pdf: draft.input?.file?.mime === 'application/pdf',
        voice: draft.input?.transcript ?? null,
        followUp: draft.input?.follow_up?.text ?? null,
      })}\n\n✏️ <b>Nimani tuzatamiz?</b>`,
      [...pairs(items), back],
      'HTML',
    );
  }

  /** Ro'yxatdan tanlangan qiymat → taklif → karta. */
  async setField(
    ctx: BotContext,
    draftId: string,
    field: unknown,
    value: unknown,
  ): Promise<void> {
    const draft = await this.editable(ctx, draftId);
    if (!draft) return;
    const p = { ...this.proposalOf(draft) };
    const parse = this.parseOf(draft);
    const v = str(value);
    const hasCard = (id: string) => parse.cards.some((c) => c.id === id);
    let next: CashierProposal | null = null;
    switch (str(field)) {
      case 'op':
        if (ALL_OPERATIONS.includes(v as CashierOperation)) {
          next = {
            ...withOperation(p, v as CashierOperation, parse.candidates),
            name_checked: true,
          };
          // «Kamola — karta» deyilgan: usul ham karta, qayta so'ralmaydi.
          if (
            parse.name_conflict &&
            p.card_id &&
            !next.method &&
            methodsFor(next.operation).includes('card')
          ) {
            next.method = 'card';
          }
        }
        break;
      case 'nk':
        if (
          parse.name_conflict &&
          (v === 'card' ||
            (parse.name_conflict.types as readonly string[]).includes(v))
        ) {
          next = resolveNameConflict(
            p,
            parse.name_conflict,
            v as 'card' | CashierCounterpartyType,
            parse.candidates,
          );
        }
        break;
      case 'm':
        if (methodsFor(p.operation).includes(v as CashierMethod)) {
          next = {
            ...p,
            method: v as CashierMethod,
            market: v === 'card_to_market' ? p.market : null,
          };
        }
        break;
      case 'card':
        if (hasCard(v)) next = { ...p, card_id: v };
        break;
      case 'from':
        if (hasCard(v)) next = { ...p, from_card_id: v };
        break;
      case 'to':
        if (hasCard(v)) next = { ...p, to_card_id: v };
        break;
      case 'dir':
        if (v === 'card_to_cash' || v === 'cash_to_card') {
          next = { ...p, convert_direction: v };
        }
        break;
      case 'cat':
        if (pickableCategories(parse.categories).some((c) => c.id === v)) {
          next = { ...p, category_id: v };
        }
        break;
      case 'ac':
        if (v === 'typed' || v === 'receipt') {
          next = { ...p, amount_choice: v, manual_amount: null };
        }
        break;
    }
    await this.saveAndShow(ctx, draft, next ?? p);
  }

  /** Nomzod (kontragent yoki «Marketga o'tkazma» marketi) tanlandi. */
  async pick(
    ctx: BotContext,
    draftId: string,
    field: unknown,
    value: unknown,
  ): Promise<void> {
    const draft = await this.editable(ctx, draftId);
    if (!draft) return;
    const p = { ...this.proposalOf(draft) };
    const parse = this.parseOf(draft);
    const id = str(value);
    const listed = parse.list_candidates ?? [];
    if (str(field) === 'mk') {
      const c = [...(parse.market_candidates ?? []), ...listed].find(
        (x) => x.type === 'market' && x.id === id,
      );
      await this.saveAndShow(ctx, draft, c ? { ...p, market: refOf(c) } : p);
      return;
    }
    const type = COUNTERPARTY_TYPE[p.operation];
    const c = [...parse.candidates, ...listed].find(
      (x) => x.type === type && x.id === id,
    );
    await this.saveAndShow(
      ctx,
      draft,
      c ? { ...p, counterparty: refOf(c), name_checked: true } : p,
    );
  }

  async back(ctx: BotContext, draftId: string): Promise<void> {
    const draft = await this.editable(ctx, draftId, true);
    if (draft) await this.showPreview(ctx, draft);
  }

  /** Yozib kiritishni boshlaydi (sessiyada `cashier_input`). */
  async startInput(
    ctx: BotContext,
    draftId: string,
    field: unknown,
  ): Promise<void> {
    const draft = await this.editable(ctx, draftId);
    if (!draft) return;
    const f = str(field) as InputField;
    if (!INPUT_FIELDS.includes(f)) return;
    const p = this.proposalOf(draft);
    const type = COUNTERPARTY_TYPE[p.operation] ?? 'market';
    const prompts: Record<InputField, string> = {
      amount:
        '✍️ Summani yozing: masalan «2 mln», «500 ming» yoki «1 500 000».',
      comment: '✍️ Izohni yozing (200 belgigacha).',
      firm: '✍️ Kimga to‘langanini yozing (firma / xizmat nomi).',
      who: `🔎 ${COUNTERPARTY_LABELS[type]} nomini yozing (kamida 2 harf).`,
      mk: '🔎 Pul tushgan market nomini yozing (kamida 2 harf).',
    };
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => ({
      state: {
        ...s.state,
        cashier_input: { draft_id: draft.id, f, at: Date.now() },
      },
    }));
    // (staging sinovi 2026-12-17) Nom o'rniga ro'yxatdan ham tanlash mumkin.
    const list =
      f === 'who' || f === 'mk'
        ? [
            [
              await this.button(ctx, draft, "📋 Ro'yxatdan tanlash", 'edit', {
                f: 'list',
                v: `${f}:1`,
              }),
            ],
          ]
        : null;
    await ctx.reply(`${prompts[f]}\n<i>Bekor qilish: «bekor»</i>`, {
      parse_mode: 'HTML',
      ...(list ? { reply_markup: { inline_keyboard: list } } : {}),
    });
  }

  /**
   * Kutilgan kiritish (summa / izoh / nom). `false` — kutish yo'q, matn
   * odatdagidek (yangi qoralama) ishlanadi.
   */
  async handleInput(
    ctx: BotContext,
    actorUserId: string,
    text: string,
  ): Promise<boolean> {
    const session = await this.sessions.load(ctx.chatId, ctx.slug);
    const input = inputStateOf(session.state?.cashier_input);
    if (!input) return false;
    if (Date.now() - input.at > CASHIER_INPUT_TTL_MS || text.startsWith('/')) {
      await this.clearInput(ctx);
      return false;
    }
    if (endsInput(text)) {
      await this.clearInput(ctx);
      await ctx.reply(CASHIER_INPUT_CANCELLED_TEXT);
      return true;
    }
    // (ega 2026-12-17) Nom kutilganda yangi amal yozildi («Farg'ona - 8810
    // 500 ming») — nom deb olinmaydi: kutish bekor, yangi karta ochiladi.
    if (input.f !== 'amount' && looksLikeNewOperation(text)) {
      await this.clearInput(ctx);
      return false;
    }
    const draft = await this.drafts.findOne({ where: { id: input.draft_id } });
    if (
      !draft ||
      String(draft.actor_user_id) !== String(actorUserId) ||
      String(draft.chat_id) !== String(ctx.chatId) ||
      draft.status !== 'preview' ||
      this.locked(draft) ||
      new Date(draft.expires_at).getTime() <= Date.now()
    ) {
      await this.clearInput(ctx);
      return false;
    }
    const p = { ...this.proposalOf(draft) };
    const value = text.replace(/\s+/g, ' ').trim();
    let next: CashierProposal;
    switch (input.f) {
      case 'amount': {
        const amount = parseUzAmount(value);
        if (amount === null) {
          await ctx.reply(CASHIER_BAD_AMOUNT_TEXT);
          return true;
        }
        next = { ...p, manual_amount: amount };
        break;
      }
      case 'comment':
        next = {
          ...p,
          comment: value.slice(0, 200) || null,
          manual_comment: value.slice(0, 200),
        };
        break;
      case 'firm':
        next = { ...p, counterparty_query: value.slice(0, 80) || null };
        break;
      default: {
        const handled = await this.searchInput(ctx, draft, p, input.f, value);
        if (!handled) return true;
        next = handled;
      }
    }
    await this.clearInput(ctx);
    // Karta yozilgan matndan PASTDA qayta chiqadi (yuqoridagi eski karta tugmasiz).
    await this.dropCard(ctx, draft);
    await this.saveAndShow(ctx, draft, next);
    return true;
  }

  /**
   * (ega 2026-12-17) «📋 Ro'yxatdan tanlash»: filial / kuryer / market
   * ro'yxati nom bo'yicha, sahifada 8 ta — nom xato yozilsa qayta yozdirmaydi.
   */
  private async showList(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    field: 'who' | 'mk',
    page: number,
    notice?: string,
  ): Promise<void> {
    const p = this.proposalOf(draft);
    const type: CashierCounterpartyType | undefined =
      field === 'mk' ? 'market' : COUNTERPARTY_TYPE[p.operation];
    if (!type) {
      await this.showPreview(ctx, draft);
      return;
    }
    // Ro'yxatdan tanlanadi — kutilgan nom kiritishi bekor.
    await this.clearInput(ctx);
    const current = Math.min(Math.max(Math.trunc(page) || 1, 1), 100);
    let items: CashierCandidate[] = [];
    let hasMore = false;
    try {
      const res = await this.gateway.request(
        ctx.fromId ?? ctx.chatId,
        'GET',
        `/finance/cash-assistant/candidates?type=${COUNTERPARTY_PATH[type]}&page=${current}`,
        undefined,
        { timeoutMs: SEARCH_TIMEOUT_MS },
      );
      if (res.status >= 400) throw new Error(`status ${res.status}`);
      const data = (
        res.body as { data?: { items?: unknown; has_more?: unknown } } | null
      )?.data;
      items = candidatesOf(data?.items).filter((c) => c.type === type);
      hasMore = data?.has_more === true;
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) {
        await ctx.reply(BOT_PASSWORD_CHANGE_TEXT);
        return;
      }
      this.logger.warn(
        `cashier draft ${draft.id}: ro'yxat — ${error instanceof Error ? error.message : 'error'}`,
      );
    }
    if (!items.length) {
      await this.showPreview(ctx, draft, CASHIER_SEARCH_FAILED_TEXT);
      return;
    }
    const parse = { ...this.parseOf(draft), list_candidates: items };
    await this.drafts.update(
      { id: draft.id, status: 'preview' },
      { parse: parse as never, updated_at: new Date() },
    );
    draft.parse = parse;
    const b = (
      text: string,
      action: keyof typeof CASHIER_ACTIONS,
      extra: Record<string, unknown> = {},
    ) => this.button(ctx, draft, text, action, extra);
    const rows: InlineKeyboardButton[][] = [];
    for (const c of items) {
      rows.push([
        await b(this.candidateLabel(c), 'pick', { f: field, v: c.id }),
      ]);
    }
    const nav: InlineKeyboardButton[] = [];
    if (current > 1) {
      nav.push(
        await b('⬅️', 'edit', { f: 'list', v: `${field}:${current - 1}` }),
      );
    }
    if (hasMore) {
      nav.push(
        await b('➡️', 'edit', { f: 'list', v: `${field}:${current + 1}` }),
      );
    }
    if (nav.length) rows.push(nav);
    rows.push([
      await b('🔎 Nomini yozish', 'input', { f: field }),
      await b('↩️ Orqaga', 'back'),
    ]);
    const title = `📋 ${LIST_TITLES[type]} (${current}-sahifa) — tanlang:`;
    await this.show(ctx, draft, notice ? `${notice}\n\n${title}` : title, rows);
  }

  /** Nom bo'yicha qidiruv → nomzodlar (bitta bo'lsa — darhol tanlanadi). */
  private async searchInput(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    p: CashierProposal,
    field: 'who' | 'mk',
    value: string,
  ): Promise<CashierProposal | null> {
    const type: CashierCounterpartyType | undefined =
      field === 'mk' ? 'market' : COUNTERPARTY_TYPE[p.operation];
    if (!type) return p;
    const search = value.slice(0, 60);
    if (search.length < 2) {
      await ctx.reply(CASHIER_NOT_FOUND_TEXT);
      return null;
    }
    let found: CashierCandidate[];
    try {
      const res = await this.gateway.request(
        ctx.fromId ?? ctx.chatId,
        'GET',
        `/finance/cash-assistant/candidates?type=${COUNTERPARTY_PATH[type]}&search=${encodeURIComponent(search)}`,
        undefined,
        { timeoutMs: SEARCH_TIMEOUT_MS },
      );
      if (res.status >= 400) throw new Error(`status ${res.status}`);
      found = candidatesOf(
        (res.body as { data?: { items?: unknown } } | null)?.data?.items,
      );
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) {
        await ctx.reply(BOT_PASSWORD_CHANGE_TEXT);
        return null;
      }
      this.logger.warn(
        `cashier draft ${draft.id}: qidiruv — ${error instanceof Error ? error.message : 'error'}`,
      );
      await ctx.reply(CASHIER_SEARCH_FAILED_TEXT);
      return null;
    }
    if (!found.length) {
      // (ega 2026-12-17) Qayta yozdirmaymiz — ro'yxatdan tanlash.
      await this.clearInput(ctx);
      await this.dropCard(ctx, draft);
      await this.showList(
        ctx,
        draft,
        field,
        1,
        `🔎 «${search}» topilmadi — ro'yxatdan tanlang:`,
      );
      return null;
    }
    const parse = { ...this.parseOf(draft) };
    if (field === 'mk') parse.market_candidates = found;
    else parse.candidates = found;
    await this.drafts.update(
      { id: draft.id, status: 'preview' },
      { parse: parse as never, updated_at: new Date() },
    );
    draft.parse = parse;
    const picked = autoPick(found, search);
    if (field === 'mk') return { ...p, market: picked ? refOf(picked) : null };
    return {
      ...p,
      counterparty: picked ? refOf(picked) : null,
      counterparty_query: search,
      name_checked: true,
    };
  }

  private async saveAndShow(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    next: CashierProposal,
  ): Promise<void> {
    const proposal = recordPicks(
      this.proposalOf(draft),
      next,
      this.parseOf(draft),
    );
    const res = await this.drafts.update(
      { id: draft.id, status: 'preview' },
      { proposal: proposal as never, updated_at: new Date() },
    );
    if (!res?.affected) {
      await this.explainState(ctx, draft.id);
      return;
    }
    draft.proposal = proposal as unknown as Record<string, unknown>;
    await this.showPreview(ctx, draft);
  }

  // ───────────────────────── tasdiq ─────────────────────────

  /**
   * ✅ Tasdiqlash / 🔁 Qayta yuborish: preview → confirming (ikki marta
   * bosish — bitta yozuv), kerak bo'lsa chek yuklanadi, keyin MAVJUD endpoint.
   */
  async confirm(ctx: BotContext, draftId: string): Promise<void> {
    const draft = await this.editable(ctx, draftId, true);
    if (!draft) return;
    const p = this.proposalOf(draft);
    const parse = this.parseOf(draft);
    const missing = missingFields(p, {
      hasPhoto: Boolean(draft.input?.file?.file_id),
      settings: parse.receipt_settings,
      categories: parse.categories,
      // Qayta yuborish — AYNAN o'sha so'rov (yangi savol berilmaydi).
      ...(this.locked(draft)
        ? {}
        : { cards: parse.cards, conflict: parse.name_conflict }),
    });
    if (missing.length) {
      await this.showPreview(
        ctx,
        draft,
        missing.includes('salary') ? CASHIER_SALARY_TEXT : CASHIER_MISSING_TEXT,
      );
      return;
    }
    const claimed = await this.claim(draftId, ['preview'], 'confirming');
    if (!claimed) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.clearInput(ctx);
    await this.show(ctx, claimed, CASHIER_CONFIRMING_TEXT, []);
    try {
      await this.runConfirm(ctx, claimed);
    } catch (error) {
      this.logger.warn(
        `cashier draft ${claimed.id}: tasdiq — ${this.transport.describe(error)}`,
      );
      await this.backToPreview(ctx, claimed, CASHIER_UNKNOWN_TEXT, {
        unknown: true,
      }).catch(() => undefined);
    }
  }

  private async runConfirm(
    ctx: BotContext,
    draft: TelegramCashierDraft,
  ): Promise<void> {
    const telegramId = ctx.fromId ?? ctx.chatId;
    const p = this.proposalOf(draft);
    const parse = this.parseOf(draft);
    const result = { ...this.resultOf(draft) };
    let receiptId: string | null = null;
    const kind = receiptKindFor(p);
    // Chek faqat sozlama majburiy qilganda yuklanadi: o'chiq bo'lsa finance
    // `POST /finance/receipts` ni o'zi rad etadi (RECEIPT_DISABLED).
    if (
      kind &&
      receiptRequired(p, parse.receipt_settings) &&
      draft.input?.file?.file_id
    ) {
      if (draft.receipt_id && result.receipt_kind === kind) {
        receiptId = String(draft.receipt_id);
      } else {
        const uploaded = await this.uploadReceipt(telegramId, draft, kind);
        if ('error' in uploaded) {
          await this.backToPreview(ctx, draft, uploaded.error, {});
          return;
        }
        receiptId = uploaded.receiptId;
        result.receipt_kind = kind;
        await this.drafts.update(
          { id: draft.id },
          { receipt_id: receiptId, result: result as never },
        );
        draft.receipt_id = receiptId;
        draft.result = result;
      }
    }
    const request = buildOperationRequest(p, receiptId);
    const amount = effectiveAmount(p);
    if (!request || amount === null) {
      await this.backToPreview(ctx, draft, CASHIER_MISSING_TEXT, {});
      return;
    }
    const attempt = Math.max(0, Math.trunc(Number(result.attempt) || 0));
    let res: { status: number; body: unknown };
    try {
      res = await this.gateway.request(
        telegramId,
        request.method,
        request.path,
        request.body,
        {
          timeoutMs: OPERATION_TIMEOUT_MS,
          idempotencyKey: `tgc:${draft.id}:${attempt}`,
        },
      );
    } catch (error) {
      // Parol talabi — guard so'rovni ishlovchidan OLDIN to'xtatdi: yozilmagan.
      if (error instanceof BotPasswordChangeRequiredError) {
        await this.backToPreview(ctx, draft, BOT_PASSWORD_CHANGE_TEXT, {});
        return;
      }
      this.logger.warn(
        `cashier draft ${draft.id}: ${request.path} — ${error instanceof Error ? error.message : 'error'}`,
      );
      await this.backToPreview(ctx, draft, CASHIER_UNKNOWN_TEXT, {
        unknown: true,
      });
      return;
    }
    const body = res.body as {
      code?: unknown;
      data?: Record<string, unknown>;
    } | null;
    if (res.status >= 200 && res.status < 300) {
      const done: CashierResult = {
        ...result,
        unknown: false,
        done_at: new Date().toISOString(),
        amount,
        idempotent: body?.data?.idempotent === true,
      };
      const finished = await this.drafts.update(
        { id: draft.id, status: 'confirming' },
        {
          status: 'done',
          result: done as never,
          error: null,
          updated_at: new Date(),
        },
      );
      if (!finished?.affected) {
        this.logger.warn(
          `cashier draft ${draft.id}: done yozilmadi (qoralama confirming emas)`,
        );
      }
      draft.status = 'done';
      await this.show(
        ctx,
        draft,
        renderDone({
          proposal: p,
          parse,
          amount,
          receiptAttached: Boolean(receiptId),
          doneAt: new Date(),
          salaryBalance:
            typeof body?.data?.balance_after === 'number'
              ? body.data.balance_after
              : null,
        }),
        [],
        'HTML',
      );
      await this.alertIfSuspicious(draft, p, parse, amount);
      return;
    }
    const code = str(body?.code);
    const unknown =
      res.status >= 500 ||
      res.status === 408 ||
      (res.status === 409 && code === IDEMPOTENCY_ERROR_CODES.IN_PROGRESS) ||
      (res.status === 422 && code === IDEMPOTENCY_ERROR_CODES.KEY_MISMATCH);
    if (unknown) {
      await this.backToPreview(ctx, draft, CASHIER_UNKNOWN_TEXT, {
        unknown: true,
      });
      return;
    }
    // Aniq rad (smena yopiq, mablag' yetmaydi, chek majburiy…) — hech narsa
    // yozilmagan: keyingi urinish YANGI kalit bilan (tuzatilgan qiymatlar).
    // Maosh kategoriyasi (ro'yxatda belgisiz eski qoralama) — aniq yo'l-yo'riq.
    const message = serverMessage(body);
    await this.backToPreview(
      ctx,
      draft,
      isSalaryRejection(message)
        ? CASHIER_SALARY_TEXT
        : `❌ ${message || 'Server qabul qilmadi'} — tuzatib qayta tasdiqlang.`,
      { attempt: attempt + 1, unknown: false },
    );
  }

  private async uploadReceipt(
    telegramId: string,
    draft: TelegramCashierDraft,
    kind: string,
  ): Promise<{ receiptId: string } | { error: string }> {
    const file = draft.input?.file;
    try {
      const downloaded = await this.transport.downloadFile(
        String(file?.file_id),
        CASHIER_IMAGE_MAX_BYTES,
      );
      const mime = this.mimeOf(file?.mime, downloaded.file_path);
      const form = new FormData();
      form.append('kind', kind);
      form.append(
        'photo',
        new Blob([new Uint8Array(downloaded.buffer)], { type: mime }),
        this.fileNameOf(mime),
      );
      const res = await this.gateway.request(
        telegramId,
        'POST',
        '/finance/receipts',
        form,
        { timeoutMs: RECEIPT_TIMEOUT_MS },
      );
      const id = str(
        (res.body as { data?: { receipt_id?: unknown } } | null)?.data
          ?.receipt_id,
      );
      if (res.status >= 400 || !id) {
        return {
          error: `❌ Chek yuklanmadi: ${serverMessage(res.body) || `server ${res.status}`} — kassaga hech narsa yozilmadi.`,
        };
      }
      return { receiptId: id };
    } catch (error) {
      if (error instanceof BotPasswordChangeRequiredError) {
        return { error: BOT_PASSWORD_CHANGE_TEXT };
      }
      this.logger.warn(
        `cashier draft ${draft.id}: chek — ${this.transport.describe(error)}`,
      );
      return {
        error:
          "⚠️ Chekni yuklab bo'lmadi — kassaga hech narsa yozilmadi, qayta tasdiqlang.",
      };
    }
  }

  /** confirming → preview (natija bilan); `unknown` — tuzatish yopiladi. */
  private async backToPreview(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    notice: string,
    patch: CashierResult,
  ): Promise<void> {
    const result = { ...this.resultOf(draft), ...patch };
    const res = await this.drafts.update(
      { id: draft.id, status: 'confirming' },
      {
        status: 'preview',
        result: result as never,
        error: notice.slice(0, 300),
        updated_at: new Date(),
      },
    );
    if (!res?.affected) return;
    draft.status = 'preview';
    draft.result = result;
    await this.showPreview(ctx, draft, notice);
  }

  /** Shubhali holat (ega qarori 3) — superadminlarga ilova + Telegram xabari. */
  private async alertIfSuspicious(
    draft: TelegramCashierDraft,
    p: CashierProposal,
    parse: CashierParse,
    amount: number,
  ): Promise<void> {
    const reasons = suspicionReasons({
      proposal: p,
      parse,
      amount,
      alertAmount: this.alertAmount,
      now: new Date(),
    });
    if (!reasons.length || !this.moduleRef) return;
    try {
      const inbox = this.moduleRef.get(NotificationInboxService, {
        strict: false,
      });
      const type = COUNTERPARTY_TYPE[p.operation];
      const who =
        type && p.counterparty
          ? ` · ${COUNTERPARTY_LABELS[type]}: ${p.counterparty.title}`
          : '';
      await inbox.dispatch({
        type: 'finance.bot_cashier_alert',
        title: 'Bot kassir: shubhali amal',
        body: `Admin #${draft.actor_user_id} Telegram bot orqali: ${OPERATION_LABELS[p.operation].replace(/^\S+\s/, '')} — ${formatSum(amount)} so'm${who}. Izoh: ${buildComment(p)}. Sabab: ${reasons.join('; ')}.`,
        roles: ['superadmin'],
        group_key: `bot_cashier:${draft.id}`,
        data: {
          draft_id: draft.id,
          actor_user_id: String(draft.actor_user_id),
          operation: p.operation,
          amount,
          receipt_id: draft.receipt_id ? String(draft.receipt_id) : null,
          reasons,
        },
      });
    } catch (error) {
      this.logger.warn(
        `cashier draft ${draft.id}: superadmin xabari yuborilmadi — ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // ───────────────────────── bekor / holat ─────────────────────────

  async cancel(ctx: BotContext, draftId: string): Promise<void> {
    const before = /^[0-9a-f-]{36}$/i.test(draftId)
      ? await this.drafts.findOne({ where: { id: draftId } })
      : null;
    const draft = await this.claim(draftId, ['preview', 'failed'], 'cancelled');
    if (!draft) {
      await this.explainState(ctx, draftId);
      return;
    }
    await this.clearInput(ctx);
    const wasUnknown = before ? this.locked(before) : false;
    const text = wasUnknown
      ? CASHIER_CLOSED_UNKNOWN_TEXT
      : CASHIER_CANCELLED_TEXT;
    // (ega 2026-12-17) Bekor qilingan karta — kulrang sarlavha bilan (tarixda
    // nima bekor bo'lgani ko'rinadi).
    const banner = cancelledBanner(
      draft.proposal ? this.proposalOf(draft) : null,
    );
    await this.show(
      ctx,
      draft,
      banner ? `${banner}\n${esc(text)}` : text,
      [],
      banner ? 'HTML' : undefined,
    );
  }

  /**
   * (2026-12-17) Admin yuborilgan xabarini TAHRIRLADI — karta eski matn
   * bo'yicha qolgan (xodim «tuzatdim» deb o'ylamasin). Kassir xabari
   * bo'lmasa — jim.
   */
  async handleEdited(ctx: BotContext, messageId: number): Promise<void> {
    if (!Number.isInteger(messageId) || messageId <= 0) return;
    const rows = rowsOf<{ status: TelegramCashierDraftStatus }>(
      await this.drafts.query(
        `SELECT "status" FROM "notification_schema"."telegram_cashier_drafts"
          WHERE "chat_id" = $1 AND "input"->>'message_id' = $2
            AND "expires_at" > now()`,
        [ctx.chatId, String(messageId)],
      ),
    );
    if (!rows.length) return;
    const has = (...statuses: TelegramCashierDraftStatus[]) =>
      rows.some((row) => statuses.includes(row.status));
    // Yozilgan (yoki yozilayotgan) — tahrir hisobga olinmaydi; ochiq karta —
    // «Tuzatish»; bekor / yiqilgan — yangi xabar.
    const text = has('done', 'confirming')
      ? CASHIER_EDIT_DONE_TEXT
      : has('preview', 'parsing')
        ? CASHIER_EDIT_OPEN_TEXT
        : CASHIER_EDIT_CLOSED_TEXT;
    await ctx.reply(text, { reply_to_message_id: messageId });
  }

  private async explainState(
    ctx: BotContext,
    draftId: string,
    known?: TelegramCashierDraft | null,
  ): Promise<void> {
    const draft =
      known !== undefined
        ? known
        : /^[0-9a-f-]{36}$/i.test(draftId)
          ? await this.drafts.findOne({ where: { id: draftId } })
          : null;
    if (!draft || new Date(draft.expires_at).getTime() <= Date.now()) {
      await ctx.reply(CASHIER_EXPIRED_TEXT);
      return;
    }
    const text: Partial<Record<TelegramCashierDraftStatus, string>> = {
      parsing: CASHIER_WORKING_TEXT,
      confirming: CASHIER_CONFIRMING_TEXT,
      done: CASHIER_ALREADY_DONE_TEXT,
      cancelled: CASHIER_CLOSED_TEXT,
    };
    await ctx.reply(text[draft.status] ?? CASHIER_EXPIRED_TEXT);
  }

  // ───────────────────────── yordamchilar ─────────────────────────

  private async claim(
    draftId: string,
    from: TelegramCashierDraftStatus[],
    to: TelegramCashierDraftStatus,
  ): Promise<TelegramCashierDraft | null> {
    if (!/^[0-9a-f-]{36}$/i.test(draftId)) return null;
    const rows = rowsOf<TelegramCashierDraft>(
      await this.drafts.query(
        `UPDATE "notification_schema"."telegram_cashier_drafts"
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
   * Ishchi natijasi — faqat da'vo tokeni hali SHU ish bo'lsa (qotgan deb
   * tiklangan / qayta urinilgan qoralamaning kech natijasi tashlanadi).
   */
  private async finish(
    draft: TelegramCashierDraft,
    patch: Partial<
      Pick<
        TelegramCashierDraft,
        'status' | 'parse' | 'proposal' | 'result' | 'error'
      >
    >,
  ): Promise<boolean> {
    const res = await this.drafts.update(
      {
        id: draft.id,
        status: 'parsing',
        ...(draft.worker_token ? { worker_token: draft.worker_token } : {}),
      },
      {
        ...patch,
        worker_at: null,
        worker_token: null,
        updated_at: new Date(),
      } as never,
    );
    if (!res?.affected) {
      this.logger.warn(
        `cashier draft ${draft.id}: natija kech keldi — tashlandi`,
      );
      return false;
    }
    draft.worker_token = null;
    if (patch.status) draft.status = patch.status;
    return true;
  }

  private async fail(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    text: string,
    retryable: boolean,
  ): Promise<void> {
    if (
      !(await this.finish(draft, {
        status: retryable ? 'failed' : 'cancelled',
        error: text.slice(0, 300),
      }))
    ) {
      return;
    }
    const rows: InlineKeyboardButton[][] = retryable
      ? [
          [
            await this.button(ctx, draft, '🔁 Qayta urinish', 'retry'),
            await this.button(ctx, draft, '❌ Bekor', 'cancel'),
          ],
        ]
      : [];
    await this.show(ctx, draft, text, rows);
  }

  private async clearInput(ctx: BotContext): Promise<void> {
    if (!ctx.slug) return;
    const session = await this.sessions.load(ctx.chatId, ctx.slug);
    if (!session.state?.cashier_input) return;
    await this.sessions.update(ctx.chatId, ctx.slug, (s) => {
      const state = { ...s.state };
      delete state.cashier_input;
      return { state };
    });
  }

  /** Eski kartaning tugmalari olinadi (yangi karta pastda chiqadi). */
  private async dropCard(
    ctx: BotContext,
    draft: TelegramCashierDraft,
  ): Promise<void> {
    if (!draft.message_id) return;
    await this.transport
      .editMessage(ctx.chatId, String(draft.message_id), {
        reply_markup: { inline_keyboard: [] },
      })
      .catch(() => false);
    draft.message_id = null;
  }

  private async button(
    ctx: BotContext,
    draft: TelegramCashierDraft,
    text: string,
    action: keyof typeof CASHIER_ACTIONS,
    extra: Record<string, unknown> = {},
    style?: InlineKeyboardButton['style'],
  ): Promise<InlineKeyboardButton> {
    return {
      text,
      ...(style ? { style } : {}),
      callback_data: await this.actions.create({
        chatId: ctx.chatId,
        action: CASHIER_ACTIONS[action],
        actorUserId: String(draft.actor_user_id),
        payload: { ...extra, draft_id: draft.id },
        oneShot: false,
      }),
    };
  }

  /** Qoralama xabarini tahrirlaydi (bo'lmasa — yangi xabar), tugmalarni bog'laydi. */
  private async show(
    ctx: BotContext,
    draft: TelegramCashierDraft,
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
      const source = Number(draft.input?.message_id);
      const sent = await ctx.reply(text, {
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(rows.length ? { reply_markup: markup } : {}),
        ...(Number.isInteger(source) && source > 0
          ? { reply_to_message_id: source }
          : {}),
      });
      messageId = sent.result?.message_id ? String(sent.result.message_id) : '';
      if (messageId) {
        draft.message_id = messageId;
        await this.drafts
          .update({ id: draft.id }, { message_id: messageId })
          .catch((error: unknown) =>
            this.logger.warn(
              `cashier draft ${draft.id}: message_id saqlanmadi — ${error instanceof Error ? error.message : String(error)}`,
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
