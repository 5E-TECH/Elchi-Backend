import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource, EntityManager, In } from 'typeorm';
import {
  ActivityLogService,
  businessDayKey,
  Cashbox_type,
  Operation_type,
  PaymentMethod,
  Source_type,
} from '@app/common';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import {
  CASHBOX_CARD_KINDS,
  CashboxCard,
  CashboxCardKind,
} from '../entities/cashbox-card.entity';
import {
  CardMovementType,
  CashboxCardMovement,
} from '../entities/cashbox-card-movement.entity';
import { Shift, ShiftStatus } from '../entities/shift.entity';
// Faqat TUR (runtime import yo'q): `@app/common` ni mock qiladigan unit
// spec'lar (finance-service.service importi orqali) entity modulini
// bilmaydi — jadvalga metadata NOMI bilan murojaat (`discardOpenShiftDrafts`).
import type { ShiftAccountCheck } from '../entities/shift-account-check.entity';
import {
  BRANCH_SHIFT_REQUIRED_MESSAGE,
  SHIFT_REQUIRED_MESSAGE,
  isShiftRequiredFor,
  shiftGateBlockedLogLine,
} from '../shift-gate';
import {
  FinanceRealtimeService,
  type CashboxCardAction,
} from '../realtime/finance-realtime.service';
import { defaultCardShiftFlags } from '../shift-account-check/shift-account-check.rules';

/**
 * 3PE0B03q (UZOQ MUDDAT) — BeePost `cashbox_card` tizimining Elchi porti:
 * kassa ichidagi NOMLI kartalar, karta ledgeri, kartalararo o'tkazma,
 * karta↔naqd konvertatsiya va `Σ(kartalar) == balance_card` moslik nazorati.
 *
 * Zv3MLn0a — kartalar asosiy (MAIN) kassadan tashqari FILIAL (BRANCH)
 * kassalarida ham: invariant HAR KASSA uchun alohida. Kassa doirasi —
 * `branch_id` (berilsa — o'sha filial kassasi, aks holda MAIN); id bo'yicha
 * karta amallarida kassa kartaning o'zidan olinadi, `branch_id` esa menejer
 * doirasi (boshqa filial kartasi → 403).
 *
 * "Asosiy karta" balansi HOSILA: `balance_card − Σ(nomli kartalar)` (entity
 * izohi). Hamma o'zgartiruvchi operatsiya avval KASSA qatorini FOR UPDATE
 * bilan qulflaydi (kassaning boshqa pul harakatlari bilan bitta navbat),
 * keyin kartalarni id tartibida — deadlock yo'q.
 */
export const DEFAULT_CARD_NAME = 'Asosiy karta';
const MAIN_CASHBOX_USER_ID = '0';
const MAX_LEDGER_ROWS = 2000;

const round2 = (value: number) => Math.round(value * 100) / 100;

function conflict(message: string): never {
  throw new RpcException({ statusCode: 409, message });
}

function forbidden(message: string): never {
  throw new RpcException({ statusCode: 403, message });
}

export const CARD_SCOPE_FORBIDDEN_MESSAGE =
  'Bu karta sizning filialingiz kassasiga tegishli emas';
export const CARD_SHIFT_SETTINGS_FORBIDDEN_MESSAGE =
  "Smena sozlamalarini (rasm / AI tekshiruvi) faqat superadmin o'zgartiradi";
export const CARD_AI_NEEDS_PHOTO_MESSAGE =
  'AI tekshiruvi faqat smena yopishda qoldiq rasmi talab qilinganda yoqiladi';
export const CARD_LAST4_MESSAGE =
  "last4 — aniq 4 ta raqam (to'liq karta yoki hisob raqami qabul qilinmaydi)";

/**
 * 63HO6cBU (P0, 2026-11-17) — filial (BRANCH) kassasi naqd/kartaga
 * ajralmaydi: filial kartalari nofaol, yangi karta, Asosiy qilish, faollash,
 * kartalararo o'tkazma va karta↔naqd konvertatsiyasi YO'Q. MAIN — avvalgidek.
 */
export const BRANCH_CARDS_DISABLED_MESSAGE =
  "Filial kassasi naqd va kartaga ajratilmaydi — filialda karta amallari yo'q";

function assertCardsEnabledFor(cashbox: Pick<Cashbox, 'cashbox_type'>): void {
  if (cashbox.cashbox_type === Cashbox_type.BRANCH) {
    throw new BadRequestException(BRANCH_CARDS_DISABLED_MESSAGE);
  }
}

/**
 * Zv3MLn0a — kartalar amalining kassa doirasi: `branch_id` — filial (BRANCH)
 * kassasi (filial kassasining `user_id` si = filial ID), yo'q — MAIN.
 */
export type CardCashboxScope = { branch_id?: string | number | null };

function scopeBranchId(scope?: CardCashboxScope | null): string | null {
  const raw = scope?.branch_id;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const text = scalarText(raw);
  if (!/^\d+$/.test(text) || /^0+$/.test(text)) {
    throw new BadRequestException("branch_id raqamli ID bo'lishi kerak");
  }
  return text;
}

/** Doiradagi kassa qidiruvi (filial yoki MAIN). */
function scopeCashboxWhere(scope?: CardCashboxScope | null) {
  const branchId = scopeBranchId(scope);
  return branchId
    ? { user_id: branchId, cashbox_type: Cashbox_type.BRANCH, isDeleted: false }
    : {
        user_id: MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
        isDeleted: false,
      };
}

/**
 * BE-A — yangi kartaning smena sozlamalari sukuti (chaqiruvchi bermasa):
 * MAIN kassa kartasi — rasm + AI yoqiq, filial kartasi — o'chiq.
 */
function cardShiftDefaultsFor(cashbox: Pick<Cashbox, 'cashbox_type'>) {
  return defaultCardShiftFlags(
    cashbox.cashbox_type === Cashbox_type.MAIN ? 'main' : 'branch',
  );
}

/** Kassa realtime / javob doirasi. */
function cashboxScopeView(cashbox: Cashbox): {
  cashbox_id: string;
  cashbox_type: 'main' | 'branch';
  branch_id: string | null;
} {
  const isBranch = cashbox.cashbox_type === Cashbox_type.BRANCH;
  return {
    cashbox_id: String(cashbox.id),
    cashbox_type: isBranch ? 'branch' : 'main',
    branch_id: isBranch ? String(cashbox.user_id) : null,
  };
}

function toRpcError(error: unknown): never {
  if (error instanceof RpcException) {
    throw error;
  }
  if (error instanceof NotFoundException) {
    throw new RpcException({ statusCode: 404, message: error.message });
  }
  if (error instanceof BadRequestException) {
    throw new RpcException({ statusCode: 400, message: error.message });
  }
  throw new RpcException({
    statusCode: 500,
    message: error instanceof Error ? error.message : 'Internal server error',
  });
}

function successRes(data: unknown, statusCode = 200, message = 'success') {
  return { statusCode, message, data };
}

/** Skalyar qiymat matni (obyekt / massiv — bo'sh satr: RMQ payload ishonchsiz). */
function scalarText(value: unknown): string {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
  ) {
    return String(value).trim();
  }
  return '';
}

/**
 * Raqamli ID — kanonik ko'rinishda (`'02'` → `'2'`). Postgres `'02'` ni
 * `2` deb o'qiydi: xom matn solishtirilsa (`toId === fromId`, takror
 * tekshiruvi) bir qator ikki xil ID bo'lib ko'rinadi (cards1111).
 */
function assertId(value: unknown, field: string): string {
  const text = scalarText(value);
  if (!/^\d+$/.test(text)) {
    throw new BadRequestException(`${field} raqamli ID bo'lishi kerak`);
  }
  return BigInt(text).toString();
}

function assertAmount(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new BadRequestException("amount 0 dan katta bo'lishi kerak");
  }
  if (Math.abs(Math.round(amount * 100) - amount * 100) > 1e-6) {
    throw new BadRequestException("amount ko'pi bilan 2 xonali kasr");
  }
  return amount;
}

function normalizeName(value: unknown): string {
  const name = scalarText(value).replace(/\s+/g, ' ');
  if (!name) {
    throw new BadRequestException('Karta nomi majburiy');
  }
  if (name.length > 100) {
    throw new BadRequestException('Karta nomi 100 belgidan oshmasin');
  }
  return name;
}

/** Ixtiyoriy matn: `undefined` — yuborilmagan, `null`/'' — tozalash. */
function optionalText(
  value: unknown,
  field: string,
  max: number,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new BadRequestException(`${field} matn bo'lishi kerak`);
  }
  const text = value.trim().replace(/\s+/g, ' ');
  if (!text) {
    return null;
  }
  if (text.length > max) {
    throw new BadRequestException(`${field} ${max} belgidan oshmasin`);
  }
  return text;
}

/** Zv3MLn0a — FAQAT oxirgi 4 raqam; uzunroq (to'liq PAN) → 400. */
function optionalLast4(value: unknown): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || value === '') {
    return null;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d{4}$/.test(text)) {
    throw new BadRequestException(CARD_LAST4_MESSAGE);
  }
  return text;
}

function optionalKind(value: unknown): CashboxCardKind | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null || value === '') {
    return null;
  }
  if (typeof value !== 'string' || !CASHBOX_CARD_KINDS.includes(value)) {
    throw new BadRequestException(
      `kind faqat ${CASHBOX_CARD_KINDS.join(' | ')}`,
    );
  }
  return value as CashboxCardKind;
}

function optionalBool(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new BadRequestException(`${field} true/false bo'lishi kerak`);
  }
  return value;
}

/** Zv3MLn0a — karta tafsilotlari (yaratish / tahrirlash). */
export type CardDetailsInput = {
  kind?: unknown;
  bank_name?: unknown;
  card_network?: unknown;
  last4?: unknown;
  holder_name?: unknown;
  note?: unknown;
  require_photo_on_shift_close?: unknown;
  ai_check_enabled?: unknown;
  /**
   * Gateway faqat SUPERADMIN so'rovida `true` yuboradi: smena sozlamalari
   * (rasm / AI) faqat shunda qabul qilinadi (ADMIN — 403).
   */
  allow_shift_settings?: boolean;
};

type CardDetailsPatch = Partial<
  Pick<
    CashboxCard,
    | 'kind'
    | 'bank_name'
    | 'card_network'
    | 'last4'
    | 'holder_name'
    | 'note'
    | 'require_photo_on_shift_close'
    | 'ai_check_enabled'
  >
>;

