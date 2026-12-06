import { Injectable, Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { DataSource, EntityManager } from 'typeorm';
import { Cashbox_type, Operation_type, Source_type } from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { Cashbox } from '../entities/cashbox.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { FinanceServiceService } from '../finance-service.service';

const ID_RE = /^\d{1,18}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT_MAX = 1_000_000_000;

const reject = (statusCode: number, message: string): never => {
  throw new RpcException({ statusCode, message });
};

const parseId = (value: unknown, field: string): string => {
  const id = typeof value === 'number' ? String(value) : value;
  if (typeof id !== 'string' || !ID_RE.test(id)) {
    reject(400, `${field} noto'g'ri`);
  }
  return id as string;
};

const parseAmount = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > AMOUNT_MAX) {
    reject(400, `amount_uzs 0 dan katta va ${AMOUNT_MAX} dan oshmasin`);
  }
  return Math.round(n * 100) / 100;
};

/** `finance.ai_fee.settle` kirishi (ai-service). */
export interface AiFeeSettleInput {
  market_id?: unknown;
  /** ai-service partiyasining eng katta `ai_wallet_tx.id` si. */
  batch_id?: unknown;
  amount_uzs?: unknown;
  orders?: unknown;
  /** Toshkent kuni (YYYY-MM-DD) — izoh uchun. */
  day?: unknown;
}

/** `finance.ai_fee.transfer` kirishi (ai-service). */
export interface AiBalanceTransferInput {
  market_id?: unknown;
  /** `transfer_out` qatori id'si. */
  transfer_id?: unknown;
  amount_uzs?: unknown;
  created_by?: unknown;
}

/**
 * AI HAMYON — moliya tomoni (ega 2026-12-06). Faqat ai-service chaqiradi:
 *
 *  - `settle` — «kassadan yechish» rejimidagi kunlik AI haqi: market
 *    kassasidan bitta CHIQIM + P&L `ai_fee` kirimi;
 *  - `transfer` — oldindan to'lov → kassa: qolgan AI balansi market
 *    kassasiga KIRIM.
 *
 * Ikkalasi IDEMPOTENT: market kassasi qulfi ostida ayni (`source_type`,
 * `source_id`) yozuvi bor-yo'qligi tekshiriladi; noyob indeks
 * (`IDX_CASHBOX_HISTORY_IDEMPOTENT`) ikkinchi qatlam. Takroriy chaqiruv
 * pulni qayta harakatlantirmaydi va `idempotent: true` qaytaradi —
 * ai-service tarmoq xatosidan keyin xavfsiz qayta yuboradi.
 */
@Injectable()
export class AiFeeService {
  private readonly logger = new Logger(AiFeeService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly finance: FinanceServiceService,
  ) {}

  async settle(input: AiFeeSettleInput) {
    const marketId = parseId(input?.market_id, 'market_id');
    const batchId = parseId(input?.batch_id, 'batch_id');
    const amount = parseAmount(input?.amount_uzs);
    const orders = Number(input?.orders);
    if (!Number.isInteger(orders) || orders < 1) {
      reject(400, "orders musbat butun son bo'lsin");
    }
    const day = typeof input?.day === 'string' ? input.day : '';
    if (!DAY_RE.test(day)) reject(400, "day YYYY-MM-DD bo'lsin");
    return this.post(
      marketId,
      Source_type.AI_FEE,
      Operation_type.EXPENSE,
      batchId,
      (manager, marketCashbox) =>
        this.finance.applyAiFeeInTx(manager, {
          marketCashbox,
          batch_id: batchId,
          market_id: marketId,
          amount,
          orders,
          day,
        }),
    );
  }

  async transfer(input: AiBalanceTransferInput) {
    const marketId = parseId(input?.market_id, 'market_id');
    const transferId = parseId(input?.transfer_id, 'transfer_id');
    const amount = parseAmount(input?.amount_uzs);
    const createdBy =
      input?.created_by === null || input?.created_by === undefined
        ? null
        : parseId(input.created_by, 'created_by');
    return this.post(
      marketId,
      Source_type.AI_BALANCE_TRANSFER,
      Operation_type.INCOME,
      transferId,
      (manager, marketCashbox) =>
        this.finance.applyAiBalanceTransferInTx(manager, {
          marketCashbox,
          transfer_id: transferId,
          market_id: marketId,
          amount,
          created_by: createdBy,
        }),
    );
  }

  private async post(
    marketId: string,
    sourceType: Source_type,
    operation: Operation_type,
    sourceId: string,
    write: (
      manager: EntityManager,
      marketCashbox: Cashbox,
    ) => Promise<CashboxHistory>,
  ) {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const tx = queryRunner.manager;
      const marketCashbox = await tx.findOne(Cashbox, {
        where: {
          user_id: marketId,
          cashbox_type: Cashbox_type.FOR_MARKET,
          isDeleted: false,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!marketCashbox) reject(404, 'Market kassasi topilmadi');
      const existing = await tx.findOne(CashboxHistory, {
        where: {
          cashbox_id: marketCashbox!.id,
          source_type: sourceType,
          source_id: sourceId,
          operation_type: operation,
          isDeleted: false,
        },
      });
      if (existing) {
        await queryRunner.commitTransaction();
        return successRes(
          {
            idempotent: true,
            history_id: String(existing.id),
            balance: Number(marketCashbox!.balance),
          },
          200,
          'Allaqachon yozilgan',
        );
      }
      const history = await write(tx, marketCashbox!);
      await queryRunner.commitTransaction();
      return successRes(
        {
          idempotent: false,
          history_id: String(history.id),
          balance: Number(history.balance_after),
        },
        200,
        'Yozildi',
      );
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction();
      }
      if (error instanceof RpcException) throw error;
      this.logger.error(
        `ai_fee ${sourceType} market=${marketId} source=${sourceId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new RpcException({
        statusCode: 500,
        message: 'AI haqini yozib bo‘lmadi',
      });
    } finally {
      await queryRunner.release();
    }
  }
}
