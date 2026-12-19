import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { createHash, randomUUID } from 'crypto';
import {
  Brackets,
  DataSource,
  EntityManager,
  In,
  IsNull,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { Order, OrderHolderType } from '../entities/order.entity';
import { OrderExtraCostApproval } from '../entities/order-extra-cost-approval.entity';
import { OrderSettlement } from '../entities/order-settlement.entity';
import { OrderSettlementCarry } from '../entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from '../entities/order-settlement-branch-market-carry.entity';
import { OrderLookupService } from '../lookup/order-lookup.service';
import {
  ActivityAction,
  ActivityLogService,
  Cashbox_type,
  IdempotencyKey,
  Order_status,
  OutboxService,
  SettlementStatus,
  moneyUz,
  rmqSend,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';

/**
 * Per-order COD settlement: the transaction-OWNING advance path + read surface,
 * extracted from the OrderServiceService god object (Audit decomposition).
 *
 * IMPORTANT boundary: the settlement WRITE helpers that participate in the
 * LIFECYCLE's transaction (recordSaleSettlement / resetSettlementOnRollback /
 * resolveSettlementBranchId / resolveBranchShare, plus the isSettledToHq guard)
 * deliberately STAY in OrderServiceService — they are called inside sellOrder /
 * partlySellOrder / rollback with the caller's own EntityManager, so moving them
 * would break money-mutation atomicity. This service owns only the paths that
 * open their OWN queryRunner (runFifoSettlement via advanceSettlement) or are
 * read-only (getSettlementByOrderId / financial-balance summary), plus the
 * retired settle* stubs. badRequest/handleDbError are duplicated leaf helpers.
 */
type SettlementLevel = 'courier_to_branch' | 'branch_to_hq' | 'hq_to_market';

/** 63HO6cBU (PR-C) — market ulushi filial kassasidan TO'LIQ to'langanmi. */
export function isMarketPaidByBranch(
  settlement: Pick<OrderSettlement, 'market_paid_by_branch_at'>,
): boolean {
  return settlement.market_paid_by_branch_at != null;
}

/** 63HO6cBU — market ulushining filial to'lagan qismi (qisman ham). */
export function marketPaidByBranchAmount(
  settlement: Pick<OrderSettlement, 'market_paid_by_branch_amount'>,
): number {
  return Number(settlement.market_paid_by_branch_amount ?? 0) || 0;
}

const money2 = (value: number) => Math.round(value * 100) / 100;

/**
 * 63HO6cBU — filialning HQ'ga shu qator bo'yicha qarzi: `branch_amount` dan
 * filial marketga o'zi to'lagan qism ayiriladi (to'liq to'langanda — faqat
 * HQ ulushi `branch_amount − market_amount`).
 */
export function branchToHqLeg(
  settlement: Pick<
    OrderSettlement,
    'branch_amount' | 'market_paid_by_branch_amount'
  >,
): number {
  return money2(
    (Number(settlement.branch_amount ?? 0) || 0) -
      marketPaidByBranchAmount(settlement),
  );
}

/** 63HO6cBU — HQ'ning marketga shu qator bo'yicha qarzi (filial to'lagani ayirilgan). */
export function hqToMarketLeg(
  settlement: Pick<
    OrderSettlement,
    'market_amount' | 'market_paid_by_branch_amount'
  >,
): number {
  return money2(
    (Number(settlement.market_amount ?? 0) || 0) -
      marketPaidByBranchAmount(settlement),
  );
}

/** SQL (alias `settlement`) — `branchToHqLeg` bilan bir xil. */
const BRANCH_PAYABLE_SUM_SQL = `COALESCE(SUM(settlement.branch_amount - settlement.market_paid_by_branch_amount), 0)`;
/** SQL (alias `settlement`) — `hqToMarketLeg` bilan bir xil. */
const MARKET_PAYABLE_SUM_SQL = `COALESCE(SUM(settlement.market_amount - settlement.market_paid_by_branch_amount), 0)`;

/** jtB0i4y3 — jurnal tavsifidagi bo'g'in nomi. */
const SETTLEMENT_LEVEL_UZ: Readonly<
  Record<SettlementLevel | 'branch_to_market', string>
> = {
  courier_to_branch: 'kuryer → filial',
  branch_to_hq: 'filial → bosh ofis',
  hq_to_market: 'bosh ofis → market',
  branch_to_market: 'filial → market',
};

/** 63HO6cBU (PR-C) — `branch_to_market` tomoni: `"<filial>:<market>"`. */
export function parseBranchMarketParty(
  value: unknown,
): { branchId: string; marketId: string } | null {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{1,18}):(\d{1,18})$/.exec(text);
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null;
  return { branchId: match[1], marketId: match[2] };
}

/** jtB0i4y3 — metadata'dagi buyurtma id ro'yxati chegarasi (qator shishmasin). */
const SETTLEMENT_AUDIT_ORDER_IDS_MAX = 200;

/**
 * (SPEC v2) FIFO yopgan QATORLAR buyurtma id lari → takrorsiz BUYURTMALAR
 * (tartib saqlanadi). Kechiktirilgan E da bir buyurtmaning sotuv va E
 * qatorlari birga yopiladi — jurnal / javobda u bitta buyurtma.
 */
const uniqueOrderIds = (ids: string[]): string[] => [...new Set(ids)];

/**
 * HQ id sini kutishning yuqori chegarasi. Kesh odatda issiq (OrderLookupService
 * modul ishga tushganda to'ldiradi); sovuq kesh + branch-service ishlamayotgan
 * holatda yig'indilar va advance 2×5 s RPC timeout'ini kutib qolmasligi uchun.
 */
const HQ_BRANCH_LOOKUP_MAX_WAIT_MS = 3000;

/**
 * R3 — kuryer qo'lidagi buyurtma: ushlovchisi (holder) KURYER bo'lib, shu
 * holatlardan birida BO'LMAGANI. Bu holatlardagi buyurtma yakunlangan —
 * `holder_type` hali COURIER bo'lsa ham kuryerni o'tkazishga to'sqinlik
 * qilmaydi.
 */
const COURIER_DONE_ORDER_STATUSES: Order_status[] = [
  Order_status.SOLD,
  Order_status.PAID,
  Order_status.PARTLY_PAID,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
];

/**
 * R3 — `courier_id` shu kuryer bo'lsa (ushlovchi boshqa bo'lsa ham) u hali
 * amal bajara oladigan holatlar: sotuv yo'li eski `courier_id` ni ham qabul
 * qiladi. SENT pochta ichidagilar ham shu yerga tushadi (yo'lda + courier_id).
 */
const COURIER_ACTIONABLE_ORDER_STATUSES: Order_status[] = [
  Order_status.ON_THE_ROAD,
  Order_status.WAITING,
  Order_status.WAITING_CUSTOMER,
];

/** Tekshiruv javobidagi namuna buyurtmalar soni (id bo'yicha o'sib borish). */
const COURIER_TRANSFER_SAMPLE_LIMIT = 5;

/**
 * M8 — `order.settlement.advance` tokeni QO'LLANGANINI bildiruvchi belgi
 * (`idempotency_keys` jadvalida, alohida pattern bilan).
 *
 * ⚠️ NEGA KERAK. Controller endi yiqilgan advance kalitini qayta egallaydi
 * (`reclaimFailed`): outbox'ning keyingi urinishi handlerni qayta ishga
 * tushiradi. Lekin `executeIdempotent` kalitni FIFO commit'idan KEYIN
 * (`markCompleted`) yozadi: commit o'tib, `markCompleted` yiqilsa kalit
 * `failed` bo'lib qolardi va qayta ishga tushgan handler AYNAN o'sha to'lovni
 * ikkinchi marta qo'llardi — keyingi qatorlar naqdsiz yopilar yoki qoldiq
 * ikki marta qo'shilardi. Belgi FIFO tranzaksiyasining birinchi yozuvi
 * sifatida kiritiladi, ya'ni commit bilan ATOMIK: qayta ishga tushgan handler
 * uni ko'radi va hech narsa qilmaydi. Parallel ikki ishga tushish UNIQUE
 * indeksda navbatga turadi.
 */
const ADVANCE_APPLIED_PATTERN = 'order.settlement.advance.applied';
/** T6-BE-3 — `order.settlement.retreat` tokeni qo'llangani belgisi (M8 naqshi). */
const RETREAT_APPLIED_PATTERN = 'order.settlement.retreat.applied';
const PG_UNIQUE_VIOLATION = '23505';
/**
 * Naqdi kargoda turgan qator — kuryersiz, filialsiz PENDING
 * (`recordSaleSettlement`: `cashHeldByProvider`; `markProviderSettledToHq` ham
 * shu belgiga tayanadi). Ichki sotuv bunday qator qoldirmaydi: kuryersiz HQ
 * sotuvi darhol BRANCH_SETTLED, filial sotuvi COURIER_SETTLED bo'ladi.
 */
const PROVIDER_HELD_ROW_SQL = `settlement.status = '${SettlementStatus.PENDING}' AND settlement.courier_id IS NULL AND settlement.branch_id IS NULL`;

/**
 * znD3KaZL — FIFO qoldig'i (`leftover` > 0) haqidagi hodisa: order-service
 * advance tranzaksiyasining O'ZIDA outbox orqali FINANCE'ga yuboriladi,
 * finance uni `finance_settlement_unapplied` ga idempotent yozadi
 * (`(level, actor_id, dedup_epoch)` UNIQUE). `finance.*` — doimiy (pul)
 * pattern: yetkazilmaguncha cheksiz qayta uriniladi.
 */
export const SETTLEMENT_UNAPPLIED_RECORDED_PATTERN =
  'finance.settlement.unapplied_recorded';

/** Advance tokeni boshqa (commit bo'lgan) tranzaksiyada qo'llanib bo'lgan. */
class AdvanceAlreadyAppliedError extends Error {
  constructor(readonly key: string) {
    super(`Settlement advance already applied (${key})`);
  }
}

/**
 * C8 — sof-nol yopish rad etilgan sabab (javobdagi `skipped_reason`).
 * Hech biri xato emas: shart bajarilmasa hech narsa o'zgarmaydi.
 *
 * `carry_not_zero` — qoldiq 0 emas va PENDING yig'indisiga ham teng emas
 * (yoki manfiy). `carry_branch_mismatch` (MONEY-02) — yig'indi qoldiqqa teng,
 * lekin qaysidir qator qoldiq turgan filialga tegishli emas.
 */
type ZeroNetRejection =
  | 'no_pending_rows'
  | 'carry_not_zero'
  | 'carry_branch_mismatch'
  | 'pending_amount_not_zero'
  | 'not_fully_closed';

@Injectable()
export class OrderSettlementService {
  private readonly logger = new Logger(OrderSettlementService.name);
  /** `order_settlement_carry` jadvali bormi (migratsiya ishlaganmi) — kesh. */
  private carryTableReady: boolean | null = null;
  private carryCheckedAt = 0;

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(OrderSettlement)
    private readonly orderSettlementRepo: Repository<OrderSettlement>,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    /**
     * HQ filial id si — `resolveSettlementBranchId` ishlatadigan AYNAN o'sha
     * issiq kesh (sotuv qatoriga `branch_id` NULL yozilishini hal qiladigan
     * manba). Ixtiyoriy: berilmasa HQ "noma'lum" deb qaraladi va qoldiq
     * mexanizmi avvalgidek ishlaydi (C10 izohiga qarang).
     */
    @Optional() private readonly lookup?: OrderLookupService,
    /**
     * znD3KaZL — `finance.settlement.unapplied_recorded` hodisasi uchun
     * (FIFO tranzaksiyasi ichida). Ixtiyoriy: eski spec'lar servisni 4
     * argument bilan quradi — u holda hodisa yozilmaydi (prod'da modul
     * `OutboxModule.forService` orqali har doim beradi).
     */
    @Optional() private readonly outbox?: OutboxService,
    /**
     * jtB0i4y3 — naqd hisob-kitob (kuryer→filial→HQ→market) audit izi.
     * Ixtiyoriy: eski spec'lar servisni 5 argument bilan quradi — u holda
     * jurnal yozilmaydi (prod'da `ActivityLogModule.forService` beradi).
     */
    @Optional() private readonly activityLog?: ActivityLogService,
  ) {}

  // ===== leaf helpers duplicated from OrderServiceService =====

  private badRequest(message: string): never {
    throw new RpcException({ statusCode: 400, message });
  }

  private handleDbError(error: unknown): never {
    if (error instanceof QueryFailedError) {
      const pgError = error.driverError as {
        code?: string;
        message?: string;
        column?: string;
        table?: string;
      };
      const rawMessage = pgError?.message ?? '';

      if (rawMessage.includes('orders_status_enum')) {
        throw new RpcException({
          statusCode: 400,
          message: "status noto'g'ri qiymat",
        });
      }
      if (rawMessage.includes('orders_where_deliver_enum')) {
        throw new RpcException({
          statusCode: 400,
          message: "where_deliver noto'g'ri qiymat",
        });
      }
      if (pgError?.code === '22P02') {
        if (rawMessage.includes('bigint')) {
          throw new RpcException({
            statusCode: 400,
            message: "ID qiymatlari raqam ko'rinishida bo'lishi kerak",
          });
        }
        throw new RpcException({
          statusCode: 400,
          message: "Noto'g'ri formatdagi qiymat yuborildi",
        });
      }
      if (pgError?.code === '23502') {
        const column = pgError?.column ?? 'unknown';
        const table = pgError?.table ?? 'unknown';
        throw new RpcException({
          statusCode: 400,
          message: `Majburiy maydon bo'sh yuborildi: ${table}.${column}`,
        });
      }
      if (pgError?.code === '23503') {
        throw new RpcException({
          statusCode: 400,
          message: "Bog'langan ma'lumot topilmadi",
        });
      }
    }
    throw error;
  }

  // ===== settlement advance + read surface (moved verbatim) =====
  /**
   * Path A retired (Faza 2b). The legacy `order.settlement.{courier_to_branch,
   * branch_to_hq,hq_to_market}` handlers used to MOVE cashbox money themselves
   * (posting legs keyed by source_id = order_id, no dedup_epoch). That
   * duplicated the production `finance.cashbox.payment_*` path (which posts legs
   * keyed by source_id = actor_id + a dedup token) — different keys, so finance's
   * idempotency index could NOT collapse them and one physical handover posted
   * twice (double-debit). Cash now moves ONLY through the finance payment
   * endpoints, which advance the per-order settlement ledger via the
   * transactional outbox (Faza 2a). These endpoints are disabled so the two
   * money-movers can never both run for the same handover.
   */
  private deprecatedSettlementPath(level: string): never {
    // 410 Gone (400 EMAS) — bu endpoint MAVJUD EMAS, validatsiya xatosi emas.
    // Integrator Swaggerdagi `deprecated` belgini ko'radi va 410 ni "olib
    // tashlangan" deb aniq tushunadi, jimgina 400 validatsiya xatosidan ko'ra
    // (uEPILERk).
    throw new RpcException({
      statusCode: 410,
      message:
        `order.settlement.${level} OLIB TASHLANDI (Faza 2b): pul faqat cashbox ` +
        `to'lov endpointlari orqali ko'chiriladi, ular settlement'ni outbox ` +
        `orqali avtomatik advance qiladi.`,
    });
  }

  /**
   * `order_settlement_carry` jadvali mavjudmi. Migratsiya ishlamagan muhitda
   * (yoki test mockida) qoldiq mexanizmi o'chadi va FIFO avvalgidek ishlaydi —
   * to'lov oqimi jadval yo'qligi sababli hech qachon to'xtamasligi kerak.
   * Yo'q bo'lsa har 60 soniyada qayta tekshiriladi.
   */
  private async isCarryEnabled(): Promise<boolean> {
    if (this.carryTableReady) {
      return true;
    }
    if (
      this.carryTableReady === false &&
      Date.now() - this.carryCheckedAt < 60_000
    ) {
      return false;
    }
    try {
      const schema =
        (this.dataSource.options as { schema?: string } | undefined)?.schema ||
        'public';
      const rows: Array<{ t: string | null }> = await this.dataSource.query(
        'SELECT to_regclass($1) AS t',
        [`${schema}.order_settlement_carry`],
      );
      this.carryTableReady = Boolean(rows?.[0]?.t);
    } catch {
      this.carryTableReady = false;
    }
    this.carryCheckedAt = Date.now();
    return this.carryTableReady;
  }

  /**
   * HQ filial id si yoki `null` (aniqlab bo'lmadi). Xato YUTILADI: chaqiruvchi
   * `null` da avvalgi (C10 dan oldingi) xatti-harakatni tanlaydi.
   *
   * ⚠️ C10 — NEGA KERAK. HQ "filial → HQ" bo'g'inining tomoni EMAS: HQ
   * sotuvlarida `resolveSettlementBranchId` ataylab `null` yozadi, ya'ni
   * `branch_id` = HQ bo'lgan COURIER_SETTLED qator deyarli yo'q. HQ'ning
   * 'branch' kassasidan (eski HQ menejerlari) branch-to-main qilinsa FIFO
   * hech narsani yopmaydi va BUTUN summa `branch_to_hq` qoldig'i bo'lib HQ
   * nomiga yozilardi (2026-09-30 regressiyasi). Yig'indilar esa uni filial
   * qarzidan ayirib, moliyaviy balansni sun'iy og'dirardi — o'sha naqd
   * aslida HQ kuryerlari topshirganda allaqachon hisobga olingan.
   */
  private async resolveHqBranchId(): Promise<string | null> {
    if (!this.lookup) {
      return null;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const hqId = await Promise.race([
        this.lookup.getHqBranchId(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), HQ_BRANCH_LOOKUP_MAX_WAIT_MS);
        }),
      ]);
      return String(hqId ?? '').trim() || null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * `order_settlement_carry` jadvali bormi — QAT'IY (xato yutilmaydi).
   * `isCarryEnabled` dan farqi: uning `false` keshi yutilgan xatodan ham
   * yozilishi mumkin, shuning uchun bu yerda keshdan faqat `true` olinadi.
   */
  private async isCarryTableStrict(): Promise<boolean> {
    if (this.carryTableReady === true) {
      return true;
    }
    const schema =
      (this.dataSource.options as { schema?: string } | undefined)?.schema ||
      'public';
    const tables: Array<{ t: string | null }> = await this.dataSource.query(
      'SELECT to_regclass($1) AS t',
      [`${schema}.order_settlement_carry`],
    );
    if (!tables?.[0]?.t) {
      return false;
    }
    this.carryTableReady = true;
    this.carryCheckedAt = Date.now();
    return true;
  }

  /** Musbat qoldiqlar (bo'g'in bo'yicha). Jadval bo'lmasa — bo'sh ro'yxat. */
  /**
   * 63HO6cBU — (filial, market) qoldiqlari (0 emaslari). Jadval yo'q (migratsiya
   * 246 dan oldin) yoki xato — `[]` (fail-open, `loadCarries` kabi).
   */
  private async loadBranchMarketCarries(
    branchId?: string,
  ): Promise<OrderSettlementBranchMarketCarry[]> {
    try {
      const rows = await this.dataSource
        .getRepository(OrderSettlementBranchMarketCarry)
        .find({
          where: branchId
            ? { branch_id: branchId, isDeleted: false }
            : { isDeleted: false },
        });
      return rows.filter((row) => (Number(row.amount) || 0) !== 0);
    } catch {
      return [];
    }
  }

  private async loadCarries(
    level?: SettlementLevel,
  ): Promise<OrderSettlementCarry[]> {
    if (!(await this.isCarryEnabled())) {
      return [];
    }
    try {
      const rows = await this.dataSource
        .getRepository(OrderSettlementCarry)
        .find({
          where: level ? { level, isDeleted: false } : { isDeleted: false },
        });
      // T6-BE-3: manfiy qoldiq (qaytarilgan to'lov qarzi) ham yig'indilarga
      // kiradi — ishorasi bilan (zanjir qarzini OSHIRADI).
      return rows.filter((row) => (Number(row.amount) || 0) !== 0);
    } catch {
      return [];
    }
  }

  /**
   * Bitta kuryerning `courier_to_branch` qoldig'i — QAT'IY o'qish (R3).
   *
   * ⚠️ `loadCarries` dan farqi: xato YUTILMAYDI. U yerda xato `[]` bo'lib
   * qaytadi (fail-open) — pul oqimi to'xtamasligi uchun to'g'ri, lekin kuryerni
   * o'tkazish tekshiruvida "qoldiq yo'q" deb adashib o'tkazib yuborardi. Jadval
   * mavjudligi keshdan faqat `true` bo'lsagina olinadi: `false` keshni
   * `isCarryEnabled` yutilgan xatodan ham yozadi. Jadval haqiqatan yo'q
   * (migratsiya ishlamagan) — 0: bunday muhitda qoldiq mexanizmi o'chiq.
   */
  private async loadCourierCarryStrict(courierId: string): Promise<number> {
    if (!(await this.isCarryTableStrict())) {
      return 0;
    }

    const rows = await this.dataSource
      .getRepository(OrderSettlementCarry)
      .find({
        where: {
          level: 'courier_to_branch',
          party_id: courierId,
          isDeleted: false,
        },
      });
    // T6-BE-3: ishorali — manfiy qoldiq kuryer qarzini oshiradi
    // (balans = PENDING − qoldiq).
    return (rows ?? []).reduce(
      (sum, row) => sum + (Number(row.amount) || 0),
      0,
    );
  }

  /**
   * Return the per-order settlement row (status + leg stamps) for one order.
   *
   * (SPEC v2) Buyurtmada endi bir nechta qator bo'lishi mumkin: sotuv qatori
   * (`kind = 'sale'`) javobning o'zi bo'lib qoladi (shakl o'zgarmaydi),
   * kechiktirilgan qo'shimcha xarajat qatorlari esa `extra_rows` da. Sotuv
   * qatori bo'lmasa (masalan, E = 0 bilan bekor qilingan buyurtma, E keyin
   * tasdiqlangan) — birinchi E qatori asos bo'ladi.
   */
  async getSettlementByOrderId(orderId: string) {
    const id = String(orderId ?? '').trim();
    if (!id) {
      this.badRequest('order id is required');
    }
    const rows = await this.orderSettlementRepo.find({
      where: { order_id: id, isDeleted: false },
      order: { id: 'ASC' },
    });
    if (!rows?.length) {
      return successRes(null, 200, 'Order settlement');
    }
    const sale = rows.find((row) => (row.kind ?? 'sale') === 'sale') ?? null;
    const extraRows = rows.filter((row) => (row.kind ?? 'sale') !== 'sale');
    // Rollback'da qaytarilgan (kompensatsiyasi bor) E qatorlari — faqat tarix,
    // asos bo'la olmaydi (aks holda qaytarilgan buyurtma «market_settled»
    // bo'lib ko'rinardi).
    const reversedApprovalIds = new Set(
      extraRows
        .filter((row) => row.kind === 'extra_cost_reversal')
        .map((row) => String(row.extra_cost_approval_id ?? '')),
    );
    const base =
      sale ??
      extraRows.find(
        (row) =>
          !reversedApprovalIds.has(String(row.extra_cost_approval_id ?? '')),
      ) ??
      null;
    if (!base) {
      return successRes(null, 200, 'Order settlement');
    }
    return successRes(
      { ...base, extra_rows: extraRows },
      200,
      'Order settlement',
    );
  }

  /**
   * Kompaniya holati uchun zanjir qarzi + marketga qarz yig'indisi.
   *
   * ⚠️ AUDIT M1 — `branch_id IS NOT NULL` FILTRI OLIB TASHLANDI.
   * Ilgari bu yig'indi faqat filialga bog'langan qatorlarni hisoblardi. HQ
   * sotuvlarida esa `resolveSettlementBranchId` ataylab `null` qaytaradi (HQ
   * alohida filial sifatida qaralmaydi) — ya'ni HQ kuryerlari ushlab turgan
   * pul zanjir qarzidan butunlay tushib qolardi. Marketga qarz esa sotuv
   * paytida DARHOL yoziladi, natijada moliyaviy balans har bir "yo'ldagi"
   * buyurtma uchun manfiyga og'ib turardi: kuniga 1 000 buyurtma × 450 000
   * so'm ≈ 450 mln so'mlik soxta qarz.
   *
   * Endi `chain_receivable` — buyurtma boshiga BIR MARTA, qaysi bo'g'inda
   * turganidan (kuryer/filial) va filialga bog'langan-bog'lanmaganidan qat'i
   * nazar hisoblanadi. Filiallar kesimi (`branches`) operatsion ko'rinish
   * uchun qoladi; HQ qatorlari `hq` bandiga yig'iladi.
   *
   * ⚠️ KARGO QATORI ZANJIRGA KIRMAYDI. Filial filtri olib tashlangach,
   * kuryersiz va filialsiz PENDING qator (naqd kargoda, `cashHeldByProvider`)
   * ham `hq` bandiga tushib qoldi, finance esa o'sha pulni
   * `provider_receivables` dan yana qo'shardi — test bazasida holat 571 000
   * o'rniga 2 571 000 ko'rinardi. Endi u alohida `provider_held` bo'lib
   * qaytadi: uni tashlab yuborish mumkin emas, chunki `provider_receivables`
   * qatori yozilmay qolishi yoki bekor bo'lishi mumkin (sotuv javobi
   * yo'qolsa, kargo bekor qilishi rad etilsa), o'shanda pul hech qayerda
   * sanalmasdi.
   */
  async getFinancialBalanceSettlementSummary() {
    const activeStatuses = [
      SettlementStatus.PENDING,
      SettlementStatus.COURIER_SETTLED,
      SettlementStatus.BRANCH_SETTLED,
    ];
    const branchReceivableStatuses = [
      SettlementStatus.PENDING,
      SettlementStatus.COURIER_SETTLED,
    ];

    const [branchRows, marketRows] = await Promise.all([
      this.orderSettlementRepo
        .createQueryBuilder('settlement')
        .select('settlement.branch_id', 'branch_id')
        // 63HO6cBU — filial market ulushini to'lagan qatorda faqat HQ ulushi.
        .addSelect(BRANCH_PAYABLE_SUM_SQL, 'amount')
        .addSelect(
          `COALESCE(SUM(settlement.branch_amount) FILTER (WHERE ${PROVIDER_HELD_ROW_SQL}), 0)`,
          'provider_held',
        )
        .where('settlement.isDeleted = :isDeleted', { isDeleted: false })
        .andWhere('settlement.status IN (:...statuses)', {
          statuses: branchReceivableStatuses,
        })
        .groupBy('settlement.branch_id')
        .getRawMany<{
          branch_id: string | null;
          amount: string;
          provider_held?: string;
        }>(),
      this.orderSettlementRepo
        .createQueryBuilder('settlement')
        .select('settlement.market_id', 'market_id')
        // 63HO6cBU — market ulushini filial to'lagan qator endi qarz emas.
        .addSelect(MARKET_PAYABLE_SUM_SQL, 'amount')
        .where('settlement.isDeleted = :isDeleted', { isDeleted: false })
        .andWhere('settlement.market_id IS NOT NULL')
        .andWhere('settlement.status IN (:...statuses)', {
          statuses: activeStatuses,
        })
        .groupBy('settlement.market_id')
        .getRawMany<{ market_id: string; amount: string }>(),
    ]);

    // Qirqish YO'Q: manfiy qoldiq ham haqiqiy ma'lumot (HQ o'sha bo'g'inga
    // ustama to'lagan). Ilgari `Math.max(x, 0)` uni jimgina yo'qotardi.
    const providerHeld = branchRows.reduce(
      (sum, row) => sum + (Number(row.provider_held) || 0),
      0,
    );
    let hqAmount =
      branchRows
        .filter((row) => !row.branch_id)
        .reduce((sum, row) => sum + (Number(row.amount) || 0), 0) -
      providerHeld;
    const branches = branchRows
      .filter((row) => Boolean(row.branch_id))
      .map((row) => ({
        branch_id: String(row.branch_id),
        amount: Number(row.amount) || 0,
      }));
    const markets = marketRows.map((row) => ({
      market_id: String(row.market_id),
      amount: Number(row.amount) || 0,
    }));

    /**
     * TAQSIMLANMAGAN QOLDIQ AYIRILADI (`order_settlement_carry`). Bu naqd
     * kassada allaqachon yuqoriga ko'chgan, lekin hali hech bir butun
     * buyurtmani yopmagan. Ayirilmasa o'sha summa ham MAIN'da, ham zanjir
     * qarzida sanalardi (E2E 30-09: +95 000 soxta balans).
     *   • filial → HQ qoldig'i: filial qarzidan;
     *   • HQ kuryeri → HQ qoldig'i (`branch_id` NULL): HQ bandidan. Filial
     *     kuryerining qoldig'i zanjirga ta'sir qilmaydi — naqd hali filialda;
     *   • HQ → market qoldig'i: marketga qarzdan (oldindan to'langan).
     *
     * C10: tomoni HQ'ning o'zi bo'lgan `branch_to_hq` qoldig'i HISOBGA
     * OLINMAYDI (`resolveHqBranchId` izohi). HQ aniqlanmasa — avvalgidek.
     */
    const carries = await this.loadCarries();
    const hqBranchId = carries.some((carry) => carry.level === 'branch_to_hq')
      ? await this.resolveHqBranchId()
      : null;
    for (const carry of carries) {
      const amount = Number(carry.amount) || 0;
      const partyId = String(carry.party_id);
      if (carry.level === 'branch_to_hq') {
        if (hqBranchId && partyId === hqBranchId) {
          continue;
        }
        const row = branches.find((item) => item.branch_id === partyId);
        if (row) {
          row.amount -= amount;
        } else {
          branches.push({ branch_id: partyId, amount: -amount });
        }
      } else if (carry.level === 'courier_to_branch' && !carry.branch_id) {
        hqAmount -= amount;
      } else if (carry.level === 'hq_to_market') {
        const row = markets.find((item) => item.market_id === partyId);
        if (row) {
          row.amount -= amount;
        } else {
          markets.push({ market_id: partyId, amount: -amount });
        }
      }
    }

    // 63HO6cBU — (filial, market) qoldig'i: filial uni marketga allaqachon
    // to'lagan — filial qarzidan ham, HQ'ning marketga qarzidan ham ayiriladi.
    for (const carry of await this.loadBranchMarketCarries()) {
      const amount = Number(carry.amount) || 0;
      const branchRow = branches.find(
        (item) => item.branch_id === String(carry.branch_id),
      );
      if (branchRow) branchRow.amount -= amount;
      else
        branches.push({ branch_id: String(carry.branch_id), amount: -amount });
      const marketRow = markets.find(
        (item) => item.market_id === String(carry.market_id),
      );
      if (marketRow) marketRow.amount -= amount;
      else
        markets.push({ market_id: String(carry.market_id), amount: -amount });
    }

    const branchReceivable = branches.reduce((sum, row) => sum + row.amount, 0);
    const unappliedCarry = this.summarizeUnappliedCarries(carries, hqBranchId);

    return successRes(
      {
        // Zanjirda (kuryer yoki filial qo'lida) turgan va HQ'ga tegishli pul.
        chain_receivable: branchReceivable + hqAmount,
        // Filiallarga bog'langan qismi — operatsion kesim uchun.
        branch_receivable: branchReceivable,
        // HQ kuryerlari ushlab turgan qism.
        hq_receivable: hqAmount,
        market_payable: markets.reduce((sum, row) => sum + row.amount, 0),
        branches,
        markets,
        // Kargo qo'lidagi naqd, daftar bo'yicha. Kalit faqat bor bo'lsa qo'shiladi.
        ...(providerHeld ? { provider_held: providerHeld } : {}),
        // znD3KaZL — faqat KO'RSATKICH (yuqoridagi yig'indilarga qo'shimcha
        // ta'siri yo'q, ular qoldiqni allaqachon ayirgan). Qoldiq bo'lmasa
        // kalit qo'shilmaydi — javob shakli avvalgidek; finance yo'q kalitni
        // nol deb o'qiydi.
        ...(unappliedCarry.count ? { unapplied_carry: unappliedCarry } : {}),
      },
      200,
      'Financial balance settlement summary',
    );
  }

  /**
   * znD3KaZL — "Taqsimlanmagan qoldiq" ko'rsatkichi (`/financial-balance`).
   *
   * Kassada ko'chgan, lekin hali hech bir BUTUN buyurtmani yopmagan naqd —
   * bo'g'in bo'yicha jami va tomonlar ro'yxati. Ilgari bu farq hech qayerda
   * ko'rinmasdi: kuryer 550 000 topshirsa va daftar 300 000 ni yopsa,
   * 250 000 faqat yig'indilardan jimgina ayirilardi.
   *
   * ⚠️ BU FORMULA QISMI EMAS. `chain_receivable` / `market_payable` qoldiqni
   * yuqorida allaqachon ayirgan — bu raqamni holatga qo'shish ayni pulni
   * ikki marta sanash bo'lardi. Filial kuryerining qoldig'i ham shu yerda
   * (u zanjirga ta'sir qilmaydi, lekin kuryerning daftar qarzidan ayiriladi).
   * C10: HQ'ning o'z nomidagi `branch_to_hq` qoldig'i — yig'indilardagi kabi
   * — hisobga olinmaydi (haqiqiy naqd emas).
   */
  private summarizeUnappliedCarries(
    carries: OrderSettlementCarry[],
    hqBranchId: string | null,
  ) {
    const round2 = (value: number) => Math.round(value * 100) / 100;
    const byLevel: Record<SettlementLevel, number> = {
      courier_to_branch: 0,
      branch_to_hq: 0,
      hq_to_market: 0,
    };
    const items: Array<{
      level: SettlementLevel;
      party_id: string;
      branch_id: string | null;
      amount: number;
    }> = [];
    for (const carry of carries) {
      const level = carry.level as SettlementLevel;
      const amount = Number(carry.amount) || 0;
      const partyId = String(carry.party_id);
      if (
        !Object.prototype.hasOwnProperty.call(byLevel, level) ||
        !(amount > 0)
      ) {
        continue;
      }
      if (level === 'branch_to_hq' && hqBranchId && partyId === hqBranchId) {
        continue;
      }
      byLevel[level] += amount;
      items.push({
        level,
        party_id: partyId,
        branch_id: carry.branch_id ? String(carry.branch_id) : null,
        amount,
      });
    }
    items.sort((a, b) => b.amount - a.amount);
    return {
      total: round2(
        byLevel.courier_to_branch + byLevel.branch_to_hq + byLevel.hq_to_market,
      ),
      courier_to_branch: round2(byLevel.courier_to_branch),
      branch_to_hq: round2(byLevel.branch_to_hq),
      hq_to_market: round2(byLevel.hq_to_market),
      count: items.length,
      items,
    };
  }

  /**
   * Bitta filial uchun hisob-kitob yig'indisi — SQL `SUM` bilan (audit C1).
   *
   * ⚠️ NEGA KERAK BO'LDI. Manager paneli bu raqamlarni gateway'da hisoblardi:
   * `order.find_all` ni IKKI marta chaqirib (filial bo'yicha va kuryerlar
   * bo'yicha), har birida 5 000 tagacha buyurtmani (mahsulotlari bilan)
   * RabbitMQ orqali tortib olib, JS'da qo'shib chiqardi. Sana filtri esa
   * majburiy emas edi — ya'ni filialning jamlanma buyurtmalari 5 000 dan
   * oshgan kuni summa JIMGINA qirqilib, KAM ko'rsata boshlardi. Hech qanday
   * xato ham, log ham yo'q: pul raqami shunchaki noto'g'ri bo'lardi.
   *
   * Endi yig'indi ledgerdan, bazada hisoblanadi:
   *   • `branch_payable` — filial HQ'ga qancha qarz (PENDING + COURIER_SETTLED;
   *     HQ'ga topshirilgan buyurtmalar allaqachon BRANCH_SETTLED bo'lgani
   *     uchun o'z-o'zidan chiqib ketadi — ilgari to'langan summani alohida
   *     ayirish kerak edi va u sana oynasiga bog'liq edi);
   *   • `courier_receivable` — kuryerlar filialga qancha qarz (PENDING).
   */
  async getBranchSettlementSummary(data: {
    branch_id?: string | null;
    courier_ids?: string[];
  }) {
    const branchId = String(data?.branch_id ?? '').trim();
    const courierIds = (data?.courier_ids ?? [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean);

    const sumOf = async (
      column: 'branch_amount' | 'courier_amount',
      apply: (
        qb: ReturnType<Repository<OrderSettlement>['createQueryBuilder']>,
      ) => void,
      statuses: SettlementStatus[],
    ): Promise<number> => {
      const qb = this.orderSettlementRepo
        .createQueryBuilder('settlement')
        .select(
          // 63HO6cBU — filial market ulushini to'lagan qatorda faqat HQ ulushi.
          column === 'branch_amount'
            ? BRANCH_PAYABLE_SUM_SQL
            : `COALESCE(SUM(settlement.${column}), 0)`,
          'amount',
        )
        .where('settlement.isDeleted = :isDeleted', { isDeleted: false })
        .andWhere('settlement.status IN (:...statuses)', { statuses });
      apply(qb);
      const row = await qb.getRawOne<{ amount: string }>();
      return Number(row?.amount ?? 0) || 0;
    };

    const [branchPayable, courierReceivable] = await Promise.all([
      branchId
        ? sumOf(
            'branch_amount',
            (qb) =>
              qb.andWhere('settlement.branch_id = :branchId', { branchId }),
            [SettlementStatus.PENDING, SettlementStatus.COURIER_SETTLED],
          )
        : Promise.resolve(0),
      courierIds.length
        ? sumOf(
            'courier_amount',
            (qb) =>
              qb.andWhere('settlement.courier_id IN (:...courierIds)', {
                courierIds,
              }),
            [SettlementStatus.PENDING],
          )
        : Promise.resolve(0),
    ]);

    // Taqsimlanmagan qoldiqlar (`order_settlement_carry`) — o'sha naqd
    // allaqachon topshirilgan, menejer uni qayta so'ramasligi kerak.
    const carries = await this.loadCarries();
    const ownBranchCarries = branchId
      ? carries.filter(
          (row) =>
            row.level === 'branch_to_hq' && String(row.party_id) === branchId,
        )
      : [];
    // C10: HQ'ning o'z `branch_to_hq` qoldig'i hisobga olinmaydi.
    const isHqBranch =
      ownBranchCarries.length > 0 &&
      (await this.resolveHqBranchId()) === branchId;
    const branchCarry = isHqBranch
      ? 0
      : ownBranchCarries.reduce(
          (sum, row) => sum + (Number(row.amount) || 0),
          0,
        );
    const courierCarry = carries
      .filter(
        (row) =>
          row.level === 'courier_to_branch' &&
          courierIds.includes(String(row.party_id)),
      )
      .reduce((sum, row) => sum + (Number(row.amount) || 0), 0);

    // 63HO6cBU — filialning marketlarga to'lab, hali qatorga bog'lanmagan qismi.
    const branchMarketCarry = branchId
      ? (await this.loadBranchMarketCarries(branchId)).reduce(
          (sum, row) => sum + (Number(row.amount) || 0),
          0,
        )
      : 0;

    return successRes(
      {
        branch_id: branchId || null,
        branch_payable: branchPayable - branchCarry - branchMarketCarry,
        courier_receivable: courierReceivable - courierCarry,
      },
      200,
      'Branch settlement summary',
    );
  }

  /**
   * Bitta kuryerning topshirilmagan savdosi (PENDING) — HQ va filial
   * qismlariga ajratilgan (B4). FAQAT O'QIYDI.
   *
   * ⚠️ NEGA KERAK. Superadmin/admin kuryerdan pulni to'g'ridan-to'g'ri MAIN'ga
   * oladi, FIFO esa kuryerning BARCHA PENDING qatorlarini (filialidan qat'i
   * nazar) `createdAt` bo'yicha yopadi va holatni har qatorning `branch_id`
   * sidan hisoblaydi. Kuryerda filialga bog'langan qator bo'lsa, u
   * COURIER_SETTLED bo'lib qoladi — naqd esa MAIN'da (jonli tasdiqlangan:
   * soxta filial qarzi). Shu sabab gateway `branch_pending_count > 0` da pul
   * olishni rad etadi; u pul kuryer → filial → HQ yo'lidan keladi.
   *
   * Bitta GROUP BY: `settlement.branch_id` bo'yicha (NULL guruhi — HQ qismi),
   * shu bilan `branch_ids` ham ARRAY_AGG'siz olinadi. Summalar ishorali va
   * qirqilmaydi (kredit qatorlari ham kiradi) — boshqa yig'indilar kabi.
   * `carry_amount` — kuryerning taqsimlanmagan qoldig'i (`courier_to_branch`).
   * Bo'sh id → nollar, so'rov yuborilmaydi.
   *
   * ⚠️ CODE-28: qoldiq QAT'IY o'qiladi (`loadCourierCarryStrict`). Ilgari
   * `loadCarries` xatoni yutib `[]` qaytarardi — baza xatosida HQ kuryerining
   * "olinishi kerak" ko'rinishi qoldiqni jimgina tashlab yuborardi. Endi baza
   * xatosi RpcException 500 bo'lib chiqadi (gateway uni "tekshirib bo'lmadi"
   * deb ko'rsatadi), RMQ'da qayta navbatga qo'yilmaydi.
   */
  async getCourierSettlementScope(data: { courier_id?: string | null }) {
    const courierId = String(data?.courier_id ?? '').trim();
    if (!courierId) {
      return successRes(
        this.emptyCourierScope(),
        200,
        'Courier settlement scope',
      );
    }
    if (!/^\d+$/.test(courierId)) {
      this.badRequest("courier_id raqam ko'rinishida bo'lishi kerak");
    }

    try {
      return successRes(
        await this.computeCourierSettlementScope(courierId),
        200,
        'Courier settlement scope',
      );
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }
      this.logger.warn(
        `order.settlement.courier_scope failed (courier=${courierId}): ${(error as Error)?.message ?? error}`,
      );
      throw new RpcException({
        statusCode: 500,
        message:
          "Kuryer hisob-kitob holatini o'qib bo'lmadi (ma'lumotlar bazasi xatosi)",
      });
    }
  }

  private emptyCourierScope() {
    return {
      hq_pending_count: 0,
      hq_pending_amount: 0,
      branch_pending_count: 0,
      branch_pending_amount: 0,
      branch_ids: [] as string[],
      carry_amount: 0,
    };
  }

  /**
   * `getCourierSettlementScope` ning hisob qismi — `courierId` tekshirilgan
   * (raqam). Baza xatolari O'RALMAYDI: chaqiruvchi o'z xabari bilan o'raydi
   * (`getCourierTransferCheck` ham shuni ishlatadi). `handleDbError` tanigan
   * xatolar avvalgidek RpcException bo'lib chiqadi.
   */
  private async computeCourierSettlementScope(courierId: string) {
    const scope = this.emptyCourierScope();
    const rows = await this.orderSettlementRepo
      .createQueryBuilder('settlement')
      .select('settlement.branch_id', 'branch_id')
      // (SPEC v2) Sotuv qatorlari + kechiktirilgan E ning nol bo'lmagan kredit
      // qatori (−E). Kredit qator ham shu filialning ochiq hisobi: uni sanamasak,
      // kuryer kassasi boshqa yo'l bilan 0 ga kelganda (qo'lda to'ldirish,
      // manfiy carry) filialdan ko'chirish / HQ qabuli o'tib ketadi va keyingi
      // topshirish boshqa filialda B ning −E sini yeb qo'yadi. Summa — HAMMA turdan.
      .addSelect(
        `COUNT(*) FILTER (WHERE settlement.kind = 'sale' OR settlement.courier_amount <> 0)`,
        'count',
      )
      .addSelect('COALESCE(SUM(settlement.courier_amount), 0)', 'amount')
      .where('settlement.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('settlement.status = :status', {
        status: SettlementStatus.PENDING,
      })
      .andWhere('settlement.courier_id = :courierId', { courierId })
      .groupBy('settlement.branch_id')
      .getRawMany<{ branch_id: string | null; count: string; amount: string }>()
      .catch((error: unknown) => this.handleDbError(error));

    const branchIds = new Set<string>();
    for (const row of rows ?? []) {
      const count = Number(row.count) || 0;
      const amount = Number(row.amount) || 0;
      if (row.branch_id) {
        scope.branch_pending_count += count;
        scope.branch_pending_amount += amount;
        branchIds.add(String(row.branch_id));
      } else {
        scope.hq_pending_count += count;
        scope.hq_pending_amount += amount;
      }
    }
    scope.branch_ids = [...branchIds];
    // CODE-28: qat'iy o'qish — xato yutilmaydi (yuqoridagi izoh).
    scope.carry_amount = await this.loadCourierCarryStrict(courierId);

    return scope;
  }

  /**
   * R3 — kuryerni filialdan filialga o'tkazish tekshiruvi (order qismi).
   * FAQAT O'QIYDI; bloklash qarorini branch-service chiqaradi.
   *
   *   • PENDING savdo — `computeCourierSettlementScope` (`getCourierSettlementScope`
   *     ning hisob qismi, o'zgarishsiz qayta ishlatiladi);
   *   • `carry_amount` — o'sha hisobning `loadCourierCarryStrict` i (xato
   *     yutilmaydi);
   *   • qo'lidagi buyurtmalar — ushlovchi KURYER va yakunlanmagan, YOKI
   *     `courier_id` shu kuryer va yo'lda/kutilmoqda (qisman sotuvning bekor
   *     qoldig'i ham, qaytarilmagan bekorlar ham birinchi shartga tushadi);
   *   • ko'rib chiqilmagan qo'shimcha xarajat so'rovlari — tasdiqlansa sotuv
   *     yoki bekor KURYER nomidan qayta o'ynaladi, ya'ni kuryer puli o'zgaradi.
   *
   * ⚠️ Baza xatosi hech qachon yutilmaydi va RpcException'ga o'raladi — xom
   * xato RMQ'da qayta navbatga qo'yilib, handler ikki marta ishlardi.
   * `computeCourierSettlementScope` ning `handleDbError` i ham tanimagan
   * QueryFailedError'ni xom holda qayta otadi — u ham shu yerda o'raladi.
   */
  async getCourierTransferCheck(data: { courier_id?: string | null }) {
    const courierId = String(data?.courier_id ?? '').trim();
    if (!/^\d+$/.test(courierId)) {
      this.badRequest("courier_id raqam ko'rinishida bo'lishi kerak");
    }

    const ordersInHandQuery = () =>
      this.dataSource
        .getRepository(Order)
        .createQueryBuilder('o')
        .where('o.isDeleted = :isDeleted', { isDeleted: false })
        .andWhere(
          new Brackets((w) => {
            w.where(
              'o.holder_type = :courierHolder AND o.holder_courier_id = :courierId AND o.status NOT IN (:...doneStatuses)',
              {
                courierHolder: OrderHolderType.COURIER,
                courierId,
                doneStatuses: COURIER_DONE_ORDER_STATUSES,
              },
            ).orWhere(
              'o.courier_id = :courierId AND o.status IN (:...actionableStatuses)',
              {
                courierId,
                actionableStatuses: COURIER_ACTIONABLE_ORDER_STATUSES,
              },
            );
          }),
        );

    try {
      // `scope.carry_amount` — `loadCourierCarryStrict` (CODE-28: scope ham
      // endi qat'iy o'qiydi, alohida ikkinchi o'qish kerak emas).
      const [scope, ordersInHand, sampleRows, approvals] = await Promise.all([
        this.computeCourierSettlementScope(courierId),
        ordersInHandQuery().getCount(),
        ordersInHandQuery()
          .select('o.id', 'id')
          .addSelect('o.status', 'status')
          .orderBy('o.id', 'ASC')
          .limit(COURIER_TRANSFER_SAMPLE_LIMIT)
          .getRawMany<{ id: string; status: string }>(),
        /**
         * (hwTkXsGi) Faqat haqiqatda kutayotgan so'rovlar: buyurtmasi hali
         * «kutilmoqda» va shu kuryerda (ushlovchi yoki `courier_id` — sotuv
         * yo'li bilan bir xil). Ilgari buyurtmasi allaqachon sotilgan /
         * qaytarilgan eski so'rov ham sanalib, kuryerni o'tkazish va
         * filialdan chiqarish abadiy 409 bilan to'silardi.
         */
        /**
         * (SPEC v2) Kechiktirilgan (`deferred`) so'rov — buyurtma allaqachon
         * sotilgan/bekor qilingan, lekin tasdiqlansa KURYER kassasidan E
         * yechiladi: buyurtma holatidan qat'i nazar so'rovchi bo'yicha
         * sanaladi. Eski (`replay`) so'rovlar — avvalgi filtr bilan.
         */
        this.dataSource
          .getRepository(OrderExtraCostApproval)
          .createQueryBuilder('a')
          .innerJoin(Order, 'o', 'o.id = a.order_id')
          .where('a.requested_by_user_id = :courierId', { courierId })
          .andWhere('a.status = :pending AND a.isDeleted = :isDeleted', {
            pending: 'pending',
            isDeleted: false,
          })
          .andWhere(
            new Brackets((outer) => {
              outer
                .where('a.mode = :deferredMode', { deferredMode: 'deferred' })
                .orWhere(
                  new Brackets((replay) => {
                    replay
                      .where(
                        'o.isDeleted = :orderNotDeleted AND o.status = :waiting',
                        {
                          orderNotDeleted: false,
                          waiting: Order_status.WAITING,
                        },
                      )
                      .andWhere(
                        new Brackets((w) => {
                          w.where(
                            'o.holder_type = :courierHolder AND o.holder_courier_id = :courierId',
                            {
                              courierHolder: OrderHolderType.COURIER,
                              courierId,
                            },
                          ).orWhere('o.courier_id = :courierId', {
                            courierId,
                          });
                        }),
                      );
                  }),
                );
            }),
          )
          .getCount(),
      ]);

      return successRes(
        {
          ...scope,
          courier_id: courierId,
          pending_settlement_count:
            scope.hq_pending_count + scope.branch_pending_count,
          pending_settlement_amount:
            scope.hq_pending_amount + scope.branch_pending_amount,
          carry_amount: scope.carry_amount,
          orders_in_hand: Number(ordersInHand) || 0,
          orders_sample: (sampleRows ?? []).map((row) => ({
            id: String(row.id),
            status: String(row.status),
          })),
          pending_extra_cost_approvals: Number(approvals) || 0,
        },
        200,
        'Courier transfer check',
      );
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }
      this.logger.warn(
        `order.courier_transfer_check failed (courier=${courierId}): ${(error as Error)?.message ?? error}`,
      );
      throw new RpcException({
        statusCode: 500,
        message:
          "Kuryer o'tkazish tekshiruvini bajarib bo'lmadi (ma'lumotlar bazasi xatosi)",
      });
    }
  }

  /**
   * Kargo hisob-kitob qilganda uning buyurtmalarini "HQ'ga yetib keldi"
   * holatiga o'tkazadi (audit M5).
   *
   * FIFO emas, ANIQ RO'YXAT bo'yicha: remittance qaysi buyurtmalarni
   * yopganini `provider_receivables` allaqachon biladi, shuning uchun taxmin
   * qilishning keragi yo'q. Faqat kuryersiz va filialsiz (ya'ni haqiqatan
   * kargo yo'lidan kelgan) PENDING qatorlar o'zgaradi — ichki sotuvga
   * tegib ketmasligi uchun.
   */
  async markProviderSettledToHq(data: {
    order_ids?: string[];
    requester_id?: string;
  }) {
    const orderIds = (data?.order_ids ?? [])
      .map((id) => String(id ?? '').trim())
      .filter(Boolean);
    if (!orderIds.length) {
      return successRes({ settled_order_ids: [] }, 200, 'Nothing to settle');
    }

    const now = new Date();
    /**
     * fix3b (A4 ochiq masalasi): `branch_to_hq_by` — `bigint`. Integratsiya
     * `created_by` bo'lmasa `'system'` yuboradi; u Postgres'da 22P02 bilan
     * BUTUN update'ni yiqitardi (chaqiruvchi xatoni faqat ogohlantirish bilan
     * yutadi — qatorlar PENDING da qolib, rollback qo'riqchisi naqd HQ'ga
     * yetganini ko'rmasdi). `buildSettlementConfigs` dagi kabi: raqam
     * bo'lmasa `NULL` (ustun nullable).
     */
    const requesterId = String(data?.requester_id ?? '').trim();
    const settledBy = /^\d+$/.test(requesterId) ? requesterId : null;
    const result = await this.orderSettlementRepo
      .createQueryBuilder()
      .update(OrderSettlement)
      .set({
        status: SettlementStatus.BRANCH_SETTLED,
        courier_to_branch_at: now,
        branch_to_hq_at: now,
        branch_to_hq_by: settledBy,
      })
      .where('order_id IN (:...orderIds)', { orderIds })
      .andWhere('status = :status', { status: SettlementStatus.PENDING })
      .andWhere('courier_id IS NULL')
      .andWhere('branch_id IS NULL')
      .andWhere('is_deleted = :isDeleted', { isDeleted: false })
      // (SPEC v2) Faqat sotuv qatori — E qatorlari kargo puli emas.
      .andWhere('kind = :saleKind', { saleKind: 'sale' })
      .execute();

    return successRes(
      { settled_order_ids: orderIds, affected: result.affected ?? 0 },
      200,
      'Provider settlement advanced',
    );
  }

  /**
   * DxdZFdIk — kargo to'lovi (remittance) BEKOR qilinganda
   * `markProviderSettledToHq` ning teskarisi: o'sha buyurtmalar yana "HQ'ga
   * yetmagan" (PENDING) bo'ladi — aks holda kassa teskari yozilgan, qarz
   * qayta ochilgan, settlement esa naqd HQ'da deb turaverardi va marketga
   * to'lov FIFO'si kelmagan pulni yopib yuborardi.
   *
   * Faqat AYNAN o'sha yo'l o'zgartirgan qatorlar: kuryersiz, filialsiz,
   * BRANCH_SETTLED. Marketga to'lab bo'lingan (MARKET_SETTLED) qatorlar
   * o'zgarmaydi — ular javobda `market_settled_order_ids` da qaytadi.
   * Idempotent: takroriy chaqiruv PENDING qatorni topmaydi.
   */
  async revertProviderSettledToHq(data: {
    order_ids?: string[];
    requester_id?: string;
  }) {
    const orderIds = (data?.order_ids ?? [])
      .map((id) => String(id ?? '').trim())
      .filter((id) => /^\d+$/.test(id));
    if (!orderIds.length) {
      return successRes(
        { reverted_order_ids: [], affected: 0, market_settled_order_ids: [] },
        200,
        'Nothing to revert',
      );
    }

    /**
     * T6: FIFO endi o'z nomzodlarini FOR UPDATE (createdAt, id) tartibida
     * qulflaydi. Bulk UPDATE qatorlarni skan tartibida qulflab, `hq_to_market`
     * FIFO bilan deadlock berishi mumkin edi — avval AYNI tartibda SELECT …
     * FOR UPDATE, keyin UPDATE (bitta tranzaksiyada).
     */
    const result = await this.dataSource.transaction(async (tx) => {
      const rows = await tx
        .getRepository(OrderSettlement)
        .createQueryBuilder('s')
        .select(['s.id'])
        .where('s.order_id IN (:...orderIds)', { orderIds })
        .andWhere('s.status = :status', {
          status: SettlementStatus.BRANCH_SETTLED,
        })
        .andWhere('s.courier_id IS NULL')
        .andWhere('s.branch_id IS NULL')
        .andWhere('s.isDeleted = :isDeleted', { isDeleted: false })
        // (SPEC v2) E ning market qatori ham BRANCH_SETTLED va kuryersiz/
        // filialsiz — u kargo yo'li emas, tegilmaydi.
        .andWhere('s.kind = :saleKind', { saleKind: 'sale' })
        .orderBy('s.createdAt', 'ASC')
        .addOrderBy('s.id', 'ASC')
        .setLock('pessimistic_write')
        .getMany();
      if (!rows.length) return { affected: 0 };
      return tx
        .createQueryBuilder()
        .update(OrderSettlement)
        .set({
          status: SettlementStatus.PENDING,
          courier_to_branch_at: null,
          branch_to_hq_at: null,
          branch_to_hq_by: null,
        })
        .where('id IN (:...ids)', { ids: rows.map((row) => row.id) })
        .andWhere('status = :status', {
          status: SettlementStatus.BRANCH_SETTLED,
        })
        .execute();
    });

    const marketSettled = await this.orderSettlementRepo.find({
      where: {
        order_id: In(orderIds),
        status: SettlementStatus.MARKET_SETTLED,
        isDeleted: false,
        kind: 'sale',
      },
      select: { order_id: true },
    });

    return successRes(
      {
        reverted_order_ids: orderIds,
        affected: result.affected ?? 0,
        market_settled_order_ids: marketSettled.map((row) =>
          String(row.order_id),
        ),
      },
      200,
      'Provider settlement reverted',
    );
  }

  private static readonly MAIN_CASHBOX_USER_ID = '0';

  /** Ensure the singleton MAIN (HQ) cashbox exists before posting to it. */
  private async ensureMainCashbox(): Promise<void> {
    await rmqSend(
      this.financeClient,
      { cmd: 'finance.cashbox.create' },
      {
        user_id: OrderSettlementService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
      },
    ).catch(() => undefined);
  }

  /**
   * FIFO-allocate a lump-sum settlement payment to the oldest unsettled orders
   * for one participant, advancing each fully-covered order to the next leg and
   * posting its cashbox movements (atomic with the status update via outbox).
   * Whole-order allocation: an order is only settled when the remaining lump-sum
   * covers its full leg amount; the unallocated remainder is reported back.
   * Manfiy (kredit) oyoqlar lump-sum'ni OSHIRADI — naqd u bo'g'indan allaqachon
   * chiqib ketgan (qo'shimcha xarajat / onlayn to'lov) — va faqat kerak
   * bo'lganda tortiladi (pastdagi izohga qarang).
   */
  private async runFifoSettlement(params: {
    /**
     * Qoldiq kaliti. Berilsa, avvalgi taqsimlanmagan qoldiq lump-sum'ga
     * qo'shiladi va yangi qoldiq saqlanadi (`order_settlement_carry`).
     */
    carryLevel?: SettlementLevel;
    matchColumn: 'courier_id' | 'branch_id' | 'market_id';
    matchValue: string;
    fromStatus: SettlementStatus;
    /**
     * Keyingi holat QATOR BO'YICHA hisoblanadi. Sabab (audit M1): HQ sotuvida
     * filial bo'g'ini umuman yo'q — kuryer naqdni to'g'ridan-to'g'ri HQ'ga
     * topshiradi. Ilgari bu qatorlar `COURIER_SETTLED` da qotib qolardi va
     * `hq_to_market` (u `BRANCH_SETTLED` dan boshlanadi) ularni hech qachon
     * ko'rmasdi, ya'ni HQ sotuvlari uchun marketga hisob-kitob ledgeri abadiy
     * ochiq turardi.
     */
    toStatus: (settlement: OrderSettlement) => SettlementStatus;
    amountField: 'courier_amount' | 'branch_amount' | 'market_amount';
    lumpSum: number;
    requesterId: string;
    postLeg: (
      manager: EntityManager,
      settlement: OrderSettlement,
      amount: number,
    ) => Promise<void>;
    stamp: (now: Date, row: OrderSettlement) => Partial<OrderSettlement>;
    /**
     * M8 — advance tokenining "qo'llandi" belgisi (`ADVANCE_APPLIED_PATTERN`
     * izohi). Berilsa tranzaksiyaning BIRINCHI yozuvi sifatida kiritiladi va
     * commit bilan atomik bo'ladi; belgi allaqachon bo'lsa (boshqa commit
     * bo'lgan tranzaksiya) `AdvanceAlreadyAppliedError` otiladi va hech narsa
     * o'zgarmaydi. Kaskad chaqiruvlari bermaydi.
     */
    claimKey?: string;
    /**
     * C8 — FAQAT sof-nol yopish (`closeZeroCourierRows`). Lump-sum 0 bo'lishi
     * shart. Tranzaksiya ichida, qoldiq qatori QULFLANGANDAN keyin
     * tekshiriladi: qoldiq aynan 0 va `fromStatus` qatorlari yig'indisi aynan
     * 0 tiyin bo'lsagina FIFO ishlaydi va BARCHA qatorlar yopilishi shart.
     * MONEY-02: qoldiq musbat va yig'indiga AYNAN teng (butun tiyin) bo'lsa
     * ham — bunda oddiy FIFO sikli qoldiq bilan ishlaydi, qoldiq 0 bo'ladi.
     * Aks holda tranzaksiya qaytariladi va `rejected` da sabab qaytadi.
     */
    requireZeroNet?: boolean;
    /**
     * znD3KaZL — FAQAT `advanceSettlement` (haqiqiy kassa to'lovi) beradi.
     * Javobdagi `leftover` > 0 bo'lsa AYNAN shu tranzaksiyada FINANCE'ga
     * `finance.settlement.unapplied_recorded` outbox hodisasi yoziladi
     * (`enqueueUnappliedRecorded` izohi). `level` alohida beriladi: C10 HQ
     * tomonida `carryLevel` yo'q, lekin javobda qoldiq baribir bor.
     * Kaskad va sof-nol yopish bermaydi — ular kassa to'lovi emas.
     */
    unapplied?: { level: SettlementLevel; dedupEpoch: string };
    /**
     * 63HO6cBU (PR-C) — qator oyog'i `amountField` dan boshqacha hisoblansa
     * (filial market ulushini o'zi to'lagan qatorda `branch_to_hq` oyog'i =
     * branch_amount − market_amount).
     */
    legOf?: (settlement: OrderSettlement) => number;
  }): Promise<{
    settled_order_ids: string[];
    allocated: number;
    leftover: number;
    /** Yopilgan qatorlarning filial/market id lari — kaskad uchun. */
    touched: { branch_ids: string[]; market_ids: string[] };
    /** Faqat `requireZeroNet`: nega hech narsa yopilmadi. */
    rejected?: ZeroNetRejection;
    /**
     * znD3KaZL — `leftover` `order_settlement_carry` ga YOZILDIMI (ichki,
     * javobga chiqmaydi). `false` — qoldiq mexanizmi o'chiq (jadval yo'q
     * yoki C10 HQ tomoni): `leftover` hech qayerda saqlanmagan.
     */
    carryPersisted: boolean;
  }> {
    const lumpSum = Math.max(Number(params.lumpSum) || 0, 0);
    const carryEnabled = await this.resolveCarryEnabled(params);
    // lump-sum 0 bilan faqat qoldiqni qo'llash uchun chaqiriladi (kaskad).
    // Sof-nol yopish qoldiq jadvali bo'lmasa ham tranzaksiyaga kiradi.
    if (
      !params.matchValue ||
      (lumpSum <= 0 && !carryEnabled && !params.requireZeroNet)
    ) {
      return {
        settled_order_ids: [],
        allocated: 0,
        leftover: lumpSum,
        touched: { branch_ids: [], market_ids: [] },
        carryPersisted: false,
      };
    }
    if (params.requireZeroNet && lumpSum !== 0) {
      this.badRequest("Sof-nol yopishda lump-sum 0 bo'lishi kerak");
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    const settledOrderIds: string[] = [];
    const touchedBranches = new Set<string>();
    const touchedMarkets = new Set<string>();
    let allocated = 0;
    let carryBefore = 0;
    let newCarry = lumpSum;
    let carryPersisted = false;
    let zeroNetRejection: ZeroNetRejection | null = null;
    try {
      const tx = queryRunner.manager;
      const repo = tx.getRepository(OrderSettlement);

      // M8: token birinchi bo'lib "egallanadi" — parallel ikkinchi ishga
      // tushish UNIQUE indeksda shu tranzaksiya tugashini kutadi.
      if (params.claimKey) {
        await this.claimAdvanceToken(tx, params.claimKey);
      }

      /**
       * Avvalgi taqsimlanmagan qoldiq — qator QULFLANADI (bir tomonga ikki
       * to'lov parallel kelsa, ikkalasi bir qoldiqni ikki marta sarflamasin).
       */
      let carryRow: OrderSettlementCarry | null = null;
      const carryRepo = carryEnabled
        ? tx.getRepository(OrderSettlementCarry)
        : null;
      if (carryRepo && params.carryLevel) {
        await carryRepo
          .createQueryBuilder()
          .insert()
          .values({
            level: params.carryLevel,
            party_id: params.matchValue,
            branch_id: null,
            amount: 0,
          })
          .orIgnore()
          .execute();
        carryRow = await carryRepo.findOne({
          where: { level: params.carryLevel, party_id: params.matchValue },
          lock: { mode: 'pessimistic_write' },
        });
        // T6-BE-3: MANFIY qoldiq (to'lov qaytarilganda daftarning keyingi
        // bo'g'inga o'tib bo'lgan qismi — `retreatSettlement`) QIRQILMAYDI:
        // u kuryer/marketning qarzi, keyingi to'lov AVVAL uni yopadi.
        carryBefore = Number(carryRow?.amount ?? 0) || 0;
      }

      // T6: qatorlar FOR UPDATE — parallel `retreatSettlement` qayta ochgan
      // qatorni bu FIFO eski holat bilan bosib ketmasin (Postgres qulfdan
      // keyin `status` shartini qayta tekshiradi). Tartib retreat bilan bir xil.
      const candidates = await repo.find({
        where: {
          [params.matchColumn]: params.matchValue,
          status: params.fromStatus,
          isDeleted: false,
        } as Record<string, unknown>,
        order: { createdAt: 'ASC', id: 'ASC' },
        lock: { mode: 'pessimistic_write' },
      });

      // A3: hisob butun tiyinda (suzuvchi nuqta: aniq 879 621,39 topshirilsa
      // ham oxirgi qator 92 786,80000000005 sababli ochiq qolardi).
      let remaining = money2(lumpSum + carryBefore);
      const now = new Date();
      const advanceRow = async (row: OrderSettlement): Promise<void> => {
        await repo.update(
          { id: row.id, status: params.fromStatus },
          { status: params.toStatus(row), ...params.stamp(now, row) },
        );
        settledOrderIds.push(String(row.order_id));
        if (row.branch_id) touchedBranches.add(String(row.branch_id));
        if (row.market_id) touchedMarkets.add(String(row.market_id));
      };
      /**
       * MANFIY OYOQ = KREDIT, "qarz yo'q" EMAS (audit: qo'shimcha xarajat).
       *
       * Manfiy oyoq bu bo'g'indan naqd ALLAQACHON chiqib ketganini bildiradi:
       * bekor qilingan buyurtmaga yozilgan qo'shimcha xarajat, yoki onlayn
       * to'langan buyurtmada HQ qoplagan kuryer ulushi. Ya'ni topshiriladigan
       * lump-sum aynan shuncha KAM bo'ladi, daftar esa to'liq summani talab
       * qiladi. Ilgari bunday qator bepul o'tkazilar, lekin lump-sum'ga
       * QO'SHILMASDI — natijada eng eski to'lanmagan buyurtma ayni shu farq
       * tufayli abadiy PENDING bo'lib qotib qolardi (jonli misol: kuryer
       * kassasi 205 000, daftar 210 000 talab qildi, uchinchi buyurtmaga
       * AYNAN 5 000 so'm yetmadi).
       *
       * Kredit KECHIKTIRIB qo'llanadi: faqat eng eski to'lanmagan buyurtma
       * sig'masa, eng eskisidan boshlab tortiladi. Shu bois qisman to'lovda
       * kerak bo'lmagan kredit `leftover` ichida yonib ketmaydi — u keyingi
       * to'lovgacha o'z holicha turadi.
       *
       * ⚠️ Kreditlar yurishdan OLDIN ajratiladi. Xarajat odatda sotuvlardan
       * KEYIN yoziladi, ya'ni kredit qatori eng oxirgi bo'ladi — agar u faqat
       * navbat kelganda ko'rilsa, uni to'sib turgan buyurtmaga hech qachon
       * yetib bormasdi (jonli holat aynan shunday edi).
       */
      const legOf = (row: OrderSettlement): number =>
        params.legOf
          ? params.legOf(row)
          : Number(row[params.amountField] ?? 0) || 0;
      const credits = candidates.filter((row) => legOf(row) < 0);
      const payables = candidates.filter((row) => legOf(row) >= 0);
      /**
       * C8 — sof-nol yopish sharti. Qoldiq qatori yuqorida QULFLANGAN, ya'ni
       * parallel to'lov uni o'zgartira olmaydi. Summalar butun tiyinda —
       * suzuvchi nuqta qoldig'i "deyarli 0" ni 0 deb o'tkazib yubormasin.
       * Qoldiq xom qiymati tekshiriladi (`carryBefore` manfiyni 0 ga qirqadi).
       *
       * MONEY-02 — QOLDIQ QOPLAGAN holat (`carryCoveredTiyin`). Superadmin
       * topshirilgan sotuvni qaytarsa, kuryer topshirgan summa uning
       * qoldig'iga kredit bo'ladi. O'sha kuryer buyurtmani AYNI summaga qayta
       * sotsa kassasi 0 (Σ PENDING − qoldiq), lekin qatorni hech narsa yopa
       * olmasdi: 0 so'm topshirib bo'lmaydi, sof-nol yopish esa qoldiq 0
       * bo'lishini talab qilardi — kuryerni o'tkazish/chiqarish uning keyingi
       * to'lovigacha 409. Endi qoldiq musbat va yig'indiga AYNAN teng bo'lsa
       * (butun tiyin), qatorlar ODDIY FIFO sikli bilan yopiladi (pastda):
       * lump-sum 0, `remaining` = qoldiq. Natija kuryer to'lovi kelib, eski
       * qoldiq qatorlarni qoplagandagi bilan AYNAN bir xil (holatlar, `postLeg`
       * chaqiruvlari, kaskad), qoldiq esa 0. Qo'shimcha shart: har qator
       * qoldiq turgan filialniki (`branch_id`; HQ kuryerida NULL). Aks holda
       * bir filial kassasidagi naqd boshqa filial qatorini yopib, ikkala
       * filial daftarini buzardi (`carry_branch_mismatch`, hech narsa
       * o'zgarmaydi).
       */
      let carryCoveredTiyin: number | null = null;
      if (params.requireZeroNet) {
        const toTiyin = (value: number) => Math.round(value * 100);
        const netTiyin = candidates.reduce(
          (sum, row) => sum + toTiyin(legOf(row)),
          0,
        );
        const carryTiyin = toTiyin(Number(carryRow?.amount ?? 0) || 0);
        if (!candidates.length) {
          zeroNetRejection = 'no_pending_rows';
        } else if (carryTiyin > 0 && carryTiyin === netTiyin) {
          const carryBranch = String(carryRow?.branch_id ?? '').trim();
          if (
            candidates.some(
              (row) => String(row.branch_id ?? '').trim() !== carryBranch,
            )
          ) {
            zeroNetRejection = 'carry_branch_mismatch';
          } else {
            carryCoveredTiyin = carryTiyin;
          }
        } else if (carryTiyin !== 0) {
          zeroNetRejection = 'carry_not_zero';
        } else if (netTiyin !== 0) {
          zeroNetRejection = 'pending_amount_not_zero';
        }
        /**
         * Lump-sum 0, qoldiq 0, yig'indi 0 bo'lganda nol FIFO (pastdagi
         * sikl) aniq arifmetikada BARCHA qatorlarni yopadi: har musbat qator
         * uchun kreditlar yetadi, kreditlar esa oxirigacha tortiladi. Shu
         * natija bu yerda to'g'ridan-to'g'ri, `createdAt` tartibida, butun
         * tiyinda qo'llanadi — suzuvchi nuqta (masalan 0,1 + 0,2 − 0,3)
         * siklni yarim yo'lda to'xtatib qo'ymasin. `allocated` = 0 aniq.
         */
        if (!zeroNetRejection && carryCoveredTiyin === null) {
          for (const row of candidates) {
            await advanceRow(row);
          }
        }
      }
      // Sof-nol (C8) yo'lida sikl ishlamaydi — qatorlar yuqorida yopildi.
      // Qoldiq qoplagan holatda (MONEY-02) — oddiy FIFO bilan AYNAN bir xil.
      const fifoRows =
        params.requireZeroNet && carryCoveredTiyin === null ? [] : payables;
      for (const settlement of fifoRows) {
        const legAmount = money2(legOf(settlement));
        // Strict FIFO (Faza 4 / Audit I16): if the OLDEST still-unsettled order's
        // leg does not fully fit in the remaining lump-sum, STOP — never skip
        // ahead to settle a newer, smaller order before an older one. Skipping
        // violates oldest-first accounting and lets a deliberate resubmit
        // over-allocate to the next orders. Zero-amount legs (nothing owed at
        // this hop) still advance for free without consuming the lump-sum.
        const pulled: OrderSettlement[] = [];
        while (legAmount > remaining && credits.length) {
          const credit = credits.shift() as OrderSettlement;
          pulled.push(credit);
          remaining = money2(remaining - legOf(credit));
        }
        if (legAmount > remaining && legAmount > 0) {
          // Tortilgan kreditlar YOZILMAYDI: bu qator baribir sig'madi, demak
          // kredit sarflanmagan holicha qolishi kerak.
          break;
        }
        for (const credit of pulled) {
          await advanceRow(credit);
          allocated = money2(allocated + legOf(credit));
        }
        await advanceRow(settlement);
        if (legAmount > 0) {
          await params.postLeg(tx, settlement, legAmount);
          remaining = money2(remaining - legAmount);
          allocated = money2(allocated + legAmount);
        }
      }

      // C8: hammasi yoki hech narsa — yopilmay qolgan qator bo'lsa, yopilgan
      // qism sof-nol emas edi (naqdsiz yopilgan bo'lardi).
      if (
        params.requireZeroNet &&
        !zeroNetRejection &&
        settledOrderIds.length !== candidates.length
      ) {
        zeroNetRejection = 'not_fully_closed';
      }

      /**
       * Yangi qoldiq = (lump-sum + eski qoldiq) − haqiqatan yopilgan summa.
       * `remaining` EMAS: tortilib, lekin yozilmay qolgan kreditlar uni
       * sun'iy oshirgan bo'lishi mumkin.
       */
      newCarry =
        carryBefore < 0
          ? Math.round((lumpSum + carryBefore - allocated) * 100) / 100
          : Math.max(money2(lumpSum + carryBefore - allocated), 0);
      // MONEY-02: hammasi yopildi, yig'indi qoldiqqa butun tiyinda teng —
      // qoldiq to'liq sarflandi (suzuvchi nuqta qoldig'i yozilmasin).
      if (carryCoveredTiyin !== null && !zeroNetRejection) {
        allocated = carryCoveredTiyin / 100;
        newCarry = 0;
      }
      if (carryRepo && carryRow && !zeroNetRejection) {
        // Kuryer bo'g'ini: naqd HQ'ga to'g'ridan-to'g'ri yetganmi (HQ kuryeri,
        // `branch_id` NULL) — balans shunga qarab ayiradi.
        let carryBranchId = carryRow.branch_id ?? null;
        if (params.carryLevel === 'courier_to_branch') {
          const sample =
            candidates[0] ??
            (await repo.findOne({
              // (SPEC v2) faqat sotuv qatori: tasdiqda keyin yozilgan E qatori
              // eski filialdagi buyurtmaniki bo'lishi mumkin.
              where: { courier_id: params.matchValue, kind: 'sale' } as Record<
                string,
                unknown
              >,
              order: { createdAt: 'DESC' },
            }));
          if (sample) {
            carryBranchId = sample.branch_id ? String(sample.branch_id) : null;
          }
        }
        await carryRepo.update(
          { id: carryRow.id },
          { amount: newCarry, branch_id: carryBranchId },
        );
        carryPersisted = true;
      }

      // Javobdagi `leftover` (pastdagi `return` bilan AYNAN bir xil ifoda).
      const leftoverOut = carryEnabled
        ? newCarry
        : Math.max(lumpSum - allocated, 0);

      if (params.claimKey && !zeroNetRejection) {
        // Belgiga natija yoziladi — qayta ishga tushgan handler AYNAN shuni
        // qaytaradi (tashxis uchun).
        await tx.getRepository(IdempotencyKey).update(
          { key: params.claimKey },
          {
            response: {
              settled_order_ids: uniqueOrderIds(settledOrderIds),
              allocated,
              leftover: leftoverOut,
            },
          },
        );
      }

      if (params.unapplied && !zeroNetRejection && leftoverOut > 0) {
        await this.enqueueUnappliedRecorded(tx, {
          level: params.unapplied.level,
          actorId: params.matchValue,
          leftover: leftoverOut,
          dedupEpoch: params.unapplied.dedupEpoch,
          lumpSum,
          allocated,
          carryPersisted,
          settledCount: uniqueOrderIds(settledOrderIds).length,
        });
      }

      if (zeroNetRejection) {
        // C8: shart bajarilmadi — hech narsa o'zgarmaydi.
        await queryRunner.rollbackTransaction();
      } else {
        await queryRunner.commitTransaction();
      }
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    if (zeroNetRejection) {
      return {
        settled_order_ids: [],
        allocated: 0,
        leftover: 0,
        touched: { branch_ids: [], market_ids: [] },
        rejected: zeroNetRejection,
        carryPersisted: false,
      };
    }

    return {
      // (SPEC v2) Buyurtmalar ro'yxati — takrorsiz: kechiktirilgan E da bitta
      // buyurtmaning sotuv va E qatorlari birga yopiladi («2 ta buyurtma»
      // emas). Qatorlar soni (C8 tekshiruvi) yuqorida xom massivda.
      settled_order_ids: uniqueOrderIds(settledOrderIds),
      allocated,
      // Qoldiq mexanizmi yoqilgan bo'lsa — saqlangan qoldiq (keyingi to'lovga
      // o'tadi); aks holda avvalgidek taqsimlanmagan summa.
      leftover: carryEnabled ? newCarry : Math.max(lumpSum - allocated, 0),
      touched: {
        branch_ids: [...touchedBranches],
        market_ids: [...touchedMarkets],
      },
      carryPersisted,
    };
  }

  /**
   * znD3KaZL — FIFO qoldig'i haqidagi hodisani FINANCE'ga outbox orqali,
   * advance tranzaksiyasining O'ZIDA navbatga qo'yish.
   *
   * ⚠️ NEGA SHU YERDA. Advance ikki yo'l bilan keladi: finance'ning tezkor
   * yo'li (commit'dan keyin `send`, javobni o'qiydi) va finance outbox relay
   * (javobni TASHLAB yuboradi). Tezkor yo'l timeout bo'lsa yoki finance
   * yiqilsa, qoldiq faqat relay orqali qo'llanadi — finance uni hech qachon
   * ko'rmasdi va `finance_settlement_unapplied` yozuvi paydo bo'lmasdi.
   * Qoldiqni aniq biladigan yagona joy — shu tranzaksiya: hodisa FIFO
   * natijasi bilan ATOMIK (rollback bo'lsa hodisa ham yo'q; M8 takrorida
   * FIFO ishlamaydi — hodisa ham qayta yozilmaydi). Finance yozuvni
   * `(level, actor_id, dedup_epoch)` bo'yicha idempotent qo'shadi, ya'ni
   * tezkor yo'l bilan ikkalasi ham yozsa — bitta qator.
   *
   * Bu faqat KO'RSATKICH/AUDIT: kassa harakatlari va qoldiq mexanizmi
   * (`order_settlement_carry`, keyingi to'lovga qo'shish) o'zgarmaydi.
   * `outbox` yo'q (eski spec) — hech narsa qilinmaydi. Enqueue xatosi
   * tranzaksiyani qaytaradi (advance xato bilan tugaydi, M8 kaliti `failed`,
   * finance outbox'i advance'ni keyinroq qayta yuboradi) — hodisa daftar
   * bilan birga yoki umuman yozilmaydi.
   */
  private async enqueueUnappliedRecorded(
    tx: EntityManager,
    input: {
      level: SettlementLevel;
      actorId: string;
      leftover: number;
      dedupEpoch: string;
      lumpSum: number;
      allocated: number;
      carryPersisted: boolean;
      settledCount: number;
    },
  ): Promise<void> {
    if (!this.outbox) {
      return;
    }
    const round2 = (value: number) => Math.round(value * 100) / 100;
    const amount = round2(input.leftover);
    if (!(amount > 0)) {
      return;
    }
    await this.outbox.enqueue(
      'FINANCE',
      SETTLEMENT_UNAPPLIED_RECORDED_PATTERN,
      {
        level: input.level,
        actor_id: String(input.actorId),
        amount,
        dedup_epoch: input.dedupEpoch,
        // Faqat tashxis (finance logida) — jadvalga yozilmaydi.
        lump_sum: round2(input.lumpSum),
        allocated: round2(input.allocated),
        carry_persisted: input.carryPersisted,
        settled_count: input.settledCount,
      },
      { manager: tx },
    );
  }

  /**
   * Bu FIFO chaqiruvida qoldiq mexanizmi yoqiladimi.
   *
   *   • C8 sof-nol yopish — QAT'IY (yutilgan xatodan qolgan `false` kesh
   *     qoldiqni "yo'q" deb ko'rsatmasin);
   *   • znD3KaZL — haqiqiy to'lov (M8 tokenli advance, `claimKey`) ham
   *     QAT'IY. ⚠️ NEGA. `isCarryEnabled` tekshiruv xatosini yutib `false`
   *     ni 60 soniya keshlaydi. O'sha oynada kelgan har to'lov qoldiqsiz
   *     ishlardi: kassa pulni ko'chirgan, FIFO esa sig'magan qoldiqni hech
   *     qayerga yozmasdan tashlab yuborardi (kartadagi "jim yo'qolish" ning
   *     aynan o'zi) — keyin hech qanday urinish uni tiklay olmasdi. Endi
   *     tekshiruv xatosi RpcException 500: tranzaksiya ochilmaydi, M8 kaliti
   *     `failed`, outbox AYNAN shu to'lovni keyinroq qayta yuboradi.
   *     Jadval haqiqatan yo'q (migratsiya ishlamagan) — avvalgidek `false`;
   *   • qolganlari (kaskad, tokensiz eski chaqiruvchi) — avvalgidek
   *     fail-open: lump-sum 0 bo'lgani uchun u yerda yo'qoladigan naqd yo'q.
   */
  private async resolveCarryEnabled(params: {
    carryLevel?: SettlementLevel;
    matchValue: string;
    claimKey?: string;
    requireZeroNet?: boolean;
  }): Promise<boolean> {
    if (!params.carryLevel) {
      return false;
    }
    if (params.requireZeroNet) {
      return this.isCarryTableStrict();
    }
    if (!params.claimKey) {
      return this.isCarryEnabled();
    }
    try {
      return await this.isCarryTableStrict();
    } catch (error) {
      this.logger.warn(
        `order.settlement.advance: qoldiq jadvalini tekshirib bo'lmadi (znD3KaZL) level=${params.carryLevel} match=${params.matchValue}: ${(error as Error)?.message ?? error}`,
      );
      throw new RpcException({
        statusCode: 500,
        message:
          "Taqsimlanmagan qoldiq jadvalini tekshirib bo'lmadi — hisob-kitob keyinroq qayta uriniladi",
      });
    }
  }

  /**
   * M8 — advance tokenini FIFO tranzaksiyasi ichida "egallash". UNIQUE
   * buzilishi (23505) = token boshqa, commit bo'lgan tranzaksiyada
   * qo'llangan → `AdvanceAlreadyAppliedError`.
   */
  private async claimAdvanceToken(
    tx: EntityManager,
    key: string,
    pattern: string = ADVANCE_APPLIED_PATTERN,
  ): Promise<void> {
    try {
      await tx.getRepository(IdempotencyKey).insert({
        key,
        pattern,
        status: 'completed',
        completed_at: new Date(),
      });
    } catch (error) {
      const code =
        (error as { code?: string })?.code ??
        (error as { driverError?: { code?: string } })?.driverError?.code;
      if (error instanceof QueryFailedError && code === PG_UNIQUE_VIOLATION) {
        throw new AdvanceAlreadyAppliedError(key);
      }
      throw error;
    }
  }

  /** M8 — token belgisi kaliti (token uzunligidan qat'i nazar 97 belgi). */
  private advanceAppliedKey(
    token: string,
    pattern: string = ADVANCE_APPLIED_PATTERN,
  ): string {
    return `${pattern}:${createHash('sha256').update(token).digest('hex')}`;
  }

  /**
   * M8 — token allaqachon qo'llanganmi. Ha bo'lsa o'sha natija (`replayed:
   * true` bilan) qaytadi, aks holda `null`. Baza xatosi YUTILMAYDI — handler
   * yiqiladi va keyingi urinish (reclaimFailed) qayta tekshiradi.
   */
  private async findAppliedAdvance(key: string) {
    const row = await this.dataSource
      .getRepository(IdempotencyKey)
      .findOne({ where: { key } });
    if (!row) {
      return null;
    }
    const stored =
      row.response && typeof row.response === 'object'
        ? (row.response as Record<string, unknown>)
        : {};
    return successRes(
      { ...stored, replayed: true },
      200,
      'Settlement already advanced',
    );
  }

  /**
   * KASKAD: bir bo'g'inda buyurtmalar yopilgach, keyingi bo'g'inda shu
   * tomonlar uchun kutib turgan qoldiq bo'lsa, u darhol qo'llanadi
   * (lump-sum 0). Masalan filial HQ'ga oldinroq ortiqcha topshirgan bo'lsa,
   * kuryer qolgan pulni topshirgan zahoti o'sha buyurtmalar BRANCH_SETTLED
   * bo'ladi — keyingi to'lovni kutmasdan. Best-effort: xato asosiy to'lovni
   * buzmaydi, qoldiq keyingi to'lovda baribir qo'llanadi.
   */
  private async applyPendingCarries(
    level: SettlementLevel,
    partyIds: string[],
    configs: Record<
      SettlementLevel,
      Omit<
        Parameters<OrderSettlementService['runFifoSettlement']>[0],
        'matchValue' | 'lumpSum' | 'requesterId' | 'postLeg'
      >
    >,
    requesterId: string,
  ): Promise<void> {
    if (!partyIds.length) {
      return;
    }
    // Faqat MUSBAT qoldiq qatorlarni yopa oladi (manfiysi — qarz).
    const carries = (await this.loadCarries(level)).filter(
      (row) => (Number(row.amount) || 0) > 0,
    );
    const withCarry = partyIds.filter((id) =>
      carries.some((row) => String(row.party_id) === id),
    );
    for (const partyId of withCarry) {
      try {
        const result = await this.runFifoSettlement({
          ...configs[level],
          matchValue: partyId,
          lumpSum: 0,
          requesterId,
          postLeg: async () => {},
        });
        if (level === 'branch_to_hq') {
          await this.applyPendingCarries(
            'hq_to_market',
            result.touched.market_ids,
            configs,
            requesterId,
          );
        }
      } catch {
        // Best-effort — qoldiq keyingi to'lovda qo'llanadi.
      }
    }
  }

  /**
   * (SPEC v2 §3.7) Kechiktirilgan qo'shimcha xarajat tasdiqlangach —
   * «turtki»: E qatorlari (−E) paydo bo'ldi, oldin to'lov to'xtab qolgan
   * (qoldiq — carry — saqlangan) tomonlar uchun mavjud qoldiq darhol
   * qo'llanadi: kuryer → filial → HQ → market (`advanceSettlement` kaskadi
   * bilan bir xil). Pul ko'chirmaydi, faqat holat; musbat qoldiq bo'lmasa
   * hech narsa qilmaydi (idempotent). Best-effort — xato yutiladi, qoldiq
   * keyingi to'lovda baribir qo'llanadi.
   */
  async nudgeExtraCostSettlement(data: {
    courier_id?: string | null;
    branch_id?: string | null;
    market_id?: string | null;
    requester_id?: string | null;
  }): Promise<void> {
    const requesterId = String(data?.requester_id ?? 'system');
    const clean = (value: string | null | undefined) => {
      const id = String(value ?? '').trim();
      return /^\d+$/.test(id) ? id : null;
    };
    const courierId = clean(data?.courier_id);
    const branchId = clean(data?.branch_id);
    const marketId = clean(data?.market_id);
    try {
      const configs = this.buildSettlementConfigs(requesterId);
      if (courierId) {
        await this.applyPendingCarries(
          'courier_to_branch',
          [courierId],
          configs,
          requesterId,
        );
      }
      if (branchId) {
        // C10: HQ nomidagi qoldiq qo'llanmaydi (advanceSettlement kabi).
        const hqBranchId = await this.resolveHqBranchId();
        if (branchId !== hqBranchId) {
          await this.applyPendingCarries(
            'branch_to_hq',
            [branchId],
            configs,
            requesterId,
          );
        }
      }
      if (marketId) {
        await this.applyPendingCarries(
          'hq_to_market',
          [marketId],
          configs,
          requesterId,
        );
      }
    } catch (error) {
      this.logger.warn(
        `extra cost settlement nudge failed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * Advance the per-order FIFO settlement ledger WITHOUT posting any cashbox leg.
   * The production cash path (finance.cashbox.payment_courier/branch_to_main/
   * market) already moves the cashbox balances; this keeps order_settlement in
   * lock-step so that (a) the settlement-aware rollback guard (isSettledToHq)
   * actually reflects real-world cash position in production, and (b) the legacy
   * order.settlement.* cashbox path becomes a no-op for already-advanced rows
   * (its candidates are filtered by fromStatus), so the two paths can never
   * double-post the same handover. (Audit I1/I2.)
   */
  async advanceSettlement(data: {
    level:
      | 'courier_to_branch'
      | 'branch_to_hq'
      | 'hq_to_market'
      | 'branch_to_market';
    match_value: string;
    amount: number;
    requester_id?: string;
    request_id?: string;
  }) {
    if (data?.level === 'branch_to_market') {
      return this.advanceBranchToMarket(data);
    }
    const requesterId = String(data?.requester_id ?? 'system');
    const matchValue = String(data?.match_value ?? '').trim();
    const amount = Number(data?.amount ?? 0);
    if (!matchValue || !(amount > 0)) {
      return successRes(
        { settled_order_ids: [], allocated: 0, leftover: amount },
        200,
        'No settlement to advance',
      );
    }

    // State-only: the cashbox was already moved by the finance payment path.
    const noPost = async (): Promise<void> => {};

    const configs = this.buildSettlementConfigs(requesterId);
    const cfg = configs[data.level];
    if (!cfg) {
      this.badRequest(`Invalid settlement level: ${String(data?.level)}`);
    }

    /**
     * M8 — token allaqachon qo'llangan bo'lsa (commit o'tgan, lekin javob /
     * `markCompleted` yo'qolgan va handler qayta ishga tushgan) hech narsa
     * qilinmaydi: o'sha natija qaytadi. Token bo'lmasa (eski chaqiruvchi)
     * xatti-harakat avvalgidek.
     */
    const token = String(data?.request_id ?? '').trim();
    const appliedKey = token ? this.advanceAppliedKey(token) : undefined;
    if (appliedKey) {
      const applied = await this.findAppliedAdvance(appliedKey);
      if (applied) {
        this.logger.warn(
          `order.settlement.advance replay ignored (already applied): level=${data.level} match=${matchValue}`,
        );
        return applied;
      }
    }

    /**
     * C10: tomoni HQ'ning o'zi bo'lgan "filial → HQ" to'lovi qoldiq
     * mexanizmisiz ishlaydi — qoldiq SAQLANMAYDI va eski qoldiq qo'shilmaydi,
     * ya'ni qoldiq paydo bo'lishidan oldingidek (FIFO butun qatorlarni yopadi,
     * ortgani `leftover` da qaytadi, xolos). Sabab — `resolveHqBranchId`
     * izohida. HQ aniqlanmasa (`null`) tomon HQ deb taxmin QILINMAYDI:
     * qoldiq avvalgidek saqlanadi — oddiy filialning qoldig'ini yo'qotish
     * (E2E 30-09 dagi +95 000 xatosi) HQ nomidagi ortiqcha qatordan
     * xavfliroq, u qator esa yig'indilarda baribir e'tiborsiz qoladi.
     */
    const isHqBranchParty =
      data.level === 'branch_to_hq' &&
      (await this.resolveHqBranchId()) === matchValue;

    let result: Awaited<
      ReturnType<OrderSettlementService['runFifoSettlement']>
    >;
    try {
      result = await this.runFifoSettlement({
        carryLevel: isHqBranchParty ? undefined : cfg.carryLevel,
        matchColumn: cfg.matchColumn,
        matchValue,
        fromStatus: cfg.fromStatus,
        toStatus: cfg.toStatus,
        amountField: cfg.amountField,
        // 63HO6cBU — filial to'lagan qatorning oyog'i / HQ to'lovi filtri.
        legOf: 'legOf' in cfg ? cfg.legOf : undefined,
        lumpSum: amount,
        requesterId,
        postLeg: noPost,
        stamp: cfg.stamp,
        claimKey: appliedKey,
        // znD3KaZL: `dedup_epoch` = finance to'lov tokeni (`request_id`) —
        // finance tezkor yo'li ham AYNAN shu kalit bilan yozadi. Token yo'q
        // (eski chaqiruvchi; tezkor yo'l ham yo'q) — bir martalik kalit.
        unapplied: {
          level: data.level,
          dedupEpoch: token || `no-token:${randomUUID()}`,
        },
      });
    } catch (error) {
      // M8: parallel ishga tushgan ikkinchi nusxa — birinchisi commit bo'ldi.
      if (error instanceof AdvanceAlreadyAppliedError && appliedKey) {
        this.logger.warn(
          `order.settlement.advance concurrent replay ignored: level=${data.level} match=${matchValue}`,
        );
        return (
          (await this.findAppliedAdvance(appliedKey)) ??
          successRes(
            {
              settled_order_ids: [],
              allocated: 0,
              leftover: 0,
              replayed: true,
            },
            200,
            'Settlement already advanced',
          )
        );
      }
      throw error;
    }

    // Keyingi bo'g'inda kutib turgan qoldiqlarni darhol qo'llash (kaskad).
    if (data.level === 'courier_to_branch') {
      // C10: HQ nomidagi (eski) `branch_to_hq` qoldig'i kaskadda ham
      // qo'llanmaydi — u haqiqiy naqd emas (yuqoridagi izoh).
      const hqBranchId = result.touched.branch_ids.length
        ? await this.resolveHqBranchId()
        : null;
      await this.applyPendingCarries(
        'branch_to_hq',
        result.touched.branch_ids.filter((id) => id !== hqBranchId),
        configs,
        requesterId,
      );
      // HQ kuryeri: qatorlar to'g'ridan-to'g'ri BRANCH_SETTLED bo'ldi.
      await this.applyPendingCarries(
        'hq_to_market',
        result.touched.market_ids,
        configs,
        requesterId,
      );
      // 63HO6cBU — filialning (X, M) qoldiqlari yangi (X, M) qatorlariga.
      await this.applyBranchMarketCarries(
        result.touched.branch_ids.filter((id) => id !== hqBranchId),
        requesterId,
      );
    } else if (data.level === 'branch_to_hq') {
      await this.applyPendingCarries(
        'hq_to_market',
        result.touched.market_ids,
        configs,
        requesterId,
      );
    }

    this.logAdvanceLeftover(data.level, matchValue, amount, result, {
      hqBranchParty: isHqBranchParty,
    });

    // jtB0i4y3 — FIFO tranzaksiyasi COMMIT bo'lgandan keyin (M8 takrori va
    // xato yo'llari yuqorida qaytadi — ular jurnalga tushmaydi).
    await this.auditSettlement({
      level: data.level,
      matchValue,
      amount,
      requesterId,
      requestId: token || null,
      result,
    });

    // `touched` / `carryPersisted` — ichki ma'lumot, javobga chiqmaydi
    // (javob shakli M8 belgisida saqlanadigan bilan bir xil qoladi).
    const publicResult: Partial<typeof result> = { ...result };
    delete publicResult.touched;
    delete publicResult.carryPersisted;
    return successRes(publicResult, 200, 'Settlement advanced');
  }

  /**
   * 63HO6cBU (P0, PR-C) — `branch_to_market`: filial menejeri X filial
   * kassasidan M marketga to'ladi («Marketga to'lov», `match_value` =
   * `"X:M"`). Kassa allaqachon ko'chgan (finance) — bu yerda faqat daftar.
   *
   * BITTA bo'g'in (ilgari ikki mustaqil FIFO: `branch_to_hq` X bo'yicha HAR
   * market qatorini, `hq_to_market` M bo'yicha HAR filial / HQ qatorini
   * yopardi). Faqat FILIAL ULUSHI qatorlari (`getBranchMarketShare` bilan
   * AYNAN bir xil filtr):
   *   order.home_branch_id = X AND settlement.branch_id = X AND market_id = M
   *   AND status = COURIER_SETTLED AND market_paid_by_branch_at IS NULL
   *
   * Qatorlar FIFO (createdAt, id) bilan to'lanadi: avval kreditlar (manfiy
   * market_amount — ulushni kamaytiradi, to'liq belgilanadi), keyin har
   * qatorga `min(qoldiq, market_amount − to'langan)` — QISMAN to'lov qatorning
   * O'ZIDA (`market_paid_by_branch_amount`) saqlanadi, to'liq bo'lsa
   * `market_paid_by_branch_at`. Holat COURIER_SETTLED qoladi. Shu bois:
   *   • ulush darhol to'langan summaga kamayadi (ketma-ket kichik to'lovlar
   *     yig'indisi ulushdan oshmaydi — gateway har to'lovni ulush bilan
   *     solishtiradi);
   *   • «HQ ga berilishi kerak» = Σ (branch_amount − to'langan) — to'langan
   *     summaga kamayadi; filial HQ'ga topshirganda qator to'liq bo'lsa
   *     MARKET_SETTLED, qisman bo'lsa BRANCH_SETTLED va HQ marketga faqat
   *     qolganini (market_amount − to'langan) to'laydi;
   *   • to'lov boshqa market / filial qatorlariga HECH QACHON o'tmaydi.
   * Barcha (X, M) qatorlari to'langandan keyin ortgan qism (faqat parallel
   * so'rov poygasi) — `order_settlement_branch_market_carry` (X, M): keyingi
   * (X, M) qatorlariga qo'llanadi (yangi qator paydo bo'lganda ham — kaskad).
   *
   * Idempotent: `request_id` (M8 belgisi) — takror / parallel nusxa ikki
   * marta yozmaydi.
   */
  private async advanceBranchToMarket(data: {
    match_value: string;
    amount: number;
    requester_id?: string;
    request_id?: string;
  }) {
    const party = parseBranchMarketParty(data?.match_value);
    const amount = money2(Number(data?.amount ?? 0));
    if (!party || !(amount > 0)) {
      this.badRequest(
        "branch_to_market: match_value '<filial>:<market>' va musbat summa bo'lishi kerak",
      );
    }
    const requesterId = String(data?.requester_id ?? 'system');
    const token = String(data?.request_id ?? '').trim();
    const appliedKey = token ? this.advanceAppliedKey(token) : undefined;
    if (appliedKey) {
      const applied = await this.findAppliedAdvance(appliedKey);
      if (applied) {
        this.logger.warn(
          `order.settlement.advance replay ignored (already applied): level=branch_to_market match=${party.branchId}:${party.marketId}`,
        );
        return applied;
      }
    }
    let result: {
      settled_order_ids: string[];
      allocated: number;
      leftover: number;
    };
    try {
      result = await this.runBranchToMarket({
        ...party,
        amount,
        requesterId,
        claimKey: appliedKey,
      });
    } catch (error) {
      if (error instanceof AdvanceAlreadyAppliedError && appliedKey) {
        return (
          (await this.findAppliedAdvance(appliedKey)) ??
          successRes(
            {
              settled_order_ids: [],
              allocated: 0,
              leftover: 0,
              replayed: true,
            },
            200,
            'Settlement already advanced',
          )
        );
      }
      throw error;
    }
    if (result.leftover > 0) {
      this.logger.warn(
        `branch_to_market ${party.branchId}:${party.marketId}: ${result.leftover} so'm (X, M) qoldig'iga — filial ulushidan ortiq to'lov (parallel so'rov?)`,
      );
    }
    await this.auditSettlement({
      level: 'branch_to_market',
      matchValue: `${party.branchId}:${party.marketId}`,
      amount,
      requesterId,
      requestId: token || null,
      result,
    });
    return successRes(result, 200, 'Settlement advanced');
  }

  /**
   * `branch_to_market` FIFO — bitta tranzaksiya. `amount` 0 — faqat (X, M)
   * qoldig'ini qo'llash (kaskad). (X, M) qoldiq qatori AVVAL qulflanadi, keyin
   * qatorlar (FIFO tartibida, `runFifoSettlement` bilan bir xil).
   */
  private async runBranchToMarket(input: {
    branchId: string;
    marketId: string;
    amount: number;
    requesterId: string;
    claimKey?: string;
  }): Promise<{
    settled_order_ids: string[];
    allocated: number;
    leftover: number;
  }> {
    const { branchId, marketId } = input;
    const stampBy = /^\d+$/.test(input.requesterId) ? input.requesterId : null;
    const touchedOrderIds: string[] = [];
    let allocated = 0;
    let leftover = 0;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      // WX-1 — konvertatsiyadan keyin hech narsa yozilmaydi (token ham olinmaydi).
      await this.assertNotConverted246(tx);
      if (input.claimKey) {
        await this.claimAdvanceToken(tx, input.claimKey);
      }
      const carryRepo = tx.getRepository(OrderSettlementBranchMarketCarry);
      await carryRepo
        .createQueryBuilder()
        .insert()
        .values({ branch_id: branchId, market_id: marketId, amount: 0 })
        .orIgnore()
        .execute();
      const carry = await carryRepo.findOne({
        where: { branch_id: branchId, market_id: marketId },
        lock: { mode: 'pessimistic_write' },
      });
      const carryBefore = Math.max(Number(carry?.amount ?? 0) || 0, 0);

      const repo = tx.getRepository(OrderSettlement);
      const candidates = await repo
        .createQueryBuilder('s')
        .innerJoin(Order, 'o', 'o.id = s.order_id')
        .where('s.isDeleted = :deleted', { deleted: false })
        .andWhere('s.branch_id = :branchId', { branchId })
        .andWhere('s.market_id = :marketId', { marketId })
        .andWhere('s.status = :status', {
          status: SettlementStatus.COURIER_SETTLED,
        })
        .andWhere('s.market_paid_by_branch_at IS NULL')
        .andWhere('o.home_branch_id = :branchId', { branchId })
        .orderBy('s.createdAt', 'ASC')
        .addOrderBy('s.id', 'ASC')
        .setLock('pessimistic_write', undefined, ['s'])
        .getMany();

      const now = new Date();
      const pay = async (row: OrderSettlement, part: number, full: boolean) => {
        const paidAfter = money2(marketPaidByBranchAmount(row) + part);
        await repo.update(
          {
            id: row.id,
            status: SettlementStatus.COURIER_SETTLED,
            market_paid_by_branch_at: IsNull(),
          },
          {
            market_paid_by_branch_amount: paidAfter,
            ...(full
              ? {
                  market_paid_by_branch_at: now,
                  market_paid_by_branch_by: stampBy,
                }
              : {}),
          },
        );
        if (!touchedOrderIds.includes(String(row.order_id))) {
          touchedOrderIds.push(String(row.order_id));
        }
      };

      let remaining = money2(input.amount + carryBefore);
      const due = (row: OrderSettlement) => hqToMarketLeg(row);
      // Kreditlar (manfiy ulush) — har doim to'liq: ulushni kamaytiradi,
      // to'lanadigan summaga qo'shiladi (FIFO dagi kredit qoidasi).
      for (const row of candidates.filter((r) => due(r) < 0)) {
        if (remaining <= 0 && input.amount <= 0) break;
        const part = due(row);
        await pay(row, part, true);
        remaining = money2(remaining - part);
        allocated = money2(allocated + part);
      }
      for (const row of candidates.filter((r) => due(r) >= 0)) {
        const need = due(row);
        // A2: 0 so'mlik qatorlar HECH QACHON belgilanmaydi (aks holda ular
        // «filial to'lagan» bo'lib, rollback / retreat noto'g'ri 400 olardi);
        // ular branch_to_hq / hq_to_market da odatdagidek yopiladi.
        if (remaining <= 0) break;
        if (need === 0) continue;
        const part = Math.min(remaining, need);
        await pay(row, part, part === need);
        remaining = money2(remaining - part);
        allocated = money2(allocated + part);
      }
      leftover = Math.max(money2(remaining), 0);
      if (carry) {
        await carryRepo.update({ id: carry.id }, { amount: leftover });
      }

      if (input.claimKey) {
        await tx.getRepository(IdempotencyKey).update(
          { key: input.claimKey },
          {
            response: {
              settled_order_ids: touchedOrderIds,
              allocated,
              leftover,
            },
          },
        );
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof RpcException) throw error;
      if (error instanceof AdvanceAlreadyAppliedError) throw error;
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }
    return { settled_order_ids: touchedOrderIds, allocated, leftover };
  }

  /**
   * 63HO6cBU — kaskad: filialda yangi COURIER_SETTLED qatorlar paydo bo'lgach,
   * o'sha filialning musbat (X, M) qoldiqlari faqat (X, M) qatorlariga
   * qo'llanadi. Best-effort (xato yutiladi — keyingi to'lovda qo'llanadi).
   */
  private async applyBranchMarketCarries(
    branchIds: string[],
    requesterId: string,
  ): Promise<void> {
    if (!branchIds.length) return;
    const carries = (await this.loadBranchMarketCarries()).filter(
      (row) =>
        (Number(row.amount) || 0) > 0 &&
        branchIds.includes(String(row.branch_id)),
    );
    for (const carry of carries) {
      try {
        await this.runBranchToMarket({
          branchId: String(carry.branch_id),
          marketId: String(carry.market_id),
          amount: 0,
          requesterId,
        });
      } catch {
        // Best-effort.
      }
    }
  }

  /**
   * 63HO6cBU (PR-C) — X filialning marketlari: o'chirilmagan buyurtmasida
   * `orders.home_branch_id = X` bo'lgan marketlar, har biriga FILIAL ULUSHI
   * (`advanceBranchToMarket` bilan AYNAN bir xil filtr): Σ market_amount,
   * order.home_branch_id = X, settlement.branch_id = X, COURIER_SETTLED,
   * filial hali to'lamagan. FAQAT O'QIYDI. Ulush 0 bo'lgan market ham
   * ro'yxatda (ko'rinadi, to'lov — 400).
   */
  async getBranchMarkets(data: { branch_id?: string | null }) {
    const branchId = String(data?.branch_id ?? '').trim();
    if (!/^\d{1,18}$/.test(branchId) || /^0+$/.test(branchId)) {
      this.badRequest("branch_id raqamli ID bo'lishi kerak");
    }
    await this.assertNotConverted246();
    const orders = this.tableOf(Order);
    const settlements = this.tableOf(OrderSettlement);
    const rows = await this.dataSource.query<
      Array<{ market_id: string; share: string | null }>
    >(
      `SELECT m.market_id::text AS market_id, COALESCE(sh.share, 0)::text AS share
         FROM (SELECT DISTINCT o."market_id"
                 FROM ${orders} o
                WHERE o."home_branch_id" = $1
                  AND o."is_deleted" = false
                  AND o."market_id" IS NOT NULL) m
         LEFT JOIN (
           SELECT s."market_id",
                  SUM(s."market_amount" - s."market_paid_by_branch_amount") AS share
             FROM ${settlements} s
             JOIN ${orders} o ON o."id" = s."order_id"
            WHERE o."home_branch_id" = $1
              AND s."branch_id" = $1
              AND s."status" = 'courier_settled'
              AND s."market_paid_by_branch_at" IS NULL
              AND s."is_deleted" = false
            GROUP BY s."market_id") sh ON sh."market_id" = m."market_id"
        ORDER BY COALESCE(sh.share, 0) DESC, m.market_id ASC`,
      [branchId],
    );
    // (X, M) qoldig'i — filial allaqachon to'lagan, ulushdan ayiriladi.
    const carries = await this.loadBranchMarketCarries(branchId);
    const carryOf = (marketId: string) =>
      carries
        .filter((row) => String(row.market_id) === marketId)
        .reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
    const items = rows
      .map((row) => ({
        market_id: String(row.market_id),
        share: money2(
          (Number(row.share) || 0) - carryOf(String(row.market_id)),
        ),
      }))
      .sort(
        (a, b) =>
          b.share - a.share || Number(a.market_id) - Number(b.market_id),
      );
    return successRes({ branch_id: branchId, items }, 200, 'Branch markets');
  }

  /** Xom SQL uchun jadval nomi (schema bilan; spec'lar boshqa schema ishlatadi). */
  private tableOf(entity: typeof Order | typeof OrderSettlement): string {
    const meta = this.dataSource.getMetadata(entity);
    return meta.schema
      ? `"${meta.schema}"."${meta.tableName}"`
      : `"${meta.tableName}"`;
  }

  /**
   * WX-1 — kill switch (fail-closed): migratsiya 246 konvertatsiyasi izi
   * (`order_settlement_246_conversion`, scripts/order/convert-246-before-down.sql)
   * bo'lsa, PR-C kodi filial → market yo'lida ISHLAMAYDI — 503. Konvertatsiya
   * filial to'lagan qismni `order_settlement_carry` ga ko'chirib, ustunlarni
   * 0 lagan: shu holatda ulush «qayta tiriladi» va menejer yana to'lardi
   * (xizmatlar to'xtamasdan konvertatsiya, rollback yarim yo'lda to'xtab
   * PR-C qayta ishga tushishi, izsiz qayta up()). Finance va gateway 503 ni
   * uzatadi — pul ko'chmaydi. Iz faqat qayta solishtirilgach qo'lda tozalanadi.
   */
  private async assertNotConverted246(
    runner: Pick<EntityManager, 'query'> = this.dataSource,
  ): Promise<void> {
    const schema = this.dataSource.getMetadata(OrderSettlement).schema;
    const table = schema
      ? `"${schema}"."order_settlement_246_conversion"`
      : `"order_settlement_246_conversion"`;
    const [row] = await runner.query<Array<{ table_name: string | null }>>(
      `SELECT to_regclass($1)::text AS table_name`,
      [table],
    );
    if (!row?.table_name) return;
    const [trace] = await runner.query<Array<{ has_trace: boolean }>>(
      `SELECT EXISTS (SELECT 1 FROM ${table}) AS has_trace`,
    );
    if (trace?.has_trace) {
      throw new RpcException({
        statusCode: 503,
        message:
          "Filial → market to'lovlari vaqtincha yopiq (migratsiya 246 orqaga qaytarilgan) — bosh ofis orqali to'lang",
      });
    }
  }

  /** 63HO6cBU (PR-C) — bitta market: X filialnikimi va filial ulushi. */
  /**
   * 63HO6cBU (PR-C) — (X, M) ulushi. `pending_tokens` (ixtiyoriy, ≤ 200) —
   * finance hali qo'llanganini bilmagan `branch_to_market` advance
   * tokenlari: javobdagi `applied_tokens` — ulardan SHU suratda allaqachon
   * qo'llanganlari. Ulush, (X, M) qoldig'i va M8 belgilari BITTA REPEATABLE
   * READ suratidan o'qiladi (M8 belgisi FIFO bilan bitta tranzaksiyada
   * yoziladi) — finance «ulush − qo'llanmagan pending» ni aniq hisoblaydi.
   */
  async getBranchMarketShare(data: {
    branch_id?: string | null;
    market_id?: string | null;
    pending_tokens?: unknown;
  }) {
    const branchId = String(data?.branch_id ?? '').trim();
    const marketId = String(data?.market_id ?? '').trim();
    const isId = (v: string) => /^\d{1,18}$/.test(v) && !/^0+$/.test(v);
    if (!isId(branchId) || !isId(marketId)) {
      this.badRequest("branch_id va market_id raqamli ID bo'lishi kerak");
    }
    const rawTokens = Array.isArray(data?.pending_tokens)
      ? (data.pending_tokens as unknown[])
      : [];
    if (rawTokens.length > 200) {
      this.badRequest("pending_tokens ro'yxati juda uzun");
    }
    const tokens = [
      ...new Set(
        rawTokens
          .filter((token): token is string => typeof token === 'string')
          .map((token) => token.trim())
          .filter((token) => token.length > 0),
      ),
    ];
    const orders = this.tableOf(Order);
    const settlements = this.tableOf(OrderSettlement);
    const snapshot = await this.dataSource.transaction(
      'REPEATABLE READ',
      async (tx) => {
        await this.assertNotConverted246(tx);
        const [row] = await tx.query<
          Array<{ in_branch: boolean; share: string | null }>
        >(
          `SELECT EXISTS (
                    SELECT 1 FROM ${orders} o
                     WHERE o."home_branch_id" = $1 AND o."market_id" = $2
                       AND o."is_deleted" = false
                  ) AS in_branch,
                  (SELECT COALESCE(SUM(s."market_amount" - s."market_paid_by_branch_amount"), 0)
                     FROM ${settlements} s
                     JOIN ${orders} o ON o."id" = s."order_id"
                    WHERE o."home_branch_id" = $1
                      AND s."branch_id" = $1
                      AND s."market_id" = $2
                      AND s."status" = 'courier_settled'
                      AND s."market_paid_by_branch_at" IS NULL
                      AND s."is_deleted" = false)::text AS share`,
          [branchId, marketId],
        );
        let carry = 0;
        try {
          const carries = await tx
            .getRepository(OrderSettlementBranchMarketCarry)
            .find({
              where: {
                branch_id: branchId,
                market_id: marketId,
                isDeleted: false,
              },
            });
          carry = carries.reduce(
            (sum, item) => sum + (Number(item.amount) || 0),
            0,
          );
        } catch {
          carry = 0;
        }
        let applied: string[] = [];
        if (tokens.length) {
          const keyOf = new Map(
            tokens.map((token) => [this.advanceAppliedKey(token), token]),
          );
          const rows = await tx
            .getRepository(IdempotencyKey)
            .find({ where: { key: In([...keyOf.keys()]) } });
          applied = rows
            .map((item) => keyOf.get(item.key))
            .filter((token): token is string => !!token);
        }
        return { row, carry, applied };
      },
    );
    return successRes(
      {
        branch_id: branchId,
        market_id: marketId,
        in_branch: snapshot.row?.in_branch === true,
        // (X, M) qoldig'i ayiriladi — ketma-ket to'lovlar ulushdan oshmaydi.
        share: money2((Number(snapshot.row?.share) || 0) - snapshot.carry),
        applied_tokens: snapshot.applied,
      },
      200,
      'Branch market share',
    );
  }

  /**
   * T6-BE-3 — `order.settlement.retreat`: superadmin to'lovni (kuryerdan
   * qabul / marketga to'lov / filialdan bosh ofisga o'tkazma) QAYTARGANDA
   * daftar orqaga suriladi (finance outbox'idan, pul tranzaksiyasi bilan bitta
   * tranzaksiyada navbatga qo'yilgan). Kassa allaqachon qaytarilgan — bu yerda
   * faqat daftar.
   *
   * X — qaytarilgan summa. Qadamlar (bitta tranzaksiya, qoldiq qatori
   * QULFLANGAN):
   *   1. qoldiqdan (`order_settlement_carry`, musbat qismi) min(qoldiq, X);
   *   2. qolgani — shu bo'g'in yopgan, lekin KEYINGI bo'g'inga o'tmagan
   *      qatorlar ENG YANGISIDAN qayta ochiladi: kuryerda COURIER_SETTLED
   *      (filial qatori) va HQ kuryerining BRANCH_SETTLED qatori → PENDING;
   *      marketda MARKET_SETTLED → BRANCH_SETTLED. Oxirgi qator ortiqcha
   *      ochsa — ortig'i qoldiqqa (musbat);
   *   3. yetmagani (qatorlar keyingi bo'g'inga o'tib bo'lgan) — MANFIY qoldiq:
   *      `runFifoSettlement` uni qirqmaydi, keyingi to'lov AVVAL uni yopadi.
   *
   * Invariant: kuryer balansi = Σ PENDING − qoldiq — qaytarishdan keyin ham
   * (`getCourierSettlementScope`). Idempotent: `request_id` (M8 belgisi,
   * alohida pattern) — qayta yetkazishda hech narsa qilinmaydi.
   * `branch_to_hq` — A / C (2026-11-26) va oddiy filial → bosh ofis o'tkazmasi
   * (2026-12-19): BRANCH_SETTLED → COURIER_SETTLED; HQ filiali — hech narsa.
   */
  async retreatSettlement(data: {
    level:
      | 'courier_to_branch'
      | 'branch_to_hq'
      | 'hq_to_market'
      // (2026-11-26) B — filial kassasidan marketga to'lov, match "X:M".
      | 'branch_to_market';
    match_value: string;
    amount: number;
    requester_id?: string;
    request_id?: string;
    /** Asl to'lovni qabul qilgan kassa: `main` (HQ) yoki `branch`. */
    receiver_cashbox_type?: string | null;
    /** `branch` bo'lsa — filial id si. */
    receiver_branch_id?: string | null;
  }) {
    const level = String(data?.level ?? '');
    if (level === 'branch_to_market') {
      return this.retreatBranchToMarket(data);
    }
    if (
      level !== 'courier_to_branch' &&
      level !== 'branch_to_hq' &&
      level !== 'hq_to_market'
    ) {
      this.badRequest(`Invalid settlement retreat level: ${level}`);
    }
    const matchValue = String(data?.match_value ?? '').trim();
    const amount = Math.round(Number(data?.amount ?? 0) * 100) / 100;
    if (!/^\d+$/.test(matchValue) || !(amount > 0)) {
      return successRes(
        { reopened_order_ids: [], reopened: 0, carry_after: null },
        200,
        'No settlement to retreat',
      );
    }
    /**
     * (2026-11-26) `branch_to_hq` — A / C va filial → bosh ofis qaytarilganda. C10: tomoni HQ'ning
     * o'zi bo'lgan filial → HQ siljishi qatorsiz va qoldiqsiz (advance'da
     * ham) — orqaga surish ham hech narsa qilmaydi.
     */
    if (
      level === 'branch_to_hq' &&
      (await this.resolveHqBranchId()) === matchValue
    ) {
      return successRes(
        { reopened_order_ids: [], reopened: 0, carry_after: null },
        200,
        'No settlement to retreat (HQ branch)',
      );
    }
    const requesterId = String(data?.requester_id ?? '').trim();
    const rawReceiver = String(data?.receiver_cashbox_type ?? '').trim();
    const receiverBranchId =
      String(data?.receiver_branch_id ?? '').trim() || null;
    let receiverType: 'main' | 'branch' | null =
      rawReceiver === 'main'
        ? 'main'
        : rawReceiver === 'branch' && receiverBranchId
          ? 'branch'
          : null;
    // HQ filialining o'z BRANCH kassasi qabul qilgan bo'lsa — HQ qatorlari
    // (`branch_id` NULL, c2b FIFO ularni BRANCH_SETTLED qiladi): MAIN kabi.
    if (receiverType === 'branch' && receiverBranchId) {
      const hqBranchId = await this.resolveHqBranchId();
      if (!hqBranchId) {
        // HQ aniqlanmadi (sovuq kesh / branch-service sekin): taxmin qilinmaydi
        // — applied kaliti band qilinishidan OLDIN 503, outbox qayta yetkazadi
        // (`reclaimFailed`). Aks holda HQ qatorlari noto'g'ri yo'l bilan
        // qolib, takror urinish ham bo'lmasdi.
        throw new RpcException({
          statusCode: 503,
          message:
            "Bosh ofisni aniqlab bo'lmadi — daftar qaytarilishi keyinroq qayta uriniladi",
        });
      }
      if (hqBranchId === receiverBranchId) {
        receiverType = 'main';
      }
    }
    /** Qoldiq tegi: MAIN → NULL, filial → id; qabul qiluvchi noma'lum — undefined. */
    const receiverTag: string | null | undefined =
      level !== 'courier_to_branch' || !receiverType
        ? undefined
        : receiverType === 'branch'
          ? receiverBranchId
          : null;
    const token = String(data?.request_id ?? '').trim();
    const appliedKey = token
      ? this.advanceAppliedKey(token, RETREAT_APPLIED_PATTERN)
      : undefined;
    if (appliedKey) {
      const applied = await this.findAppliedAdvance(appliedKey);
      if (applied) {
        return applied;
      }
    }

    const carryEnabled = await this.isCarryTableStrict();
    const round2 = (value: number) => Math.round(value * 100) / 100;
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    const reopenedIds: string[] = [];
    let reopened = 0;
    let carryBefore = 0;
    let carryAfter: number | null = null;
    try {
      const tx = queryRunner.manager;
      if (appliedKey) {
        await this.claimAdvanceToken(tx, appliedKey, RETREAT_APPLIED_PATTERN);
      }
      const repo = tx.getRepository(OrderSettlement);
      const carryRepo = carryEnabled
        ? tx.getRepository(OrderSettlementCarry)
        : null;
      let carryRow: OrderSettlementCarry | null = null;
      if (carryRepo) {
        await carryRepo
          .createQueryBuilder()
          .insert()
          .values({ level, party_id: matchValue, branch_id: null, amount: 0 })
          .orIgnore()
          .execute();
        carryRow = await carryRepo.findOne({
          where: { level, party_id: matchValue },
          lock: { mode: 'pessimistic_write' },
        });
        carryBefore = Number(carryRow?.amount ?? 0) || 0;
      }

      // Musbat qoldiq faqat SHU qabul qiluvchiniki bo'lsa ishlatiladi (boshqa
      // filial qoldig'i bu qaytarishni qoplamaydi).
      const carryTag = carryRow?.branch_id ? String(carryRow.branch_id) : null;
      const carryUsable = receiverTag === undefined || carryTag === receiverTag;
      const rest = round2(
        amount - (carryUsable ? Math.min(Math.max(carryBefore, 0), amount) : 0),
      );
      if (rest > 0) {
        // Qatorlar FOR UPDATE — FIFO (`runFifoSettlement`) bilan BIR XIL
        // tartibda (createdAt ASC) qulflanadi (deadlock yo'q), keyin eng
        // yangisidan yuriladi. Parallel FIFO qatorni boshqa holatga o'tkazgan
        // bo'lsa, Postgres qulfdan keyin WHERE ni qayta tekshiradi — qator
        // tushib qoladi (yo'qolgan yangilanish yo'q).
        const qb = repo
          .createQueryBuilder('s')
          .where('s.isDeleted = :deleted', { deleted: false })
          .orderBy('s.createdAt', 'ASC')
          .addOrderBy('s.id', 'ASC')
          .setLock('pessimistic_write');
        if (level !== 'branch_to_hq') {
          // 63HO6cBU — market ulushini filial to'lagan qator qayta ochilmaydi
          // (kuryer qaytarishi ham, HQ marketga to'lovi qaytarishi ham uni
          // ololmaydi: market puli filialdan allaqachon ketgan).
          qb.andWhere('s.market_paid_by_branch_at IS NULL').andWhere(
            level === 'courier_to_branch'
              ? 's.market_paid_by_branch_amount = 0'
              : 's.market_paid_by_branch_amount < s.market_amount',
          );
        }
        if (level === 'branch_to_hq') {
          // Filial HQ'ga yopgan qatorlar: BRANCH_SETTLED, yoki `branch_to_hq`
          // da to'g'ridan-to'g'ri MARKET_SETTLED bo'lganlari (market ulushini
          // filial to'lagan / market ulushi 0). HQ marketga to'lab yopganlari
          // (MARKET_SETTLED, `hq_to_market`) — tegilmaydi: ularning qismi
          // manfiy qoldiqqa tushadi.
          qb.andWhere('s.branch_id = :party', { party: matchValue })
            .andWhere('s.branch_to_hq_at IS NOT NULL')
            .andWhere(
              new Brackets((w) => {
                w.where('s.status = :branchSettled', {
                  branchSettled: SettlementStatus.BRANCH_SETTLED,
                }).orWhere(
                  '(s.status = :marketSettled AND (s.market_paid_by_branch_at IS NOT NULL OR s.market_amount = 0))',
                  { marketSettled: SettlementStatus.MARKET_SETTLED },
                );
              }),
            );
        } else if (level === 'courier_to_branch') {
          qb.andWhere('s.courier_id = :party', { party: matchValue });
          if (receiverType === 'branch' && receiverBranchId) {
            // Asl qabul qiluvchi — filial: faqat SHU filial qatorlari.
            qb.andWhere('s.status = :courierSettled', {
              courierSettled: SettlementStatus.COURIER_SETTLED,
            }).andWhere('s.branch_id = :receiverBranch', {
              receiverBranch: receiverBranchId,
            });
          } else if (receiverType === 'main') {
            // Asl qabul qiluvchi — HQ: faqat HQ qatorlari (branch_id NULL).
            qb.andWhere('s.status = :branchSettled', {
              branchSettled: SettlementStatus.BRANCH_SETTLED,
            }).andWhere('s.branch_id IS NULL');
          } else {
            // Eski payload (qabul qiluvchisiz) — ikkala tur.
            qb.andWhere(
              new Brackets((w) => {
                w.where(
                  '(s.status = :courierSettled AND s.branch_id IS NOT NULL)',
                  { courierSettled: SettlementStatus.COURIER_SETTLED },
                ).orWhere(
                  '(s.status = :branchSettled AND s.branch_id IS NULL)',
                  { branchSettled: SettlementStatus.BRANCH_SETTLED },
                );
              }),
            );
          }
        } else {
          qb.andWhere('s.market_id = :party', { party: matchValue }).andWhere(
            's.status = :marketSettled',
            { marketSettled: SettlementStatus.MARKET_SETTLED },
          );
        }
        const candidates = (await qb.getMany()).reverse();
        for (const row of candidates) {
          if (reopened >= rest) break;
          // 63HO6cBU — HQ qaytarishida filial to'lagan qism hisobga olinmaydi.
          const leg =
            level === 'courier_to_branch'
              ? Number(row.courier_amount ?? 0) || 0
              : level === 'branch_to_hq'
                ? branchToHqLeg(row)
                : hqToMarketLeg(row);
          // Kredit / nol qator qarzni oshirmaydi — tegilmaydi.
          if (!(leg > 0)) continue;
          await repo.update(
            { id: row.id },
            level === 'courier_to_branch'
              ? {
                  status: SettlementStatus.PENDING,
                  courier_to_branch_at: null,
                  courier_to_branch_by: null,
                }
              : level === 'branch_to_hq'
                ? {
                    status: SettlementStatus.COURIER_SETTLED,
                    branch_to_hq_at: null,
                    branch_to_hq_by: null,
                    // X737-5 — market ulushi 0 qator `branch_to_hq` da HQ →
                    // market bosqichi ham yopilgan deb belgilangan edi.
                    ...(row.status === SettlementStatus.MARKET_SETTLED &&
                    !isMarketPaidByBranch(row)
                      ? { hq_to_market_at: null, hq_to_market_by: null }
                      : {}),
                  }
                : {
                    status: SettlementStatus.BRANCH_SETTLED,
                    hq_to_market_at: null,
                    hq_to_market_by: null,
                  },
          );
          reopened = round2(reopened + leg);
          // (SPEC v2) sotuv va E qatori bitta buyurtmaniki bo'lishi mumkin — id bir marta.
          if (!reopenedIds.includes(String(row.order_id))) {
            reopenedIds.push(String(row.order_id));
          }
        }
      }

      if (carryRepo && carryRow) {
        carryAfter = round2(carryBefore - amount + reopened);
        let branchId = carryRow.branch_id ?? null;
        if (receiverTag !== undefined) {
          // Teg faqat qoldiq qabul qiluvchiniki bo'lib qolganda o'zgaradi
          // (0 / manfiy — qarz shu qabul qiluvchida); boshqa filialning
          // musbat qoldig'i o'z tegini saqlaydi.
          if (carryAfter <= 0 || carryTag === receiverTag) {
            branchId = receiverTag;
          }
        } else if (level === 'courier_to_branch' && !branchId) {
          const sample = await repo.findOne({
            // (SPEC v2) faqat sotuv qatori (E qatori eski filialniki bo'lishi mumkin).
            where: { courier_id: matchValue, kind: 'sale' },
            order: { createdAt: 'DESC' },
          });
          branchId = sample?.branch_id ? String(sample.branch_id) : null;
        }
        await carryRepo.update(
          { id: carryRow.id },
          { amount: carryAfter, branch_id: branchId },
        );
      }

      if (appliedKey) {
        await tx.getRepository(IdempotencyKey).update(
          { key: appliedKey },
          {
            response: {
              reopened_order_ids: reopenedIds,
              reopened,
              carry_after: carryAfter,
            },
          },
        );
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof AdvanceAlreadyAppliedError && appliedKey) {
        return (
          (await this.findAppliedAdvance(appliedKey)) ??
          successRes(
            { reopened_order_ids: [], reopened: 0, replayed: true },
            200,
            'Settlement already retreated',
          )
        );
      }
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    if (carryAfter !== null && carryAfter < 0) {
      this.logger.warn(
        `Settlement retreat (T6): level=${level} match=${matchValue} amount=${amount} reopened=${reopened} — daftar keyingi bo'g'inga o'tib bo'lgan, manfiy qoldiq ${carryAfter} (keyingi to'lov avval uni yopadi)`,
      );
    }
    if (this.activityLog) {
      await this.activityLog
        .log({
          entity_type: 'Settlement',
          entity_id: matchValue,
          action: ActivityAction.UPDATED,
          user_id: /^\d+$/.test(requesterId) ? requesterId : null,
          metadata: {
            leg: level,
            kind: 'retreat',
            amount,
            reopened,
            reopened_count: reopenedIds.length,
            reopened_order_ids: reopenedIds.slice(
              0,
              SETTLEMENT_AUDIT_ORDER_IDS_MAX,
            ),
            carry_before: carryBefore,
            carry_after: carryAfter,
            request_id: token || null,
          },
          description: `Hisob-kitob orqaga surildi (${SETTLEMENT_LEVEL_UZ[level]}) #${matchValue}: ${moneyUz(amount)}, ${reopenedIds.length} ta buyurtma qayta ochildi`,
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `settlement retreat audit failed (level=${level} match=${matchValue}): ${(err as Error)?.message ?? String(err)}`,
          ),
        );
    }
    return successRes(
      { reopened_order_ids: reopenedIds, reopened, carry_after: carryAfter },
      200,
      'Settlement retreated',
    );
  }

  /**
   * (2026-11-26, ega) B — filial kassasidan marketga to'lov (PR-C,
   * `branch_to_market`) QAYTARILDI: shu to'lov qatorlarga yozgan «market
   * ulushini filial to'lagan» qismi orqaga olinadi. Kassa allaqachon
   * ko'chgan (finance: filial +X, market +X) — bu yerda faqat daftar.
   *
   * Tartib (bitta tranzaksiya, qulf: (X, M) qoldig'i → `branch_to_hq` (X) va
   * `hq_to_market` (M) qoldiqlari → qatorlar — advance bilan bir xil yo'nalish):
   *  1. Avval (X, M) MUSBAT qoldig'i (qatorga hali yozilmagan to'lov) kamayadi.
   *  2. Qolgani — (X, M) qatorlarining eng yangisidan: `market_paid_by_branch_amount`
   *     kamayadi, `market_paid_by_branch_at` tozalanadi. Qator holatiga ko'ra:
   *     • COURIER_SETTLED — boshqa hech narsa: filialning HQ'ga va HQ'ning
   *       marketga qarzi qatorning o'zida o'z-o'zidan ortadi;
   *     • BRANCH_SETTLED — filial HQ'ga kamaytirilgan oyoqni topshirgan:
   *       farq `branch_to_hq` (X) MANFIY qoldig'iga (keyingi topshiriq avval
   *       uni yopadi); HQ marketga hali to'lamagan — qator o'zi ko'rsatadi;
   *     • MARKET_SETTLED, `hq_to_market_at` yo'q (filial to'liq to'lagani uchun
   *       to'g'ridan-to'g'ri yopilgan) — BRANCH_SETTLED ga qaytadi (HQ marketga
   *       qolganini to'laydi) + filial farqi `branch_to_hq` ga;
   *     • MARKET_SETTLED, HQ qolganini to'lagan — qatorga tegilmaydi (qayta
   *       ochilsa HQ ikki marta to'lardi): farq `branch_to_hq` (X) va
   *       `hq_to_market` (M) manfiy qoldiqlariga.
   *  3. Qatorlarda topilmagan qism (kutilmagan) — ikkala manfiy qoldiqqa,
   *     WARN bilan: pul hech qayerda yo'qolmaydi.
   *
   * Idempotent: `request_id` (retreat M8 belgisi). WX-1: konvertatsiya izi
   * bo'lsa — 503 (outbox qayta urinadi).
   */
  private async retreatBranchToMarket(data: {
    match_value: string;
    amount: number;
    requester_id?: string;
    request_id?: string;
  }) {
    const party = parseBranchMarketParty(data?.match_value);
    const amount = money2(Number(data?.amount ?? 0));
    if (!party || !(amount > 0)) {
      return successRes(
        { reopened_order_ids: [], reopened: 0, carry_after: null },
        200,
        'No settlement to retreat',
      );
    }
    const { branchId, marketId } = party;
    const requesterId = String(data?.requester_id ?? '').trim();
    const token = String(data?.request_id ?? '').trim();
    const appliedKey = token
      ? this.advanceAppliedKey(token, RETREAT_APPLIED_PATTERN)
      : undefined;
    if (appliedKey) {
      const applied = await this.findAppliedAdvance(appliedKey);
      if (applied) {
        return applied;
      }
    }

    const carryEnabled = await this.isCarryTableStrict();
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    const reopenedIds: string[] = [];
    let unpaid = 0;
    let fromCarry = 0;
    let branchDebt = 0;
    let hqDebt = 0;
    let missing = 0;
    try {
      const tx = queryRunner.manager;
      await this.assertNotConverted246(tx);
      if (appliedKey) {
        await this.claimAdvanceToken(tx, appliedKey, RETREAT_APPLIED_PATTERN);
      }
      const bmRepo = tx.getRepository(OrderSettlementBranchMarketCarry);
      await bmRepo
        .createQueryBuilder()
        .insert()
        .values({ branch_id: branchId, market_id: marketId, amount: 0 })
        .orIgnore()
        .execute();
      const bmCarry = await bmRepo.findOne({
        where: { branch_id: branchId, market_id: marketId },
        lock: { mode: 'pessimistic_write' },
      });

      const carryRepo = carryEnabled
        ? tx.getRepository(OrderSettlementCarry)
        : null;
      const lockCarry = async (
        level: 'branch_to_hq' | 'hq_to_market',
        partyId: string,
      ) => {
        if (!carryRepo) return null;
        await carryRepo
          .createQueryBuilder()
          .insert()
          .values({ level, party_id: partyId, branch_id: null, amount: 0 })
          .orIgnore()
          .execute();
        return carryRepo.findOne({
          where: { level, party_id: partyId },
          lock: { mode: 'pessimistic_write' },
        });
      };
      const branchCarry = await lockCarry('branch_to_hq', branchId);
      const hqCarry = await lockCarry('hq_to_market', marketId);

      const carryBefore = Math.max(Number(bmCarry?.amount ?? 0) || 0, 0);
      fromCarry = money2(Math.min(carryBefore, amount));
      let rest = money2(amount - fromCarry);

      const repo = tx.getRepository(OrderSettlement);
      const rows =
        rest > 0
          ? (
              await repo
                .createQueryBuilder('s')
                .innerJoin(Order, 'o', 'o.id = s.order_id')
                .where('s.isDeleted = :deleted', { deleted: false })
                .andWhere('s.branch_id = :branchId', { branchId })
                .andWhere('s.market_id = :marketId', { marketId })
                .andWhere('o.home_branch_id = :branchId', { branchId })
                .andWhere('s.market_paid_by_branch_amount > 0')
                .orderBy('s.createdAt', 'ASC')
                .addOrderBy('s.id', 'ASC')
                .setLock('pessimistic_write', undefined, ['s'])
                .getMany()
            ).reverse()
          : [];
      for (const row of rows) {
        if (rest <= 0) break;
        const paid = marketPaidByBranchAmount(row);
        const part = money2(Math.min(paid, rest));
        if (!(part > 0)) continue;
        const patch: Partial<OrderSettlement> = {
          market_paid_by_branch_amount: money2(paid - part),
          market_paid_by_branch_at: null,
          market_paid_by_branch_by: null,
        };
        if (row.status === SettlementStatus.BRANCH_SETTLED) {
          branchDebt = money2(branchDebt + part);
        } else if (row.status === SettlementStatus.MARKET_SETTLED) {
          branchDebt = money2(branchDebt + part);
          if (row.hq_to_market_at == null) {
            patch.status = SettlementStatus.BRANCH_SETTLED;
          } else {
            hqDebt = money2(hqDebt + part);
          }
        }
        await repo.update({ id: row.id }, patch);
        rest = money2(rest - part);
        unpaid = money2(unpaid + part);
        if (!reopenedIds.includes(String(row.order_id))) {
          reopenedIds.push(String(row.order_id));
        }
      }
      if (rest > 0) {
        missing = rest;
        branchDebt = money2(branchDebt + rest);
        hqDebt = money2(hqDebt + rest);
      }

      if (bmCarry && fromCarry > 0) {
        await bmRepo.update(
          { id: bmCarry.id },
          { amount: money2((Number(bmCarry.amount) || 0) - fromCarry) },
        );
      }
      if (branchCarry && branchDebt > 0) {
        await carryRepo!.update(
          { id: branchCarry.id },
          { amount: money2((Number(branchCarry.amount) || 0) - branchDebt) },
        );
      }
      if (hqCarry && hqDebt > 0) {
        await carryRepo!.update(
          { id: hqCarry.id },
          { amount: money2((Number(hqCarry.amount) || 0) - hqDebt) },
        );
      }

      if (appliedKey) {
        await tx.getRepository(IdempotencyKey).update(
          { key: appliedKey },
          {
            response: {
              reopened_order_ids: reopenedIds,
              reopened: unpaid,
              from_carry: fromCarry,
              branch_debt: branchDebt,
              hq_debt: hqDebt,
            },
          },
        );
      }
      await queryRunner.commitTransaction();
    } catch (error) {
      await queryRunner.rollbackTransaction();
      if (error instanceof AdvanceAlreadyAppliedError && appliedKey) {
        return (
          (await this.findAppliedAdvance(appliedKey)) ??
          successRes(
            { reopened_order_ids: [], reopened: 0, replayed: true },
            200,
            'Settlement already retreated',
          )
        );
      }
      if (error instanceof RpcException) {
        throw error;
      }
      this.handleDbError(error);
      throw new RpcException({
        statusCode: 500,
        message:
          error instanceof Error ? error.message : 'Internal server error',
      });
    } finally {
      await queryRunner.release();
    }

    if (missing > 0) {
      this.logger.warn(
        `Settlement retreat branch_to_market ${branchId}:${marketId}: ${missing} so'm qatorlarda topilmadi — filial → HQ va HQ → market manfiy qoldiqlariga yozildi`,
      );
    }
    if (!carryEnabled && (branchDebt > 0 || hqDebt > 0)) {
      this.logger.error(
        `Settlement retreat branch_to_market ${branchId}:${marketId}: qoldiq jadvali yo'q — filial qarzi ${branchDebt}, HQ qarzi ${hqDebt} daftarga yozilmadi`,
      );
    }
    const matchValue = `${branchId}:${marketId}`;
    if (this.activityLog) {
      await this.activityLog
        .log({
          entity_type: 'Settlement',
          entity_id: matchValue,
          action: ActivityAction.UPDATED,
          user_id: /^\d+$/.test(requesterId) ? requesterId : null,
          metadata: {
            leg: 'branch_to_market',
            kind: 'retreat',
            amount,
            reopened: unpaid,
            from_carry: fromCarry,
            branch_debt: branchDebt,
            hq_debt: hqDebt,
            reopened_count: reopenedIds.length,
            reopened_order_ids: reopenedIds.slice(
              0,
              SETTLEMENT_AUDIT_ORDER_IDS_MAX,
            ),
            request_id: token || null,
          },
          description: `Hisob-kitob orqaga surildi (${SETTLEMENT_LEVEL_UZ.branch_to_market}) #${matchValue}: ${moneyUz(amount)}, ${reopenedIds.length} ta buyurtma qayta ochildi`,
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `settlement retreat audit failed (level=branch_to_market match=${matchValue}): ${(err as Error)?.message ?? String(err)}`,
          ),
        );
    }
    return successRes(
      {
        reopened_order_ids: reopenedIds,
        reopened: unpaid,
        carry_after: null,
        from_carry: fromCarry,
        branch_debt: branchDebt,
        hq_debt: hqDebt,
      },
      200,
      'Settlement retreated',
    );
  }

  /**
   * znD3KaZL — FIFO qoldig'i (`leftover`) endi JIM qolmaydi.
   *
   * ⚠️ NEGA KERAK. Kassa pulni to'liq ko'chiradi, FIFO esa faqat BUTUN
   * buyurtmalarni yopadi: sig'magan qism daftarda hech bir buyurtmaga
   * yozilmaydi. Qoldiq `order_settlement_carry` da saqlanib keyingi to'lovga
   * qo'shiladi, lekin bu ilgari hech qayerda ko'rinmasdi — finance javobni
   * o'qimaydi (outbox relay javobni tashlab yuboradi), ya'ni "kuryer qarzi
   * nega kamaymadi?" degan savolga log javob bermasdi. Advance natijasini
   * aniq biladigan YAGONA joy shu (tezkor yo'l ham, relay ham shu yerdan
   * o'tadi), shuning uchun log shu yerda:
   *   • saqlandi — WARN (kutilgan holat, lekin ko'rinishi kerak);
   *   • C10 HQ tomoni — WARN (ataylab saqlanmaydi);
   *   • jadval yo'q (migratsiya ishlamagan) — ERROR: daftar kassadan orqada
   *     qoladi, aynan kartadagi xato.
   * `leftover` — tomonning JAMI qoldig'i (eski qoldiq + shu to'lovning
   * sig'magan qismi). M8 takrorida chaqirilmaydi (u yerda hech narsa
   * qo'llanmaydi).
   */
  private logAdvanceLeftover(
    level: SettlementLevel,
    matchValue: string,
    amount: number,
    result: { allocated: number; leftover: number; carryPersisted: boolean },
    opts: { hqBranchParty: boolean },
  ): void {
    const leftover = Number(result.leftover) || 0;
    if (!(leftover > 0)) {
      return;
    }
    const base =
      `order.settlement.advance FIFO qoldig'i (znD3KaZL): level=${level} ` +
      `match=${matchValue} amount=${amount} allocated=${result.allocated} ` +
      `leftover=${leftover}`;
    if (result.carryPersisted) {
      this.logger.warn(
        `${base} — order_settlement_carry ga saqlandi, keyingi to'lovga qo'shiladi`,
      );
    } else if (opts.hqBranchParty) {
      this.logger.warn(
        `${base} — saqlanmadi: tomon HQ'ning o'zi (C10, ataylab)`,
      );
    } else {
      this.logger.error(
        `${base} — SAQLANMADI: order_settlement_carry jadvali yo'q (migratsiya 1716000000048?) — daftar kassadan orqada qoladi`,
      );
    }
  }

  /**
   * jtB0i4y3 — naqd pul hisob-kitobi audit iziga (`/activity-logs`,
   * `entity_type=Settlement`). "Men pulni topshirdim" nizosida izlanadigan
   * yagona iz: KIM (requester), QACHON, QAYSI bo'g'in, QANCHA, qaysi
   * buyurtmalar yopildi.
   *
   * - Faqat muvaffaqiyatli COMMIT'dan keyin chaqiriladi (xato / M8 takrori
   *   yozilmaydi — takror "ikki marta topshirdi" degan yolg'on iz qoldirardi);
   * - FAIL-OPEN: jurnal yiqilsa ham hisob-kitob natijasi qaytadi;
   * - `entity_id` — tomon id si (kuryer / filial / market), `user_id` — amalni
   *   boshlagan xodim (raqam bo'lmasa — `system`, outbox relay — NULL).
   */
  private async auditSettlement(input: {
    level: SettlementLevel | 'branch_to_market';
    matchValue: string;
    amount: number;
    requesterId: string | null;
    requestId: string | null;
    result: {
      settled_order_ids: string[];
      allocated: number;
      leftover: number;
    };
    kind?: 'advance' | 'close_zero';
  }): Promise<void> {
    if (!this.activityLog) return;
    const ids = input.result.settled_order_ids ?? [];
    const requester =
      input.requesterId && /^\d+$/.test(input.requesterId)
        ? input.requesterId
        : null;
    const truncated = ids.length > SETTLEMENT_AUDIT_ORDER_IDS_MAX;
    try {
      await this.activityLog.log({
        entity_type: 'Settlement',
        entity_id: input.matchValue,
        action: ActivityAction.CREATED,
        user_id: requester,
        metadata: {
          leg: input.level,
          kind: input.kind ?? 'advance',
          amount: input.amount,
          allocated: input.result.allocated,
          leftover: input.result.leftover,
          settled_count: ids.length,
          settled_order_ids: ids.slice(0, SETTLEMENT_AUDIT_ORDER_IDS_MAX),
          ...(truncated ? { settled_order_ids_truncated: true } : {}),
          request_id: input.requestId,
        },
        description: `Hisob-kitob (${SETTLEMENT_LEVEL_UZ[input.level]}) #${input.matchValue}: ${moneyUz(input.amount)}, ${ids.length} ta buyurtma yopildi`,
      });
    } catch (err) {
      this.logger.warn(
        `settlement audit log failed (level=${input.level} match=${input.matchValue}): ${(err as Error)?.message ?? String(err)}`,
      );
    }
  }

  /**
   * Bo'g'inlar konfiguratsiyasi — advance, kaskad va sof-nol yopish uchun
   * BITTA manba (`advanceSettlement` dan o'zgarishsiz ko'chirilgan).
   *
   * `*_by` ustunlari `bigint`: raqam bo'lmagan qiymat (masalan `'system'`)
   * Postgres'da 22P02 bilan butun FIFO tranzaksiyasini yiqitardi — outbox
   * esa endi pul hodisasini to'xtovsiz qayta urinadi (M8), ya'ni bunday
   * hodisa hech qachon o'tmasdi. Shuning uchun raqam bo'lmagan qiymat `null`
   * yoziladi (ustun nullable).
   */
  private buildSettlementConfigs(requesterId: string | null) {
    const stampBy =
      requesterId && /^\d+$/.test(requesterId) ? requesterId : null;
    return {
      courier_to_branch: {
        carryLevel: 'courier_to_branch' as const,
        matchColumn: 'courier_id' as const,
        fromStatus: SettlementStatus.PENDING,
        // Filial bo'lsa — filialda; bo'lmasa (HQ sotuvi) naqd allaqachon
        // HQ'da, shuning uchun darhol BRANCH_SETTLED.
        toStatus: (settlement: OrderSettlement) =>
          settlement.branch_id
            ? SettlementStatus.COURIER_SETTLED
            : SettlementStatus.BRANCH_SETTLED,
        amountField: 'courier_amount' as const,
        stamp: (now: Date) => ({
          courier_to_branch_at: now,
          courier_to_branch_by: stampBy,
        }),
      },
      branch_to_hq: {
        carryLevel: 'branch_to_hq' as const,
        matchColumn: 'branch_id' as const,
        fromStatus: SettlementStatus.COURIER_SETTLED,
        /**
         * 63HO6cBU (PR-C) — market ulushini filial o'zi to'lagan qator
         * (`market_paid_by_branch_at`) HQ'ga yetgach darhol MARKET_SETTLED:
         * HQ uni marketga qayta to'lamaydi. Oyog'i — faqat HQ ulushi.
         */
        // WX-2 — market ulushi 0 bo'lgan qator ham: HQ marketga hech narsa
        // to'lamaydi, BRANCH_SETTLED da abadiy osilib qolmasin.
        toStatus: (settlement: OrderSettlement) =>
          isMarketPaidByBranch(settlement) ||
          money2(Number(settlement.market_amount ?? 0) || 0) === 0
            ? SettlementStatus.MARKET_SETTLED
            : SettlementStatus.BRANCH_SETTLED,
        legOf: branchToHqLeg,
        amountField: 'branch_amount' as const,
        // X737-5 — filial to'lamagan, market ulushi 0 qator shu bosqichda
        // MARKET_SETTLED bo'ladi: HQ → market bosqichi ham (0 so'm) yopilgan
        // deb belgilanadi (`hq_to_market_at` null qolib ketmasin).
        stamp: (now: Date, row: OrderSettlement) => ({
          branch_to_hq_at: now,
          branch_to_hq_by: stampBy,
          ...(!isMarketPaidByBranch(row) &&
          money2(Number(row.market_amount ?? 0) || 0) === 0
            ? { hq_to_market_at: now, hq_to_market_by: stampBy }
            : {}),
        }),
      },
      hq_to_market: {
        carryLevel: 'hq_to_market' as const,
        matchColumn: 'market_id' as const,
        fromStatus: SettlementStatus.BRANCH_SETTLED,
        // 63HO6cBU — filial to'lagan (belgilangan) qator HQ to'loviga hech
        // qachon tushmaydi: u `branch_to_hq` da to'g'ridan-to'g'ri
        // MARKET_SETTLED bo'ladi, BRANCH_SETTLED bo'lmaydi.
        toStatus: () => SettlementStatus.MARKET_SETTLED,
        // 63HO6cBU — filial qisman to'lagan qism HQ qarzidan ayiriladi.
        legOf: hqToMarketLeg,
        amountField: 'market_amount' as const,
        stamp: (now: Date) => ({
          hq_to_market_at: now,
          hq_to_market_by: stampBy,
        }),
      },
    };
  }

  /**
   * C8 (CODE-06) — kuryerning SOF-NOL PENDING `courier_to_branch` qatorlarini
   * yopish (`order.settlement.close_zero_courier_rows`).
   *
   * ⚠️ NEGA KERAK. Qatorlar faqat MUSBAT topshiriq ichidagi FIFO bilan
   * yopiladi (finance 0 so'mni qabul qilmaydi). Kuryerning oxirgi sotuvi
   * aynan uning ulushiga teng bo'lsa qator 0, kassa ham 0 — menejer 0 so'm
   * qabul qila olmaydi, kuryerni o'tkazish / filialdan chiqarish esa PENDING
   * qator tufayli abadiy 409 qaytaradi. Pul ko'chmaydi, faqat daftar yopiladi.
   *
   * Shartlar (hammasi bitta tranzaksiyada, qoldiq qatori QULFLANGAN holda,
   * `runFifoSettlement({ requireZeroNet })`):
   *   • kuryerning BARCHA PENDING qatorlari `courier_amount` yig'indisi
   *     AYNAN 0 tiyin VA `courier_to_branch` qoldig'i AYNAN 0;
   *   • YOKI (MONEY-02) qoldiq musbat va o'sha yig'indiga AYNAN teng (butun
   *     tiyin), har qator qoldiq turgan filialniki — qatorlar oddiy FIFO
   *     bilan qoldiq hisobidan yopiladi, qoldiq 0 bo'ladi (superadmin
   *     kreditidan keyin AYNI summaga qayta sotuv);
   *   • nol lump-sum FIFO BARCHA qatorlarni yopadi (hammasi yoki hech narsa).
   * Biror shart bajarilmasa hech narsa o'zgarmaydi: `closed_count: 0`,
   * sabab `skipped_reason` da. Keyin kaskad — `advanceSettlement` dagi kabi
   * (best-effort). Xatolar har doim RpcException (RMQ qayta navbatga
   * qo'ymasin). Javob: `successRes({closed_count, ...})` + yuqori darajadagi
   * `closed_count`.
   */
  async closeZeroCourierRows(data: {
    courier_id?: string | null;
    requester?: { id?: string | null; roles?: string[] } | null;
  }) {
    const courierId = String(data?.courier_id ?? '').trim();
    if (!/^\d+$/.test(courierId)) {
      this.badRequest("courier_id raqam ko'rinishida bo'lishi kerak");
    }
    const requesterId = String(data?.requester?.id ?? '').trim() || null;
    const configs = this.buildSettlementConfigs(requesterId);
    const cascadeRequesterId = requesterId ?? 'system';

    try {
      const result = await this.runFifoSettlement({
        ...configs.courier_to_branch,
        matchValue: courierId,
        lumpSum: 0,
        requesterId: cascadeRequesterId,
        postLeg: async () => {},
        requireZeroNet: true,
      });

      if (!result.rejected && result.settled_order_ids.length) {
        // Kaskad — advance'dagi kabi; C10: HQ nomidagi qoldiq qo'llanmaydi.
        const hqBranchId = result.touched.branch_ids.length
          ? await this.resolveHqBranchId()
          : null;
        await this.applyPendingCarries(
          'branch_to_hq',
          result.touched.branch_ids.filter((id) => id !== hqBranchId),
          configs,
          cascadeRequesterId,
        );
        await this.applyPendingCarries(
          'hq_to_market',
          result.touched.market_ids,
          configs,
          cascadeRequesterId,
        );
        // MONEY-02: qoldiq hisobidan yopilgan bo'lsa — sarflangan qoldiq ham.
        this.logger.log(
          `Net-zero courier rows closed: courier=${courierId} count=${result.settled_order_ids.length}${result.allocated ? ` carry_used=${result.allocated}` : ''} by=${requesterId ?? 'unknown'}`,
        );
        // jtB0i4y3 — sof-nol yopish ham daftar o'zgarishi: jurnalga.
        await this.auditSettlement({
          level: 'courier_to_branch',
          matchValue: courierId,
          amount: 0,
          requesterId,
          requestId: null,
          result,
          kind: 'close_zero',
        });
      }

      const closedCount = result.rejected ? 0 : result.settled_order_ids.length;
      return {
        ...successRes(
          {
            courier_id: courierId,
            closed_count: closedCount,
            closed_order_ids: result.rejected ? [] : result.settled_order_ids,
            skipped_reason: result.rejected ?? null,
          },
          200,
          closedCount
            ? 'Net-zero courier settlement rows closed'
            : 'Nothing to close',
        ),
        closed_count: closedCount,
      };
    } catch (error) {
      if (error instanceof RpcException) {
        throw error;
      }
      this.logger.warn(
        `order.settlement.close_zero_courier_rows failed (courier=${courierId}): ${(error as Error)?.message ?? error}`,
      );
      throw new RpcException({
        statusCode: 500,
        message:
          "Kuryerning sof-nol hisob-kitob qatorlarini yopib bo'lmadi (ma'lumotlar bazasi xatosi)",
      });
    }
  }

  /**
   * Courier hands a lump sum to the branch — FIFO-settles the courier's oldest
   * PENDING orders (courier → branch). Only reduces the courier's owed balance;
   * the branch was already credited at sale time.
   */
  settleCourierToBranch(): never {
    return this.deprecatedSettlementPath('courier_to_branch');
  }

  /**
   * Branch remits a lump sum to HQ — FIFO-settles the branch's oldest
   * COURIER_SETTLED orders (branch → HQ): branch owed-balance down, MAIN up.
   */
  settleBranchToHq(): never {
    return this.deprecatedSettlementPath('branch_to_hq');
  }

  /**
   * HQ pays a market a lump sum — FIFO-settles the market's oldest
   * BRANCH_SETTLED orders (HQ → market): MAIN down, market owed-balance down.
   */
  settleHqToMarket(): never {
    return this.deprecatedSettlementPath('hq_to_market');
  }
}