/**
 * Tafsilotlarni tekshiradi va `existing` ustiga qo'llanadigan patch qaytaradi.
 * Smena sozlamalari: faqat `allow_shift_settings` bilan (aks holda 403); AI
 * faqat rasm talab qilinganda (400); rasm o'chirilsa AI ham o'chadi.
 */
function readCardDetails(
  input: CardDetailsInput | undefined,
  existing?: Pick<
    CashboxCard,
    'require_photo_on_shift_close' | 'ai_check_enabled'
  >,
): CardDetailsPatch {
  const patch: CardDetailsPatch = {};
  const kind = optionalKind(input?.kind);
  if (kind !== undefined) patch.kind = kind;
  const bank = optionalText(input?.bank_name, 'bank_name', 100);
  if (bank !== undefined) patch.bank_name = bank;
  const network = optionalText(input?.card_network, 'card_network', 30);
  if (network !== undefined) patch.card_network = network;
  const last4 = optionalLast4(input?.last4);
  if (last4 !== undefined) patch.last4 = last4;
  const holder = optionalText(input?.holder_name, 'holder_name', 150);
  if (holder !== undefined) patch.holder_name = holder;
  const note = optionalText(input?.note, 'note', 500);
  if (note !== undefined) patch.note = note;

  const photo = optionalBool(
    input?.require_photo_on_shift_close,
    'require_photo_on_shift_close',
  );
  const ai = optionalBool(input?.ai_check_enabled, 'ai_check_enabled');
  if (photo === undefined && ai === undefined) {
    return patch;
  }
  if (input?.allow_shift_settings !== true) {
    forbidden(CARD_SHIFT_SETTINGS_FORBIDDEN_MESSAGE);
  }
  const nextPhoto = photo ?? existing?.require_photo_on_shift_close ?? false;
  // Rasm o'chirilsa (AI aniq yuborilmagan) — AI ham o'chadi.
  const nextAi =
    ai ?? (nextPhoto ? (existing?.ai_check_enabled ?? false) : false);
  if (nextAi && !nextPhoto) {
    throw new BadRequestException(CARD_AI_NEEDS_PHOTO_MESSAGE);
  }
  patch.require_photo_on_shift_close = nextPhoto;
  patch.ai_check_enabled = nextAi;
  return patch;
}

/** cards1111 — o'chirilayotgan karta qoldig'i qayerga o'tadi. */
export type CardDeleteMoveTo = 'card' | 'cash';

/** `move_to`: yo'q / bo'sh — `null`; faqat `card` | `cash` (aks holda 400). */
function readMoveTo(value: unknown): CardDeleteMoveTo | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  if (value !== 'card' && value !== 'cash') {
    throw new BadRequestException("move_to faqat 'card' yoki 'cash'");
  }
  return value;
}

function requireComment(value: unknown, what: string): string {
  const comment = scalarText(value);
  if (!comment) {
    throw new BadRequestException(`${what} uchun izoh (sabab) majburiy`);
  }
  return comment;
}

/** Kassaning nomli (Asosiy bo'lmagan) kartalari balansi yig'indisi. */
export async function sumNamedCardBalances(
  manager: EntityManager,
  cashboxId: string,
): Promise<number> {
  const raw = await manager
    .createQueryBuilder(CashboxCard, 'c')
    .select('COALESCE(SUM(c.balance), 0)', 'total')
    .where('c.cashbox_id = :cashboxId', { cashboxId: String(cashboxId) })
    .andWhere('c.is_default = false')
    .andWhere('c.is_deleted = false')
    .getRawOne<{ total: string | number | null }>();
  return round2(Number(raw?.total ?? 0));
}

/**
 * 3PE0B03q / Zv3MLn0a — MAIN yoki FILIAL (BRANCH) kassadagi CLICK
 * kirim/chiqimni tanlangan kartaga bog'lash. Chaqiruvchi kassa qatorini
 * ALLAQACHON qulflagan va `balance_card` ni shu operatsiya bo'yicha
 * O'ZGARTIRIB bo'lgan bo'lishi kerak (shu tranzaksiyada).
 *
 *   • `card_id` yo'q — Asosiy karta (avvalgi xatti-harakat, `null`);
 *   • 63HO6cBU: FILIAL (BRANCH) kassasi — `card_id` jimgina e'tiborsiz
 *     (`null`, 400 emas); faqat MAIN kassa (kuryer / market — 400) va
 *     `click` usuli (naqd / click_to_market — 400);
 *   • karta SHU kassaniki bo'lishi shart: boshqa kassa (masalan boshqa
 *     filial) kartasi — 403, mavjud emas — 404;
 *   • nomli karta: chiqimda kartada yetarli mablag' (aks holda 400), balans
 *     ± summa; Asosiy karta ANIQ tanlansa — chiqimdan keyingi hosila balans
 *     manfiy bo'lmasin.
 *
 * Qaytaradi: tarix qatoriga yoziladigan `card_id` (Asosiy karta — `null`).
 */
export async function applyCashboxCardSelection(
  manager: EntityManager,
  cashbox: Cashbox,
  input: {
    card_id?: string | null;
    operation: Operation_type;
    amount: number;
    payment_method: PaymentMethod;
    /**
     * (2026-11-11) Filial «Kassa qarzga ishlaydi»: ANIQ tanlangan Asosiy karta
     * (hosila balans) chiqimda manfiyga tushishi mumkin. Nomli karta — doim
     * qat'iy.
     */
    allow_negative_default?: boolean;
  },
): Promise<string | null> {
  if (input.card_id === undefined || input.card_id === null) {
    return null;
  }
  // 63HO6cBU (P0) — filial kassasi naqd/kartaga ajralmaydi (bitta jami):
  // filial kartalari ishlatilmaydi. Eski FE yuborgan `card_id` /
  // `branch_card_id` jimgina e'tiborsiz qoladi (400/500 emas).
  if (cashbox.cashbox_type === Cashbox_type.BRANCH) {
    return null;
  }
  const cardId = assertId(input.card_id, 'card_id');
  if (cashbox.cashbox_type !== Cashbox_type.MAIN) {
    throw new BadRequestException(
      'card_id faqat asosiy (MAIN) yoki filial (BRANCH) kassa operatsiyasida beriladi',
    );
  }
  if (input.payment_method !== PaymentMethod.CLICK) {
    throw new BadRequestException(
      "card_id faqat karta (click) to'lovida beriladi",
    );
  }
  const card = await manager.findOne(CashboxCard, {
    where: { id: cardId, isDeleted: false },
    lock: { mode: 'pessimistic_write' },
  });
  if (!card) {
    throw new NotFoundException('Karta topilmadi');
  }
  if (String(card.cashbox_id) !== String(cashbox.id)) {
    forbidden('Bu karta asosiy kassaga tegishli emas');
  }
  if (!card.is_active && !card.is_default) {
    throw new BadRequestException(
      `"${card.name}" kartasi arxivlangan — operatsiya uchun faol karta tanlang`,
    );
  }
  const amount = Number(input.amount);
  if (card.is_default) {
    if (
      input.operation === Operation_type.EXPENSE &&
      !input.allow_negative_default
    ) {
      const named = await sumNamedCardBalances(manager, String(cashbox.id));
      const after = round2(Number(cashbox.balance_card) - named);
      if (after < 0) {
        throw new BadRequestException(
          `"${card.name}" kartasida yetarli mablag' yo'q! Mavjud: ${round2(
            after + amount,
          )} so'm, so'ralgan: ${amount} so'm`,
        );
      }
    }
    return null;
  }
  const sign = input.operation === Operation_type.INCOME ? 1 : -1;
  if (sign < 0 && Number(card.balance) < amount) {
    throw new BadRequestException(
      `"${card.name}" kartasida yetarli mablag' yo'q! Mavjud: ${Number(
        card.balance,
      )} so'm, so'ralgan: ${amount} so'm`,
    );
  }
  card.balance = round2(Number(card.balance) + sign * amount);
  await manager.save(CashboxCard, card);
  return String(card.id);
}

/** @deprecated Zv3MLn0a — `applyCashboxCardSelection` (MAIN + BRANCH). */
export const applyMainCardSelection = applyCashboxCardSelection;

type CardView = {
  id: string;
  cashbox_id: string;
  name: string;
  balance: number;
  is_default: boolean;
  is_active: boolean;
  sort_order: number;
  kind: CashboxCardKind | null;
  bank_name: string | null;
  card_network: string | null;
  last4: string | null;
  holder_name: string | null;
  note: string | null;
  require_photo_on_shift_close: boolean;
  ai_check_enabled: boolean;
  created_at: Date;
};

type LedgerRow = {
  kind:
    | 'income'
    | 'expense'
    | 'transfer_in'
    | 'transfer_out'
    | 'cash_to_card'
    | 'card_to_cash';
  source: 'history' | 'movement';
  id: string;
  created_at: Date;
  amount: number;
  delta: number;
  balance_after: number;
  comment: string | null;
  created_by: string | null;
  counterparty_card_id: string | null;
  source_type?: string | null;
  payment_method?: string | null;
  /**
   * 2026-12-19 (ko'chirma tafsiloti) — tarix qatorining xom manbasi: gateway
   * `source_user_id` dan kontragent nomini (market/kuryer yoki filial),
   * FE `source_id` dan buyurtma raqamini, `reverses_history_id` dan
   * «#id qaytarildi» ni chiqaradi. Harakat qatorlarida yo'q.
   */
  source_id?: string | null;
  source_user_id?: string | null;
  /**
   * `source_user_id` kimniki: `user` — kuryer/market yoki maosh olgan xodim
   * (identity), `branch` —
   * FILIAL id si (`branch_to_main` va uni qaytargan teskari qator). Filial
   * id sini identity'dan so'rash raqami mos kelgan BEGONA odam ismini
   * chiqarardi (`enrichHistoryWithUsers` bilan bir xil qoida).
   */
  source_party?: 'user' | 'branch' | null;
  expense_category_name?: string | null;
  reverses_history_id?: string | null;
  /** Qator tushgan ish kuni (`YYYY-MM-DD`, «Kun almashish vaqti» bo'yicha). */
  day_key: string;
};

/** Ko'chirmadagi bitta ish kunining jami (oraliq ichida, sahifadan qat'i nazar). */
type LedgerDayTotal = {
  total_in: number;
  total_out: number;
  net: number;
  count: number;
};

