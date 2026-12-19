import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager, type ObjectLiteral } from 'typeorm';
import {
  CASH_ASSISTANT_SIMILAR_HOURS,
  CASH_ASSISTANT_SIMILAR_LIMIT,
  Cashbox_type,
  Operation_type,
  Source_type,
  type CashAssistantOperation,
  type CashAssistantPrecheckRequest,
  type CashAssistantPrecheckResult,
  type CashAssistantSimilarRow,
} from '@app/common';
import { Cashbox } from '../entities/cashbox.entity';
import {
  CardMovementType,
  CashboxCardMovement,
} from '../entities/cashbox-card-movement.entity';
import { CashboxHistory } from '../entities/cashbox-history.entity';
import { CashboxReceipt } from '../entities/cashbox-receipt.entity';
import { SalaryEntry } from '../entities/salary-entry.entity';
import { RECEIPT_DUPLICATE_REFERENCE_DAYS } from '../cashbox-receipt/receipt.rules';
import { notReversedSql } from '../cashbox-receipt/cashbox-receipt.views';

/** Amal → HQ asosiy kassadagi tarix turi (kirim/chiqim — o'sha endpoint yozadi). */
const HISTORY_SOURCES: Partial<Record<CashAssistantOperation, Source_type[]>> =
  {
    expense: [Source_type.MANUAL_EXPENSE],
    market_payment: [Source_type.MARKET_PAYMENT],
    courier_receive: [Source_type.COURIER_PAYMENT],
    branch_receive: [Source_type.BRANCH_TO_MAIN],
    salary_payment: [Source_type.SALARY],
  };

/** Kartalar orasidagi amallar — `cashbox_card_movements`. */
const MOVEMENT_TYPES: Partial<
  Record<CashAssistantOperation, CardMovementType[]>
> = {
  card_transfer: [CardMovementType.CARD_TO_CARD],
  card_convert: [CardMovementType.CARD_TO_CASH, CardMovementType.CASH_TO_CARD],
};

const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_AMOUNTS = 4;
const MAX_SOURCE_USERS = 10;

const tableOf = (
  manager: EntityManager,
  entity: new () => ObjectLiteral,
): string =>
  manager
    .getRepository(entity)
    .metadata.tablePath.split('.')
    .map((part) => `"${part}"`)
    .join('.');

/** Musbat, chekli, 2 xonagacha yaxlitlangan, takrorsiz. */
export function normalizeAmounts(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<number>();
  for (const value of raw.slice(0, 20)) {
    const num = typeof value === 'number' ? value : Number.NaN;
    if (Number.isFinite(num) && num > 0 && num < 1e15) {
      out.add(Math.round(num * 100) / 100);
    }
    if (out.size >= MAX_AMOUNTS) break;
  }
  return [...out];
}

/** Raqamli id'lar, takrorsiz, ≤ 10. */
export function normalizeUserIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const ids = (raw as unknown[])
    .filter((id) => typeof id === 'string' || typeof id === 'number')
    .map((id) => String(id).trim())
    .filter((id) => /^\d{1,18}$/.test(id));
  return [...new Set(ids)].slice(0, MAX_SOURCE_USERS);
}

/**
 * Bot kassir yordamchisi — tasdiqdan OLDINGI tekshiruv (faqat o'qish):
 *   - takroriy chek: rasm sha256 yoki tranzaksiya raqami (T3 `receipt_ai`
 *     bilan bir xil qoida — faqat bog'langan, qaytarilmagan cheklar);
 *   - «shunga o'xshash amal»: HQ asosiy kassada so'nggi 24 soatda shu
 *     turdagi, shu summali qator (vebda allaqachon kiritilgan bo'lishi mumkin).
 * Hech narsa yozmaydi; xato bo'lsa — ogohlantirishsiz natija (bot ishlayversin).
 */
@Injectable()
export class CashAssistantService {
  private readonly logger = new Logger(CashAssistantService.name);

  constructor(private readonly dataSource: DataSource) {}

  async precheck(
    input: CashAssistantPrecheckRequest,
    now: Date = new Date(),
  ): Promise<CashAssistantPrecheckResult> {
    const manager = this.dataSource.manager;
    const sha = String(input?.file_sha256 ?? '').toLowerCase();
    const reference = String(input?.receipt_reference ?? '').trim();
    const amounts = normalizeAmounts(input?.amounts);
    const [duplicate_photo, duplicate_reference, similar_recent] =
      await Promise.all([
        SHA256_RE.test(sha)
          ? this.safe(() => this.hasDuplicatePhoto(manager, sha), false)
          : false,
        reference
          ? this.safe(
              () => this.hasDuplicateReference(manager, reference, now),
              false,
            )
          : false,
        amounts.length
          ? this.safe(
              () =>
                this.similarRecent(
                  manager,
                  input?.operation,
                  amounts,
                  now,
                  normalizeUserIds(input?.source_user_ids),
                ),
              [] as CashAssistantSimilarRow[],
            )
          : ([] as CashAssistantSimilarRow[]),
      ]);
    return { duplicate_photo, duplicate_reference, similar_recent };
  }

