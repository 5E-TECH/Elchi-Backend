import { Injectable } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import {
  OutboxService,
  TEZKOR_CITY_ADMIN_CMD,
  TEZKOR_SETTINGS_CMD,
  type TezkorApprovalKind,
  type TezkorCityTariffDecisionInput,
  type TezkorSettingsApplyInput,
} from '@app/common';
import { ApprovalRequest } from '../entities/approval-request.entity';

/**
 * Tasdiqlangan so'rovni BAJARUVCHI (Elchi Tezkor BE-01).
 *
 * `execute` TASDIQ TRANZAKSIYASI ICHIDA (`manager`) chaqiriladi: bajaruvchi
 * xato bersa — status ham `pending` ga qaytadi (tasdiq yozilmaydi). Shu
 * sabab bajaruvchi boshqa servisni SINXRON chaqirmaydi: o'z sxemasidagi
 * yozuv (finance turlari) yoki shu tranzaksiyadagi OUTBOX hodisasi
 * (boshqa servis turlari — yetkazish kafolatli, qayta urinishli; qabul
 * qiluvchi `approval_id` bo'yicha idempotent bo'lishi SHART).
 */
export interface TezkorApprovalExecutor {
  execute(approval: ApprovalRequest, manager: EntityManager): Promise<void>;
  /**
   * Ixtiyoriy: so'rov RAD ETILGANDA / BEKOR QILINGANDA (o'sha tranzaksiyada)
   * — boshqa servisdagi qoralamani yopish uchun (`tariff_change`: logistics
   * `city_tariff_version(pending)` → `rejected` / `cancelled`).
   */
  release?(approval: ApprovalRequest, manager: EntityManager): Promise<void>;
}

/**
 * KENGAYTIRISH NUQTASI — tur → bajaruvchi reyestri.
 *
 * BE-01 da faqat `settings_change` ulangan (birinchi iste'molchi va namuna):
 * tasdiqdan keyin outbox `ORDER / order.tezkor.settings.apply` — order-service
 * yangi versiyani faol qiladi. Keyingi epiklar o'z turini SHU YERGA qo'shadi
 * (`t1_paid`, `day_close`, `deposit_deduction` … — finance ichida bo'lsa
 * to'g'ridan-to'g'ri `manager` bilan yozadi). Bajaruvchisi yo'q tur uchun
 * so'rov YARATILMAYDI (`400 APPROVAL_KIND_NOT_SUPPORTED`): aks holda
 * «tasdiqlandi» deb ko'rinib, hech narsa o'zgarmas edi.
 */
@Injectable()
export class TezkorApprovalExecutors {
  private readonly registry: Partial<
    Record<TezkorApprovalKind, TezkorApprovalExecutor>
  >;

  constructor(private readonly outbox: OutboxService) {
    this.registry = {
      settings_change: {
        execute: (approval, manager) =>
          this.enqueueSettingsApply(approval, manager),
      },
      // BE-02 PR-C: tarif versiyasi (logistics `city_tariff_version`).
      tariff_change: {
        execute: (approval, manager) =>
          this.enqueueTariffDecision(
            approval,
            manager,
            TEZKOR_CITY_ADMIN_CMD.tariffApply,
          ),
        release: (approval, manager) =>
          this.enqueueTariffDecision(
            approval,
            manager,
            TEZKOR_CITY_ADMIN_CMD.tariffRelease,
          ),
      },
    };
  }

  /** Shu tur uchun bajaruvchi ulanganmi. */
  supports(kind: TezkorApprovalKind): boolean {
    return Boolean(this.registry[kind]);
  }

  /** Ulangan turlar (BACKEND_MAP / diagnostika uchun). */
  supportedKinds(): TezkorApprovalKind[] {
    return Object.keys(this.registry) as TezkorApprovalKind[];
  }

  async execute(
    approval: ApprovalRequest,
    manager: EntityManager,
  ): Promise<void> {
    const executor = this.registry[approval.kind];
    if (!executor) {
      // `create` buni o'tkazmaydi; himoya — tasdiq tranzaksiyasi qaytadi.
      throw new Error(
        `Tasdiq turi uchun bajaruvchi yo'q: ${String(approval.kind)}`,
      );
    }
    await executor.execute(approval, manager);
  }

  /**
   * Rad etish / bekor qilish tranzaksiyasi ichida: bajaruvchida `release`
   * bo'lsa chaqiriladi (yo'q bo'lsa — hech narsa).
   */
  async release(
    approval: ApprovalRequest,
    manager: EntityManager,
  ): Promise<void> {
    await this.registry[approval.kind]?.release?.(approval, manager);
  }

  /**
   * `tariff_change` → logistics-service (outbox): tasdiq — `apply`
   * (versiya faol bo'ladi), rad / bekor — `release` (qoralama yopiladi).
   * Logistics `approval_id` bo'yicha idempotent.
   */
  private async enqueueTariffDecision(
    approval: ApprovalRequest,
    manager: EntityManager,
    pattern: string,
  ): Promise<void> {
    const payload = approval.payload ?? {};
    const body: TezkorCityTariffDecisionInput = {
      approval_id: String(approval.id),
      tariff_version_id:
        typeof payload.tariff_version_id === 'string' ||
        typeof payload.tariff_version_id === 'number'
          ? String(payload.tariff_version_id)
          : approval.entity_id,
      status: approval.status,
      effective_from:
        typeof payload.effective_from === 'string'
          ? payload.effective_from
          : null,
      requested_by: String(approval.requested_by),
      approved_by:
        approval.approved_by === null ? null : String(approval.approved_by),
      approved_at:
        approval.approved_at instanceof Date
          ? approval.approved_at.toISOString()
          : null,
    };
    await this.outbox.enqueue('LOGISTICS', pattern, body, { manager });
  }

  /** `settings_change` → order-service (outbox, tasdiq bilan bitta tranzaksiyada). */
  private async enqueueSettingsApply(
    approval: ApprovalRequest,
    manager: EntityManager,
  ): Promise<void> {
    const payload = approval.payload ?? {};
    const body: TezkorSettingsApplyInput = {
      approval_id: String(approval.id),
      group:
        typeof payload.group === 'string' ? payload.group : approval.entity_id,
      payload: payload.payload,
      requested_by: String(approval.requested_by),
      approved_by:
        approval.approved_by === null ? null : String(approval.approved_by),
      approved_at:
        approval.approved_at instanceof Date
          ? approval.approved_at.toISOString()
          : null,
    };
    await this.outbox.enqueue('ORDER', TEZKOR_SETTINGS_CMD.apply, body, {
      manager,
    });
  }
}