@Injectable()
export class CashboxCardService {
  private readonly logger = new Logger(CashboxCardService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly activityLog: ActivityLogService,
    // (rWdLuoP3) Karta o'zgarishi → realtime `finance.cashbox.card_changed`
    // (outbox, shu tranzaksiyada). Ixtiyoriy: eski spec'lar usiz quradi.
    @Optional() private readonly realtime?: FinanceRealtimeService,
  ) {}

  // ───────────────────────── yordamchilar ─────────────────────────

  /**
   * Zv3MLn0a — doiradagi kassa (FOR UPDATE / SHARE): `branch_id` — filial
   * (BRANCH) kassasi, yo'q — MAIN. Filial kassasi yo'q bo'lsa 404 (karta
   * amali kassa yaratmaydi).
   */
  private async lockScopeCashbox(
    manager: EntityManager,
    scope: CardCashboxScope | undefined,
    mode: 'pessimistic_write' | 'pessimistic_read' = 'pessimistic_write',
  ): Promise<Cashbox> {
    const branchId = scopeBranchId(scope);
    const cashbox = await manager.findOne(Cashbox, {
      where: scopeCashboxWhere(scope),
      lock: { mode },
    });
    if (!cashbox) {
      throw new NotFoundException(
        branchId ? 'Filial kassasi topilmadi' : 'Asosiy kassa topilmadi',
      );
    }
    return cashbox;
  }

  /**
   * Menejer doirasi: `scope.branch_id` berilgan bo'lsa kassa AYNAN o'sha
   * filial kassasi bo'lishi shart (aks holda 403). Kartalar faqat MAIN /
   * BRANCH kassada.
   */
  private assertCashboxInScope(
    cashbox: Cashbox,
    scope: CardCashboxScope | undefined,
  ): void {
    const branchId = scopeBranchId(scope);
    if (
      branchId &&
      (cashbox.cashbox_type !== Cashbox_type.BRANCH ||
        String(cashbox.user_id) !== branchId)
    ) {
      forbidden(CARD_SCOPE_FORBIDDEN_MESSAGE);
    }
    if (
      cashbox.cashbox_type !== Cashbox_type.MAIN &&
      cashbox.cashbox_type !== Cashbox_type.BRANCH
    ) {
      throw new NotFoundException('Karta topilmadi');
    }
  }

  /** Karta va uning kassasi (qulfsiz) — o'qish yo'llari uchun. */
  private async findCardWithCashbox(
    manager: EntityManager,
    cardId: string,
    scope: CardCashboxScope | undefined,
  ): Promise<{ card: CashboxCard; cashbox: Cashbox }> {
    const card = await manager.findOne(CashboxCard, {
      where: { id: cardId, isDeleted: false },
    });
    if (!card) {
      throw new NotFoundException('Karta topilmadi');
    }
    const cashbox = await manager.findOne(Cashbox, {
      where: { id: String(card.cashbox_id), isDeleted: false },
    });
    if (!cashbox) {
      throw new NotFoundException('Karta kassasi topilmadi');
    }
    this.assertCashboxInScope(cashbox, scope);
    return { card, cashbox };
  }

  /**
   * Asosiy karta qatori (bo'lmasa yaratiladi). MAIN kassa qulfi ostida
   * chaqiriladi; `ON CONFLICT DO NOTHING` — partial unique indeks bilan
   * ikkinchi himoya.
   */
  private async ensureDefaultCard(
    manager: EntityManager,
    cashbox: Cashbox,
  ): Promise<CashboxCard> {
    const cashboxId = String(cashbox.id);
    const existing = await manager.findOne(CashboxCard, {
      where: { cashbox_id: cashboxId, is_default: true, isDeleted: false },
    });
    if (existing) {
      return existing;
    }
    await manager
      .createQueryBuilder()
      .insert()
      .into(CashboxCard)
      .values({
        cashbox_id: cashboxId,
        name: DEFAULT_CARD_NAME,
        balance: 0,
        is_default: true,
        is_active: true,
        sort_order: 0,
        // BE-A: MAIN Asosiy kartasi ham rasm + AI bilan (filial — o'chiq).
        ...cardShiftDefaultsFor(cashbox),
      })
      .orIgnore()
      .execute();
    const created = await manager.findOne(CashboxCard, {
      where: { cashbox_id: cashboxId, is_default: true, isDeleted: false },
    });
    if (!created) {
      throw new Error('Asosiy karta yaratilmadi');
    }
    return created;
  }

  private async defaultBalance(
    manager: EntityManager,
    cashbox: Cashbox,
  ): Promise<number> {
    const named = await sumNamedCardBalances(manager, String(cashbox.id));
    return round2(Number(cashbox.balance_card) - named);
  }

  private async lockCard(
    manager: EntityManager,
    cashboxId: string,
    cardId: string,
  ): Promise<CashboxCard> {
    const card = await manager.findOne(CashboxCard, {
      where: { id: cardId, cashbox_id: cashboxId, isDeleted: false },
      lock: { mode: 'pessimistic_write' },
    });
    if (!card) {
      throw new NotFoundException('Karta topilmadi');
    }
    return card;
  }

  private assertUsable(card: CashboxCard) {
    if (!card.is_active && !card.is_default) {
      throw new BadRequestException(
        `"${card.name}" kartasi arxivlangan — operatsiya uchun faol karta tanlang`,
      );
    }
  }

  private view(card: CashboxCard, balance?: number): CardView {
    return {
      id: String(card.id),
      cashbox_id: String(card.cashbox_id),
      name: card.name,
      balance: round2(balance ?? Number(card.balance)),
      is_default: card.is_default,
      is_active: card.is_active,
      sort_order: Number(card.sort_order ?? 0),
      kind: card.kind ?? null,
      bank_name: card.bank_name ?? null,
      card_network: card.card_network ?? null,
      last4: card.last4 ?? null,
      holder_name: card.holder_name ?? null,
      note: card.note ?? null,
      require_photo_on_shift_close: card.require_photo_on_shift_close === true,
      ai_check_enabled: card.ai_check_enabled === true,
      created_at: card.createdAt,
    };
  }

  private async findDuplicateName(
    manager: EntityManager,
    cashboxId: string,
    name: string,
    exceptId?: string,
  ): Promise<boolean> {
    const qb = manager
      .createQueryBuilder(CashboxCard, 'c')
      .where('c.cashbox_id = :cashboxId', { cashboxId })
      .andWhere('c.is_deleted = false')
      .andWhere('lower(c.name) = lower(:name)', { name });
    if (exceptId) {
      qb.andWhere('c.id <> :exceptId', { exceptId });
    }
    return (await qb.getCount()) > 0;
  }

  /** Takroriy so'rov — shu kalit bilan yozilgan harakat (MAIN qulfi ostida). */
  private async findMovementByToken(
    manager: EntityManager,
    cashboxId: string,
    token: string,
  ): Promise<CashboxCardMovement | null> {
    if (!token) {
      return null;
    }
    return manager.findOne(CashboxCardMovement, {
      where: { cashbox_id: cashboxId, dedup_epoch: token },
    });
  }

  /**
   * (QTCUUgjA) BeePost'da kartalararo o'tkazma va konvertatsiya ham
   * `requireOpenShift()` ostida. Darvoza (`FINANCE_REQUIRE_OPEN_SHIFT`)
   * yoqilgan bo'lsa SHU kassada ochiq smena shart (MAIN — `main`/`all`,
   * Zv3MLn0a: filial kassasi — `all`); smena FOR SHARE — `closeShift`
   * jarayondagi harakatni kutadi.
   */
  private async requireCashboxShift(
    manager: EntityManager,
    cashbox: Cashbox,
  ): Promise<void> {
    const isMain = cashbox.cashbox_type === Cashbox_type.MAIN;
    if (!isShiftRequiredFor(cashbox.cashbox_type)) {
      return;
    }
    const ownerId = isMain ? MAIN_CASHBOX_USER_ID : String(cashbox.user_id);
    const shift = await manager.findOne(Shift, {
      where: {
        cashbox_user_id: ownerId,
        status: ShiftStatus.OPEN,
        isDeleted: false,
      },
      lock: { mode: 'pessimistic_read' },
    });
    if (!shift) {
      // (32Sw3DfC) Kuzatuv — rad etilgan amallar soni (`shift_gate_blocked`).
      this.logger.warn(
        shiftGateBlockedLogLine(
          isMain ? 'SHIFT_REQUIRED' : 'BRANCH_SHIFT_REQUIRED',
          { cashbox_type: cashbox.cashbox_type, user_id: ownerId },
        ),
      );
      throw new BadRequestException(
        isMain ? SHIFT_REQUIRED_MESSAGE : BRANCH_SHIFT_REQUIRED_MESSAGE,
      );
    }
  }