  private async safe<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      this.logger.warn(
        `cash_assistant.precheck: ${error instanceof Error ? error.message : 'xato'}`,
      );
      return fallback;
    }
  }

  private linkedReceipts(manager: EntityManager) {
    return manager
      .getRepository(CashboxReceipt)
      .createQueryBuilder('r')
      .where('r.is_deleted = false')
      .andWhere("r.state = 'linked'")
      .andWhere(
        notReversedSql(tableOf(manager, CashboxHistory), 'r', 'history_id'),
      );
  }

  private async hasDuplicatePhoto(
    manager: EntityManager,
    sha: string,
  ): Promise<boolean> {
    return (
      (await this.linkedReceipts(manager)
        .andWhere('r.file_sha256 = :sha', { sha })
        .getCount()) > 0
    );
  }

  private async hasDuplicateReference(
    manager: EntityManager,
    reference: string,
    now: Date,
  ): Promise<boolean> {
    // Niqoblangan (`*`) referens solishtirilmaydi — soxta takror bermasin.
    if (reference.includes('*')) return false;
    const since = new Date(
      now.getTime() - RECEIPT_DUPLICATE_REFERENCE_DAYS * 86_400_000,
    );
    return (
      (await this.linkedReceipts(manager)
        .andWhere('r.ai_reference = :reference', { reference })
        .andWhere("r.ai_reference NOT LIKE '%*%'")
        .andWhere('r.uploaded_at >= :since', { since })
        .getCount()) > 0
    );
  }

  private async similarRecent(
    manager: EntityManager,
    operation: CashAssistantOperation | undefined,
    amounts: number[],
    now: Date,
    sourceUserIds: string[] = [],
  ): Promise<CashAssistantSimilarRow[]> {
    const sources = operation ? HISTORY_SOURCES[operation] : undefined;
    const movements = operation ? MOVEMENT_TYPES[operation] : undefined;
    if (!sources && !movements) return [];
    const main = await manager.findOne(Cashbox, {
      where: {
        user_id: '0',
        cashbox_type: Cashbox_type.MAIN,
        isDeleted: false,
      },
    });
    if (!main) return [];
    const since = new Date(
      now.getTime() - CASH_ASSISTANT_SIMILAR_HOURS * 3_600_000,
    );
    if (sources) {
      const query = manager
        .getRepository(CashboxHistory)
        .createQueryBuilder('h')
        .where('h.cashbox_id = :cashbox', { cashbox: String(main.id) })
        .andWhere('h.isDeleted = false')
        .andWhere('h.source_type IN (:...sources)', { sources })
        .andWhere('ABS(h.amount) IN (:...amounts)', { amounts })
        .andWhere('h.createdAt >= :since', { since })
        .andWhere(notReversedSql(tableOf(manager, CashboxHistory), 'h'));
      if (operation === 'salary_payment') {
        // Maosh qaytarilganda kassaga SHU tur bilan kirim yoziladi va
        // `reverses_history_id` qo'yilmaydi — juftlik maosh daftarida
        // (`reverses_entry_id`). Qaytarilgan to'lov ham, qaytarishning o'zi
        // ham takror emas (staging 2026-12-20: soxta ogohlantirish).
        const entries = tableOf(manager, SalaryEntry);
        query
          .andWhere('h.operation_type = :expense', {
            expense: Operation_type.EXPENSE,
          })
          .andWhere(
            `NOT EXISTS (SELECT 1 FROM ${entries} paid
              JOIN ${entries} back ON back."reverses_entry_id" = paid."id"
                AND back."is_deleted" = false
              WHERE paid."cashbox_history_id" = h."id")`,
          );
      }
      if (sourceUserIds.length) {
        query.andWhere('h.source_user_id IN (:...sourceUserIds)', {
          sourceUserIds,
        });
      }
      const rows = await query
        .orderBy('h.createdAt', 'DESC')
        .addOrderBy('h.id', 'DESC')
        .limit(CASH_ASSISTANT_SIMILAR_LIMIT)
        .getMany();
      return rows.map((row) => ({
        kind: 'history' as const,
        id: String(row.id),
        amount: Math.abs(Number(row.amount)),
        created_at: new Date(row.createdAt).toISOString(),
        source_user_id: row.source_user_id ? String(row.source_user_id) : null,
        created_by: row.created_by ? String(row.created_by) : null,
        comment: row.comment ?? null,
      }));
    }
    const rows = await manager
      .getRepository(CashboxCardMovement)
      .createQueryBuilder('m')
      .where('m.cashbox_id = :cashbox', { cashbox: String(main.id) })
      .andWhere('m.isDeleted = false')
      .andWhere('m.type IN (:...types)', { types: movements })
      .andWhere('m.amount IN (:...amounts)', { amounts })
      .andWhere('m.createdAt >= :since', { since })
      .orderBy('m.createdAt', 'DESC')
      .addOrderBy('m.id', 'DESC')
      .limit(CASH_ASSISTANT_SIMILAR_LIMIT)
      .getMany();
    return rows.map((row) => ({
      kind: 'card_movement' as const,
      id: String(row.id),
      amount: Number(row.amount),
      created_at: new Date(row.createdAt).toISOString(),
      source_user_id: null,
      created_by: row.created_by ? String(row.created_by) : null,
      comment: row.comment ?? null,
    }));
  }
}
