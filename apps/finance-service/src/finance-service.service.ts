import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import {
  And,
  Between,
  DataSource,
  EntityManager,
  EntityMetadataNotFoundError,
  FindOperator,
  FindOptionsOrder,
  FindOptionsWhere,
  In,
  IsNull,
  LessThanOrEqual,
  MoreThanOrEqual,
  Not,
  QueryFailedError,
  Raw,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { Cashbox } from './entities/cashbox.entity';
import { CashboxHistory } from './entities/cashbox-history.entity';
import { Shift, ShiftStatus } from './entities/shift.entity';
import {
  applyCashboxCardSelection,
  DEFAULT_CARD_NAME,
} from './cashbox-card/cashbox-card.service';
import { CashboxCard } from './entities/cashbox-card.entity';
import {
  historyMethodCardSql,
  namedSqlBinder,
  quoteTablePath,
  resolveHistoryMethodCardFilter,
  type HistoryMethodCardInput,
} from './history-filters/history-method-card.filter';
import { resolveSpendExpenseCategory } from './expense-category/expense-category.service';
import {
  aggregateExpenseReport,
  buildExpenseReportSql,
} from './expense-category/expense-report';
import { ExpenseCategory } from '@app/common/enums';
import {
  EXPENSE_CATEGORY_NONE,
  isExpenseCategory,
  resolveLedgerExpenseCategory,
} from '@app/common/finance/expense-category';
import {
  buildExtraCostNeutralizeSql,
  FINANCIAL_BALANCE_ADVISORY_LOCK_KEY,
  isExtraCostLedgerEntry,
} from '@app/common/finance/extra-cost-ledger';
import {
  BRANCH_SHIFT_REQUIRED_MESSAGE,
  SHIFT_REQUIRED_MESSAGE,
  isShiftRequiredFor,
  shiftGateBlockedLogLine,
  shiftGateScope,
} from './shift-gate';
import {
  CardMovementType,
  CashboxCardMovement,
} from './entities/cashbox-card-movement.entity';
import { UserSalary } from './entities/user-salary.entity';
import { OperatorEarning } from './entities/operator-earning.entity';
import { OperatorPayment } from './entities/operator-payment.entity';
import { FinancialBalanceHistory } from './entities/financial-balance-history.entity';
import { CashboxExpenseCategory } from './entities/cashbox-expense-category.entity';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogQuery,
  ActivityLogService,
  Cashbox_type,
  Commission_type,
  FinancialSource_type,
  Operation_type,
  Order_status,
  PaymentMethod,
  Source_type,
  isReceiptPaymentMethod,
  isTransferReceiptPaymentMethod,
  rmqSend,
  OutboxService,
  OutboxEvent,
  businessDayLocalSql,
  businessDayRange,
  businessDayKey,
  businessDayStart,
  businessDayEnd,
  isDayKey,
  pnlSql,
  type PnlGranularity,
  type PnlPoint,
  toPublicUserSummary,
  type PublicUserSummary,
} from '@app/common';
import {
  matchRollbackReversals,
  rollbackKindOf,
} from './cashbox-history-rollback-link';
import {
  buildMarketTransferView,
  marketTransferIds,
  type MarketTransferLookup,
  type MarketTransferView,
} from './cashbox-history-market-transfer';
// PR-D: alohida yo'l — `jest.mock('@app/common')` qiladigan spec'lar ham ko'rsin.
import {
  MONEY_MAX,
  formatMoneyLimit,
  isNearCents,
} from '@app/common/finance/money';
import { LOOKUP_LIST_MAX_LIMIT } from '@app/common/pagination/list-limit';
import { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout } from 'rxjs';
import { randomUUID } from 'node:crypto';
import { CreateCashboxDto } from './dto/cashbox/create-cashbox.dto';
import { FindCashboxByUserDto } from './dto/cashbox/find-cashbox-by-user.dto';
import { UpdateCashboxBalanceDto } from './dto/cashbox/update-cashbox-balance.dto';
import { FindHistoryDto } from './dto/history/find-history.dto';
import { OpenShiftDto } from './dto/shift/open-shift.dto';
import { CloseShiftDto } from './dto/shift/close-shift.dto';
import { FindShiftsDto } from './dto/shift/find-shifts.dto';
import { FindSalaryByUserDto } from './dto/salary/find-salary-by-user.dto';
import { FinanceNotificationService } from './notification/finance-notification.service';
import { SettlementUnappliedService } from './settlement/settlement-unapplied.service';
import { CourierPaymentAckService } from './courier-payment/courier-payment-ack.service';
import { FinanceRealtimeService } from './realtime/finance-realtime.service';
import type { ShiftAccountCheckService } from './shift-account-check/shift-account-check.service';
import { SHIFT_ACCOUNT_CHECKS } from './shift-account-check/shift-account-check.token';
import {
  CASHBOX_RECEIPTS,
  type LinkedReceiptRef,
  type ReceiptLinkRequest,
} from './cashbox-receipt/cashbox-receipt.token';
import type { CashboxReceiptService } from './cashbox-receipt/cashbox-receipt.service';
import {
  briefReceipt,
  fullReceipt,
  isReceiptFilterStatus,
  loadReceiptsForHistory,
  receiptStatusIdCondition,
  type ReceiptTables,
} from './cashbox-receipt/cashbox-receipt.views';
import type { CashboxReceipt } from './entities/cashbox-receipt.entity';
import type { PickupFifoService } from './pickup-visit/pickup-fifo.service';
import { PICKUP_FIFO } from './pickup-visit/pickup-fifo.token';

/** `identity.user.find_by_ids` bir chaqiruvda (identity `cleanBigintIds` chegarasi). */
const USERS_BY_IDS_CHUNK = 500;

/**
 * T3 — entity NOMI bo'yicha (sinf importi emas): eski spec'lar `@app/common`
 * ni mock qiladi, `BaseEntity` li entity'ni yuklash ularni yiqitardi.
 */
const CASHBOX_RECEIPT_ENTITY = 'CashboxReceipt';

/**
 * Masofadagi servisda shu pattern uchun handler yo'q (eski identity — hali
 * deploy qilinmagan). @nestjs/microservices RMQ server buni «no matching
 * message handler» satri bilan qaytaradi.
 */
function isNoMessageHandler(error: unknown): boolean {
  const message =
    error && typeof error === 'object'
      ? (error as { message?: unknown }).message
      : error;
  return (
    typeof message === 'string' &&
    message.toLowerCase().includes('no matching message handler')
  );
}
import {
  SHIFT_REPORTS,
  type ShiftReportTrigger,
} from './shift-report/shift-report.token';
import { ShiftScheduleClaim } from './entities/shift-schedule-claim.entity';
import {
  autoCloseClaimKey,
  autoClosedLabel,
  autoOpenClaimKey,
  autoOpenedLabel,
} from './shift-auto-close/shift-schedule.rules';
import {
  attachCorrectionViews,
  buildTransferView,
  classifyTransfer,
  evaluateCorrectable,
  isCorrectableType,
  loadTransferLegs,
  readWindowSetting,
  resolveRootHistoryId,
  transferPartyIds,
  type CorrectableTransferView,
  type HistoryWithCashbox,
  type TransferShape,
} from './payment-correction/payment-correction.rules';
import { attachHistoryRoutes } from './history-route/history-route';
import {
  computeRestatedBalances,
  loadRestatementFixes,
  withRestatedBalance,
} from './history-route/restated-balance';
import {
  markPassThrough,
  passThroughFilter,
  passThroughPartners,
  passThroughSql,
} from './history-route/pass-through';

/**
 * `order.find_all` qatoridan market to'lovi sinxroni o'qiydigan maydonlar
 * (audit M9). Pul maydonlari numeric ustunlar — matn bo'lib ham kelishi
 * mumkin, shu bois `Number(...)` bilan o'qiladi.
 */
/**
 * (2026-11-14) Tarix tafsilotidagi karta — faqat ko'rsatish uchun maydonlar
 * (balans va smena sozlamalari yo'q). `id: null` — Asosiy karta yozuvi hali
 * yaratilmagan kassa (nom — `DEFAULT_CARD_NAME`).
 */
export interface HistoryDetailCard {
  id: string | null;
  name: string;
  is_default: boolean;
  kind: string | null;
  bank_name: string | null;
  card_network: string | null;
  last4: string | null;
  holder_name: string | null;
}

/**
 * (2026-12-21) Kuryer / market qatoridagi karta qaysi MAIN qatordan olingani
 * (`card_leg`): `operation_type` — o'sha MAIN qator yo'nalishi (`expense` —
 * pul kartadan chiqdi, `income` — kartaga tushdi).
 */
export interface HistoryDetailCardLeg {
  id: string;
  operation_type: Operation_type;
}

interface MarketPayableOrder {
  id: string;
  status?: Order_status | string | null;
  to_be_paid?: number | string | null;
  paid_amount?: number | string | null;
  extra_cost?: number | string | null;
  createdAt?: string | Date | null;
}

/** `paymentsFromCourier` / `applyCourierPaymentInTx` kirishi. */
export interface CourierPaymentInput {
  courier_id: string;
  amount: number;
  payment_method: PaymentMethod;
  payment_date?: string;
  comment?: string;
  market_id?: string;
  created_by?: string;
  receiver_user_id?: string;
  receiver_cashbox_type?: Cashbox_type;
  // Per-request idempotency token from the gateway; dedupes RMQ redelivery /
  // double-submit so the cash is never moved twice. (Audit P0-3.)
  dedup_epoch?: string;
  /**
   * Zv3MLn0a — CLICK pul QABUL QILUVCHI kassaning (HQ MAIN yoki menejer
   * yo'lida filial kassasi) qaysi kartasiga tushdi. Yo'q — Asosiy karta.
   */
  card_id?: string;
  /** T3 — gateway: faqat superadmin/admin'ning HQ'ga qabul yo'li. */
  receipt_policy?: { kind?: unknown };
  receipt_id?: unknown;
}

/** `paymentsToMarket` / `applyMarketPaymentInTx` kirishi. */
export interface MarketPaymentInput {
  market_id: string;
  amount: number;
  payment_method: PaymentMethod;
  payment_date?: string;
  comment?: string;
  created_by?: string;
  // Per-request idempotency token from the gateway. (Audit P0-3.)
  dedup_epoch?: string;
  // (3PE0B03q) "O'tkazma manbasi" — faqat audit.
  transfer_source_user_id?: string;
  // 3PE0B03q — CLICK to'lov MAIN kassaning qaysi nomli kartasidan.
  card_id?: string;
  /**
   * Audit M4 (2026-11-11) — pul QAYSI kassadan chiqadi. Sukut — HQ (MAIN).
   * `branch` — menejerning «Marketga to'lov»i: o'z filial kassasidan
   * (`payer_user_id` = filial id, gateway JWT'dan qo'yadi). `card_id` shu
   * filial kassasining kartasi bo'lishi shart.
   */
  payer_cashbox_type?: Cashbox_type;
  payer_user_id?: string;
  /**
   * 63HO6cBU (P0, PR-C) — filial to'lovchi bo'lsa MAJBURIY: gateway
   * order-service'dan olgan filial ulushi (o'z filiali marketi uchun, pul
   * filialda va HQ'ga berilmagan Σ market_amount). Summa undan oshsa 400;
   * market «kassa qarzga ishlaydi» chegarasi menejerga qo'llanmaydi.
   */
  branch_share?: number;
}

/** `paymentFromBranchToMain` / `applyBranchToMainInTx` kirishi. */
export interface BranchToMainInput {
  branch_id: string;
  amount: number;
  payment_method: PaymentMethod;
  payment_date?: string;
  comment?: string;
  created_by?: string;
  // Per-request idempotency token from the gateway. (Audit P0-3.)
  dedup_epoch?: string;
  // (3PE0B03q) "O'tkazma manbasi" — faqat audit.
  transfer_source_user_id?: string;
  // 3PE0B03q — CLICK pul MAIN kassaning qaysi nomli kartasiga tushdi.
  card_id?: string;
  // Zv3MLn0a — CLICK pul FILIAL kassasining qaysi kartasidan chiqdi.
  branch_card_id?: string;
  /** T3 — gateway: `{ kind: 'branch_to_hq' }`. */
  receipt_policy?: { kind?: unknown };
  receipt_id?: unknown;
  /** (2026-11-11) «Marketga o'tkazma» — faqat `click_to_market` bilan. */
  market_id?: string;
}

/** (8OYPuz7J) Smena qatori + ochgan / yopgan xodim ismi (identity'dan). */
export type ShiftWithNames = Shift & {
  opened_by_name: string | null;
  closed_by_name: string | null;
};

/** 63HO6cBU (PR-B) — filialda qo'lda chiqim / kirim yo'q. */
export const BRANCH_MANUAL_EXPENSE_MESSAGE =
  'Filial kassasidan xarajat qilinmaydi — filial puli bosh ofisga topshiriladi';
export const BRANCH_MANUAL_INCOME_MESSAGE =
  "Filial kassasini qo'lda to'ldirib bo'lmaydi";

/** Kassa tarixi tafsilotidagi bog'langan qator (rollback ↔ sotuv). */
interface RollbackLinkView {
  id: string;
  source_type: string;
  operation_type: string;
  amount: number;
  balance_after: number;
  comment: string | null;
  created_at: Date;
}

@Injectable()
export class FinanceServiceService implements OnModuleInit, OnModuleDestroy {
  private static readonly MAIN_CASHBOX_USER_ID = '0';
  private readonly logger = new Logger(FinanceServiceService.name);

  /**
   * Market bo'yicha to'lovdan KEYINGI buyurtma sinxronlari navbati (audit M2).
   * Sinxron javobni kutdirmaydi (fonda ishlaydi), lekin bitta marketning
   * sinxronlari KETMA-KET bajariladi: ikki to'lov bir xil SOLD buyurtmalarni
   * parallel o'qib, ularga to'lovni ikki marta yozmasligi uchun.
   */
  private readonly marketOrderSyncChains = new Map<string, Promise<void>>();

  /**
   * Fondagi ishlar (buyurtma sinxroni, hamkor xabari) — servis to'xtaganda
   * (deploy) ular yarmida uzilmasligi uchun `onModuleDestroy` biroz kutadi.
   */
  private readonly pendingFollowUps = new Set<Promise<void>>();
  private static readonly FOLLOW_UP_DRAIN_TIMEOUT_MS = 5_000;

  /**
   * (SPEC v2) Kechiktirilgan qo'shimcha xarajat ortiqchasi — HOZIR
   * bajarilayotgan ishlar (`dedup_key` → promise). Bir vaqtda kelgan takror
   * (outbox timeout'dan keyingi qayta yuborish) AYNI promise'ni oladi —
   * birinchisining HAQIQIY natijasini (xato bo'lsa xatoni, outbox qayta
   * yuboradi). Aynan bir marta qo'llash xotirada EMAS: order-service
   * `overage_applied_at` belgisi bilan bitta tranzaksiyada (qayta ishga
   * tushish / qayta yetkazish ham ikkinchi marta qo'llamaydi).
   */
  private readonly extraCostOverageRuns = new Map<
    string,
    Promise<{ applied: boolean; duplicate: boolean }>
  >();

  constructor(
    @InjectRepository(Cashbox)
    private readonly cashboxRepo: Repository<Cashbox>,
    @InjectRepository(CashboxHistory)
    private readonly historyRepo: Repository<CashboxHistory>,
    @InjectRepository(Shift) private readonly shiftRepo: Repository<Shift>,
    @InjectRepository(UserSalary)
    private readonly salaryRepo: Repository<UserSalary>,
    @InjectRepository(OperatorEarning)
    private readonly earningRepo: Repository<OperatorEarning>,
    @InjectRepository(OperatorPayment)
    private readonly paymentRepo: Repository<OperatorPayment>,
    @InjectRepository(FinancialBalanceHistory)
    private readonly financialHistoryRepo: Repository<FinancialBalanceHistory>,
    private readonly dataSource: DataSource,
    private readonly activityLog: ActivityLogService,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    private readonly outbox: OutboxService,
    // (ePpLHPX2) To'lov / balans to'ldirish → bildirishnoma (FAQAT outbox,
    // pul tranzaksiyasi ichida). Ixtiyoriy: eski spec'lar servisni
    // 13 argument bilan quradi — u holda bildirishnoma yo'q.
    @Optional()
    private readonly financeNotifications?: FinanceNotificationService,
    // znD3KaZL — advance javobidagi FIFO qoldig'ini `finance_settlement_
    // unapplied` ga yozish (tezkor yo'l). Ixtiyoriy: eski spec'lar
    // servisni 13/14 argument bilan quradi — u holda faqat WARN log.
    @Optional()
    private readonly settlementUnapplied?: SettlementUnappliedService,
    // (2crjWf7v #4) kuryer kvitansiya javobi — hisobot ro'yxatida flag.
    @Optional()
    private readonly courierAcks?: CourierPaymentAckService,
    // (rWdLuoP3) Smena yopildi → realtime (outbox → gateway → socket).
    // Ixtiyoriy: eski spec'lar servisni usiz quradi — u holda hodisa yo'q.
    @Optional()
    private readonly financeRealtime?: FinanceRealtimeService,
    // (kiZgTybn) Yopishda har karta qoldig'ini tasdiqlash + hisobot.
    // Ixtiyoriy: eski spec'lar usiz quradi — u holda `accounts[]` e'tiborsiz.
    @Optional()
    @Inject(SHIFT_ACCOUNT_CHECKS)
    private readonly shiftAccountChecks?: ShiftAccountCheckService,
    // (gWI4gYkw) Yopilgandan keyin smena hisobotini yuborish (fon).
    // Ixtiyoriy: eski spec'lar usiz quradi — u holda navbat `pending`
    // qoladi (scheduler oladi) yoki umuman ishlatilmaydi.
    @Optional()
    @Inject(SHIFT_REPORTS)
    private readonly shiftReports?: ShiftReportTrigger,
    // T3 — kassa chekini pul tranzaksiyasida bog'lash. Ixtiyoriy: eski
    // spec'lar usiz quradi — u holda `receipt_policy` e'tiborsiz.
    @Optional()
    @Inject(CASHBOX_RECEIPTS)
    private readonly receipts?: CashboxReceiptService,
    // B824gOu5 — pickup haqi market to'lovining FIFO hovuziga; tarix qatoriga
    // `parcel_count` / `is_free`. Ixtiyoriy: eski spec'lar usiz quradi.
    @Optional()
    @Inject(PICKUP_FIFO)
    private readonly pickupFifo?: PickupFifoService,
    // (mUhkJHmi) `correctable.transfer.receiver.name` — filial nomi. Ixtiyoriy:
    // eski spec'lar usiz quradi — u holda nom `null`.
    @Optional()
    @Inject('BRANCH')
    private readonly branchClient?: ClientProxy,
  ) {}

  /**
   * T3 — gateway'ning `receipt_policy` si (faqat 3 HTTP yo'li: qo'lda
   * chiqim, kuryer → HQ, filial → HQ). Ichki RMQ chaqiruvlarida yo'q —
   * chek talab qilinmaydi. BE-C (2026-11-10): uchalasida ham chek faqat
   * karta (`click`) to'lovida qo'llanadi (`isReceiptPaymentMethod`); HQ'ga
   * o'tkazmada (kuryer / filial) 2026-11-12 dan «Marketga o'tkazma»
   * (`click_to_market`) ham — `isTransferReceiptPaymentMethod`.
   */
  private receiptRequest(
    data: {
      receipt_policy?: { kind?: unknown };
      receipt_id?: unknown;
      created_by?: unknown;
    },
    kind: ReceiptLinkRequest['kind'],
  ): ReceiptLinkRequest | null {
    if (!this.receipts || data?.receipt_policy?.kind !== kind) return null;
    return {
      kind,
      receipt_id: data.receipt_id,
      requester_id: data.created_by,
    };
  }

  /**
   * T3 — HQ'ga o'tkazma cheki: `history_id` — MAIN INCOME, `counter` —
   * kuryer EXPENSE; ikkalasi `transfer_id` (T6) bo'yicha topiladi (vaqt
   * taxminiga tayanmaydi).
   */
  private async linkTransferReceipt(
    manager: EntityManager,
    request: ReceiptLinkRequest,
    ctx: {
      transfer_id: string;
      receiver_cashbox_id: string;
      counter_cashbox_id: string;
      amount: number;
      payment_method: PaymentMethod | string;
      courier_id?: string | null;
    },
  ): Promise<LinkedReceiptRef | null> {
    if (!this.receipts) return null;
    const legs = await manager.find(CashboxHistory, {
      where: { transfer_id: ctx.transfer_id },
    });
    const income = legs.find(
      (leg) =>
        String(leg.cashbox_id) === ctx.receiver_cashbox_id &&
        leg.operation_type === Operation_type.INCOME,
    );
    const expense = legs.find(
      (leg) =>
        String(leg.cashbox_id) === ctx.counter_cashbox_id &&
        leg.operation_type === Operation_type.EXPENSE,
    );
    // (2026-11-12) `click` va `click_to_market` — «chek talab qilish»
    // sozlamasi ikkalasiga ham ta'sir qiladi; naqd — chek yo'q.
    const applicable =
      isTransferReceiptPaymentMethod(ctx.payment_method) && Boolean(income);
    return this.receipts.linkInTx(manager, request, {
      applicable,
      history_id: String(income?.id ?? ''),
      counter_history_id: expense ? String(expense.id) : null,
      entered_amount: ctx.amount,
      payment_method: String(ctx.payment_method),
      card_id: income?.card_id ? String(income.card_id) : null,
      courier_id: ctx.courier_id ?? null,
    });
  }

  private async findCourierReplayReceipt(
    manager: EntityManager,
    data: CourierPaymentInput,
  ): Promise<LinkedReceiptRef | null> {
    if (!this.receipts) return null;
    const courierCashbox = await manager.findOne(Cashbox, {
      where: {
        user_id: String(data.courier_id),
        cashbox_type: Cashbox_type.FOR_COURIER,
      },
    });
    if (!courierCashbox) return null;
    const leg = await this.findDedupLeg(manager, {
      cashbox_id: String(courierCashbox.id),
      source_type: Source_type.COURIER_PAYMENT,
      source_id: String(data.courier_id),
      dedup_epoch: String(data.dedup_epoch ?? '').trim(),
    });
    return leg
      ? this.receipts.findForReplay(manager, {
          counter_history_id: String(leg.id),
        })
      : null;
  }

  /** O'tkazmaning manba (kuryer / filial) EXPENSE oyog'i — takror uchun. */
  private findDedupLeg(
    manager: EntityManager,
    params: {
      cashbox_id: string;
      source_type: Source_type;
      source_id: string;
      dedup_epoch: string;
    },
  ) {
    if (!params.dedup_epoch) return Promise.resolve(null);
    return manager.findOne(CashboxHistory, {
      where: {
        cashbox_id: String(params.cashbox_id),
        source_type: params.source_type,
        source_id: String(params.source_id),
        operation_type: Operation_type.EXPENSE,
        dedup_epoch: params.dedup_epoch,
      },
    });
  }

  async onModuleInit() {
    const main = await this.cashboxRepo.findOne({
      where: {
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
        isDeleted: false,
      },
    });

    if (!main) {
      const entity = this.cashboxRepo.create({
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
        balance: 0,
        balance_cash: 0,
        balance_card: 0,
      });
      await this.cashboxRepo.save(entity);
    }

    await this.neutralizeExtraCostLedger();
  }

  /**
   * Eski qo'shimcha xarajat yozuvlari qoldig'ini neytrallash (migratsiya 274
   * bilan bir xil SQL, idempotent). Migratsiya eski servislar ishlab turganda
   * yuradi — o'sha oraliqda eski finance yozib qo'ygan qator shu yerda
   * tuzaladi. Qoldiq 0 bo'lsa hech narsa yozilmaydi. Xato servis ishga
   * tushishini to'xtatmaydi (keyingi ishga tushishda qayta urinadi).
   */
  private async neutralizeExtraCostLedger(): Promise<void> {
    try {
      const table = this.dataSource.getMetadata(
        FinancialBalanceHistory,
      ).tablePath;
      await this.dataSource.query(buildExtraCostNeutralizeSql(table));
    } catch (error) {
      this.logger.warn(
        `extra cost ledger neutralize skipped: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * Deploy/to'xtatishda fondagi to'lov ishlarini (buyurtma sinxroni, hamkor
   * xabari) qisqa muddat kutadi. Ular best-effort: muddat tugasa yoki xato
   * bo'lsa — faqat kutish to'xtaydi, pul harakati allaqachon commit bo'lgan.
   */
  async onModuleDestroy() {
    if (!this.pendingFollowUps.size) {
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled([...this.pendingFollowUps]),
      new Promise<void>((resolve) => {
        timer = setTimeout(
          resolve,
          FinanceServiceService.FOLLOW_UP_DRAIN_TIMEOUT_MS,
        );
      }),
    ]);
    if (timer) {
      clearTimeout(timer);
    }
  }

  private successRes(data: any, code = 200, message = 'success') {
    return {
      statusCode: code,
      message,
      data,
    };
  }

  private auditActor(requester?: { id?: string; roles?: string[] } | null): {
    user_id: string | null;
    user_role: string | null;
  } {
    const roles = requester?.roles ?? [];
    return {
      user_id: requester?.id ? String(requester.id) : null,
      user_role: roles.length ? roles.join(',') : null,
    };
  }

  async auditLogQuery(q: ActivityLogQuery) {
    return this.activityLog.query(q ?? {});
  }

  async auditLogByEntity(
    entity_type: string,
    entity_id: string,
    limit?: number,
  ) {
    return this.activityLog.findByEntity(entity_type, entity_id, limit ?? 50);
  }

  private toRpcError(error: unknown): never {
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

  /**
   * `created_by` — bigint ustun. Kargo sotuvining eski outbox hodisalarida
   * `'system'` qolgan: raqam bo'lmagan qiymat tizim yozuvi (null) deb olinadi,
   * aks holda hodisa finance'dan abadiy o'tmaydi va market puli yozilmaydi.
   */
  private toCreatedBy(value: string | undefined): string | null {
    return value && /^\d+$/.test(String(value)) ? String(value) : null;
  }

  private assertBigIntId(value: string | undefined, fieldName: string) {
    if (!value || !/^\d+$/.test(String(value))) {
      throw new BadRequestException(`${fieldName} raqamli bo'lishi kerak`);
    }
  }

  /** PR-D (A-5) — pul summasining yuqori chegarasi (`@app/common` MONEY_MAX). */
  static readonly MONEY_MAX = MONEY_MAX;

  private assertPositiveAmount(value: number, fieldName = 'amount') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new BadRequestException(`${fieldName} 0 dan katta bo'lishi kerak`);
    }
    /**
     * PR-D (A-5): ko'pi bilan 2 xonali kasr — 0,005 so'm olish yaxlitlashda
     * tiyin «yaratardi»; chegara — 1e19 `numeric` to'lib 500, 9e17 da double
     * siljishi. Tolerans (`isNearCents`): ichki HISOBLANGAN oyoqlar
     * (order-service sotuv oyog'i `collectible − tariff − share`, outbox
     * orqali — rad etilsa cheksiz qayta urinadi) float xatosi bilan keladi;
     * aniq tiyindagi qiymat esa doim o'tadi.
     */
    if (!isNearCents(value)) {
      throw new BadRequestException(
        `${fieldName} — ko'pi bilan 2 xonali kasr (tiyin) bo'lishi kerak`,
      );
    }
    if (value > MONEY_MAX) {
      throw new BadRequestException(
        `${fieldName} ${formatMoneyLimit(MONEY_MAX)} so'mdan oshmasligi kerak`,
      );
    }
  }

  private parseDate(value?: string | null): Date | undefined {
    if (!value) {
      return undefined;
    }

    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new BadRequestException(`Sana formati noto'g'ri: ${value}`);
    }

    return date;
  }

  private parseSourceTypes(value?: string | null): Source_type[] | undefined {
    const raw = String(value ?? '').trim();
    if (!raw) {
      return undefined;
    }

    const allowed = new Set(Object.values(Source_type));
    const sourceTypes = raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    for (const sourceType of sourceTypes) {
      if (!allowed.has(sourceType as Source_type)) {
        throw new BadRequestException(`source_type noto'g'ri: ${sourceType}`);
      }
    }

    return sourceTypes as Source_type[];
  }

  private normalizeBalance(cashbox: Cashbox) {
    cashbox.balance =
      Number(cashbox.balance_cash) + Number(cashbox.balance_card);
  }

  private async ensureMainCashbox() {
    const main = await this.cashboxRepo.findOne({
      where: {
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
        isDeleted: false,
      },
    });
    if (!main) {
      const created = this.cashboxRepo.create({
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
        balance: 0,
        balance_cash: 0,
        balance_card: 0,
      });
      return this.cashboxRepo.save(created);
    }
    return main;
  }

  /**
   * Sum the balances of all active cashboxes of a given type, in SQL.
   *
   * Perf (audit P2): callers used to `cashboxRepo.find({ where: { cashbox_type } })`
   * and `.reduce()` in JS purely to obtain a total — materialising every row
   * (courier/market cashboxes grow unbounded) just to add up one column. This
   * pushes the aggregation down to `SUM(balance)` so only the scalar crosses the
   * wire. `balance` is a numeric column, so pg returns the SUM as a string.
   */
  /**
   * Filial kassasi qoldig'i > daftardagi "berilishi kerak" bo'lgan filiallar
   * (03avx8hG). Filial kassalari soni filiallar soniga teng — ro'yxat
   * chegaralangan. Bu yordamchi nazorat: xato bo'lsa kompaniya holati
   * hisoboti to'xtamaydi, bo'sh ro'yxat qaytadi (kargo qarzi bilan bir xil).
   */
  private async findBranchCashExceedingPayable(
    payables: Array<{ branch_id: string; amount: number }>,
  ): Promise<
    Array<{
      branch_id: string;
      cashbox_balance: number;
      payable: number;
      excess: number;
    }>
  > {
    try {
      const payableByBranch = new Map(
        payables.map((row) => [String(row.branch_id), Number(row.amount) || 0]),
      );
      const cashboxes = await this.cashboxRepo.find({
        where: { cashbox_type: Cashbox_type.BRANCH, isDeleted: false },
        select: { user_id: true, balance: true },
      });
      return cashboxes
        .map((cashbox) => {
          const branchId = String(cashbox.user_id);
          const cashboxBalance = Number(cashbox.balance) || 0;
          const payable = payableByBranch.get(branchId) ?? 0;
          return {
            branch_id: branchId,
            cashbox_balance: cashboxBalance,
            payable,
            excess: cashboxBalance - payable,
          };
        })
        .filter((row) => row.cashbox_balance > 0 && row.excess > 0)
        .sort((a, b) => b.excess - a.excess);
    } catch (error) {
      this.logger.warn(
        `Filial kassasi nazorati hisoblanmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return [];
    }
  }

  /**
   * Moliyaviy hisobot jami summalari (QGxC7v1E). Ilgari analytics ularni
   * paginatsiyalangan SAHIFA (default 20 qator) ustidan yig'ardi — kirim
   * 30 barobar kam, sof foyda ishorasi teskari chiqardi. Endi AYNI filtrli
   * so'rov sahifasiz, SQL SUM bilan; oylar Toshkent vaqti bo'yicha.
   */
  private async sumHistoryTotals(qb: SelectQueryBuilder<CashboxHistory>) {
    // (2026-11-26) O'tkazma izi (sof 0) kirim / chiqimga kirmaydi.
    const real = `NOT ${passThroughSql('h', this.historyTableSql())}`;
    const income = `COALESCE(SUM(CASE WHEN h.operation_type = 'income' AND ${real} THEN h.amount ELSE 0 END), 0)`;
    const outcome = `COALESCE(SUM(CASE WHEN h.operation_type = 'expense' AND ${real} THEN h.amount ELSE 0 END), 0)`;
    const unpaged = () => qb.clone().skip(undefined).take(undefined).orderBy();

    const totalsRow = await unpaged()
      .select(income, 'income')
      .addSelect(outcome, 'outcome')
      .getRawOne<{ income: string; outcome: string }>();
    const monthlyRows = await unpaged()
      .select(
        // xhiXv3w3 — oy ISH KUNI sanasi bo'yicha (sukut — Toshkent oyi).
        `to_char(${businessDayLocalSql('h."createdAt"')}, 'YYYY-MM')`,
        'month',
      )
      .addSelect(income, 'income')
      .addSelect(outcome, 'outcome')
      .groupBy('month')
      .orderBy('month', 'ASC')
      .getRawMany<{ month: string; income: string; outcome: string }>();

    const totalIncome = Number(totalsRow?.income ?? 0);
    const totalOutcome = Number(totalsRow?.outcome ?? 0);
    return {
      periodTotals: {
        income: totalIncome,
        outcome: totalOutcome,
        net: totalIncome - totalOutcome,
      },
      periodMonthly: monthlyRows.map((row) => ({
        month: row.month,
        income: Number(row.income ?? 0),
        outcome: Number(row.outcome ?? 0),
        amount: Number(row.income ?? 0) - Number(row.outcome ?? 0),
      })),
    };
  }

  private async sumCashboxBalanceByType(
    cashboxType: Cashbox_type,
  ): Promise<number> {
    const row = await this.cashboxRepo
      .createQueryBuilder('c')
      .select('COALESCE(SUM(c.balance), 0)', 'total')
      .where('c.cashbox_type = :cashboxType', { cashboxType })
      .andWhere('c.isDeleted = :active', { active: false })
      .getRawOne<{ total: string }>();
    return Number(row?.total ?? 0);
  }

  /**
   * Faqat MUSBAT balanslar yig'indisi — kassasi musbat marketlarga jami
   * to'lanadigan summa, avanslar ayrilmagan (`marketPayableTotal`, kunlik
   * snapshot `market_payable_total`).
   *
   * Bu /payments «Berilishi kerak» kartasi EMAS: 2026-12-15 dan (Dilshod:
   * «minus bo'lsa ham ayrilsin») karta — imzoli `sumCashboxBalanceByType`
   * (Moliyaviy balans bilan bir xil). Avval (audit M16, 2026-10-01) karta shu
   * musbat yig'indi edi; uni qaytarmang — bo'sh marketga avans kartani
   * kamaytirmay qolardi.
   */
  private async sumPositiveCashboxBalanceByType(
    cashboxType: Cashbox_type,
  ): Promise<number> {
    const row = await this.cashboxRepo
      .createQueryBuilder('c')
      .select('COALESCE(SUM(GREATEST(c.balance, 0)), 0)', 'total')
      .where('c.cashbox_type = :cashboxType', { cashboxType })
      .andWhere('c.isDeleted = :active', { active: false })
      .getRawOne<{ total: string }>();
    return Number(row?.total ?? 0);
  }

  /**
   * (2026-11-26) O'tkazma izi qatorlari → juft id si. Faqat ko'rsatish va
   * jamilar uchun: xato bo'lsa (fail-open) — bo'sh, tarix baribir qaytadi.
   */
  /**
   * J2LZT8tG — kechikkan tuzatish (mig 259) ta'sir qilgan qatorlar: `id → qayta hisoblangan qoldiq` (faqat
   * ko'rsatish, `restated-balance.ts`). Fail-open: xato — bo'sh.
   */
  private async restatedOf(
    rows: readonly CashboxHistory[],
  ): Promise<Map<string, number>> {
    try {
      const fixes = await loadRestatementFixes(
        this.dataSource.manager,
        rows.map((row) => String(row.cashbox_id ?? '')),
      );
      return computeRestatedBalances(rows, fixes);
    } catch (error) {
      this.logger.warn(
        `qayta hisoblangan qoldiq aniqlanmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return new Map();
    }
  }

  private async passThroughOf(
    rows: readonly CashboxHistory[],
  ): Promise<Map<string, string>> {
    try {
      return await passThroughPartners(this.dataSource.manager, rows);
    } catch (error) {
      this.logger.warn(
        `o'tkazma izi aniqlanmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return new Map();
    }
  }

  /**
   * (2026-11-26) «Barchasi» ro'yxatida juft bitta qator (`collapse`): sahifada
   * yo'q juft oyoqlar (chiqim) — `qator id → juft qator` (foydalanuvchilar
   * bilan, ro'yxat qatori shaklida). Fail-open: xato — bo'sh (qator baribir
   * `pass_through` belgisi bilan qaytadi).
   */
  private async passThroughPartnerRows(
    rows: readonly CashboxHistory[],
    partners: ReadonlyMap<string, string>,
  ): Promise<Map<string, Record<string, unknown>>> {
    const out = new Map<string, Record<string, unknown>>();
    const onPage = new Set(rows.map((row) => String(row.id)));
    const missing = [...new Set(partners.values())].filter(
      (id) => !onPage.has(id),
    );
    if (!missing.length) return out;
    try {
      const legs = await this.historyRepo.find({
        where: { id: In(missing) },
        relations: ['cashbox'],
      });
      const enriched = await this.enrichHistoryWithUsers(legs, {
        courierAck: false,
      });
      const byId = new Map(
        enriched.map((leg) => [String(leg.id), leg] as const),
      );
      for (const [rowId, partnerId] of partners) {
        const leg = byId.get(partnerId);
        if (!leg) continue;
        out.set(rowId, {
          id: leg.id,
          cashbox_id: leg.cashbox_id,
          operation_type: leg.operation_type,
          source_type: leg.source_type,
          amount: leg.amount,
          balance_after: leg.balance_after,
          payment_method: leg.payment_method,
          transfer_id: leg.transfer_id,
          payment_date: leg.payment_date,
          createdAt: leg.createdAt,
          // `enrichHistoryWithUsers` qo'shadi (tipida yo'q).
          source_user: (leg as { source_user?: unknown }).source_user ?? null,
          pass_through: true,
          pass_through_pair_id: rowId,
        });
      }
    } catch (error) {
      this.logger.warn(
        `o'tkazma izi jufti o'qilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return out;
  }

  /**
   * Kirim / chiqim jamilari. (2026-11-26) O'tkazma izi (`passThroughPartners`
   * — bitta to'lovda o'sha kassada +X va −X) jamilarga KIRMAYDI: pul kassaga
   * kirmagan, qoldiq o'zgarmagan.
   */
  private calcIncomeOutcome(
    histories: CashboxHistory[],
    passThrough: ReadonlyMap<string, string> = new Map(),
  ) {
    let income = 0;
    let outcome = 0;
    for (const history of histories) {
      if (passThrough.has(String(history.id))) continue;
      if (history.operation_type === Operation_type.INCOME) {
        income += Number(history.amount);
      } else {
        outcome += Number(history.amount);
      }
    }
    return { income, outcome };
  }

  /**
   * Kassa tarixi sana filtri — ISH KUNI (xhiXv3w3), dashboard va GET /orders
   * bilan AYNI qoida (SqVMuhKo). Ilgari 'YYYY-MM-DD' UTC yarim tuni, oxiri esa
   * server TZ'idagi setHours edi (prod UTC → kun Toshkentda 05:00-04:59).
   * To'liq ISO qiymat o'zgarishsiz ishlatiladi. Yaroqsiz qiymat avvalgidek
   * 400 'Invalid date format: <v>'.
   */
  private parseDateRange(fromDate?: string, toDate?: string) {
    this.parseDate(fromDate ?? null);
    this.parseDate(toDate ?? null);
    return businessDayRange(fromDate, toDate);
  }

  /** `order.find_all` sahifasi — order-service `MAX_LIMIT` (100) bilan bir xil. */
  private static readonly MARKET_SYNC_PAGE_SIZE = 100;
  /**
   * Bitta to'lov sinxronida o'qiladigan sahifalar chegarasi (50 × 100 = 5 000
   * buyurtma) — cheksiz aylanishdan himoya.
   */
  private static readonly MARKET_SYNC_MAX_PAGES = 50;

  /** RPC xatosining matni (mikroservis xatosi oddiy obyekt bo'lib keladi). */
  private rpcErrorMessage(error: unknown, fallback: string): string {
    if (error instanceof Error && error.message) {
      return error.message;
    }
    if (error && typeof error === 'object') {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message) {
        return message;
      }
    }
    return fallback;
  }

  /** RPC xatosining HTTP holat kodi. Aniqlanmasa — null. */
  private rpcErrorStatus(error: unknown): number | null {
    if (error instanceof RpcException) {
      const inner = error.getError();
      const code =
        inner && typeof inner === 'object'
          ? (inner as { statusCode?: unknown }).statusCode
          : undefined;
      return typeof code === 'number' ? code : null;
    }
    if (error && typeof error === 'object') {
      const code = (error as { statusCode?: unknown }).statusCode;
      if (typeof code === 'number' && Number.isInteger(code)) {
        return code;
      }
    }
    return null;
  }

  /**
   * Buyurtmaning marketga hali to'lanmagan SOF qismi (audit M9).
   *
   * `to_be_paid` = yig'ilgan naqd − market tarifi. Sotuvda market kassasidan
   * qo'shimcha xarajat (`extra_cost`) ALOHIDA yechiladi, ya'ni market bu
   * buyurtma uchun `to_be_paid − extra_cost` oladi — settlement ledger'idagi
   * `market_amount` (collectible − tarif − extra_cost) bilan bir xil. Ilgari
   * to'liq `to_be_paid` talab qilinardi: market kassasi 0 ga tushsa ham
   * qo'shimcha xarajatli buyurtmalar SOLD bo'lib qolardi. Allaqachon
   * to'langan qism (`paid_amount`) ham ayriladi.
   */
  /**
   * Buyurtma bo'yicha marketga QANCHA qoldi — ISHORALI (BeePost namunasi).
   *
   * ⚠️ `Math.max(..., 0)` ATAYLAB OLIB TASHLANDI. Sof summa `to_be_paid −
   * extra_cost − paid` MANFIY bo'lishi mumkin: extra_cost (kuryer haqqi) market
   * daromadidan (to_be_paid) oshsa, market BIZGA qarzdor bo'ladi. Ilgari qisish
   * tufayli bu qarz hovuzga qaytmasdi va «marketga hamma pulni to'lasam ham
   * oxirgi buyurtmalar yopilmaydi» nuqsoni chiqardi (qisilgan qoldiqlar
   * yig'indisi kassa balansidan katta bo'lardi). Endi ishorali — yig'indi aynan
   * kassa balansiga teng (B824gOu5: FIFO'ga hali olinmagan pickup haqi
   * bo'lsa, kassa shu summaga kam; to'lov hovuzi uni qo'shib oladi).
   *   musbat — marketga qarzdormiz;  manfiy — market bizga qarzdor.
   */
  private marketOrderRemaining(order: MarketPayableOrder): number {
    const toBePaid = Math.max(Number(order?.to_be_paid ?? 0) || 0, 0);
    const extraCost = Math.max(Number(order?.extra_cost ?? 0) || 0, 0);
    const paid = Math.max(Number(order?.paid_amount ?? 0) || 0, 0);
    return toBePaid - extraCost - paid;
  }

  /**
   * Marketga to'lanadigan buyurtmalar (SOLD + PARTLY_PAID), ENG ESKISI
   * BIRINCHI (`sort_by=created_at`, `sort_dir=asc`), sahifama-sahifa.
   *
   * ⚠️ AUDIT M9. Ilgari ikkita `order.find_all` `limit: 1000` bilan
   * chaqirilardi, lekin order-service `limit` ni 100 ga qisadi va sukut
   * tartibi `createdAt DESC` — ya'ni faqat ENG YANGI 100 ta buyurtma
   * ko'rilardi, eskilari abadiy SOLD qolardi (7AWmSQ1p shu 100 tani qayta
   * saralagan, xolos). Endi tartib bazada, sahifalar to'lovni qoplaguncha
   * o'qiladi.
   *
   * O'qish YOZISHDAN OLDIN tugaydi: yozish holatni o'zgartiradi (PAID filtrdan
   * chiqadi) va keyingi sahifalarni siljitardi.
   */
  private async findMarketPayableOrders(
    marketId: string,
    amount: number,
  ): Promise<MarketPayableOrder[]> {
    const pageSize = FinanceServiceService.MARKET_SYNC_PAGE_SIZE;
    const orders: MarketPayableOrder[] = [];
    let covered = 0;
    for (
      let page = 1;
      page <= FinanceServiceService.MARKET_SYNC_MAX_PAGES;
      page += 1
    ) {
      const response = await rmqSend<{ data?: MarketPayableOrder[] }>(
        this.orderClient,
        { cmd: 'order.find_all' },
        {
          query: {
            market_id: marketId,
            status: [Order_status.PARTLY_PAID, Order_status.SOLD],
            sort_by: 'created_at',
            sort_dir: 'asc',
            page,
            limit: pageSize,
          },
        },
      );
      const rows = Array.isArray(response?.data) ? response.data : [];
      for (const row of rows) {
        orders.push(row);
        covered += this.marketOrderRemaining(row);
      }
      if (rows.length < pageSize || covered >= amount) {
        break;
      }
    }
    return orders;
  }

  /**
   * Buyurtmaga to'lov holatini yozadi.
   *
   * SOLD → PARTLY_PAID o'tishi order-service holat mashinasida hali yo'q
   * bo'lishi mumkin — rad etilsa (4xx) faqat `paid_amount` yoziladi: qisman
   * to'langan summa yo'qolmaydi (ilgari butun yozuv tashlab yuborilardi),
   * holat esa SOLD bo'lib qoladi.
   */
  private async writeOrderPayment(
    order: MarketPayableOrder,
    dto: { paid_amount: number; status: Order_status },
    // T6 — to'lov tuzatishi sinxroni: hamkorga holat yuborilmaydi.
    opts: { suppressExternalSync?: boolean } = {},
  ): Promise<void> {
    const extra = opts.suppressExternalSync
      ? { suppress_external_sync: true }
      : {};
    try {
      await rmqSend(
        this.orderClient,
        { cmd: 'order.update_normalized' },
        { id: order.id, dto, ...extra },
      );
    } catch (error) {
      const status = this.rpcErrorStatus(error);
      const isRejectedPartial =
        dto.status === Order_status.PARTLY_PAID &&
        order.status !== Order_status.PARTLY_PAID &&
        status !== null &&
        status >= 400 &&
        status < 500;
      if (!isRejectedPartial) {
        throw error;
      }
      await rmqSend(
        this.orderClient,
        { cmd: 'order.update_normalized' },
        { id: order.id, dto: { paid_amount: dto.paid_amount }, ...extra },
      );
    }
  }

  /**
   * Market to'lovini buyurtmalarga FIFO bo'yicha yozadi (eng eskisi birinchi):
   * qoplangan buyurtma — PAID (`paid_amount = to_be_paid`), chegaradagisi —
   * PARTLY_PAID. Har bir buyurtmadan uning SOF qoldig'i
   * (`marketOrderRemaining`) olinadi. Birinchi xatoda to'xtaydi — FIFO
   * ketma-ketligida "teshik" qolmasin.
   */
  private async applyPaymentToOrders(
    marketId: string,
    amount: number,
    opts: { suppressExternalSync?: boolean } = {},
  ) {
    let paymentInProcess = Number(amount);
    if (!(paymentInProcess > 0)) {
      return;
    }

    const orders = await this.findMarketPayableOrders(
      marketId,
      paymentInProcess,
    );

    for (const order of orders) {
      const remaining = this.marketOrderRemaining(order);
      const fullPaid = Math.max(Number(order.to_be_paid ?? 0) || 0, 0);

      if (remaining < 0) {
        // Market BIZGA qarzdor (extra_cost > daromad) — pul SARFLANMAYDI, aksincha
        // hovuz OSHADI (qarzni keyingi buyurtmalarга qo'llaymiz), order yopiladi.
        // ⚠️ `break` EMAS: hovuz bo'sh bo'lsa ham manfiy qator uni to'ldirishi
        // mumkin — shu bois davom etamiz (BeePost namunasi).
        paymentInProcess -= remaining; // remaining manfiy → pool oshadi
        await this.writeOrderPayment(
          order,
          {
            paid_amount: fullPaid,
            status: Order_status.PAID,
          },
          opts,
        );
      } else if (remaining === 0) {
        // Hisob teng — statusни yopamiz (pulga tegmaymiz).
        await this.writeOrderPayment(
          order,
          {
            paid_amount: fullPaid,
            status: Order_status.PAID,
          },
          opts,
        );
      } else if (paymentInProcess <= 0) {
        // Pul tugadi — musbat qatorni o'tkazib yuboramiz (oldinda manfiy qator
        // hovuzni to'ldirib keyingisini yopishi mumkin, shuning uchun break emas).
        continue;
      } else if (paymentInProcess >= remaining) {
        paymentInProcess -= remaining;
        await this.writeOrderPayment(
          order,
          {
            paid_amount: fullPaid,
            status: Order_status.PAID,
          },
          opts,
        );
      } else {
        const paidBefore = Math.max(Number(order.paid_amount ?? 0) || 0, 0);
        await this.writeOrderPayment(
          order,
          {
            paid_amount: paidBefore + paymentInProcess,
            status: Order_status.PARTLY_PAID,
          },
          opts,
        );
        paymentInProcess = 0;
      }
    }
  }

  /**
   * T6 — marketga to'lov QAYTARILGANDA buyurtmalardagi to'langan qismni
   * kamaytirish: ENG YANGI PAID / PARTLY_PAID buyurtmadan boshlab (to'lov
   * oxirgi yopganlarini birinchi ochadi), `order.payment_reversal.apply`.
   *
   * Buyurtmaning to'lovdan olgan qismi: PAID — `paid_amount − extra_cost`
   * (`applyPaymentToOrders` PAID da `paid_amount = to_be_paid` yozadi, market
   * esa `to_be_paid − extra_cost` olgan), PARTLY_PAID — `paid_amount`. Shu
   * qism kamayadi: qolsa PARTLY_PAID, qolmasa SOLD. Market bizga qarzdor
   * bo'lgan (qismi ≤ 0) PAID buyurtma va CLOSED — tegilmaydi. Birinchi xatoda
   * to'xtaydi (best-effort, fonda — pul allaqachon commit bo'lgan).
   */
  private async revertPaymentFromOrders(marketId: string, amount: number) {
    let left = Math.round(Number(amount) * 100) / 100;
    if (!(left > 0)) {
      return;
    }
    const pageSize = FinanceServiceService.MARKET_SYNC_PAGE_SIZE;
    const orders: MarketPayableOrder[] = [];
    let covered = 0;
    for (
      let page = 1;
      page <= FinanceServiceService.MARKET_SYNC_MAX_PAGES;
      page += 1
    ) {
      const response = await rmqSend<{ data?: MarketPayableOrder[] }>(
        this.orderClient,
        { cmd: 'order.find_all' },
        {
          query: {
            market_id: marketId,
            status: [Order_status.PAID, Order_status.PARTLY_PAID],
            sort_by: 'created_at',
            sort_dir: 'desc',
            page,
            limit: pageSize,
          },
        },
      );
      const rows = Array.isArray(response?.data) ? response.data : [];
      for (const row of rows) {
        orders.push(row);
        covered += this.orderPaidPortion(row);
      }
      if (rows.length < pageSize || covered >= left) {
        break;
      }
    }

    for (const order of orders) {
      if (!(left > 0)) break;
      const portion = this.orderPaidPortion(order);
      if (!(portion > 0)) continue;
      const take = Math.min(portion, left);
      const rest = Math.round((portion - take) * 100) / 100;
      await rmqSend(
        this.orderClient,
        { cmd: 'order.payment_reversal.apply' },
        {
          order_id: String(order.id),
          paid_amount: rest,
          status: rest > 0 ? Order_status.PARTLY_PAID : Order_status.SOLD,
        },
      );
      left = Math.round((left - take) * 100) / 100;
    }
  }

  /** Buyurtmaning market to'lovidan olgan qismi (`revertPaymentFromOrders`). */
  private orderPaidPortion(order: MarketPayableOrder): number {
    const paid = Math.max(Number(order?.paid_amount ?? 0) || 0, 0);
    if (order?.status === Order_status.PAID) {
      const extraCost = Math.max(Number(order?.extra_cost ?? 0) || 0, 0);
      return Math.max(paid - extraCost, 0);
    }
    return order?.status === Order_status.PARTLY_PAID ? paid : 0;
  }

  /**
   * T6 — to'lov qaytarilgan / tuzatilgan market buyurtmalari sinxroni
   * (commit'dan keyin, FONDA, oddiy to'lov sinxroni bilan BIR navbatda —
   * `marketOrderSyncChains`). Avval `reverted` qaytariladi, keyin (tahrirda)
   * `applied` qo'llanadi. Hamkorga xabar YO'Q (ega qarori: jurnalda
   * `partner_notified: false`). Promise hech qachon reject bo'lmaydi.
   */
  scheduleMarketPaymentCorrectionSync(input: {
    market_id: string;
    reverted: number;
    applied?: number | null;
  }): Promise<void> {
    const marketId = String(input.market_id);
    const run = async () => {
      try {
        await this.revertPaymentFromOrders(marketId, Number(input.reverted));
        if (Number(input.applied) > 0) {
          await this.applyPaymentToOrders(marketId, Number(input.applied), {
            suppressExternalSync: true,
          });
        }
      } catch (error) {
        this.logger.warn(
          `payment correction committed, but order sync failed (market_id=${marketId}, reverted=${input.reverted}, applied=${input.applied ?? 0}): ${this.rpcErrorMessage(error, 'unknown sync error')}`,
        );
      }
    };
    const previous = this.marketOrderSyncChains.get(marketId);
    const sync = (previous ?? Promise.resolve())
      .then(run)
      .catch(() => undefined);
    this.marketOrderSyncChains.set(marketId, sync);
    void sync.then(() => {
      if (this.marketOrderSyncChains.get(marketId) === sync) {
        this.marketOrderSyncChains.delete(marketId);
      }
    });
    this.pendingFollowUps.add(sync);
    void sync.then(() => {
      this.pendingFollowUps.delete(sync);
    });
    return sync;
  }

  /**
   * (SPEC v2 §3.5) Kechiktirilgan qo'shimcha xarajat tasdiqlandi va buyurtma
   * to'langan qismi yangi sof qarzdan (to_be_paid − E) oshib ketdi —
   * ortiqcha (`amount`) marketning KEYINGI buyurtmalariga FIFO bo'yicha
   * qo'llanadi, PUL KO'CHMAYDI. Oddiy to'lov sinxroni bilan BIR navbatda
   * (`marketOrderSyncChains`), ikki qadam:
   *   1. `order.extra_cost.apply_overage` — order-service ortiqchani bitta
   *      tranzaksiyada, AYNAN BIR MARTA qo'llaydi (`overage_applied_at`
   *      belgisi; takror — hech narsa qilmaydi, `duplicate: true`);
   *   2. `market_leg` — FOR_MARKET −E (tasdiq uni alohida oyoq qilib
   *      yubormagan), qo'llashdan KEYIN, `updateBalance` dedup'i bilan
   *      (`extra-cost:<id>` — qayta urinishda ikkinchi marta yozilmaydi).
   * Tartib sababi: −E tushgan zahoti kelgan sotuv manfiy balansdan E ni
   * avtomatik to'lardi va ortiqcha o'sha buyurtmaga ikkinchi marta tushardi.
   *
   * order-service outbox'idan keladi (doimiy `finance.*`): xato bo'lsa
   * promise reject bo'ladi — outbox qayta yuboradi; ikkala qadam ham
   * idempotent, ya'ni qayta yuborish, timeout'dan keyingi takror va finance
   * qayta ishga tushishi natijani o'zgartirmaydi.
   */
  scheduleExtraCostOverageSync(input: {
    market_id?: string | null;
    amount?: number | string | null;
    approval_id?: string | number | null;
    order_id?: string | number | null;
    dedup_key?: string | null;
    market_leg?: UpdateCashboxBalanceDto | null;
  }): Promise<{ applied: boolean; duplicate: boolean }> {
    const marketId = String(input?.market_id ?? '').trim();
    const amount = Number(input?.amount ?? 0);
    const approvalId = String(input?.approval_id ?? '').trim();
    if (!/^\d+$/.test(marketId) || !(amount > 0) || !/^\d+$/.test(approvalId)) {
      this.logger.warn(
        `extra cost overage: noto'g'ri hodisa (market_id=${marketId}, amount=${String(input?.amount)}, approval_id=${approvalId}) — e'tiborsiz`,
      );
      return Promise.resolve({ applied: false, duplicate: false });
    }
    const key =
      String(input?.dedup_key ?? '').trim() ||
      `extra-cost-overage:${approvalId}`;
    const inFlight = this.extraCostOverageRuns.get(key);
    if (inFlight) {
      return inFlight;
    }

    let outcome: { applied: boolean; duplicate: boolean } = {
      applied: false,
      duplicate: false,
    };
    let failure: unknown = null;
    const run = async () => {
      try {
        const response = await rmqSend<{
          data?: { applied?: boolean; duplicate?: boolean };
        }>(
          this.orderClient,
          { cmd: 'order.extra_cost.apply_overage' },
          { approval_id: approvalId, market_id: marketId, amount },
        );
        if (input?.market_leg) {
          await this.updateBalance(input.market_leg);
        }
        outcome = {
          applied: Boolean(response?.data?.applied),
          duplicate: Boolean(response?.data?.duplicate),
        };
      } catch (error) {
        failure = error;
        this.logger.warn(
          `extra cost overage sync failed (market_id=${marketId}, approval_id=${approvalId}, amount=${amount}): ${this.rpcErrorMessage(error, 'unknown sync error')}`,
        );
      }
    };
    const previous = this.marketOrderSyncChains.get(marketId);
    const sync = (previous ?? Promise.resolve())
      .then(run)
      .catch(() => undefined);
    this.marketOrderSyncChains.set(marketId, sync);
    void sync.then(() => {
      if (this.marketOrderSyncChains.get(marketId) === sync) {
        this.marketOrderSyncChains.delete(marketId);
      }
    });
    this.pendingFollowUps.add(sync);
    void sync.then(() => {
      this.pendingFollowUps.delete(sync);
    });
    const result = sync.then(() => {
      if (failure) {
        if (failure instanceof Error) throw failure;
        throw new Error(
          this.rpcErrorMessage(failure, 'extra cost overage sync failed'),
        );
      }
      return outcome;
    });
    this.extraCostOverageRuns.set(key, result);
    const release = () => {
      if (this.extraCostOverageRuns.get(key) === result) {
        this.extraCostOverageRuns.delete(key);
      }
    };
    void result.then(release, release);
    return result;
  }

  /** T6 — xodim ismlari (`created_by_name`); identity javob bermasa — null. */
  async userNames(ids: string[]): Promise<Map<string, string | null>> {
    const users = await this.loadUsersByIds(ids);
    return new Map(
      [...users.entries()].map(([id, user]) => [id, user?.name ?? null]),
    );
  }

  private async syncMarketPaymentsSafely(marketId: string, amount: number) {
    try {
      await this.applyPaymentToOrders(marketId, amount);
    } catch (error) {
      const message = this.rpcErrorMessage(error, 'unknown sync error');
      this.logger.warn(
        `transfer committed, but order sync failed (market_id=${marketId}, amount=${amount}): ${message}`,
      );
    }
  }

  /**
   * To'lovdan KEYINGI ishlar — buyurtma holati sinxroni va hamkorga xabar
   * (audit M2). Ular endi javobni KUTDIRMAYDI: commit'dan keyin fonda
   * bajariladi.
   *
   * ⚠️ NEGA. Ilgari javob shu ishlar tugashini kutardi: sinxron har bir
   * buyurtma uchun alohida `order.update_normalized` (to'liq updateFull)
   * yuborardi, hamkor xabari esa 5 s × 3 urinish. ~100 buyurtmali marketda bu
   * gateway'ning 8 s chegarasidan oshib, admin pul KO'CHGAN bo'lsa ham 504
   * ko'rardi va qayta bosardi. Endi javob commit (va 2 s bilan cheklangan
   * ledger publish) dan keyin darhol qaytadi.
   *
   * Bitta marketning sinxronlari navbat bilan (`marketOrderSyncChains`) —
   * ikki to'lov bir xil buyurtmalarni parallel o'qib ikki marta yozmasin.
   * Hamkor xabari navbatni kutmaydi. Xatolar ichkarida yutiladi (log);
   * qaytgan promise HECH QACHON reject bo'lmaydi.
   */
  private scheduleMarketPaymentFollowUp(input: {
    market_id: string;
    amount: number;
    /**
     * B824gOu5 — to'lovga qo'shilgan pickup haqi: buyurtma sinxroni hovuziga
     * kiradi, hamkor xabariga EMAS (u haqiqiy to'lov summasini oladi).
     */
    pickup_fifo_amount?: number;
    payment_date?: number | string | null;
    dedup_key?: string | null;
  }): Promise<void> {
    const marketId = String(input.market_id);
    const amount = Number(input.amount);
    const syncAmount = this.addMoney(amount, input.pickup_fifo_amount ?? 0);

    const previous = this.marketOrderSyncChains.get(marketId);
    const sync = (previous ?? Promise.resolve())
      .then(() => this.syncMarketPaymentsSafely(marketId, syncAmount))
      .catch(() => undefined);
    this.marketOrderSyncChains.set(marketId, sync);
    void sync.then(() => {
      if (this.marketOrderSyncChains.get(marketId) === sync) {
        this.marketOrderSyncChains.delete(marketId);
      }
    });

    // pul-4: hamkor xabari endi bu yerda EMAS — to'lov tranzaksiyasida
    // outbox'ga yoziladi (`enqueueSettlementPaymentInTx`).
    const followUp = sync.then(() => undefined);
    this.pendingFollowUps.add(followUp);
    void followUp.then(() => {
      this.pendingFollowUps.delete(followUp);
    });
    return followUp;
  }

  /**
   * HAMKORGA HISOB-KITOB TO'LOVI XABARI — TO'LOV BILAN BIR TRANZAKSIYADA
   * (pul-4, Rizo qop auditi 2026-12-09).
   *
   * ⚠️ ILGARI best-effort edi: MARKET_PAYMENT commit bo'lgach fonda
   * `rmqSend` (2 retry); integration-service o'sha paytda ishlamasa xato
   * faqat `warn` bo'lib qolardi va hamkor to'lovni HECH QACHON bilmasdi
   * (Partner API'da to'lovlarni qayta tortib olish yo'li ham yo'q).
   *
   * Endi hodisa to'lov yozilgan tranzaksiyaning o'zida outbox'ga tushadi:
   * to'lov commit bo'lsa — xabar ham albatta yetkaziladi (outbox qayta
   * uradi), rollback bo'lsa — xabar ham yo'q. integration-service marketning
   * hamkorniki ekanini tekshiradi; bo'lmasa no-op (marketlarning aksariyati).
   *
   * `payment_key` — hamkor daftarida DEDUP kaliti: bir to'lov ikki marta
   * yuborilsa (outbox retry / RMQ redelivery) ikkinchisi yozilmaydi. Barqaror
   * bo'lishi shart, shuning uchun to'lovning idempotentlik tokeniga (dedup)
   * tayanadi; u bo'lmasa to'lov sanasiga (enqueue paytida bir marta
   * hisoblanadi va payload bilan saqlanadi).
   */
  private async enqueueSettlementPaymentInTx(
    manager: EntityManager,
    input: {
      market_id: string;
      amount: number;
      payment_date?: number | string | null;
      dedup_key?: string | null;
    },
  ): Promise<void> {
    const pd = Number(input.payment_date);
    const paidAt =
      Number.isFinite(pd) && pd > 0
        ? pd
        : input.payment_date
          ? Date.parse(String(input.payment_date)) || Date.now()
          : Date.now();
    const dedup = String(input.dedup_key ?? '').trim();
    const paymentKey = `${input.market_id}:${dedup || paidAt}`;

    await this.outbox.enqueue(
      'INTEGRATION',
      'integration.partner.settlement.enqueue',
      {
        market_id: input.market_id,
        amount: input.amount,
        paid_at: paidAt,
        payment_key: paymentKey,
      },
      { manager },
    );
  }

  private extractResponseData<T>(response: any): T | null {
    if (response && typeof response === 'object' && 'data' in response) {
      return (response.data ?? null) as T | null;
    }
    return (response ?? null) as T | null;
  }

  /**
   * Kassa tarixi/egasi uchun foydalanuvchilar — (vf4513Zn) faqat
   * `PublicUserSummary` (`{id, name, role, phone_number}`): identity'ning
   * to'liq yozuvi (tarif, maosh, komissiya, AI narxi...) javobga CHIQMAYDI —
   * kuryer/market o'z kassasida bir-birining moliyasini ko'rmasin.
   */
  private async loadUsersByIds(ids: string[]) {
    const uniqueIds = Array.from(
      new Set(
        ids
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    );

    if (!uniqueIds.length) {
      return new Map<string, PublicUserSummary | null>();
    }

    // (2026-12-24) Bitta `identity.user.find_by_ids` (500 talik bo'lak) —
    // ilgari har foydalanuvchiga alohida `identity.user.find_by_id` (u ham
    // ichida region uchun logistics RPC qilardi): kassa tarixi `limit=10000`
    // da yuzlab RPC, staging'da 2,6 s. Javob o'sha: o'chirilmagan
    // foydalanuvchi `{ id, name, role, phone_number }`, topilmagani / xato —
    // `null` (ro'yxat yiqilmaydi).
    const result = new Map<string, PublicUserSummary | null>(
      uniqueIds.map((id) => [id, null]),
    );
    const chunks: string[][] = [];
    for (let i = 0; i < uniqueIds.length; i += USERS_BY_IDS_CHUNK) {
      chunks.push(uniqueIds.slice(i, i + USERS_BY_IDS_CHUNK));
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        try {
          const response = await rmqSend<unknown>(
            this.identityClient,
            { cmd: 'identity.user.find_by_ids' },
            { ids: chunk },
          );
          const users = this.extractResponseData<unknown>(response);
          for (const user of Array.isArray(users) ? users : []) {
            const summary = toPublicUserSummary(user);
            if (summary && result.has(summary.id)) {
              result.set(summary.id, summary);
            }
          }
        } catch {
          // fail-open: shu bo'lak foydalanuvchilari `null` qoladi.
        }
      }),
    );
    return result;
  }

  /**
   * (2crjWf7v #3) Xodim ismi kvitansiya uchun: 800 ms, qayta urinishsiz,
   * xato — `null` (fail-open, pul amali to'xtamaydi).
   */
  private async userDisplayName(
    userId: string | null | undefined,
  ): Promise<string | null> {
    const id = String(userId ?? '').trim();
    if (!/^\d+$/.test(id) || !this.financeNotifications) return null;
    try {
      const response = await rmqSend<{ data?: { name?: unknown } }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_id' },
        { id },
        { timeoutMs: 800, retries: 0 },
      );
      const name = response?.data?.name;
      return typeof name === 'string' && name.trim() ? name.trim() : null;
    } catch {
      return null;
    }
  }

  /**
   * 63HO6cBU — FILIAL oyog'i qatorlari (id lar): o'zi BRANCH kassasidagi
   * qator, yoki kuryer kassasidagi to'lov qatori (kuryer → filial) — uning
   * `transfer_id` sida BRANCH kassasi oyog'i bor. `fallbackType` — qatorlarda
   * `cashbox` relation yuklanmagan yo'llar uchun (bitta kassa tarixi). Xato —
   * faqat o'z turi bo'yicha (fail-open).
   */
  private async branchLegIds(
    histories: CashboxHistory[],
    fallbackType?: Cashbox_type | null,
    fallbackOwnerId?: string | null,
  ): Promise<Set<string>> {
    const typeOf = (h: CashboxHistory) =>
      h?.cashbox?.cashbox_type ?? fallbackType ?? null;
    const ownerOf = (h: CashboxHistory) =>
      String(h?.cashbox?.user_id ?? fallbackOwnerId ?? '');
    const result = new Set<string>();
    const courierRows: CashboxHistory[] = [];
    for (const h of histories ?? []) {
      if (!h) continue;
      const type = typeOf(h);
      if (type === Cashbox_type.BRANCH) {
        result.add(String(h.id));
      } else if (
        /**
         * N10 — migratsiya 186 bog'lamagan eski kuryer to'lovi (`transfer_id`
         * yo'q, qabul qiluvchi noma'lum): filialga bo'lishi mumkin — usul
         * kuryerga ko'rsatilmaydi (xavfsiz tomon; SA/admin baribir ko'radi).
         */
        type === Cashbox_type.FOR_COURIER &&
        h.source_type === Source_type.COURIER_PAYMENT &&
        (h.transfer_id === null ||
          h.transfer_id === undefined ||
          h.transfer_id === '') &&
        /**
         * Y-3: faqat eski kuryer → qabul qiluvchi shakli — `source_user_id` =
         * kassa egasi kuryer (186 juftlari). «Market sotuvda to'langan»
         * kuryer qatorlari (`source_user_id` = market) — usul ko'rinadi.
         */
        ownerOf(h) !== '' &&
        String(h.source_user_id ?? '') === ownerOf(h)
      ) {
        result.add(String(h.id));
      } else if (
        type === Cashbox_type.FOR_COURIER &&
        typeof h.transfer_id === 'string' &&
        h.transfer_id !== ''
      ) {
        courierRows.push(h);
      }
    }
    const transferIds = [
      ...new Set(courierRows.map((h) => String(h.transfer_id))),
    ];
    if (!transferIds.length) return result;
    try {
      const rows: unknown = await this.historyRepo
        .createQueryBuilder('h')
        .innerJoin(Cashbox, 'cb', 'cb.id = h.cashbox_id')
        .select('DISTINCT h.transfer_id', 'transfer_id')
        .where('h.transfer_id IN (:...transferIds)', { transferIds })
        .andWhere('cb.cashbox_type = :branch', {
          branch: Cashbox_type.BRANCH,
        })
        .getRawMany();
      const branchTransfers = new Set(
        (Array.isArray(rows) ? rows : [])
          .map((row) => (row as { transfer_id?: unknown })?.transfer_id)
          .filter((id): id is string => typeof id === 'string'),
      );
      for (const h of courierRows) {
        if (branchTransfers.has(String(h.transfer_id))) {
          result.add(String(h.id));
        }
      }
    } catch {
      // fail-open: faqat o'z turi bo'yicha belgilangan.
    }
    return result;
  }

  /**
   * 63HO6cBU — tarix qatorlariga `branch_leg: true` (gateway menejer /
   * kuryer ko'rinishida shu qatorlarda usul, karta va o'tkazma manbasini
   * yashiradi). Barcha tarix yo'llari (my-cashbox, cashbox/main,
   * cashbox/user/:id(/main), history, history/:id) shu orqali.
   */
  private async withBranchLegs<T extends CashboxHistory>(
    histories: T[],
    fallbackType?: Cashbox_type | null,
    fallbackOwnerId?: string | null,
  ): Promise<Array<T & { branch_leg?: true }>> {
    if (!Array.isArray(histories) || !histories.length) return histories ?? [];
    const legIds = await this.branchLegIds(
      histories,
      fallbackType,
      fallbackOwnerId,
    );
    if (!legIds.size) return histories;
    return histories.map((h) =>
      h && legIds.has(String(h.id)) ? { ...h, branch_leg: true as const } : h,
    );
  }

  /**
   * (2026-12-19) Teskari qatorlardan filial → HQ o'tkazmasini (`branch_to_main`)
   * qaytarganlari. Ularning `source_user_id` si — FILIAL id si: foydalanuvchi
   * deb o'qilsa raqami mos kelgan BEGONA odam ismi «Qayerdan» bo'lib chiqardi.
   * Teskari qator yo'q — so'rov ham yo'q. Xato — hammasi filialniki deb
   * hisoblanadi: ism chiqmagani begona ism chiqqanidan yaxshi.
   */
  private async branchReversalIds(
    histories: CashboxHistory[],
  ): Promise<Set<string>> {
    const reversals = histories.filter(
      (row) =>
        row?.source_type === Source_type.PAYMENT_REVERSAL &&
        row.reverses_history_id,
    );
    if (!reversals.length) return new Set();
    try {
      const originals = await this.historyRepo.find({
        where: {
          id: In([
            ...new Set(reversals.map((row) => String(row.reverses_history_id))),
          ]),
        },
        select: ['id', 'source_type'],
      });
      const branchIds = new Set(
        originals
          .filter((row) => row.source_type === Source_type.BRANCH_TO_MAIN)
          .map((row) => String(row.id)),
      );
      return new Set(
        reversals
          .filter((row) => branchIds.has(String(row.reverses_history_id)))
          .map((row) => String(row.id)),
      );
    } catch (error) {
      this.logger.warn(
        `teskari qatorlar manbasi o'qilmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return new Set(reversals.map((row) => String(row.id)));
    }
  }

  private async enrichHistoryWithUsers<T extends CashboxHistory>(
    histories: T[],
    // (vf4513Zn) `getCashboxByUserId` kvitansiya javobini allaqachon
    // `withPaymentAcks` (`payment_ack`) bilan beradi — qayta so'ralmasin.
    options: { courierAck?: boolean } = {},
  ) {
    if (!Array.isArray(histories) || !histories.length) {
      return histories;
    }

    const ids: string[] = [];
    const userBackedSources = new Set<Source_type>([
      Source_type.COURIER_PAYMENT,
      Source_type.MARKET_PAYMENT,
      // T6: teskari qatorning `source_user_id` si — asl oyoqniki (kuryer /
      // market; filial → HQ qaytarilganda esa FILIAL id si — pastda chiqariladi).
      Source_type.PAYMENT_REVERSAL,
    ]);
    const branchReversals = await this.branchReversalIds(histories);
    const isUserSource = (history: CashboxHistory) =>
      userBackedSources.has(history.source_type) &&
      !branchReversals.has(String(history.id));
    /**
     * Kassa egasi FOYDALANUVCHI bo'lgan turlar (audit CODE-08). BRANCH
     * kassasining `user_id` si — FILIAL id si, MAIN niki — '0'. Ilgari ular
     * ham identity'dan foydalanuvchi sifatida so'ralardi va id raqami mos
     * kelgan BEGONA odamning ismi/telefoni kassa egasi bo'lib ko'rinardi.
     */
    const isUserOwnedCashbox = (cashbox?: Cashbox | null) =>
      cashbox?.cashbox_type === Cashbox_type.FOR_COURIER ||
      cashbox?.cashbox_type === Cashbox_type.FOR_MARKET;

    for (const history of histories) {
      if (history?.created_by) {
        ids.push(String(history.created_by));
      }
      if (history?.source_user_id && isUserSource(history)) {
        ids.push(String(history.source_user_id));
      }
      if (history?.cashbox?.user_id && isUserOwnedCashbox(history.cashbox)) {
        ids.push(String(history.cashbox.user_id));
      }
    }

    const usersMap = await this.loadUsersByIds(ids);
    // (2crjWf7v #4) Kuryer kassasidagi to'lov qatori — kuryer javobi
    // (`courier_ack`: confirmed | disputed | null). Xato — flagsiz ro'yxat.
    const courierPaymentIds = histories
      .filter(
        (history) =>
          history?.source_type === Source_type.COURIER_PAYMENT &&
          history.operation_type === Operation_type.EXPENSE,
      )
      .map((history) => String(history.id));
    const acks =
      options.courierAck !== false &&
      this.courierAcks &&
      courierPaymentIds.length
        ? await this.courierAcks.flags(courierPaymentIds).catch(() => null)
        : null;
    // 63HO6cBU (P0) — filial oyog'i belgisi (`branch_leg: true`): gateway
    // menejer / kuryer ko'rinishida shu qatorlarda to'lov usulini yashiradi.
    const legIds = await this.branchLegIds(histories);
    const branchLegOf = (history: CashboxHistory) =>
      history && legIds.has(String(history.id))
        ? { branch_leg: true as const }
        : {};
    const ackOf = (history: CashboxHistory) =>
      acks &&
      history.source_type === Source_type.COURIER_PAYMENT &&
      history.operation_type === Operation_type.EXPENSE
        ? { courier_ack: acks.get(String(history.id)) ?? null }
        : {};

    return histories.map((history) => {
      const createdByUser =
        history.created_by != null
          ? (usersMap.get(String(history.created_by)) ?? null)
          : null;
      const sourceUser =
        history.source_user_id != null && isUserSource(history)
          ? (usersMap.get(String(history.source_user_id)) ?? null)
          : null;

      if (!history.cashbox) {
        return {
          ...history,
          ...ackOf(history),
          ...branchLegOf(history),
          createdByUser,
          created_by_user: createdByUser,
          sourceUser,
          source_user: sourceUser,
        };
      }

      const cashboxUser = isUserOwnedCashbox(history.cashbox)
        ? (usersMap.get(String(history.cashbox.user_id)) ?? null)
        : null;

      return {
        ...history,
        ...ackOf(history),
        ...branchLegOf(history),
        createdByUser,
        created_by_user: createdByUser,
        sourceUser,
        source_user: sourceUser,
        cashbox: {
          ...history.cashbox,
          user: cashboxUser,
        },
      };
    });
  }

  private async getCashboxBySelector(selector: {
    cashbox_id?: string;
    user_id?: string;
    cashbox_type?: Cashbox_type;
  }) {
    if (selector.cashbox_id) {
      this.assertBigIntId(selector.cashbox_id, 'cashbox_id');
      const byId = await this.cashboxRepo.findOne({
        where: { id: selector.cashbox_id, isDeleted: false },
      });
      if (!byId) {
        throw new NotFoundException('Kassa topilmadi');
      }
      return byId;
    }

    if (!selector.user_id || !selector.cashbox_type) {
      throw new BadRequestException(
        'cashbox_id yoki (user_id + cashbox_type) majburiy',
      );
    }

    this.assertBigIntId(selector.user_id, 'user_id');
    const byUserType = await this.cashboxRepo.findOne({
      where: {
        user_id: selector.user_id,
        cashbox_type: selector.cashbox_type,
        isDeleted: false,
      },
    });

    if (!byUserType) {
      throw new NotFoundException('Kassa topilmadi');
    }

    return byUserType;
  }

  private async getCashboxBySelectorWithManager(
    manager: EntityManager,
    selector: {
      cashbox_id?: string;
      user_id?: string;
      cashbox_type?: Cashbox_type;
    },
    options: { lock?: boolean } = {},
  ) {
    // `lock: true` acquires a row-level FOR UPDATE so concurrent updateBalance
    // calls for the same cashbox serialize instead of clobbering each other's
    // in-memory recomputed balance. Only safe inside an active transaction.
    const lock = options.lock
      ? { mode: 'pessimistic_write' as const }
      : undefined;

    if (selector.cashbox_id) {
      this.assertBigIntId(selector.cashbox_id, 'cashbox_id');
      const byId = await manager.findOne(Cashbox, {
        where: { id: selector.cashbox_id, isDeleted: false },
        lock,
      });
      if (!byId) {
        throw new NotFoundException('Kassa topilmadi');
      }
      return byId;
    }

    if (!selector.user_id || !selector.cashbox_type) {
      throw new BadRequestException(
        'cashbox_id yoki (user_id + cashbox_type) majburiy',
      );
    }

    this.assertBigIntId(selector.user_id, 'user_id');
    const byUserType = await manager.findOne(Cashbox, {
      where: {
        user_id: selector.user_id,
        cashbox_type: selector.cashbox_type,
        isDeleted: false,
      },
      lock,
    });

    if (!byUserType) {
      throw new NotFoundException('Kassa topilmadi');
    }

    return byUserType;
  }

  /**
   * BRANCH kassasini manfiyga tushirishi mumkin bo'lgan TIZIM oyoqlari —
   * order-service outbox'i (`finance.cashbox.update_balance`) yozadigan sotuv,
   * qo'shimcha xarajat, tuzatish va bekor qilish oyoqlari (audit I13).
   *
   * ⚠️ AUDIT M12. Ilgari ruxsat BARCHA BRANCH yozuvlariga berilardi: menejer
   * kassada 100 000 turganda PATCH /finance/cashbox/spend bilan 500 000
   * "sarflasa" qabul qilinardi va filial kassasi −400 000 bo'lardi (yo'q pul
   * sarflangan, filial → HQ topshirish bloklanardi). Qo'lda chiqim
   * (MANUAL_EXPENSE) bu ro'yxatda YO'Q — u MAIN kabi qat'iy tekshiriladi.
   */
  private static isBranchNegativeAllowedSource(
    sourceType: Source_type | undefined,
  ): boolean {
    if (!sourceType) {
      return false;
    }
    return (
      sourceType === Source_type.SELL ||
      sourceType === Source_type.EXTRA_COST ||
      sourceType === Source_type.CORRECTION ||
      sourceType === Source_type.CANCEL
    );
  }

  /**
   * (i75GDixP) BRANCH kassasi uchun manfiy balans ruxsati — ANIQ bayroq
   * (`allow_negative`) bo'yicha, source_type ro'yxati bo'yicha emas.
   *
   * Ro'yxat (yuqoridagi `isBranchNegativeAllowedSource`) kelajakda yangi
   * source_type qo'shilganda jimgina eskiradi va admin PATCH
   * /finance/cashbox/balance da `source_type: correction` yuborib filial
   * kassasini manfiyga tushira olardi. Endi:
   *  - qo'lda oyoq (MANUAL_EXPENSE / MANUAL_INCOME) — HECH QACHON ruxsat yo'q;
   *  - `allow_negative` boolean kelgan bo'lsa — aynan shu (order-service
   *    outbox'i `true`, gateway va spend/fill `false` yuboradi);
   *  - maydon umuman yo'q — faqat deploydan oldin navbatga tushgan eski
   *    outbox qatorlari: ular poison-drop bo'lmasligi uchun eski ro'yxat.
   */
  private static resolveBranchNegativeOverride(dto: {
    source_type?: Source_type;
    allow_negative?: boolean;
  }): boolean {
    if (
      dto.source_type === Source_type.MANUAL_EXPENSE ||
      dto.source_type === Source_type.MANUAL_INCOME
    ) {
      return false;
    }
    if (typeof dto.allow_negative === 'boolean') {
      return dto.allow_negative;
    }
    return FinanceServiceService.isBranchNegativeAllowedSource(dto.source_type);
  }

  updateBalancesByMethod(
    cashbox: Cashbox,
    amount: number,
    operation: Operation_type,
    method: PaymentMethod,
    // System-generated sale/settlement legs (via the outbox `update_balance`
    // path) may drive a BRANCH cashbox negative — a sub-share sale legitimately
    // leaves the branch owing negative (HQ tops up). Without this the branch
    // EXPENSE leg threw, the outbox retried 10x and silently dropped, so HQ's
    // view of branch debt was understated. Manual remittances keep the strict
    // check (override stays false). (Audit I13.)
    allowNegativeOverride = false,
  ) {
    const sign = operation === Operation_type.INCOME ? 1 : -1;
    const allowNegativeBalance =
      cashbox.cashbox_type === Cashbox_type.FOR_MARKET ||
      cashbox.cashbox_type === Cashbox_type.FOR_COURIER ||
      allowNegativeOverride;

    /**
     * 1bz6tOle — to'lov usuli ANIQ tarmoqlanadi: CASH → naqd, CLICK va
     * CLICK_TO_MARKET → karta. Ilgari "CASH bo'lmasa — karta" edi: noma'lum
     * qiymat ham jimgina `balance_card` ga tushardi. Usul berilmagan bo'lsa —
     * CASH (updateBalance sukuti bilan bir xil).
     */
    const resolvedMethod = method ?? PaymentMethod.CASH;
    const isCardMethod =
      resolvedMethod === PaymentMethod.CLICK ||
      resolvedMethod === PaymentMethod.CLICK_TO_MARKET;
    if (resolvedMethod !== PaymentMethod.CASH && !isCardMethod) {
      throw new BadRequestException(
        `Noma'lum to'lov usuli: ${String(resolvedMethod)}`,
      );
    }

    /**
     * 1bz6tOle — FOR_COURIER / FOR_MARKET kassalari fizik kassa EMAS, qarz
     * hisobi: ularda naqd/karta ajratmasi YURITILMAYDI. Ilgari sotuv oyoqlari
     * (usulsiz → CASH) `balance_cash` ga yozardi, CLICK bilan hisob-kitob esa
     * `balance_card` dan yechardi — kuryer kassasi `cash = +X, card = −X`
     * bo'lib qotib qolardi (jami 0, ilovada esa "naqd qarzingiz X").
     *
     * Endi qarz hisobida butun summa bitta "qarz" chelagida (`balance_cash`)
     * turadi, `balance_card` doim 0: usuldan qat'i nazar `balance` o'zgaradi.
     * Eski (usul bo'yicha bo'lingan) qoldiq keyingi harakatda jami saqlangan
     * holda shu chelakka yig'iladi — `balance` o'zgarmaydi.
     */
    if (
      cashbox.cashbox_type === Cashbox_type.FOR_MARKET ||
      cashbox.cashbox_type === Cashbox_type.FOR_COURIER
    ) {
      cashbox.balance_cash =
        Number(cashbox.balance_cash) +
        Number(cashbox.balance_card) +
        sign * amount;
      cashbox.balance_card = 0;
      this.normalizeBalance(cashbox);
      return;
    }

    // (2026-11-11) Faqat CHIQIM tekshiriladi: kirim qoldiqni hech qachon
    // yomonlashtirmaydi. Ilgari manfiy kassaga (filial «Kassa qarzga
    // ishlaydi», tizim oyoqlari) kirim ham, natija hali manfiy bo'lsa, 400
    // bilan rad etilardi — menejer kuryer pulini qabul qila olmasdi.
    const isExpense = sign < 0;

    /**
     * 63HO6cBU (P0, 2026-11-17) — FILIAL (BRANCH) kassasi ham naqd/kartaga
     * AJRALMAYDI: bitta jami chelak (`balance_cash`), `balance_card` doim 0.
     * Menejer kuryer pulini usulsiz qabul qiladi; usulni HQ (admin) filialdan
     * olayotganda (branch-to-main) faqat MAIN oyog'ida belgilaydi. Ilgari
     * filialning karta bo'lagi bo'sh bo'lsa «O'tkazma» bilan pul olib
     * bo'lmasdi (400 «Karta hisobida yetarli mablag' yo'q»).
     *
     * Chiqim tekshiruvi JAMI bo'yicha; `allowNegativeOverride` (tizim
     * oyoqlari, «Kassa qarzga ishlaydi») avvalgidek manfiyga ruxsat beradi.
     * Eski bo'lingan qoldiq keyingi harakatda jami saqlangan holda yig'iladi.
     */
    if (cashbox.cashbox_type === Cashbox_type.BRANCH) {
      // N2: kasr (0,7 + 0,1) aniq jamini olishda 400 bermasin — tiyinga.
      const nextTotal = FinanceServiceService.roundMoney(
        Number(cashbox.balance_cash) +
          Number(cashbox.balance_card) +
          sign * amount,
      );
      if (!allowNegativeBalance && isExpense && nextTotal < 0) {
        throw new BadRequestException("Filial kassasida yetarli mablag' yo'q");
      }
      cashbox.balance_cash = nextTotal;
      cashbox.balance_card = 0;
      this.normalizeBalance(cashbox);
      return;
    }
    if (resolvedMethod === PaymentMethod.CASH) {
      const nextCash = Number(cashbox.balance_cash) + sign * amount;
      if (!allowNegativeBalance && isExpense && nextCash < 0) {
        throw new BadRequestException("Naqd kassada yetarli mablag' yo'q");
      }
      cashbox.balance_cash = nextCash;
    } else {
      // isCardMethod — CLICK / CLICK_TO_MARKET (boshqasi yuqorida 400).
      const nextCard = Number(cashbox.balance_card) + sign * amount;
      if (!allowNegativeBalance && isExpense && nextCard < 0) {
        throw new BadRequestException("Karta hisobida yetarli mablag' yo'q");
      }
      cashbox.balance_card = nextCard;
    }

    this.normalizeBalance(cashbox);
  }

  async createCashbox(dto: CreateCashboxDto) {
    try {
      this.assertBigIntId(dto.user_id, 'user_id');

      const exists = await this.cashboxRepo.findOne({
        where: {
          user_id: dto.user_id,
          cashbox_type: dto.cashbox_type,
          isDeleted: false,
        },
      });

      if (exists) {
        // Idempotent: a cashbox for this (user, type) already exists. Return it
        // instead of throwing — an RMQ redelivery/retry of a create (e.g. the
        // manager-create flow whose branch cashbox was already provisioned when
        // the branch was created) must NOT 500. Callers that want create-if-
        // absent semantics (ensureUserCashbox) rely on this. (Live-E2E fix.)
        return this.successRes(exists, 200, 'Cashbox already exists');
      }

      /**
       * 63HO6cBU (N8) — bitta jami kassalar (filial, kuryer, market): karta
       * qismi naqdga qo'shiladi, `balance` = naqd. MAIN — avvalgidek.
       */
      const singleBucket = dto.cashbox_type !== Cashbox_type.MAIN;
      const rawCash = Number(dto.balance_cash ?? 0);
      const rawCard = Number(dto.balance_card ?? 0);
      const onlyTotal =
        dto.balance_cash == null &&
        dto.balance_card == null &&
        dto.balance !== undefined;
      const balanceCash = singleBucket
        ? FinanceServiceService.roundMoney(
            onlyTotal ? Number(dto.balance) : rawCash + rawCard,
          )
        : rawCash;
      const balanceCard = singleBucket ? 0 : rawCard;
      const balance = singleBucket
        ? balanceCash
        : dto.balance !== undefined
          ? Number(dto.balance)
          : Number(balanceCash) + Number(balanceCard);

      const entity = this.cashboxRepo.create({
        user_id: dto.user_id,
        cashbox_type: dto.cashbox_type,
        balance_cash: balanceCash,
        balance_card: balanceCard,
        balance,
      });

      const saved = await this.cashboxRepo.save(entity);
      await this.activityLog.log({
        entity_type: 'Cashbox',
        entity_id: saved.id,
        action: ActivityAction.CREATED,
        new_value: {
          cashbox_type: saved.cashbox_type,
          balance: saved.balance,
        },
        user_id: dto.user_id ? String(dto.user_id) : null,
        metadata: { user_id: dto.user_id, cashbox_type: saved.cashbox_type },
      });
      return this.successRes(saved, 201, 'Cashbox created');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * 63HO6cBU (PR-C) — FOR_MARKET kassalari qoldig'i (HQ'ning marketga qarzi):
   * `{ items: [{ market_id, balance }] }`. Kassasi yo'q market — balance 0.
   * Faqat o'qiydi; ≤ 500 id.
   */
  async marketBalances(data: { market_ids?: unknown }) {
    try {
      const raw = Array.isArray(data?.market_ids) ? data.market_ids : [];
      if (raw.length > 500) {
        throw new BadRequestException("market_ids ro'yxati juda uzun");
      }
      const ids = [
        ...new Set(
          raw
            .map((id) => String(id ?? '').trim())
            .filter((id) => /^\d{1,18}$/.test(id))
            .map((id) => FinanceServiceService.canonicalId(id)),
        ),
      ];
      const rows = ids.length
        ? await this.cashboxRepo.find({
            where: {
              user_id: In(ids),
              cashbox_type: Cashbox_type.FOR_MARKET,
              isDeleted: false,
            },
          })
        : [];
      const byId = new Map(
        rows.map((row) => [String(row.user_id), Number(row.balance) || 0]),
      );
      return this.successRes(
        {
          items: ids.map((id) => ({
            market_id: id,
            balance: FinanceServiceService.roundMoney(byId.get(id) ?? 0),
          })),
        },
        200,
        'Market balances',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * Ko'p foydalanuvchining bitta turdagi kassasi bir so'rovda: `{ items: Cashbox[] }` (kassasi yo'q id — ro'yxatda
   * yo'q). Gateway `GET /markets` (SA/admin) va `GET /couriers` ro'yxatidagi har qatorga alohida
   * `finance.cashbox.find_by_user` o'rniga (tanlash ro'yxati endi 100 dan ortiq — `LOOKUP_LIST_MAX_LIMIT`). Faqat
   * o'qiydi; ≤ `LOOKUP_LIST_MAX_LIMIT` id, `In()` 1000 talik bo'laklarda.
   */
  async findCashboxesByUsers(data: {
    user_ids?: unknown;
    cashbox_type?: unknown;
  }) {
    try {
      const raw = Array.isArray(data?.user_ids) ? data.user_ids : [];
      if (raw.length > LOOKUP_LIST_MAX_LIMIT) {
        throw new BadRequestException("user_ids ro'yxati juda uzun");
      }
      const type =
        typeof data?.cashbox_type === 'string' ? data.cashbox_type : '';
      if (!(Object.values(Cashbox_type) as string[]).includes(type)) {
        throw new BadRequestException("cashbox_type noto'g'ri");
      }
      const ids = [
        ...new Set(
          raw
            .map((id) => String(id ?? '').trim())
            .filter((id) => /^\d{1,18}$/.test(id))
            .map((id) => FinanceServiceService.canonicalId(id)),
        ),
      ];
      const items: Cashbox[] = [];
      for (let at = 0; at < ids.length; at += 1000) {
        items.push(
          ...(await this.cashboxRepo.find({
            where: {
              user_id: In(ids.slice(at, at + 1000)),
              cashbox_type: type as Cashbox_type,
              isDeleted: false,
            },
          })),
        );
      }
      return this.successRes({ items }, 200, 'Cashboxes found');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async findCashboxByUser(dto: FindCashboxByUserDto) {
    try {
      this.assertBigIntId(dto.user_id, 'user_id');

      const page = dto.page && dto.page > 0 ? dto.page : 1;
      const limit = dto.limit && dto.limit > 0 ? dto.limit : 20;
      const historySourceTypes = this.parseSourceTypes(
        dto.history_source_types ?? dto.sourceTypes ?? dto.source_types,
      );

      if (dto.cashbox_type) {
        const cashbox = await this.cashboxRepo.findOne({
          where: {
            user_id: dto.user_id,
            cashbox_type: dto.cashbox_type,
            isDeleted: false,
          },
        });

        if (!cashbox) {
          throw new NotFoundException('Kassa topilmadi');
        }

        if (!dto.with_history) {
          return this.successRes(cashbox, 200, 'Cashbox found');
        }

        const historyWhere: FindOptionsWhere<CashboxHistory> = {
          cashbox_id: cashbox.id,
          isDeleted: false,
        };
        const { start, end } = this.parseDateRange(dto.fromDate, dto.toDate);
        if (dto.history_source_type) {
          historyWhere.source_type = dto.history_source_type;
        }
        if (historySourceTypes?.length) {
          historyWhere.source_type = In(historySourceTypes);
        }
        if (start && end) historyWhere.createdAt = Between(start, end);
        else if (start) historyWhere.createdAt = MoreThanOrEqual(start);
        else if (end) historyWhere.createdAt = LessThanOrEqual(end);
        // KRN902pg — «To'lov usuli» / «Karta» (`pagination.total` ham shu filtr bilan).
        const methodCardId = await this.historyMethodCardIdCondition(dto);
        if (methodCardId) historyWhere.id = methodCardId;

        const [rows, total] = await this.historyRepo.findAndCount({
          where: historyWhere,
          order: { createdAt: 'DESC' },
          skip: (page - 1) * limit,
          take: limit,
        });
        // (2crjWf7v) menejer kuryer kassasi tafsilotida ham «Noto'g'ri» belgisini ko'rsin.
        const history = await this.withCorrections(
          await this.withBranchLegs(
            cashbox.cashbox_type === Cashbox_type.FOR_COURIER
              ? await this.withPaymentAcks(rows)
              : rows,
            cashbox.cashbox_type,
            String(cashbox.user_id),
          ),
          dto.include_receipts === true ? 'brief' : 'none',
        );

        return this.successRes(
          {
            cashbox,
            history,
            pagination: {
              total,
              page,
              limit,
              totalPages: Math.ceil(total / limit),
            },
          },
          200,
          'Cashbox found',
        );
      }

      const all = await this.cashboxRepo.find({
        where: { user_id: dto.user_id, isDeleted: false },
        order: { createdAt: 'DESC' },
      });

      if (!dto.with_history) {
        return this.successRes(all, 200, 'Cashboxes found');
      }

      const historyQuery = this.historyRepo
        .createQueryBuilder('history')
        .innerJoinAndSelect('history.cashbox', 'cashbox')
        .where('cashbox.user_id = :userId', { userId: dto.user_id })
        .andWhere('cashbox.isDeleted = :cashboxActive', {
          cashboxActive: false,
        })
        .andWhere('history.isDeleted = :historyActive', {
          historyActive: false,
        })
        .orderBy('history.createdAt', 'DESC')
        .skip((page - 1) * limit)
        .take(limit);

      if (dto.history_source_type) {
        historyQuery.andWhere('history.source_type = :historySourceType', {
          historySourceType: dto.history_source_type,
        });
      }
      if (historySourceTypes?.length) {
        historyQuery.andWhere(
          'history.source_type IN (:...historySourceTypes)',
          {
            historySourceTypes,
          },
        );
      }
      // Sana filtri (FE-PAY-04) — turi berilgan yo'l bilan bir xil Toshkent
      // kuni. Ilgari bu yo'l sanani umuman e'tiborsiz qoldirardi.
      const { start: historyFrom, end: historyTo } = this.parseDateRange(
        dto.fromDate,
        dto.toDate,
      );
      if (historyFrom) {
        historyQuery.andWhere('history.createdAt >= :historyFrom', {
          historyFrom,
        });
      }
      if (historyTo) {
        historyQuery.andWhere('history.createdAt <= :historyTo', {
          historyTo,
        });
      }
      // KRN902pg — «To'lov usuli» / «Karta».
      const methodCard = await this.historyMethodCardIdSql(dto);
      if (methodCard) {
        historyQuery.andWhere(methodCard.sql('history.id'), methodCard.params);
      }

      const [rows, total] = await historyQuery.getManyAndCount();
      const history = await this.withCorrections(
        await this.withBranchLegs(
          await this.withPaymentAcks(
            rows,
            (row) => row.cashbox?.cashbox_type === Cashbox_type.FOR_COURIER,
          ),
        ),
        dto.include_receipts === true ? 'brief' : 'none',
      );

      return this.successRes(
        {
          cashboxes: all,
          history,
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
          },
        },
        200,
        'Cashboxes found',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async updateBalance(
    dto: UpdateCashboxBalanceDto,
    /**
     * IgR4FVsR — faqat servis ICHIDAN (spendMoney / fillTheCashbox) beriladi,
     * RMQ payload'idan EMAS: qo'lda kirim/chiqim kassa harakati bilan AYNI
     * tranzaksiyada P&L daftariga (`financial_balance_history`) yoziladi.
     */
    options?: {
      financialLedger?: {
        amount: number;
        source_type: FinancialSource_type;
        comment?: string | null;
        /** (2026-12-07) Maosh: kimga to'langan (daftar `related_user_id`). */
        related_user_id?: string | null;
        /** (2026-12-07) Kategoriya kassa kategoriyasisiz (maosh → `salary`). */
        expense_category?: ExpenseCategory | null;
      };
      /** T3 — qo'lda chiqim cheki (gateway `receipt_policy`), AYNI tranzaksiyada. */
      receipt?: ReceiptLinkRequest;
      /**
       * (2026-12-07) `salary` turi — faqat `SalaryService` (maosh hisobi bilan
       * AYNI tranzaksiyada). RMQ / `PATCH /finance/cashbox/balance` rad etadi.
       */
      internalSalary?: boolean;
      /**
       * (2026-12-07) Kassa harakati bilan AYNI tranzaksiyada qo'shimcha yozuv
       * (maosh hisobi, filial → HQ advance). Xato — kassa ham rollback.
       * Takroriy (idempotent) so'rovda chaqirilmaydi.
       */
      inTx?: (
        manager: EntityManager,
        ctx: { cashbox: Cashbox; history: CashboxHistory },
      ) => Promise<void>;
    },
  ) {
    // Captured after a successful (non-idempotent) commit so we can write the
    // audit row only once the transaction is durable and the runner released.
    // Declared at method scope so the outer `finally` (a sibling of the inner
    // try) can read it.
    let auditedCashbox: Cashbox | null = null;
    let auditedLedger: FinancialBalanceHistory | null = null;
    try {
      // AG1Mlikw — `payment_reversal` faqat ichki: teskari qatorni FAQAT
      // `PaymentCorrectionService` yozadi (reverses_history_id, transfer_id).
      // B824gOu5 — `pickup_fee` ham: qatorni faqat `applyPickupFeeInTx` yozadi
      // (tashrif yozuvisiz qator FIFO hisobidan tashqarida qolardi).
      // AI hamyon — `ai_fee` / `ai_balance_transfer`: faqat `AiFeeService`.
      if (
        dto.source_type === Source_type.PAYMENT_REVERSAL ||
        dto.source_type === Source_type.PICKUP_FEE ||
        dto.source_type === Source_type.AI_FEE ||
        dto.source_type === Source_type.AI_BALANCE_TRANSFER ||
        // (2026-12-07) Maosh — faqat «Maosh to'lash» (xodim hisobi bilan).
        (dto.source_type === Source_type.SALARY &&
          options?.internalSalary !== true)
      ) {
        throw new BadRequestException(
          `${dto.source_type} turini qo'lda yozib bo'lmaydi`,
        );
      }
      this.assertPositiveAmount(Number(dto.amount));
      const paymentMethod = dto.payment_method ?? PaymentMethod.CASH;
      const queryRunner = this.dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();

      try {
        const cashbox = await this.getCashboxBySelectorWithManager(
          queryRunner.manager,
          {
            cashbox_id: dto.cashbox_id,
            user_id: dto.user_id,
            cashbox_type: dto.cashbox_type,
          },
          { lock: true },
        );

        // Idempotency: if a history row already exists for the same business
        // event (cashbox + source_type + operation_type + source_id +
        // dedup_epoch), this is a duplicate delivery — skip the balance mutation
        // and return the already-applied state. The pessimistic lock above
        // guarantees we see committed history from earlier deliveries.
        //
        // Two shapes:
        //  - system legs (sale/settlement/transfer): a real NUMERIC source_id
        //    (+ optional dedup_epoch). The DB unique index backstops this.
        //  - manual spend/fill: no business id — source_id stays NULL (it's a
        //    bigint column; the gateway's free-form dedup_epoch token cannot be
        //    written there) and we dedupe on the token alone. There is no DB
        //    index backstop for NULL source_id (the index is partial, WHERE
        //    source_id IS NOT NULL), so the cashbox row lock is what makes this
        //    pre-check safe against a concurrent same-cashbox double-submit.
        const dedupToken = String(dto.dedup_epoch ?? '');
        if (dto.source_id != null || dedupToken.length > 0) {
          const existingHistory = await queryRunner.manager.findOne(
            CashboxHistory,
            {
              where: {
                cashbox_id: String(cashbox.id),
                source_type: dto.source_type,
                operation_type: dto.operation_type,
                source_id:
                  dto.source_id != null ? String(dto.source_id) : IsNull(),
                dedup_epoch: dedupToken,
              },
            },
          );
          if (existingHistory) {
            // T3 — takror: asl operatsiyaning cheki (yangi chek bog'lanmaydi).
            const replayReceipt =
              options?.receipt && this.receipts
                ? await this.receipts.findForReplay(queryRunner.manager, {
                    history_id: String(existingHistory.id),
                  })
                : undefined;
            await queryRunner.commitTransaction();
            return this.successRes(
              {
                cashbox,
                history: existingHistory,
                idempotent: true,
                ...(replayReceipt !== undefined
                  ? { receipt: replayReceipt }
                  : {}),
              },
              200,
              'Cashbox balance already applied (idempotent replay)',
            );
          }
        }

        // (QTCUUgjA) Qo'lda kirim/chiqim — kassada ochiq smena bo'lishi shart
        // (darvoza yoqilgan bo'lsa). Idempotentlik tekshiruvidan KEYIN: haqiqiy
        // takroriy so'rov smena yopilgan bo'lsa ham `idempotent` javob oladi.
        if (dto.require_open_shift === true) {
          await this.requireOpenShift(queryRunner.manager, cashbox);
        }

        // Elchi Pochta №1 — qo'lda chiqim kategoriyasi (faqat MANUAL_EXPENSE;
        // mavjud va o'chirilmagan bo'lishi shart, aks holda 400 → rollback).
        // Idempotentlik tekshiruvidan KEYIN: takroriy so'rov kategoriya
        // o'chirilgan bo'lsa ham avvalgi natijani oladi.
        const expenseCategory = await resolveSpendExpenseCategory(
          queryRunner.manager,
          {
            expense_category_id: dto.expense_category_id,
            operation_type: dto.operation_type,
            source_type: dto.source_type,
          },
        );

        // System sale/settlement leg: a BRANCH cashbox may go negative here
        // (sub-share sale; HQ tops up) so the leg is never poison-dropped.
        // Faqat TIZIM oyoqlari (audit M12, i75GDixP): ruxsat — order-service
        // outbox'ining aniq `allow_negative` bayrog'i; menejer/adminning
        // qo'lda chiqimi filial kassasini manfiyga tushira olmaydi.
        const allowBranchNegative =
          cashbox.cashbox_type === Cashbox_type.BRANCH &&
          FinanceServiceService.resolveBranchNegativeOverride(dto);
        this.updateBalancesByMethod(
          cashbox,
          Number(dto.amount),
          dto.operation_type,
          paymentMethod,
          allowBranchNegative,
        );
        if (
          allowBranchNegative &&
          (Number(cashbox.balance_cash) < 0 || Number(cashbox.balance_card) < 0)
        ) {
          // (i75GDixP 3-band) Monitoring: tizim oyog'i filial kassasini
          // manfiyga tushirdi — qonuniy (HQ to'ldiradi), lekin ko'rinsin.
          this.logger.warn(
            `BRANCH kassasi manfiy: cashbox=${String(cashbox.id)} user_id=${String(
              cashbox.user_id,
            )} source_type=${String(dto.source_type)} source_id=${String(
              dto.source_id ?? '',
            )} cash=${Number(cashbox.balance_cash)} card=${Number(
              cashbox.balance_card,
            )}`,
          );
        }

        // 3PE0B03q / Zv3MLn0a — CLICK kirim/chiqim tanlangan NOMLI kartaga
        // (MAIN yoki filial kassasi qulfi ostida). `card_id` yo'q — Asosiy
        // karta (avvalgidek).
        const historyCardId = await applyCashboxCardSelection(
          queryRunner.manager,
          cashbox,
          {
            card_id: dto.card_id ?? null,
            operation: dto.operation_type,
            amount: Number(dto.amount),
            payment_method: paymentMethod,
          },
        );

        const savedCashbox = await queryRunner.manager.save(cashbox);

        const history = queryRunner.manager.create(CashboxHistory, {
          operation_type: dto.operation_type,
          cashbox_id: savedCashbox.id,
          card_id: historyCardId,
          expense_category_id: expenseCategory?.id ?? null,
          expense_category_name: expenseCategory?.name ?? null,
          source_type: dto.source_type,
          source_id: dto.source_id ?? null,
          dedup_epoch: String(dto.dedup_epoch ?? ''),
          source_user_id: dto.source_user_id ?? null,
          amount: Number(dto.amount),
          balance_after: savedCashbox.balance,
          balance_cash_after: savedCashbox.balance_cash,
          balance_card_after: savedCashbox.balance_card,
          payment_method: paymentMethod,
          comment: dto.comment ?? null,
          created_by: this.toCreatedBy(dto.created_by),
          proof_files:
            Array.isArray(dto.proof_files) && dto.proof_files.length
              ? dto.proof_files
              : null,
          payment_date:
            dto.payment_date != null
              ? (this.parseDate(String(dto.payment_date)) ?? null)
              : null,
        });

        const savedHistory = await queryRunner.manager.save(history);

        // T3 — qo'lda chiqim cheki: AYNI tranzaksiyada bog'lanadi (xato —
        // pul ham rollback). Chek talab qilinsa-yu yo'q bo'lsa — 400.
        // BE-C (ega 2026-11-10) — faqat karta (`click`) chiqimida: naqd
        // chiqimda chek so'ralmaydi, `receipt_id` → 400
        // RECEIPT_NOT_APPLICABLE (HQ'ga o'tkazmalar bilan bir xil).
        const linkedReceipt =
          options?.receipt && this.receipts
            ? await this.receipts.linkInTx(
                queryRunner.manager,
                options.receipt,
                {
                  applicable: isReceiptPaymentMethod(paymentMethod),
                  history_id: String(savedHistory.id),
                  entered_amount: Number(dto.amount),
                  payment_method: paymentMethod,
                  card_id: historyCardId,
                  branch_id:
                    savedCashbox.cashbox_type === Cashbox_type.BRANCH
                      ? String(savedCashbox.user_id)
                      : null,
                },
              )
            : undefined;

        /**
         * IgR4FVsR — qo'lda kirim/chiqim P&L daftariga AYNI tranzaksiyada.
         * Ilgari faqat kassa + cashbox_history o'zgarardi, `financial_balance
         * _history` ga hech narsa tushmasdi: ijara/yoqilg'i chiqib ketsa ham
         * "Moliyaviy balans" foydani ortiqcha ko'rsatardi. Daftar yozuvi
         * yiqilsa kassa harakati ham rollback bo'ladi (bitta commit). Kalit —
         * yaratilgan cashbox_history ID'si: takroriy so'rov yuqoridagi
         * idempotentlik qisqa tutashuvida to'xtaydi, daftar ham ikki marta
         * yozilmaydi.
         */
        let savedLedger: FinancialBalanceHistory | null = null;
        if (
          options?.financialLedger &&
          (savedCashbox.cashbox_type === Cashbox_type.MAIN ||
            savedCashbox.cashbox_type === Cashbox_type.BRANCH)
        ) {
          savedLedger = await this.appendFinancialBalanceInTx(
            queryRunner.manager,
            {
              amount: Number(options.financialLedger.amount),
              source_type: options.financialLedger.source_type,
              dedup_key: `cashbox-history:${String(savedHistory.id)}`,
              comment: options.financialLedger.comment ?? null,
              created_by: dto.created_by ?? null,
              related_user_id: options.financialLedger.related_user_id ?? null,
              // ljVOuNz4 — kassa kategoriyasining yopiq ro'yxatdagi mosi.
              expense_category:
                options.financialLedger.expense_category ??
                expenseCategory?.ledger_category ??
                null,
            },
          );
        }

        // (2026-12-07) Maosh hisobi / filial advance — AYNI tranzaksiyada.
        if (options?.inTx) {
          await options.inTx(queryRunner.manager, {
            cashbox: savedCashbox,
            history: savedHistory,
          });
        }

        // (ePpLHPX2) Market/kuryer kassasiga qo'lda kirim (MANUAL_INCOME) —
        // `finance.balance_topup` (BeePost notifyBalanceTopup analogi). Faqat
        // outbox, AYNAN shu tranzaksiyada: rollback bo'lsa xabar ham yo'q.
        // Boshqa oyoqlar (sotuv, bekor qilish, MAIN/BRANCH to'ldirish) —
        // servis ichida filtrlanadi. Takroriy (idempotent) yetkazishda bu
        // nuqtaga yetilmaydi — bildirishnoma ham takrorlanmaydi.
        await this.financeNotifications?.balanceTopup(
          {
            cashbox_type: savedCashbox.cashbox_type,
            operation_type: dto.operation_type,
            source_type: dto.source_type,
            recipient_id: savedCashbox.user_id,
            history_id: savedHistory?.id,
            amount: Number(dto.amount),
            balance_after: savedCashbox.balance,
          },
          queryRunner.manager,
        );

        await queryRunner.commitTransaction();
        auditedCashbox = savedCashbox;
        auditedLedger = savedLedger;

        return this.successRes(
          {
            cashbox: savedCashbox,
            history: savedHistory,
            // IgR4FVsR — qo'lda operatsiyada P&L yozuvi (aks holda kalit yo'q).
            ...(savedLedger ? { financial_balance_entry: savedLedger } : {}),
            // T3 — `receipt_policy` bo'lsa: chek yoki null.
            ...(linkedReceipt !== undefined ? { receipt: linkedReceipt } : {}),
          },
          200,
          'Cashbox balance updated',
        );
      } catch (error) {
        await queryRunner.rollbackTransaction();
        throw error;
      } finally {
        await queryRunner.release();
      }
    } catch (error) {
      this.toRpcError(error);
    } finally {
      if (auditedCashbox) {
        await this.activityLog.log({
          entity_type: 'Cashbox',
          entity_id: auditedCashbox.id,
          action: 'finance.balance_update',
          new_value: {
            balance: auditedCashbox.balance,
            operation_type: dto.operation_type,
            amount: Number(dto.amount),
          },
          user_id: dto.created_by ? String(dto.created_by) : null,
          metadata: {
            user_id: dto.user_id ?? null,
            // Faoliyat jurnali buyurtma bo'yicha qidiruvi (2026-12-07):
            // `source_id` buyurtma id'simi — shu manbaga qarab aniqlanadi.
            source_type: dto.source_type ?? null,
            source_id: dto.source_id ?? null,
            source_user_id: dto.source_user_id ?? null,
            amount: Number(dto.amount),
            created_by: dto.created_by ?? null,
            direction: dto.operation_type,
          },
        });
      }
      if (auditedLedger) {
        // IgR4FVsR — recordFinancialBalance bilan bir xil audit yozuvi.
        await this.activityLog.log({
          entity_type: 'FinancialBalanceHistory',
          entity_id: auditedLedger.id,
          action: ActivityAction.CREATED,
          new_value: {
            amount: Number(auditedLedger.amount),
            balance_after: Number(auditedLedger.balance_after),
            source_type: auditedLedger.source_type,
          },
          user_id: dto.created_by ? String(dto.created_by) : null,
          metadata: { order_id: null },
        });
      }
    }
  }

  /**
   * IgR4FVsR — `updateBalance` + (ixtiyoriy) shu tranzaksiyadagi P&L yozuvi.
   * Faqat servis ichidagi qo'lda kirim/chiqim yo'llari uchun.
   */
  private updateBalanceWithLedger(
    ledger:
      | {
          amount: number;
          source_type: FinancialSource_type;
          comment?: string | null;
        }
      | undefined,
    dto: UpdateCashboxBalanceDto,
    receipt?: ReceiptLinkRequest | null,
  ) {
    const options = {
      ...(ledger ? { financialLedger: ledger } : {}),
      ...(receipt ? { receipt } : {}),
    };
    return Object.keys(options).length
      ? this.updateBalance(dto, options)
      : this.updateBalance(dto);
  }

  /**
   * T6 — tarix qatorlariga `correction` bloki (qaytarilgan / tuzatilgan
   * to'lov). FAIL-OPEN: o'qish xatosi ro'yxatni yiqitmaydi (`correction:
   * null`, WARN).
   */
  private async withCorrections<
    T extends {
      id: string;
      cashbox_id: string;
      transfer_id?: string | null;
      reverses_history_id?: string | null;
    },
  >(
    rows: T[],
    /**
     * T3 — chek bloki. FAIL CLOSED: sukut `none` (kalit qo'shilmaydi); faqat
     * gateway `include_receipts` bilan so'raganda (SA/admin/menejer yo'li).
     */
    receiptMode: 'brief' | 'full' | 'none' = 'none',
  ): Promise<Array<T & { correction: unknown; receipt?: unknown }>> {
    if (!Array.isArray(rows) || !rows.length) {
      return (rows ?? []) as Array<T & { correction: unknown }>;
    }
    let corrected: Array<T & { correction: unknown }>;
    try {
      corrected = await attachCorrectionViews(
        this.dataSource.manager,
        rows,
        (ids) => this.userNames(ids),
      );
    } catch (error) {
      this.logger.warn(
        `tarixga tuzatish ma'lumoti qo'shilmadi (T6): ${error instanceof Error ? error.message : String(error)}`,
      );
      corrected = rows.map((row) => ({ ...row, correction: null }));
    }
    // B824gOu5 — faqat `pickup_fee` qatorlariga (boshqa tur tegilmaydi).
    const withPickup = this.pickupFifo
      ? await this.pickupFifo.attachToHistory(corrected)
      : corrected;
    return receiptMode === 'none'
      ? withPickup
      : this.withReceipts(withPickup, receiptMode);
  }

  /** T3 — chek jadvali / tarix / kassa yo'llari (TypeORM metadata). */
  /**
   * 2026-11-15 — `source_user_id` ga filial id'si yoziladigan turlar
   * (`branch_to_main` oyoqlari va ularning T6 teskari yozuvi). Boshqa turlarda
   * u foydalanuvchi (market, kuryer) id'si.
   */
  private static readonly BRANCH_SOURCE_HISTORY_TYPES: readonly Source_type[] =
    [Source_type.BRANCH_TO_MAIN, Source_type.PAYMENT_REVERSAL];

  /** `cashbox_history` jadvali (sxema bilan), SQL uchun qo'shtirnoqda. */
  private historyTableSql(): string {
    let tablePath = 'cashbox_history';
    try {
      tablePath = this.dataSource.getMetadata(CashboxHistory).tablePath;
    } catch {
      // Eski spec'lar DataSource'siz — jadval nomi sukut bo'yicha.
    }
    return tablePath
      .split('.')
      .map((part) => `"${part.replace(/"/g, '')}"`)
      .join('.');
  }

  /**
   * KRN902pg — `payment_method` / `card_id` filtri `id` ustuniga shart
   * (`id IN (SELECT …)`, chek holati filtri bilan `And`). Filtr yo'q — `null`.
   * Noma'lum qiymat — 400 (`history-method-card.filter`).
   */
  private async historyMethodCardIdCondition(
    input: HistoryMethodCardInput,
  ): Promise<FindOperator<string> | null> {
    const condition = await this.historyMethodCardIdSql(input);
    return condition ? Raw(condition.sql, condition.params) : null;
  }

  /** `historyMethodCardIdCondition` ning SQL ko'rinishi (QueryBuilder uchun). */
  private async historyMethodCardIdSql(input: HistoryMethodCardInput): Promise<{
    sql: (idColumn: string) => string;
    params: Record<string, unknown>;
  } | null> {
    const filter = await resolveHistoryMethodCardFilter(input, (ids) =>
      this.defaultCardsAmong(ids),
    );
    if (!filter) return null;
    const history = this.historyTableSql();
    const cashboxes = quoteTablePath(
      this.dataSource.getMetadata(Cashbox).tablePath,
    );
    const { bind, params } = namedSqlBinder('hmc_');
    const condition = historyMethodCardSql(
      'hf',
      filter,
      { history, cashboxes },
      bind,
    );
    return {
      sql: (idColumn) =>
        `${idColumn} IN (SELECT hf."id" FROM ${history} hf WHERE hf."is_deleted" = false AND ${condition})`,
      params,
    };
  }

  /** KRN902pg — berilgan karta ID'laridan Asosiy (`is_default`) bo'lganlari. */
  private async defaultCardsAmong(
    ids: string[],
  ): Promise<Array<{ id: string; cashbox_id: string }>> {
    if (!ids.length) return [];
    const cards = await this.dataSource.manager.find(CashboxCard, {
      where: { id: In(ids), is_default: true, isDeleted: false },
      select: ['id', 'cashbox_id'],
    });
    return cards.map((card) => ({
      id: String(card.id),
      cashbox_id: String(card.cashbox_id),
    }));
  }

  private emptyHistoryPage(page: number, limit: number) {
    return this.successRes(
      {
        items: [],
        counts: { all: 0, income: 0, expense: 0 },
        pagination: { total: 0, page, limit, totalPages: 0 },
      },
      200,
      'Cashbox histories',
    );
  }

  private receiptTables(): ReceiptTables | null {
    try {
      return {
        receipts: this.dataSource.getMetadata(CASHBOX_RECEIPT_ENTITY).tablePath,
        history: this.dataSource.getMetadata(CashboxHistory).tablePath,
        cashbox: this.dataSource.getMetadata(Cashbox).tablePath,
      };
    } catch {
      // Eski spec'lar DataSource'siz / entity ro'yxatisiz.
      return null;
    }
  }

  /**
   * T3 — tarix qatorlariga `receipt` (bitta batch so'rov, N+1 yo'q):
   * ro'yxatda `{ id, ai_status } | null`, tafsilotda to'liq (gateway
   * `file_key` ni havolaga almashtiradi, rolga qarab olib tashlaydi).
   * FAIL-OPEN: o'qish xatosi ro'yxatni yiqitmaydi (`receipt: null`).
   */
  private async withReceipts<T extends { id: string }>(
    rows: T[],
    mode: 'brief' | 'full',
  ): Promise<Array<T & { receipt?: unknown }>> {
    const tables = this.receiptTables();
    if (!tables || !this.receipts) return rows;
    try {
      const map = await loadReceiptsForHistory(
        this.dataSource.manager,
        tables.receipts,
        rows.map((row) => String(row.id)),
      );
      if (mode === 'brief') {
        return rows.map((row) => ({
          ...row,
          receipt: briefReceipt(map.get(String(row.id))),
        }));
      }
      const settings = await this.receipts.loadSettings();
      const names = await this.userNames(
        [...map.values()].map((row) => String(row.uploaded_by)),
      ).catch(() => new Map<string, string | null>());
      return rows.map((row) => {
        const found = map.get(String(row.id));
        return {
          ...row,
          receipt: found ? fullReceipt(found, settings, names) : null,
        };
      });
    } catch (error) {
      this.logger.warn(
        `tarixga chek ma'lumoti qo'shilmadi (T3): ${error instanceof Error ? error.message : String(error)}`,
      );
      return rows.map((row) => ({ ...row, receipt: null }));
    }
  }

  /** T3 — `GET /finance/receipts/:id` (to'liq ko'rinish; doira — gateway). */
  async getReceipt(input: { id?: unknown }) {
    try {
      const raw = input?.id;
      const id =
        typeof raw === 'string' || typeof raw === 'number'
          ? String(raw).trim()
          : '';
      if (!/^\d{1,18}$/.test(id) || !this.receipts) {
        throw new NotFoundException('Chek topilmadi');
      }
      const row = await this.dataSource
        .getRepository<CashboxReceipt>(CASHBOX_RECEIPT_ENTITY)
        .findOne({ where: { id, isDeleted: false } });
      if (!row) throw new NotFoundException('Chek topilmadi');
      const settings = await this.receipts.loadSettings();
      const names = await this.userNames([String(row.uploaded_by)]).catch(
        () => new Map<string, string | null>(),
      );
      return this.successRes(fullReceipt(row, settings, names), 200, 'Receipt');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async findAllHistory(dto: FindHistoryDto) {
    try {
      const noPagination = dto.page === 0 || dto.limit === 0;
      const page = noPagination ? 0 : dto.page && dto.page > 0 ? dto.page : 1;
      const limit = noPagination
        ? 0
        : dto.limit && dto.limit > 0
          ? dto.limit
          : 20;
      const historyCashboxType = dto.cashbox_type ?? dto.cashboxType;

      const where: FindOptionsWhere<CashboxHistory> = { isDeleted: false };

      if (dto.cashbox_id) {
        this.assertBigIntId(dto.cashbox_id, 'cashbox_id');
        where.cashbox_id = dto.cashbox_id;
      }
      if (dto.operation_type) {
        where.operation_type = dto.operation_type;
      }
      if (dto.source_type) {
        where.source_type = dto.source_type;
      }
      const sourceTypes = this.parseSourceTypes(
        dto.sourceTypes ?? dto.source_types,
      );
      if (sourceTypes?.length) {
        where.source_type = In(sourceTypes);
      }
      if (dto.source_id) {
        this.assertBigIntId(dto.source_id, 'source_id');
        where.source_id = dto.source_id;
      }
      if (dto.source_user_id) {
        this.assertBigIntId(dto.source_user_id, 'source_user_id');
        where.source_user_id = dto.source_user_id;
      }
      // 2026-11-15 — filial tarixi (HQ ko'rinishi, asosiy kassa qatorlari).
      // `source_user_id` foydalanuvchi va filial id'larini aralash saqlaydi
      // (ikki xil ketma-ketlik): id'si filialnikiga teng marketga HQ to'lovi
      // (`market_payment`, manba = market) filial tarixiga tushardi. Filial
      // id'si bo'yicha faqat filial yozadigan turlar olinadi; teskari yozuv
      // (`payment_reversal`) — faqat `branch_to_main` ni qaytargan bo'lsa.
      if (dto.source_branch_id) {
        this.assertBigIntId(dto.source_branch_id, 'source_branch_id');
        const requestedTypes = sourceTypes?.length
          ? sourceTypes
          : dto.source_type
            ? [dto.source_type]
            : null;
        const branchTypes =
          FinanceServiceService.BRANCH_SOURCE_HISTORY_TYPES.filter(
            (type) => !requestedTypes || requestedTypes.includes(type),
          );
        if (
          !branchTypes.length ||
          (dto.source_user_id && dto.source_user_id !== dto.source_branch_id)
        ) {
          return this.emptyHistoryPage(page, limit);
        }
        where.source_user_id = dto.source_branch_id;
        where.source_type = In(branchTypes);
        const historyTable = this.historyTableSql();
        where.reverses_history_id = Raw(
          (alias) =>
            `(${alias} IS NULL OR ${alias} IN (SELECT o."id" FROM ${historyTable} o WHERE o."source_type"::text = :branchReversedType))`,
          { branchReversedType: Source_type.BRANCH_TO_MAIN },
        );
      }
      if (dto.created_by) {
        this.assertBigIntId(dto.created_by, 'created_by');
        where.created_by = dto.created_by;
      }
      // T3 — «Chek holati» filtri (counts ham shu filtr bilan).
      if (dto.receipt_status !== undefined && dto.receipt_status !== '') {
        const tables = this.receiptTables();
        if (!isReceiptFilterStatus(dto.receipt_status) || !tables) {
          throw new BadRequestException("receipt_status noto'g'ri");
        }
        const status = dto.receipt_status;
        where.id = Raw(
          (alias) => receiptStatusIdCondition(alias, status, tables).sql,
          receiptStatusIdCondition('x', status, tables).params,
        );
      }
      // ljVOuNz4 — kategoriya filtri. `none` — kategoriyasiz qo'lda chiqim:
      // boshqa turlar (sotuv, to'lov) ham NULL, ular kategoriyasiz chiqim emas.
      if (
        dto.expense_category_id !== undefined &&
        dto.expense_category_id !== ''
      ) {
        if (dto.expense_category_id === EXPENSE_CATEGORY_NONE) {
          where.expense_category_id = IsNull();
          where.source_type ??= Source_type.MANUAL_EXPENSE;
        } else {
          this.assertBigIntId(dto.expense_category_id, 'expense_category_id');
          where.expense_category_id = dto.expense_category_id;
        }
      }
      // KRN902pg — «To'lov usuli» / «Karta» filtrlari (`counts` ham shu filtr bilan).
      const methodCardId = await this.historyMethodCardIdCondition(dto);
      if (methodCardId) {
        where.id = where.id
          ? And(where.id as FindOperator<string>, methodCardId)
          : methodCardId;
      }
      if (historyCashboxType) {
        const cashboxesByType = await this.cashboxRepo.find({
          where: {
            cashbox_type: historyCashboxType,
            isDeleted: false,
          },
          select: ['id'],
        });
        if (!cashboxesByType.length) {
          return this.successRes(
            {
              items: [],
              counts: { all: 0, income: 0, expense: 0 },
              pagination: {
                total: 0,
                page,
                limit,
                totalPages: 0,
              },
            },
            200,
            'Cashbox histories',
          );
        }
        const typedIds = cashboxesByType.map((cashbox) => cashbox.id);
        if (dto.cashbox_id) {
          if (!typedIds.includes(dto.cashbox_id)) {
            return this.successRes(
              {
                items: [],
                counts: { all: 0, income: 0, expense: 0 },
                pagination: {
                  total: 0,
                  page,
                  limit,
                  totalPages: 0,
                },
              },
              200,
              'Cashbox histories',
            );
          }
        } else {
          where.cashbox_id = In(typedIds);
        }
      }

      // Toshkent kuni (SqVMuhKo) — asosiy kassa sahifasidagi xulosa
      // (getMainCashbox) bilan bir xil. Ilgari bitta kun tanlansa
      // Between(x, x) bo'lib, jadval bo'sh qaytardi.
      const { start: from, end: to } = this.parseDateRange(
        dto.from_date,
        dto.to_date,
      );

      if (from && to) {
        where.createdAt = Between(from, to);
      } else if (from) {
        where.createdAt = MoreThanOrEqual(from);
      } else if (to) {
        where.createdAt = LessThanOrEqual(to);
      }

      if (dto.user_id) {
        this.assertBigIntId(dto.user_id, 'user_id');
        const userCashboxes = await this.cashboxRepo.find({
          where: {
            user_id: dto.user_id,
            isDeleted: false,
            ...(historyCashboxType ? { cashbox_type: historyCashboxType } : {}),
          },
          select: ['id'],
        });

        if (!userCashboxes.length) {
          return this.successRes(
            {
              items: [],
              counts: { all: 0, income: 0, expense: 0 },
              pagination: {
                total: 0,
                page,
                limit,
                totalPages: 0,
              },
            },
            200,
            'Cashbox histories',
          );
        }

        const userCashboxIds = userCashboxes.map((cashbox) => cashbox.id);
        if (dto.cashbox_id) {
          if (!userCashboxIds.includes(dto.cashbox_id)) {
            return this.successRes(
              {
                items: [],
                counts: { all: 0, income: 0, expense: 0 },
                pagination: {
                  total: 0,
                  page,
                  limit,
                  totalPages: 0,
                },
              },
              200,
              'Cashbox histories',
            );
          }
        } else {
          where.cashbox_id = In(userCashboxIds);
        }
      }

      // (2026-11-26) O'tkazma izi (bitta to'lovda o'sha kassada +X / −X) —
      // «Kirim» / «Chiqim» tablarida yo'q (pul kassaga kirmagan); «Barchasi»
      // da bor (frontend juftni bitta kulrang qator qiladi). Ekran
      // (`collapse_pass_through`) — juftdan faqat kirim oyog'i, chiqim oyog'i
      // unga `pass_through_partner` bo'lib biriktiriladi: sahifada juft
      // bo'linmaydi, `total` = `counts.all`.
      const historyTable = this.historyTableSql();
      const collapse =
        dto.collapse_pass_through === true && !dto.operation_type;
      if (dto.operation_type) {
        where.transfer_id = passThroughFilter(historyTable, 'exclude');
      } else if (collapse) {
        where.transfer_id = passThroughFilter(historyTable, 'collapse');
      }
      // GaBIPi3Z (2-band): «Barchasi / Kirim / Chiqim» tab sonlari — AYNI
      // filtrlar, faqat `operation_type` siz (tanlangan tabdan qat'i nazar).
      const countWhere: FindOptionsWhere<CashboxHistory> = { ...where };
      delete countWhere.operation_type;
      delete countWhere.transfer_id;
      const [[items, total], income, expense, passThroughPairs] =
        await Promise.all([
          this.historyRepo.findAndCount({
            where,
            relations: ['cashbox'],
            // `id` — bir lahzada yozilgan qatorlar (tuzatish, o'tkazma oyoqlari)
            // sahifalar orasida takrorlanmasin va tushib qolmasin.
            order: { createdAt: 'DESC', id: 'DESC' },
            ...(noPagination
              ? {}
              : {
                  skip: (page - 1) * limit,
                  take: limit,
                }),
          }),
          this.historyRepo.count({
            where: {
              ...countWhere,
              operation_type: Operation_type.INCOME,
              transfer_id: passThroughFilter(historyTable, 'exclude'),
            },
          }),
          this.historyRepo.count({
            where: {
              ...countWhere,
              operation_type: Operation_type.EXPENSE,
              transfer_id: passThroughFilter(historyTable, 'exclude'),
            },
          }),
          // Har juftda bitta kirim oyog'i — «Barchasi» da juft bitta qator.
          this.historyRepo.count({
            where: {
              ...countWhere,
              operation_type: Operation_type.INCOME,
              transfer_id: passThroughFilter(historyTable, 'only'),
            },
          }),
        ]);
      const [passThrough, restated] = await Promise.all([
        this.passThroughOf(items),
        this.restatedOf(items),
      ]);
      const partnerRows = collapse
        ? await this.passThroughPartnerRows(items, passThrough)
        : new Map<string, Record<string, unknown>>();
      const withCorrections = markPassThrough(
        await this.withCorrections(
          await this.enrichHistoryWithUsers(items),
          dto.include_receipts === true ? 'brief' : 'none',
        ),
        passThrough,
      ).map((row) =>
        partnerRows.has(String(row.id))
          ? { ...row, pass_through_partner: partnerRows.get(String(row.id)) }
          : row,
      );
      // (2026-11-26) Excel «Yo'nalish» — faqat gateway eksportlari so'raydi.
      const enrichedItems =
        dto.include_route === true
          ? await attachHistoryRoutes(
              this.dataSource.manager,
              withCorrections,
              async (ids) =>
                new Map(
                  [...(await this.loadUsersByIds(ids)).entries()].map(
                    ([id, user]) => [id, user?.name ?? null],
                  ),
                ),
            )
          : withCorrections;

      return this.successRes(
        {
          items: withRestatedBalance(enrichedItems, restated),
          // operation_type majburiy (income | expense) — all = income + expense
          // + o'tkazma izi juftlari (har juft «Barchasi» da bitta qator).
          counts: {
            all: income + expense + passThroughPairs,
            income,
            expense,
          },
          pagination: {
            total,
            page,
            limit,
            totalPages: noPagination
              ? total > 0
                ? 1
                : 0
              : Math.ceil(total / limit),
          },
        },
        200,
        'Cashbox histories',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async findHistoryById(
    id: string,
    options: {
      include_correctable?: boolean;
      include_receipts?: boolean;
      /** (2026-12-17) «Marketga o'tkazma» qarshi tomoni — faqat xodimlarga (gateway). */
      include_market_transfer?: boolean;
      /**
       * (2026-12-21, Dilshod) Kuryer / market kassasi qatorida o'tkazmaning
       * HQ kartasi (`card` + `card_leg`) — faqat superadmin / admin (gateway).
       */
      include_transfer_card?: boolean;
    } = {},
  ) {
    try {
      this.assertBigIntId(id, 'id');

      const history = await this.historyRepo.findOne({
        where: { id, isDeleted: false },
        relations: ['cashbox'],
      });

      if (!history) {
        throw new NotFoundException('Kassa tarixi topilmadi');
      }

      const sourceTypesWithOrder = new Set<Source_type>([
        Source_type.SELL,
        Source_type.CANCEL,
        Source_type.EXTRA_COST,
        Source_type.CORRECTION,
      ]);

      let order: any = null;

      if (history.source_id && sourceTypesWithOrder.has(history.source_type)) {
        const orderResponse = await rmqSend<any>(
          this.orderClient,
          { cmd: 'order.find_by_id_enriched' },
          { id: history.source_id },
        ).catch(() => null);

        order = orderResponse?.data ?? orderResponse ?? null;
      }
      // T6 — superadmin uchun: shu to'lovni qaytarish / tuzatish mumkinmi.
      // (mUhkJHmi) `correctableBlock` faqat xom `history` ni o'qiydi va xatoni
      // o'zi `null` ga aylantiradi — enrichment bilan PARALLEL: nom
      // so'rovlari (≤ 1500 ms) zanjir oxiriga qo'shilmaydi.
      const [
        [enrichedHistory],
        correctable,
        parties,
        passThrough,
        restated,
        marketTransfer,
      ] = await Promise.all([
        this.enrichHistoryWithUsers([history]).then((rows) =>
          this.withCorrections(
            rows,
            options.include_receipts === true ? 'full' : 'none',
          ),
        ),
        options.include_correctable
          ? this.correctableBlock(history)
          : Promise.resolve(undefined),
        this.historyDetailParties(history, {
          transferCard: options.include_transfer_card === true,
        }),
        // (2026-11-26) O'tkazma izi — tafsilotda belgi va juft qator.
        this.passThroughOf([history]),
        // J2LZT8tG — kechikkan tuzatishdan keyingi qayta hisoblangan qoldiq.
        this.restatedOf([history]),
        // (2026-12-17) «Marketga o'tkazma»: qaysi marketga / kimdan tushdi.
        options.include_market_transfer
          ? this.marketTransferOf(history)
          : Promise.resolve(undefined),
      ]);
      // Ega 2026-12-07 (#7175): qaytarish qatori qaysi sotuvni bekor qilgani
      // (va sotuv qatori qachon qaytarilgani) — o'qishda hisoblanadi.
      const rollbackLink = await this.rollbackLinkOf(history).catch(() => ({}));

      return this.successRes(
        {
          ...withRestatedBalance(
            markPassThrough([enrichedHistory], passThrough),
            restated,
          )[0],
          ...parties,
          order,
          ...rollbackLink,
          ...(options.include_correctable ? { correctable } : {}),
          ...(options.include_market_transfer
            ? { market_transfer: marketTransfer ?? null }
            : {}),
        },
        200,
        'Cashbox history detail',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * Ega 2026-12-07 (#7175): rollback ↔ sotuv bog'lanishi (`matchRollbackReversals`).
   *  - qaytarish qatori → `rollback_of` (bekor qilingan asl qator);
   *  - sotuv/bekor/qo'shimcha xarajat qatori → `reversed_by` (uni qaytargan qator).
   * Faqat shu kassa + shu buyurtma qatorlari (`source_id`).
   */
  private async rollbackLinkOf(history: CashboxHistory): Promise<{
    rollback_of?: RollbackLinkView;
    reversed_by?: RollbackLinkView;
  }> {
    const linkable =
      rollbackKindOf(history) !== null ||
      [Source_type.SELL, Source_type.CANCEL, Source_type.EXTRA_COST].includes(
        history.source_type,
      );
    if (!linkable || !history.source_id) return {};
    const rows = await this.historyRepo.find({
      where: {
        cashbox_id: history.cashbox_id,
        source_id: history.source_id,
        isDeleted: false,
      },
      order: { createdAt: 'ASC', id: 'ASC' },
      take: 300,
    });
    const linkRows = rows.map((r) => ({
      id: String(r.id),
      source_type: String(r.source_type),
      operation_type: String(r.operation_type),
      amount: Number(r.amount),
      comment: r.comment ?? null,
      created_at: new Date(r.createdAt),
    }));
    const links = matchRollbackReversals(linkRows);
    const view = (id: string | undefined): RollbackLinkView | undefined => {
      const r = id ? rows.find((x) => String(x.id) === id) : undefined;
      return r
        ? {
            id: String(r.id),
            source_type: r.source_type,
            operation_type: r.operation_type,
            amount: Number(r.amount),
            balance_after: Number(r.balance_after),
            comment: r.comment ?? null,
            created_at: r.createdAt,
          }
        : undefined;
    };
    const selfId = String(history.id);
    if (rollbackKindOf(history) !== null) {
      const of = view(links.get(selfId));
      return of ? { rollback_of: of } : {};
    }
    const reverser = [...links.entries()].find(([, orig]) => orig === selfId);
    const by = view(reverser?.[0]);
    return by ? { reversed_by: by } : {};
  }

  /**
   * (2026-11-14, Dilshod) Tarix tafsilotidagi «Qayerdan» va karta:
   *  - `source_branch` `{ id, name }` — `branch_to_main` qatorida (va uning
   *    teskari qatorida) pulni topshirgan filial (`source_user_id` — filial id si). Ilgari tafsilot
   *    uni bermasdi va oyna yozuvni kiritgan xodimni «Qayerdan» deb ko'rsatardi;
   *  - `transfer_source_user` — o'tkazma manbasi (3PE0B03q, faqat karta
   *    to'lovida yoziladi), `PublicUserSummary`;
   *  - `card` — CLICK pul shu kassaning qaysi kartasiga tushdi / qaysi
   *    kartasidan chiqdi: `card_id` bo'lsa — o'sha nomli karta, `null` bo'lsa
   *    — kassaning Asosiy kartasi (faqat MAIN / BRANCH kassada, kartalar faqat
   *    ularda). Naqd, «Marketga o'tkazma» va kuryer/market kassasida — `null`;
   *  - (2026-12-21, Dilshod) `transferCard` (faqat superadmin / admin) bo'lsa
   *    kuryer / market kassasi qatorida — o'sha o'tkazmaning asosiy kassa
   *    qatoridagi karta (`transferLegCard`) va `card_leg` — kartani bergan
   *    MAIN qator `{ id, operation_type }` (boshqa qatorda `card_leg: null`).
   *    Flag yo'q bo'lsa `card_leg` kaliti ham yo'q.
   * Hammasi fail-open: xato / topilmadi — `null`, tafsilot baribir chiqadi.
   */
  private async historyDetailParties(
    history: HistoryWithCashbox,
    options: { transferCard?: boolean } = {},
  ): Promise<{
    source_branch: { id: string; name: string | null } | null;
    transfer_source_user: PublicUserSummary | null;
    card: HistoryDetailCard | null;
    card_leg?: HistoryDetailCardLeg | null;
  }> {
    const branchId =
      history.source_user_id != null &&
      (history.source_type === Source_type.BRANCH_TO_MAIN ||
        // (2026-12-19) Qaytarilgan o'tkazmaning teskari qatori ham.
        (await this.branchReversalIds([history])).has(String(history.id)))
        ? String(history.source_user_id)
        : null;
    const transferUserId =
      history.transfer_source_user_id != null
        ? String(history.transfer_source_user_id)
        : null;
    const [branchName, users, ownCard, viaTransfer] = await Promise.all([
      branchId ? this.transferBranchName(branchId) : Promise.resolve(null),
      transferUserId
        ? this.loadUsersByIds([transferUserId]).catch(() => null)
        : Promise.resolve(null),
      this.historyDetailCard(history),
      options.transferCard
        ? this.transferLegCard(history)
        : Promise.resolve(null),
    ]);
    const card = ownCard ?? viaTransfer?.card ?? null;
    return {
      source_branch: branchId ? { id: branchId, name: branchName } : null,
      transfer_source_user:
        transferUserId && users
          ? (users.get(transferUserId) ?? {
              id: transferUserId,
              name: null,
              role: null,
              phone_number: null,
            })
          : null,
      card,
      ...(options.transferCard
        ? { card_leg: ownCard ? null : (viaTransfer?.leg ?? null) }
        : {}),
    };
  }

  /**
   * (2026-12-21, Dilshod) Kuryer / market kassasi qatori (`click`) — pul
   * qaysi HQ kartasidan chiqqani / qaysi HQ kartasiga tushgani: o'sha
   * o'tkazmaning (`transfer_id`) asosiy kassa qatoridagi karta. KRN902pg
   * «Karta» filtri bilan bir qoida (u ham kuryer / market qatorini shu
   * o'tkazmaning MAIN qatori kartasi bilan topadi). Misol: HQ market A ga
   * «Humo» kartadan 5 000 000 o'tkazdi — market kassasidagi −5 000 000
   * qatorida «Humo».
   *  - Qaytarish (`payment_reversal`) ham qamraladi: teskari oyoqlar o'z
   *    `transfer_id` sida, MAIN teskari qatori asl kartani saqlaydi.
   *  - Kartani MAIN qatorning o'zi beradi (`historyDetailCard`): Bosh kassa
   *    tafsilotidagi karta bilan AYNAN bir xil (Asosiy karta — MAIN
   *    kassaniki).
   *  - O'tkazmada aynan bitta MAIN `click` qatori bo'lishi shart; bo'lmasa
   *    (filial orqali, «Marketga o'tkazma», buzilgan guruh) — `null`.
   *  - `leg.operation_type` — MAIN qator yo'nalishi: oyna «Qaysi kartadan» /
   *    «Qaysi kartaga» ni shundan oladi (kuryer qatori chiqim, lekin pul HQ
   *    kartasiga TUSHGAN).
   * Fail-open: xato — `null`.
   */
  private async transferLegCard(history: HistoryWithCashbox): Promise<{
    card: HistoryDetailCard;
    leg: HistoryDetailCardLeg;
  } | null> {
    try {
      const cashboxType = history.cashbox?.cashbox_type;
      if (
        history.payment_method !== PaymentMethod.CLICK ||
        !history.transfer_id ||
        (cashboxType !== Cashbox_type.FOR_MARKET &&
          cashboxType !== Cashbox_type.FOR_COURIER)
      ) {
        return null;
      }
      const legs = await loadTransferLegs(
        this.dataSource.manager,
        String(history.transfer_id),
      );
      const mainLegs = legs.filter(
        (leg) =>
          String(leg.id) !== String(history.id) &&
          leg.cashbox?.cashbox_type === Cashbox_type.MAIN &&
          leg.payment_method === PaymentMethod.CLICK,
      );
      if (mainLegs.length !== 1) return null;
      const [mainLeg] = mainLegs;
      const card = await this.historyDetailCard(mainLeg);
      return card
        ? {
            card,
            leg: {
              id: String(mainLeg.id),
              operation_type: mainLeg.operation_type,
            },
          }
        : null;
    } catch (error) {
      this.logger.warn(
        `o'tkazma kartasi olinmadi (history=${String(history.id)}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * (2026-12-17, Dilshod) `market_transfer` — «Marketga o'tkazma»
   * (`click_to_market`) yozuvining qarshi tomoni: filial / kuryer kassasida
   * pul qaysi marketga o'tkazilgani, market kassasida pul kimdan tushgani
   * (filial + menejeri yoki kuryer). Shakl `classifyTransfer` dan (T6 bilan
   * bir qoida); boshqa usul, `transfer_id` siz eski yozuv, buzilgan guruh —
   * `null`. Nom / telefon so'rovlari fail-open (topilmasa — `null`), xato
   * tafsilotni to'xtatmaydi.
   */
  private async marketTransferOf(
    history: HistoryWithCashbox,
  ): Promise<MarketTransferView | null> {
    try {
      if (
        history.payment_method !== PaymentMethod.CLICK_TO_MARKET ||
        !history.transfer_id
      ) {
        return null;
      }
      const legs = await loadTransferLegs(
        this.dataSource.manager,
        String(history.transfer_id),
      );
      const ids = marketTransferIds(classifyTransfer(legs), String(history.id));
      if (!ids) return null;
      const userIds = [ids.market_id, ids.courier_id].filter(
        (value): value is string => Boolean(value),
      );
      const [users, branch] = await Promise.all([
        this.loadUsersByIds(userIds).catch(
          () => new Map<string, PublicUserSummary | null>(),
        ),
        ids.branch_id
          ? this.transferBranchContact(ids.branch_id)
          : Promise.resolve(null),
      ]);
      return buildMarketTransferView(ids, { users, branch });
    } catch (error) {
      this.logger.warn(
        `market_transfer olinmadi (history=${String(history.id)}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * `branch.contact` — filial nomi, telefoni va hozirgi faol menejeri
   * (buyurtma tafsilotidagi filial kontakti bilan bir manba). Fail-open.
   */
  private async transferBranchContact(
    branchId: string,
  ): Promise<MarketTransferLookup['branch']> {
    if (!this.branchClient || !/^\d+$/.test(branchId)) return null;
    try {
      const response = await rmqSend<unknown>(
        this.branchClient,
        { cmd: 'branch.contact' },
        { id: branchId },
        {
          timeoutMs: FinanceServiceService.TRANSFER_NAME_TIMEOUT_MS,
          retries: 0,
        },
      );
      const branch = this.extractResponseData<{
        name?: unknown;
        phone_number?: unknown;
        manager?: {
          id?: unknown;
          name?: unknown;
          phone_number?: unknown;
        } | null;
      }>(response);
      if (!branch) return null;
      const str = (value: unknown) =>
        typeof value === 'string' && value.trim() ? value.trim() : null;
      const managerId =
        typeof branch.manager?.id === 'string' ||
        typeof branch.manager?.id === 'number'
          ? String(branch.manager.id)
          : '';
      return {
        name: str(branch.name),
        phone_number: str(branch.phone_number),
        manager: managerId
          ? {
              id: managerId,
              name: str(branch.manager?.name),
              phone_number: str(branch.manager?.phone_number),
            }
          : null,
      };
    } catch (error) {
      this.logger.warn(
        `market_transfer: filial kontakti olinmadi (branch=${branchId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  private async historyDetailCard(
    history: HistoryWithCashbox,
  ): Promise<HistoryDetailCard | null> {
    try {
      if (history.payment_method !== PaymentMethod.CLICK) return null;
      const cashboxType = history.cashbox?.cashbox_type;
      // 63HO6cBU (P0) — filial kassasida karta yo'q (bitta jami): filial
      // qatorida karta bloki HECH QACHON (na sintetik «Asosiy karta», na eski
      // nomli karta — hamma rol uchun).
      if (cashboxType !== Cashbox_type.MAIN) {
        return null;
      }
      const card = await this.dataSource.manager.findOne(CashboxCard, {
        where:
          history.card_id != null
            ? { id: String(history.card_id) }
            : {
                cashbox_id: String(history.cashbox_id),
                is_default: true,
                isDeleted: false,
              },
      });
      if (!card) {
        return history.card_id != null
          ? null
          : {
              id: null,
              name: DEFAULT_CARD_NAME,
              is_default: true,
              kind: null,
              bank_name: null,
              card_network: null,
              last4: null,
              holder_name: null,
            };
      }
      return {
        id: String(card.id),
        name: card.name,
        is_default: card.is_default,
        kind: card.kind ?? null,
        bank_name: card.bank_name ?? null,
        card_network: card.card_network ?? null,
        last4: card.last4 ?? null,
        holder_name: card.holder_name ?? null,
      };
    } catch (error) {
      this.logger.warn(
        `tarix kartasi olinmadi (history=${String(history.id)}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * T6 — `/history/:id` dagi `correctable: { allowed, code?, reason?,
   * deadline, window_days, edit_allowed, root_history_id, transfer }`. Smena / balans /
   * karta amal paytida tekshiriladi. Qamrovdan tashqari tur — `null`
   * (iPlY5yop). `transfer` (mUhkJHmi) — to'lov shakli topilganda tomonlar,
   * aks holda `null`; nom so'rovlari fail-open (blokni `null` qilmaydi).
   */
  private async correctableBlock(history: HistoryWithCashbox) {
    try {
      if (
        !isCorrectableType(history.source_type) &&
        history.source_type !== Source_type.PAYMENT_REVERSAL
      ) {
        return null;
      }
      const { window_days } = await readWindowSetting(this.dataSource.manager);
      const verdict = await evaluateCorrectable(
        this.dataSource.manager,
        history,
        { windowDays: window_days },
      );
      const [rootHistoryId, transfer] = await Promise.all([
        resolveRootHistoryId(this.dataSource.manager, history, verdict.root),
        this.correctableTransfer(verdict.shape),
      ]);
      return {
        allowed: verdict.allowed,
        ...(verdict.code ? { code: verdict.code } : {}),
        ...(verdict.reason ? { reason: verdict.reason } : {}),
        deadline: verdict.deadline,
        window_days: verdict.window_days,
        // (2026-11-26) A / B / C — faqat «Qaytarish» (summa tahriri yo'q).
        edit_allowed: verdict.shape ? !verdict.shape.reverseOnly : false,
        root_history_id: rootHistoryId,
        transfer,
      };
    } catch (error) {
      this.logger.warn(
        `correctable hisoblanmadi (T6, history=${String(history.id)}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  /**
   * (mUhkJHmi) `transfer` nom so'rovlari muddati: har biri ≤ 1500 ms, qayta
   * urinishsiz, ikkalasi parallel. `correctableBlock` o'zi `findHistoryById`
   * dagi enrichment (kassa egasi / xodim ismlari) bilan parallel yuradi —
   * javob vaqtiga ketma-ket qo'shilmaydi (gateway muddati 8 s).
   */
  private static readonly TRANSFER_NAME_TIMEOUT_MS = 1500;

  /** branch-service `branch.find_by_id` requester'siz 403 beradi — tizim nomidan. */
  private static readonly SYSTEM_BRANCH_REQUESTER = {
    id: 'system',
    roles: ['superadmin'],
  };

  /**
   * (mUhkJHmi, N2 «Qayerdan → Qayerga») `correctable.transfer`. Shakl yo'q —
   * `null`. Nomlar: kuryer + market — BITTA `identity.user.find_by_ids`,
   * filial — BITTA `branch.find_by_id` (faqat BRANCH qabul qilganda), parallel.
   * Fail-open: xato / timeout / topilmadi — nom `null`, javob baribir chiqadi.
   */
  private async correctableTransfer(
    shape: TransferShape | undefined,
  ): Promise<CorrectableTransferView | null> {
    if (!shape) return null;
    const ids = transferPartyIds(shape);
    const [users, branch] = await Promise.all([
      this.transferUserNames([ids.courier_id, ids.market_id]),
      ids.branch_id
        ? this.transferBranchName(ids.branch_id)
        : Promise.resolve(null),
    ]);
    return buildTransferView(shape, { users, branch });
  }

  /** Kuryer / market ismlari — bitta so'rov; xato — bo'sh Map. */
  private async transferUserNames(
    rawIds: Array<string | null>,
  ): Promise<Map<string, string>> {
    const ids = Array.from(
      new Set(
        rawIds
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    );
    const names = new Map<string, string>();
    if (!ids.length) return names;
    try {
      const response = await rmqSend<unknown>(
        this.identityClient,
        { cmd: 'identity.user.find_by_ids' },
        { ids },
        {
          timeoutMs: FinanceServiceService.TRANSFER_NAME_TIMEOUT_MS,
          retries: 0,
        },
      );
      const rows = this.extractResponseData<unknown>(response);
      for (const row of Array.isArray(rows) ? rows : []) {
        const user = row as { id?: unknown; name?: unknown } | null;
        const id =
          typeof user?.id === 'string' || typeof user?.id === 'number'
            ? String(user.id)
            : '';
        const name = typeof user?.name === 'string' ? user.name.trim() : '';
        if (id && name) names.set(id, name);
      }
    } catch (error) {
      this.logger.warn(
        `correctable.transfer: kuryer/market ismlari olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return names;
  }

  /** Filial nomi; client yo'q / xato / topilmadi — `null`. */
  private async transferBranchName(branchId: string): Promise<string | null> {
    if (!this.branchClient || !/^\d+$/.test(branchId)) return null;
    try {
      const response = await rmqSend<unknown>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        {
          id: branchId,
          requester: FinanceServiceService.SYSTEM_BRANCH_REQUESTER,
        },
        {
          timeoutMs: FinanceServiceService.TRANSFER_NAME_TIMEOUT_MS,
          retries: 0,
        },
      );
      const branch = this.extractResponseData<{ name?: unknown }>(response);
      const name = typeof branch?.name === 'string' ? branch.name.trim() : '';
      return name || null;
    } catch (error) {
      this.logger.warn(
        `correctable.transfer: filial nomi olinmadi (branch=${branchId}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  }

  // ==================== SMENA (kfdfYDik / QTCUUgjA) ====================

  static readonly SHIFT_REQUIRED_MESSAGE = SHIFT_REQUIRED_MESSAGE;

  static readonly BRANCH_SHIFT_REQUIRED_MESSAGE = BRANCH_SHIFT_REQUIRED_MESSAGE;

  /**
   * (QTCUUgjA) Smena darvozasi qamrovi — env `FINANCE_REQUIRE_OPEN_SHIFT`
   * (`shift-gate.ts`): `off` (SUKUT) | `main` (`true`/`1`/`on`/`yes`/`main` —
   * faqat MAIN, 2026-10-14 xatti-harakati) | `all` (MAIN + filial, R6).
   *
   * SUKUT — O'CHIQ: prod'da hozir birorta ham smena ochilmagan va barcha
   * kassalar smenasiz ishlaydi; darvoza to'satdan yoqilsa kuryerdan qabul,
   * marketga to'lov, qo'lda kirim/chiqim — hammasi birdan 400 bo'lardi.
   * Frontend "Smenani ochish" oqimi chiqib, operatorlar o'rgangach yoqiladi
   * (`all` — menejer sahifasida ham smena tugmasi chiqqandan keyin).
   */
  static shiftGateScope(): 'off' | 'main' | 'all' {
    return shiftGateScope();
  }

  /** Darvoza yoqilganmi (har qanday qamrov). */
  static isShiftRequired(): boolean {
    return shiftGateScope() !== 'off';
  }

  /** Shu turdagi kassa darvozalanadimi (MAIN — main/all, BRANCH — all). */
  static isShiftRequiredFor(
    cashboxType: Cashbox_type | null | undefined,
  ): boolean {
    return isShiftRequiredFor(cashboxType);
  }

  /** Smena kassasi turi: '0' — markaziy MAIN, aks holda filial (BRANCH). */
  private static shiftCashboxType(cashboxUserId: string): Cashbox_type {
    return cashboxUserId === FinanceServiceService.MAIN_CASHBOX_USER_ID
      ? Cashbox_type.MAIN
      : Cashbox_type.BRANCH;
  }

  private static roundMoney(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private findOpenShiftForCashbox(
    manager: EntityManager,
    cashboxUserId: string,
    lockMode?: 'pessimistic_read' | 'pessimistic_write',
  ): Promise<Shift | null> {
    return manager.findOne(Shift, {
      where: {
        cashbox_user_id: cashboxUserId,
        status: ShiftStatus.OPEN,
        isDeleted: false,
      },
      order: { opened_at: 'DESC' },
      ...(lockMode ? { lock: { mode: lockMode } } : {}),
    });
  }

  /**
   * (QTCUUgjA) Pul operatsiyasi oldidan: shu kassada OCHIQ smena bormi.
   *
   * BeePost'dagi `requireOpenShift()` ARGUMENTSIZ — u yerda butun tizimda
   * bitta global smena. Elchi'da esa smena KASSAGA biriktirilgan
   * (`shifts.cashbox_user_id`, audit M7), shu bois tekshiruv aniq kassa
   * bo'yicha: `requireOpenShift(manager, kassa)`.
   *
   * Qamrov (`shiftGateScope`): `main` — faqat MAIN kassa; `all` — filial
   * (BRANCH) kassasi ham (R6: menejer o'z filiali smenasini gateway orqali
   * ochadi/yopadi). Kuryer/market kassalari darvozalanmaydi.
   *
   * Qulf: smena qatori FOR SHARE bilan o'qiladi. `closeShift` (FOR UPDATE)
   * jarayondagi operatsiyalar commit bo'lishini kutadi, yopilishdan keyin
   * kelgan operatsiya esa yangilangan qatorni (status = closed) ko'rib rad
   * etiladi — birorta pul harakati smena hisobotidan tashqarida qolmaydi.
   *
   * ⚠️ `updateBalance` ning RMQ yo'liga (order-service outbox — sotuv,
   * bekor qilish) QO'YILMAYDI: aks holda sotuvlar smenaga bog'liq bo'lib
   * qolardi va outbox oyoqlari poison-drop bo'lardi.
   */
  async requireOpenShift(
    manager: EntityManager,
    target: { user_id: string; cashbox_type?: Cashbox_type | null },
  ): Promise<void> {
    const cashboxType = target.cashbox_type ?? Cashbox_type.MAIN;
    if (!FinanceServiceService.isShiftRequiredFor(cashboxType)) {
      return;
    }
    const isMain = cashboxType === Cashbox_type.MAIN;
    // Filial smenasi — filial kassasining `user_id` si (= filial ID) bo'yicha.
    const shift = await this.findOpenShiftForCashbox(
      manager,
      String(target.user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID),
      'pessimistic_read',
    );
    if (!shift) {
      // (32Sw3DfC) Kuzatuv — `all` yoqilgandan keyin rad etilgan amallar soni.
      this.logger.warn(
        shiftGateBlockedLogLine(
          isMain ? 'SHIFT_REQUIRED' : 'BRANCH_SHIFT_REQUIRED',
          { cashbox_type: cashboxType, user_id: target.user_id },
        ),
      );
      throw new BadRequestException(
        isMain
          ? FinanceServiceService.SHIFT_REQUIRED_MESSAGE
          : FinanceServiceService.BRANCH_SHIFT_REQUIRED_MESSAGE,
      );
    }
  }

  /**
   * (2026-11-28, ega) Smena SHART EMAS, lekin OCHIQ bo'lsa uni ushlab turadi:
   * superadmin tuzatishi (T6 qaytarish / summa tahriri) kabi smenaga bog'liq
   * bo'lmasligi kerak bo'lgan pul harakati uchun. Ochiq smena qatori FOR
   * SHARE bilan o'qiladi — shu payt yopilayotgan `closeShift` (FOR UPDATE)
   * bu harakat commit bo'lishini kutadi va uni o'z jamisiga qo'shadi; smena
   * yopiq bo'lsa harakat ikki smena orasiga tushadi (keyingi smena ochilish
   * qoldig'ida, hisobotda «Smenalar orasida (smenasiz)»). Smena yuritilmaydigan
   * kassa (kuryer / market) — hech narsa qilinmaydi. Rad etmaydi.
   */
  async holdOpenShiftIfAny(
    manager: EntityManager,
    target: { user_id: string; cashbox_type?: Cashbox_type | null },
  ): Promise<Shift | null> {
    const cashboxType = target.cashbox_type ?? Cashbox_type.MAIN;
    if (
      cashboxType !== Cashbox_type.MAIN &&
      cashboxType !== Cashbox_type.BRANCH
    ) {
      return null;
    }
    return this.findOpenShiftForCashbox(
      manager,
      String(target.user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID),
      'pessimistic_read',
    );
  }

  /**
   * (kfdfYDik) GET /finance/shift/current — kassaning (sukut MAIN) joriy ochiq
   * smenasi + darvoza yoqilganmi (`required`). Frontend "Smena ochiq" banneri
   * va "Smenani oching" holati shundan quriladi.
   *
   * (8OYPuz7J, ega S2) `last_closed` — SHU kassaning eng oxirgi yopilgan
   * smenasi (closed_at DESC) yoki null: «Smena yopildi · … · Natija» bloki
   * sahifa qayta yuklangandan keyin ham chiziladi. Smena qatorlarida
   * `opened_by_name` / `closed_by_name` (identity'ga bitta batch so'rov).
   */
  async currentShift(dto?: { cashbox_user_id?: string }) {
    try {
      const cashboxUserId = String(
        dto?.cashbox_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
      );
      this.assertBigIntId(cashboxUserId, 'cashbox_user_id');
      const [shift, lastClosed] = await Promise.all([
        this.shiftRepo.findOne({
          where: {
            cashbox_user_id: cashboxUserId,
            status: ShiftStatus.OPEN,
            isDeleted: false,
          },
          order: { opened_at: 'DESC' },
        }),
        this.shiftRepo.findOne({
          where: {
            cashbox_user_id: cashboxUserId,
            status: ShiftStatus.CLOSED,
            isDeleted: false,
          },
          order: {
            closed_at: { direction: 'DESC', nulls: 'LAST' },
            id: 'DESC',
          },
        }),
      ]);
      const [namedShift, namedLastClosed] = await this.withShiftUserNames([
        shift ?? null,
        lastClosed ?? null,
      ]);
      return this.successRes(
        {
          shift: namedShift ?? null,
          // R6: shu kassa TURI uchun (MAIN — main/all, filial — faqat all).
          required: FinanceServiceService.isShiftRequiredFor(
            FinanceServiceService.shiftCashboxType(cashboxUserId),
          ),
          cashbox_user_id: cashboxUserId,
          last_closed: namedLastClosed ?? null,
        },
        200,
        shift ? 'Current shift' : "Ochiq smena yo'q",
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * (8OYPuz7J) Smena qatorlariga `opened_by_name` / `closed_by_name` —
   * identity'ga BITTA `identity.user.find_by_ids` so'rovi (har smena uchun
   * GET users/:id shart emas). Fail-open: identity javob bermasa yoki
   * foydalanuvchi topilmasa — `null` (ro'yxat baribir qaytadi).
   */
  private async withShiftUserNames(
    shifts: Array<Shift | null>,
  ): Promise<Array<ShiftWithNames | null>> {
    const ids = Array.from(
      new Set(
        shifts
          .flatMap((shift) => (shift ? [shift.opened_by, shift.closed_by] : []))
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^\d+$/.test(id)),
      ),
    );
    const names = new Map<string, string>();
    if (ids.length) {
      try {
        const response = await rmqSend<unknown>(
          this.identityClient,
          { cmd: 'identity.user.find_by_ids' },
          { ids },
          { timeoutMs: 3000, retries: 1 },
        );
        const rows = this.extractResponseData<unknown>(response);
        for (const row of Array.isArray(rows) ? rows : []) {
          const user = row as { id?: unknown; name?: unknown } | null;
          const id =
            typeof user?.id === 'string' || typeof user?.id === 'number'
              ? String(user.id)
              : '';
          const name = typeof user?.name === 'string' ? user.name.trim() : '';
          if (id && name) names.set(id, name);
        }
      } catch (error) {
        this.logger.warn(
          `smena xodimlari ismlari olinmadi: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const nameOf = (id: string | null | undefined) =>
      id != null ? (names.get(String(id)) ?? null) : null;
    return shifts.map((shift) =>
      shift
        ? {
            ...shift,
            opened_by_name: nameOf(shift.opened_by),
            closed_by_name: nameOf(shift.closed_by),
          }
        : null,
    );
  }

  async openShift(dto: OpenShiftDto) {
    try {
      this.assertBigIntId(dto.opened_by, 'opened_by');
      const cashboxUserId = String(
        dto.cashbox_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
      );
      this.assertBigIntId(cashboxUserId, 'cashbox_user_id');

      // Optimistic pre-check produces a friendlier error message, but is racy.
      // The partial unique index `IDX_SHIFT_OPENED_BY_OPEN_UNIQUE` is the
      // authoritative guard: two concurrent inserts both pass the check but
      // exactly one wins at the DB level; the loser hits 23505 below.
      const openShift = await this.shiftRepo.findOne({
        where: { opened_by: dto.opened_by, status: ShiftStatus.OPEN },
      });

      if (openShift) {
        throw new BadRequestException(
          'Sizda allaqachon ochiq smena bor — avval uni yoping',
        );
      }

      const queryRunner = this.dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();
      let saved: Shift;
      try {
        /**
         * (QTCUUgjA) Kassa qatori qulflanadi (FOR UPDATE):
         *  1) bitta kassada bir vaqtda IKKI smena ochilmasin — aks holda ikki
         *     smena oynasi bir xil operatsiyalarni hisoblab, kamomad nazorati
         *     ma'nosiz bo'lardi (BeePost: global yagona ochiq smena);
         *  2) ochilish qoldig'i aynan shu lahzadagi JONLI qoldiq bo'lsin
         *     (BeePost naqshi) — operator qiymat yubormasa avval 0 yozilardi va
         *     yopishdagi "kutilgan qoldiq" noto'g'ri chiqardi.
         */
        const cashbox = await queryRunner.manager.findOne(Cashbox, {
          where: {
            user_id: cashboxUserId,
            cashbox_type: FinanceServiceService.shiftCashboxType(cashboxUserId),
            isDeleted: false,
          },
          lock: { mode: 'pessimistic_write' },
        });
        const openForCashbox = await this.findOpenShiftForCashbox(
          queryRunner.manager,
          cashboxUserId,
        );
        if (openForCashbox) {
          throw new BadRequestException(
            `Bu kassada allaqachon ochiq smena bor (smena #${String(
              openForCashbox.id,
            )}) — avval uni yoping`,
          );
        }

        const shift = queryRunner.manager.create(Shift, {
          opened_by: dto.opened_by,
          opened_at: new Date(),
          status: ShiftStatus.OPEN,
          // 63HO6cBU — filial smenasi bitta jami bilan ochiladi (karta 0).
          ...(FinanceServiceService.shiftCashboxType(cashboxUserId) ===
          Cashbox_type.BRANCH
            ? {
                opening_balance_cash:
                  dto.opening_balance_cash != null ||
                  dto.opening_balance_card != null
                    ? Number(dto.opening_balance_cash ?? 0) +
                      Number(dto.opening_balance_card ?? 0)
                    : Number(cashbox?.balance_cash ?? 0) +
                      Number(cashbox?.balance_card ?? 0),
                opening_balance_card: 0,
              }
            : {
                opening_balance_cash:
                  dto.opening_balance_cash != null
                    ? Number(dto.opening_balance_cash)
                    : Number(cashbox?.balance_cash ?? 0),
                opening_balance_card:
                  dto.opening_balance_card != null
                    ? Number(dto.opening_balance_card)
                    : Number(cashbox?.balance_card ?? 0),
              }),
          comment: dto.comment ?? null,
          // Smena qaysi kassaga tegishli (audit M7). Berilmasa — markaziy MAIN
          // kassa: smena ochish huquqi bor rollar (superadmin/admin/registrator)
          // aynan shu kassani boshqaradi.
          cashbox_user_id: cashboxUserId,
        });
        saved = await queryRunner.manager.save(shift);
        await queryRunner.commitTransaction();
      } catch (txError) {
        await queryRunner.rollbackTransaction();
        if (
          txError instanceof QueryFailedError &&
          (txError as QueryFailedError & { code?: string }).code === '23505'
        ) {
          throw new BadRequestException(
            'Sizda allaqachon ochiq smena bor — avval uni yoping',
          );
        }
        throw txError;
      } finally {
        await queryRunner.release();
      }

      await this.activityLog.log({
        entity_type: 'Shift',
        entity_id: saved.id,
        action: ActivityAction.CREATED,
        new_value: {
          opened_by: saved.opened_by,
          opened_at: saved.opened_at,
          opening_balance_cash: saved.opening_balance_cash,
          opening_balance_card: saved.opening_balance_card,
        },
        user_id: dto.opened_by ? String(dto.opened_by) : null,
        metadata: { opened_by: dto.opened_by, cashbox_user_id: cashboxUserId },
      });
      return this.successRes(saved, 201, 'Shift opened');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async closeShift(dto: CloseShiftDto) {
    try {
      this.assertBigIntId(dto.closed_by, 'closed_by');

      const countedCash =
        dto.closing_balance_cash != null
          ? Number(dto.closing_balance_cash)
          : null;
      const countedCard =
        dto.closing_balance_card != null
          ? Number(dto.closing_balance_card)
          : null;
      for (const [field, value] of [
        ['closing_balance_cash', countedCash],
        ['closing_balance_card', countedCard],
      ] as const) {
        if (value != null && (!Number.isFinite(value) || value < 0)) {
          throw new BadRequestException(
            `${field} manfiy bo'lmagan son bo'lishi kerak`,
          );
        }
      }

      /**
       * R6 — kassa doirasi: menejer faqat O'Z filiali kassasining smenasini
       * yopadi (gateway `cashbox_user_id` = filial ID ni majburlaydi).
       * Berilmasa (admin) — avvalgi xatti-harakat.
       */
      const cashboxScope =
        dto.cashbox_user_id != null && String(dto.cashbox_user_id) !== ''
          ? String(dto.cashbox_user_id)
          : null;
      if (cashboxScope) {
        this.assertBigIntId(cashboxScope, 'cashbox_user_id');
      }

      // Pre-locate the shift's id without lock so we can then re-fetch with a
      // row-level lock inside the transaction. Without the lock, two parallel
      // closeShift calls can both pass the status==='open' check and double-write.
      let shiftId: string | null = null;

      if (dto.shift_id) {
        this.assertBigIntId(dto.shift_id, 'shift_id');
        shiftId = String(dto.shift_id);
      } else {
        /**
         * (kfdfYDik) Frontend faqat `{ comment }` yuborsa ham yopiladi:
         * `closed_by` gateway'da JWT'dan olinadi. Qidiruv tartibi —
         * `opened_by` berilgan bo'lsa faqat o'sha; aks holda yopayotgan
         * foydalanuvchining o'z ochiq smenasi, u ham bo'lmasa markaziy MAIN
         * kassaning ochiq smenasi (smena kassaga tegishli — QTCUUgjA).
         */
        if (dto.opened_by) {
          this.assertBigIntId(dto.opened_by, 'opened_by');
        }
        let candidate = await this.shiftRepo.findOne({
          where: {
            opened_by: dto.opened_by ?? dto.closed_by,
            status: ShiftStatus.OPEN,
            isDeleted: false,
            ...(cashboxScope ? { cashbox_user_id: cashboxScope } : {}),
          },
          order: { opened_at: 'DESC' },
        });
        if (!candidate && !dto.opened_by) {
          // R6: menejer (kassa doirasi berilgan) — o'z filiali kassasining
          // ochiq smenasi; doira yo'q (admin) — avvalgidek MAIN.
          candidate = await this.shiftRepo.findOne({
            where: {
              cashbox_user_id:
                cashboxScope ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
              status: ShiftStatus.OPEN,
              isDeleted: false,
            },
            order: { opened_at: 'DESC' },
          });
        }
        shiftId = candidate ? String(candidate.id) : null;
      }

      if (!shiftId) {
        throw new NotFoundException('Ochiq smena topilmadi');
      }

      // (kiZgTybn) Yaqinda yuklangan rasmlarning AI natijasi hali `pending`
      // bo'lsa — 30 s gacha kutiladi (smena qulfidan TASHQARIDA), keyin
      // yopishga ruxsat: AI sekin / ishlamasa kassir bloklanmaydi.
      if (this.shiftAccountChecks) {
        await this.shiftAccountChecks.waitForPending(shiftId);
      }

      const queryRunner = this.dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();

      // Captured after a durable commit so the audit row is written once the
      // transaction is committed and the runner released (never inside the tx).
      let auditedShift: Shift | null = null;
      let accountsSummary: Record<string, unknown> | null = null;

      try {
        const shift = await queryRunner.manager.findOne(Shift, {
          where: { id: shiftId },
          lock: { mode: 'pessimistic_write' },
        });

        if (!shift) {
          throw new NotFoundException('Ochiq smena topilmadi');
        }

        // R6: boshqa kassaning smenasi (masalan menejer `shift_id` bilan MAIN
        // yoki boshqa filial smenasini yopmoqchi) — topilmadi.
        if (
          cashboxScope &&
          String(
            shift.cashbox_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
          ) !== cashboxScope
        ) {
          throw new NotFoundException('Ochiq smena topilmadi');
        }

        if (shift.status !== ShiftStatus.OPEN) {
          throw new BadRequestException('Smena allaqachon yopilgan');
        }

        const closeTime = new Date();
        await this.fillShiftCloseTotals(
          queryRunner.manager,
          shift,
          closeTime,
          countedCash,
          countedCard,
        );
        shift.closed_by = dto.closed_by;
        shift.close_reason = 'manual';
        shift.closed_by_system = false;
        // (gWI4gYkw) Hisobot yuborish navbati — shu tranzaksiyada.
        shift.report_status = 'pending';
        shift.report_round = 1;
        shift.comment = dto.comment ?? shift.comment;

        // (kiZgTybn) Har karta / hisob qoldig'i: snapshot + validatsiya
        // (majburiy rasm, izoh). Shu tranzaksiyada — 400 bo'lsa smena ochiq
        // qoladi. PUL HARAKATI YO'Q (faqat shift_account_checks).
        if (this.shiftAccountChecks) {
          accountsSummary = await this.shiftAccountChecks.confirmAtClose(
            queryRunner.manager,
            shift,
            dto.accounts,
            String(dto.closed_by),
          );
        } else if (Array.isArray(dto.accounts) && dto.accounts.length) {
          throw new BadRequestException(
            'Karta qoldiqlarini tasdiqlash hozircha mavjud emas',
          );
        }

        const saved = await queryRunner.manager.save(shift);
        // (rWdLuoP3) Ochiq kassa sahifalari darhol «Smena yopiq» — outbox
        // qatori shu tranzaksiyada (rollback bo'lsa hodisa ham yo'q).
        await this.financeRealtime?.shiftClosed(
          saved,
          'manual',
          queryRunner.manager,
        );
        await queryRunner.commitTransaction();
        auditedShift = saved;
        return this.successRes(
          accountsSummary
            ? { ...saved, accounts_check: accountsSummary }
            : saved,
          200,
          'Shift closed',
        );
      } catch (error) {
        await queryRunner.rollbackTransaction();
        throw error;
      } finally {
        await queryRunner.release();
        if (auditedShift) {
          await this.activityLog.log({
            entity_type: 'Shift',
            entity_id: auditedShift.id,
            action: ActivityAction.STATUS_CHANGE,
            new_value: {
              status: auditedShift.status,
              closed_at: auditedShift.closed_at,
              expected_balance_cash: auditedShift.expected_balance_cash,
              discrepancy_cash: auditedShift.discrepancy_cash,
              discrepancy_card: auditedShift.discrepancy_card,
            },
            user_id: dto.closed_by ? String(dto.closed_by) : null,
            metadata: {
              closed_by: dto.closed_by,
              opened_by: auditedShift.opened_by,
              close_reason: 'manual',
              ...(accountsSummary ? { accounts: accountsSummary } : {}),
            },
          });
          // (gWI4gYkw) Hisobot — fonda (javob kutilmaydi).
          this.shiftReports?.deliverSoon(String(auditedShift.id));
        }
      }
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * (y8Tqm9Ap) Jadval bo'yicha AVTOMATIK yopish — scheduler chaqiradi.
   *
   * Bir martalik: smena qatori FOR UPDATE + `status = open` tekshiruvi VA
   * `shift_schedule_claims` ga `auto_close:<shift_id>:<slot>` kaliti (PRIMARY
   * KEY, ON CONFLICT DO NOTHING) — ikkala replika bir vaqtda kelsa ham
   * smena bitta marta yopiladi, ikkinchisi `not_open` / `claimed` oladi.
   *
   * Hisob — qo'lda yopish bilan AYNAN bir xil (`fillShiftCloseTotals`), faqat
   * sanalgan qiymat yo'q: `closing_balance_* = 0`, `discrepancy_* = NULL`.
   * `closed_by = NULL`, `closed_by_system = true`, `close_reason = 'auto'`.
   * Kartalar — `recordAtAutoClose` (tasdiqlanmagan snapshot). Keyingi smena
   * avtomatik OCHILMAYDI. Pul harakati YO'Q.
   */
  async autoCloseShift(input: {
    shift_id: string;
    slot_key: string;
    slot_at: Date;
    /** Slot server ishlamagan payt o'tkazib yuborilgan — kechikib yopilmoqda. */
    missed?: boolean;
  }): Promise<{ closed: boolean; reason: string; shift_id: string }> {
    const shiftId = String(input.shift_id);
    this.assertBigIntId(shiftId, 'shift_id');
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let saved: Shift | null = null;
    let accounts: Record<string, unknown> | null = null;
    try {
      const manager = queryRunner.manager;
      const shift = await manager.findOne(Shift, {
        where: { id: shiftId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!shift || shift.status !== ShiftStatus.OPEN) {
        await queryRunner.rollbackTransaction();
        return { closed: false, reason: 'not_open', shift_id: shiftId };
      }
      // Slotdan KEYIN ochilgan smena shu slotda yopilmaydi.
      if (new Date(shift.opened_at).getTime() >= input.slot_at.getTime()) {
        await queryRunner.rollbackTransaction();
        return {
          closed: false,
          reason: 'opened_after_slot',
          shift_id: shiftId,
        };
      }
      const claim = await manager
        .createQueryBuilder()
        .insert()
        .into(ShiftScheduleClaim)
        .values({
          key: autoCloseClaimKey(shiftId, input.slot_key),
          shift_id: shiftId,
          kind: 'auto_close',
          slot: input.slot_key,
        })
        .orIgnore()
        .returning(['key'])
        .execute();
      if (!Array.isArray(claim.raw) || !claim.raw.length) {
        await queryRunner.rollbackTransaction();
        return { closed: false, reason: 'claimed', shift_id: shiftId };
      }

      const closeTime = new Date();
      await this.fillShiftCloseTotals(manager, shift, closeTime, null, null);
      shift.closed_by = null;
      shift.closed_by_system = true;
      shift.close_reason = 'auto';
      shift.report_status = 'pending';
      shift.report_round = 1;
      if (this.shiftAccountChecks) {
        accounts = await this.shiftAccountChecks.recordAtAutoClose(
          manager,
          shift,
        );
      }
      saved = await manager.save(shift);
      // (rWdLuoP3) `finance.shift.auto_closed` (payload'da `closed_at`).
      await this.financeRealtime?.shiftClosed(saved, 'auto', manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
    if (!saved) return { closed: false, reason: 'not_open', shift_id: shiftId };

    await this.activityLog.log({
      entity_type: 'Shift',
      entity_id: saved.id,
      action: 'finance.shift_auto_closed',
      old_value: { status: ShiftStatus.OPEN },
      new_value: {
        status: saved.status,
        closed_at: saved.closed_at,
        close_reason: 'auto',
        closed_by_system: true,
        expected_balance_cash: saved.expected_balance_cash,
        expected_balance_card: saved.expected_balance_card,
        discrepancy_cash: null,
        discrepancy_card: null,
      },
      user_id: null,
      metadata: {
        description: input.missed
          ? 'Smena tizim tomonidan avtomatik yopildi (yopish vaqtida server ishlamagan — kechikib)'
          : 'Smena tizim tomonidan avtomatik yopildi',
        label: autoClosedLabel(saved.closed_at),
        slot: input.slot_key,
        ...(input.missed
          ? {
              missed_slot: true,
              late_by_min: Math.max(
                0,
                Math.round(
                  (new Date(saved.closed_at ?? Date.now()).getTime() -
                    input.slot_at.getTime()) /
                    60_000,
                ),
              ),
            }
          : {}),
        opened_by: saved.opened_by,
        cashbox_user_id: saved.cashbox_user_id,
        ...(accounts ? { accounts } : {}),
      },
    });
    this.shiftReports?.deliverSoon(String(saved.id));
    return { closed: true, reason: 'auto_closed', shift_id: shiftId };
  }

  /**
   * «Kun tartibi» (2026-11-11) — jadval sloti kelganda kassada OCHIQ smena
   * bo'lmasa, tizim uni o'zi ochadi (`opened_by = NULL`,
   * `opened_by_system = true`, migratsiya 216).
   *
   * Kafolatlar (bitta tranzaksiya):
   *  - kassa qatori FOR UPDATE — `openShift` bilan bir xil «bitta kassa —
   *    bitta ochiq smena» qulfi (kassir shu lahzada ochsa — ikkinchisi ko'radi);
   *  - `auto_open:<kassa>:<slot>` kaliti (PRIMARY KEY) — bir nechta finance
   *    replikasi slotni bir marta bajaradi;
   *  - ochilish qoldig'i — kassaning JONLI qoldig'i (`openShift` kabi);
   *  - realtime `finance.shift.auto_opened` — outbox, shu tranzaksiyada.
   * Pul harakati YO'Q.
   */
  async autoOpenShift(input: {
    cashbox_user_id: string;
    slot_key: string;
    slot_at: Date;
    /** Slot server ishlamagan payt o'tkazib yuborilgan — kechikib ochilmoqda. */
    missed?: boolean;
  }): Promise<{ opened: boolean; reason: string; shift_id: string | null }> {
    const cashboxUserId = String(input.cashbox_user_id);
    this.assertBigIntId(cashboxUserId, 'cashbox_user_id');
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let saved: Shift | null = null;
    try {
      const manager = queryRunner.manager;
      const cashbox = await manager.findOne(Cashbox, {
        where: {
          user_id: cashboxUserId,
          cashbox_type: FinanceServiceService.shiftCashboxType(cashboxUserId),
          isDeleted: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!cashbox) {
        await queryRunner.rollbackTransaction();
        return { opened: false, reason: 'no_cashbox', shift_id: null };
      }
      const open = await this.findOpenShiftForCashbox(manager, cashboxUserId);
      if (open) {
        await queryRunner.rollbackTransaction();
        return {
          opened: false,
          reason: 'already_open',
          shift_id: String(open.id),
        };
      }
      const claim = await manager
        .createQueryBuilder()
        .insert()
        .into(ShiftScheduleClaim)
        .values({
          key: autoOpenClaimKey(cashboxUserId, input.slot_key),
          shift_id: null,
          kind: 'auto_open',
          slot: input.slot_key,
        })
        .orIgnore()
        .returning(['key'])
        .execute();
      if (!Array.isArray(claim.raw) || !claim.raw.length) {
        await queryRunner.rollbackTransaction();
        return { opened: false, reason: 'claimed', shift_id: null };
      }
      const shift = manager.create(Shift, {
        opened_by: null,
        opened_by_system: true,
        opened_at: new Date(),
        status: ShiftStatus.OPEN,
        // 63HO6cBU (N5) — filial smenasi bitta jami bilan (openShift kabi).
        ...(FinanceServiceService.shiftCashboxType(cashboxUserId) ===
        Cashbox_type.BRANCH
          ? {
              opening_balance_cash: FinanceServiceService.roundMoney(
                Number(cashbox.balance_cash ?? 0) +
                  Number(cashbox.balance_card ?? 0),
              ),
              opening_balance_card: 0,
            }
          : {
              opening_balance_cash: Number(cashbox.balance_cash ?? 0),
              opening_balance_card: Number(cashbox.balance_card ?? 0),
            }),
        comment: null,
        cashbox_user_id: cashboxUserId,
      });
      saved = await manager.save(shift);
      await manager.update(
        ShiftScheduleClaim,
        { key: autoOpenClaimKey(cashboxUserId, input.slot_key) },
        { shift_id: String(saved.id) },
      );
      await this.financeRealtime?.shiftAutoOpened(saved, manager);
      await queryRunner.commitTransaction();
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      throw error;
    } finally {
      await queryRunner.release();
    }

    await this.activityLog.log({
      entity_type: 'Shift',
      entity_id: saved.id,
      action: 'finance.shift_auto_opened',
      new_value: {
        status: saved.status,
        opened_at: saved.opened_at,
        opened_by_system: true,
        opening_balance_cash: saved.opening_balance_cash,
        opening_balance_card: saved.opening_balance_card,
      },
      user_id: null,
      metadata: {
        description: input.missed
          ? 'Smena tizim tomonidan avtomatik ochildi (ochish vaqtida server ishlamagan — kechikib)'
          : 'Smena tizim tomonidan avtomatik ochildi',
        label: autoOpenedLabel(saved.opened_at),
        slot: input.slot_key,
        ...(input.missed
          ? {
              missed_slot: true,
              late_by_min: Math.max(
                0,
                Math.round(
                  (new Date(saved.opened_at).getTime() -
                    input.slot_at.getTime()) /
                    60_000,
                ),
              ),
            }
          : {}),
        cashbox_user_id: cashboxUserId,
      },
    });
    return {
      opened: true,
      reason: 'auto_opened',
      shift_id: String(saved.id),
    };
  }

  /**
   * (y8Tqm9Ap) Smenani yopish HISOBI — qo'lda (`closeShift`) va avtomatik
   * (`autoCloseShift`) yopishda AYNAN bir xil: oyna `opened_at → closeTime`,
   * faqat smena kassasi bo'yicha kirim/chiqim, konvertatsiya, kutilgan qoldiq
   * va farq (`counted` NULL — farq NULL). Smena qatori chaqiruvchida
   * FOR UPDATE bilan qulflangan bo'lishi SHART. Pul harakati YO'Q — faqat
   * smena qatoriga yig'indilar yoziladi.
   */
  private async fillShiftCloseTotals(
    manager: EntityManager,
    shift: Shift,
    closeTime: Date,
    countedCash: number | null,
    countedCard: number | null,
  ): Promise<void> {
    /**
     * ⚠️ SMENA YIG'INDISI FAQAT O'Z KASSASI BO'YICHA (audit M7).
     *
     * Ilgari bu yerda oraliqdagi BARCHA `cashbox_history` qatorlari
     * yuklanardi — kassa filtri ham, `is_deleted` filtri ham yo'q edi.
     * Ya'ni bitta operator smenasining "kirim/chiqim" raqami butun
     * kompaniyaning (barcha kuryer, market, filial va MAIN kassalari)
     * yig'indisi bo'lardi. Natijada sanab topshirilgan naqdni tizim
     * raqami bilan solishtirib bo'lmasdi — kassadagi kamomadni
     * aniqlaydigan yagona nazorat ishlamasdi. Yon ta'siri: uzoq turgan
     * smena yuz minglab qatorni xotiraga yuklardi.
     *
     * Endi yig'indi SQL'da, faqat smenaga biriktirilgan kassa bo'yicha
     * olinadi (sukut — markaziy MAIN kassa). (QTCUUgjA) Kassa TURI ham
     * filtrlanadi: filial id si bir xil raqamli kuryer/market user_id si
     * bilan to'qnashib, begona kassa harakatlari filial smenasiga
     * qo'shilmasin.
     */
    const shiftCashboxUserId = String(
      shift.cashbox_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
    );
    const totalsRows = await manager
      .createQueryBuilder(CashboxHistory, 'h')
      .innerJoin(Cashbox, 'cb', 'cb.id = h.cashbox_id')
      .select('h.operation_type', 'operation_type')
      .addSelect('h.payment_method', 'payment_method')
      .addSelect('COALESCE(SUM(h.amount), 0)', 'total')
      .where('h.isDeleted = :active', { active: false })
      .andWhere('cb.isDeleted = :active', { active: false })
      .andWhere('cb.user_id = :ownerId', { ownerId: shiftCashboxUserId })
      .andWhere('cb.cashbox_type = :cbType', {
        cbType: FinanceServiceService.shiftCashboxType(shiftCashboxUserId),
      })
      .andWhere('h.createdAt BETWEEN :from AND :to', {
        from: shift.opened_at,
        to: closeTime,
      })
      .groupBy('h.operation_type')
      .addGroupBy('h.payment_method')
      .getRawMany<{
        operation_type: string;
        payment_method: string | null;
        total: string;
      }>();

    let totalIncomeCash = 0;
    let totalIncomeCard = 0;
    let totalExpenseCash = 0;
    let totalExpenseCard = 0;

    for (const row of totalsRows) {
      const total = Number(row.total) || 0;
      // Eski xatti-harakat bilan bir xil: CASH bo'lmagani — karta.
      const isCash = row.payment_method === PaymentMethod.CASH;
      if (row.operation_type === Operation_type.INCOME) {
        if (isCash) totalIncomeCash += total;
        else totalIncomeCard += total;
      } else if (row.operation_type === Operation_type.EXPENSE) {
        if (isCash) totalExpenseCash += total;
        else totalExpenseCard += total;
      }
    }

    /**
     * 3PE0B03q — MAIN kassada karta↔naqd KONVERTATSIYA (kirim/chiqim
     * emas, `cashbox_history` da yo'q) naqd/karta ajratmasini o'zgartiradi:
     * kutilgan qoldiqqa qo'shilmasa har konvertatsiya soxta kamomad /
     * ortiqcha bo'lib chiqardi (BeePost buni `netConversion` deb alohida
     * ko'rsatadi). Kartalararo o'tkazma `balance_card` ni o'zgartirmaydi.
     */
    // Zv3MLn0a — filial kassalarida ham kartalar (konvertatsiya) bor:
    // smena kassasining turi bo'yicha (MAIN yoki filial).
    let cardToCash = 0;
    let cashToCard = 0;
    {
      const conversionRows = await manager
        .createQueryBuilder(CashboxCardMovement, 'm')
        .innerJoin(Cashbox, 'cb', 'cb.id = m.cashbox_id')
        .select('m.type', 'type')
        .addSelect('COALESCE(SUM(m.amount), 0)', 'total')
        .where('m.is_deleted = false')
        .andWhere('cb.user_id = :ownerId', { ownerId: shiftCashboxUserId })
        .andWhere('cb.cashbox_type = :mainType', {
          mainType: FinanceServiceService.shiftCashboxType(shiftCashboxUserId),
        })
        .andWhere('m.type IN (:...conversionTypes)', {
          conversionTypes: [
            CardMovementType.CARD_TO_CASH,
            CardMovementType.CASH_TO_CARD,
          ],
        })
        .andWhere('m.createdAt BETWEEN :from AND :to', {
          from: shift.opened_at,
          to: closeTime,
        })
        .groupBy('m.type')
        .getRawMany<{ type?: string; total?: string }>();
      for (const row of conversionRows ?? []) {
        const total = Number(row?.total) || 0;
        if (row?.type === CardMovementType.CARD_TO_CASH) {
          cardToCash += total;
        } else if (row?.type === CardMovementType.CASH_TO_CARD) {
          cashToCard += total;
        }
      }
    }

    /**
     * (QTCUUgjA) Kamomad hisobi:
     *   expected    = opening_balance + total_income − total_expense
     *                 (+ naqd↔karta konvertatsiyasi, 3PE0B03q)
     *   discrepancy = closing_balance (sanab topshirilgan) − expected
     * Manfiy — kamomad, musbat — ortiqcha. Sanalgan summa yuborilmasa
     * discrepancy NULL: "sanalmadi" holati soxta kamomad bo'lib
     * ko'rinmasin (closing_balance avvalgidek 0 yoziladi).
     */
    const round = (value: number) => FinanceServiceService.roundMoney(value);

    /**
     * 63HO6cBU (P0) — FILIAL smenasi bitta jami bilan: kassa naqd/kartaga
     * ajralmaydi, shuning uchun kutilgan qoldiq = ochilishdagi JAMI (naqd +
     * eski karta surati) + barcha kirim − barcha chiqim; sanalgan summa —
     * bitta «Sanalgan summa» (eski FE karta maydonini yuborsa — jamiga
     * qo'shiladi). Karta maydonlari 0, karta tafovuti NULL.
     */
    if (
      FinanceServiceService.shiftCashboxType(shiftCashboxUserId) ===
      Cashbox_type.BRANCH
    ) {
      const incomeAll = totalIncomeCash + totalIncomeCard;
      const expenseAll = totalExpenseCash + totalExpenseCard;
      const expectedTotal = round(
        Number(shift.opening_balance_cash ?? 0) +
          Number(shift.opening_balance_card ?? 0) +
          incomeAll -
          expenseAll,
      );
      const countedTotal =
        countedCash == null && countedCard == null
          ? null
          : round(Number(countedCash ?? 0) + Number(countedCard ?? 0));
      shift.closed_at = closeTime;
      shift.status = ShiftStatus.CLOSED;
      shift.total_income_cash = round(incomeAll);
      shift.total_income_card = 0;
      shift.total_expense_cash = round(expenseAll);
      shift.total_expense_card = 0;
      shift.closing_balance_cash = countedTotal ?? 0;
      shift.closing_balance_card = 0;
      shift.expected_balance_cash = expectedTotal;
      shift.expected_balance_card = 0;
      shift.discrepancy_cash =
        countedTotal == null ? null : round(countedTotal - expectedTotal);
      shift.discrepancy_card = null;
      return;
    }

    const expectedCash = round(
      Number(shift.opening_balance_cash ?? 0) +
        totalIncomeCash -
        totalExpenseCash +
        cardToCash -
        cashToCard,
    );
    const expectedCard = round(
      Number(shift.opening_balance_card ?? 0) +
        totalIncomeCard -
        totalExpenseCard -
        cardToCash +
        cashToCard,
    );

    shift.closed_at = closeTime;
    shift.status = ShiftStatus.CLOSED;
    shift.total_income_cash = round(totalIncomeCash);
    shift.total_income_card = round(totalIncomeCard);
    shift.total_expense_cash = round(totalExpenseCash);
    shift.total_expense_card = round(totalExpenseCard);
    shift.closing_balance_cash = countedCash ?? 0;
    shift.closing_balance_card = countedCard ?? 0;
    shift.expected_balance_cash = expectedCash;
    shift.expected_balance_card = expectedCard;
    shift.discrepancy_cash =
      countedCash == null ? null : round(countedCash - expectedCash);
    shift.discrepancy_card =
      countedCard == null ? null : round(countedCard - expectedCard);
  }

  /**
   * (kiZgTybn) `GET finance/shift/:id/report` — naqd + kartalar bo'yicha
   * natijalar (AI holati, rasm kaliti — gateway imzolangan havolaga
   * aylantiradi) va operatsiyalar xulosasi. `cashbox_user_id` — doira
   * (menejer — o'z filiali, registrator — MAIN): boshqa kassa smenasi 404.
   * Ochiq smenada oyna `opened_at → hozir`.
   */
  async getShiftReport(input: {
    shift_id?: string | number;
    cashbox_user_id?: string | number;
  }) {
    try {
      const shiftId = String(input?.shift_id ?? '').trim();
      this.assertBigIntId(shiftId, 'shift_id');
      const rawScope = String(input?.cashbox_user_id ?? '').trim();
      const scope = rawScope !== '' ? rawScope : null;
      if (scope) this.assertBigIntId(scope, 'cashbox_user_id');
      const shift = await this.shiftRepo.findOne({
        where: { id: shiftId, isDeleted: false },
      });
      const cashboxUserId = String(
        shift?.cashbox_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
      );
      if (!shift || (scope && scope !== cashboxUserId)) {
        throw new NotFoundException('Smena topilmadi');
      }
      const to = shift.closed_at ?? new Date();
      const operations = await this.dataSource.manager
        .createQueryBuilder(CashboxHistory, 'h')
        .innerJoin(Cashbox, 'cb', 'cb.id = h.cashbox_id')
        .select('h.operation_type', 'operation_type')
        .addSelect('h.payment_method', 'payment_method')
        .addSelect('COUNT(*)', 'count')
        .addSelect('COALESCE(SUM(h.amount), 0)', 'total')
        .where('h.isDeleted = :active', { active: false })
        .andWhere('cb.isDeleted = :active', { active: false })
        .andWhere('cb.user_id = :ownerId', { ownerId: cashboxUserId })
        .andWhere('cb.cashbox_type = :cbType', {
          cbType: FinanceServiceService.shiftCashboxType(cashboxUserId),
        })
        .andWhere('h.createdAt BETWEEN :from AND :to', {
          from: shift.opened_at,
          to,
        })
        .groupBy('h.operation_type')
        .addGroupBy('h.payment_method')
        .getRawMany<{
          operation_type: string;
          payment_method: string | null;
          count: string;
          total: string;
        }>();
      const [named] = await this.withShiftUserNames([shift]);
      const isBranchShift =
        FinanceServiceService.shiftCashboxType(cashboxUserId) ===
        Cashbox_type.BRANCH;
      // BE-B: qatorlarda `photo_status`, `late_upload_deadline`,
      // `late_uploaded`, `can_upload_late` (avto-yopilgan MAIN smenasi).
      const accounts = this.shiftAccountChecks
        ? await this.shiftAccountChecks.listForShift(shiftId, shift)
        : [];
      // (y8Tqm9Ap) Yopilish turi; eski (167 dan oldingi) yopilgan smena — manual.
      const closeReason =
        shift.status === ShiftStatus.CLOSED
          ? (shift.close_reason ?? 'manual')
          : null;
      return this.successRes(
        {
          shift: named,
          close_reason: closeReason,
          closed_by_system: Boolean(shift.closed_by_system),
          // Sariq banner: «Avtomatik yopildi — HH:MM, kassir yopmagan».
          auto_close:
            closeReason === 'auto'
              ? {
                  closed_at: shift.closed_at,
                  label: autoClosedLabel(shift.closed_at),
                }
              : null,
          // (gWI4gYkw) Hisobot yuborish holati + «Hisobot kimlarga yuborildi».
          report: {
            status: shift.report_status ?? null,
            round: shift.report_round ?? 0,
            file_key: shift.report_file_key ?? null,
            file_format: shift.report_file_format ?? null,
          },
          deliveries: this.shiftReports
            ? await this.shiftReports
                .listDeliveries(shiftId)
                .catch((error: unknown) => {
                  this.logger.warn(
                    `smena #${shiftId} yetkazish ro'yxati: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  );
                  return [];
                })
            : [],
          cashbox_user_id: cashboxUserId,
          cashbox_type:
            cashboxUserId === FinanceServiceService.MAIN_CASHBOX_USER_ID
              ? 'main'
              : 'branch',
          cash: {
            opening_balance: shift.opening_balance_cash,
            total_income: shift.total_income_cash,
            total_expense: shift.total_expense_cash,
            expected_balance: shift.expected_balance_cash,
            closing_balance: shift.closing_balance_cash,
            discrepancy: shift.discrepancy_cash,
          },
          // 63HO6cBU — filial smenasi bitta jami: karta bloki yo'q.
          card: isBranchShift
            ? null
            : {
                opening_balance: shift.opening_balance_card,
                total_income: shift.total_income_card,
                total_expense: shift.total_expense_card,
                expected_balance: shift.expected_balance_card,
                closing_balance: shift.closing_balance_card,
                discrepancy: shift.discrepancy_card,
              },
          accounts,
          accounts_summary: this.shiftAccountChecks
            ? this.shiftAccountChecks.summarize(accounts)
            : null,
          // 63HO6cBU (ega qarori, Q2): usul menejerga ham ko'rinadi — filial
          // smenasida ham kirim/chiqim usul bo'yicha (jami bitta, karta yo'q).
          operations: operations.map((row) => ({
            operation_type: row.operation_type,
            payment_method: row.payment_method,
            count: Number(row.count) || 0,
            total: FinanceServiceService.roundMoney(Number(row.total) || 0),
          })),
          operations_window: { from: shift.opened_at, to },
        },
        200,
        'Shift report',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async findAllShifts(dto: FindShiftsDto) {
    try {
      const page = dto.page && dto.page > 0 ? dto.page : 1;
      const limit = dto.limit && dto.limit > 0 ? dto.limit : 20;

      const where: FindOptionsWhere<Shift> = {};

      if (dto.opened_by) {
        this.assertBigIntId(dto.opened_by, 'opened_by');
        where.opened_by = dto.opened_by;
      }
      if (dto.status) {
        where.status = dto.status;
      }
      // (8OYPuz7J, ega S3) Kassa bo'yicha: '0' — MAIN, aks holda filial ID si.
      // Ilgari frontend MAIN smenasini 20 talik sahifadan klientda qidirardi.
      if (dto.cashbox_user_id != null && String(dto.cashbox_user_id) !== '') {
        this.assertBigIntId(String(dto.cashbox_user_id), 'cashbox_user_id');
        where.cashbox_user_id = String(dto.cashbox_user_id);
      }

      // F7PWp6cK — Toshkent kuni (SqVMuhKo), boshqa moliya ro'yxatlari bilan
      // AYNI qoida: 'YYYY-MM-DD' — butun Toshkent kuni, ikki chet ham kiradi
      // (00:00:00.000 … 23:59:59.999 +05:00). Ilgari `new Date('YYYY-MM-DD')`
      // UTC yarim tuni (= Toshkent 05:00) edi: oyna [from 05:00, to 05:00)
      // bo'lib, `to` kuni amalda tushib qolar, bitta kun so'rovi ~0 qaytarardi.
      // To'liq ISO qiymat o'zgarishsiz (aniq lahza); yaroqsiz — avvalgidek 400.
      const { start: from, end: to } = this.parseDateRange(
        dto.from_date,
        dto.to_date,
      );
      if (from && to) {
        where.opened_at = Between(from, to);
      } else if (from) {
        where.opened_at = MoreThanOrEqual(from);
      } else if (to) {
        where.opened_at = LessThanOrEqual(to);
      }

      // (8OYPuz7J) Saralash oq ro'yxati: opened_at (sukut) | closed_at.
      // closed_at bo'yicha ochiq smenalar (NULL) har doim oxirida.
      const sortBy = dto.sort_by === 'closed_at' ? 'closed_at' : 'opened_at';
      const sortDir = dto.sort_dir === 'asc' ? 'ASC' : 'DESC';
      const order: FindOptionsOrder<Shift> =
        sortBy === 'closed_at'
          ? { closed_at: { direction: sortDir, nulls: 'LAST' }, id: sortDir }
          : { opened_at: sortDir, id: sortDir };

      const [rows, total] = await this.shiftRepo.findAndCount({
        where,
        order,
        skip: (page - 1) * limit,
        take: limit,
      });
      const items = await this.withShiftUserNames(rows);

      return this.successRes(
        {
          items,
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
          },
        },
        200,
        'Shifts list',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * (2026-12-07) Eski `finance.salary.create` / `finance.salary.update` olib
   * tashlandi: ular orqali admin xodim hisobini (`have_to_pay`) istalgan
   * qiymatga qo'ya olardi va hech qayerda tarix qolmasdi. Endi hisobni faqat
   * `SalaryService` yozadi (oylik hisoblash, to'lov, qaytarish, superadmin
   * tuzatishi — har biri `salary_entries` daftarida).
   *
   * Quyidagi uchtasi — `SalaryService` uchun ichki ko'priklar (kassa
   * tranzaksiyasidagi filial → HQ advance va bank to'lovi daftar yozuvi).
   */
  enqueueSalaryBranchAdvanceInTx(
    manager: EntityManager,
    branchId: string,
    amount: number,
    requesterId: string | null,
    token: string,
  ): Promise<Record<string, unknown>> {
    return this.enqueueSettlementAdvance(
      manager,
      'branch_to_hq',
      branchId,
      amount,
      requesterId,
      token,
    );
  }

  publishSettlementAdvanceNow(payload: Record<string, unknown>): Promise<void> {
    return this.tryPublishAdvanceNow(payload);
  }

  appendSalaryLedgerInTx(
    manager: EntityManager,
    input: {
      amount: number;
      dedup_key: string;
      related_user_id: string;
      comment: string | null;
      created_by: string | null;
    },
  ): Promise<FinancialBalanceHistory> {
    return this.appendFinancialBalanceInTx(manager, {
      ...input,
      source_type: FinancialSource_type.SALARY,
      expense_category: ExpenseCategory.SALARY,
    });
  }

  async findSalaryByUser(data: FindSalaryByUserDto) {
    try {
      this.assertBigIntId(data.user_id, 'user_id');

      const salary = await this.salaryRepo.findOne({
        where: { user_id: data.user_id },
      });

      if (!salary) {
        throw new NotFoundException(
          'Bu foydalanuvchi uchun maosh yozuvi topilmadi',
        );
      }

      return this.successRes(salary, 200, 'Salary found');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async getMainCashbox(filters?: {
    fromDate?: string;
    toDate?: string;
    sourceTypes?: string;
    source_types?: string;
    include_receipts?: boolean;
  }) {
    try {
      const mainCashbox = await this.ensureMainCashbox();
      const { start, end } = this.parseDateRange(
        filters?.fromDate,
        filters?.toDate,
      );
      const where: FindOptionsWhere<CashboxHistory> = {
        cashbox_id: mainCashbox.id,
        isDeleted: false,
      };
      if (start && end) where.createdAt = Between(start, end);
      else if (start) where.createdAt = MoreThanOrEqual(start);
      else if (end) where.createdAt = LessThanOrEqual(end);
      const sourceTypes = this.parseSourceTypes(
        filters?.sourceTypes ?? filters?.source_types,
      );
      if (sourceTypes?.length) {
        where.source_type = In(sourceTypes);
      }

      const rows = await this.historyRepo.find({
        where,
        order: { createdAt: 'DESC' },
      });
      const passThrough = await this.passThroughOf(rows);
      const { income, outcome } = this.calcIncomeOutcome(rows, passThrough);
      const cashboxHistory = markPassThrough(
        await this.withCorrections(
          rows,
          filters?.include_receipts === true ? 'brief' : 'none',
        ),
        passThrough,
      );
      return this.successRes(
        { cashbox: mainCashbox, cashboxHistory, income, outcome },
        200,
        'Main cashbox details',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async getCashboxByUserId(data: {
    id: string;
    fromDate?: string;
    toDate?: string;
    cashbox_type?: Cashbox_type;
    history_source_type?: Source_type;
    history_source_types?: string;
    sourceTypes?: string;
    source_types?: string;
    /** T3 — faqat gateway menejer/SA yo'lida (`my-cashbox` — hech qachon). */
    include_receipts?: boolean;
  }) {
    try {
      this.assertBigIntId(data.id, 'id');
      const where: FindOptionsWhere<Cashbox> = {
        user_id: data.id,
        isDeleted: false,
      };
      // This is a USER-scoped lookup (id = user_id). A BRANCH cashbox is keyed
      // by branch_id, so when a market's user_id numerically collides with a
      // branch_id, an untyped lookup could return the wrong (branch) cashbox.
      // A user's "main" cashbox is never a branch cashbox — exclude BRANCH when
      // no explicit type is requested. (Every branch caller passes BRANCH
      // explicitly.) (Live-E2E fix.)
      if (data.cashbox_type) where.cashbox_type = data.cashbox_type;
      else where.cashbox_type = Not(Cashbox_type.BRANCH);

      const cashbox = await this.cashboxRepo.findOne({
        where,
        order: { createdAt: 'DESC' },
      });
      if (!cashbox) throw new NotFoundException('Kassa topilmadi');

      const { start, end } = this.parseDateRange(data.fromDate, data.toDate);
      const historyWhere: FindOptionsWhere<CashboxHistory> = {
        cashbox_id: cashbox.id,
        isDeleted: false,
      };
      if (data.history_source_type) {
        historyWhere.source_type = data.history_source_type;
      }
      const historySourceTypes = this.parseSourceTypes(
        data.history_source_types ?? data.sourceTypes ?? data.source_types,
      );
      if (historySourceTypes?.length) {
        historyWhere.source_type = In(historySourceTypes);
      }
      if (start && end) historyWhere.createdAt = Between(start, end);
      else if (start) historyWhere.createdAt = MoreThanOrEqual(start);
      else if (end) historyWhere.createdAt = LessThanOrEqual(end);

      const rawHistory = await this.historyRepo.find({
        where: historyWhere,
        order: { createdAt: 'DESC' },
      });
      // (2026-11-26) O'tkazma izi — jamilarga kirmaydi, qatorda belgi.
      const passThrough = await this.passThroughOf(rawHistory);
      const { income, outcome } = this.calcIncomeOutcome(
        rawHistory,
        passThrough,
      );
      // 63HO6cBU — qatorlarda `cashbox` relation yo'q: kassa turi bo'yicha.
      const ackedHistory = await this.withBranchLegs(
        cashbox.cashbox_type === Cashbox_type.FOR_COURIER
          ? await this.withPaymentAcks(rawHistory)
          : rawHistory,
        cashbox.cashbox_type,
        String(cashbox.user_id),
      );

      /**
       * (vf4513Zn) my-cashbox / kassa sahifasi tarixida KONTRAGENT ismi:
       * `source_user` (COURIER_PAYMENT / MARKET_PAYMENT — masalan menejer
       * filial kassasidagi «Kuryerdan filialga o'tkazma» qatorida kuryer),
       * `created_by_user` va kassa EGASI `cashbox.user` — faqat kuryer/market
       * kassasida (CODE-08: BRANCH/MAIN `user_id` si odam emas — null).
       * Identity javob bermasa — null (tarix baribir qaytadi). Hammasi faqat
       * `{id, name, role, phone_number}` (loadUsersByIds) — to'liq yozuv
       * kuryerga market tarifini, marketga kuryer maoshini sizdirardi.
       */
      const ownerIsUser =
        cashbox.cashbox_type === Cashbox_type.FOR_COURIER ||
        cashbox.cashbox_type === Cashbox_type.FOR_MARKET;
      const [cashboxHistory, owners] = await Promise.all([
        this.enrichHistoryWithUsers(ackedHistory, { courierAck: false }).then(
          (rows) =>
            this.withCorrections(
              rows,
              // Kuryer / market kassasida chek hech qachon (fail closed).
              data.include_receipts === true && !ownerIsUser ? 'brief' : 'none',
            ),
        ),
        ownerIsUser
          ? this.loadUsersByIds([String(cashbox.user_id)])
          : Promise.resolve(new Map<string, PublicUserSummary | null>()),
      ]);
      const cashboxWithOwner = {
        ...cashbox,
        user: owners.get(String(cashbox.user_id)) ?? null,
      };

      return this.successRes(
        {
          cashbox: cashboxWithOwner,
          cashboxHistory: markPassThrough(cashboxHistory, passThrough),
          income,
          outcome,
        },
        200,
        'Cashbox details',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * (2crjWf7v) Kuryer kassasi tarixida pul topshirish qatorlariga kuryerning
   * bot kvitansiyasiga javobi: `payment_ack` = `confirmed` | `disputed` |
   * `null` (javob yo'q). Kvitansiya `payment_id` = shu qatorning id'si.
   * Faqat ko'rsatish uchun — xato bo'lsa tarix javobsiz qaytadi.
   */
  private async withPaymentAcks(
    history: CashboxHistory[],
    isCourierRow: (row: CashboxHistory) => boolean = () => true,
  ): Promise<Array<CashboxHistory & { payment_ack?: string | null }>> {
    const isAckRow = (row: CashboxHistory) =>
      row.source_type === Source_type.COURIER_PAYMENT && isCourierRow(row);
    const ids = history.filter(isAckRow).map((row) => String(row.id));
    if (!ids.length) return history;
    try {
      const rows: Array<{ payment_id: string; ack: string }> =
        await this.historyRepo.query(
          `SELECT "payment_id"::text AS payment_id, "ack"
             FROM "finance_schema"."courier_payment_acks"
            WHERE "payment_id" = ANY($1::bigint[])`,
          [ids],
        );
      const acks = new Map(rows.map((row) => [row.payment_id, row.ack]));
      return history.map((row) =>
        isAckRow(row)
          ? { ...row, payment_ack: acks.get(String(row.id)) ?? null }
          : row,
      );
    } catch (error) {
      this.logger.warn(
        `kvitansiya javoblari olinmadi: ${error instanceof Error ? error.message : String(error)}`,
      );
      return history;
    }
  }

  async myCashbox(data: {
    user_id: string;
    branch_id?: string | null;
    roles?: string[];
    cashbox_type?: Cashbox_type;
    fromDate?: string;
    toDate?: string;
    sourceTypes?: string;
    source_types?: string;
  }) {
    try {
      this.assertBigIntId(data.user_id, 'user_id');
      const roles = (data.roles ?? []).map((r) => r.toLowerCase());
      const isManager =
        roles.includes('manager') &&
        !roles.includes('superadmin') &&
        !roles.includes('admin');
      const cashboxType =
        data.cashbox_type ??
        (roles.includes('market')
          ? Cashbox_type.FOR_MARKET
          : isManager
            ? Cashbox_type.BRANCH
            : Cashbox_type.FOR_COURIER);
      const targetUserId =
        cashboxType === Cashbox_type.BRANCH
          ? String(data.branch_id ?? '').trim()
          : data.user_id;
      if (cashboxType === Cashbox_type.BRANCH && !targetUserId) {
        throw new BadRequestException('Manager uchun branch_id majburiy');
      }
      let cashbox = await this.cashboxRepo.findOne({
        where: {
          user_id: targetUserId,
          cashbox_type: cashboxType,
          isDeleted: false,
        },
        order: { createdAt: 'DESC' },
      });

      if (!cashbox) {
        const created = this.cashboxRepo.create({
          user_id: targetUserId,
          cashbox_type: cashboxType,
          balance: 0,
          balance_cash: 0,
          balance_card: 0,
        });
        cashbox = await this.cashboxRepo.save(created);
      }

      return this.getCashboxByUserId({
        id: targetUserId,
        cashbox_type: cashboxType,
        history_source_types: data.sourceTypes ?? data.source_types,
        fromDate: data.fromDate,
        toDate: data.toDate,
      });
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async spendMoney(data: {
    user_id: string;
    amount: number;
    type?: PaymentMethod;
    comment?: string;
    cashbox_type?: Cashbox_type;
    created_by?: string;
    dedup_epoch?: string;
    /** 3PE0B03q / Zv3MLn0a — MAIN yoki filial, `type=click`: qaysi kartadan. */
    card_id?: string;
    /**
     * Elchi Pochta №1 — kassa xarajati kategoriyasi (RMQ darajasida
     * ixtiyoriy: investor foyda to'lovi kabi ichki chiqimlar kategoriyasiz;
     * HTTP `PATCH /finance/cashbox/spend` DTO'sida 2026-10-22 dan MAJBURIY).
     * Berilsa mavjud va o'chirilmagan bo'lishi shart (aks holda 400); tarix
     * qatoriga id + nom snapshot'i yoziladi.
     */
    expense_category_id?: string;
    /**
     * IgR4FVsR — `true` bo'lsa chiqim P&L daftariga ham (−amount,
     * MANUAL_EXPENSE) AYNI tranzaksiyada yoziladi. Faqat gateway'ning qo'lda
     * chiqim marshruti yuboradi; investor to'lovi (o'zi FBH yozadi) va boshqa
     * tizim chaqiruvchilari yubormaydi — ikki marta yozilmaydi.
     */
    financial_ledger?: boolean;
    /**
     * T3 — faqat gateway'ning qo'lda chiqimi: `{ kind: 'manual_expense' }`.
     * BE-C — chek faqat `type=click` da (naqd + `receipt_id` → 400).
     */
    receipt_policy?: { kind?: unknown };
    receipt_id?: unknown;
  }) {
    try {
      const targetCashboxType = data.cashbox_type ?? Cashbox_type.MAIN;
      // 63HO6cBU (P0, PR-B) — filialda «Kassadan xarajat» / «Kassani
      // to'ldirish» YO'Q: filial kassasi faqat kuryer tushumi va HQ'ga
      // topshirish bilan yuradi (barcha ichki chaqiruvchilar — MAIN).
      if (targetCashboxType === Cashbox_type.BRANCH) {
        throw new BadRequestException(BRANCH_MANUAL_EXPENSE_MESSAGE);
      }
      const targetUserId =
        targetCashboxType === Cashbox_type.MAIN
          ? FinanceServiceService.MAIN_CASHBOX_USER_ID
          : data.user_id;
      const receiptRequest = this.receiptRequest(data, 'manual_expense');
      // IgR4FVsR — P&L yozuvi faqat gateway'ning qo'lda marshrutidan.
      const ledger =
        data.financial_ledger === true
          ? {
              amount: -Number(data.amount),
              source_type: FinancialSource_type.MANUAL_EXPENSE,
              comment: data.comment ?? null,
            }
          : undefined;
      const update = await this.updateBalanceWithLedger(
        ledger,
        {
          user_id: targetUserId,
          amount: data.amount,
          operation_type: Operation_type.EXPENSE,
          source_type: Source_type.MANUAL_EXPENSE,
          payment_method: data.type ?? PaymentMethod.CASH,
          comment: data.comment,
          created_by: data.created_by ?? data.user_id,
          cashbox_type: targetCashboxType,
          // (i75GDixP) Qo'lda chiqim — manfiyga hech qachon ruxsat yo'q.
          allow_negative: false,
          // Idempotency for a manual expense is keyed on the gateway's dedup_epoch
          // token ONLY. source_id stays NULL — it is a bigint column and the token
          // is a free-form hex/idempotency-key string, so writing it there throws.
          // updateBalance's pre-check dedupes on the token (serialised by the
          // cashbox row lock). Absent token → no dedup (prior behaviour).
          dedup_epoch: data.dedup_epoch,
          // (QTCUUgjA) qo'lda operatsiya — kassada ochiq smena talab qilinadi.
          require_open_shift: true,
          // 3PE0B03q / Zv3MLn0a — karta (MAIN / filial + click; aks holda 400).
          ...(data.card_id ? { card_id: String(data.card_id) } : {}),
          // Elchi Pochta №1 — xarajat kategoriyasi (updateBalance tekshiradi).
          ...(data.expense_category_id
            ? { expense_category_id: String(data.expense_category_id) }
            : {}),
        },
        receiptRequest,
      );
      if (update?.data?.idempotent) {
        // (TMgL1zvq) Takroriy so'rov pul ham, audit ham qayta yozmaydi.
        return this.successRes(
          update.data,
          200,
          "Kassa chiqimi allaqachon bajarilgan (takroriy so'rov)",
        );
      }
      const linkedReceipt = (
        update?.data as { receipt?: LinkedReceiptRef | null } | undefined
      )?.receipt;
      const savedHistory = (
        update?.data as
          | {
              history?: Pick<
                CashboxHistory,
                'expense_category_id' | 'expense_category_name'
              >;
            }
          | undefined
      )?.history;
      const expenseCategory = savedHistory?.expense_category_id
        ? {
            id: String(savedHistory.expense_category_id),
            name: savedHistory.expense_category_name ?? null,
          }
        : null;
      await this.activityLog.log({
        entity_type: 'Cashbox',
        entity_id: String(update?.data?.cashbox?.id ?? targetUserId),
        action: 'finance.manual_expense',
        new_value: {
          amount: Number(data.amount),
          payment_method: data.type,
          ...(expenseCategory ? { expense_category: expenseCategory } : {}),
        },
        user_id: data.user_id ? String(data.user_id) : null,
        metadata: {
          user_id: data.user_id,
          amount: Number(data.amount),
          cashbox_type: targetCashboxType,
          ...(expenseCategory
            ? { expense_category_id: expenseCategory.id }
            : {}),
          // T3 — biriktirilgan chek (rasm/PII yo'q, faqat ID).
          ...(linkedReceipt ? { receipt_id: linkedReceipt.id } : {}),
        },
        // 2WRzdWpZ: izoh (comment) gapga KIRMAYDI — erkin matn. Kategoriya
        // nomi — superadmin boshqaradigan ro'yxatdan (PII emas).
        description: ActivityDescribeUz.cashboxExpense(
          data.amount,
          targetCashboxType,
          data.type ?? PaymentMethod.CASH,
          expenseCategory?.name,
        ),
      });
      return this.successRes(update?.data ?? {}, 200, 'Manual expense created');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async fillTheCashbox(data: {
    user_id: string;
    amount: number;
    type?: PaymentMethod;
    comment?: string;
    cashbox_type?: Cashbox_type;
    created_by?: string;
    dedup_epoch?: string;
    /** 3PE0B03q / Zv3MLn0a — MAIN yoki filial, `type=click`: qaysi kartaga. */
    card_id?: string;
    /**
     * IgR4FVsR — `true` bo'lsa kirim P&L daftariga ham (+amount,
     * MANUAL_INCOME) AYNI tranzaksiyada yoziladi. Faqat gateway'ning qo'lda
     * kirim marshruti yuboradi; kargo remittance'i (debitor qarz yig'imi —
     * foyda sotuvda allaqachon yozilgan) yubormaydi.
     */
    financial_ledger?: boolean;
  }) {
    try {
      const targetCashboxType = data.cashbox_type ?? Cashbox_type.MAIN;
      // 63HO6cBU (P0, PR-B) — filialda «Kassadan xarajat» / «Kassani
      // to'ldirish» YO'Q: filial kassasi faqat kuryer tushumi va HQ'ga
      // topshirish bilan yuradi (barcha ichki chaqiruvchilar — MAIN).
      if (targetCashboxType === Cashbox_type.BRANCH) {
        throw new BadRequestException(BRANCH_MANUAL_INCOME_MESSAGE);
      }
      const targetUserId =
        targetCashboxType === Cashbox_type.MAIN
          ? FinanceServiceService.MAIN_CASHBOX_USER_ID
          : data.user_id;
      // IgR4FVsR — P&L yozuvi faqat gateway'ning qo'lda marshrutidan.
      const ledger =
        data.financial_ledger === true
          ? {
              amount: Number(data.amount),
              source_type: FinancialSource_type.MANUAL_INCOME,
              comment: data.comment ?? null,
            }
          : undefined;
      const update = await this.updateBalanceWithLedger(ledger, {
        user_id: targetUserId,
        amount: data.amount,
        operation_type: Operation_type.INCOME,
        source_type: Source_type.MANUAL_INCOME,
        payment_method: data.type ?? PaymentMethod.CASH,
        comment: data.comment,
        created_by: data.created_by ?? data.user_id,
        cashbox_type: targetCashboxType,
        // (i75GDixP) Qo'lda kirim — manfiy ruxsat yo'q.
        allow_negative: false,
        // Idempotency keyed on the dedup_epoch token only (see spendMoney) —
        // source_id stays NULL (bigint column can't hold the free-form token).
        dedup_epoch: data.dedup_epoch,
        // (QTCUUgjA) qo'lda operatsiya — kassada ochiq smena talab qilinadi.
        require_open_shift: true,
        // 3PE0B03q / Zv3MLn0a — karta (MAIN / filial + click; aks holda 400).
        ...(data.card_id ? { card_id: String(data.card_id) } : {}),
      });
      if (update?.data?.idempotent) {
        // (TMgL1zvq) Takroriy so'rov pul ham, audit ham qayta yozmaydi.
        return this.successRes(
          update.data,
          200,
          "Kassa kirimi allaqachon bajarilgan (takroriy so'rov)",
        );
      }
      await this.activityLog.log({
        entity_type: 'Cashbox',
        entity_id: String(update?.data?.cashbox?.id ?? targetUserId),
        action: 'finance.manual_income',
        new_value: { amount: Number(data.amount), payment_method: data.type },
        user_id: data.user_id ? String(data.user_id) : null,
        metadata: {
          user_id: data.user_id,
          amount: Number(data.amount),
          cashbox_type: targetCashboxType,
        },
        description: ActivityDescribeUz.cashboxIncome(
          data.amount,
          targetCashboxType,
          data.type ?? PaymentMethod.CASH,
        ),
      });
      return this.successRes(update?.data ?? {}, 200, 'Cashbox filled');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * Idempotency pre-check for a manual lump-sum transfer (courier/branch/market
   * payment). Returns true when this exact payment — keyed by the gateway's
   * per-request `dedup_epoch` token on the source-cashbox leg — has already been
   * applied (duplicate RMQ delivery or operator double-submit). The caller must
   * already hold the source cashbox row lock so it sees committed prior rows.
   * (Audit P0-3.) When no token is supplied the transfer is not deduped
   * (backward-compatible with callers that don't send one).
   */
  private async isDuplicateTransfer(
    manager: EntityManager,
    params: {
      cashbox_id: string;
      source_type: Source_type;
      source_id: string;
      operation_type: Operation_type;
      dedup_epoch: string;
    },
  ): Promise<boolean> {
    if (!params.dedup_epoch) {
      return false;
    }
    const existing = await manager.findOne(CashboxHistory, {
      where: {
        cashbox_id: String(params.cashbox_id),
        source_type: params.source_type,
        source_id: String(params.source_id),
        operation_type: params.operation_type,
        dedup_epoch: params.dedup_epoch,
      },
    });
    return !!existing;
  }

  /**
   * Enqueue the per-order FIFO settlement advance for a committed cash handover,
   * INSIDE the caller's cashbox transaction (Faza 2a). The transactional outbox
   * gives at-least-once, retried, DLQ-backed delivery to order-service, so the
   * order_settlement ledger always catches up with the cashbox movement —
   * replacing the old best-effort gateway call that silently swallowed any
   * failure (re-opening the cashbox↔settlement split-brain and blinding the
   * rollback guard). Idempotent: the shared per-payment `token` becomes the
   * request_id, so a redelivered outbox event is deduped by order-service's
   * runIdempotent and order_settlement is never advanced twice. (Audit I1/I2.)
   */
  /**
   * 63HO6cBU (PR-C) — filial → market to'lovining ulush chegarasi, POYGASIZ.
   *
   * Gateway ulushni so'rov boshida o'qiydi, daftar (order-service) esa
   * to'lovni outbox orqali KEYINROQ qo'llaydi — ikki parallel (yoki tez
   * ketma-ket) to'lov bir ulushni ikki marta ko'rib, ortiqcha to'lardi.
   * Endi, pul tranzaksiyasi ichida:
   *   1) `(filial, market)` advisory qulfi (shu juft to'lovlari navbat bilan;
   *      filial kassasi qatori ham allaqachon qulflangan);
   *   2) shu juftning hali «qo'llandi» deb tasdiqlanmagan `branch_to_market`
   *      advance'lari (finance outbox: hali `published` bo'lmagani, yoshidan
   *      qat'i nazar; > 200 — 503) — tokenlari bilan;
   *   3) order-service'dan ulush + shu tokenlardan qaysilari qo'llangani
   *      (bitta REPEATABLE READ surati);
   *   4) «To'lash mumkin» = min(ulush − Σ qo'llanmagan pending,
   *      max(marketga qarz, 0)); summa undan oshsa → 400 (xabarda faqat shu
   *      summa). Order-service javob bermasa → 503 (pul ko'chmaydi).
   * (X, M) qoldig'i (`order_settlement_branch_market_carry`) endi faqat
   * himoya — normal holda paydo bo'lmaydi.
   */
  private async assertBranchMarketShareInTx(
    manager: EntityManager,
    branchId: string,
    marketId: string,
    amount: number,
    marketBalance: number,
  ): Promise<void> {
    await manager.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`63HO6cBU:branch_to_market:${branchId}:${marketId}`],
    );
    const pending = await this.pendingBranchMarketAdvances(
      manager,
      branchId,
      marketId,
    );
    let reply: {
      data?: { share?: unknown; applied_tokens?: unknown };
    } | null = null;
    try {
      reply = await firstValueFrom(
        this.orderClient
          .send<{ data?: { share?: unknown; applied_tokens?: unknown } }>(
            { cmd: 'order.settlement.branch_market_share' },
            {
              branch_id: branchId,
              market_id: marketId,
              pending_tokens: pending.map((item) => item.token),
            },
          )
          .pipe(timeout(3000)),
      );
    } catch {
      reply = null;
    }
    // B5 — `share` haqiqiy son bo'lishi shart (`null` → 0 emas).
    const rawShare = reply?.data?.share;
    const share = typeof rawShare === 'number' ? rawShare : Number.NaN;
    if (!reply?.data || !Number.isFinite(share)) {
      throw new RpcException({
        statusCode: 503,
        message:
          "Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    const applied = new Set(
      Array.isArray(reply.data.applied_tokens)
        ? reply.data.applied_tokens.map((token) => String(token))
        : [],
    );
    const inFlight = pending
      .filter((item) => !applied.has(item.token))
      .reduce((sum, item) => sum + item.amount, 0);
    const payable = FinanceServiceService.roundMoney(
      Math.max(
        Math.min(share - inFlight, Math.max(Number(marketBalance) || 0, 0)),
        0,
      ),
    );
    if (FinanceServiceService.roundMoney(amount) > payable) {
      throw new BadRequestException(
        `Summa to'lash mumkin bo'lgan summadan oshib ketdi (To'lash mumkin: ${payable} so'm)`,
      );
    }
  }

  /**
   * Shu (filial, market) juftining finance outbox'idagi `branch_to_market`
   * advance'lari — hali `published` bo'lmaganlari (relay `send` javobini
   * kutadi, ya'ni `published` = qo'llangan). Pending'dan tezkor yo'l
   * (`tryPublishAdvanceNow`) allaqachon qo'llaganlari order-service javobida
   * `applied_tokens` bilan chiqarib tashlanadi.
   */
  private async pendingBranchMarketAdvances(
    manager: EntityManager,
    branchId: string,
    marketId: string,
  ): Promise<Array<{ token: string; amount: number }>> {
    let rows: Array<{ token: string | null; amount: string | null }>;
    try {
      rows = await manager
        .getRepository(OutboxEvent)
        .createQueryBuilder('e')
        .select(`e.payload->>'request_id'`, 'token')
        .addSelect(`e.payload->>'amount'`, 'amount')
        .where('e.pattern = :pattern', { pattern: 'order.settlement.advance' })
        .andWhere(`e.payload->>'level' = 'branch_to_market'`)
        .andWhere(`e.payload->>'match_value' = :match`, {
          match: `${branchId}:${marketId}`,
        })
        // B4 — faqat hali yetkazilmagan hodisalar, YOSHIDAN qat'i nazar.
        // `published` = order-service javob berdi (`send`, javob kutiladi;
        // handler tranzaksiyasi commit bo'lgandan keyin) — ya'ni qo'llangan,
        // ulushda allaqachon aks etgan. `failed` (poison) — hech qachon
        // qo'llanmagan, ehtiyot uchun in-flight sanaladi.
        .andWhere(`e.status IN ('pending', 'failed')`)
        .orderBy('e.created_at', 'DESC')
        .limit(201)
        .getRawMany();
    } catch (error) {
      // Outbox entity'si ro'yxatdan o'tmagan (faqat test muhiti) — pending yo'q.
      if (error instanceof EntityMetadataNotFoundError) return [];
      throw error;
    }
    if (rows.length > 200) {
      // B4 — fail-closed: barcha in-flight'ni hisobga ololmaymiz.
      throw new RpcException({
        statusCode: 503,
        message:
          "Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    return rows
      .filter((row) => typeof row.token === 'string' && row.token !== '')
      .map((row) => ({
        token: String(row.token),
        amount: Number(row.amount) || 0,
      }));
  }

  private async enqueueSettlementAdvance(
    manager: EntityManager,
    level:
      | 'courier_to_branch'
      | 'branch_to_hq'
      | 'hq_to_market'
      | 'branch_to_market',
    matchValue: string,
    amount: number,
    requesterId: string | null | undefined,
    token: string,
  ): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      level,
      match_value: String(matchValue ?? ''),
      amount: Number(amount ?? 0),
      requester_id: requesterId ? String(requesterId) : undefined,
    };
    // Bake the shared idempotency key into the payload so the in-tx outbox row
    // AND the post-commit immediate publish (Faza 2c) carry the SAME request_id
    // and order-service dedupes them — the advance runs exactly once.
    if (token) {
      payload.request_id = token;
    }
    await this.outbox.enqueue('ORDER', 'order.settlement.advance', payload, {
      manager,
      requestId: token || undefined,
    });
    return payload;
  }

  /**
   * Best-effort IMMEDIATE publish of the settlement advance, right after the
   * cashbox transaction commits (Faza 2c). Closes the ~1s outbox-poll lag window
   * during which order_settlement would otherwise be stale and the rollback
   * guard inaccurate (cash already moved up-chain, status not yet advanced). It
   * is purely a latency optimization: the outbox row enqueued in the committed
   * transaction is the durability guarantee, so a failure here is swallowed and
   * the relay delivers the same (idempotent, same request_id) event. Only fires
   * when an idempotency key is present, so the immediate send and the relay can
   * never double-advance.
   */
  private async tryPublishAdvanceNow(
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!payload?.request_id) {
      return;
    }
    try {
      const reply = await firstValueFrom(
        this.orderClient
          .send({ cmd: 'order.settlement.advance' }, payload)
          .pipe(timeout(2000)),
      );
      this.warnOnAdvanceLeftover(payload, reply);
      await this.recordAdvanceLeftover(payload, reply);
    } catch {
      // Swallowed — the transactional outbox relay guarantees eventual delivery.
    }
  }

  /**
   * znD3KaZL — tezkor yo'l: javobdagi qoldiq > 0 bo'lsa
   * `finance_settlement_unapplied` ga idempotent yozuv (`dedup_epoch` = to'lov
   * tokeni, ya'ni advance `request_id`).
   *
   * Sekin yo'l — order-service FIFO tranzaksiyasi ichida outbox orqali
   * yuboradigan `finance.settlement.unapplied_recorded` hodisasi
   * (`SettlementUnappliedService`): tezkor yo'l timeout bo'lsa yoki finance
   * shu yerda yiqilsa ham yozuv baribir paydo bo'ladi. Ikkalasi bitta kalit
   * bilan (`ON CONFLICT DO NOTHING`) — dublikat yo'q. Xato YUTILADI (pul
   * allaqachon commit bo'lgan, yozuvni sekin yo'l kafolatlaydi).
   */
  private async recordAdvanceLeftover(
    payload: Record<string, unknown>,
    reply: unknown,
  ): Promise<void> {
    if (!this.settlementUnapplied) {
      return;
    }
    const data = (reply as { data?: Record<string, unknown> } | null)?.data;
    const leftover = Number(data?.leftover ?? 0) || 0;
    if (!(leftover > 0)) {
      return;
    }
    try {
      await this.settlementUnapplied.record({
        level: payload.level,
        actor_id: payload.match_value,
        amount: leftover,
        dedup_epoch: payload.request_id,
      });
    } catch (error) {
      this.logger.warn(
        `finance_settlement_unapplied ga tezkor yo'lda yozib bo'lmadi (znD3KaZL) level=${String(payload.level)} match=${String(payload.match_value)} — order-service outbox hodisasi yozadi: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * znD3KaZL — advance javobidagi FIFO qoldig'i (`leftover`) endi o'qiladi.
   *
   * Ilgari javob butunlay tashlab yuborilardi: kassa 550 000 ni ko'chirsa,
   * daftar esa 300 000 ni yopsa, 250 000 lik farq finance logida hech
   * qachon ko'rinmasdi. Qoldiqning o'zi order-service'da, FIFO bilan bitta
   * tranzaksiyada `order_settlement_carry` ga yoziladi va keyingi to'lovga
   * qo'shiladi. Finance'dagi audit yozuvi (`finance_settlement_unapplied`)
   * — `recordAdvanceLeftover` (tezkor yo'l) va order-service outbox hodisasi
   * (sekin yo'l). Bu — kassa to'lovi bilan yonma-yon turadigan ko'rinish;
   * to'liq tafsilot (saqlandi / saqlanmadi) order-service logida. Hech
   * qachon xato otmaydi.
   */
  private warnOnAdvanceLeftover(
    payload: Record<string, unknown>,
    reply: unknown,
  ): void {
    const data = (reply as { data?: Record<string, unknown> } | null)?.data;
    const leftover = Number(data?.leftover ?? 0) || 0;
    if (!(leftover > 0)) {
      return;
    }
    const allocated = Number(data?.allocated ?? 0) || 0;
    this.logger.warn(
      `Settlement advance FIFO qoldig'i (znD3KaZL): level=${String(payload.level)} match=${String(payload.match_value)} amount=${Number(payload.amount ?? 0)} allocated=${allocated} leftover=${leftover} — butun buyurtmaga sig'magan naqd taqsimlanmagan qoldiqda (order_settlement_carry)`,
    );
  }

  /**
   * znD3KaZL — order-service yig'indisidagi `unapplied_carry` ni javob
   * shakliga keltiradi. Kalit yo'q (qoldiq yo'q yoki order-service eski
   * versiyada) — nollar.
   */
  private normalizeUnappliedCarry(raw: unknown) {
    const src = (raw ?? {}) as {
      total?: unknown;
      courier_to_branch?: unknown;
      branch_to_hq?: unknown;
      hq_to_market?: unknown;
      count?: unknown;
      items?: unknown;
    };
    const num = (value: unknown) => Number(value ?? 0) || 0;
    type RawItem = {
      level?: string | null;
      party_id?: string | number | null;
      branch_id?: string | number | null;
      amount?: unknown;
    } | null;
    const items = Array.isArray(src.items)
      ? (src.items as RawItem[]).map((item) => ({
          level: String(item?.level ?? ''),
          party_id: String(item?.party_id ?? ''),
          branch_id:
            item?.branch_id === null || item?.branch_id === undefined
              ? null
              : String(item.branch_id),
          amount: num(item?.amount),
        }))
      : [];
    return {
      total: num(src.total),
      courierToBranch: num(src.courier_to_branch),
      branchToHq: num(src.branch_to_hq),
      hqToMarket: num(src.hq_to_market),
      count: num(src.count) || items.length,
      items,
    };
  }

  async paymentsFromCourier(data: CourierPaymentInput) {
    // (2crjWf7v #3) Kvitansiyadagi "Qabul qildi: <xodim>" — tranzaksiyadan
    // OLDIN, qisqa muddat bilan; xato/timeout — umumiy so'z (pul amali kutmaydi).
    const acceptedByName = await this.userDisplayName(data.created_by);
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    // Captured after a durable commit so the audit row is written once the
    // transaction is committed and the runner released (never inside the tx).
    let auditedCourierCashboxId: string | null = null;
    let auditedReceiptId: string | null = null;
    try {
      const receiptRequest = this.receiptRequest(data, 'courier_to_hq');
      const applied = await this.applyCourierPaymentInTx(
        queryRunner.manager,
        data,
        { notify: true, acceptedByName },
      );
      if (applied.idempotent) {
        // T3 — takror: asl to'lovning cheki (kuryer EXPENSE oyog'i orqali).
        const replayReceipt = receiptRequest
          ? await this.findCourierReplayReceipt(queryRunner.manager, data)
          : undefined;
        await queryRunner.commitTransaction();
        return this.successRes(
          {
            idempotent: true,
            ...(replayReceipt !== undefined ? { receipt: replayReceipt } : {}),
          },
          200,
          "To'lov allaqachon qabul qilingan (takroriy so'rov)",
        );
      }
      const {
        courierCashbox,
        receiverCashbox,
        clickMarketCashbox,
        advancePayload,
        branchAdvancePayload,
        marketAdvancePayload,
        pickupFifoAmount,
        dedupKey,
      } = applied;

      // T3 — chek: HQ (MAIN) INCOME + kuryer EXPENSE oyoqlari (`transfer_id`).
      // `click` va `click_to_market` da (2026-11-12); naqd + chek → 400.
      // Xato — rollback.
      const linkedReceipt = receiptRequest
        ? await this.linkTransferReceipt(queryRunner.manager, receiptRequest, {
            transfer_id: applied.transferId,
            receiver_cashbox_id: String(receiverCashbox.id),
            counter_cashbox_id: String(courierCashbox.id),
            amount: Number(data.amount),
            payment_method: data.payment_method,
            courier_id: String(data.courier_id),
          })
        : undefined;

      // pul-4: hamkor marketga bevosita o'tkazma ham hisob-kitob to'lovi —
      // xabar shu tranzaksiyada outbox'ga.
      if (clickMarketCashbox) {
        await this.enqueueSettlementPaymentInTx(queryRunner.manager, {
          market_id: String(data.market_id),
          amount: Number(data.amount),
          payment_date: data.payment_date,
          dedup_key: dedupKey,
        });
      }

      await queryRunner.commitTransaction();
      // Immediate best-effort publish to close the outbox-poll lag (Faza 2c).
      await this.tryPublishAdvanceNow(advancePayload);
      if (branchAdvancePayload) {
        await this.tryPublishAdvanceNow(branchAdvancePayload);
      }
      if (marketAdvancePayload) {
        await this.tryPublishAdvanceNow(marketAdvancePayload);
      }
      auditedCourierCashboxId = String(courierCashbox.id);
      auditedReceiptId = linkedReceipt?.id ?? null;

      if (clickMarketCashbox) {
        // Buyurtma holati sinxroni va hamkor xabari javobni KUTDIRMAYDI —
        // fonda (audit M2). Hamkor marketga bevosita o'tkazma ham hisob-kitob
        // to'lovi.
        void this.scheduleMarketPaymentFollowUp({
          market_id: String(data.market_id),
          amount: Number(data.amount),
          pickup_fifo_amount: pickupFifoAmount,
          payment_date: data.payment_date,
          dedup_key: dedupKey,
        });
      }

      return this.successRes(
        {
          courier_cashbox: {
            id: courierCashbox.id,
            user_id: courierCashbox.user_id,
            cashbox_type: courierCashbox.cashbox_type,
            balance: courierCashbox.balance,
            balance_cash: courierCashbox.balance_cash,
            balance_card: courierCashbox.balance_card,
            updated_at: courierCashbox.updatedAt,
          },
          main_cashbox: {
            id: receiverCashbox.id,
            cashbox_type: receiverCashbox.cashbox_type,
            balance: receiverCashbox.balance,
            balance_cash: receiverCashbox.balance_cash,
            balance_card: receiverCashbox.balance_card,
            updated_at: receiverCashbox.updatedAt,
          },
          receiver_cashbox: {
            id: receiverCashbox.id,
            user_id: receiverCashbox.user_id,
            cashbox_type: receiverCashbox.cashbox_type,
            balance: receiverCashbox.balance,
            balance_cash: receiverCashbox.balance_cash,
            balance_card: receiverCashbox.balance_card,
            updated_at: receiverCashbox.updatedAt,
          },
          // T6 — to'lov oyoqlari kaliti (qaytarish / tahrirlash shu bilan).
          transfer_id: applied.transferId,
          // T3 — `receipt_policy` bo'lsa: chek yoki null.
          ...(linkedReceipt !== undefined ? { receipt: linkedReceipt } : {}),
        },
        201,
        "To'lov qabul qilindi !!! ",
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.toRpcError(error);
    } finally {
      await queryRunner.release();
      if (auditedCourierCashboxId) {
        await this.activityLog.log({
          entity_type: 'Cashbox',
          entity_id: auditedCourierCashboxId,
          action: ActivityAction.PAYMENT,
          new_value: {
            amount: Number(data.amount),
            payment_method: data.payment_method,
          },
          user_id: data.created_by ? String(data.created_by) : null,
          metadata: {
            courier_id: data.courier_id,
            market_id: data.market_id ?? null,
            amount: Number(data.amount),
            created_by: data.created_by ?? null,
            receiver_user_id:
              data.receiver_user_id ??
              FinanceServiceService.MAIN_CASHBOX_USER_ID,
            ...(auditedReceiptId ? { receipt_id: auditedReceiptId } : {}),
          },
          description: ActivityDescribeUz.courierPayment(
            data.courier_id,
            data.amount,
            data.payment_method,
          ),
        });
      }
    }
  }

  /**
   * T6 — kuryerdan pul qabul qilishning PUL QISMI chaqiruvchining
   * tranzaksiyasida (`manager`). `paymentsFromCourier` (oddiy to'lov) va
   * to'lov summasini tuzatish (`PaymentCorrectionService`: teskari qatorlardan
   * keyin yangi summa bilan, AYNI tranzaksiyada) ishlatadi.
   *
   * Barcha oyoqlar bitta `transfer_id` bilan yoziladi. Commit, tezkor
   * publish, fon ishlari va audit — chaqiruvchida.
   *
   * `opts.notify` — `finance.payment_received` (kvitansiya). Tuzatishda YO'Q
   * (tomonlarga `finance.payment_corrected` boradi).
   * `opts.skipShiftGate` — smena tekshiruvini chaqiruvchi o'zi (kod bilan)
   * qilgan bo'lsa.
   */
  async applyCourierPaymentInTx(
    manager: EntityManager,
    data: CourierPaymentInput,
    opts: {
      notify: boolean;
      acceptedByName?: string | null;
      transferId?: string;
      skipShiftGate?: boolean;
      /** B824gOu5 — `applyMarketPaymentInTx` dagi bilan bir xil. */
      skipPickupFifo?: boolean;
    },
  ): Promise<
    | { idempotent: true }
    | {
        idempotent: false;
        transferId: string;
        dedupKey: string;
        courierCashbox: Cashbox;
        receiverCashbox: Cashbox;
        clickMarketCashbox: Cashbox | null;
        courierHistory: CashboxHistory;
        advancePayload: Record<string, unknown>;
        /** Audit M4 — menejer yo'lidagi marketga o'tkazma: filial → HQ. */
        branchAdvancePayload: Record<string, unknown> | null;
        marketAdvancePayload: Record<string, unknown> | null;
        /** B824gOu5 — market FIFO hovuziga qo'shilgan pickup haqi. */
        pickupFifoAmount: number;
      }
  > {
    this.assertBigIntId(data.courier_id, 'courier_id');
    this.assertPositiveAmount(Number(data.amount));
    const isClickToMarket =
      data.payment_method === PaymentMethod.CLICK_TO_MARKET;
    if (isClickToMarket && !data.market_id) {
      throw new BadRequestException(
        "Click_to_market usulida market_id bo'lishi shart va majburiy !!!",
      );
    }
    /**
     * AUDIT M4 (2026-11-11) — "Marketga o'tkazma" menejer yo'lida (qabul
     * qiluvchi — filial kassasi) ham ochiq. Filial kassasiga +X va darhol −X
     * (MARKET_PAYMENT) yoziladi — sof 0. Ilgari daftarda faqat
     * `courier_to_branch` siljirdi: kuryer qatorlari COURIER_SETTLED ("pul
     * filialda, HQ'ga qarz") bo'lardi, filial kassasida esa pul yo'q edi —
     * abadiy soxta filial qarzi. Shu sabab usul taqiqlangan edi. Endi pastda
     * shu tranzaksiyada `branch_to_hq` siljishi ham navbatga qo'yiladi
     * (`clickViaBranch`): pul filialda to'xtamadi, HQ nomidan marketga ketdi.
     */
    const clickViaBranch =
      isClickToMarket &&
      (data.receiver_cashbox_type ?? Cashbox_type.MAIN) === Cashbox_type.BRANCH;

    // Lock order: courier → main → market. Same order in paymentsToMarket
    // and updateBalance to avoid deadlocks across concurrent payments.
    const courierCashbox = await manager.findOne(Cashbox, {
      where: {
        user_id: data.courier_id,
        cashbox_type: Cashbox_type.FOR_COURIER,
        isDeleted: false,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!courierCashbox)
      throw new NotFoundException('Kuryer kassasi topilmadi');

    // Idempotency: under the courier-cashbox lock, bail out if this exact
    // payment was already applied (duplicate delivery / double-submit).
    const dedupKey = String(data.dedup_epoch ?? '').trim();
    const paymentSourceId = dedupKey ? String(data.courier_id) : null;
    if (
      await this.isDuplicateTransfer(manager, {
        cashbox_id: String(courierCashbox.id),
        source_type: Source_type.COURIER_PAYMENT,
        source_id: String(data.courier_id),
        operation_type: Operation_type.EXPENSE,
        dedup_epoch: dedupKey,
      })
    ) {
      return { idempotent: true };
    }

    // (QTCUUgjA) Qabul qiluvchi kassada ochiq smena (darvoza yoqilgan
    // bo'lsa; MAIN — `main`/`all`, menejer yo'lida filial kassasi — faqat
    // `all`, R6). Idempotentlikdan KEYIN — haqiqiy takroriy so'rov baribir
    // `idempotent` javob oladi.
    if (!opts.skipShiftGate) {
      await this.requireOpenShift(manager, {
        user_id: String(
          data.receiver_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
        ),
        cashbox_type: data.receiver_cashbox_type ?? Cashbox_type.MAIN,
      });
    }

    // Over-remit guard (Faza 1c / Audit I1): a courier cannot remit more cash
    // than their cashbox holds. FOR_COURIER allows a negative balance (so
    // sale-time COD legs work), which means a duplicate-key-evading double
    // submit, or a wrong amount, would otherwise silently drive the courier
    // cashbox negative — cash that never physically existed. We check AFTER the
    // idempotency short-circuit so a genuine retry still returns idempotent.
    // 1bz6tOle: kuryer kassasi qarz hisobi (naqd/karta ajratmasi yo'q) —
    // shuning uchun qo'riqchi usuldan qat'i nazar JAMI `balance` bilan;
    // qabul qiluvchi MAIN/BRANCH kassasi esa updateBalancesByMethod'da usul
    // bo'yicha tekshiriladi.
    if (Number(data.amount) > Number(courierCashbox.balance)) {
      throw new BadRequestException(
        `To'lov miqdori kuryer qoldig'idan oshib ketdi (qoldiq: ${Number(
          courierCashbox.balance,
        )})`,
      );
    }

    const receiverUserId = String(
      data.receiver_user_id ?? FinanceServiceService.MAIN_CASHBOX_USER_ID,
    );
    const receiverCashboxType = data.receiver_cashbox_type ?? Cashbox_type.MAIN;

    let receiverCashbox = await manager.findOne(Cashbox, {
      where: {
        user_id: receiverUserId,
        cashbox_type: receiverCashboxType,
        isDeleted: false,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!receiverCashbox) {
      receiverCashbox = await manager.save(
        manager.create(Cashbox, {
          user_id: receiverUserId,
          cashbox_type: receiverCashboxType,
          balance: 0,
          balance_cash: 0,
          balance_card: 0,
        }),
      );
    }

    /**
     * Marketga o'tkazmada market kassasi ham shu yerda qulflanadi (tartib:
     * courier → main → market) va pul ko'chishidan OLDIN tekshiriladi
     * (audit M4): to'lov marketga qarzdan oshmasin — `paymentsToMarket`
     * dagi qo'riqchi bilan bir xil. Ilgari tekshiruv yo'q edi va noto'g'ri
     * tanlangan market kassasi jimgina manfiyga ketardi.
     */
    let clickMarketCashbox: Cashbox | null = null;
    if (isClickToMarket) {
      clickMarketCashbox = await manager.findOne(Cashbox, {
        where: {
          user_id: data.market_id,
          cashbox_type: Cashbox_type.FOR_MARKET,
          // gEdrZxMz — o'chirilgan (soft-delete) market kassasi tanlanmasin.
          isDeleted: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!clickMarketCashbox)
        throw new NotFoundException('Market cashbox topilmadi');
      await this.assertMarketPayoutWithinDebt(
        String(data.market_id),
        Number(data.amount),
        Number(clickMarketCashbox.balance ?? 0),
      );
    }

    const transferId = opts.transferId ?? randomUUID();

    this.updateBalancesByMethod(
      courierCashbox,
      Number(data.amount),
      Operation_type.EXPENSE,
      data.payment_method ?? PaymentMethod.CASH,
    );
    await manager.save(courierCashbox);

    const courierHistory = manager.create(CashboxHistory, {
      operation_type: Operation_type.EXPENSE,
      cashbox_id: courierCashbox.id,
      source_type: Source_type.COURIER_PAYMENT,
      source_id: paymentSourceId,
      dedup_epoch: dedupKey,
      transfer_id: transferId,
      amount: Number(data.amount),
      balance_after: courierCashbox.balance,
      balance_cash_after: courierCashbox.balance_cash,
      balance_card_after: courierCashbox.balance_card,
      comment: data.comment ?? null,
      created_by: data.created_by ?? null,
      payment_date: this.parseDate(data.payment_date ?? null) ?? null,
      payment_method: data.payment_method,
      source_user_id: data.courier_id,
    });
    const savedCourierHistory = await manager.save(courierHistory);

    this.updateBalancesByMethod(
      receiverCashbox,
      Number(data.amount),
      Operation_type.INCOME,
      data.payment_method ?? PaymentMethod.CASH,
    );
    // Zv3MLn0a — qabul qiluvchi kassaning tanlangan kartasi (kassa qulfi
    // ostida; faqat click; boshqa kassa kartasi 403).
    const receiverCardId = await applyCashboxCardSelection(
      manager,
      receiverCashbox,
      {
        card_id: data.card_id ?? null,
        operation: Operation_type.INCOME,
        amount: Number(data.amount),
        payment_method: data.payment_method ?? PaymentMethod.CASH,
      },
    );
    await manager.save(receiverCashbox);

    const receiverHistory = manager.create(CashboxHistory, {
      operation_type: Operation_type.INCOME,
      cashbox_id: receiverCashbox.id,
      card_id: receiverCardId,
      source_type: Source_type.COURIER_PAYMENT,
      transfer_id: transferId,
      amount: Number(data.amount),
      balance_after: receiverCashbox.balance,
      balance_cash_after: receiverCashbox.balance_cash,
      balance_card_after: receiverCashbox.balance_card,
      comment: data.comment ?? null,
      created_by: data.created_by ?? null,
      payment_date: this.parseDate(data.payment_date ?? null) ?? null,
      payment_method: data.payment_method,
      source_user_id: data.courier_id,
    });
    await manager.save(receiverHistory);

    // (ePpLHPX2) Marketga o'tkazmada market kassasi tarix qatori — market
    // bildirishnomasidagi to'lov raqami.
    let clickMarketHistory: CashboxHistory | null = null;
    if (clickMarketCashbox) {
      const marketCashbox = clickMarketCashbox;

      this.updateBalancesByMethod(
        receiverCashbox,
        Number(data.amount),
        Operation_type.EXPENSE,
        data.payment_method,
      );
      await manager.save(receiverCashbox);
      await manager.save(
        manager.create(CashboxHistory, {
          operation_type: Operation_type.EXPENSE,
          cashbox_id: receiverCashbox.id,
          source_type: Source_type.MARKET_PAYMENT,
          transfer_id: transferId,
          amount: Number(data.amount),
          balance_after: receiverCashbox.balance,
          balance_cash_after: receiverCashbox.balance_cash,
          balance_card_after: receiverCashbox.balance_card,
          comment: data.comment ?? null,
          created_by: data.created_by ?? null,
          payment_date: this.parseDate(data.payment_date ?? null) ?? null,
          payment_method: data.payment_method,
          source_user_id: data.market_id,
        }),
      );

      this.updateBalancesByMethod(
        marketCashbox,
        Number(data.amount),
        Operation_type.EXPENSE,
        data.payment_method,
      );
      await manager.save(marketCashbox);
      clickMarketHistory = await manager.save(
        manager.create(CashboxHistory, {
          operation_type: Operation_type.EXPENSE,
          cashbox_id: marketCashbox.id,
          source_type: Source_type.MARKET_PAYMENT,
          transfer_id: transferId,
          amount: Number(data.amount),
          balance_after: marketCashbox.balance,
          balance_cash_after: marketCashbox.balance_cash,
          balance_card_after: marketCashbox.balance_card,
          comment: data.comment ?? null,
          created_by: data.created_by ?? null,
          payment_date: this.parseDate(data.payment_date ?? null) ?? null,
          payment_method: data.payment_method,
          source_user_id: data.market_id,
        }),
      );
    }

    // Advance the per-order FIFO settlement ledger (courier → branch) in the
    // SAME transaction as the cashbox move (Faza 2a). Reliable outbox delivery
    // to order-service replaces the old best-effort gateway bridge.
    const advancePayload = await this.enqueueSettlementAdvance(
      manager,
      'courier_to_branch',
      String(data.courier_id),
      Number(data.amount),
      data.created_by,
      dedupKey,
    );
    /**
     * AUDIT M4 — menejer yo'lida (filial kassasi) marketga o'tkazma: filial
     * → HQ bo'g'ini ham AYNI summaga yopiladi (token `:b`). Filial kassasi
     * sof 0 o'zgardi, shuning uchun «HQ ga berilishi kerak» ham kuryer
     * qarzi bilan birga X ga kamayishi kerak — aks holda filialda yo'q pul
     * filial qarzi bo'lib qolardi. Tartib: kuryer → filial → HQ → market
     * (outbox tartibi; boshqacha yetkazilsa ham order-service qoldiqlari
     * kaskadda bir xil natija beradi).
     */
    const branchAdvancePayload = clickViaBranch
      ? await this.enqueueSettlementAdvance(
          manager,
          'branch_to_hq',
          receiverUserId,
          Number(data.amount),
          data.created_by,
          dedupKey ? `${dedupKey}:b` : '',
        )
      : null;
    /**
     * Marketga o'tkazma — market bo'g'ini ham yopiladi (audit M4): ayni
     * tranzaksiyada `hq_to_market` siljishi navbatga qo'yiladi. Ilgari
     * faqat `courier_to_branch` siljirdi va market qatorlari hech qachon
     * MARKET_SETTLED bo'lmasdi (db-reconcile marketni −X deb ko'rsatardi).
     * Token alohida (`:m`) — order-service ikki siljishni bir-biridan
     * farqlab dedup qiladi; token bo'lmasa dedup ham yo'q (avvalgidek).
     */
    const pickupFifoAmount =
      clickMarketCashbox && !opts.skipPickupFifo
        ? await this.claimPickupFifoInTx(
            manager,
            String(data.market_id),
            transferId,
          )
        : 0;
    const marketAdvancePayload = clickMarketCashbox
      ? await this.enqueueSettlementAdvance(
          manager,
          'hq_to_market',
          String(data.market_id),
          this.addMoney(Number(data.amount), pickupFifoAmount),
          data.created_by,
          dedupKey ? `${dedupKey}:m` : '',
        )
      : null;

    if (opts.notify) {
      // (ePpLHPX2) `finance.payment_received` — puli ketgan tomon (kuryer:
      // topshirgani qabul qilindi) va o'tkazmada puli kelgan tomon (market).
      // Faqat outbox, AYNAN shu tranzaksiyada (oxirgi qadam — oldingi har
      // qanday xato bildirishnomani ham yozdirmaydi).
      await this.financeNotifications?.paymentReceived(
        {
          kind: 'courier_payment',
          recipient_id: data.courier_id,
          payment_id: savedCourierHistory?.id,
          amount: Number(data.amount),
          payment_method: data.payment_method,
          // (2crjWf7v #3) kvitansiya: kim qabul qildi, kuryerda qolgan naqd.
          balance_after: savedCourierHistory?.balance_after ?? null,
          payment_date: data.payment_date ?? null,
          accepted_by_name: opts.acceptedByName ?? null,
        },
        manager,
      );
      if (clickMarketCashbox) {
        await this.financeNotifications?.paymentReceived(
          {
            kind: 'market_payment',
            recipient_id: data.market_id,
            payment_id: clickMarketHistory?.id,
            amount: Number(data.amount),
            payment_method: data.payment_method,
            balance_after: clickMarketHistory?.balance_after ?? null,
            payment_date: data.payment_date ?? null,
          },
          manager,
        );
      }
    }

    return {
      idempotent: false,
      transferId,
      dedupKey,
      courierCashbox,
      receiverCashbox,
      clickMarketCashbox,
      courierHistory: savedCourierHistory,
      advancePayload,
      branchAdvancePayload,
      marketAdvancePayload,
      pickupFifoAmount,
    };
  }

  /** To'lovga pickup haqini qo'shish (tiyin aniqligida); haq yo'q — o'zi. */
  private addMoney(amount: number, pickupFifo: number): number {
    return pickupFifo > 0
      ? Math.round((amount + pickupFifo) * 100) / 100
      : amount;
  }

  /**
   * B824gOu5 — market kassasi qulfi ostida ochiq pickup haqlarini shu to'lovning
   * FIFO hovuziga olish (`PickupFifoService.claimInTx` izohi). Pickup yozuvi
   * yo'q marketda 0 — to'lov avvalgidek.
   */
  private async claimPickupFifoInTx(
    manager: EntityManager,
    marketId: string,
    transferId: string,
  ): Promise<number> {
    return this.pickupFifo
      ? this.pickupFifo.claimInTx(manager, marketId, transferId)
      : 0;
  }

  /**
   * B824gOu5 — pickup tashrifi haqining PUL QISMI chaqiruvchining
   * tranzaksiyasida (market kassasi qulflangan bo'lishi shart).
   *
   * Yo'nalish: market → Elchi. Market kassasi HQ'ning marketga QARZI
   * (musbat — marketga qarzmiz, manfiy — market bizga qarzdor), shuning uchun
   * haq kassadan CHIQIM: HQ qarzi kamayadi, market qarzi oshadi. Naqd
   * ko'chmaydi (MAIN tegilmaydi, smena shart emas). Xuddi shu summa P&L
   * daftariga `pickup_fee` KIRIMI — kompaniya holati formulasi
   * (`main + chain + provider − market_payable`) ham shu summaga oshadi.
   *
   * Buyurtmaga TEGMAYDI: `order_settlement`, tariflar va sotuv oyoqlari
   * (`computeSaleLegs`) o'zgarmaydi, order-service'ga hech narsa ketmaydi.
   * Tekin tashrif — 0 so'mli tarix qatori (market tarixida ko'rinsin), balans
   * va daftar o'zgarmaydi.
   */
  async applyPickupFeeInTx(
    manager: EntityManager,
    input: {
      marketCashbox: Cashbox;
      visit_id: string;
      market_id: string;
      fee: number;
      parcel_count: number;
      occurred_at: Date;
      created_by: string;
    },
  ): Promise<CashboxHistory> {
    const { marketCashbox } = input;
    const fee = Number(input.fee);
    const comment =
      fee > 0
        ? `Pickup tashrifi #${input.visit_id}: ${input.parcel_count} posilka`
        : `Pickup tashrifi #${input.visit_id}: ${input.parcel_count} posilka (tekin)`;
    if (fee > 0) {
      this.updateBalancesByMethod(
        marketCashbox,
        fee,
        Operation_type.EXPENSE,
        PaymentMethod.CASH,
      );
      await manager.save(marketCashbox);
    }
    const history = await manager.save(
      manager.create(CashboxHistory, {
        operation_type: Operation_type.EXPENSE,
        cashbox_id: marketCashbox.id,
        source_type: Source_type.PICKUP_FEE,
        source_id: String(input.visit_id),
        source_user_id: String(input.market_id),
        amount: fee,
        balance_after: marketCashbox.balance,
        balance_cash_after: marketCashbox.balance_cash,
        balance_card_after: marketCashbox.balance_card,
        payment_method: PaymentMethod.CASH,
        comment,
        created_by: String(input.created_by),
        payment_date: input.occurred_at,
      }),
    );
    if (fee > 0) {
      await this.appendFinancialBalanceInTx(manager, {
        amount: fee,
        source_type: FinancialSource_type.PICKUP_FEE,
        dedup_key: `pickup-visit:${input.visit_id}`,
        related_user_id: String(input.market_id),
        comment,
        created_by: String(input.created_by),
      });
    }
    return history;
  }

  /**
   * AI hamyon (ega 2026-12-06) — «kassadan yechish» rejimining KUNLIK haqi,
   * chaqiruvchining tranzaksiyasida (market kassasi qulflangan bo'lishi
   * shart; idempotentlik — chaqiruvchida, `source_id` noyob indeks bilan).
   *
   * Pickup haqi bilan bir xil yo'nalish: market kassasidan CHIQIM (market
   * qarzi oshadi, naqd ko'chmaydi, smena shart emas) va P&L daftariga
   * `ai_fee` KIRIMI (yalpi daromad). `source_id` — ai-service partiyasining
   * eng katta `ai_wallet_tx.id` si (har partiya o'z id'si bilan).
   */
  async applyAiFeeInTx(
    manager: EntityManager,
    input: {
      marketCashbox: Cashbox;
      batch_id: string;
      market_id: string;
      amount: number;
      orders: number;
      day: string;
    },
  ): Promise<CashboxHistory> {
    const { marketCashbox } = input;
    const amount = FinanceServiceService.roundMoney(Number(input.amount));
    const comment = `AI xizmati ${input.day}: ${input.orders} ta buyurtma`;
    this.updateBalancesByMethod(
      marketCashbox,
      amount,
      Operation_type.EXPENSE,
      PaymentMethod.CASH,
    );
    await manager.save(marketCashbox);
    const history = await manager.save(
      manager.create(CashboxHistory, {
        operation_type: Operation_type.EXPENSE,
        cashbox_id: marketCashbox.id,
        source_type: Source_type.AI_FEE,
        source_id: String(input.batch_id),
        source_user_id: String(input.market_id),
        amount,
        balance_after: marketCashbox.balance,
        balance_cash_after: marketCashbox.balance_cash,
        balance_card_after: marketCashbox.balance_card,
        payment_method: PaymentMethod.CASH,
        comment,
        created_by: null,
        payment_date: new Date(),
      }),
    );
    await this.appendFinancialBalanceInTx(manager, {
      amount,
      source_type: FinancialSource_type.AI_FEE,
      dedup_key: `ai-fee:${input.batch_id}`,
      related_user_id: String(input.market_id),
      comment,
      created_by: null,
    });
    return history;
  }

  /**
   * AI hamyon: oldindan to'lov → kassa rejimi — qolgan AI balansi market
   * kassasiga KIRIM (HQ marketga qarzi oshadi). P&L daftariga YOZILMAYDI:
   * bu daromad emas, marketning ishlatilmagan oldindan to'lovi qaytishi.
   */
  async applyAiBalanceTransferInTx(
    manager: EntityManager,
    input: {
      marketCashbox: Cashbox;
      transfer_id: string;
      market_id: string;
      amount: number;
      created_by?: string | null;
    },
  ): Promise<CashboxHistory> {
    const { marketCashbox } = input;
    const amount = FinanceServiceService.roundMoney(Number(input.amount));
    this.updateBalancesByMethod(
      marketCashbox,
      amount,
      Operation_type.INCOME,
      PaymentMethod.CASH,
    );
    await manager.save(marketCashbox);
    return manager.save(
      manager.create(CashboxHistory, {
        operation_type: Operation_type.INCOME,
        cashbox_id: marketCashbox.id,
        source_type: Source_type.AI_BALANCE_TRANSFER,
        source_id: String(input.transfer_id),
        source_user_id: String(input.market_id),
        amount,
        balance_after: marketCashbox.balance,
        balance_cash_after: marketCashbox.balance_cash,
        balance_card_after: marketCashbox.balance_card,
        payment_method: PaymentMethod.CASH,
        comment: "AI balansi qoldig'i — rejim «kassadan yechish» ga o'zgardi",
        created_by: input.created_by ? String(input.created_by) : null,
        payment_date: new Date(),
      }),
    );
  }

  /**
   * (3PE0B03q) "O'tkazma manbasi" (`transfer_source_user_id`) — faqat audit.
   * Naqd to'lovda ma'nosi yo'q (o'tkazma emas) — yozilmaydi. Shaxs bo'yicha
   * karta qoldig'i tushunchasi YO'Q: pul baribir kassaning yagona
   * `balance_card` idan harakatlanadi.
   */
  private resolveTransferSourceUserId(data: {
    payment_method?: PaymentMethod;
    transfer_source_user_id?: string | null;
  }): string | null {
    const raw = data.transfer_source_user_id;
    if (raw == null || String(raw).trim() === '') {
      return null;
    }
    this.assertBigIntId(String(raw), 'source_user_id');
    if ((data.payment_method ?? PaymentMethod.CASH) === PaymentMethod.CASH) {
      return null;
    }
    return String(raw);
  }

  async paymentFromBranchToMain(data: BranchToMainInput) {
    // (2026-11-11, Dilshod) «Marketga o'tkazma»: filial pulni HQ'ga bermay,
    // to'g'ridan-to'g'ri marketga o'tkazgan — alohida yo'l (izoh o'sha yerda).
    if (data?.payment_method === PaymentMethod.CLICK_TO_MARKET) {
      return this.paymentFromBranchToMarket(data);
    }
    // (2026-11-11) Filial kassasi qarzga ishlaydimi — tranzaksiya va
    // qulflardan OLDIN o'qiladi (RPC qulf ichida kutmasin). Xato — yopiq.
    const branchDebtEnabled = await this.isBranchCashboxDebtEnabled(
      String(data.branch_id ?? ''),
    );
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    // Captured after a durable commit so the audit row is written once the
    // transaction is committed and the runner released (never inside the tx).
    let auditedBranchCashboxId: string | null = null;
    let auditedReceiptId: string | null = null;
    const receiptRequest = this.receiptRequest(data, 'branch_to_hq');
    try {
      this.assertBigIntId(data.branch_id, 'branch_id');
      this.assertPositiveAmount(Number(data.amount));
      // (2026-11-11) Market faqat «Marketga o'tkazma» da — naqd / o'tkazma
      // bilan kelgan `market_id` jimgina e'tiborsiz qolmasin.
      if (data.market_id != null && String(data.market_id).trim() !== '') {
        throw new BadRequestException(
          "market_id faqat «Marketga o'tkazma» (click_to_market) usulida beriladi",
        );
      }
      const applied = await this.applyBranchToMainInTx(
        queryRunner.manager,
        data,
        { branchDebtEnabled },
      );
      if (applied.idempotent) {
        // T3 — takror: asl to'lovning cheki (filial EXPENSE oyog'i orqali).
        let replayReceipt: LinkedReceiptRef | null | undefined;
        if (receiptRequest && this.receipts) {
          const leg = await this.findDedupLeg(queryRunner.manager, {
            cashbox_id: String(applied.branchCashbox.id),
            source_type: Source_type.BRANCH_TO_MAIN,
            source_id: String(data.branch_id),
            dedup_epoch: String(data.dedup_epoch ?? '').trim(),
          });
          replayReceipt = leg
            ? await this.receipts.findForReplay(queryRunner.manager, {
                counter_history_id: String(leg.id),
              })
            : null;
        }
        await queryRunner.commitTransaction();
        return this.successRes(
          {
            idempotent: true,
            ...(replayReceipt !== undefined ? { receipt: replayReceipt } : {}),
          },
          200,
          "To'lov allaqachon qabul qilingan (takroriy so'rov)",
        );
      }
      const {
        branchCashbox,
        mainCashbox,
        branchHistory,
        mainHistory,
        mainCardId,
        advancePayload,
      } = applied;

      // T3 — chek: MAIN INCOME + filial EXPENSE (ikkalasi qo'lda — shu yerda).
      // Faqat `click` da; naqd + chek → 400. Xato — butun to'lov rollback.
      const linkedReceipt =
        receiptRequest && this.receipts
          ? await this.receipts.linkInTx(queryRunner.manager, receiptRequest, {
              applicable: isTransferReceiptPaymentMethod(
                data.payment_method ?? PaymentMethod.CASH,
              ),
              history_id: String(mainHistory.id),
              counter_history_id: String(branchHistory.id),
              entered_amount: Number(data.amount),
              payment_method: String(data.payment_method ?? PaymentMethod.CASH),
              card_id: mainCardId,
              branch_id: String(data.branch_id),
            })
          : undefined;

      await queryRunner.commitTransaction();
      // Immediate best-effort publish to close the outbox-poll lag (Faza 2c).
      await this.tryPublishAdvanceNow(advancePayload);
      auditedBranchCashboxId = String(branchCashbox.id);
      auditedReceiptId = linkedReceipt?.id ?? null;
      return this.successRes(
        {
          branch_cashbox: branchCashbox,
          main_cashbox: mainCashbox,
          // T3 — `receipt_policy` bo'lsa: chek yoki null.
          ...(linkedReceipt !== undefined ? { receipt: linkedReceipt } : {}),
        },
        200,
        'Branch to main payment successful',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.toRpcError(error);
    } finally {
      await queryRunner.release();
      if (auditedBranchCashboxId) {
        await this.activityLog.log({
          entity_type: 'Cashbox',
          entity_id: auditedBranchCashboxId,
          action: ActivityAction.PAYMENT,
          new_value: {
            amount: Number(data.amount),
            payment_method: data.payment_method,
          },
          user_id: data.created_by ? String(data.created_by) : null,
          metadata: {
            branch_id: data.branch_id,
            amount: Number(data.amount),
            created_by: data.created_by ?? null,
            ...(auditedReceiptId ? { receipt_id: auditedReceiptId } : {}),
          },
          description: ActivityDescribeUz.branchToMainPayment(
            data.branch_id,
            data.amount,
            data.payment_method,
          ),
        });
      }
    }
  }

  /**
   * Oddiy «Filialdan bosh ofisga o'tkazma» ning pul qismi (naqd / `click`) —
   * chaqiruvchi tranzaksiyasida: filial −X, MAIN +X (karta bilan), daftar
   * `branch_to_hq` siljishi. `paymentFromBranchToMain` va T6 tahriri
   * (`PaymentCorrectionService`) SHU kodni ishlatadi — ikki nusxa yo'q.
   *
   * `transfer_id` (2026-12-19, ega): ikkala oyoqqa bitta kalit — to'lov
   * «Qaytarish» / «Summani tahrirlash» bilan tuzatiladi. Eski yozuvlar —
   * migratsiya 297.
   *
   * `skipShiftGate` — T6: smena shart emas (ochiq smenani tuzatish servisi
   * o'zi FOR SHARE bilan ushlaydi).
   */
  async applyBranchToMainInTx(
    manager: EntityManager,
    data: BranchToMainInput,
    opts: {
      /** «Kassa qarzga ishlaydi» — qulflardan OLDIN o'qilgan. */
      branchDebtEnabled: boolean;
      transferId?: string;
      skipShiftGate?: boolean;
    },
  ): Promise<
    | { idempotent: true; branchCashbox: Cashbox }
    | {
        idempotent: false;
        transferId: string;
        branchCashbox: Cashbox;
        mainCashbox: Cashbox;
        branchHistory: CashboxHistory;
        mainHistory: CashboxHistory;
        mainCardId: string | null;
        advancePayload: Record<string, unknown>;
      }
  > {
    const transferSourceUserId = this.resolveTransferSourceUserId(data);

    const branchCashbox = await manager.findOne(Cashbox, {
      where: { user_id: data.branch_id, cashbox_type: Cashbox_type.BRANCH },
      lock: { mode: 'pessimistic_write' },
    });
    if (!branchCashbox) throw new NotFoundException('Filial kassasi topilmadi');

    // Idempotency: under the branch-cashbox lock, bail out if already applied.
    const dedupKey = String(data.dedup_epoch ?? '').trim();
    const paymentSourceId = dedupKey ? String(data.branch_id) : null;
    if (
      await this.isDuplicateTransfer(manager, {
        cashbox_id: String(branchCashbox.id),
        source_type: Source_type.BRANCH_TO_MAIN,
        source_id: String(data.branch_id),
        operation_type: Operation_type.EXPENSE,
        dedup_epoch: dedupKey,
      })
    ) {
      return { idempotent: true, branchCashbox };
    }

    if (!opts.skipShiftGate) {
      // (2026-11-07, Dilshod) HQ filial pulini filial smenasi YOPIQ bo'lsa
      // ham qabul qiladi — filial smenasi bu yo'lda endi SHART EMAS (avval
      // R6 `all` qamrovida 400 BRANCH_SHIFT_REQUIRED edi). Filial smenasi
      // OCHIQ bo'lsa qatori baribir FOR SHARE bilan o'qiladi: shu payt
      // yopilayotgan `closeShift` (FOR UPDATE) bu chiqim commit bo'lishini
      // kutadi — chiqim smena hisobotidan tashqarida qolmaydi. Smena yopiq
      // bo'lsa chiqim ikki smena orasiga tushadi (kassa tarixida bor;
      // keyingi smenaning boshlang'ich qoldig'i qo'lda sanab kiritiladi).
      await this.findOpenShiftForCashbox(
        manager,
        String(data.branch_id),
        'pessimistic_read',
      );
      // (QTCUUgjA) Pul HQ (MAIN) kassasiga tushadi — u yerda ochiq smena
      // avvalgidek shart (darvoza yoqilgan bo'lsa).
      await this.requireOpenShift(manager, {
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
      });
    }

    let mainCashbox = await manager.findOne(Cashbox, {
      where: {
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!mainCashbox) {
      mainCashbox = await manager.save(
        manager.create(Cashbox, {
          user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
          cashbox_type: Cashbox_type.MAIN,
          balance: 0,
          balance_cash: 0,
          balance_card: 0,
        }),
      );
    }

    const transferId = opts.transferId ?? randomUUID();

    // (2026-11-11) «Kassa qarzga ishlaydi» yoqilgan filial: HQ kassadagidan
    // ortiq qabul qila oladi — filial kassasi (naqd yoki Asosiy karta)
    // manfiyga tushadi. Ortig'i `enqueueSettlementAdvance` da `branch_to_hq`
    // qoldig'i bo'lib qoladi: filial qarzi manfiy = HQ filialga qarzdor,
    // keyingi sotuvlar uni o'zi yopadi. Nomli karta baribir qat'iy
    // (haqiqiy karta qoldig'idan ortiq chiqmaydi).
    this.updateBalancesByMethod(
      branchCashbox,
      Number(data.amount),
      Operation_type.EXPENSE,
      data.payment_method ?? PaymentMethod.CASH,
      opts.branchDebtEnabled,
    );
    // 63HO6cBU — filial oyog'i JAMIdan yechiladi; filial kartasi yo'q,
    // eski FE `branch_card_id` yuborsa e'tiborsiz qoladi.
    await manager.save(branchCashbox);

    const branchHistory = manager.create(CashboxHistory, {
      operation_type: Operation_type.EXPENSE,
      cashbox_id: branchCashbox.id,
      card_id: null,
      source_type: Source_type.BRANCH_TO_MAIN,
      source_id: paymentSourceId,
      dedup_epoch: dedupKey,
      transfer_id: transferId,
      amount: Number(data.amount),
      balance_after: branchCashbox.balance,
      balance_cash_after: branchCashbox.balance_cash,
      balance_card_after: branchCashbox.balance_card,
      payment_method: data.payment_method ?? PaymentMethod.CASH,
      comment: data.comment ?? null,
      created_by: data.created_by ?? null,
      source_user_id: data.branch_id,
      transfer_source_user_id: transferSourceUserId,
      payment_date: this.parseDate(data.payment_date ?? null) ?? null,
    });
    await manager.save(branchHistory);

    this.updateBalancesByMethod(
      mainCashbox,
      Number(data.amount),
      Operation_type.INCOME,
      data.payment_method ?? PaymentMethod.CASH,
    );
    const mainCardId = await applyCashboxCardSelection(manager, mainCashbox, {
      card_id: data.card_id ?? null,
      operation: Operation_type.INCOME,
      amount: Number(data.amount),
      payment_method: data.payment_method ?? PaymentMethod.CASH,
    });
    await manager.save(mainCashbox);

    const mainHistory = manager.create(CashboxHistory, {
      operation_type: Operation_type.INCOME,
      cashbox_id: mainCashbox.id,
      card_id: mainCardId,
      source_type: Source_type.BRANCH_TO_MAIN,
      transfer_id: transferId,
      amount: Number(data.amount),
      balance_after: mainCashbox.balance,
      balance_cash_after: mainCashbox.balance_cash,
      balance_card_after: mainCashbox.balance_card,
      payment_method: data.payment_method ?? PaymentMethod.CASH,
      comment: data.comment ?? null,
      created_by: data.created_by ?? null,
      source_user_id: data.branch_id,
      transfer_source_user_id: transferSourceUserId,
      payment_date: this.parseDate(data.payment_date ?? null) ?? null,
    });
    await manager.save(mainHistory);

    // Advance the per-order FIFO settlement ledger (branch → HQ) in the SAME
    // transaction as the cashbox move (Faza 2a). Reliable outbox delivery to
    // order-service replaces the old best-effort gateway bridge.
    const advancePayload = await this.enqueueSettlementAdvance(
      manager,
      'branch_to_hq',
      String(data.branch_id),
      Number(data.amount),
      data.created_by,
      dedupKey,
    );

    return {
      idempotent: false,
      transferId,
      branchCashbox,
      mainCashbox,
      branchHistory,
      mainHistory,
      mainCardId: mainCardId ? String(mainCardId) : null,
      advancePayload,
    };
  }

  /**
   * (2026-11-11, Dilshod) «Marketga o'tkazma» FILIALDAN: HQ (superadmin /
   * admin) filial menejeridan pul qabul qilayotganda — filial pulni HQ'ga
   * bermay, HQ nomidan to'g'ridan-to'g'ri marketga o'tkazgan. Gateway
   * `POST finance/cashbox/payment/branch-to-main` (`payment_method:
   * click_to_market` + `market_id`).
   *
   * Bitta tranzaksiya, bitta `transfer_id` — kuryer click_to_market
   * (`applyCourierPaymentInTx`) naqshi:
   *  1. FILIAL −X: `branch_to_main` EXPENSE — filialning HQ'ga topshirgani
   *     (gateway «HQ'ga to'langan» yig'indisi, menejer tarixi shu turdan).
   *  2. MAIN +X (`branch_to_main` INCOME) va −X (`market_payment` EXPENSE) —
   *     sof 0, faqat iz: pul HQ kassasiga kirmadi.
   *  3. MARKET −X (`market_payment` EXPENSE) — HQ'ning marketga qarzi.
   *  4. Daftar (outbox, shu tranzaksiyada): `branch_to_hq` X (token — dedup,
   *     oddiy filial → HQ bilan bir xil) — filialning HQ'ga qarzi kamayadi;
   *     `hq_to_market` X + ochiq pickup haqi (token `:m`) — market bo'g'ini.
   *  5. Commitdan keyin — market buyurtmalari to'lov holati sinxroni va
   *     hamkor xabari (`scheduleMarketPaymentFollowUp`, `paymentsToMarket`
   *     dagidek).
   *
   * KASSA BO'LAGI — KARTA (`balance_card`), naqd tegilmaydi. Asos: kuryer
   * click_to_market'da MAIN ikkala oyog'i ham karta bo'lagida;
   * `updateBalancesByMethod` (1bz6tOle) CLICK_TO_MARKET ni karta deb oladi;
   * karta daftari (`cashbox-card`) Asosiy kartaga CLICK va CLICK_TO_MARKET
   * ni sanaydi. «Marketga o'tkazma» — naqdsiz o'tkazma: filial uni o'z
   * kartasidan (Asosiy karta) qilgan. Nomli karta tanlanmaydi — `card_id` /
   * `branch_card_id` 400 (`applyCashboxCardSelection` ham faqat `click`).
   *
   * Filial «Kassa qarzga ishlaydi» (mig 217) yoqilgan — filial kartasi
   * minusga tushishi mumkin (ortig'i `branch_to_hq` qoldig'i: HQ filialga
   * qarzdor); o'chiq — qat'iy («Karta hisobida yetarli mablag' yo'q»).
   * Marketga qarzdan ortig'i — market sozlamasiga ko'ra
   * (`assertMarketPayoutWithinDebt`).
   *
   * Chek (2026-11-12, Dilshod) — «O'tkazma» (`click`) bilan bir xil:
   * `branch_to_hq` turi, `hq_transfer` sozlamasi (rasm majburiy bo'lsa
   * `receipt_id` siz → 400 `RECEIPT_REQUIRED`); `history_id` — MAIN INCOME,
   * `counter` — filial EXPENSE; takrorda asl chek qaytadi. T6 tuzatish
   * (2026-11-26, ega): bu shakl (`branch_click_market`) faqat QAYTARILADI —
   * to'rt oyoqqa teskari qator, daftar `hq_to_market` → `branch_to_hq`
   * orqaga; summa tahriri — 409 `NOT_CORRECTABLE` / `reverse_only`.
   */
  private async paymentFromBranchToMarket(data: BranchToMainInput) {
    const branchDebtEnabled = await this.isBranchCashboxDebtEnabled(
      String(data.branch_id ?? ''),
    );
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    // Commit + release dan KEYIN yoziladigan audit (tranzaksiya ichida emas).
    let auditedBranchCashboxId: string | null = null;
    let auditedReceiptId: string | null = null;
    const receiptRequest = this.receiptRequest(data, 'branch_to_hq');
    const method = PaymentMethod.CLICK_TO_MARKET;
    try {
      this.assertBigIntId(data.branch_id, 'branch_id');
      this.assertPositiveAmount(Number(data.amount));
      const marketId = String(data.market_id ?? '').trim();
      if (!marketId) {
        throw new BadRequestException(
          "«Marketga o'tkazma» da market_id bo'lishi shart",
        );
      }
      this.assertBigIntId(marketId, 'market_id');
      // 63HO6cBU — `branch_card_id` (filial kartasi) endi jimgina e'tiborsiz
      // (filial kassasida karta yo'q); HQ kartasi (`card_id`) bu yo'lda yo'q.
      if (data.card_id) {
        throw new BadRequestException(
          "«Marketga o'tkazma» da karta tanlanmaydi (card_id faqat click to'lovida)",
        );
      }
      const amount = Number(data.amount);
      const transferSourceUserId = this.resolveTransferSourceUserId(data);
      const manager = queryRunner.manager;

      // Qulf tartibi: filial → main → market (filial → HQ va kuryer → main →
      // market yo'llari bilan bir xil — o'zaro deadlock yo'q).
      const branchCashbox = await manager.findOne(Cashbox, {
        where: { user_id: data.branch_id, cashbox_type: Cashbox_type.BRANCH },
        lock: { mode: 'pessimistic_write' },
      });
      if (!branchCashbox)
        throw new NotFoundException('Filial kassasi topilmadi');

      // Idempotentlik — filial oyog'i bo'yicha (oddiy filial → HQ bilan bir
      // xil kalit): takroriy so'rov / RMQ qayta yetkazishi pulni qayta yozmaydi.
      const dedupKey = String(data.dedup_epoch ?? '').trim();
      const paymentSourceId = dedupKey ? String(data.branch_id) : null;
      if (
        await this.isDuplicateTransfer(manager, {
          cashbox_id: String(branchCashbox.id),
          source_type: Source_type.BRANCH_TO_MAIN,
          source_id: String(data.branch_id),
          operation_type: Operation_type.EXPENSE,
          dedup_epoch: dedupKey,
        })
      ) {
        // T3 — takror: asl to'lovning cheki (filial EXPENSE oyog'i orqali;
        // oddiy filial → HQ dagidek).
        let replayReceipt: LinkedReceiptRef | null | undefined;
        if (receiptRequest && this.receipts) {
          const leg = await this.findDedupLeg(manager, {
            cashbox_id: String(branchCashbox.id),
            source_type: Source_type.BRANCH_TO_MAIN,
            source_id: String(data.branch_id),
            dedup_epoch: dedupKey,
          });
          replayReceipt = leg
            ? await this.receipts.findForReplay(manager, {
                counter_history_id: String(leg.id),
              })
            : null;
        }
        await queryRunner.commitTransaction();
        return this.successRes(
          {
            idempotent: true,
            ...(replayReceipt !== undefined ? { receipt: replayReceipt } : {}),
          },
          200,
          "To'lov allaqachon qabul qilingan (takroriy so'rov)",
        );
      }

      // Filial smenasi shart emas (2026-11-07, filial → HQ bilan bir xil);
      // ochiq bo'lsa FOR SHARE — yopilayotgan smena bu chiqimni kutadi.
      await this.findOpenShiftForCashbox(
        manager,
        String(data.branch_id),
        'pessimistic_read',
      );
      // MAIN orqali iz — kuryer click_to_market dagidek MAIN smenasi shart
      // (darvoza yoqilgan bo'lsa).
      await this.requireOpenShift(manager, {
        user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: Cashbox_type.MAIN,
      });

      let mainCashbox = await manager.findOne(Cashbox, {
        where: {
          user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
          cashbox_type: Cashbox_type.MAIN,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!mainCashbox) {
        mainCashbox = await manager.save(
          manager.create(Cashbox, {
            user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
            cashbox_type: Cashbox_type.MAIN,
            balance: 0,
            balance_cash: 0,
            balance_card: 0,
          }),
        );
      }

      const marketCashbox = await manager.findOne(Cashbox, {
        where: {
          user_id: marketId,
          cashbox_type: Cashbox_type.FOR_MARKET,
          isDeleted: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!marketCashbox)
        throw new NotFoundException('Market kassasi topilmadi');
      // Pul ko'chishidan OLDIN: marketga qarzdan oshmasin (kuryer
      // click_to_market va `paymentsToMarket` dagi qo'riqchi).
      await this.assertMarketPayoutWithinDebt(
        marketId,
        amount,
        Number(marketCashbox.balance ?? 0),
      );

      const transferId = randomUUID();
      const legBase = {
        transfer_id: transferId,
        amount,
        payment_method: method,
        comment: data.comment ?? null,
        created_by: data.created_by ?? null,
        payment_date: this.parseDate(data.payment_date ?? null) ?? null,
      };
      const after = (cashbox: Cashbox) => ({
        balance_after: cashbox.balance,
        balance_cash_after: cashbox.balance_cash,
        balance_card_after: cashbox.balance_card,
      });

      // 1. Filial −X (karta bo'lagi; «Kassa qarzga ishlaydi» — minusga ham).
      this.updateBalancesByMethod(
        branchCashbox,
        amount,
        Operation_type.EXPENSE,
        method,
        branchDebtEnabled,
      );
      // 63HO6cBU — filial kassasi bitta jami: nomli/Asosiy karta tekshiruvi
      // YO'Q (jami tekshiruvi `updateBalancesByMethod` da).
      await manager.save(branchCashbox);
      const branchHistory = await manager.save(
        manager.create(CashboxHistory, {
          ...legBase,
          ...after(branchCashbox),
          operation_type: Operation_type.EXPENSE,
          cashbox_id: branchCashbox.id,
          source_type: Source_type.BRANCH_TO_MAIN,
          source_id: paymentSourceId,
          dedup_epoch: dedupKey,
          source_user_id: data.branch_id,
          transfer_source_user_id: transferSourceUserId,
        }),
      );

      // 2. MAIN +X / −X — sof 0 (iz). Chiqim oyog'i qoldiqni faqat kirimdan
      // oldingi holatiga qaytaradi — MAIN kartasi tekshirilmaydi (oldindan
      // manfiy bo'lsa ham o'tish o'zi uni yomonlashtirmaydi).
      this.updateBalancesByMethod(
        mainCashbox,
        amount,
        Operation_type.INCOME,
        method,
      );
      await manager.save(mainCashbox);
      const mainIncome = await manager.save(
        manager.create(CashboxHistory, {
          ...legBase,
          ...after(mainCashbox),
          operation_type: Operation_type.INCOME,
          cashbox_id: mainCashbox.id,
          source_type: Source_type.BRANCH_TO_MAIN,
          source_user_id: data.branch_id,
          transfer_source_user_id: transferSourceUserId,
        }),
      );
      this.updateBalancesByMethod(
        mainCashbox,
        amount,
        Operation_type.EXPENSE,
        method,
        true,
      );
      await manager.save(mainCashbox);
      await manager.save(
        manager.create(CashboxHistory, {
          ...legBase,
          ...after(mainCashbox),
          operation_type: Operation_type.EXPENSE,
          cashbox_id: mainCashbox.id,
          source_type: Source_type.MARKET_PAYMENT,
          source_user_id: marketId,
        }),
      );

      // 3. Market −X.
      this.updateBalancesByMethod(
        marketCashbox,
        amount,
        Operation_type.EXPENSE,
        method,
      );
      await manager.save(marketCashbox);
      const marketHistory = await manager.save(
        manager.create(CashboxHistory, {
          ...legBase,
          ...after(marketCashbox),
          operation_type: Operation_type.EXPENSE,
          cashbox_id: marketCashbox.id,
          source_type: Source_type.MARKET_PAYMENT,
          source_user_id: marketId,
        }),
      );

      // T3 — chek (2026-11-12): «O'tkazma» bilan bir xil sozlama
      // (`hq_transfer`): MAIN INCOME + filial EXPENSE. Rasm majburiy va chek
      // yo'q / chek xato — 400/403/409, butun to'lov rollback.
      const linkedReceipt =
        receiptRequest && this.receipts
          ? await this.receipts.linkInTx(manager, receiptRequest, {
              applicable: isTransferReceiptPaymentMethod(method),
              history_id: String(mainIncome.id),
              counter_history_id: String(branchHistory.id),
              entered_amount: amount,
              payment_method: method,
              card_id: null,
              branch_id: String(data.branch_id),
            })
          : undefined;

      // 4. Daftar — filial → HQ, keyin HQ → market (outbox tartibi).
      const branchAdvancePayload = await this.enqueueSettlementAdvance(
        manager,
        'branch_to_hq',
        String(data.branch_id),
        amount,
        data.created_by,
        dedupKey,
      );
      const pickupFifoAmount = await this.claimPickupFifoInTx(
        manager,
        marketId,
        transferId,
      );
      const marketAdvancePayload = await this.enqueueSettlementAdvance(
        manager,
        'hq_to_market',
        marketId,
        this.addMoney(amount, pickupFifoAmount),
        data.created_by,
        dedupKey ? `${dedupKey}:m` : '',
      );

      // Marketga «to'lov keldi» (kuryer click_to_market dagidek) — outbox,
      // shu tranzaksiyada.
      await this.financeNotifications?.paymentReceived(
        {
          kind: 'market_payment',
          recipient_id: marketId,
          payment_id: marketHistory?.id,
          amount,
          payment_method: method,
          balance_after: marketHistory?.balance_after ?? null,
          payment_date: data.payment_date ?? null,
        },
        manager,
      );
      // pul-4: hamkorga to'lov xabari — shu tranzaksiyada outbox'ga.
      await this.enqueueSettlementPaymentInTx(manager, {
        market_id: marketId,
        amount,
        payment_date: data.payment_date,
        dedup_key: dedupKey,
      });

      await queryRunner.commitTransaction();
      await this.tryPublishAdvanceNow(branchAdvancePayload);
      await this.tryPublishAdvanceNow(marketAdvancePayload);
      auditedBranchCashboxId = String(branchCashbox.id);
      auditedReceiptId = linkedReceipt?.id ?? null;

      // 5. Buyurtmalar sinxroni + hamkor xabari — fonda, javob kutmaydi.
      void this.scheduleMarketPaymentFollowUp({
        market_id: marketId,
        amount,
        pickup_fifo_amount: pickupFifoAmount,
        payment_date: data.payment_date,
        dedup_key: dedupKey,
      });

      return this.successRes(
        {
          branch_cashbox: branchCashbox,
          main_cashbox: mainCashbox,
          market_cashbox: marketCashbox,
          transfer_id: transferId,
          ...(linkedReceipt !== undefined ? { receipt: linkedReceipt } : {}),
        },
        200,
        "Filialdan marketga o'tkazma bajarildi",
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.toRpcError(error);
    } finally {
      await queryRunner.release();
      if (auditedBranchCashboxId) {
        await this.activityLog.log({
          entity_type: 'Cashbox',
          entity_id: auditedBranchCashboxId,
          action: ActivityAction.PAYMENT,
          new_value: {
            amount: Number(data.amount),
            payment_method: method,
          },
          user_id: data.created_by ? String(data.created_by) : null,
          metadata: {
            branch_id: data.branch_id,
            market_id: data.market_id ?? null,
            amount: Number(data.amount),
            created_by: data.created_by ?? null,
            ...(auditedReceiptId ? { receipt_id: auditedReceiptId } : {}),
          },
          description: ActivityDescribeUz.branchToMarketPayment(
            data.branch_id,
            data.market_id,
            data.amount,
          ),
        });
      }
    }
  }

  async paymentsToMarket(data: MarketPaymentInput) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    // Captured after a durable commit so the audit row is written once the
    // transaction is committed and the runner released (never inside the tx).
    let auditedMarketCashboxId: string | null = null;
    try {
      const applied = await this.applyMarketPaymentInTx(
        queryRunner.manager,
        data,
        { notify: true },
      );
      if (applied.idempotent) {
        await queryRunner.commitTransaction();
        return this.successRes(
          { idempotent: true },
          200,
          "To'lov allaqachon bajarilgan (takroriy so'rov)",
        );
      }
      const {
        marketCashbox,
        advancePayload,
        branchAdvancePayload,
        dedupKey,
        pickupFifoAmount,
      } = applied;
      // pul-4: hamkorga to'lov xabari — shu tranzaksiyada outbox'ga.
      await this.enqueueSettlementPaymentInTx(queryRunner.manager, {
        market_id: String(data.market_id),
        amount: Number(data.amount),
        payment_date: data.payment_date,
        dedup_key: dedupKey,
      });

      await queryRunner.commitTransaction();
      // Immediate best-effort publish to close the outbox-poll lag (Faza 2c).
      // 2 s bilan cheklangan — gateway'ning 8 s chegarasidan ancha kichik.
      // Audit M4: filial kassasidan to'lovda avval filial → HQ.
      if (branchAdvancePayload) {
        await this.tryPublishAdvanceNow(branchAdvancePayload);
      }
      await this.tryPublishAdvanceNow(advancePayload);
      auditedMarketCashboxId = String(marketCashbox.id);
      /**
       * ⚠️ AUDIT M2. Buyurtma holati sinxroni va hamkor webhooki (agar market
       * hamkorniki bo'lsa) endi FONDA — javob ularni kutmaydi. Ilgari ~100
       * buyurtmali marketda javob gateway'ning 8 s chegarasidan oshardi: pul
       * ko'chgan bo'lsa ham admin 504 ko'rib, qayta bosardi. Ikkalasi ham
       * best-effort (pul harakati allaqachon commit bo'lgan).
       */
      void this.scheduleMarketPaymentFollowUp({
        market_id: String(data.market_id),
        amount: Number(data.amount),
        pickup_fifo_amount: pickupFifoAmount,
        payment_date: data.payment_date,
        dedup_key: dedupKey,
      });

      return this.successRes(
        { transfer_id: applied.transferId },
        200,
        `Marketga ${data.amount} so'm to'landi`,
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.toRpcError(error);
    } finally {
      await queryRunner.release();
      if (auditedMarketCashboxId) {
        await this.activityLog.log({
          entity_type: 'Cashbox',
          entity_id: auditedMarketCashboxId,
          action: ActivityAction.PAYMENT,
          new_value: {
            amount: Number(data.amount),
            payment_method: data.payment_method,
          },
          user_id: data.created_by ? String(data.created_by) : null,
          metadata: {
            market_id: data.market_id,
            amount: Number(data.amount),
            created_by: data.created_by ?? null,
            // Audit M4 — pul qaysi kassadan (sukut — HQ).
            payer_cashbox_type: data.payer_cashbox_type ?? Cashbox_type.MAIN,
            ...(data.payer_cashbox_type === Cashbox_type.BRANCH
              ? { payer_user_id: data.payer_user_id ?? null }
              : {}),
          },
          description: ActivityDescribeUz.marketPayment(
            data.market_id,
            data.amount,
            data.payment_method,
          ),
        });
      }
    }
  }

  /**
   * Marketga to'lov qarzdan (`FOR_MARKET` balansi) oshmasin — oshsa, faqat
   * market sozlamasida `cashbox_debt_enabled` yoqilgan bo'lsa o'tadi (market
   * kassasi manfiyga tushadi, ortig'i `hq_to_market` qoldig'i bo'ladi).
   * Identity faqat oshganda so'raladi — oddiy to'lov unga bog'liq emas.
   * Identity javob bermasa — yopiq deb olinadi (avvalgi 400).
   */
  private async assertMarketPayoutWithinDebt(
    marketId: string,
    amount: number,
    marketPayable: number,
  ): Promise<void> {
    if (amount <= marketPayable) {
      return;
    }
    if (await this.isMarketCashboxDebtEnabled(marketId)) {
      return;
    }
    throw new BadRequestException(
      `To'lov miqdori marketga qarzdan oshib ketdi (qarz: ${marketPayable})`,
    );
  }

  /**
   * (2026-11-11) Filial kassasi qarzga ishlaydimi (`branch_schema.branches.
   * cashbox_debt_enabled`, mig 217). Client yo'q, id noto'g'ri, filial HQ yoki
   * xato — yopiq (`false`): avvalgi qat'iy xulq.
   */
  async isBranchCashboxDebtEnabled(branchId: string): Promise<boolean> {
    if (!this.branchClient || !/^\d+$/.test(branchId)) return false;
    try {
      const response = await rmqSend<unknown>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        {
          id: branchId,
          requester: FinanceServiceService.SYSTEM_BRANCH_REQUESTER,
        },
        { timeoutMs: 3000, retries: 0 },
      );
      const branch = this.extractResponseData<{
        type?: unknown;
        cashbox_debt_enabled?: unknown;
      }>(response);
      return (
        String(branch?.type ?? '').toUpperCase() !== 'HQ' &&
        branch?.cashbox_debt_enabled === true
      );
    } catch (err) {
      this.logger.warn(
        `Filial ${branchId} kassa qarzi sozlamasini o'qib bo'lmadi: ${(err as Error).message}`,
      );
      return false;
    }
  }

  private async isMarketCashboxDebtEnabled(marketId: string): Promise<boolean> {
    try {
      const response = await rmqSend<{
        data?: { role?: unknown; cashbox_debt_enabled?: unknown };
      }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_id' },
        { id: marketId },
        { timeoutMs: 3000, retries: 0 },
      );
      const market = response?.data;
      return market?.role === 'market' && market.cashbox_debt_enabled === true;
    } catch (err) {
      this.logger.warn(
        `Market ${marketId} kassa qarzi sozlamasini o'qib bo'lmadi: ${(err as Error).message}`,
      );
      return false;
    }
  }

  /**
   * T6 — marketga to'lovning PUL QISMI chaqiruvchining tranzaksiyasida
   * (`applyCourierPaymentInTx` bilan bir xil naqsh). Ikkala oyoq bitta
   * `transfer_id` bilan. `opts.notify` — `finance.payment_received`
   * (tuzatishda yo'q).
   */
  async applyMarketPaymentInTx(
    manager: EntityManager,
    data: MarketPaymentInput,
    opts: {
      notify: boolean;
      transferId?: string;
      skipShiftGate?: boolean;
      /**
       * B824gOu5 — T6 tahriri: ochiq pickup haqi bu to'lovga olinmaydi
       * (tuzatish sinxroni uni bilmaydi), keyingi oddiy to'lovga qoladi.
       */
      skipPickupFifo?: boolean;
    },
  ): Promise<
    | { idempotent: true }
    | {
        idempotent: false;
        transferId: string;
        dedupKey: string;
        /** Pul chiqqan kassa — MAIN yoki (audit M4) menejerning filial kassasi. */
        mainCashbox: Cashbox;
        marketCashbox: Cashbox;
        marketHistory: CashboxHistory;
        advancePayload: Record<string, unknown>;
        /** Audit M4 — filial kassasidan to'lovda `branch_to_hq` siljishi. */
        branchAdvancePayload: Record<string, unknown> | null;
        /** B824gOu5 — FIFO hovuziga qo'shilgan pickup haqi. */
        pickupFifoAmount: number;
      }
  > {
    this.assertBigIntId(data.market_id, 'market_id');
    /**
     * 63HO6cBU (PR-C, B2) — KANONIK id: '0201' va '201' bitta market.
     * order-service bigint bilan solishtiradi, finance esa qulf kaliti,
     * pending `match_value` va advance'ni satrdan quradi — boshidagi nol
     * in-flight ayirmasini chetlab o'tardi.
     */
    data = {
      ...data,
      market_id: FinanceServiceService.canonicalId(data.market_id),
    };
    this.assertPositiveAmount(Number(data.amount));
    const transferSourceUserId = this.resolveTransferSourceUserId(data);
    const payer = this.resolveMarketPayer(data);

    // Lock order: payer (main / branch) → market (same order as
    // paymentsFromCourier: receiver → market) to avoid cross-method deadlocks.
    // `mainCashbox` — pul chiqadigan kassa (menejer yo'lida filial kassasi).
    const mainCashbox = await manager.findOne(Cashbox, {
      where: payer.isBranch
        ? {
            user_id: payer.userId,
            cashbox_type: Cashbox_type.BRANCH,
            isDeleted: false,
          }
        : {
            user_id: FinanceServiceService.MAIN_CASHBOX_USER_ID,
            cashbox_type: Cashbox_type.MAIN,
          },
      lock: { mode: 'pessimistic_write' },
    });
    if (!mainCashbox) {
      throw new NotFoundException(
        payer.isBranch ? 'Filial kassasi topilmadi' : 'Asosiy kassa topilmadi',
      );
    }

    const marketCashbox = await manager.findOne(Cashbox, {
      where: {
        user_id: data.market_id,
        cashbox_type: Cashbox_type.FOR_MARKET,
      },
      lock: { mode: 'pessimistic_write' },
    });
    if (!marketCashbox) throw new NotFoundException('Market kassasi topilmadi');

    // Idempotency: under the main+market cashbox locks, bail out if already
    // applied (duplicate delivery / double-submit). (Audit P0-3.)
    const dedupKey = String(data.dedup_epoch ?? '').trim();
    const paymentSourceId = dedupKey ? String(data.market_id) : null;
    if (
      await this.isDuplicateTransfer(manager, {
        cashbox_id: String(mainCashbox.id),
        source_type: Source_type.MARKET_PAYMENT,
        source_id: String(data.market_id),
        operation_type: Operation_type.EXPENSE,
        dedup_epoch: dedupKey,
      })
    ) {
      return { idempotent: true };
    }

    // (QTCUUgjA) Pul chiqadigan kassada (MAIN yoki menejer yo'lida filial)
    // ochiq smena shart (darvoza yoqilgan bo'lsa; filial — faqat `all`, R6).
    // Idempotentlikdan KEYIN.
    if (!opts.skipShiftGate) {
      await this.requireOpenShift(manager, {
        user_id: payer.isBranch
          ? payer.userId
          : FinanceServiceService.MAIN_CASHBOX_USER_ID,
        cashbox_type: payer.isBranch ? Cashbox_type.BRANCH : Cashbox_type.MAIN,
      });
    }

    /**
     * ORTIQCHA TO'LOV QO'RIQCHISI (audit M9).
     *
     * Kuryerdan pul qabul qilishda bunday tekshiruv bor edi
     * (`paymentsFromCourier`), marketga to'lashda esa yo'q: operator xato
     * raqam kiritsa market kassasi jimgina manfiyga ketardi (FOR_MARKET
     * manfiy balansga ruxsat beradi), ya'ni "market bizga qarzdor" degan
     * soxta holat paydo bo'lardi va uni hech narsa ko'rsatmasdi.
     *
     * Tekshiruv idempotentlik qisqa tutashuvidan KEYIN turadi, shunda
     * haqiqiy takroriy so'rov baribir `idempotent` javobini oladi.
     * Admin market uchun «kassa qarzga ishlaydi» ni yoqqan bo'lsa — o'tadi.
     */
    if (payer.isBranch) {
      /**
       * 63HO6cBU (PR-C) — filial to'lovchi uchun bitta chegara:
       * «To'lash mumkin» = min(filial ulushi − hali qo'llanmagan to'lovlar,
       * max(marketga qarz, 0)).
       *   • A1/B1 — market QARZIDAN ortiq hech qachon to'lanmaydi (HQ marketga
       *     oldindan to'lagan bo'lsa ulush hali COURIER_SETTLED qatorlarni
       *     ko'rsatadi, lekin market pulini olib bo'lgan). Market kassasi
       *     qatori yuqorida FOR UPDATE — poygasiz. «Kassa qarzga ishlaydi»
       *     sozlamasi menejerga qo'llanmaydi.
       *   • ulush — (X, M) qulfi ostida (`assertBranchMarketShareInTx`).
       * Y-5 — xabarda faqat shu min (marketning butun HQ qarzi chiqmaydi).
       */
      await this.assertBranchMarketShareInTx(
        manager,
        payer.userId,
        String(data.market_id),
        Number(data.amount),
        Number(marketCashbox.balance ?? 0),
      );
    } else {
      await this.assertMarketPayoutWithinDebt(
        String(data.market_id),
        Number(data.amount),
        Number(marketCashbox.balance ?? 0),
      );
    }

    const transferId = opts.transferId ?? randomUUID();

    this.updateBalancesByMethod(
      mainCashbox,
      Number(data.amount),
      Operation_type.EXPENSE,
      data.payment_method ?? PaymentMethod.CASH,
    );
    const mainCardId = await applyCashboxCardSelection(manager, mainCashbox, {
      card_id: data.card_id ?? null,
      operation: Operation_type.EXPENSE,
      amount: Number(data.amount),
      payment_method: data.payment_method ?? PaymentMethod.CASH,
    });
    await manager.save(mainCashbox);
    await manager.save(
      manager.create(CashboxHistory, {
        operation_type: Operation_type.EXPENSE,
        cashbox_id: mainCashbox.id,
        card_id: mainCardId,
        source_type: Source_type.MARKET_PAYMENT,
        source_id: paymentSourceId,
        dedup_epoch: dedupKey,
        transfer_id: transferId,
        amount: Number(data.amount),
        balance_after: mainCashbox.balance,
        balance_cash_after: mainCashbox.balance_cash,
        balance_card_after: mainCashbox.balance_card,
        comment: data.comment ?? null,
        created_by: data.created_by ?? null,
        payment_date: this.parseDate(data.payment_date ?? null) ?? null,
        payment_method: data.payment_method,
        source_user_id: data.market_id,
        transfer_source_user_id: transferSourceUserId,
      }),
    );

    // The FOR_MARKET cashbox balance is HQ's PAYABLE to the market (money HQ
    // owes them): a sale ACCRUES it (+income, order-lifecycle sell) and
    // financialBalance() reads it as `market_payable` and SUBTRACTS it. Paying
    // the market must CLEAR that payable (-expense), mirroring the courier
    // cashbox (sale income → payment expense → nets to 0). Crediting it here
    // double-counted the payable, so a fully-paid market showed 2× owed and
    // financial-balanse went negative on every settled order.
    // (Live-E2E money audit 2026-08-13.)
    this.updateBalancesByMethod(
      marketCashbox,
      Number(data.amount),
      Operation_type.EXPENSE,
      data.payment_method ?? PaymentMethod.CASH,
    );
    await manager.save(marketCashbox);
    const marketHistory = await manager.save(
      manager.create(CashboxHistory, {
        operation_type: Operation_type.EXPENSE,
        cashbox_id: marketCashbox.id,
        source_type: Source_type.MARKET_PAYMENT,
        transfer_id: transferId,
        amount: Number(data.amount),
        balance_after: marketCashbox.balance,
        balance_cash_after: marketCashbox.balance_cash,
        balance_card_after: marketCashbox.balance_card,
        comment: data.comment ?? null,
        created_by: data.created_by ?? null,
        payment_date: this.parseDate(data.payment_date ?? null) ?? null,
        payment_method: data.payment_method,
        source_user_id: data.market_id,
        transfer_source_user_id: transferSourceUserId,
      }),
    );

    // Advance the per-order FIFO settlement ledger (HQ → market) in the SAME
    // transaction as the cashbox move (Faza 2a). Reliable outbox delivery to
    // order-service replaces the old best-effort gateway bridge.
    /**
     * AUDIT M4 — filial kassasidan to'lov: pul filialdan HQ nomidan marketga
     * ketdi, ya'ni filial HQ'ga X topshirgan bilan teng. Avval `branch_to_hq`
     * (token `:b`) — «HQ ga berilishi kerak» filial kassasidagi pul bilan
     * birga X ga kamayadi; so'ng odatdagi `hq_to_market`.
     */
    /**
     * 63HO6cBU (PR-C) — filial kassasidan: BITTA bo'g'in `branch_to_market`
     * (`"<filial>:<market>"`) — faqat shu filial ulushi qatorlari belgilanadi
     * (M4 dagi ikki mustaqil FIFO — `branch_to_hq` + `hq_to_market` — boshqa
     * market / filial qatorlarini yopardi). Olib ketish (pickup-visit)
     * haqlari global — filial to'lovida ushlanmaydi.
     */
    const branchAdvancePayload: Record<string, unknown> | null = null;
    const pickupFifoAmount =
      opts.skipPickupFifo || payer.isBranch
        ? 0
        : await this.claimPickupFifoInTx(
            manager,
            String(data.market_id),
            transferId,
          );
    const advancePayload = payer.isBranch
      ? await this.enqueueSettlementAdvance(
          manager,
          'branch_to_market',
          `${payer.userId}:${String(data.market_id)}`,
          Number(data.amount),
          data.created_by,
          dedupKey,
        )
      : await this.enqueueSettlementAdvance(
          manager,
          'hq_to_market',
          String(data.market_id),
          this.addMoney(Number(data.amount), pickupFifoAmount),
          data.created_by,
          dedupKey,
        );

    if (opts.notify) {
      // (ePpLHPX2) `finance.payment_received` — puli kelgan tomon (market).
      // Faqat outbox, AYNAN shu tranzaksiyada: rollback bo'lsa xabar ham
      // yo'q; notification-service o'chiq bo'lsa ham to'lov o'tadi.
      await this.financeNotifications?.paymentReceived(
        {
          kind: 'market_payment',
          recipient_id: data.market_id,
          payment_id: marketHistory?.id,
          amount: Number(data.amount),
          payment_method: data.payment_method,
          // (VICfJuoi #3) summa, sana, qoldiq (oldin → keyin) xabarda.
          balance_after: marketHistory?.balance_after ?? null,
          payment_date: data.payment_date ?? null,
        },
        manager,
      );
    }

    return {
      idempotent: false,
      transferId,
      dedupKey,
      mainCashbox,
      marketCashbox,
      marketHistory,
      advancePayload,
      branchAdvancePayload,
      pickupFifoAmount,
    };
  }

  /**
   * Audit M4 — marketga to'lov qaysi kassadan. `payer_cashbox_type` yo'q yoki
   * `main` — HQ (avvalgidek). `branch` — menejerning filial kassasi,
   * `payer_user_id` (filial id) majburiy. Boshqa tur — 400 (kuryer / market
   * kassasidan marketga to'lov yo'q).
   */
  private resolveMarketPayer(data: MarketPaymentInput): {
    isBranch: boolean;
    userId: string;
  } {
    const type = data.payer_cashbox_type ?? Cashbox_type.MAIN;
    if (type === Cashbox_type.MAIN) {
      return {
        isBranch: false,
        userId: FinanceServiceService.MAIN_CASHBOX_USER_ID,
      };
    }
    if (type !== Cashbox_type.BRANCH) {
      throw new BadRequestException(
        "Marketga to'lov faqat asosiy yoki filial kassasidan qilinadi",
      );
    }
    const rawUserId = String(data.payer_user_id ?? '').trim();
    this.assertBigIntId(rawUserId, 'payer_user_id');
    return {
      isBranch: true,
      userId: FinanceServiceService.canonicalId(rawUserId),
    };
  }

  /** Raqamli id'ning kanonik ko'rinishi (boshidagi nollarsiz): '0201' → '201'. */
  private static canonicalId(value: unknown): string {
    return String(BigInt(String(value).trim()));
  }

  async allCashboxesTotal(filters?: {
    operationType?: Operation_type;
    operation_type?: Operation_type;
    sourceType?: Source_type;
    source_type?: Source_type;
    sourceTypes?: string;
    source_types?: string;
    createdBy?: string;
    created_by?: string;
    cashboxType?: Cashbox_type;
    cashbox_type?: Cashbox_type;
    fromDate?: string;
    from_date?: string;
    toDate?: string;
    to_date?: string;
    page?: number;
    limit?: number;
    /** Hisobot uchun: jami va oylik summalar BUTUN oraliq bo'yicha (QGxC7v1E). */
    withTotals?: boolean;
  }) {
    try {
      const mainCashbox = await this.ensureMainCashbox();

      const noPagination = filters?.page === 0 || filters?.limit === 0;
      const page = noPagination
        ? 0
        : filters?.page && filters.page > 0
          ? filters.page
          : 1;
      const limit = noPagination
        ? 0
        : filters?.limit && filters.limit > 0
          ? filters.limit
          : 20;
      const qb = this.historyRepo
        .createQueryBuilder('h')
        .leftJoinAndSelect('h.cashbox', 'cashbox')
        .where('h.isDeleted = :historyActive', { historyActive: false })
        .andWhere('cashbox.isDeleted = :cashboxActive', {
          cashboxActive: false,
        })
        .orderBy('h.createdAt', 'DESC');

      if (!noPagination) {
        qb.skip((page - 1) * limit).take(limit);
      }

      const operationType = filters?.operationType ?? filters?.operation_type;
      const sourceType = filters?.sourceType ?? filters?.source_type;
      const sourceTypes = this.parseSourceTypes(
        filters?.sourceTypes ?? filters?.source_types,
      );
      const createdBy = filters?.createdBy ?? filters?.created_by;
      const cashboxType = filters?.cashboxType ?? filters?.cashbox_type;
      const fromDate = filters?.fromDate ?? filters?.from_date;
      const toDate = filters?.toDate ?? filters?.to_date;

      if (operationType)
        qb.andWhere('h.operation_type = :operationType', {
          operationType,
        });
      if (sourceType)
        qb.andWhere('h.source_type = :sourceType', {
          sourceType,
        });
      if (sourceTypes?.length)
        qb.andWhere('h.source_type IN (:...sourceTypes)', {
          sourceTypes,
        });
      if (createdBy)
        qb.andWhere('h.created_by = :createdBy', {
          createdBy,
        });
      if (cashboxType)
        qb.andWhere('cashbox.cashbox_type = :cashboxType', {
          cashboxType,
        });
      // Toshkent kuni (SqVMuhKo / CODE-22) — boshqa kassa ro'yxatlari bilan
      // bir xil: 'YYYY-MM-DD' butun kun, to'liq ISO o'zgarishsiz.
      const { start: fromBound, end: toBound } = this.parseDateRange(
        fromDate,
        toDate,
      );
      if (fromBound)
        qb.andWhere('h.createdAt >= :fromDate', {
          fromDate: fromBound,
        });
      if (toBound)
        qb.andWhere('h.createdAt <= :toDate', {
          toDate: toBound,
        });

      const [allCashboxHistories, total] = await qb.getManyAndCount();
      const [courierCashboxTotal, marketCashboxTotal, marketPayableTotal] =
        await Promise.all([
          this.sumCashboxBalanceByType(Cashbox_type.FOR_COURIER),
          this.sumCashboxBalanceByType(Cashbox_type.FOR_MARKET),
          this.sumPositiveCashboxBalanceByType(Cashbox_type.FOR_MARKET),
        ]);
      const periodTotals = filters?.withTotals
        ? await this.sumHistoryTotals(qb)
        : undefined;

      return this.successRes(
        {
          mainCashboxTotal: Number(mainCashbox.balance),
          courierCashboxTotal,
          // Imzoli yig'indi (sof holat) — 2026-12-15 dan /payments «Berilishi
          // kerak» kartasi shu (gateway `berilishi_kerak`).
          marketCashboxTotal,
          // Faqat musbat kassalar (audit M16) — kassasi musbat marketlarga jami
          // to'lanadigan summa; endi kartada emas, ro'yxat yig'indisi.
          marketPayableTotal,
          ...(periodTotals ?? {}),
          // 63HO6cBU — `branch_leg` (qatorlarda `cashbox` relation bor).
          allCashboxHistories: await this.withBranchLegs(allCashboxHistories),
          pagination: {
            total,
            page,
            limit,
            totalPages: noPagination
              ? total > 0
                ? 1
                : 0
              : Math.ceil(total / limit),
          },
        },
        200,
        'All cashbox histories',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * G1 / financial-balance-lists (2026-10-09 prod UI testi) — /financial-balance
   * "Marketlar" va "Kuryerlar" ro'yxatlari uchun bitta ro'yxatdagi qatorlar
   * chegarasi. Ro'yxat faqat balansi NOL BO'LMAGAN kassalardan iborat
   * (kassa = bitta foydalanuvchi), shu bois amalda bu chegaraga yetilmaydi;
   * yetilsa eng katta |balans| lar qaytadi va `truncated: true`.
   */
  private static readonly FINANCIAL_BALANCE_PARTY_LIST_LIMIT = 500;

  /**
   * G1 / financial-balance-lists — kuryer/market kassalari ro'yxati (balans ≠ 0)
   * egasining nomi bilan. Elchi-Frontend `normalizeFinancialBalance` qatordan
   * `id`, `user.name` va `balance` ni o'qiydi (BeePost'dagi
   * `relations: ['user']` shakli bilan bir xil).
   *
   * • Faqat SQL'da filtrlangan, chegaralangan so'rov — d3c83af6 perf
   *   tuzatishidagi "har bir kassani yuklash" qaytmaydi.
   * • `user` — identity'dan BITTA batch chaqiruv (`*.find_by_ids`), faqat
   *   id/name/phone_number/region_id; maosh, tarif, sozlamalar sizmaydi.
   * • Yordamchi ro'yxat: identity yiqilsa qatorlar `user: null` bilan,
   *   so'rov yiqilsa bo'sh ro'yxat qaytadi — kompaniya holati hisoboti
   *   to'xtamaydi (`findBranchCashExceedingPayable` bilan bir xil).
   */
  private async listNonZeroCashboxesWithOwners(
    cashboxType: Cashbox_type.FOR_COURIER | Cashbox_type.FOR_MARKET,
  ): Promise<{
    items: Array<{
      id: string;
      user_id: string;
      cashbox_type: Cashbox_type;
      balance: number;
      balance_cash: number;
      balance_card: number;
      user: {
        id: string;
        name: string | null;
        phone_number: string | null;
        region_id: string | null;
      } | null;
    }>;
    nonZeroCount: number;
    truncated: boolean;
  }> {
    const limit = FinanceServiceService.FINANCIAL_BALANCE_PARTY_LIST_LIMIT;
    let rows: Cashbox[] = [];
    let nonZeroCount = 0;
    try {
      [rows, nonZeroCount] = await this.cashboxRepo
        .createQueryBuilder('c')
        .where('c.cashbox_type = :cashboxType', { cashboxType })
        .andWhere('c.isDeleted = :active', { active: false })
        .andWhere('c.balance <> 0')
        .orderBy('ABS(c.balance)', 'DESC')
        .addOrderBy('c.id', 'ASC')
        .limit(limit)
        .getManyAndCount();
    } catch (error) {
      this.logger.warn(
        `Moliyaviy balans ro'yxati (${cashboxType}) olinmadi: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return { items: [], nonZeroCount: 0, truncated: false };
    }

    const ownerIds = Array.from(
      new Set(rows.map((row) => String(row.user_id))),
    );
    const owners = new Map<
      string,
      {
        id: string;
        name: string | null;
        phone_number: string | null;
        region_id: string | null;
      }
    >();
    if (ownerIds.length) {
      try {
        const response = await rmqSend<{
          data?: Array<{
            id?: string | number | null;
            name?: string | null;
            phone_number?: string | null;
            region_id?: string | number | null;
          }>;
        }>(
          this.identityClient,
          {
            cmd:
              cashboxType === Cashbox_type.FOR_COURIER
                ? 'identity.courier.find_by_ids'
                : 'identity.market.find_by_ids',
          },
          { ids: ownerIds },
        );
        const users = Array.isArray(response?.data) ? response.data : [];
        for (const user of users) {
          if (user?.id === undefined || user?.id === null) continue;
          const id = String(user.id);
          owners.set(id, {
            id,
            name: user.name ?? null,
            phone_number: user.phone_number ?? null,
            region_id:
              user.region_id === undefined || user.region_id === null
                ? null
                : String(user.region_id),
          });
        }
      } catch (error) {
        this.logger.warn(
          `Moliyaviy balans ro'yxati (${cashboxType}) egalari nomlanmadi: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    return {
      items: rows.map((row) => ({
        id: String(row.id),
        user_id: String(row.user_id),
        cashbox_type: row.cashbox_type,
        balance: Number(row.balance) || 0,
        balance_cash: Number(row.balance_cash) || 0,
        balance_card: Number(row.balance_card) || 0,
        user: owners.get(String(row.user_id)) ?? null,
      })),
      nonZeroCount,
      truncated: nonZeroCount > rows.length,
    };
  }

  /**
   * @param options.include_party_lists — G1 / financial-balance-lists: faqat
   *   /financial-balance sahifasi (gateway) so'raydi. Analytics (dashboard,
   *   moliya hisoboti) flag'siz chaqiradi — unga ro'yxat kerak emas, javobi
   *   va narxi avvalgidek qoladi.
   */
  async financialBalance(options?: { include_party_lists?: boolean }) {
    try {
      const includePartyLists = options?.include_party_lists === true;
      // (2026-12-24) Mustaqil o'qishlar BITTA parallel bosqichda. Ilgari
      // 6 qadam ketma-ket edi (main → market SUM → order RPC → integration
      // RPC → kuryer/filial SUM → ro'yxatlar): bosh sahifa birinchi
      // ochilganda (bir vaqtda ~20 ta analitika so'rovi) yig'indi vaqt
      // analytics'ning 2,5 s «finance» chegarasidan oshib, «Kassa balansi»
      // «Ma'lumotni yuklab bo'lmadi» bo'lardi. Faqat
      // `findBranchCashExceedingPayable` settlement natijasini kutadi.
      //
      // Perf/unbounded (audit): market kassalari SQL SUM bilan (har qator
      // emas). ⚠️ G1 / financial-balance-lists: ro'yxat faqat
      // `include_party_lists` bilan, chegaralangan va nol balanslarsiz
      // (`listNonZeroCashboxesWithOwners`) — /financial-balance sahifasi uchun.
      const [
        mainCashbox,
        marketCashboxTotal,
        settlementResponse,
        providerOutstanding,
        courierCashboxTotal,
        branchCashboxTotal,
        [courierList, marketList],
      ] = await Promise.all([
        this.ensureMainCashbox(),
        this.sumCashboxBalanceByType(Cashbox_type.FOR_MARKET),
        rmqSend<{
          data?: {
            chain_receivable?: number;
            branch_receivable?: number;
            hq_receivable?: number;
            market_payable?: number;
            // Kargo qo'lidagi naqd, order daftari bo'yicha.
            provider_held?: number;
            branches?: Array<{ branch_id: string; amount: number }>;
            markets?: Array<{ market_id: string; amount: number }>;
            // znD3KaZL — taqsimlanmagan qoldiq (faqat ko'rsatkich).
            unapplied_carry?: unknown;
          };
        }>(
          this.orderClient,
          { cmd: 'order.settlement.financial_balance_summary' },
          {},
        ),
        /**
         * Kargolarning qarzi (audit M5). Kargo orqali sotilgan buyurtmada
         * marketga qarz darhol yoziladi, naqd esa kargoda qoladi — uning
         * qarama-qarshi tomoni aynan shu qarz. Hisobga olinmasa balans o'sha
         * summaga manfiyga og'ib turardi. Integration servisi javob bermasa 0
         * olinadi: bu ko'rsatkich hisobotni to'xtatib qo'ymasligi kerak.
         */
        rmqSend<{ data?: { outstanding_amount?: number } }>(
          this.integrationClient,
          { cmd: 'integration.receivable.outstanding_total' },
          {},
        )
          .then((res) => Number(res?.data?.outstanding_amount ?? 0) || 0)
          .catch(() => 0),
        this.sumCashboxBalanceByType(Cashbox_type.FOR_COURIER),
        this.sumCashboxBalanceByType(Cashbox_type.BRANCH),
        // G1 / financial-balance-lists — jami bilan BIR XIL filtr (faol
        // kassa, turi bo'yicha), nol balanslar tashlanadi: Σ ro'yxat == jami.
        includePartyLists
          ? Promise.all([
              this.listNonZeroCashboxesWithOwners(Cashbox_type.FOR_COURIER),
              this.listNonZeroCashboxesWithOwners(Cashbox_type.FOR_MARKET),
            ])
          : Promise.resolve([null, null] as const),
      ]);
      const settlement = settlementResponse?.data ?? {};

      /**
       * ⚠️ AUDIT M1 — KOMPANIYA HOLATI FORMULASI.
       *
       * Eski formula: `main + branch_receivable − market_payable`. Ikki xato
       * bor edi: (1) `branch_receivable` faqat filialga bog'langan
       * buyurtmalarni hisoblardi, HQ kuryerlaridagi pul esa umuman
       * ko'rinmasdi; (2) `couriersTotalBalanse` javobda 0 deb qotib qolgan
       * edi. Marketga qarz esa sotuv paytida darhol yozilgani uchun, natija
       * har bir "yo'ldagi" buyurtma qiymatiga manfiyga og'ardi — ya'ni
       * kompaniya o'zini yo'q qarz bilan ko'rsatardi.
       *
       * Yangi formula har somni AYNAN BIR MARTA sanaydi:
       *
       *   holat = MAIN + zanjirdagi qarz − marketga qarz
       *
       * `zanjirdagi qarz` (`chain_receivable`) — sotilgan, lekin hali HQ'ga
       * yetib kelmagan pul: kuryerda ham, filialda ham bo'lishi mumkin, lekin
       * buyurtma boshiga bir marta hisoblanadi (`order_settlement.branch_amount`,
       * holati PENDING yoki COURIER_SETTLED). Shu bois kassa yig'indilari
       * (kuryer/filial) bu yerga QO'SHILMAYDI — ular ayni pulning ikkinchi
       * ko'rinishi.
       *
       * Kassa yig'indilari operatsion ko'rinish sifatida javobda qoladi.
       */
      const chainReceivable = Number(
        settlement.chain_receivable ?? settlement.branch_receivable ?? 0,
      );
      /**
       * Kargo puli bir marta sanaladi: `chainReceivable` uni o'z ichiga
       * olmaydi, ikki manbadan kattasi olinadi. `provider_receivables`
       * daftardan kam bo'lishi mumkin (sotuv javobi yo'qolgan, bekor qilish
       * rad etilgan, integratsiya javob bermagan): marketga qarz o'sha pul
       * bilan yozilgan, demak u holatda sanalishi kerak.
       */
      const providerReceivable = Math.max(
        providerOutstanding,
        Number(settlement.provider_held ?? 0) || 0,
      );
      const branchReceivable = Number(settlement.branch_receivable ?? 0);
      const hqReceivable = Number(settlement.hq_receivable ?? 0);
      const marketPayable = marketCashboxTotal;
      const difference = chainReceivable + providerReceivable - marketPayable;
      const currentSituation = Number(mainCashbox.balance) + difference;
      const branchCashExceedingPayable =
        await this.findBranchCashExceedingPayable(settlement.branches ?? []);

      return this.successRes(
        {
          currentSituation,
          main: mainCashbox,
          chain: {
            chainReceivable,
            branchReceivable,
            hqReceivable,
            // Kargolar qo'lidagi, hali hisob-kitob qilinmagan naqd.
            providerReceivable,
          },
          branches: {
            branchReceivable,
            // Filiallar JISMONAN ushlab turgan naqd (kuryerdan qabul qilingan,
            // HQ'ga hali topshirilmagan). Holat formulasiga kirmaydi —
            // u allaqachon `chainReceivable` ichida.
            branchCashboxTotal,
            items: settlement.branches ?? [],
            /**
             * NAZORAT (Andijon E2E, 03avx8hG): kassasidagi naqd "berilishi
             * kerak" dan KO'P filiallar. Daftar to'g'ri bo'lsa filial HQ'ga
             * qarzidan ortiq naqd ushlab turmaydi — ortiqcha qism daftarda
             * yo'q pul (jonli: filial 13 kassasida 280 000, qarzi 0, bu summa
             * holat raqamlarining hech birida ko'rinmasdi).
             */
            cashExceedingPayable: branchCashExceedingPayable,
          },
          markets: {
            marketPayable,
            marketsTotalBalans: -marketPayable,
            /**
             * G1 / financial-balance-lists — prod'da "Marketlar 0 ta", lekin
             * "jami -240 000": d3c83af6 bu ro'yxatni "hech bir klient
             * o'qimaydi" deb olib tashlagan, holbuki frontend aynan
             * `allMarketCashboxes` dan ro'yxat chizadi. `balance` — kassaning
             * IMZOLI balansi (musbat = marketga qarzmiz, manfiy = market
             * bizga qarzdor); Σ balance == `marketPayable`.
             */
            ...(marketList
              ? {
                  allMarketCashboxes: marketList.items,
                  nonZeroCount: marketList.nonZeroCount,
                  truncated: marketList.truncated,
                }
              : {}),
          },
          couriers: {
            // G1 / financial-balance-lists — ilgari doim `[]` deb qotirilgan
            // edi ("Kuryerlar 0 ta", lekin "jami 90 000"). Flag'siz
            // chaqiruvda shakl avvalgidek (`[]`) qoladi.
            allCourierCashboxes: courierList?.items ?? [],
            // Kuryerlar qo'lidagi yig'indi qarz — ma'lumot uchun (ilgari
            // 0 deb qotib qolgan edi).
            couriersTotalBalanse: courierCashboxTotal,
            ...(courierList
              ? {
                  nonZeroCount: courierList.nonZeroCount,
                  truncated: courierList.truncated,
                }
              : {}),
          },
          /**
           * znD3KaZL — "Taqsimlanmagan qoldiq": kassada yuqoriga ko'chgan,
           * lekin FIFO hali hech bir BUTUN buyurtmani yopmagan naqd
           * (`order_settlement_carry`, bo'g'in bo'yicha). Keyingi to'lovga
           * qo'shiladi. ⚠️ Holat formulasiga KIRMAYDI — `chainReceivable` uni
           * allaqachon ayirgan, marketga qarz esa kassadan olinadi (to'lov u
           * yerda aks etgan); qo'shish ayni pulni ikki marta sanash bo'lardi.
           */
          unappliedCarry: this.normalizeUnappliedCarry(
            settlement.unapplied_carry,
          ),
          difference,
          formula:
            'main_cashbox + chain_receivable + provider_receivable - market_cashbox_payable',
        },
        200,
        'Financial balance infos',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  // ===========================================================================
  // Operator earnings & payments
  // ===========================================================================

  /**
   * Record the commission an operator earned for a sold order. Triggered by
   * order-service via outbox when an order transitions into a sold state.
   *
   * Idempotent: keyed on order_id (UNIQUE). Re-delivery, or an order bouncing
   * SOLD↔PARTLY_PAID, updates the existing row instead of inserting a duplicate.
   * The commission rule is read from the operator's identity profile and
   * snapshotted onto the row so later config changes don't rewrite history.
   *
   * No commission config (or zero value) → no-op. The operator simply earns
   * nothing on this order; that is not an error.
   */
  async recordOperatorEarning(input: {
    order_id: string;
    operator_id?: string | null;
    market_id?: string | null;
    total_price?: number | null;
  }) {
    try {
      this.assertBigIntId(input.order_id, 'order_id');
      const operatorId = input.operator_id ? String(input.operator_id) : null;
      if (!operatorId || !/^\d+$/.test(operatorId)) {
        // Orders without an operator (e.g. admin-created) earn no commission.
        return this.successRes(null, 200, 'no operator — earning skipped');
      }

      // D3: stavka buyurtma marketidagi a'zolikdan (operator, market).
      const operator = await this.fetchOperatorCommission(
        operatorId,
        input.market_id ? String(input.market_id) : null,
      );
      const totalPrice = Number(input.total_price ?? 0);
      const amount = this.computeCommission(
        operator?.commission_type ?? null,
        Number(operator?.commission_value ?? 0),
        totalPrice,
      );

      if (amount <= 0) {
        // Operator has no/zero commission for this order — nothing to record.
        // If a prior earning somehow exists (commission later zeroed), leave it;
        // recompute only happens on explicit re-sale with a real amount.
        return this.successRes(null, 200, 'zero commission — earning skipped');
      }

      const existing = await this.earningRepo.findOne({
        where: { order_id: String(input.order_id) },
      });

      if (existing) {
        const before = {
          amount: existing.amount,
          isDeleted: existing.isDeleted,
        };
        existing.amount = amount;
        existing.operator_id = operatorId;
        existing.market_id = input.market_id
          ? String(input.market_id)
          : existing.market_id;
        // Rollback qatorni soft-delete qilgan bo'lsa, qayta sotuvda daromad
        // qaytadi: `findOne` o'chirilgan qatorni ham topadi, ya'ni yangi qator
        // yozilmaydi va operator bu buyurtma daromadini yo'qotardi.
        existing.isDeleted = false;
        existing.commission_type = operator?.commission_type ?? null;
        existing.commission_value = Number(operator?.commission_value ?? 0);
        existing.order_total_price = totalPrice;
        const saved = await this.earningRepo.save(existing);
        await this.activityLog.logChange({
          entity_type: 'OperatorEarning',
          entity_id: saved.id,
          old_value: before,
          new_value: { amount: saved.amount, isDeleted: saved.isDeleted },
          metadata: { order_id: input.order_id, operator_id: operatorId },
        });
        return this.successRes(saved, 200, 'operator earning updated');
      }

      const entity = this.earningRepo.create({
        operator_id: operatorId,
        order_id: String(input.order_id),
        market_id: input.market_id ? String(input.market_id) : null,
        amount,
        commission_type: operator?.commission_type ?? null,
        commission_value: Number(operator?.commission_value ?? 0),
        order_total_price: totalPrice,
      });
      const saved = await this.earningRepo.save(entity);
      await this.activityLog.log({
        entity_type: 'OperatorEarning',
        entity_id: saved.id,
        action: ActivityAction.CREATED,
        new_value: {
          amount,
          operator_id: operatorId,
          order_id: input.order_id,
        },
        metadata: { commission_type: saved.commission_type },
      });
      return this.successRes(saved, 201, 'operator earning recorded');
    } catch (error) {
      // Unique violation = a concurrent delivery already inserted this order's
      // earning. That's the idempotency guarantee working — treat as success.
      if (
        error instanceof QueryFailedError &&
        (error as QueryFailedError & { code?: string }).code === '23505'
      ) {
        const existing = await this.earningRepo.findOne({
          where: { order_id: String(input.order_id) },
        });
        return this.successRes(
          existing,
          200,
          'operator earning already recorded',
        );
      }
      this.toRpcError(error);
    }
  }

  /**
   * Remove an operator earning when its order is rolled back out of a sold
   * state (e.g. WAITING again). Soft-deletes so the audit trail is preserved.
   */
  async removeOperatorEarning(input: { order_id: string }) {
    try {
      this.assertBigIntId(input.order_id, 'order_id');
      const existing = await this.earningRepo.findOne({
        where: { order_id: String(input.order_id) },
      });
      if (!existing) {
        return this.successRes(null, 200, 'no earning to remove');
      }
      // Soft delete via the BaseEntity flag (Elchi convention — entities use
      // `is_deleted` rather than a DeleteDateColumn). Balance queries below
      // already filter is_deleted=false, so this drops it from the total.
      existing.isDeleted = true;
      await this.earningRepo.save(existing);
      await this.activityLog.log({
        entity_type: 'OperatorEarning',
        entity_id: existing.id,
        action: ActivityAction.DELETED,
        old_value: { amount: existing.amount },
        metadata: { order_id: input.order_id, reason: 'order rolled back' },
      });
      return this.successRes(null, 200, 'operator earning removed');
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * 2026-11-20 — `finance.operator.earning.backfill` (ega: «operator nomidan
   * yaratilgan buyurtmalarga xizmat haqqi yozilmayapti»). Sotuvda operatorning
   * komissiyasi belgilanmagan bo'lsa `recordOperatorEarning` hech narsa
   * yozmaydi («zero commission — earning skipped») va keyin komissiya
   * belgilansa ham o'tgan sotuvlar QAYTA hisoblanmaydi. Bu — market O'ZI
   * so'raganda o'sha sotuvlarga JORIY stavka bo'yicha yozish:
   *  - faqat daftarda UMUMAN qatori yo'q buyurtmalar (o'chirilgan — rollback
   *    qilingan — qatori bor buyurtma tegilmaydi; mavjud snapshotlar
   *    o'zgarmaydi);
   *  - buyurtmalar ro'yxatini gateway order-service'dan beradi (shu market,
   *    shu operator, hozir sotilgan holatda);
   *  - `dry_run` — hech narsa yozmay, nechta va qancha;
   *  - `ON CONFLICT (order_id) DO NOTHING` — parallel sotuv yozuvi yoki
   *    takroriy so'rov ikkinchi qator ochmaydi (idempotent).
   * Elchi kassasiga ta'sir yo'q (F2qp6FtE: operatorga market o'zi to'laydi).
   */
  async backfillOperatorEarnings(input: {
    operator_id: string;
    orders?: Array<{
      order_id?: unknown;
      total_price?: unknown;
      market_id?: unknown;
    }>;
    dry_run?: boolean;
    requested_by?: { id?: string | null; role?: string | null };
  }) {
    try {
      this.assertBigIntId(input?.operator_id, 'operator_id');
      const operatorId = String(input.operator_id);
      const asText = (value: unknown) =>
        typeof value === 'string' || typeof value === 'number'
          ? String(value).trim()
          : '';
      const byId = new Map<
        string,
        { order_id: string; total_price: number; market_id: string | null }
      >();
      for (const raw of Array.isArray(input?.orders) ? input.orders : []) {
        const orderId = asText(raw?.order_id);
        if (!/^[1-9]\d{0,18}$/.test(orderId) || byId.has(orderId)) continue;
        const price = Number(raw?.total_price ?? 0);
        const marketId = asText(raw?.market_id);
        byId.set(orderId, {
          order_id: orderId,
          total_price: Number.isFinite(price) && price > 0 ? price : 0,
          market_id: /^[1-9]\d{0,18}$/.test(marketId) ? marketId : null,
        });
      }
      if (byId.size > 5000) {
        throw new RpcException({
          statusCode: 400,
          message: "orders ko'pi bilan 5000 ta",
        });
      }
      const orders = [...byId.values()];
      // D3: stavka har buyurtma marketidagi a'zolikdan (gateway bitta market
      // buyurtmalarini yuboradi — odatda bitta so'rov).
      const rates = new Map<
        string,
        { commission_type: string | null; commission_value: number } | null
      >();
      for (const marketKey of new Set(
        orders.map((order) => order.market_id ?? ''),
      )) {
        rates.set(
          marketKey,
          await this.fetchOperatorCommission(operatorId, marketKey || null),
        );
      }
      const rateOf = (order: { market_id: string | null }) =>
        rates.get(order.market_id ?? '') ?? null;
      const firstRate = orders.length ? rateOf(orders[0]) : null;
      const commissionType = firstRate?.commission_type ?? null;
      const commissionValue = Number(firstRate?.commission_value ?? 0);

      const existing = orders.length
        ? await this.earningRepo.find({
            // `is_deleted` ham — rollback qilingan qator tegilmaydi.
            where: { order_id: In(orders.map((order) => order.order_id)) },
            select: { id: true, order_id: true },
          })
        : [];
      const recorded = new Set(existing.map((row) => String(row.order_id)));
      const missing = orders.filter((order) => !recorded.has(order.order_id));
      const rows = missing
        .map((order) => ({
          order,
          amount:
            Math.round(
              this.computeCommission(
                rateOf(order)?.commission_type ?? null,
                Number(rateOf(order)?.commission_value ?? 0),
                order.total_price,
              ) * 100,
            ) / 100,
        }))
        .filter((row) => row.amount > 0);
      const amountCents = rows.reduce(
        (sum, row) => sum + Math.round(row.amount * 100),
        0,
      );
      const summary = {
        operator_id: operatorId,
        sold_orders: orders.length,
        already_recorded: orders.length - missing.length,
        missing: missing.length,
        commission_type: commissionType,
        commission_value: commissionValue,
        // Joriy stavka bilan yoziladigan (yoki yozilgan) qatorlar va summa.
        to_record: rows.length,
        amount: amountCents / 100,
      };
      if (input?.dry_run === true || rows.length === 0) {
        return this.successRes(
          { ...summary, created: 0, dry_run: input?.dry_run === true },
          200,
          'operator earnings backfill preview',
        );
      }

      const inserted = await this.earningRepo
        .createQueryBuilder()
        .insert()
        .into(OperatorEarning)
        .values(
          rows.map(({ order, amount }) => ({
            operator_id: operatorId,
            order_id: order.order_id,
            market_id: order.market_id,
            amount,
            commission_type: rateOf(order)?.commission_type ?? null,
            commission_value: Number(rateOf(order)?.commission_value ?? 0),
            order_total_price: order.total_price,
          })),
        )
        .orIgnore()
        .returning(['id', 'amount', 'order_id'])
        .execute();
      const insertedRows = Array.isArray(inserted.raw)
        ? (inserted.raw as Array<{
            id?: unknown;
            amount?: unknown;
            order_id?: unknown;
          }>)
        : [];
      const createdCents = insertedRows.reduce(
        (sum, row) => sum + Math.round(Number(row.amount ?? 0) * 100),
        0,
      );
      await this.activityLog.log({
        entity_type: 'OperatorEarning',
        entity_id: operatorId,
        action: ActivityAction.CREATED,
        new_value: { created: insertedRows.length, amount: createdCents / 100 },
        metadata: {
          reason: 'backfill',
          operator_id: operatorId,
          // Audit: qaysi market(lar) buyurtmalari uchun yozildi.
          market_ids: [...rates.keys()].filter(Boolean),
          commission_type: commissionType,
          commission_value: commissionValue,
          requested_by_id: input?.requested_by?.id ?? null,
          requested_by_role: input?.requested_by?.role ?? null,
        },
      });
      return this.successRes(
        {
          ...summary,
          created: insertedRows.length,
          created_amount: createdCents / 100,
          // Audit 2026-11-22 #8: gateway yozilganlarni order-service'da qayta
          // tekshiradi — ro'yxat olingandan keyin sotuvdan chiqqan buyurtma
          // (rollback'i yozuvdan OLDIN kelib, «o'chiradigan qator yo'q» bo'lgan)
          // ulushi shu ro'yxat bo'yicha olib tashlanadi.
          created_order_ids: insertedRows
            .map((row) =>
              typeof row.order_id === 'string' ||
              typeof row.order_id === 'number'
                ? String(row.order_id)
                : '',
            )
            .filter((id) => id !== ''),
          dry_run: false,
        },
        200,
        'operator earnings backfilled',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /**
   * ESKI yo'l (F2qp6FtE, ega qarori 2026-11-16): superadmin operatorga
   * Asosiy kassadan naqd to'lardi («Maosh» xarajati). Endi market o'z
   * operatoriga O'ZI to'laydi va buni kassasiz yozadi
   * (`OperatorPaymentService.record`, `POST /finance/operator-payments` —
   * faqat MARKET). Gateway yo'li olib tashlandi; bu handler faqat deploy
   * oynasidagi eski gateway uchun qoldi — pulga tegmasdan 410 qaytaradi.
   * Eski to'lovlar (va ularning kassa/daftar qatorlari) o'zgarmaydi.
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  async createOperatorPayment(): Promise<never> {
    throw new RpcException({
      statusCode: 410,
      message:
        "Operatorga to'lovni endi market o'zi «Operatorlar» sahifasida yozadi — Elchi kassasidan to'lanmaydi",
    });
  }

  /**
   * Operator balance = SUM(non-deleted earnings) - SUM(non-deleted,
   * non-cancelled payments). Musbat — operatorga hali to'lanmagan qoldiq;
   * manfiy — ortiqcha to'langan (avans; F2qp6FtE — market qoldiqdan ko'p
   * yozishi mumkin). Eski Elchi to'lovlari ham «to'langan» ga kiradi.
   */
  async findOperatorBalance(
    input: { operator_id: string; market_id?: string | null },
    // Tranzaksiya ichidan chaqirilganda — o'sha ulanish.
    manager?: EntityManager,
  ) {
    try {
      this.assertBigIntId(input.operator_id, 'operator_id');
      const operatorId = String(input.operator_id);
      // 3-bosqich: operator bir nechta marketda — har marketga alohida qoldiq
      // (har market o'z ulushini o'zi to'laydi, D3). `market_id` berilsa —
      // faqat shu market; javobda doim `by_market` (market_id NULL — eski,
      // biriktirilmagan qatorlar).
      const marketId =
        input.market_id != null && String(input.market_id).trim() !== ''
          ? String(input.market_id).trim()
          : null;
      if (marketId) {
        this.assertBigIntId(marketId, 'market_id');
      }
      const earningRepo = manager
        ? manager.getRepository(OperatorEarning)
        : this.earningRepo;
      const paymentRepo = manager
        ? manager.getRepository(OperatorPayment)
        : this.paymentRepo;

      const earnedQb = earningRepo
        .createQueryBuilder('e')
        .select('e.market_id::text', 'market_id')
        .addSelect('COALESCE(SUM(e.amount), 0)', 'total')
        .where('e.operator_id = :operatorId', { operatorId })
        .andWhere('e.is_deleted = false');
      const paidQb = paymentRepo
        .createQueryBuilder('p')
        .select('p.market_id::text', 'market_id')
        .addSelect('COALESCE(SUM(p.amount), 0)', 'total')
        .where('p.operator_id = :operatorId', { operatorId })
        .andWhere('p.is_deleted = false')
        // F2qp6FtE: bekor qilingan yozuv «to'langan» ga kirmaydi.
        .andWhere('p.cancelled_at IS NULL');
      if (marketId) {
        earnedQb.andWhere('e.market_id = :marketId', { marketId });
        paidQb.andWhere('p.market_id = :marketId', { marketId });
      }
      const [earnedRows, paidRows] = await Promise.all([
        earnedQb
          .groupBy('e.market_id')
          .getRawMany<{ market_id: string | null; total: string }>(),
        paidQb
          .groupBy('p.market_id')
          .getRawMany<{ market_id: string | null; total: string }>(),
      ]);

      // Tiyin aniqligida (suzuvchi nuqta qoldig'i — 0.30000000000000004 emas).
      const cents = (value: string) => Math.round(Number(value ?? 0) * 100);
      const byMarket = new Map<string, { earned: number; paid: number }>();
      const bucket = (key: string | null) => {
        const id = key ?? '';
        const found = byMarket.get(id) ?? { earned: 0, paid: 0 };
        byMarket.set(id, found);
        return found;
      };
      for (const row of earnedRows)
        bucket(row.market_id).earned += cents(row.total);
      for (const row of paidRows)
        bucket(row.market_id).paid += cents(row.total);
      let earnedCents = 0;
      let paidCents = 0;
      const markets = [...byMarket.entries()]
        .sort(([a], [b]) =>
          a === '' ? 1 : b === '' ? -1 : Number(BigInt(a) - BigInt(b)),
        )
        .map(([id, sums]) => {
          earnedCents += sums.earned;
          paidCents += sums.paid;
          return {
            market_id: id || null,
            earned: sums.earned / 100,
            paid: sums.paid / 100,
            balance: (sums.earned - sums.paid) / 100,
          };
        });

      return this.successRes(
        {
          operator_id: operatorId,
          ...(marketId ? { market_id: marketId } : {}),
          earned: earnedCents / 100,
          paid: paidCents / 100,
          balance: (earnedCents - paidCents) / 100,
          by_market: markets,
        },
        200,
        'operator balance',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async listOperatorEarnings(input: {
    operator_id: string;
    /** 3-bosqich: faqat shu market yozuvlari (market sahifasi doim beradi). */
    market_id?: string | null;
    limit?: number;
    offset?: number;
  }) {
    try {
      this.assertBigIntId(input.operator_id, 'operator_id');
      const marketId = this.optionalMarketId(input.market_id);
      const take = Math.min(Math.max(Number(input.limit ?? 50), 1), 200);
      const skip = Math.max(Number(input.offset ?? 0), 0);
      const [rows, total] = await this.earningRepo.findAndCount({
        where: {
          operator_id: String(input.operator_id),
          isDeleted: false,
          ...(marketId ? { market_id: marketId } : {}),
        },
        // Audit 2026-11-22 #23: backfill bitta INSERT bilan yozadi — hamma
        // qatorda createdAt bir xil; `id` siz LIMIT/OFFSET sahifalari bir-
        // biriga kirib ketadi (takror / yo'qolgan qatorlar).
        order: { createdAt: 'DESC', id: 'DESC' },
        take,
        skip,
      });
      return this.successRes(
        { rows, total, limit: take, offset: skip },
        200,
        'operator earnings',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async listOperatorPayments(input: {
    operator_id: string;
    /** 3-bosqich: faqat shu market to'lovlari. */
    market_id?: string | null;
    limit?: number;
    offset?: number;
  }) {
    try {
      this.assertBigIntId(input.operator_id, 'operator_id');
      const marketId = this.optionalMarketId(input.market_id);
      const take = Math.min(Math.max(Number(input.limit ?? 50), 1), 200);
      const skip = Math.max(Number(input.offset ?? 0), 0);
      const [rows, total] = await this.paymentRepo.findAndCount({
        where: {
          operator_id: String(input.operator_id),
          isDeleted: false,
          ...(marketId ? { market_id: marketId } : {}),
        },
        // F2qp6FtE: to'lov sanasi bo'yicha (market o'tgan kunga yozishi mumkin).
        order: { paid_at: 'DESC', id: 'DESC' },
        take,
        skip,
      });
      return this.successRes(
        {
          // Eski shakl saqlanadi (createdAt, amount, note …) + F2qp6FtE:
          // `paid_at`, `source`, `status`, bekor qilish maydonlari. Ichki
          // `idempotency_key` va xodim id'lari qaytmaydi.
          rows: rows.map((row) => {
            const view: Partial<OperatorPayment> & { status: string } = {
              ...row,
              status: row.cancelled_at ? 'cancelled' : 'active',
            };
            delete view.idempotency_key;
            delete view.cancelled_by_id;
            return view;
          }),
          total,
          limit: take,
          offset: skip,
        },
        200,
        'operator payments',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  private computeCommission(
    type: string | null,
    value: number,
    totalPrice: number,
  ): number {
    if (!type || !Number.isFinite(value) || value <= 0) {
      return 0;
    }
    // `type` arrives as a raw string from identity; narrow to the enum for a
    // type-safe comparison.
    const commissionType = type as Commission_type;
    if (commissionType === Commission_type.PERCENT) {
      const price = Number.isFinite(totalPrice) ? Math.max(totalPrice, 0) : 0;
      return Math.max((price * value) / 100, 0);
    }
    if (commissionType === Commission_type.FIXED) {
      return Math.max(value, 0);
    }
    return 0;
  }

  /** Ixtiyoriy market filtri: bo'sh — null; noto'g'ri — 400. */
  private optionalMarketId(value: unknown): string | null {
    const marketId =
      typeof value === 'string' || typeof value === 'number'
        ? String(value).trim()
        : '';
    if (!marketId && (value == null || typeof value === 'string')) {
      return null;
    }
    this.assertBigIntId(marketId, 'market_id');
    return marketId;
  }

  /**
   * Operator komissiya stavkasi. D3 (har market alohida): `marketId` berilsa
   * avval identity a'zoligidan (`identity.market_operator.commission` —
   * operator marketdan chiqarilgan bo'lsa ham o'sha market stavkasi). A'zolik
   * topilmasa yoki eski identity bu RPC'ni bilmasa — eski yo'l: operator
   * qatoridagi yagona stavka (`find_by_id`, o'tish davrida a'zolik bilan bir
   * xil). Boshqa xato — yuqoriga (outbox qayta urinadi, noto'g'ri stavka
   * snapshot qilinmaydi).
   */
  private async fetchOperatorCommission(
    operatorId: string,
    marketId?: string | null,
  ): Promise<{
    commission_type: string | null;
    commission_value: number;
  } | null> {
    if (marketId && /^\d+$/.test(marketId)) {
      const membership = await rmqSend<{
        found?: boolean;
        commission_type?: string | null;
        commission_value?: number | null;
      }>(
        this.identityClient,
        { cmd: 'identity.market_operator.commission' },
        { operator_id: operatorId, market_id: marketId },
      ).catch((err: unknown) => {
        if (isNoMessageHandler(err)) {
          return null;
        }
        this.logger.warn(
          `fetchOperatorCommission (membership) failed for operator ${operatorId}, market ${marketId}: ${(err as Error)?.message ?? String(err)}`,
        );
        throw err;
      });
      if (membership?.found === true) {
        return {
          commission_type: membership.commission_type ?? null,
          commission_value: Number(membership.commission_value ?? 0),
        };
      }
    }
    try {
      const res = await rmqSend<{
        data?: {
          commission_type?: string | null;
          commission_value?: number | null;
        };
      }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_id' },
        // (i76gGjyq) Operator buyurtmani olgandan keyin o'chirilgan bo'lishi
        // mumkin — komissiya baribir yoziladi (aks holda 404 outbox'ni
        // cheksiz qayta urardi).
        { id: operatorId, include_deleted: true },
      );
      const user = res?.data;
      if (!user) {
        return null;
      }
      return {
        commission_type: user.commission_type ?? null,
        commission_value: Number(user.commission_value ?? 0),
      };
    } catch (err) {
      // If identity is unreachable we can't compute commission. Log and skip —
      // the earning event will be retried by the outbox publisher.
      this.logger.warn(
        `fetchOperatorCommission failed for operator ${operatorId}: ${(err as Error).message}`,
      );
      throw err;
    }
  }

  // ===========================================================================
  // Financial balance ledger (company-wide P&L)
  // ===========================================================================

  // Advisory lock key — serialises ledger appends so balance_before/after of
  // concurrent writers can't interleave and corrupt the running total.
  private static readonly FBH_ADVISORY_LOCK_KEY =
    FINANCIAL_BALANCE_ADVISORY_LOCK_KEY;

  /**
   * zTYaGWui — daftar zanjirining davomi: oxirgi TIRIK (`is_deleted = false`)
   * qatorning `balance_after`i. O'quvchilar (`findFinancialBalanceHistory`,
   * `getCurrentFinancialBalance`) aynan shu filtr bilan "oxirgi" qatorni
   * oladi — yozuvchi ham shunday qilmasa, oxirgi qator soft-delete qilinganda
   * yangi yozuv o'chirilgan qatordan davom etib, zanjir ikkiga bo'linardi.
   * ⚠️ FAQAT FBH advisory qulfi ostida chaqiriladi (ketma-ketlik).
   */
  private async lastLiveFinancialBalance(
    manager: EntityManager,
  ): Promise<number> {
    const last = await manager.findOne(FinancialBalanceHistory, {
      where: { isDeleted: false },
      order: { id: 'DESC' },
    });
    return Number(last?.balance_after ?? 0);
  }

  /**
   * IgR4FVsR — chaqiruvchining tranzaksiyasi ICHIDA P&L daftariga yozuv
   * qo'shish (commit/rollback chaqiruvchida). `recordFinancialBalance` bilan
   * bir xil qoida: advisory qulf ostida oxirgi qatordan `balance_after`
   * olinadi. Qulf tartibi: avval kassa qatori (chaqiruvchi), keyin FBH qulfi
   * — operator to'lovi bilan bir xil, teskari tartib yo'q.
   */
  private async appendFinancialBalanceInTx(
    manager: EntityManager,
    input: {
      amount: number;
      source_type: FinancialSource_type;
      dedup_key: string;
      related_user_id?: string | null;
      comment?: string | null;
      created_by?: string | null;
      expense_category?: ExpenseCategory | null;
    },
  ): Promise<FinancialBalanceHistory> {
    await manager.query('SELECT pg_advisory_xact_lock($1::bigint)', [
      FinanceServiceService.FBH_ADVISORY_LOCK_KEY.toString(),
    ]);
    const balanceBefore = await this.lastLiveFinancialBalance(manager);
    const amount = Number(input.amount);
    return manager.save(
      manager.create(FinancialBalanceHistory, {
        amount,
        balance_before: balanceBefore,
        balance_after: balanceBefore + amount,
        source_type: input.source_type,
        dedup_key: input.dedup_key,
        order_id: null,
        related_user_id: input.related_user_id
          ? String(input.related_user_id)
          : null,
        comment: input.comment ?? null,
        created_by: input.created_by ? String(input.created_by) : null,
        expense_category: input.expense_category ?? null,
      }),
    );
  }

  /**
   * Append an entry to the financial-balance ledger. The running balance is
   * derived from the previous row, so writes MUST be serialised — a pg
   * advisory lock pins the critical section to one writer at a time.
   *
   * Idempotent for order-sourced entries: SELL_PROFIT/CORRECTION carry an
   * order_id, and a (source_type, order_id) pair is recorded at most once.
   * Re-delivery of the outbox event returns the existing row.
   */
  async recordFinancialBalance(input: {
    amount: number;
    source_type: FinancialSource_type;
    order_id?: string | null;
    related_user_id?: string | null;
    comment?: string | null;
    created_by?: string | null;
    /**
     * Urinish tokeni (audit M4). Bo'sh bo'lsa — eski xatti-harakat: buyurtma
     * boshiga bitta yozuv. To'lgan bo'lsa — ayni token bilan kelgan takroriy
     * so'rov bir marta yoziladi, boshqa token esa yangi yozuv ochadi (sotuv →
     * rollback → qayta sotuv zanjiri uchun).
     */
    dedup_key?: string | null;
    /** ljVOuNz4 — ixtiyoriy (majburiylik gateway'da, ichki oqimlar yubormaydi). */
    expense_category?: ExpenseCategory | null;
  }) {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount === 0) {
      // A zero-impact event has nothing to ledger.
      return this.successRes(null, 200, 'zero amount — ledger entry skipped');
    }
    /**
     * Buyurtma qo'shimcha xarajati daftarga yozilmaydi (ega 2026-12-06):
     * kompaniya pulini o'zgartirmaydi, faqat «Daftar qoldig'i»ni buzardi.
     * order-service endi yubormaydi; bu — eski koddan qolgan outbox
     * xabarlari (deploy oralig'i) uchun. 200: outbox qayta urmasin.
     */
    if (isExtraCostLedgerEntry(input)) {
      this.logger.warn(
        `extra cost ledger entry dropped (${input.source_type}, order ${input.order_id ?? '-'})`,
      );
      return this.successRes(
        null,
        200,
        'extra cost is not a ledger entry — skipped',
      );
    }

    // ljVOuNz4 — manba qoidasi: `salary` avtomatik, kirim/tuzatish NULL; RMQ
    // payload'idagi yot qiymat Postgres 500'i emas, 400.
    const category = resolveLedgerExpenseCategory(
      input.source_type,
      input.expense_category,
    );
    if (category.message) {
      throw new RpcException({ statusCode: 400, message: category.message });
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      await queryRunner.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        FinanceServiceService.FBH_ADVISORY_LOCK_KEY.toString(),
      ]);

      /**
       * Idempotentlik. Buyurtmaga bog'langan yozuvlar (source_type, order_id,
       * dedup_key) bo'yicha; buyurtmasiz yozuvlar (investor foydasi, operator
       * to'lovi kabi) esa (source_type, dedup_key) bo'yicha — ilgari ular
       * umuman dedup qilinmasdi va ikki marta bosilgan tugma daftarga ikkita
       * chiqim yozib qo'yishi mumkin edi. Yuqoridagi advisory qulf barcha FBH
       * yozuvlarini ketma-ketlashtirgani uchun bu tekshiruv poygaga chidamli.
       */
      const dedupKey = String(input.dedup_key ?? '');
      if (!dedupKey && !input.order_id) {
        this.logger.warn('financial balance entry without dedup_key');
      }
      if (input.order_id || dedupKey) {
        const existing = await queryRunner.manager.findOne(
          FinancialBalanceHistory,
          {
            where: {
              order_id: input.order_id ? String(input.order_id) : IsNull(),
              source_type: input.source_type,
              dedup_key: dedupKey,
            },
          },
        );
        if (existing) {
          // (cSNJN7GP) Kalit boshqa summa/izoh bilan qayta ishlatilsa — 409.
          // Faqat BUYURTMASIZ (qo'lda/to'lov) yozuvlarda: buyurtma
          // yozuvlari outbox'dan keladi va ularning takroriy yetkazilishi
          // avvalgidek jim 200 (409 outbox'ni 10 marta qayta urib DLQ'ga
          // tashlardi).
          if (
            dedupKey &&
            !input.order_id &&
            (Math.round(Number(existing.amount) * 100) !==
              Math.round(amount * 100) ||
              String(existing.created_by ?? '') !==
                String(input.created_by ?? '') ||
              String(existing.related_user_id ?? '') !==
                String(input.related_user_id ?? '') ||
              String(existing.comment ?? '') !== String(input.comment ?? '') ||
              String(existing.expense_category ?? '') !==
                String(category.category ?? ''))
          ) {
            throw new RpcException({
              statusCode: 409,
              message:
                'Idempotency-Key boshqa yozuv uchun allaqachon ishlatilgan',
            });
          }
          await queryRunner.commitTransaction();
          return this.successRes(
            // (cSNJN7GP) Takroriy so'rov aniq farqlansin (TMgL1zvq naqshi).
            { ...existing, idempotent: true },
            200,
            'ledger entry already recorded',
          );
        }
      }

      const balanceBefore = await this.lastLiveFinancialBalance(
        queryRunner.manager,
      );
      const balanceAfter = balanceBefore + amount;

      const entity = queryRunner.manager.create(FinancialBalanceHistory, {
        amount,
        balance_before: balanceBefore,
        balance_after: balanceAfter,
        source_type: input.source_type,
        dedup_key: dedupKey,
        order_id: input.order_id ? String(input.order_id) : null,
        related_user_id: input.related_user_id
          ? String(input.related_user_id)
          : null,
        comment: input.comment ?? null,
        created_by: input.created_by ? String(input.created_by) : null,
        expense_category: category.category,
      });
      const saved = await queryRunner.manager.save(entity);
      await queryRunner.commitTransaction();

      await this.activityLog.log({
        entity_type: 'FinancialBalanceHistory',
        entity_id: saved.id,
        action: ActivityAction.CREATED,
        new_value: {
          amount,
          balance_after: balanceAfter,
          source_type: input.source_type,
          ...(category.category ? { expense_category: category.category } : {}),
        },
        user_id: input.created_by ? String(input.created_by) : null,
        metadata: { order_id: input.order_id ?? null },
      });

      return this.successRes(saved, 201, 'financial balance entry recorded');
    } catch (error) {
      await queryRunner.rollbackTransaction();
      this.toRpcError(error);
    } finally {
      await queryRunner.release();
    }
  }

  async findFinancialBalanceHistory(input: {
    source_type?: FinancialSource_type;
    /** ljVOuNz4 — `ExpenseCategory` qiymati yoki `none` (kategoriyasiz chiqim). */
    expense_category?: string;
    from_date?: string;
    to_date?: string;
    limit?: number;
    offset?: number;
  }) {
    try {
      const take = Math.min(Math.max(Number(input.limit ?? 50), 1), 200);
      const skip = Math.max(Number(input.offset ?? 0), 0);

      const where: FindOptionsWhere<FinancialBalanceHistory> = {
        isDeleted: false,
      };
      if (input.source_type) {
        // (b1QxU3qa) Gateway ParseEnumPipe'dan tashqari RMQ chaqiruvchisi ham
        // enumga kirmagan qiymat bilan Postgres 500'ini olmasin — 400.
        if (
          !(Object.values(FinancialSource_type) as string[]).includes(
            String(input.source_type),
          )
        ) {
          throw new BadRequestException(
            `source_type noto'g'ri: ${String(input.source_type)}`,
          );
        }
        where.source_type = input.source_type;
      }
      if (input.expense_category) {
        if (input.expense_category === EXPENSE_CATEGORY_NONE) {
          // Faqat kategoriya so'raladigan manbalar: foyda / kirim qatorlari
          // ham NULL, ular «Kategoriyasiz chiqim» emas.
          where.expense_category = IsNull();
          where.source_type ??= In([
            FinancialSource_type.MANUAL_EXPENSE,
            FinancialSource_type.BILLS,
          ]);
        } else if (isExpenseCategory(input.expense_category)) {
          where.expense_category = input.expense_category;
        } else {
          throw new BadRequestException(
            `expense_category noto'g'ri: ${String(input.expense_category)}`,
          );
        }
      }
      // Toshkent kuni (C2 / CODE-22): 'YYYY-MM-DD' — butun kun (ilgari UTC
      // yarim tuni, oxirgi kun esa umuman kirmasdi); to'liq ISO o'zgarishsiz.
      const { start: from, end: to } = this.parseDateRange(
        input.from_date,
        input.to_date,
      );
      if (from && to) {
        where.createdAt = Between(from, to);
      } else if (from) {
        where.createdAt = MoreThanOrEqual(from);
      } else if (to) {
        where.createdAt = LessThanOrEqual(to);
      }

      const [rows, total] = await this.financialHistoryRepo.findAndCount({
        where,
        order: { createdAt: 'DESC', id: 'DESC' },
        take,
        skip,
      });

      const latest = await this.financialHistoryRepo.findOne({
        where: { isDeleted: false },
        order: { id: 'DESC' },
      });
      const currentBalance = Number(latest?.balance_after ?? 0);
      const page = Math.floor(skip / take) + 1;

      return this.successRes(
        {
          rows,
          items: rows,
          history: rows,
          total,
          currentBalance,
          limit: take,
          offset: skip,
          pagination: {
            total,
            page,
            limit: take,
            totalPages: Math.ceil(total / take),
          },
        },
        200,
        'financial balance history',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  private applyFinancialBalanceDateRange(
    qb: ReturnType<Repository<FinancialBalanceHistory>['createQueryBuilder']>,
    input: { from_date?: string; to_date?: string },
  ) {
    // Toshkent kuni (C2 / CODE-22) — tarix ro'yxati bilan bir xil qoida.
    const { start: from, end: to } = this.parseDateRange(
      input.from_date,
      input.to_date,
    );

    if (from) {
      qb.andWhere('h.createdAt >= :from', { from });
    }
    if (to) {
      qb.andWhere('h.createdAt <= :to', { to });
    }

    return qb;
  }

  private async getCurrentFinancialBalance(): Promise<number> {
    const latest = await this.financialHistoryRepo.findOne({
      where: { isDeleted: false },
      order: { id: 'DESC' },
    });

    return Number(latest?.balance_after ?? 0);
  }

  private mapFinancialBalanceHistoryRow(history: FinancialBalanceHistory) {
    return {
      id: history.id,
      created_at: history.createdAt,
      createdAt: history.createdAt,
      source_type: history.source_type,
      amount: Number(history.amount ?? 0),
      balance_before: Number(history.balance_before ?? 0),
      balance_after: Number(history.balance_after ?? 0),
      comment: history.comment,
      expense_category: history.expense_category ?? null,
      created_by: history.created_by,
      related_user_id: history.related_user_id,
      order_id: history.order_id,
    };
  }

  /**
   * ljVOuNz4 — xarajat kategoriyalari bo'yicha jamlama (Tahlil). Qoidalar —
   * `expense-category/expense-report.ts`.
   */
  async financialBalanceExpenseReport(input: {
    from_date?: string;
    to_date?: string;
  }) {
    try {
      const { start, end } = this.parseDateRange(
        input.from_date,
        input.to_date,
      );
      const { sql, params } = buildExpenseReportSql(
        {
          ledger: this.dataSource.getMetadata(FinancialBalanceHistory)
            .tablePath,
          history: this.dataSource.getMetadata(CashboxHistory).tablePath,
          cashbox: this.dataSource.getMetadata(Cashbox).tablePath,
          categories: this.dataSource.getMetadata(CashboxExpenseCategory)
            .tablePath,
        },
        { start, end },
      );
      return this.successRes(
        aggregateExpenseReport(
          await this.dataSource.manager.query(sql, params),
        ),
        200,
        'Expense report',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async financialBalanceAnalytics(input: {
    from_date?: string;
    to_date?: string;
  }) {
    try {
      const currentBalance = await this.getCurrentFinancialBalance();

      const sourceQb = this.financialHistoryRepo
        .createQueryBuilder('h')
        .select('h.source_type', 'source_type')
        .addSelect(
          'SUM(CASE WHEN h.amount > 0 THEN h.amount ELSE 0 END)',
          'positive_total',
        )
        .addSelect(
          'SUM(CASE WHEN h.amount < 0 THEN (-1 * h.amount) ELSE 0 END)',
          'negative_total',
        )
        .addSelect('SUM(h.amount)', 'net_total')
        .addSelect('COUNT(h.id)', 'transaction_count')
        .where('h.isDeleted = false')
        .groupBy('h.source_type')
        .orderBy('net_total', 'DESC');
      this.applyFinancialBalanceDateRange(sourceQb, input);

      const totalsQb = this.financialHistoryRepo
        .createQueryBuilder('h')
        .select(
          'SUM(CASE WHEN h.amount > 0 THEN h.amount ELSE 0 END)',
          'total_positive',
        )
        .addSelect(
          'SUM(CASE WHEN h.amount < 0 THEN (-1 * h.amount) ELSE 0 END)',
          'total_negative',
        )
        .addSelect('SUM(h.amount)', 'net_change')
        .addSelect('COUNT(h.id)', 'total_count')
        .where('h.isDeleted = false');
      this.applyFinancialBalanceDateRange(totalsQb, input);

      const topQb = this.financialHistoryRepo
        .createQueryBuilder('h')
        .addSelect(
          'CASE WHEN h.amount >= 0 THEN h.amount ELSE (-1 * h.amount) END',
          'abs_amount',
        )
        .where('h.isDeleted = false')
        .orderBy('abs_amount', 'DESC')
        .addOrderBy('h.createdAt', 'DESC')
        .take(10);
      this.applyFinancialBalanceDateRange(topQb, input);

      const [sourceBreakdown, totalsRaw, topTransactions] = await Promise.all([
        sourceQb.getRawMany(),
        totalsQb.getRawOne(),
        topQb.getMany(),
      ]);

      const totalPositive = Number(totalsRaw?.total_positive ?? 0);
      const totalNegative = Number(totalsRaw?.total_negative ?? 0);
      const netChange = Number(totalsRaw?.net_change ?? 0);
      const totalCount = Number(totalsRaw?.total_count ?? 0);

      const positiveImpact = sourceBreakdown
        .filter((source) => Number(source.positive_total) > 0)
        .map((source) => ({
          source_type: source.source_type,
          total_amount: Number(source.positive_total),
          transaction_count: Number(source.transaction_count),
          percentage:
            totalPositive > 0
              ? Math.round(
                  (Number(source.positive_total) / totalPositive) * 10000,
                ) / 100
              : 0,
        }))
        .sort((a, b) => b.total_amount - a.total_amount);

      const negativeImpact = sourceBreakdown
        .filter((source) => Number(source.negative_total) > 0)
        .map((source) => ({
          source_type: source.source_type,
          total_amount: Number(source.negative_total),
          transaction_count: Number(source.transaction_count),
          percentage:
            totalNegative > 0
              ? Math.round(
                  (Number(source.negative_total) / totalNegative) * 10000,
                ) / 100
              : 0,
        }))
        .sort((a, b) => b.total_amount - a.total_amount);

      return this.successRes(
        {
          currentBalance,
          summary: {
            totalPositive,
            totalNegative,
            netChange,
            totalCount,
          },
          positiveImpact,
          negativeImpact,
          topTransactions: topTransactions.map((history) =>
            this.mapFinancialBalanceHistoryRow(history),
          ),
        },
        200,
        'Financial balance analytics',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  /** P&L seriyasining eng uzun oralig'i (kun, ≈10 yil) — cheksiz so'rovdan himoya. */
  private static readonly PNL_MAX_DAYS = 3700;

  /**
   * KOMPANIYA P&L SERIYASI — `finance.pnl.series` (ega 2026-11-28).
   *
   * P&L daftaridan (`financial_balance_history`) har ish kuni yoki oy bo'yicha
   * daromad / xarajat / sof foyda / boshqa kirim. Ajratish qoidalari —
   * `@app/common` `pnlSql` (BeePost ma'nosi; investor to'lovi kirmaydi).
   * Investor ulushi (investor-service) kunlik seriyani o'qiydi; tizim
   * bo'yicha oylik grafik — oylik seriyani.
   *
   * Faqat qatori bor davrlar qaytadi (bo'sh kun/oy — yo'q); o'quvchi skeletni
   * o'zi quradi. Kalit — ISH KUNI (`businessDayLocalSql`), boshqa moliyaviy
   * hisobotlar bilan bir xil.
   */
  async financialPnlSeries(input: {
    from_day?: string;
    to_day?: string;
    granularity?: string;
  }) {
    try {
      const granularity: PnlGranularity =
        input?.granularity === 'month' ? 'month' : 'day';
      const fromDay = String(input?.from_day ?? '').trim();
      const toDay = input?.to_day
        ? String(input.to_day).trim()
        : businessDayKey(new Date());
      if (!isDayKey(fromDay) || !isDayKey(toDay)) {
        throw new BadRequestException(
          "from_day va to_day 'YYYY-MM-DD' formatida bo'lishi kerak",
        );
      }
      if (fromDay > toDay) {
        throw new BadRequestException(
          "from_day to_day dan katta bo'lmasligi kerak",
        );
      }
      const spanDays =
        (Date.parse(`${toDay}T00:00:00Z`) -
          Date.parse(`${fromDay}T00:00:00Z`)) /
          86_400_000 +
        1;
      if (spanDays > FinanceServiceService.PNL_MAX_DAYS) {
        throw new BadRequestException(
          `Oraliq ${FinanceServiceService.PNL_MAX_DAYS} kundan oshmasligi kerak`,
        );
      }

      const rules = pnlSql('h');
      const local = businessDayLocalSql('h."createdAt"');
      const periodSql = `to_char(${local}, '${
        granularity === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD'
      }')`;
      const rows = await this.financialHistoryRepo
        .createQueryBuilder('h')
        .select(periodSql, 'period')
        .addSelect(
          `COALESCE(SUM(CASE WHEN ${rules.gross} THEN h.amount ELSE 0 END), 0)`,
          'gross',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN ${rules.opex} THEN -h.amount ELSE 0 END), 0)`,
          'opex',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN ${rules.otherIncome} THEN h.amount ELSE 0 END), 0)`,
          'other_income',
        )
        .addSelect(
          `COALESCE(SUM(CASE WHEN ${rules.otherExpense} THEN -h.amount ELSE 0 END), 0)`,
          'other_expense',
        )
        .where('h.isDeleted = false')
        .andWhere(rules.included)
        .andWhere('h.createdAt BETWEEN :pnlStart AND :pnlEnd', {
          pnlStart: businessDayStart(fromDay),
          pnlEnd: businessDayEnd(toDay),
        })
        .groupBy('period')
        .orderBy('period', 'ASC')
        .getRawMany<{
          period: string;
          gross: string | number | null;
          opex: string | number | null;
          other_income: string | number | null;
          other_expense: string | number | null;
        }>();

      // Tiyinlarda — float driftisiz yig'indi.
      const cents = (value: unknown) => {
        const n = Number(value);
        return Number.isFinite(n) ? Math.round(n * 100) : 0;
      };
      const totals = { gross: 0, opex: 0, other_income: 0, other_expense: 0 };
      const items: PnlPoint[] = rows.map((row) => {
        const gross = cents(row.gross);
        const opex = cents(row.opex);
        const otherIncome = cents(row.other_income);
        const otherExpense = cents(row.other_expense);
        totals.gross += gross;
        totals.opex += opex;
        totals.other_income += otherIncome;
        totals.other_expense += otherExpense;
        return {
          period: String(row.period),
          gross: gross / 100,
          opex: opex / 100,
          net: (gross - opex) / 100,
          other_income: otherIncome / 100,
          other_expense: otherExpense / 100,
        };
      });

      return this.successRes(
        {
          from_day: fromDay,
          to_day: toDay,
          granularity,
          items,
          totals: {
            gross: totals.gross / 100,
            opex: totals.opex / 100,
            net: (totals.gross - totals.opex) / 100,
            other_income: totals.other_income / 100,
            other_expense: totals.other_expense / 100,
          },
        },
        200,
        'P&L series',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }

  async financialBalanceTopImpacts(input: {
    from_date?: string;
    to_date?: string;
    page?: number;
    limit?: number;
  }) {
    try {
      // (vmLTsAok) Server sahifalashi: `limit` 1..100 ga qisiladi (10 000
      // so'ralsa ham 100), javobdagi `pagination.limit/totalPages` — haqiqiy
      // qo'llangan qiymatlar. Son bo'lmagan page/limit (`?page=abc`) ilgari
      // NaN bo'lib OFFSET'ga tushardi — endi sukut qiymati.
      const rawPage = Math.floor(Number(input.page ?? 1));
      const rawLimit = Math.floor(Number(input.limit ?? 20));
      const page = Number.isFinite(rawPage) ? Math.max(1, rawPage) : 1;
      const limit = Number.isFinite(rawLimit)
        ? Math.min(Math.max(rawLimit, 1), 100)
        : 20;

      const qb = this.financialHistoryRepo
        .createQueryBuilder('h')
        .addSelect(
          'CASE WHEN h.amount >= 0 THEN h.amount ELSE (-1 * h.amount) END',
          'abs_amount',
        )
        .where('h.isDeleted = false')
        .orderBy('abs_amount', 'DESC')
        .addOrderBy('h.createdAt', 'DESC');
      this.applyFinancialBalanceDateRange(qb, input);

      const [items, total] = await qb
        .skip((page - 1) * limit)
        .take(limit)
        .getManyAndCount();

      return this.successRes(
        {
          items: items.map((history) =>
            this.mapFinancialBalanceHistoryRow(history),
          ),
          pagination: {
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit),
          },
        },
        200,
        'Top impact transactions',
      );
    } catch (error) {
      this.toRpcError(error);
    }
  }
}