  /** Doiradagi kassa qulfi ostida tranzaksiya (ro'yxat, yaratish). */
  private async withScopeLock<T>(
    scope: CardCashboxScope | undefined,
    work: (manager: EntityManager, cashbox: Cashbox) => Promise<T>,
    mode: 'pessimistic_write' | 'pessimistic_read' = 'pessimistic_write',
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      const cashbox = await this.lockScopeCashbox(manager, scope, mode);
      return work(manager, cashbox);
    });
  }

  /**
   * Id bo'yicha karta amali: kassa KARTANING o'zidan olinadi va FOR UPDATE
   * bilan qulflanadi (kartaning `cashbox_id` si o'zgarmaydi), keyin menejer
   * doirasi tekshiriladi.
   *
   * cards1111 — `includeDeleted`: o'chirilgan karta ham kassani topishga
   * yaraydi (o'chirishning takroriy so'rovi; `work` ichida `lockCard` baribir
   * o'chirilganni 404 qiladi).
   */
  private async withCardCashboxLock<T>(
    cardId: string,
    scope: CardCashboxScope | undefined,
    work: (manager: EntityManager, cashbox: Cashbox) => Promise<T>,
    options?: { includeDeleted?: boolean },
  ): Promise<T> {
    return this.dataSource.transaction(async (manager) => {
      const card = await manager.findOne(CashboxCard, {
        where: options?.includeDeleted
          ? { id: cardId }
          : { id: cardId, isDeleted: false },
      });
      if (!card) {
        throw new NotFoundException('Karta topilmadi');
      }
      const cashbox = await manager.findOne(Cashbox, {
        where: { id: String(card.cashbox_id), isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!cashbox) {
        throw new NotFoundException('Karta kassasi topilmadi');
      }
      this.assertCashboxInScope(cashbox, scope);
      return work(manager, cashbox);
    });
  }

  /** Realtime hodisa: kassa doirasi bilan (filial — menejerga ham). */
  private async emitCardChanged(
    manager: EntityManager,
    cashbox: Cashbox,
    input: {
      action: CashboxCardAction;
      card_ids: Array<string | number>;
      movement_id?: string | number | null;
    },
  ): Promise<void> {
    const scope = cashboxScopeView(cashbox);
    await this.realtime?.cashboxCardChanged(
      {
        ...input,
        cashbox_type: scope.cashbox_type,
        branch_id: scope.branch_id,
      },
      manager,
    );
  }

  /**
   * cards1111 — o'chirilayotgan kartaning OCHIQ smenadagi tasdiqlanmagan
   * qoralamalari (`shift_account_checks`: rasm yuklangan, `confirmed_at IS
   * NULL`) soft-delete qilinadi: yopish formasi, avto-yopish
   * (`recordAtAutoClose` — qoralama kartalarini o'chirilganlik filtrisiz
   * o'qiydi) va smena hisoboti (`listForShift`) o'chirilgan kartani
   * «tasdiqlanmagan» qilib ko'rsatmasin. Yopilgan smena qatorlari — tarix,
   * tegilmaydi. Qoralama faqat kartaning o'z kassasi smenasida bo'ladi
   * (`attachPhoto` doira tekshiruvi). Qaytaradi: o'chirilgan qoralamalar soni.
   */
  private async discardOpenShiftDrafts(
    manager: EntityManager,
    cardId: string,
  ): Promise<number> {
    const open = await manager.find(Shift, {
      where: { status: ShiftStatus.OPEN, isDeleted: false },
      select: { id: true },
    });
    if (!open.length) {
      return 0;
    }
    const result = await manager
      .createQueryBuilder()
      .update<ShiftAccountCheck>('ShiftAccountCheck')
      .set({ isDeleted: true })
      .where('cashbox_card_id = :cardId', { cardId })
      .andWhere('shift_id IN (:...shiftIds)', {
        shiftIds: open.map((shift) => String(shift.id)),
      })
      .andWhere('confirmed_at IS NULL')
      .andWhere('is_deleted = false')
      .execute();
    return result.affected ?? 0;
  }

  /**
   * Zv3MLn0a — `target` ni kassaning Asosiy kartasi qilish (kassa qulfi
   * ostida). Pul HARAKATLANMAYDI, invariant saqlanadi:
   *   • eski Asosiy karta nomli bo'ladi, saqlangan balansi = joriy hosila
   *     balansi (`balance_card − Σ nomli`);
   *   • yangi Asosiy kartaning saqlangan balansi 0, hosilasi = avvalgi
   *     balansi (Σ o'zgarmaydi);
   *   • kartasiz (`card_id IS NULL`) CLICK tarix qatorlari eski Asosiy kartaga
   *     yoziladi — ikkala karta ko'chirmasi ham to'g'ri qoladi.
   * Asosiy karta balansi manfiy bo'lsa (moslik buzilgan) — 400.
   */
  private async swapDefaultCard(
    manager: EntityManager,
    cashbox: Cashbox,
    target: CashboxCard,
  ): Promise<{ previous: CashboxCard; card: CashboxCard }> {
    const cashboxId = String(cashbox.id);
    if (!target.is_active) {
      throw new BadRequestException(
        `"${target.name}" kartasi arxivlangan — avval faollashtiring`,
      );
    }
    const current = await this.ensureDefaultCard(manager, cashbox);
    const previous = await this.lockCard(
      manager,
      cashboxId,
      String(current.id),
    );
    const defaultBalance = await this.defaultBalance(manager, cashbox);
    if (defaultBalance < 0) {
      throw new BadRequestException(
        `"${previous.name}" (Asosiy karta) balansi manfiy (${defaultBalance} so'm) — avval kartalararo o'tkazma bilan moslikni tiklang`,
      );
    }
    await manager
      .createQueryBuilder()
      .update(CashboxHistory)
      .set({ card_id: String(previous.id) })
      .where('cashbox_id = :cashboxId', { cashboxId })
      .andWhere('card_id IS NULL')
      .andWhere('payment_method IN (:...methods)', {
        methods: [PaymentMethod.CLICK, PaymentMethod.CLICK_TO_MARKET],
      })
      .execute();
    previous.is_default = false;
    previous.balance = defaultBalance;
    await manager.save(CashboxCard, previous);
    target.is_default = true;
    target.balance = 0;
    const card = await manager.save(CashboxCard, target);
    return { previous, card };
  }

  // ───────────────────────── o'qish ─────────────────────────

  /**
   * GET /finance/cashbox/cards — kartalar, har birining balansi, moslik
   * nazorati. `total_card` == `balance_card` (Asosiy karta hosila);
   * `in_sync = false` — nomli kartalar yig'indisi `balance_card` dan oshgan
   * (Asosiy karta manfiy: kartasiz CLICK chiqimi nomli kartadagi pulni
   * ishlatgan) — kartalararo o'tkazma bilan tuzatiladi.
   */
  async listCards(
    input?: { include_inactive?: boolean | string } & CardCashboxScope,
  ) {
    try {
      const includeInactive =
        input?.include_inactive === true || input?.include_inactive === 'true';
      return await this.withScopeLock(
        input,
        async (manager, cashbox) => {
          // 63HO6cBU — filial kassasida karta yuritilmaydi: Asosiy karta
          // yaratilmaydi, faqat (nofaol) eski kartalar ro'yxati — balans 0.
          if (cashbox.cashbox_type === Cashbox_type.BRANCH) {
            const archived = includeInactive
              ? await manager.find(CashboxCard, {
                  where: { cashbox_id: String(cashbox.id), isDeleted: false },
                  order: { is_default: 'DESC', sort_order: 'ASC', id: 'ASC' },
                })
              : [];
            return successRes(
              {
                ...cashboxScopeView(cashbox),
                cards: archived.map((card) => this.view(card, 0)),
                balance_card: 0,
                named_total: 0,
                default_balance: 0,
                total_card: 0,
                in_sync: true,
                cards_disabled: true,
              },
              200,
              'Cards',
            );
          }
          const def = await this.ensureDefaultCard(manager, cashbox);
          const cards = await manager.find(CashboxCard, {
            where: {
              cashbox_id: String(cashbox.id),
              isDeleted: false,
              ...(includeInactive ? {} : { is_active: true }),
            },
            order: { is_default: 'DESC', sort_order: 'ASC', id: 'ASC' },
          });
          const named = await sumNamedCardBalances(manager, String(cashbox.id));
          const defaultBalance = round2(Number(cashbox.balance_card) - named);
          const items = cards.map((card) =>
            card.is_default && String(card.id) === String(def.id)
              ? this.view(card, defaultBalance)
              : this.view(card),
          );
          return successRes(
            {
              ...cashboxScopeView(cashbox),
              cards: items,
              balance_card: round2(Number(cashbox.balance_card)),
              named_total: named,
              default_balance: defaultBalance,
              total_card: round2(named + defaultBalance),
              in_sync: defaultBalance >= 0,
            },
            200,
            'Cards',
          );
          // FOR SHARE: o'qish paytida balanslar o'zgarmaydi (izchil hosila),
          // lekin boshqa o'quvchilarni to'smaydi.
        },
        'pessimistic_read',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /** GET /finance/cashbox/cards/movements — ichki harakatlar (eng yangisi tepada). */
  async listMovements(
    input?: {
      card_id?: string;
      page?: number | string;
      limit?: number | string;
    } & CardCashboxScope,
  ) {
    try {
      const page = Math.max(1, Math.floor(Number(input?.page) || 1));
      const limit = Math.min(
        100,
        Math.max(1, Math.floor(Number(input?.limit) || 20)),
      );
      const qb = this.dataSource.manager
        .createQueryBuilder(CashboxCardMovement, 'm')
        .where('m.is_deleted = false')
        .orderBy('m.createdAt', 'DESC')
        .addOrderBy('m.id', 'DESC')
        .skip((page - 1) * limit)
        .take(limit);
      if (input?.card_id) {
        const cardId = assertId(input.card_id, 'card_id');
        // Zv3MLn0a — menejer doirasi: boshqa filial kartasi → 403.
        const { cashbox } = await this.findCardWithCashbox(
          this.dataSource.manager,
          cardId,
          input,
        );
        qb.andWhere('m.cashbox_id = :cashboxId', {
          cashboxId: String(cashbox.id),
        }).andWhere('(m.from_card_id = :cardId OR m.to_card_id = :cardId)', {
          cardId,
        });
      } else {
        // Kassa doirasi: `branch_id` — o'sha filial, yo'q — MAIN.
        const cashbox = await this.dataSource.manager.findOne(Cashbox, {
          where: scopeCashboxWhere(input),
        });
        qb.andWhere('m.cashbox_id = :cashboxId', {
          cashboxId: cashbox ? String(cashbox.id) : '0',
        });
      }
      const [rows, total] = await qb.getManyAndCount();
      const cardIds = [
        ...new Set(
          rows
            .flatMap((r) => [r.from_card_id, r.to_card_id])
            .filter((id): id is string => !!id)
            .map(String),
        ),
      ];
      const cards = cardIds.length
        ? await this.dataSource.manager.find(CashboxCard, {
            where: { id: In(cardIds) },
          })
        : [];
      const nameOf = new Map(cards.map((c) => [String(c.id), c.name]));
      return successRes(
        {
          items: rows.map((r) => ({
            id: String(r.id),
            type: r.type,
            amount: Number(r.amount),
            from_card_id: r.from_card_id,
            from_card_name: r.from_card_id
              ? (nameOf.get(String(r.from_card_id)) ?? null)
              : null,
            to_card_id: r.to_card_id,
            to_card_name: r.to_card_id
              ? (nameOf.get(String(r.to_card_id)) ?? null)
              : null,
            balance_after_from: r.balance_after_from,
            balance_after_to: r.balance_after_to,
            comment: r.comment,
            created_by: r.created_by,
            created_at: r.createdAt,
          })),
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
          },
        },
        200,
        'Card movements',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * GET /finance/cashbox/cards/:id/ledger — karta ko'chirmasi: CLICK
   * kirim/chiqimlar (`cashbox_history`) + ichki harakatlar
   * (`cashbox_card_movements`), har qatordan keyingi balans. Balans JORIY
   * qiymatdan ORQAGA hisoblanadi (Asosiy karta — hosila; migratsiyadan
   * oldingi kartasiz CLICK qatorlari ham Asosiy kartada).
   */
  async getLedger(
    input: {
      id: string;
      from_date?: string;
      to_date?: string;
      page?: number | string;
      limit?: number | string;
      /** Zv3MLn0a — Excel eksporti: oraliqdagi BARCHA qatorlar (sahifasiz). */
      all?: boolean;
    } & CardCashboxScope,
  ) {
    try {
      const cardId = assertId(input?.id, 'id');
      const from = input?.from_date ? new Date(input.from_date) : null;
      const to = input?.to_date ? new Date(input.to_date) : null;
      if (
        (from && Number.isNaN(from.getTime())) ||
        (to && Number.isNaN(to.getTime()))
      ) {
        throw new BadRequestException("from_date / to_date noto'g'ri");
      }
      const page = Math.max(1, Math.floor(Number(input?.page) || 1));
      const limit = Math.min(
        200,
        Math.max(1, Math.floor(Number(input?.limit) || 50)),
      );

      const manager = this.dataSource.manager;
      // Zv3MLn0a — kassa kartaning o'zidan (MAIN yoki filial); menejer
      // doirasi — boshqa filial kartasi 403.
      const { card, cashbox } = await this.findCardWithCashbox(
        manager,
        cardId,
        input,
      );
      const currentBalance = card.is_default
        ? await this.defaultBalance(manager, cashbox)
        : round2(Number(card.balance));

      const historyQb = manager
        .createQueryBuilder(CashboxHistory, 'h')
        .where('h.cashbox_id = :cashboxId', { cashboxId: String(cashbox.id) })
        .andWhere('h.is_deleted = false');
      if (card.is_default) {
        historyQb
          .andWhere('h.payment_method IN (:...methods)', {
            methods: [PaymentMethod.CLICK, PaymentMethod.CLICK_TO_MARKET],
          })
          .andWhere('(h.card_id IS NULL OR h.card_id = :cardId)', { cardId });
      } else {
        historyQb.andWhere('h.card_id = :cardId', { cardId });
      }
      const movementQb = manager
        .createQueryBuilder(CashboxCardMovement, 'm')
        .where('m.is_deleted = false')
        .andWhere('m.cashbox_id = :cashboxId', {
          cashboxId: String(cashbox.id),
        })
        .andWhere('(m.from_card_id = :cardId OR m.to_card_id = :cardId)', {
          cardId,
        });
      if (from) {
        historyQb.andWhere('h.createdAt >= :from', { from });
        movementQb.andWhere('m.createdAt >= :from', { from });
      }
      /**
       * 63HO6cBU (N1) — filial kartasi migratsiya 245 da nofaol qilingan:
       * ko'chirma shu vaqtgacha. Keyingi filial qatorlari (bitta jami, karta
       * yo'q) arxiv Asosiy kartaga yig'ilmaydi; qoldiq jamiga o'tgani —
       * migratsiya harakati (o'sha vaqtda), shu bois joriy qoldiq 0 dan
       * orqaga hisob to'g'ri. +1 ms: JS `Date` mikrosekundni qirqadi, migratsiya
       * harakati esa aynan shu `now()` da yozilgan.
       */
      const cutoff =
        cashbox.cashbox_type === Cashbox_type.BRANCH && card.deactivated_at
          ? new Date(new Date(card.deactivated_at).getTime() + 1)
          : null;
      if (cutoff) {
        historyQb.andWhere('h.createdAt <= :cutoff', { cutoff });
        movementQb.andWhere('m.createdAt <= :cutoff', { cutoff });
      }
      const [histories, movements] = await Promise.all([
        historyQb
          .orderBy('h.createdAt', 'DESC')
          .take(MAX_LEDGER_ROWS + 1)
          .getMany(),
        movementQb
          .orderBy('m.createdAt', 'DESC')
          .take(MAX_LEDGER_ROWS + 1)
          .getMany(),
      ]);
      if (
        histories.length > MAX_LEDGER_ROWS ||
        movements.length > MAX_LEDGER_ROWS
      ) {
        throw new BadRequestException(
          `Oraliqda ${MAX_LEDGER_ROWS} dan ortiq yozuv — from_date bilan qisqartiring`,
        );
      }

      const branchReversals = await this.branchReversalIds(manager, histories);
      const sourcePartyOf = (h: CashboxHistory): LedgerRow['source_party'] => {
        if (!h.source_user_id) return null;
        if (h.source_type === Source_type.BRANCH_TO_MAIN) return 'branch';
        if (h.source_type === Source_type.PAYMENT_REVERSAL) {
          // Asl qator o'qilmadi — kimniki noma'lum: na foydalanuvchi, na
          // filial sifatida nomlanmaydi (begona ism chiqmasin).
          if (!branchReversals) return null;
          return branchReversals.has(String(h.id)) ? 'branch' : 'user';
        }
        // Maosh (to'lov ham, uning qaytarilishi ham — `SalaryService`):
        // `source_user_id` — maosh olgan xodimning identity id si, «kimga».
        return h.source_type === Source_type.COURIER_PAYMENT ||
          h.source_type === Source_type.MARKET_PAYMENT ||
          h.source_type === Source_type.SALARY
          ? 'user'
          : null;
      };

      const rows: Omit<LedgerRow, 'balance_after'>[] = [];
      for (const h of histories) {
        const amount = Number(h.amount);
        const income = h.operation_type === Operation_type.INCOME;
        rows.push({
          kind: income ? 'income' : 'expense',
          source: 'history',
          id: String(h.id),
          created_at: h.createdAt,
          amount,
          delta: income ? amount : -amount,
          comment: h.comment ?? null,
          created_by: h.created_by ?? null,
          counterparty_card_id: null,
          source_type: h.source_type,
          payment_method: h.payment_method,
          source_id: h.source_id ?? null,
          source_user_id: h.source_user_id ?? null,
          source_party: sourcePartyOf(h),
          expense_category_name: h.expense_category_name ?? null,
          reverses_history_id: h.reverses_history_id ?? null,
          day_key: businessDayKey(h.createdAt),
        });
      }
      for (const m of movements) {
        const amount = Number(m.amount);
        const outgoing = String(m.from_card_id ?? '') === cardId;
        let kind: LedgerRow['kind'];
        if (m.type === CardMovementType.CARD_TO_CARD) {
          kind = outgoing ? 'transfer_out' : 'transfer_in';
        } else if (m.type === CardMovementType.CARD_TO_CASH) {
          kind = 'card_to_cash';
        } else {
          kind = 'cash_to_card';
        }
        rows.push({
          kind,
          source: 'movement',
          id: String(m.id),
          created_at: m.createdAt,
          amount,
          delta: outgoing ? -amount : amount,
          comment: m.comment ?? null,
          created_by: m.created_by ?? null,
          counterparty_card_id: outgoing
            ? (m.to_card_id ?? null)
            : (m.from_card_id ?? null),
          day_key: businessDayKey(m.createdAt),
        });
      }
      rows.sort((a, b) => {
        const diff = b.created_at.getTime() - a.created_at.getTime();
        if (diff !== 0) return diff;
        return b.source === a.source
          ? Number(b.id) - Number(a.id)
          : a.source === 'movement'
            ? -1
            : 1;
      });

      // Joriy balansdan orqaga: eng yangi qatordan keyingi balans = joriy.
      let running = currentBalance;
      const withBalance: LedgerRow[] = rows.map((row) => {
        const after = round2(running);
        running = round2(running - row.delta);
        return { ...row, balance_after: after };
      });
      const inRange = to
        ? withBalance.filter((r) => r.created_at.getTime() <= to.getTime())
        : withBalance;
      const sum = (pred: (r: LedgerRow) => boolean) =>
        round2(inRange.filter(pred).reduce((s, r) => s + Math.abs(r.delta), 0));
      const closing = inRange.length ? inRange[0].balance_after : running;
      const opening = inRange.length
        ? round2(
            inRange[inRange.length - 1].balance_after -
              inRange[inRange.length - 1].delta,
          )
        : closing;

      const items = input?.all
        ? inRange
        : inRange.slice((page - 1) * limit, page * limit);
      /**
       * 2026-12-19 — kun sarlavhasidagi jami (maket v3): sahifadagi kunlar
       * uchun, lekin BUTUN oraliq bo'yicha. Kun ikki sahifaga bo'linsa ham
       * sarlavha bir xil summani ko'rsatadi.
       */
      const pageDays = new Set(items.map((r) => r.day_key));
      const day_totals: Record<string, LedgerDayTotal> = {};
      for (const r of inRange) {
        if (!pageDays.has(r.day_key)) continue;
        const t = (day_totals[r.day_key] ??= {
          total_in: 0,
          total_out: 0,
          net: 0,
          count: 0,
        });
        if (r.delta > 0) t.total_in = round2(t.total_in + r.delta);
        else t.total_out = round2(t.total_out - r.delta);
        t.net = round2(t.net + r.delta);
        t.count += 1;
      }

      return successRes(
        {
          ...cashboxScopeView(cashbox),
          card: this.view(card, currentBalance),
          items,
          day_totals,
          summary: {
            opening_balance: opening,
            closing_balance: closing,
            total_in: sum((r) => r.delta > 0),
            total_out: sum((r) => r.delta < 0),
            current_balance: currentBalance,
          },
          pagination: {
            total: inRange.length,
            page,
            limit,
            totalPages: Math.ceil(inRange.length / limit),
          },
        },
        200,
        'Card ledger',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * Filial → HQ o'tkazmasini (`branch_to_main`) qaytargan teskari qatorlar:
   * ularning `source_user_id` si — FILIAL id si. Xato bo'lsa `null` — teskari
   * qatorlar `source_party: null` bo'ladi (gateway na identity'dan, na filial
   * ro'yxatidan nom qidiradi): ism chiqmagani begona ism chiqqanidan yaxshi.
   * (`enrichHistoryWithUsers` dagi «hammasi filial» zaxirasi bu yerda yaramaydi:
   * ko'chirma `branch` qatoriga filial NOMINI qo'yadi.)
   */
  private async branchReversalIds(
    manager: EntityManager,
    histories: CashboxHistory[],
  ): Promise<Set<string> | null> {
    const reversals = histories.filter(
      (h) =>
        h.source_type === Source_type.PAYMENT_REVERSAL && h.reverses_history_id,
    );
    if (!reversals.length) return new Set();
    try {
      const originals = await manager.find(CashboxHistory, {
        where: {
          id: In([
            ...new Set(reversals.map((h) => String(h.reverses_history_id))),
          ]),
        },
        select: ['id', 'source_type'],
      });
      const branchIds = new Set(
        originals
          .filter((h) => h.source_type === Source_type.BRANCH_TO_MAIN)
          .map((h) => String(h.id)),
      );
      return new Set(
        reversals
          .filter((h) => branchIds.has(String(h.reverses_history_id)))
          .map((h) => String(h.id)),
      );
    } catch (error) {
      this.logger.warn(
        `ko'chirma: teskari qatorlar manbasi o'qilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  // ───────────────────────── o'zgartirish ─────────────────────────

  async createCard(
    input: {
      name: string;
      sort_order?: number;
      created_by?: string | null;
      /** Zv3MLn0a — yaratilgan karta darhol kassaning Asosiy kartasi bo'ladi. */
      make_default?: boolean;
    } & CardDetailsInput &
      CardCashboxScope,
  ) {
    try {
      const name = normalizeName(input?.name);
      const sortOrder = Number.isInteger(Number(input?.sort_order))
        ? Number(input.sort_order)
        : 0;
      // BE-A: rasm / AI bayrog'i berilmasa — kassa turi sukuti (doira
      // `branch_id` bo'yicha: berilgan — filial, yo'q — MAIN). Berilgani shu
      // sukut ustiga qo'llanadi (AI faqat rasm bilan qoidasi saqlanadi).
      const shiftDefaults = defaultCardShiftFlags(
        scopeBranchId(input) ? 'branch' : 'main',
      );
      const details = readCardDetails(input, shiftDefaults);
      const makeDefault = input?.make_default === true;
      const outcome = await this.withScopeLock(
        input,
        async (manager, cashbox) => {
          assertCardsEnabledFor(cashbox);
          await this.ensureDefaultCard(manager, cashbox);
          if (await this.findDuplicateName(manager, String(cashbox.id), name)) {
            conflict(`"${name}" nomli karta allaqachon bor`);
          }
          let created = await manager.save(
            CashboxCard,
            manager.create(CashboxCard, {
              cashbox_id: String(cashbox.id),
              name,
              balance: 0,
              is_default: false,
              is_active: true,
              sort_order: sortOrder,
              created_by: input?.created_by ? String(input.created_by) : null,
              ...shiftDefaults,
              ...details,
            }),
          );
          let previousDefault: CashboxCard | null = null;
          if (makeDefault) {
            const swapped = await this.swapDefaultCard(
              manager,
              cashbox,
              created,
            );
            created = swapped.card;
            previousDefault = swapped.previous;
          }
          await this.emitCardChanged(manager, cashbox, {
            action: 'created',
            card_ids: previousDefault
              ? [created.id, previousDefault.id]
              : [created.id],
          });
          const balance = created.is_default
            ? await this.defaultBalance(manager, cashbox)
            : undefined;
          return { card: created, cashbox, balance };
        },
      );
      const card = outcome.card;
      await this.activityLog.log({
        entity_type: 'CashboxCard',
        entity_id: String(card.id),
        action: 'finance.card_created',
        new_value: {
          name: card.name,
          kind: card.kind ?? null,
          bank_name: card.bank_name ?? null,
          last4: card.last4 ?? null,
          is_default: card.is_default,
          require_photo_on_shift_close: card.require_photo_on_shift_close,
          ai_check_enabled: card.ai_check_enabled,
        },
        metadata: cashboxScopeView(outcome.cashbox),
        user_id: input?.created_by ? String(input.created_by) : null,
        description: `"${card.name}" kartasi yaratildi${
          card.is_default ? ' (Asosiy karta)' : ''
        }`,
      });
      return successRes(
        { card: this.view(card, outcome.balance) },
        201,
        'Karta yaratildi',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /** Eski `finance.cashbox.cards.rename` — faqat nom (`updateCard`). */
  async renameCard(input: {
    id: string;
    name: string;
    updated_by?: string | null;
  }) {
    return this.updateCard({
      id: input?.id,
      name: input?.name,
      updated_by: input?.updated_by ?? null,
    });
  }

  /**
   * PATCH /finance/cashbox/cards/:id — nom va tafsilotlar (Zv3MLn0a). Yangi
   * maydonlar Asosiy kartada ham tahrirlanadi; Asosiy kartaning NOMI
   * o'zgarmaydi (400). Smena sozlamalari — faqat `allow_shift_settings`.
   */
  async updateCard(
    input: {
      id: string;
      name?: string;
      sort_order?: number;
      updated_by?: string | null;
    } & CardDetailsInput &
      CardCashboxScope,
  ) {
    try {
      const cardId = assertId(input?.id, 'id');
      const name =
        input?.name === undefined ? undefined : normalizeName(input.name);
      const sortOrder =
        input?.sort_order === undefined ? undefined : Number(input.sort_order);
      if (sortOrder !== undefined && !Number.isInteger(sortOrder)) {
        throw new BadRequestException("sort_order butun son bo'lsin");
      }
      const outcome = await this.withCardCashboxLock(
        cardId,
        input,
        async (manager, cashbox) => {
          const card = await this.lockCard(manager, String(cashbox.id), cardId);
          const details = readCardDetails(input, card);
          const before = this.view(card);
          const changes: Record<string, unknown> = {};
          if (name !== undefined && name !== card.name) {
            if (card.is_default) {
              throw new BadRequestException(
                "Asosiy kartaning nomini o'zgartirib bo'lmaydi",
              );
            }
            if (
              await this.findDuplicateName(
                manager,
                String(cashbox.id),
                name,
                cardId,
              )
            ) {
              conflict(`"${name}" nomli karta allaqachon bor`);
            }
            card.name = name;
            changes.name = name;
          }
          if (sortOrder !== undefined && sortOrder !== card.sort_order) {
            card.sort_order = sortOrder;
            changes.sort_order = sortOrder;
          }
          for (const [key, value] of Object.entries(details)) {
            const field = key as keyof CardDetailsPatch;
            if (card[field] !== value) {
              (card as unknown as Record<string, unknown>)[field] = value;
              changes[field] = value;
            }
          }
          const keys = Object.keys(changes);
          if (!keys.length) {
            return { card, cashbox, before, keys, changed: false };
          }
          const saved = await manager.save(CashboxCard, card);
          await this.emitCardChanged(manager, cashbox, {
            action:
              keys.length === 1 && keys[0] === 'name' ? 'renamed' : 'updated',
            card_ids: [cardId],
          });
          const balance = saved.is_default
            ? await this.defaultBalance(manager, cashbox)
            : undefined;
          return {
            card: saved,
            cashbox,
            before,
            keys,
            changed: true,
            balance,
          };
        },
      );
      if (outcome.changed) {
        const renameOnly =
          outcome.keys.length === 1 && outcome.keys[0] === 'name';
        const pick = (view: Record<string, unknown>) =>
          Object.fromEntries(outcome.keys.map((k) => [k, view[k] ?? null]));
        const after = this.view(outcome.card) as unknown as Record<
          string,
          unknown
        >;
        await this.activityLog.log({
          entity_type: 'CashboxCard',
          entity_id: cardId,
          action: renameOnly ? 'finance.card_renamed' : 'finance.card_updated',
          old_value: pick(outcome.before),
          new_value: pick(after),
          metadata: cashboxScopeView(outcome.cashbox),
          user_id: input?.updated_by ? String(input.updated_by) : null,
          description: renameOnly
            ? `Karta nomi: "${outcome.before.name}" → "${outcome.card.name}"`
            : `"${outcome.card.name}" kartasi tahrirlandi: ${outcome.keys.join(', ')}`,
        });
      }
      return successRes(
        {
          card: this.view(
            outcome.card,
            'balance' in outcome ? outcome.balance : undefined,
          ),
          changed: outcome.changed,
        },
        200,
        outcome.changed ? "Karta o'zgartirildi" : "O'zgarish yo'q",
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * POST /finance/cashbox/cards/:id/make-default — kartani kassaning Asosiy
   * kartasi qilish (kassa qulfi ostida; pul harakatlanmaydi, invariant
   * saqlanadi — `swapDefaultCard`).
   */
  async makeDefault(
    input: { id: string; updated_by?: string | null } & CardCashboxScope,
  ) {
    try {
      const cardId = assertId(input?.id, 'id');
      const outcome = await this.withCardCashboxLock(
        cardId,
        input,
        async (manager, cashbox) => {
          assertCardsEnabledFor(cashbox);
          const target = await this.lockCard(
            manager,
            String(cashbox.id),
            cardId,
          );
          if (target.is_default) {
            return {
              card: target,
              previous: null,
              cashbox,
              balance: await this.defaultBalance(manager, cashbox),
            };
          }
          const swapped = await this.swapDefaultCard(manager, cashbox, target);
          await this.emitCardChanged(manager, cashbox, {
            action: 'made_default',
            card_ids: [swapped.card.id, swapped.previous.id],
          });
          return {
            card: swapped.card,
            previous: swapped.previous,
            cashbox,
            balance: await this.defaultBalance(manager, cashbox),
          };
        },
      );
      if (outcome.previous) {
        await this.activityLog.log({
          entity_type: 'CashboxCard',
          entity_id: cardId,
          action: 'finance.card_made_default',
          old_value: { default_card_id: String(outcome.previous.id) },
          new_value: { default_card_id: cardId },
          metadata: cashboxScopeView(outcome.cashbox),
          user_id: input?.updated_by ? String(input.updated_by) : null,
          description: `Asosiy karta: "${outcome.previous.name}" → "${outcome.card.name}"`,
        });
      }
      return successRes(
        {
          card: this.view(outcome.card, outcome.balance),
          previous_default: outcome.previous
            ? this.view(outcome.previous)
            : null,
          changed: !!outcome.previous,
        },
        200,
        outcome.previous
          ? 'Asosiy karta almashtirildi'
          : 'Karta allaqachon asosiy',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  async setCardActive(
    input: {
      id: string;
      is_active: boolean;
      updated_by?: string | null;
    } & CardCashboxScope,
  ) {
    try {
      const cardId = assertId(input?.id, 'id');
      if (typeof input?.is_active !== 'boolean') {
        throw new BadRequestException("is_active true/false bo'lishi kerak");
      }
      const card = await this.withCardCashboxLock(
        cardId,
        input,
        async (manager, cashbox) => {
          if (input.is_active === true) {
            assertCardsEnabledFor(cashbox);
          }
          const locked = await this.lockCard(
            manager,
            String(cashbox.id),
            cardId,
          );
          if (locked.is_default) {
            throw new BadRequestException("Asosiy kartani arxivlab bo'lmaydi");
          }
          if (!input.is_active && round2(Number(locked.balance)) !== 0) {
            throw new BadRequestException(
              `Kartani arxivlashdan oldin balansini (${Number(
                locked.balance,
              )} so'm) boshqa kartaga yoki naqdga o'tkazing`,
            );
          }
          locked.is_active = input.is_active;
          const updated = await manager.save(CashboxCard, locked);
          await this.emitCardChanged(manager, cashbox, {
            action: input.is_active ? 'activated' : 'archived',
            card_ids: [cardId],
          });
          return updated;
        },
      );
      await this.activityLog.log({
        entity_type: 'CashboxCard',
        entity_id: cardId,
        action: input.is_active
          ? 'finance.card_activated'
          : 'finance.card_archived',
        new_value: { is_active: input.is_active },
        user_id: input?.updated_by ? String(input.updated_by) : null,
        description: `"${card.name}" kartasi ${
          input.is_active ? 'faollashtirildi' : 'arxivlandi'
        }`,
      });
      return successRes(
        { card: this.view(card) },
        200,
        input.is_active ? 'Karta faollashtirildi' : 'Karta arxivlandi',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * POST /finance/cashbox/cards/transfer — kartadan kartaga. `balance_card`
   * va kassaning umumiy balansi O'ZGARMAYDI (faqat ajratma). Manba kartada
   * yetarli mablag' bo'lmasa 400. Idempotent (`dedup_epoch`).
   */
  async transfer(
    input: {
      from_card_id: string;
      to_card_id: string;
      amount: number;
      comment: string;
      created_by?: string | null;
      dedup_epoch?: string | null;
    } & CardCashboxScope,
  ) {
    try {
      const fromId = assertId(input?.from_card_id, 'from_card_id');
      const toId = assertId(input?.to_card_id, 'to_card_id');
      if (fromId === toId) {
        throw new BadRequestException(
          "Manba va maqsad karta bir xil bo'lmasligi kerak",
        );
      }
      const amount = assertAmount(input?.amount);
      const comment = requireComment(input?.comment, "O'tkazma");
      const token = String(input?.dedup_epoch ?? '').trim();

      // Zv3MLn0a — kassa manba kartadan; maqsad karta SHU kassada bo'lishi
      // shart (boshqa kassa kartasi — lockCard 404).
      const outcome = await this.withCardCashboxLock(
        fromId,
        input,
        async (manager, cashbox) => {
          assertCardsEnabledFor(cashbox);
          const cashboxId = String(cashbox.id);
          const replay = await this.findMovementByToken(
            manager,
            cashboxId,
            token,
          );
          if (replay) {
            return { movement: replay, idempotent: true, names: null };
          }
          await this.requireCashboxShift(manager, cashbox);
          const [first, second] = [fromId, toId].sort(
            (a, b) => Number(a) - Number(b),
          );
          const lockedFirst = await this.lockCard(manager, cashboxId, first);
          const lockedSecond = await this.lockCard(manager, cashboxId, second);
          const from = first === fromId ? lockedFirst : lockedSecond;
          const to = first === fromId ? lockedSecond : lockedFirst;
          if (String(from.id) === String(to.id)) {
            throw new BadRequestException(
              "Manba va maqsad karta bir xil bo'lmasligi kerak",
            );
          }
          this.assertUsable(from);
          this.assertUsable(to);

          const defaultBefore = await this.defaultBalance(manager, cashbox);
          const fromBalance = from.is_default
            ? defaultBefore
            : round2(Number(from.balance));
          if (fromBalance < amount) {
            throw new BadRequestException(
              `"${from.name}" kartasida yetarli mablag' yo'q! Mavjud: ${fromBalance} so'm, so'ralgan: ${amount} so'm`,
            );
          }
          if (!from.is_default) {
            from.balance = round2(Number(from.balance) - amount);
            await manager.save(CashboxCard, from);
          }
          if (!to.is_default) {
            to.balance = round2(Number(to.balance) + amount);
            await manager.save(CashboxCard, to);
          }
          const defaultAfter = await this.defaultBalance(manager, cashbox);
          const movement = await manager.save(
            CashboxCardMovement,
            manager.create(CashboxCardMovement, {
              type: CardMovementType.CARD_TO_CARD,
              cashbox_id: cashboxId,
              from_card_id: fromId,
              to_card_id: toId,
              amount,
              balance_after_from: from.is_default
                ? defaultAfter
                : Number(from.balance),
              balance_after_to: to.is_default
                ? defaultAfter
                : Number(to.balance),
              comment,
              created_by: input?.created_by ? String(input.created_by) : null,
              dedup_epoch: token || null,
            }),
          );
          await this.emitCardChanged(manager, cashbox, {
            action: 'transfer',
            card_ids: [fromId, toId],
            movement_id: movement.id,
          });
          return {
            movement,
            idempotent: false,
            names: { from: from.name, to: to.name },
          };
        },
      );

      if (!outcome.idempotent && outcome.names) {
        await this.activityLog.log({
          entity_type: 'CashboxCard',
          entity_id: fromId,
          action: 'finance.card_transfer',
          new_value: { amount, from: fromId, to: toId },
          user_id: input?.created_by ? String(input.created_by) : null,
          description: `Kartalararo o'tkazma: "${outcome.names.from}" → "${outcome.names.to}" — ${amount} so'm`,
        });
      }
      return successRes(
        { movement: outcome.movement, idempotent: outcome.idempotent },
        outcome.idempotent ? 200 : 201,
        outcome.idempotent
          ? "O'tkazma allaqachon bajarilgan (takroriy so'rov)"
          : "Kartalararo o'tkazma bajarildi",
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * POST /finance/cashbox/cards/convert — karta↔naqd. Kassaning umumiy
   * `balance` i O'ZGARMAYDI; `balance_cash` / `balance_card` ajratmasi va
   * tanlangan karta balansi o'zgaradi. `cashbox_history` ga yozilmaydi
   * (kirim/chiqim emas); smena yopishda kutilgan qoldiqqa qo'shiladi.
   */
  async convert(
    input: {
      type: CardMovementType;
      card_id: string;
      amount: number;
      comment: string;
      created_by?: string | null;
      dedup_epoch?: string | null;
    } & CardCashboxScope,
  ) {
    try {
      const type = input?.type;
      if (
        type !== CardMovementType.CARD_TO_CASH &&
        type !== CardMovementType.CASH_TO_CARD
      ) {
        throw new BadRequestException(
          "type faqat 'card_to_cash' yoki 'cash_to_card'",
        );
      }
      const cardId = assertId(input?.card_id, 'card_id');
      const amount = assertAmount(input?.amount);
      const comment = requireComment(input?.comment, 'Konvertatsiya');
      const token = String(input?.dedup_epoch ?? '').trim();
      const toCash = type === CardMovementType.CARD_TO_CASH;

      const outcome = await this.withCardCashboxLock(
        cardId,
        input,
        async (manager, cashbox) => {
          assertCardsEnabledFor(cashbox);
          const cashboxId = String(cashbox.id);
          const replay = await this.findMovementByToken(
            manager,
            cashboxId,
            token,
          );
          if (replay) {
            return { movement: replay, idempotent: true, cardName: null };
          }
          await this.requireCashboxShift(manager, cashbox);
          const card = await this.lockCard(manager, cashboxId, cardId);
          this.assertUsable(card);

          if (toCash) {
            const available = card.is_default
              ? await this.defaultBalance(manager, cashbox)
              : round2(Number(card.balance));
            if (available < amount) {
              throw new BadRequestException(
                `"${card.name}" kartasida yetarli mablag' yo'q! Mavjud: ${available} so'm, so'ralgan: ${amount} so'm`,
              );
            }
            cashbox.balance_card = round2(
              Number(cashbox.balance_card) - amount,
            );
            cashbox.balance_cash = round2(
              Number(cashbox.balance_cash) + amount,
            );
            if (!card.is_default) {
              card.balance = round2(Number(card.balance) - amount);
            }
          } else {
            if (round2(Number(cashbox.balance_cash)) < amount) {
              throw new BadRequestException(
                `Kassada naqd yetarli emas! Mavjud: ${Number(
                  cashbox.balance_cash,
                )} so'm, so'ralgan: ${amount} so'm`,
              );
            }
            cashbox.balance_cash = round2(
              Number(cashbox.balance_cash) - amount,
            );
            cashbox.balance_card = round2(
              Number(cashbox.balance_card) + amount,
            );
            if (!card.is_default) {
              card.balance = round2(Number(card.balance) + amount);
            }
          }
          // Umumiy balans o'zgarmaydi — faqat ajratma.
          await manager.save(Cashbox, cashbox);
          if (!card.is_default) {
            await manager.save(CashboxCard, card);
          }
          const after = card.is_default
            ? await this.defaultBalance(manager, cashbox)
            : Number(card.balance);
          const movement = await manager.save(
            CashboxCardMovement,
            manager.create(CashboxCardMovement, {
              type,
              cashbox_id: cashboxId,
              from_card_id: toCash ? cardId : null,
              to_card_id: toCash ? null : cardId,
              amount,
              balance_after_from: toCash ? after : null,
              balance_after_to: toCash ? null : after,
              comment,
              created_by: input?.created_by ? String(input.created_by) : null,
              dedup_epoch: token || null,
            }),
          );
          await this.emitCardChanged(manager, cashbox, {
            action: toCash ? 'card_to_cash' : 'cash_to_card',
            card_ids: [cardId],
            movement_id: movement.id,
          });
          return { movement, idempotent: false, cardName: card.name };
        },
      );

      if (!outcome.idempotent && outcome.cardName) {
        await this.activityLog.log({
          entity_type: 'CashboxCard',
          entity_id: cardId,
          action: 'finance.card_convert',
          new_value: { type, amount },
          user_id: input?.created_by ? String(input.created_by) : null,
          description: toCash
            ? `"${outcome.cardName}" kartasidan naqdga: ${amount} so'm`
            : `Naqddan "${outcome.cardName}" kartasiga: ${amount} so'm`,
        });
      }
      return successRes(
        { movement: outcome.movement, idempotent: outcome.idempotent },
        outcome.idempotent ? 200 : 201,
        outcome.idempotent
          ? "Konvertatsiya allaqachon bajarilgan (takroriy so'rov)"
          : 'Konvertatsiya bajarildi',
      );
    } catch (error) {
      toRpcError(error);
    }
  }

  /**
   * cards1111 — POST /finance/cashbox/cards/:id/delete: kartani o'chirish.
   * SOFT: `is_deleted = true`, `is_active = false` — nom va Asosiy slot
   * bo'shaydi (partial unique indekslar o'chirilganlarni hisobga olmaydi),
   * tarix / harakatlar / smena hisobotlari karta nomini saqlaydi.
   *
   *   • Asosiy karta — 400 (avval boshqa kartani asosiy qilish kerak);
   *   • saqlangan qoldiq manfiy (bo'lmasligi kerak) — 400, jimgina
   *     tuzatilmaydi;
   *   • qoldiq 0 — shunchaki o'chiriladi (`move_to` e'tiborsiz, smena shart
   *     emas);
   *   • qoldiq > 0 — `move_to` majburiy (400) va pul AVVAL ko'chadi (aks
   *     holda u izsiz Asosiy kartaga "oqib" o'tib, uning ko'chirmasini
   *     buzardi):
   *       - `card` — shu kassaning faol kartasiga (Asosiy ham bo'ladi),
   *         `transfer` kabi CARD_TO_CARD harakat;
   *       - `cash` — `convert(card_to_cash)` kabi: balance_card −,
   *         balance_cash +, kassaning umumiy balansi o'zgarmaydi.
   *     Pul harakati smena darvozasi ostida (`requireCashboxShift`, transfer /
   *     convert bilan bir xil).
   *   • ochiq smenadagi tasdiqlanmagan qoralamalar — `discardOpenShiftDrafts`.
   *
   * Qulf: kassa FOR UPDATE, keyin kartalar id tartibida (transfer kabi).
   * Idempotent (`dedup_epoch`): shu kalitli harakat SHU kartadan va karta
   * allaqachon o'chirilgan — 200, `idempotent: true`; kalit boshqa amalda
   * ishlatilgan — 409. Qoldiqsiz o'chirish harakat yozmaydi: takrori — 404.
   */
  async deleteCard(
    input: {
      id: string;
      move_to?: CardDeleteMoveTo | null;
      to_card_id?: string | null;
      comment?: string | null;
      deleted_by?: string | null;
      dedup_epoch?: string | null;
    } & CardCashboxScope,
  ) {
    try {
      const cardId = assertId(input?.id, 'id');
      const moveTo = readMoveTo(input?.move_to);
      const toCardId =
        input?.to_card_id === undefined ||
        input?.to_card_id === null ||
        input?.to_card_id === ''
          ? null
          : assertId(input.to_card_id, 'to_card_id');
      const comment = optionalText(input?.comment, 'comment', 1000) ?? null;
      const token = String(input?.dedup_epoch ?? '').trim();
      const actor = input?.deleted_by ? String(input.deleted_by) : null;

      const outcome = await this.withCardCashboxLock(
        cardId,
        input,
        async (manager, cashbox) => {
          const cashboxId = String(cashbox.id);
          const replay = await this.findMovementByToken(
            manager,
            cashboxId,
            token,
          );
          if (replay) {
            const deleted = await manager.findOne(CashboxCard, {
              where: { id: cardId, cashbox_id: cashboxId },
            });
            if (
              !deleted?.isDeleted ||
              String(replay.from_card_id ?? '') !== String(deleted.id)
            ) {
              conflict('Bu Idempotency-Key boshqa amal uchun ishlatilgan');
            }
            return {
              idempotent: true,
              card: deleted,
              movement: replay,
              movedAmount: round2(Number(replay.amount)),
              destination: null,
              cashbox,
              wasActive: false,
              discardedDrafts: 0,
            };
          }

          // Kartalar id tartibida (transfer bilan bir xil). Maqsad karta
          // faqat pul ko'chganda kerak — topilmasa keyinroq 404.
          const wantsTarget =
            moveTo === 'card' && !!toCardId && toCardId !== cardId;
          const lockTarget = () =>
            manager.findOne(CashboxCard, {
              where: {
                id: toCardId as string,
                cashbox_id: cashboxId,
                isDeleted: false,
              },
              lock: { mode: 'pessimistic_write' },
            });
          const targetFirst = wantsTarget && Number(toCardId) < Number(cardId);
          let target = targetFirst ? await lockTarget() : null;
          const card = await this.lockCard(manager, cashboxId, cardId);
          if (wantsTarget && !targetFirst) {
            target = await lockTarget();
          }

          /**
           * 63HO6cBU (N7) — filial kassasida «asosiy qilish» yo'q (400),
           * shuning uchun arxiv filial Asosiy kartasi qoldig'i 0 bo'lsa
           * oddiy karta kabi (soft) o'chadi. MAIN — avvalgidek 400.
           */
          if (
            card.is_default &&
            !(
              cashbox.cashbox_type === Cashbox_type.BRANCH &&
              (await this.defaultBalance(manager, cashbox)) === 0
            )
          ) {
            throw new BadRequestException(
              "Asosiy kartani o'chirib bo'lmaydi — avval boshqa kartani asosiy qiling",
            );
          }
          const balance = round2(Number(card.balance));
          if (balance < 0) {
            throw new BadRequestException(
              `"${card.name}" kartasi balansi manfiy (${balance} so'm) — o'chirishdan oldin kartalararo o'tkazma bilan moslikni tiklang`,
            );
          }
          if (balance > 0) {
            if (!moveTo) {
              throw new BadRequestException(
                `Kartada ${balance} so'm bor — o'chirishdan oldin qoldiqni boshqa kartaga yoki naqd kassaga o'tkazing`,
              );
            }
            if (moveTo === 'card') {
              if (!toCardId) {
                throw new BadRequestException(
                  "Qoldiq o'tkaziladigan kartani tanlang (to_card_id)",
                );
              }
              // ID kanonik (assertId); qulflangan qatorlar ham solishtiriladi —
              // bir qatorning ikki nusxasi saqlansa karta "tirilib", puli
              // ikki baravar bo'lardi.
              if (
                toCardId === cardId ||
                (target && String(target.id) === String(card.id))
              ) {
                throw new BadRequestException(
                  "Manba va maqsad karta bir xil bo'lmasligi kerak",
                );
              }
            }
            await this.requireCashboxShift(manager, cashbox);
            if (moveTo === 'card') {
              if (!target) {
                throw new NotFoundException('Karta topilmadi');
              }
              this.assertUsable(target);
            }
          }

          // ── yozish: qoldiq 0 + soft-delete, keyin pul harakati ──
          const wasActive = card.is_active;
          card.balance = 0;
          card.isDeleted = true;
          card.is_active = false;
          const saved = await manager.save(CashboxCard, card);

          let movement: CashboxCardMovement | null = null;
          const destination = balance > 0 && moveTo === 'card' ? target : null;
          if (balance > 0) {
            const text =
              comment ??
              `"${card.name}" kartasi o'chirildi — qoldiq o'tkazildi`;
            if (destination) {
              if (!destination.is_default) {
                destination.balance = round2(
                  Number(destination.balance) + balance,
                );
                await manager.save(CashboxCard, destination);
              }
              const defaultAfter = await this.defaultBalance(manager, cashbox);
              movement = await manager.save(
                CashboxCardMovement,
                manager.create(CashboxCardMovement, {
                  type: CardMovementType.CARD_TO_CARD,
                  cashbox_id: cashboxId,
                  from_card_id: cardId,
                  to_card_id: String(destination.id),
                  amount: balance,
                  balance_after_from: 0,
                  balance_after_to: destination.is_default
                    ? defaultAfter
                    : Number(destination.balance),
                  comment: text,
                  created_by: actor,
                  dedup_epoch: token || null,
                }),
              );
            } else {
              // Umumiy balans o'zgarmaydi — faqat ajratma (convert kabi).
              cashbox.balance_card = round2(
                Number(cashbox.balance_card) - balance,
              );
              cashbox.balance_cash = round2(
                Number(cashbox.balance_cash) + balance,
              );
              await manager.save(Cashbox, cashbox);
              movement = await manager.save(
                CashboxCardMovement,
                manager.create(CashboxCardMovement, {
                  type: CardMovementType.CARD_TO_CASH,
                  cashbox_id: cashboxId,
                  from_card_id: cardId,
                  to_card_id: null,
                  amount: balance,
                  balance_after_from: 0,
                  balance_after_to: null,
                  comment: text,
                  created_by: actor,
                  dedup_epoch: token || null,
                }),
              );
            }
          }

          const discardedDrafts = await this.discardOpenShiftDrafts(
            manager,
            cardId,
          );
          await this.emitCardChanged(manager, cashbox, {
            action: 'deleted',
            card_ids: destination ? [cardId, destination.id] : [cardId],
            movement_id: movement?.id ?? null,
          });
          return {
            idempotent: false,
            card: saved,
            movement,
            movedAmount: movement ? balance : 0,
            destination,
            cashbox,
            wasActive,
            discardedDrafts,
          };
        },
        { includeDeleted: true },
      );

      if (!outcome.idempotent) {
        const name = outcome.card.name;
        const where = outcome.destination
          ? `"${outcome.destination.name}" kartasiga`
          : 'naqd kassaga';
        await this.activityLog.log({
          entity_type: 'CashboxCard',
          entity_id: cardId,
          action: 'finance.card_deleted',
          old_value: {
            name,
            balance: outcome.movedAmount,
            is_active: outcome.wasActive,
          },
          new_value: {
            is_deleted: true,
            moved_amount: outcome.movedAmount,
            move_to: outcome.movement ? moveTo : null,
            to_card_id: outcome.destination
              ? String(outcome.destination.id)
              : null,
            movement_id: outcome.movement ? String(outcome.movement.id) : null,
          },
          metadata: {
            ...cashboxScopeView(outcome.cashbox),
            ...(outcome.discardedDrafts
              ? { discarded_shift_drafts: outcome.discardedDrafts }
              : {}),
          },
          user_id: actor,
          description:
            outcome.movedAmount > 0
              ? `"${name}" kartasi o'chirildi — qoldiq ${outcome.movedAmount} so'm ${where} o'tkazildi`
              : `"${name}" kartasi o'chirildi`,
        });
      }
      return successRes(
        {
          card: { ...this.view(outcome.card), is_deleted: true },
          movement: outcome.movement,
          moved_amount: outcome.movedAmount,
          idempotent: outcome.idempotent,
        },
        200,
        outcome.idempotent
          ? "Karta allaqachon o'chirilgan (takroriy so'rov)"
          : "Karta o'chirildi",
      );
    } catch (error) {
      toRpcError(error);
    }
  }
}
