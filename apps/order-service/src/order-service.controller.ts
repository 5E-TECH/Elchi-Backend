import { createHash } from 'node:crypto';
import { Controller, Optional } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
  RpcException,
} from '@nestjs/microservices';
import {
  RmqService,
  executeAndAck,
  IdempotencyService,
  executeIdempotent,
  ActivityLogQuery,
  ORDER_INTAKE_CLOSED,
  ORDER_RECEIVE_CLOSED,
} from '@app/common';
import { Order_status, Where_deliver } from '@app/common';
import { successRes } from '../../../libs/common/helpers/response';
import {
  OrderServiceService,
  type GeoReassignInput,
  type OrderLookupRequester,
} from './order-service.service';
import { OrderAnalyticsService } from './analytics/order-analytics.service';
import { BranchTransferBatchService } from './transfer-batch/branch-transfer-batch.service';
import { OrderSettlementService } from './settlement/order-settlement.service';
import { HandoverStatusService } from './settlement/handover-status.service';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { keepPartnerCancelMessage } from './lifecycle/partner-cancel-messages';
import { OrderNotificationService } from './notification/order-notification.service';
import type { PartlySellRequestItem } from './lifecycle/partly-sell-items';
import type { CancelReturnStage } from './cancel-return/cancel-return';
import {
  OrderCreatedVia,
  OrderHolderType,
  Order_source,
} from './entities/order.entity';
import { AiPreviewService } from './ai/ai-preview.service';
import { PostMembershipService } from './post-membership/post-membership.service';
import { PostDispatchHistoryService } from './post-dispatch/post-dispatch-history.service';
import { OpenCustodyByDistrictService } from './custody/open-custody-by-district.service';
import {
  CourierHoldService,
  type CourierHoldSummaryQuery,
} from './courier-hold/courier-hold.service';
import type { AiResolvePreviewRequest } from './ai/ai-preview.types';
import {
  findCompletedAiCreates,
  isAiStableRequestId,
  runWithAiSignature,
  sanitizeAiAuditMetadata,
} from './ai/ai-create-dedupe';
import {
  OrderIntakeService,
  type OrderIntakeUpdateInput,
} from './intake/order-intake.service';
import { PartnerIntakeExemptionService } from './intake/partner-intake-exemption.service';

/**
 * ai-confirm (gateway) har buyurtma uchun DETERMINISTIK `request_id` yuboradi:
 * `'ai-dedupe:' + sha256(market|telefon|tuman|narx|yetkazish|mahsulotlar)`.
 * Faqat shu prefiksli kalitlar uchun idempotency 10 daqiqalik TTL bilan
 * ishlaydi (wgqxS0Cp #13: bir xil partiya qayta yuborilsa dublikat yaratilmaydi).
 *
 * ⚠️ Oddiy POST /orders (tasodifiy UUID `request_id`) uchun opsiyalar QO'SHILMAYDI:
 * `markReplay` uning takroriy javobiga `idempotent_replay` qo'shardi,
 * `reclaimFailed` esa yiqilgan create'ni qayta ishga tushirardi — ya'ni
 * mavjud xatti-harakat baytma-bayt o'zgarmaydi.
 */
const AI_DEDUPE_REQUEST_PREFIX = 'ai-dedupe:';
const AI_DEDUPE_CREATE_OPTIONS = {
  completedTtlMs: 600_000,
  reclaimFailed: true,
  markReplay: true,
} as const;
/**
 * Cp2v3ZJ7: barqaror `ai:<market>:<draft>:<idx>` kaliti — kesh MUDDATSIZ
 * (TTL yo'q), yiqilgan urinish qayta egallanadi, takror javobda
 * `idempotent_replay:true`. Ichida mazmun imzosi qatlami
 * (`ai/ai-create-dedupe.ts`).
 */
const AI_STABLE_CREATE_OPTIONS = {
  reclaimFailed: true,
  markReplay: true,
} as const;

/**
 * gpCIsGjH — `POST /orders` ning `Idempotency-Key` kaliti. Gateway uni
 * `idem:<user_id>:<sha256(kalit)>` ko'rinishida yuboradi (gateway
 * `ORDER_CREATE_CLIENT_KEY_PREFIX`, `order-create/order-create-idempotency.ts`
 * bilan AYNI prefiks). Faqat AYNAN shu shakl uchun:
 *  - `markReplay` — takroriy so'rov javobida `idempotent_replay: true`
 *    (frontend "allaqachon yaratilgan" ni ajratadi); birinchisi hali
 *    bajarilayotgan bo'lsa 409 matni bilan (gateway uni aniq 409 ga o'giradi);
 *  - `reclaimFailed` — yiqilgan urinish (validatsiya 400, timeout) kalitni
 *    abadiy zaharlamaydi: forma sessiyasi kaliti bilan qayta yuborilgan
 *    (tuzatilgan) so'rov qayta bajariladi. Yiqilgan create tranzaksiyasi
 *    orqaga qaytgan — buyurtma yozilmagan (AI barqaror kaliti bilan bir xil
 *    qaror, Cp2v3ZJ7).
 * TTL YO'Q: kalit forma sessiyasiga xos, muvaffaqiyatli javob abadiy
 * keshlanadi (tasodifiy UUID kabi).
 * Kalitsiz POST /orders (tasodifiy UUID) — opsiyasiz, xulq o'zgarmagan.
 */
export const ORDER_CREATE_CLIENT_KEY_PREFIX = 'idem:';
const CLIENT_KEY_REQUEST_ID_RE = /^idem:\d{1,19}:[0-9a-f]{64}$/;
/**
 * (BOT-3d) Kuryer amali lease'i — gateway `PROOF_OPERATION_TIMEOUT_MS` (60 s)
 * dan uzun: ishlayotgan so'rov tugaguncha takror uni egallab olmaydi.
 */
const COURIER_OP_LEASE_MS = 90_000;

/**
 * (BOT-3d) Kuryer amali tanasining barmoq izi (kalit bog'lanishi uchun).
 * Isbot fayl kalitlari kirmaydi: multipart isbot har urinishda yangi kalit
 * bilan yuklanadi — qonuniy qayta urinish 422 olmasin.
 */
function courierOpFingerprint(dto: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .filter(
            (key) => key !== 'proofFileKeys' && key !== 'proofFileKeysVerified',
          )
          .sort()
          .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
      );
    }
    return value ?? null;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(dto ?? null)))
    .digest('hex')
    .slice(0, 32);
}

const CLIENT_KEY_CREATE_OPTIONS = {
  reclaimFailed: true,
  markReplay: true,
} as const;

/**
 * E1 (Rizo qop auditi, 2026-12-09) — hamkor posilkasi yaratish kaliti.
 *
 * integration-service `partnerShipmentCreateRequestId` uni
 * `partner:<partner_id>:<external_order_id>` (yopilgan bog'lanishdan keyin
 * `…:after-ref-<n>`) ko'rinishida yuboradi. Gateway bu prefiksni HECH QACHON
 * yubormaydi (UUID / `idem:` / `ai-dedupe:` / `ai:`).
 *
 * MUAMMO. Ilgari opsiyasiz edi: `order.create` bir marta yiqilsa (timeout,
 * 400, RMQ uzilishi) kalit `failed` da ABADIY qolardi va hamkorning har qayta
 * yuborishi o'sha eski xatoni (→ 502) olardi. Qop oqimida bu «posilka qopda
 * bor, Elchi'da yo'q» degani edi.
 *
 * YECHIM. `reclaimFailed` — yiqilgan urinish qayta egallanadi va create
 * qayta bajariladi (`ORDER_INTAKE_CLOSED` kalitni umuman band qilmagani
 * kabi). Muvaffaqiyatli kalit avvalgidek MUDDATSIZ keshda: takror yangi
 * buyurtma YARATMAYDI. Dublikatga qarshi qo'shimcha qatlam —
 * `findActivePartnerOrderId` (create handleriga qarang).
 */
/**
 * Darvoza rad javobi aynan «yopiq» 409 mi (`create` → `ORDER_INTAKE_CLOSED`,
 * `receive` → `ORDER_RECEIVE_CLOSED`). DB xatosi va boshqalar — yo'q.
 */
function isIntakeGateClosed(error: Error, gate: 'create' | 'receive'): boolean {
  if (!(error instanceof RpcException)) return false;
  const body = error.getError();
  const code =
    body && typeof body === 'object'
      ? (body as { code?: unknown }).code
      : undefined;
  return (
    code === (gate === 'receive' ? ORDER_RECEIVE_CLOSED : ORDER_INTAKE_CLOSED)
  );
}

const PARTNER_CREATE_REQUEST_ID_RE = /^partner:\d{1,19}:\S/;
const PARTNER_CREATE_OPTIONS = { reclaimFailed: true } as const;

/**
 * E2 — hamkor bekor qilish kaliti
 * (`partner-cancel:<partner_id>:<order_id>[:v<updatedAt ms>]`). Yiqilgan
 * bekor qilish (masalan 400) kalitni zaharlamaydi — keyingi urinish qayta
 * bajariladi. Versiya qismi (buyurtmaning `updatedAt` i) rollbackdan keyingi
 * bekor qilishga YANGI kalit beradi — eski `completed` javob («bekor
 * qilindi») yolg'on qaytmaydi va moliya dedup davri ham yangi bo'ladi.
 */
const PARTNER_CANCEL_REQUEST_ID_RE =
  /^partner-cancel:\d{1,19}:\d{1,19}(?::v\d{1,16})?$/;

@Controller()
export class OrderServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly orderService: OrderServiceService,
    private readonly orderAnalyticsService: OrderAnalyticsService,
    private readonly transferBatchService: BranchTransferBatchService,
    private readonly settlementService: OrderSettlementService,
    private readonly lifecycleService: OrderLifecycleService,
    private readonly idempotencyService: IdempotencyService,
    private readonly aiPreview: AiPreviewService,
    // (ysBqD9Nx) guruh kartasi ma'lumoti. Ixtiyoriy: eski spec'lar
    // controllerni 8 argument bilan quradi.
    @Optional()
    private readonly orderNotifications?: OrderNotificationService,
    // Pochta ↔ buyurtma tarixi. Ixtiyoriy: eski spec'lar controllerni
    // pozitsion argumentlar bilan quradi.
    @Optional()
    private readonly postMembership?: PostMembershipService,
    // Tuman ko'chganda eski filial custody'sidagi ochiq buyurtmalar.
    // Ixtiyoriy: eski spec'lar controllerni pozitsion argumentlar bilan quradi.
    @Optional()
    private readonly openCustodyByDistrict?: OpenCustodyByDistrictService,
    // Bugungi qabul vaqti. Ixtiyoriy: eski spec'lar controllerni pozitsion
    // argumentlar bilan quradi (servis yo'q — darvoza o'chiq).
    @Optional()
    private readonly orderIntake?: OrderIntakeService,
    // onXzDc5n: kuryerdagi buyurtmalar jamlamasi. Ixtiyoriy: eski spec'lar
    // controllerni pozitsion argumentlar bilan quradi.
    @Optional()
    private readonly courierHold?: CourierHoldService,
    // Ega 2026-12-07: «Topshirish» holati va kassa tarkibi (faqat o'qish).
    // Ixtiyoriy: eski spec'lar controllerni pozitsion argumentlar bilan quradi.
    @Optional()
    private readonly handoverStatus?: HandoverStatusService,
    // Ega 2026-12-09 (P0-3): kunlik chegaradan ozod hamkor (Rizo). Ixtiyoriy:
    // eski spec'lar controllerni pozitsion argumentlar bilan quradi (servis
    // yo'q — ozodlik yo'q, darvoza avvalgidek).
    @Optional()
    private readonly intakeExemption?: PartnerIntakeExemptionService,
    // ZQ5cb1KC: Bosh ofis jo'natishi tarixi. Ixtiyoriy: eski spec'lar
    // controllerni pozitsion argumentlar bilan quradi.
    @Optional()
    private readonly postDispatchHistory?: PostDispatchHistoryService,
  ) {}

  /**
   * «Kun tartibi» darvozasi:
   *  - `create` — yangi buyurtma yaratadigan handlerlar: yaratish chegarasi
   *    o'tgan bo'lsa 409 `ORDER_INTAKE_CLOSED`;
   *  - `receive` — HQ qabuli (`order.receive`, `order.receive_by_scan`):
   *    qabul qilish chegarasi o'tgan bo'lsa 409 `ORDER_RECEIVE_CLOSED`.
   * Rad etilsa handler (va idempotency) ISHLAMAYDI.
   *
   * ⚠️ IDEMPOTENCY'DAN OLDIN: `executeIdempotent` ichida rad etilsa kalit
   * `failed` bo'lib keshlanardi — hamkorning deterministik `request_id` si
   * (`reclaimFailed` yo'q) qabul ochilgandan keyin ham shu xatoni qaytarardi.
   * Rad javobi `executeAndAck` orqali (ack/nack odatdagidek).
   *
   * `exempt` (ega 2026-12-09, P0-3) — faqat darvoza YOPIQ (409
   * `ORDER_INTAKE_CLOSED` / `ORDER_RECEIVE_CLOSED`) bo'lganda chaqiriladi;
   * `true` bo'lsa handler odatdagidek ishlaydi (kunlik chegaradan ozod hamkor,
   * `PartnerIntakeExemptionService`). DB xatosi (oddiy `Error`) — ozodlik
   * so'ralmaydi. `exempt` ning o'zi yiqilsa — ozodlik yo'q (fail closed).
   */
  private async guardOrderIntake<T>(
    context: RmqContext,
    run: () => Promise<T>,
    gate: 'create' | 'receive' = 'create',
    exempt?: () => Promise<boolean>,
  ): Promise<T> {
    if (!this.orderIntake) return run();
    let rejection: Error | null = null;
    try {
      if (gate === 'receive') {
        await this.orderIntake.assertReceiveOpen();
      } else {
        await this.orderIntake.assertOpen();
      }
    } catch (error) {
      // 409 — RpcException; DB xatosi — oddiy Error (executeAndAck nack qiladi).
      rejection =
        error instanceof Error ? error : new Error(String(error ?? 'unknown'));
    }
    if (rejection && exempt && isIntakeGateClosed(rejection, gate)) {
      let allowed = false;
      try {
        allowed = await exempt();
      } catch {
        allowed = false;
      }
      if (allowed) return run();
    }
    if (rejection) {
      const thrown = rejection;
      return this.executeAndAck(context, () => {
        throw thrown;
      });
    }
    return run();
  }

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  /**
   * `extra` — faqat aniq kerak bo'lgan handlerlar uchun (masalan
   * `order.settlement.advance` ning `reclaimFailed`i). Berilmasa opsiyalar
   * AYNAN `{ requestId, pattern }` — mavjud handlerlar xatti-harakati
   * o'zgarmaydi.
   */
  private runIdempotent<T>(
    context: RmqContext,
    pattern: string,
    requestId: string | undefined,
    handler: () => Promise<T> | T,
    extra: { reclaimFailed?: boolean } = {},
  ): Promise<T> {
    return executeIdempotent(
      this.rmqService,
      this.idempotencyService,
      context,
      { requestId, pattern, ...extra },
      handler,
    );
  }

  /**
   * (BOT-3d) Kuryer amallari (sell / cancel / could-not-deliver / partly-sell /
   * rollback). Gateway `Idempotency-Key` ni `idem:<user>:<sha256(kalit)>`
   * ko'rinishida yuboradi — shu shakl uchun kalit amallar o'rtasida UMUMIY
   * (`courier-op:` prefiksi) va bog'lanishi `<amal>:<buyurtma>` saqlanadi:
   * ayni kalit takror kelsa — keshlangan natija (amal ikkinchi marta
   * bajarilmaydi); BOSHQA amal, buyurtma yoki tana (dto barmoq izi) bilan
   * kelsa — 422 (eski natija qaytmaydi). Yiqilgan urinish keshlanmaydi
   * (`reclaimFailed` — vaqtinchalik xatodan keyin qayta urinish ishlaydi);
   * ishlayotgan takror → 409; lease gateway timeout'idan uzun. Kalitsiz
   * (tasodifiy UUID) — avvalgidek.
   */
  private runIdempotentCourierOp<T>(
    context: RmqContext,
    pattern: string,
    orderId: string,
    requestId: string | undefined,
    dto: unknown,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    if (requestId && CLIENT_KEY_REQUEST_ID_RE.test(requestId)) {
      return executeIdempotent(
        this.rmqService,
        this.idempotencyService,
        context,
        {
          requestId,
          pattern,
          keyPrefix: 'courier-op',
          binding:
            `${pattern}:${String(orderId ?? '')}:${courierOpFingerprint(dto)}`.slice(
              0,
              128,
            ),
          reclaimFailed: true,
          leaseMs: COURIER_OP_LEASE_MS,
          inProgressConflict: true,
          ackOnFailure: true,
        },
        handler,
      );
    }
    return this.runIdempotent(context, pattern, requestId, handler);
  }

  @MessagePattern({ cmd: 'salom_ber_order' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      message: 'Salom! Men Order Service man.',
      status: 'Hammasi chotki ishlayapti!',
      timestamp: new Date().toISOString(),
    }));
  }

  @MessagePattern({ cmd: 'order.create' })
  create(
    @Payload()
    data: {
      dto: {
        market_id: string;
        customer_id: string;
        where_deliver?: Where_deliver;
        total_price?: number;
        to_be_paid?: number;
        paid_amount?: number;
        /**
         * fix3b: hamkor prepaid qismi (`createPartnerShipment`:
         * `subtotal − cod_amount`). Faqat SA/ADMIN/hamkor va ichki
         * chaqiruvlardan qabul qilinadi, 0 ≤ qiymat ≤ total_price.
         */
        paid_online_amount?: number | null;
        status?: Order_status;
        comment?: string | null;
        operator?: string | null;
        operator_id?: string | null;
        /** VRyloH62: gateway hal qilgan 1- va 2-operator raqami. */
        operator_phone?: string | null;
        secondary_operator_phone?: string | null;
        post_id?: string | null;
        branch_id?: string | null;
        current_batch_id?: string | null;
        courier_id?: string | null;
        assigned_at?: string | Date | null;
        return_reason?: string | null;
        district_id?: string | null;
        region_id?: string | null;
        address?: string | null;
        /** txmkXVBa: qo'shimcha raqam nusxasi (qo'lda yaratish formasi). */
        extra_number?: string | null;
        qr_code_token?: string | null;
        parent_order_id?: string | null;
        /** (lQjt6sKP) almashtirish: qaysi yetkazilgan buyurtma o'rniga. */
        replaced_order_id?: string | null;
        external_id?: string | null;
        source?: Order_source;
        /** 6kHnNH9j: `auto` | `hq` (gateway); berilmasa — HQ. */
        fulfillment?: string | null;
        /** T8: maxsus belgilar (lifecycle `normalizeSpecialCategories`). */
        special_categories?: string[] | null;
        items?: Array<{
          product_id?: string | null;
          product_name?: string | null;
          quantity?: number;
        }>;
      };
      requester?: { id: string; roles?: string[] };
      request_id?: string;
      /** Cp2v3ZJ7: mazmun imzosi (faqat barqaror `ai:` kaliti bilan). */
      ai_signature?: string;
      /** vncdmXOy: activity_log CREATED metadata'siga AI belgisi. */
      ai_audit?: Record<string, unknown>;
      /**
       * (Celz3rKJ) Yaratish kanali — faqat gateway bot yo'li (`'bot'`)
       * yuboradi, YUQORI darajada (mijoz DTO'sida emas).
       */
      created_via?: string;
      /**
       * Formada tanlangan va gateway TEKSHIRGAN market operatori
       * (`identity.market_operator.selectable`). YUQORI darajada: DTO'dagi
       * `operator_id` admin bo'lmagan so'rovchida olib tashlanadi.
       */
      verified_operator_id?: string;
      /**
       * Ega 2026-12-09: bot buyurtmasi market guruhida tasdiqlanguncha
       * `created` (gateway ai-confirm, faqat market tomoni). Faqat ai-confirm
       * kaliti bilan qabul qilinadi — oddiy `POST /orders` bera olmaydi.
       */
      await_market_confirm?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    const requestId = data.request_id;
    const isStable = isAiStableRequestId(requestId);
    const isAiRequest =
      isStable ||
      (typeof requestId === 'string' &&
        requestId.startsWith(AI_DEDUPE_REQUEST_PREFIX));
    // gpCIsGjH: mijozning `Idempotency-Key` i (gateway `idem:` kaliti).
    const isClientKey =
      typeof requestId === 'string' && CLIENT_KEY_REQUEST_ID_RE.test(requestId);
    // E1: hamkor posilkasi (integration-service `partner:` kaliti).
    const isPartnerKey =
      typeof requestId === 'string' &&
      PARTNER_CREATE_REQUEST_ID_RE.test(requestId);
    // ⚠️ AI belgisi FAQAT ai-confirm kalitlari bilan qabul qilinadi — oddiy
    // POST /orders yo'li (tasodifiy UUID) uni bera olmaydi.
    const auditMetadata = isAiRequest
      ? sanitizeAiAuditMetadata(data.ai_audit)
      : null;
    // (Celz3rKJ) oq ro'yxat: faqat aynan 'bot'; boshqa qiymat e'tiborsiz.
    const createdVia =
      data.created_via === OrderCreatedVia.BOT ? OrderCreatedVia.BOT : null;
    // Tekshirilgan operator — faqat raqamli id; boshqasi e'tiborsiz.
    const verifiedOperatorId =
      typeof data.verified_operator_id === 'string' &&
      /^\d{1,19}$/.test(data.verified_operator_id)
        ? data.verified_operator_id
        : null;
    /**
     * P0-3 (ega 2026-12-09): kunlik chegaradan ozod hamkor. Faqat hamkor
     * kaliti VA so'rovchi aynan o'sha hamkor (`partner:<pid>` —
     * integration-service shunday yuboradi) bo'lsa; qaror — market ozod
     * hamkorga bog'langanmi (`PartnerIntakeExemptionService`).
     */
    const intakeExemption = this.intakeExemption;
    const partnerKeyId =
      isPartnerKey && typeof requestId === 'string'
        ? requestId.split(':')[1]
        : null;
    const requesterId =
      typeof data.requester?.id === 'string' ? data.requester.id : '';
    /** Hamkor kaliti VA so'rovchi aynan o'sha hamkor (`partner:<pid>`). */
    const isOwnPartnerCreate =
      Boolean(partnerKeyId) && requesterId === `partner:${partnerKeyId}`;
    const intakeExempt =
      isOwnPartnerCreate && intakeExemption
        ? () => intakeExemption.isPartnerCreateExempt(data.dto?.market_id)
        : undefined;
    const lifecycleOpts = {
      ...(auditMetadata ? { auditMetadata } : {}),
      ...(createdVia ? { createdVia } : {}),
      ...(verifiedOperatorId ? { verifiedOperatorId } : {}),
      /**
       * Rizo qopi (ega 2026-12-09): Partner API posilkasi xodim SKANERLAGUNCHA
       * yashirin (`orders.intake_hidden`). HAMMA hamkor uchun (hamkor bo'yicha
       * bayroq yo'q). Faqat shu yo'l — oddiy POST /orders, bot, AI, sayt
       * importi bu opsiyani HECH QACHON bermaydi.
       */
      ...(isOwnPartnerCreate ? { intakeHidden: true } : {}),
      ...(isAiRequest && data.await_market_confirm === true
        ? { awaitMarketConfirm: true }
        : {}),
    };
    // opts bo'sh bo'lsa umuman uzatilmaydi — oddiy yo'l o'zgarmaydi.
    const create = () =>
      Object.keys(lifecycleOpts).length > 0
        ? this.lifecycleService.create(data.dto, data.requester, lifecycleOpts)
        : this.lifecycleService.create(data.dto, data.requester);
    /**
     * E1: hamkor kaliti qayta egallanganda dublikatga qarshi qatlam. Create
     * tranzaksiyasi commit bo'lib, KEYIN xato chiqsa (masalan javobni o'qish)
     * kalit `failed` bo'ladi, buyurtma esa bazada turadi. Qayta urinish shu
     * yetim buyurtmani qaytaradi — ikkinchisini yaratmaydi.
     */
    const createPartner = async () => {
      const orphanId = await this.lifecycleService.findActivePartnerOrderId(
        data.dto?.market_id,
        data.dto?.external_id,
      );
      if (orphanId) return this.lifecycleService.findById(orphanId);
      return create();
    };
    // Bugungi qabul yopiq — idempotency kaliti egallanmasdan 409.
    return this.guardOrderIntake(
      context,
      () =>
        executeIdempotent(
          this.rmqService,
          this.idempotencyService,
          context,
          {
            requestId,
            pattern: 'order.create',
            ...(isStable
              ? AI_STABLE_CREATE_OPTIONS
              : isAiRequest
                ? AI_DEDUPE_CREATE_OPTIONS
                : isClientKey
                  ? CLIENT_KEY_CREATE_OPTIONS
                  : isPartnerKey
                    ? PARTNER_CREATE_OPTIONS
                    : {}),
          },
          isStable
            ? () =>
                runWithAiSignature(
                  this.idempotencyService,
                  data.ai_signature,
                  create,
                )
            : isPartnerKey
              ? createPartner
              : create,
        ),
      'create',
      intakeExempt,
    );
  }

  /**
   * ai-confirm takrori: barqaror kalitlardan qaysilari allaqachon
   * `completed` (buyurtma yaratilgan) — gateway ularni operator/raqam
   * tekshiruvisiz `idempotent_replay` qaytaradi. FAQAT o'qish; kalit
   * market'i `market_id` ga teng bo'lmasa e'tiborsiz
   * (`findCompletedAiCreates`). Javob: `successRes({ items: [{ request_id,
   * order_id }] })`.
   */
  @MessagePattern({ cmd: 'order.ai_confirm.completed' })
  aiConfirmCompleted(
    @Payload() data: { market_id?: unknown; request_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () =>
      successRes({
        items: await findCompletedAiCreates(
          this.idempotencyService,
          data?.market_id,
          data?.request_ids,
        ),
      }),
    );
  }

  /** Bugungi qabul holati (`GET /orders/intake-settings`, har rol). */
  @MessagePattern({ cmd: 'order.intake.state' })
  intakeState(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, async () => {
      if (!this.orderIntake) {
        throw new RpcException({
          statusCode: 501,
          message: 'Qabul sozlamalari mavjud emas',
        });
      }
      return successRes(await this.orderIntake.getState());
    });
  }

  /** `PATCH /orders/intake-settings` — faqat SUPERADMIN. */
  @MessagePattern({ cmd: 'order.intake.update' })
  intakeUpdate(
    @Payload() data: OrderIntakeUpdateInput,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () => {
      if (!this.orderIntake) {
        throw new RpcException({
          statusCode: 501,
          message: 'Qabul sozlamalari mavjud emas',
        });
      }
      return successRes(await this.orderIntake.update(data ?? {}));
    });
  }

  /**
   * AI buyurtma preview'i (fPre2MRr): xom ekstraksiya → yassi preview.
   * Gateway har chaqiruvda yangi `request_id` (randomUUID) beradi —
   * RMQ qayta yetkazsa bitta natija qaytadi. Kesh qatorlari (PII) 1 soatdan
   * keyin `AiPreviewService` ichida tozalanadi.
   */
  @MessagePattern({ cmd: 'order.ai_resolve_preview' })
  aiResolvePreview(
    @Payload() data: AiResolvePreviewRequest,
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.ai_resolve_preview',
      data?.request_id,
      () => this.aiPreview.resolve(data),
    );
  }

  @MessagePattern({ cmd: 'order.find_all' })
  findAll(
    @Payload()
    data: {
      query: {
        market_id?: string;
        customer_id?: string;
        post_id?: string;
        post_ids?: string[];
        exclude_statuses?: Order_status[];
        scan_taken_courier_id?: string;
        canceled_post_id?: string;
        canceled_post_unassigned?: boolean;
        holder_type?: OrderHolderType;
        qr_code_token?: string;
        status?: Order_status | Order_status[] | string | string[];
        where_deliver?: Where_deliver;
        return_requested?: boolean;
        start_day?: string;
        end_day?: string;
        courier?: string;
        courier_ids?: string[];
        region_id?: string;
        /** 4BftLLnc — logist doirasi; bo'sh massiv — hech narsa. */
        region_ids?: string[];
        district_id?: string;
        branch_id?: string;
        source?: Order_source | 'internal' | 'external' | 'branch';
        /** 6kHnNH9j: HQ | WAREHOUSE. */
        fulfillment_source?: string;
        /** VkKDSNNn: aniq ombor (bigint id) / ombor turi — HQ | REGIONAL. */
        warehouse_id?: string;
        warehouse_kind?: string;
        fetch_all?: boolean | string;
        fetchAll?: boolean | string;
        /** Ichki: yengil qatorlar (`LIGHT_ORDER_LIST_COLUMNS`) — logistics skan-qabuli. */
        light?: boolean | string;
        page?: number;
        limit?: number;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findAll(data.query),
    );
  }

  /**
   * (2026-11-19, D1–D4) Ro'yxat / tafsilot uchun rollback ruxsati — partiya
   * (≤ 200 id): `{ items: [{ order_id, allowed, code, message }] }`.
   * Endpoint (`order.rollback_waiting`) bilan AYNI qaror funksiyasi.
   */
  /**
   * Ega (2026-12-07): «Topshirish» holati — partiya (≤ 200 id):
   * `{ items: [{ order_id, handover }] }`. Faqat o'qish; rol bo'yicha
   * (kuryer — o'z bo'g'ini, menejer — o'z filiali, superadmin — hammasi).
   */
  @MessagePattern({ cmd: 'order.handover.status' })
  handoverStatusForOrders(
    @Payload()
    data: {
      order_ids?: unknown;
      requester?: { id?: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.requireHandoverStatus().statusForOrders(data ?? {}),
    );
  }

  /** Kuryer kassasi tarkibi (ruxsat — gateway'da). */
  @MessagePattern({ cmd: 'order.handover.courier_breakdown' })
  handoverCourierBreakdown(
    @Payload() data: { courier_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.requireHandoverStatus().courierBreakdown(data ?? {}),
    );
  }

  /** Menejer paneli raqamlari tarkibi (ruxsat — gateway'da). */
  @MessagePattern({ cmd: 'order.handover.branch_breakdown' })
  handoverBranchBreakdown(
    @Payload() data: { branch_id?: unknown; courier_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.requireHandoverStatus().branchBreakdown(data ?? {}),
    );
  }

  private requireHandoverStatus(): HandoverStatusService {
    if (!this.handoverStatus) {
      throw new RpcException({
        statusCode: 503,
        message: 'Topshirish holati xizmati mavjud emas',
      });
    }
    return this.handoverStatus;
  }

  @MessagePattern({ cmd: 'order.rollback_eligibility' })
  rollbackEligibility(
    @Payload()
    data: {
      order_ids?: unknown;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.rollbackEligibilityForIds(
        data?.order_ids,
        data?.requester ?? null,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.find_by_id' })
  findById(
    @Payload() data: { id: string; requester?: OrderLookupRequester | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findById(data.id, data.requester ?? null),
    );
  }

  /**
   * E6 — ICHKI (faqat integration-service, Partner API `GET` o'qishi):
   * posilkadan qisman sotuvda ajralgan tirik qolgan qismlar.
   */
  @MessagePattern({ cmd: 'order.partner_remainders' })
  partnerRemainders(
    @Payload() data: { order_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.listPartnerRemainders(data?.order_id),
    );
  }

  /**
   * BE-135 — ICHKI (faqat integration-service, Partner API): posilkada
   * saqlangan fiskal chek ma'lumoti (optovik STIRi shu yerdan chiqadi, xolos).
   */
  @MessagePattern({ cmd: 'order.partner_receipt' })
  partnerReceipt(
    @Payload() data: { order_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.getPartnerReceipt(data?.order_id),
    );
  }

  /**
   * (ysBqD9Nx #3) Market Telegram guruhi kartasi ma'lumoti — ICHKI (faqat
   * notification-service karta sinxroni). Mijoz PII market bayrog'iga qarab
   * (o'chiq — ism yo'q, telefon niqoblangan); to'liq manzil yo'q.
   */
  @MessagePattern({ cmd: 'order.telegram_card' })
  telegramCard(
    @Payload() data: { order_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () => ({
      statusCode: 200,
      message: 'success',
      data:
        (await this.orderNotifications?.telegramCardData(
          String(data?.order_id ?? ''),
        )) ?? null,
    }));
  }

  /** Buyurtma xulosalari id ro'yxati bo'yicha (integratsiya posilkalari, tokhPLMP). */
  @MessagePattern({ cmd: 'order.summary_by_ids' })
  findSummariesByIds(
    @Payload() data: { ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findSummariesByIds(data?.ids),
    );
  }

  /**
   * ZQ5cb1KC (Bosh ofis jo'natishi): pochtada qoldirilgan (sabab), skansiz
   * tanlangan (superadmin) va EL raqami qo'lda kiritilgan buyurtmalarga tarix
   * qatori — holat o'zgarmaydi. branch-service / logistics jo'natishdan keyin.
   */
  @MessagePattern({ cmd: 'order.post_dispatch.annotate' })
  annotatePostDispatch(
    @Payload() data: Record<string, unknown>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.requirePostDispatchHistory().annotate(data),
    );
  }

  /**
   * ZQ5cb1KC: berilgan buyurtmalardan hozir «qolib ketgan»lari (sabab,
   * birinchi qoldirilgan vaqt). Faqat o'qish — «Yangi pochtalar» va pochta
   * tafsiloti uchun.
   */
  @MessagePattern({ cmd: 'order.post_left_behind.find' })
  findPostLeftBehind(
    @Payload() data: { order_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.requirePostDispatchHistory().findLeftBehind(data),
    );
  }

  /**
   * ZQ5cb1KC TC7: Bosh ofisda hozir qolib ketganlar jamlanmasi (soni,
   * pochtalari, eng eskisi) — bosh sahifa. Ruxsatni branch-service tekshiradi.
   */
  @MessagePattern({ cmd: 'order.post_left_behind.summary' })
  summarizePostLeftBehind(
    @Payload() data: { hq_branch_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () =>
      successRes(
        await this.requirePostDispatchHistory().summarizeLeftBehind(data),
      ),
    );
  }

  private requirePostDispatchHistory(): PostDispatchHistoryService {
    if (!this.postDispatchHistory) {
      throw new RpcException({
        statusCode: 503,
        message: "Pochta jo'natish tarixi servisi ulanmagan",
      });
    }
    return this.postDispatchHistory;
  }

  /**
   * Pochta ↔ buyurtma tarixi (eski pochta ro'yxati, logistika
   * `logistics.post.orders_by_post` view='all'): berilgan pochtalarga
   * qachondir kirgan buyurtmalar, `joined_at` bo'yicha. Faqat o'qish.
   */
  @MessagePattern({ cmd: 'order.post_membership.find' })
  findPostMemberships(
    @Payload() data: { post_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      if (!this.postMembership) {
        throw new RpcException({
          statusCode: 503,
          message: 'Pochta tarixi servisi ulanmagan',
        });
      }
      return this.postMembership.findByPostIds(data);
    });
  }

  /**
   * Tuman ko'chirilganda (logistika): berilgan tumanlardagi ochiq custody
   * buyurtmalari — eski filialda/kuryerida turganlari eski filialda tugaydi.
   * Keyset sahifalash (`after_id`, `limit` ≤ 1000). Faqat o'qish.
   */
  @MessagePattern({ cmd: 'order.open_custody_by_district' })
  findOpenCustodyByDistrict(
    @Payload()
    data: { district_ids?: unknown; after_id?: unknown; limit?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      if (!this.openCustodyByDistrict) {
        throw new RpcException({
          statusCode: 503,
          message: 'Ochiq custody servisi ulanmagan',
        });
      }
      return this.openCustodyByDistrict.findOpenCustodyByDistrict(data);
    });
  }

  /** Dalil faylining egasi — fayl kirish nazorati uchun (audit S5). */
  @MessagePattern({ cmd: 'order.find_owner_by_proof_file' })
  findOwnerByProofFile(
    @Payload() data: { key?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findOwnerByProofFile(data?.key ?? ''),
    );
  }

  // oNAE3LW9: hudud o'chirish himoyasi va tumanlarni birlashtirish.
  @MessagePattern({ cmd: 'order.geo.usage' })
  geoUsage(
    @Payload() data: { district_id?: string; region_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.countGeoUsage(data ?? {}),
    );
  }

  // Ko'chgan ID'larni qaytaradi; `ids` + `restore_regions` — kompensatsiya.
  @MessagePattern({ cmd: 'order.geo.reassign_district' })
  geoReassignDistrict(
    @Payload() data: GeoReassignInput,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.reassignDistrict(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.branch_can_delete' })
  branchCanDelete(
    @Payload() data: { branch_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.branchCanDelete(data?.branch_id),
    );
  }

  @MessagePattern({ cmd: 'order.find_by_qr' })
  findByQr(@Payload() data: { token: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.orderService.findByQrCode(data.token),
    );
  }

  @MessagePattern({ cmd: 'order.find_by_qr_enriched' })
  findByQrEnriched(
    @Payload() data: { token: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findByQrCodeEnriched(data.token),
    );
  }

  // D148eHMA — skaner uchun YENGIL javob (gateway `?view=light`). To'liq
  // `order.find_by_qr_enriched` o'zgarmagan: bu alohida, opt-in yo'l.
  @MessagePattern({ cmd: 'order.find_by_qr_light' })
  findByQrLight(
    @Payload() data: { token: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findByQrCodeLight(data?.token),
    );
  }

  // CyCV4XHR — QOP (external_batch_token) bo'yicha a'zo posilkalar. Skaner
  // order topa olmaganda (prefiksiz qop yorlig'i) gateway shu yo'lga tushadi.
  @MessagePattern({ cmd: 'order.find_batch_by_external_token' })
  findBatchByExternalToken(
    @Payload()
    data: { token: string; market_id?: string; branch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findBatchByExternalToken(data.token, {
        market_id: data.market_id,
        branch_id: data.branch_id,
      }),
    );
  }

  // qop-3 — hamkor posilkani yangi qop bilan qayta yuborganda qop
  // maydonlari (faqat `new`, integration-service idempotent POST'i chaqiradi).
  @MessagePattern({ cmd: 'order.partner_batch.update' })
  updatePartnerBatch(
    @Payload()
    data: {
      id: string;
      external_batch_ref: string | null;
      external_batch_token: string | null;
      external_batch_size: number | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.updatePartnerBatch(data),
    );
  }

  @MessagePattern({ cmd: 'order.tracking' })
  tracking(
    @Payload()
    data: { id: string; page?: number; limit?: number; audience?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.getTrackingByOrderId(
        data.id,
        data.page,
        data.limit,
        data.audience,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.custody_history' })
  custodyHistory(@Payload() data: { id: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.orderService.getCustodyHistoryByOrderId(data.id),
    );
  }

  /**
   * «Bu buyurtma endi sizda emas» (ega 2026-12-22): gateway «ko'rishga ruxsat
   * yo'q» deyishdan oldin so'raydi — ko'ruvchi buyurtmani ilgari ushlagan
   * bo'lsa, qachon va kimga ketgani; aks holda `null`.
   */
  @MessagePattern({ cmd: 'order.viewer_departure' })
  viewerDeparture(
    @Payload()
    data: {
      id: string;
      viewer: {
        courier_id?: string | null;
        branch_id?: string | null;
        is_hq?: boolean;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.getViewerDeparture(data?.id, data?.viewer),
    );
  }

  @MessagePattern({ cmd: 'order.find_new_markets' })
  findNewMarkets(
    @Payload()
    data:
      | {
          branch_id?: string;
          exclude_branch_source?: boolean;
          start_day?: string;
          end_day?: string;
        }
      | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findNewMarkets(
        data?.branch_id,
        Boolean(data?.exclude_branch_source),
        { start_day: data?.start_day, end_day: data?.end_day },
      ),
    );
  }

  /**
   * wTu14ux7 — «Qabul va yaratish» kunlik hisobi: bugun nechta buyurtma bor
   * va nechtasi qabul qilingan (`GET /orders/intake-progress`). Doira
   * gateway'dan (`order.find_new_markets` bilan AYNI).
   */
  @MessagePattern({ cmd: 'order.intake_progress' })
  intakeProgress(
    @Payload()
    data:
      | {
          branch_id?: string;
          exclude_branch_source?: boolean;
          market_id?: string;
          start_day?: string;
          end_day?: string;
        }
      | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.getIntakeProgress({
        branch_id: data?.branch_id,
        exclude_branch_source: Boolean(data?.exclude_branch_source),
        market_id: data?.market_id,
        start_day: data?.start_day,
        end_day: data?.end_day,
      }),
    );
  }

  /**
   * rW9GHdyU — marketdan tanlangan ish kunlarida qabul qilingan buyurtmalar
   * (`GET /orders/markets/:marketId/received`). Doira — `order.intake_progress`
   * bilan AYNI.
   */
  @MessagePattern({ cmd: 'order.intake_received' })
  intakeReceived(
    @Payload()
    data: {
      market_id: string;
      branch_id?: string;
      exclude_branch_source?: boolean;
      start_day?: string;
      end_day?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findIntakeReceivedByMarket({
        market_id: data?.market_id,
        branch_id: data?.branch_id,
        exclude_branch_source: Boolean(data?.exclude_branch_source),
        start_day: data?.start_day,
        end_day: data?.end_day,
        page: data?.page,
        limit: data?.limit,
      }),
    );
  }

  @MessagePattern({ cmd: 'order.find_new_by_market' })
  findNewByMarket(
    @Payload()
    data: {
      market_id: string;
      branch_id?: string;
      exclude_branch_source?: boolean;
      start_day?: string;
      end_day?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findNewOrdersByMarket(
        data.market_id,
        data.branch_id,
        Boolean(data?.exclude_branch_source),
        { start_day: data?.start_day, end_day: data?.end_day },
      ),
    );
  }

  /**
   * Tashqi posilkani SKANERLAB qabul qilish. Token serverda buyurtmaga
   * moslanadi — ya'ni skanerlash dalili serverda bo'ladi (audit K2).
   *
   * ⚠️ `order.receive` bu yo'lni CHETLAB O'TA OLMAYDI: u tashqi manbali
   * buyurtmani rad etadi va ichki `scanVerified` bayrog'ini message
   * payload'idan qabul qilmaydi.
   */
  @MessagePattern({ cmd: 'order.receive_by_scan' })
  receiveByScan(
    @Payload()
    data: { tokens: string[]; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    // «Kun tartibi»: qabul qilish chegarasi o'tgan — 409 ORDER_RECEIVE_CLOSED.
    // P0-3: qabul qilinadigan HAMMA posilka chegaradan ozod hamkorniki bo'lsa
    // (Rizo qopi) — skan o'tadi.
    const intakeExemption = this.intakeExemption;
    return this.guardOrderIntake(
      context,
      () =>
        this.executeAndAck(context, () =>
          this.lifecycleService.receiveExternalByScan({
            tokens: data?.tokens ?? [],
            requester: data?.requester,
          }),
        ),
      'receive',
      intakeExemption
        ? () => intakeExemption.isScanExempt(data?.tokens)
        : undefined,
    );
  }

  @MessagePattern({ cmd: 'order.receive' })
  receive(
    @Payload()
    data: {
      order_ids: string[];
      search?: string;
      /** Filial doirasini aniqlash uchun — menejer/registrator cheklanadi. */
      requester?: { id?: string; roles?: string[] };
      /** Gateway kutish muddati (epoch ms) — skan auditi 2026-11-28. */
      deadline_at?: number | null;
    },
    @Ctx() context: RmqContext,
  ) {
    // «Kun tartibi»: qabul qilish chegarasi o'tgan — 409 ORDER_RECEIVE_CLOSED.
    return this.guardOrderIntake(
      context,
      () =>
        this.executeAndAck(context, () =>
          this.lifecycleService.receiveNewOrders(
            data.order_ids,
            data.search,
            data.requester,
            undefined,
            // Skan auditi 2026-11-28: gateway kutish muddati — o'tsa yozuvsiz to'xtaydi.
            { deadlineAt: data.deadline_at ?? null },
          ),
        ),
      'receive',
    );
  }

  /** (lQjt6sKP) Almashtirishga tanlanadigan (yetkazilgan) buyurtmalar. */
  @MessagePattern({ cmd: 'order.replaceable' })
  replaceable(
    @Payload()
    data: {
      market_id?: string | null;
      customer_id?: string | null;
      customer_ids?: string[] | null;
      q?: string | null;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.listReplaceableOrders(data ?? {}),
    );
  }

  /** (lQjt6sKP) Almashtirishga tanlangan eski buyurtmalar (qaytarish). */
  @MessagePattern({ cmd: 'order.replacement.returns' })
  replacementReturns(
    @Payload()
    data: {
      market_id?: string | null;
      state?: string | null;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.listReplacementReturns(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.sell' })
  sell(
    @Payload()
    data: {
      id: string;
      dto: {
        comment?: string;
        extraCost?: number;
        paidAmount?: number;
        proofFileKeys?: string[];
        proofFileKeysVerified?: boolean;
        extraCostApproved?: boolean;
        /** (lQjt6sKP) kuryer "eskisini oldim" tasdig'i. */
        oldItemCollected?: boolean | string;
      };
      requester: { id: string; roles?: string[]; branch_id?: string | null };
      request_id?: string;
      /**
       * Ega 2026-12-18: «Tezkor amal» — menejer kuryer nomidan sotsa kuryerga
       * xabar har buyurtmada EMAS, yakunda jamlab (`order.sold_for_courier.notify`).
       * `dto` dan tashqarida — idempotentlik xeshiga kirmaydi.
       */
      courier_notice?: 'batch';
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotentCourierOp(
      context,
      'order.sell',
      data.id,
      data.request_id,
      data.dto,
      () =>
        this.lifecycleService.sellOrder(
          data.requester,
          data.id,
          data.dto ?? {},
          data.request_id,
          data.courier_notice === 'batch' ? { courierNotice: 'batch' } : {},
        ),
    );
  }

  /**
   * Ega 2026-12-18: «Tezkor amal» yakuni — menejer kuryer nomidan sotgan
   * buyurtmalar bo'yicha har kuryerga BITTA jamlangan xabar (ilova + shaxsiy
   * Telegram). Gateway `POST /orders/bulk/sell` dan so'raydi; fail-open.
   *
   * 2026-12-19: boshqa handlerlar kabi `executeAndAck` — aks holda RMQ xabari
   * unacked qoladi (`noAck=false`, prefetch 20): order_queue iste'molchisi
   * to'lib qolib, 30 daqiqada broker kanalni `consumer_timeout` bilan uzadi.
   */
  @MessagePattern({ cmd: 'order.sold_for_courier.notify' })
  notifySoldForCourier(
    @Payload()
    data: {
      manager_id: string;
      dedupe_key: string;
      notices: Array<{ order_id: string; courier_id: string; amount: number }>;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.notifySoldForCourierBatch(data),
    );
  }

  /**
   * Yetkazishdan OLDIN bekor qilish — hamkor posilkasi hali `NEW` da
   * turganda. `order.cancel` `WAITING` + pochta talab qiladi, ya'ni bu
   * holatda ishlamaydi (audit F4).
   */
  @MessagePattern({ cmd: 'order.cancel_pre_delivery' })
  cancelPreDelivery(
    @Payload()
    data: { order_id: string; reason?: string | null; actor?: string | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.cancelPreDeliveryOrder(data),
    );
  }

  @MessagePattern({ cmd: 'order.cancel' })
  cancel(
    @Payload()
    data: {
      id: string;
      dto: {
        comment?: string;
        reason?: string;
        paidAmount?: number;
        extraCost?: number;
        proofFileKeys?: string[];
        proofFileKeysVerified?: boolean;
        extraCostApproved?: boolean;
      };
      requester: { id: string; roles?: string[]; branch_id?: string | null };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    const handler = () =>
      // (ZDweRm02) Hamkor yo'lida xato matni — tashqi shartnoma, o'zgarmaydi.
      keepPartnerCancelMessage(data.requester, () =>
        this.lifecycleService.cancelOrder(
          data.requester,
          data.id,
          data.dto ?? {},
          data.request_id,
        ),
      );
    // E2: hamkor bekor qilishi — yiqilgan urinish kalitni zaharlamaydi.
    if (
      typeof data.request_id === 'string' &&
      PARTNER_CANCEL_REQUEST_ID_RE.test(data.request_id)
    ) {
      return this.runIdempotent(
        context,
        'order.cancel',
        data.request_id,
        handler,
        { reclaimFailed: true },
      );
    }
    return this.runIdempotentCourierOp(
      context,
      'order.cancel',
      data.id,
      data.request_id,
      data.dto,
      handler,
    );
  }

  @MessagePattern({ cmd: 'order.could_not_deliver' })
  couldNotDeliver(
    @Payload()
    data: {
      id: string;
      dto: { reason?: string };
      requester: { id: string; roles?: string[] };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotentCourierOp(
      context,
      'order.could_not_deliver',
      data.id,
      data.request_id,
      data.dto,
      () =>
        this.lifecycleService.couldNotDeliverOrder(
          data.requester,
          data.id,
          data.dto ?? {},
        ),
    );
  }

  @MessagePattern({ cmd: 'order.partly_sell' })
  partlySell(
    @Payload()
    data: {
      id: string;
      dto: {
        order_item_info: PartlySellRequestItem[];
        totalPrice: number;
        extraCost?: number;
        comment?: string;
        proofFileKeys?: string[];
        proofFileKeysVerified?: boolean;
        extraCostApproved?: boolean;
        /** (lQjt6sKP) kuryer "eskisini oldim" tasdig'i. */
        oldItemCollected?: boolean | string;
      };
      requester: { id: string; roles?: string[]; branch_id?: string | null };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotentCourierOp(
      context,
      'order.partly_sell',
      data.id,
      data.request_id,
      data.dto,
      () =>
        this.lifecycleService.partlySellOrder(
          data.requester,
          data.id,
          data.dto,
          data.request_id,
        ),
    );
  }

  @MessagePattern({ cmd: 'order.extra_cost_approval.list' })
  listExtraCostApprovals(
    @Payload()
    data: {
      // (6QLF7nst) market_id — faqat MARKET_OPERATOR uchun, gateway a'zoliklardan
      // qo'yadi; 3b: 2+ faol market — `market_ids`.
      requester: {
        id: string;
        roles?: string[];
        market_id?: string | null;
        market_ids?: string[] | null;
      };
      status?: string;
      auto_approved?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.listExtraCostApprovals(data.requester, {
        status: data.status,
        auto_approved: data.auto_approved,
      }),
    );
  }

  /**
   * (GykuOz8f) «Qo'shimcha xarajatli buyurtmalar» sahifasi (kuryer, filial
   * menejeri, market, market operatori). `requester` — gateway tokendan
   * (`branch_id`; operator uchun `market_id` identity'dan).
   */
  @MessagePattern({ cmd: 'order.extra_cost.page' })
  pageExtraCosts(
    @Payload()
    data: {
      requester: {
        id: string;
        roles?: string[];
        branch_id?: string | null;
        market_id?: string | null;
      };
      tab?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.pageExtraCosts(data.requester, {
        tab: data.tab,
        page: data.page,
        limit: data.limit,
      }),
    );
  }

  /** (GykuOz8f) So'rov isbotining fayl kaliti — ro'yxat bilan AYNI ko'rish qoidasi. */
  @MessagePattern({ cmd: 'order.extra_cost.proof' })
  extraCostProof(
    @Payload()
    data: {
      requester: {
        id: string;
        roles?: string[];
        branch_id?: string | null;
        market_id?: string | null;
      };
      id: string;
      index: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.extraCostProofKey(
        data.requester,
        data.id,
        data.index,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.extra_cost_approval.approve' })
  approveExtraCostApproval(
    @Payload()
    data: {
      id: string;
      dto?: { comment?: string };
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.approveExtraCostApproval(
        data.requester,
        data.id,
        data.dto,
      ),
    );
  }

  /**
   * (SPEC v2 §3.5) Kechiktirilgan E tasdig'idagi ortiqcha — market
   * buyurtmalariga (pul ko'chmaydi), aynan bir marta. Faqat finance
   * (`finance.market.extra_cost_overage`, market sinxroni navbatida)
   * chaqiradi; gateway'da marshrut yo'q.
   */
  @MessagePattern({ cmd: 'order.extra_cost.apply_overage' })
  applyExtraCostOverage(
    @Payload()
    data: {
      approval_id?: string;
      market_id?: string;
      amount?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.applyDeferredExtraCostOverage(data),
    );
  }

  @MessagePattern({ cmd: 'order.extra_cost_approval.reject' })
  rejectExtraCostApproval(
    @Payload()
    data: {
      id: string;
      dto?: { comment?: string; reason?: string };
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.rejectExtraCostApproval(
        data.requester,
        data.id,
        data.dto,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.rollback_waiting' })
  rollbackToWaiting(
    @Payload()
    data: {
      id: string;
      requester: { id: string; roles?: string[] };
      dto?: {
        target_status?: 'waiting' | 'cancelled' | 'cancelled_sent';
        /** (ega 2026-12-18) Sayt/bot — majburiy (gateway); kargo yo'lida yo'q. */
        reason?: string;
        reason_comment?: string;
        /** (ega 2026-12-26) «Bekor qilindi»da posilka joyi: `current` | `hq`. */
        parcel_place?: string | null;
      };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotentCourierOp(
      context,
      'order.rollback_waiting',
      data.id,
      data.request_id,
      data.dto,
      () =>
        this.lifecycleService.rollbackOrderToWaiting(
          data.requester,
          data.id,
          data.dto,
          data.request_id,
        ),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.courier_to_branch' })
  settlementCourierToBranch(
    @Payload()
    data: {
      dto: { courier_id: string; amount: number };
      requester: { id: string; roles?: string[] };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.settlement.courier_to_branch',
      data.request_id,
      () => this.settlementService.settleCourierToBranch(),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.branch_to_hq' })
  settlementBranchToHq(
    @Payload()
    data: {
      dto: { branch_id: string; amount: number };
      requester: { id: string; roles?: string[] };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.settlement.branch_to_hq',
      data.request_id,
      () => this.settlementService.settleBranchToHq(),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.hq_to_market' })
  settlementHqToMarket(
    @Payload()
    data: {
      dto: { market_id: string; amount: number };
      requester: { id: string; roles?: string[] };
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.settlement.hq_to_market',
      data.request_id,
      () => this.settlementService.settleHqToMarket(),
    );
  }

  // State-only FIFO advance, called by the gateway right after a production
  // finance.cashbox.payment_* succeeds, so order_settlement tracks which orders'
  // COD reached which level (keeps the rollback guard accurate). (Audit I1/I2.)
  /**
   * ⚠️ `reclaimFailed: true` (audit M8). Bu hodisa finance outbox'idan keladi
   * va HAR qayta urinish AYNAN shu `request_id` ni olib keladi. Ilgari bitta
   * tranzient xato (postgres qayta ishga tushishi, pool to'lishi, lock
   * timeout) kalitni `failed` qilib keshlab qo'yardi: keyingi har urinish o'sha
   * keshlangan xatoni olardi va 10 urinishdan keyin hodisa abadiy yo'qolardi —
   * kassa ko'chgan, daftar esa hech qachon yetib olmasdi.
   *
   * Qayta urinish xavfsiz: `advanceSettlement` faqat FIFO commit'idan OLDIN
   * xato otadi, commit esa token'ning "applied" belgisi bilan atomik — ya'ni
   * qayta ishga tushgan handler (bu yoki lease qayta egallanishi orqali)
   * allaqachon qo'llangan to'lovni ikkinchi marta qo'llamaydi.
   */
  @MessagePattern({ cmd: 'order.settlement.advance' })
  settlementAdvance(
    @Payload()
    data: {
      level:
        | 'courier_to_branch'
        | 'branch_to_hq'
        | 'hq_to_market'
        // 63HO6cBU (PR-C) — filial menejeri o'z marketiga, match "X:M".
        | 'branch_to_market';
      match_value: string;
      amount: number;
      requester_id?: string;
      request_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.settlement.advance',
      data.request_id,
      () => this.settlementService.advanceSettlement(data),
      { reclaimFailed: true },
    );
  }

  /**
   * T6-BE-3 — superadmin to'lovni qaytargan / tuzatgan: daftar orqaga
   * suriladi (finance outbox'i, doimiy pattern). `reclaimFailed` va
   * "applied" belgisi — advance bilan bir xil (M8): qayta yetkazish hech
   * narsani ikki marta qayta ochmaydi.
   */
  @MessagePattern({ cmd: 'order.settlement.retreat' })
  settlementRetreat(
    @Payload()
    data: {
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
    },
    @Ctx() context: RmqContext,
  ) {
    return this.runIdempotent(
      context,
      'order.settlement.retreat',
      data.request_id,
      () => this.settlementService.retreatSettlement(data),
      { reclaimFailed: true },
    );
  }

  /**
   * T6-BE-3 — marketga to'lov qaytarilganda buyurtmaning to'langan qismini
   * kamaytirish (finance fon sinxroni). Qiymatlar mutlaq — idempotent.
   */
  @MessagePattern({ cmd: 'order.payment_reversal.apply' })
  paymentReversalApply(
    @Payload()
    data: {
      order_id: string;
      paid_amount: number;
      status: Order_status;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.applyPaymentReversal(data),
    );
  }

  /**
   * C8 (CODE-06) — kuryerning SOF-NOL PENDING savdo qatorlarini yopish.
   * branch-service kuryerni o'tkazish / filialdan chiqarishdan oldin
   * (best-effort) chaqiradi: qatorlar yig'indisi AYNAN 0 tiyin va qoldiq 0
   * bo'lsagina, nol lump-sum FIFO bilan bitta tranzaksiyada yopiladi. Pul
   * ko'chmaydi; shartlar bajarilmasa hech narsa o'zgarmaydi
   * (`closed_count: 0`). Xatolar har doim RpcException.
   */
  @MessagePattern({ cmd: 'order.settlement.close_zero_courier_rows' })
  settlementCloseZeroCourierRows(
    @Payload()
    data: {
      courier_id?: string | null;
      requester?: { id?: string | null; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.closeZeroCourierRows(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.find_by_order' })
  settlementFindByOrder(
    @Payload() data: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getSettlementByOrderId(data.id),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.financial_balance_summary' })
  settlementFinancialBalanceSummary(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.settlementService.getFinancialBalanceSettlementSummary(),
    );
  }

  /**
   * Bitta filial kesimidagi hisob-kitob yig'indisi (audit C1). Manager paneli
   * ilgari buni 5 000 tagacha buyurtmani tortib olib JS'da hisoblardi.
   */
  /** 63HO6cBU (PR-C) — filial marketlari va har biriga filial ulushi. */
  @MessagePattern({ cmd: 'order.settlement.branch_markets' })
  settlementBranchMarkets(
    @Payload() data: { branch_id?: string | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getBranchMarkets(data ?? {}),
    );
  }

  /** 63HO6cBU (PR-C) — bitta market: filialnikimi va filial ulushi. */
  @MessagePattern({ cmd: 'order.settlement.branch_market_share' })
  settlementBranchMarketShare(
    @Payload()
    data: {
      branch_id?: string | null;
      market_id?: string | null;
      pending_tokens?: unknown;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getBranchMarketShare(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.settlement.branch_summary' })
  settlementBranchSummary(
    @Payload() data: { branch_id?: string | null; courier_ids?: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getBranchSettlementSummary(data ?? {}),
    );
  }

  /**
   * Bitta kuryerning PENDING savdo qatorlari HQ / filial kesimida (B4). Faqat
   * o'qiydi — gateway superadmin/admin kuryerdan pul olishidan oldin
   * filialga tegishli topshirilmagan savdo yo'qligini shu bilan tekshiradi.
   */
  @MessagePattern({ cmd: 'order.settlement.courier_scope' })
  settlementCourierScope(
    @Payload() data: { courier_id?: string | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getCourierSettlementScope(data ?? {}),
    );
  }

  /**
   * R3 — kuryerni filialdan filialga o'tkazish tekshiruvining order qismi:
   * PENDING savdo, qat'iy o'qilgan qoldiq, qo'lidagi buyurtmalar va ko'rib
   * chiqilmagan qo'shimcha xarajat so'rovlari. Faqat o'qiydi — branch-service
   * chaqiradi (`branch.user.courier_transfer_check`).
   */
  @MessagePattern({ cmd: 'order.courier_transfer_check' })
  courierTransferCheck(
    @Payload() data: { courier_id?: string | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.getCourierTransferCheck(data ?? {}),
    );
  }

  /**
   * Kargo hisob-kitob qilgan buyurtmalarni HQ'ga yetgan deb belgilash
   * (audit M5).
   */
  @MessagePattern({ cmd: 'order.settlement.provider_settled' })
  settlementProviderSettled(
    @Payload() data: { order_ids?: string[]; requester_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.markProviderSettledToHq(data ?? {}),
    );
  }

  /**
   * DxdZFdIk — kargo to'lovi bekor qilinganda o'sha buyurtmalarning "HQ'ga
   * yetdi" holatini qaytarish (`provider_settled` ning teskarisi).
   */
  @MessagePattern({ cmd: 'order.settlement.provider_unsettled' })
  settlementProviderUnsettled(
    @Payload() data: { order_ids?: string[]; requester_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.settlementService.revertProviderSettledToHq(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.initiate_return' })
  initiateReturn(
    @Payload()
    data: {
      id: string;
      dto: { reason?: string };
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.initiateReturn(
        data.requester,
        data.id,
        data.dto ?? {},
      ),
    );
  }

  /** T8 (0OUcHZ7R): maxsus belgilar — PUT /orders/:id/special-categories. */
  @MessagePattern({ cmd: 'order.special_categories.set' })
  setSpecialCategories(
    @Payload()
    data: {
      id: string;
      special_categories: unknown;
      requester: {
        id: string;
        roles?: string[];
        market_id?: string | null;
        market_ids?: string[] | null;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.setSpecialCategories(
        data.id,
        data.special_categories,
        data.requester,
      ),
    );
  }

  /** 2026-11-16 — operatori yo'q buyurtmaga keyin operator biriktirish. */
  @MessagePattern({ cmd: 'order.operator.assign' })
  assignOperator(
    @Payload()
    data: {
      id: string;
      operator_id: string;
      operator_name?: string | null;
      market_id: string;
      requester: { id: string; roles?: string[]; market_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.assignOperator(
        data.id,
        {
          operator_id: data.operator_id,
          operator_name: data.operator_name,
          market_id: data.market_id,
        },
        data.requester,
      ),
    );
  }

  /**
   * 2026-11-20: operator ismi faqat matn bo'lib qolgan (operator_id siz) eski
   * buyurtmalar — ism bo'yicha guruhlar (market «Operatorlar» sahifasi).
   */
  @MessagePattern({ cmd: 'order.operator.unlinked' })
  listUnlinkedOperatorOrders(
    @Payload() data: { market_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.listUnlinkedOperatorOrders(data?.market_id),
    );
  }

  /**
   * 2026-11-20: bir operatorni ko'p buyurtmaga — har biri `order.operator.assign`
   * qoidasi bilan (gateway operatorni bir marta tekshiradi).
   */
  @MessagePattern({ cmd: 'order.operator.assign_bulk' })
  assignOperatorBulk(
    @Payload()
    data: {
      order_ids: string[];
      operator_id: string;
      operator_name?: string | null;
      market_id: string;
      requester: { id: string; roles?: string[]; market_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.assignOperatorBulk(
        data?.order_ids,
        {
          operator_id: data?.operator_id,
          operator_name: data?.operator_name,
          market_id: data?.market_id,
        },
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.mark_returned_to_market' })
  markReturnedToMarket(
    @Payload()
    data: {
      id: string;
      requester: { id: string; roles?: string[] };
      authorization_token?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.markReturnedToMarket(
        data.requester,
        data.id,
        data.authorization_token,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.update' })
  update(
    @Payload()
    data: {
      id: string;
      dto: {
        market_id?: string;
        customer_id?: string;
        where_deliver?: Where_deliver;
        total_price?: number;
        to_be_paid?: number;
        paid_amount?: number;
        status?: Order_status;
        return_requested?: boolean;
        comment?: string | null;
        operator?: string | null;
        post_id?: string | null;
        canceled_post_id?: string | null;
        branch_id?: string | null;
        current_batch_id?: string | null;
        courier_id?: string | null;
        assigned_at?: string | Date | null;
        return_reason?: string | null;
        district_id?: string | null;
        region_id?: string | null;
        address?: string | null;
        qr_code_token?: string | null;
        external_id?: string | null;
        source?: Order_source;
        items?: Array<{
          product_id?: string | null;
          product_name?: string | null;
          quantity?: number;
        }>;
      };
      requester?: {
        id?: string;
        roles?: string[];
        note?: string | null;
        /** o10nrbkB (BG5): bekor pochta jo'natuvchisi (logistics qabuli). */
        canceled_post_sender?: {
          user_id?: string | null;
          role?: string | null;
          branch_id?: string | null;
        } | null;
        /** Jo'natilgan pochta boshqa filialga o'tkazildi (branch-service). */
        post_branch_reassign?: {
          post_id?: string | null;
          from_branch_id?: string | null;
          from_branch_name?: string | null;
          to_branch_id?: string | null;
          to_branch_name?: string | null;
        } | null;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    // Backward compatibility: old pattern now supports full update payload too.
    return this.executeAndAck(context, () =>
      this.lifecycleService.updateFull(data.id, data.dto, data.requester),
    );
  }

  /**
   * Bir xil o'zgarishni ko'p buyurtmaga (≤500) — bitta so'rovda (logistics
   * bekor pochta qabuli). Har buyurtma `updateFull` bilan alohida yoziladi;
   * javob: `{ results: [{ id, ok, error? }] }`, biri xato bersa qolgani yoziladi.
   */
  @MessagePattern({ cmd: 'order.update_many' })
  updateMany(
    @Payload()
    data: {
      ids: string[];
      dto: Parameters<OrderLifecycleService['updateFullMany']>[1];
      requester?: Parameters<OrderLifecycleService['updateFullMany']>[2];
      /** Buyurtmaga xos tekshiruv (bekor jo'natish: `canceled_send_guard`). */
      per_order?: Parameters<OrderLifecycleService['updateFullMany']>[3];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.updateFullMany(
        data?.ids,
        data?.dto ?? {},
        data?.requester,
        data?.per_order,
      ),
    );
  }

  /**
   * Bekor jo'natish to'plami: har buyurtma o'z `canceled_send_guard` i bilan.
   * Alohida buyruq — uni bilmaydigan eski order-service `per_order` ni
   * e'tiborsiz qoldirib tekshiruvsiz yozmasin (logistics handler yo'q bo'lsa
   * har buyurtmani alohida yozadi).
   */
  @MessagePattern({ cmd: 'order.update_many_guarded' })
  updateManyGuarded(
    @Payload()
    data: {
      ids: string[];
      dto: Parameters<OrderLifecycleService['updateFullMany']>[1];
      requester?: Parameters<OrderLifecycleService['updateFullMany']>[2];
      per_order?: Parameters<OrderLifecycleService['updateFullMany']>[3];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      const ids = Array.isArray(data?.ids) ? data.ids.map(String) : [];
      const perOrder = data?.per_order ?? {};
      if (ids.some((id) => !perOrder[id]?.canceled_send_guard)) {
        throw new RpcException({
          statusCode: 400,
          message: "Har buyurtma uchun jo'natish tekshiruvi kerak",
        });
      }
      return this.lifecycleService.updateFullMany(
        ids,
        data?.dto ?? {},
        data?.requester,
        perOrder,
      );
    });
  }

  @MessagePattern({ cmd: 'order.update_full' })
  updateFull(
    @Payload()
    data: {
      id: string;
      dto: {
        market_id?: string;
        customer_id?: string;
        where_deliver?: Where_deliver;
        total_price?: number;
        to_be_paid?: number;
        /** Faqat hamkor posilkasini yangilash (Fnu6PRya). */
        paid_online_amount?: number;
        paid_amount?: number;
        status?: Order_status;
        return_requested?: boolean;
        comment?: string | null;
        operator?: string | null;
        post_id?: string | null;
        canceled_post_id?: string | null;
        branch_id?: string | null;
        current_batch_id?: string | null;
        courier_id?: string | null;
        assigned_at?: string | Date | null;
        return_reason?: string | null;
        district_id?: string | null;
        region_id?: string | null;
        address?: string | null;
        qr_code_token?: string | null;
        external_id?: string | null;
        source?: Order_source;
        items?: Array<{
          product_id?: string | null;
          product_name?: string | null;
          quantity?: number;
        }>;
      };
      requester?: { id?: string; roles?: string[]; note?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.updateFull(data.id, data.dto, data.requester),
    );
  }

  /**
   * ONLAYN TO'LOVNI QAYD ETISH (7-bosqich).
   *
   * ⚠️ Pulni kassaga KO'CHIRMAYDI — faqat buyurtmadagi to'lov maydonlarini
   * yangilaydi. Dublikatning qat'iy to'sig'i chaqiruvchida
   * (`payment_transactions` UNIQUE), shu bois bu handler idempotentlikni
   * o'zi ta'minlamaydi.
   */
  @MessagePattern({ cmd: 'order.payment.record' })
  recordOnlinePayment(@Payload() data: any, @Ctx() context: RmqContext) {
    /**
     * ⚠️ `runIdempotent`, `executeAndAck` EMAS (adversarial topilma, kritik).
     *
     * RMQ `at-least-once` yetkazadi: ack yo'lda yo'qolsa xabar QAYTA
     * keladi. `recordOnlinePayment` esa KUMULATIV
     * (`paid_online_amount += amount`) — ya'ni qayta yetkazish summani
     * ikki marta qo'shardi va buyurtma "ortiqcha to'langan" bo'lib qolardi.
     *
     * Chaqiruvchi tomonidagi `payment_transactions` UNIQUE bu holatdan
     * QUTQARMAYDI: u integration-service ichida, bu esa order-service'ga
     * kelgan xabarning qayta yetkazilishi.
     *
     * Kalit tranzaksiya va holatdan yasaladi — ayni to'lov hodisasi bir
     * marta qo'llanadi, `pending`/`succeeded`/`refunded` esa alohida.
     */
    const requestId =
      data?.request_id ??
      [
        'payment',
        String(data?.integration_slug ?? ''),
        String(data?.provider_transaction_id ?? ''),
        String(data?.status ?? ''),
      ].join(':');

    return this.runIdempotent(context, 'order.payment.record', requestId, () =>
      this.lifecycleService.recordOnlinePayment(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.receive_external' })
  receiveExternalOrders(
    @Payload()
    data: {
      integration_id: string;
      orders: any[];
      options?: { strict?: boolean; normalized?: boolean };
    },
    @Ctx() context: RmqContext,
  ) {
    // Tashqi sayt importi / CRM webhook — yangi buyurtma; qabul yopiq — 409
    // (butun partiya, yarim yo'lda uzilmaydi).
    return this.guardOrderIntake(context, () =>
      this.executeAndAck(context, () =>
        this.lifecycleService.receiveExternalOrders(data),
      ),
    );
  }

  /**
   * Sayt skanida dublikat tekshiruvi (2026-12-17) — faqat o'qiydi, qabul
   * yopiq bo'lsa ham ishlaydi (operator posilkani ro'yxatga qo'shadi xolos).
   */
  @MessagePattern({ cmd: 'order.external.check_duplicates' })
  checkExternalDuplicates(
    @Payload() data: { integration_id?: string; items?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.checkExternalDuplicates(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.external.find_all' })
  findAllExternal(
    @Payload()
    data: {
      query: {
        market_id?: string;
        branch_id?: string;
        status?: Order_status | Order_status[] | string | string[];
        start_day?: string;
        end_day?: string;
        fetch_all?: boolean | string;
        page?: number;
        limit?: number;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findAllExternal(data.query ?? {}),
    );
  }

  // 0d11ewk7 — kuryer tablari badge'i (waiting/all/cancelled) bitta so'rovda.
  @MessagePattern({ cmd: 'order.courier_counts' })
  courierOrderCounts(
    @Payload() data: { courier_id?: string; post_ids?: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.courierOrderCounts(data ?? {}),
    );
  }

  // 2026-12-19 — logistics «Yangi» / «Rad etilgan» pochtalar: son va summa bitta so'rovda.
  @MessagePattern({ cmd: 'order.post_totals' })
  postOrderTotals(
    @Payload()
    data: Parameters<OrderServiceService['postOrderTotals']>[0] | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () =>
      successRes(
        await this.orderService.postOrderTotals(data ?? {}),
        200,
        'Post order totals',
      ),
    );
  }

  // onXzDc5n — GET /orders/courier-hold/summary (kuryer bo'yicha jamlama).
  // Doira (market / filial / kuryer) gateway'da tokendan hal qilinadi.
  @MessagePattern({ cmd: 'order.courier_hold.summary' })
  courierHoldSummary(
    @Payload() data: { query?: CourierHoldSummaryQuery } | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () => {
      if (!this.courierHold) {
        throw new RpcException({
          statusCode: 503,
          message: 'Kuryer jamlamasi xizmati mavjud emas',
        });
      }
      return successRes(
        await this.courierHold.summary(data?.query ?? {}),
        200,
        'Courier hold summary',
      );
    });
  }

  // GaBIPi3Z — GET /orders/status-counts (holat tablari + «Qabul va yaratish»).
  @MessagePattern({ cmd: 'order.status_counts' })
  orderStatusCounts(
    @Payload()
    data: Parameters<OrderServiceService['statusCounts']>[0] | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.statusCounts(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.external.create' })
  createExternal(
    @Payload()
    data: {
      dto: {
        market_id: string;
        customer_id: string;
        where_deliver?: Where_deliver;
        total_price?: number;
        to_be_paid?: number;
        paid_amount?: number;
        status?: Order_status;
        comment?: string | null;
        operator?: string | null;
        post_id?: string | null;
        district_id?: string | null;
        region_id?: string | null;
        address?: string | null;
        qr_code_token?: string | null;
        external_id?: string | null;
        items?: Array<{ product_id: string; quantity?: number }>;
      };
      /**
       * fix3b: gateway (POST /orders/external) so'rovchini DOIM uzatadi.
       * Ilgari bu handler uni tashlab yuborardi — `createExternalOrder`
       * har kimni imtiyozsiz deb hisoblardi (SA/ADMIN maydonlari ham
       * olib tashlanardi) va filial xodimi buyurtmasi HQ ga tushardi.
       */
      requester?: {
        id?: string;
        roles?: string[];
        branch_id?: string | null;
      } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.guardOrderIntake(context, () =>
      this.executeAndAck(context, () =>
        this.lifecycleService.createExternalOrder(data.dto, data.requester),
      ),
    );
  }

  /**
   * Ega 2026-12-09: market bot buyurtmasini tasdiqlaydi (`created → new`)
   * yoki bekor qiladi — gateway `POST /orders/market-confirm` (market_ids
   * gateway hal qilgan doira).
   */
  @MessagePattern({ cmd: 'order.market_confirm' })
  marketConfirm(
    @Payload()
    data: {
      order_ids: string[];
      decision: 'confirm' | 'cancel';
      market_ids: string[];
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.marketConfirmOrders(data),
    );
  }

  @MessagePattern({ cmd: 'order.delete' })
  remove(
    @Payload()
    data: { id: string; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.remove(data.id, data.requester),
    );
  }

  /**
   * yokjwjXG — `POST /post/delete` (faqat superadmin): buyurtmalarni SHU
   * pochtadan o'chirish (soft-delete, bekor qilish EMAS). Hammasi-yoki-hech
   * biri, bitta tranzaksiya; idempotent (o'chirilganlar `skipped`).
   */
  @MessagePattern({ cmd: 'order.post.delete_orders' })
  deleteOrdersFromPost(
    @Payload()
    data: {
      post_id?: string;
      order_ids?: string[];
      reason?: string;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.deleteOrdersFromPost(data ?? {}),
    );
  }

  // ==================== Enriched Endpoints ====================

  @MessagePattern({ cmd: 'order.find_all_enriched' })
  findAllEnriched(
    @Payload() data: { query: Record<string, unknown> },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findAllEnriched(data.query as any),
    );
  }

  @MessagePattern({ cmd: 'order.find_by_id_enriched' })
  findByIdEnriched(
    @Payload() data: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findByIdEnriched(data.id),
    );
  }

  /**
   * (2026-12-24) Bir nechta buyurtma bitta so'rovda (`order.find_by_id_enriched`
   * bilan AYNI shakl; so'ralgan tartibda, topilmagani `null`). Transfer-batch
   * tafsilotidagi N+1 o'rniga.
   */
  @MessagePattern({ cmd: 'order.find_by_ids_enriched' })
  findByIdsEnriched(
    @Payload() data: { ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findByIdsEnriched(data?.ids),
    );
  }

  /**
   * Kiruvchi posilkalarning manbalari — "Kiruvchi posilkalar" ekrani avval
   * manba so'raydi, keyin o'sha manbaning posilkalarini skanerlaydi.
   */
  /** Saytlardan olingan buyurtmalar soni (integration-service ro'yxati uchun). */
  @MessagePattern({ cmd: 'order.external.import_stats' })
  findExternalImportStats(
    @Payload() data: { slugs?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, async () =>
      successRes(await this.orderService.findExternalImportStats(data?.slugs)),
    );
  }

  @MessagePattern({ cmd: 'order.find_external_sources' })
  findExternalSources(
    @Payload() data: { branch_id?: string } | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findExternalSourcesEnriched(data?.branch_id),
    );
  }

  @MessagePattern({ cmd: 'order.find_new_markets_enriched' })
  findNewMarketsEnriched(
    @Payload()
    data:
      | {
          branch_id?: string;
          exclude_branch_source?: boolean;
          search?: string;
          start_day?: string;
          end_day?: string;
        }
      | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findNewMarketsEnriched(
        data?.branch_id,
        Boolean(data?.exclude_branch_source),
        {
          search: data?.search,
          start_day: data?.start_day,
          end_day: data?.end_day,
        },
      ),
    );
  }

  @MessagePattern({ cmd: 'order.find_new_by_market_enriched' })
  findNewByMarketEnriched(
    @Payload()
    data: {
      market_id: string;
      branch_id?: string;
      exclude_branch_source?: boolean;
      search?: string;
      start_day?: string;
      end_day?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findNewByMarketEnriched(
        data.market_id,
        data.branch_id,
        Boolean(data?.exclude_branch_source),
        {
          search: data?.search,
          start_day: data?.start_day,
          end_day: data?.end_day,
        },
      ),
    );
  }

  @MessagePattern({ cmd: 'order.find_cancelled_markets_enriched' })
  findCancelledMarketsEnriched(
    @Payload()
    data: {
      market_id?: string;
      branch_id?: string;
      holder_type?: OrderHolderType;
      exclude_branch_source?: boolean;
      search?: string;
      start_day?: string;
      end_day?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findCancelledMarketsEnriched({
        market_id: data?.market_id,
        branch_id: data?.branch_id,
        holder_type: data.holder_type,
        exclude_branch_source: Boolean(data?.exclude_branch_source),
        search: data?.search,
        start_day: data?.start_day,
        end_day: data?.end_day,
      }),
    );
  }

  /** «Bekor qilinganlar → Topshirilgan» (HQ) — «Marketga jo'natish» partiyalari (gateway: SA/admin/HQ registratori). */
  @MessagePattern({ cmd: 'order.cancelled_handover_batches.find' })
  findCancelledHandoverBatches(
    @Payload()
    data: {
      start_day?: string;
      end_day?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findCancelledHandoverBatches({
        start_day: data?.start_day,
        end_day: data?.end_day,
        search: data?.search,
        page: data?.page,
        limit: data?.limit,
      }),
    );
  }

  /** Bitta partiya buyurtmalari (`batch_id` — ro'yxat qatoridagi `id`). */
  @MessagePattern({ cmd: 'order.cancelled_handover_batches.find_one' })
  findCancelledHandoverBatch(
    @Payload() data: { batch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findCancelledHandoverBatch(
        String(data?.batch_id ?? ''),
      ),
    );
  }

  @MessagePattern({ cmd: 'order.find_cancelled_by_market_enriched' })
  findCancelledByMarketEnriched(
    @Payload()
    data: {
      market_id: string;
      branch_id?: string;
      holder_type?: OrderHolderType;
      exclude_branch_source?: boolean;
      /** M0EPcJVf (BG3) — faqat market roli (gateway). */
      stages?: CancelReturnStage[];
      start_day?: string;
      end_day?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findCancelledByMarketEnriched(data.market_id, {
        branch_id: data?.branch_id,
        holder_type: data.holder_type,
        exclude_branch_source: Boolean(data?.exclude_branch_source),
        stages: data?.stages,
        start_day: data?.start_day,
        end_day: data?.end_day,
      }),
    );
  }

  @MessagePattern({ cmd: 'order.market_cancelled_handover.create_qr' })
  createMarketCancelledHandoverQr(
    @Payload()
    data: {
      market_id: string;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.createMarketCancelledHandoverQr(data),
    );
  }

  @MessagePattern({ cmd: 'order.market_cancelled_handover.scan_qr' })
  scanMarketCancelledHandoverQr(
    @Payload()
    data: {
      qr_token: string;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.scanMarketCancelledHandoverQr(data),
    );
  }

  /** zkRab9M2 (BG6) — QR o'rniga market ekranidagi 6 xonali kod bilan ruxsat. */
  @MessagePattern({ cmd: 'order.market_cancelled_handover.verify_pin' })
  verifyMarketCancelledHandoverPin(
    @Payload()
    data: {
      market_id: string;
      pin: string;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.verifyMarketCancelledHandoverPin(data),
    );
  }

  @MessagePattern({ cmd: 'order.market_cancelled_handover.complete' })
  completeMarketCancelledHandover(
    @Payload()
    data: {
      market_id: string;
      order_ids: string[];
      authorization_token?: string;
      manual_overrides?: Array<{ order_id: string; reason: string }>;
      selected?: boolean;
      admin_override?: { reason?: string; comment?: string } | null;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.completeMarketCancelledHandover(data),
    );
  }

  @MessagePattern({ cmd: 'order.update_normalized' })
  updateNormalized(
    @Payload()
    data: {
      id: string;
      dto: Record<string, any>;
      requester?: { id?: string; roles?: string[]; note?: string | null };
      /** T6 — finance to'lov tuzatishi sinxroni: hamkorga holat yuborilmaydi. */
      suppress_external_sync?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      const normalized = this.orderService.normalizeUpdatePayload(data.dto);
      return data.suppress_external_sync === true
        ? this.lifecycleService.updateFull(
            data.id,
            normalized as any,
            data.requester,
            undefined,
            { suppressExternalSync: true },
          )
        : this.lifecycleService.updateFull(
            data.id,
            normalized as any,
            data.requester,
          );
    });
  }

  /**
   * PATCH /orders/:id va /:id/full — FAQAT gateway'ning HTTP tahrir yo'li
   * (fix3b; M11/CODE-03).
   *
   * Taqiqlangan maydon / rol / filial doirasi qoidalari (`updateFromApi`)
   * FAQAT shu yerda qo'llanadi. `order.update`, `order.update_full` va
   * `order.update_normalized` avvalgidek to'g'ridan-to'g'ri `updateFull` ga
   * boradi — ularni ichki oqimlar ishlatadi va status/custody maydonlarini
   * qonuniy yozadi: filial dispatch (registrator/menejer so'rovchisi bilan
   * `status: 'on the road'`, `post_id`, `branch_id`), logistika (pochta
   * yuborish/qabul, qaytarish), finance `writeOrderPayment` (so'rovchisiz
   * `paid`/`partly_paid` + `paid_amount`). Qoidalar o'sha naqshlarga
   * qo'yilsa bu oqimlar 400/403 bilan to'xtardi.
   *
   * DTO `order.update_normalized` dagi kabi normallashtiriladi (gateway xom
   * PATCH tanasini yuboradi).
   */
  @MessagePattern({ cmd: 'order.update_from_api' })
  updateFromApi(
    @Payload()
    data: {
      id: string;
      dto: Record<string, any>;
      requester?: { id?: string; roles?: string[]; note?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      const normalized = this.orderService.normalizeUpdatePayload(
        data?.dto ?? {},
      );
      return this.lifecycleService.updateFromApi(
        data?.id,
        normalized,
        data?.requester,
      );
    });
  }

  /**
   * Filial paneli uchun barcha raqamlar — bazada hisoblanadi (Scale
   * 1-bosqich). Ilgari branch-service buyurtmalarni 5 000 talab tortib
   * olib JS'da sanardi.
   */
  @MessagePattern({ cmd: 'order.analytics.branch_dashboard' })
  branchDashboardStats(
    @Payload()
    data: {
      branch_ids?: string[];
      courier_ids?: string[];
      start?: string | null;
      end?: string | null;
      today_start: string;
      week_start: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getBranchDashboardStats(data),
    );
  }

  /** Filiallar kesimidagi buyurtma soni — bitta so'rovda (Scale 1-bosqich). */
  @MessagePattern({ cmd: 'order.analytics.count_by_branch' })
  countOrdersByBranch(
    @Payload() data: { branch_ids?: string[]; status?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.countOrdersByBranch(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.cancel_reasons' })
  analyticsCancelReasons(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      market_id?: string;
      branch_id?: string;
      group_by?: 'market' | 'region' | 'courier';
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getCancelReasonStats(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.overview' })
  analyticsOverview(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOverviewStats(
        data.startDate,
        data.endDate,
        data.branch_id,
        data.all,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.market_stats' })
  analyticsMarketStats(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getMarketStats(
        data.startDate,
        data.endDate,
        data.branch_id,
        data.all,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.courier_stats' })
  analyticsCourierStats(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      all?: boolean;
      // juZFa64U: kuryerlar hisoboti — har qatorga canceledOrders/profit
      // (alohida courier_stat so'rovlarisiz).
      include_detail?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getCourierStats(
        data.startDate,
        data.endDate,
        data.branch_id,
        data.all,
        // Eski chaqiruvlar (bayroqsiz) argumentlari o'zgarmaydi.
        ...(data.include_detail === true ? ([true] as const) : []),
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.top_markets' })
  analyticsTopMarkets(
    @Payload()
    data: {
      limit?: number;
      branch_id?: string;
      startDate?: string;
      endDate?: string;
      min_orders?: number;
      include_meta?: boolean;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getTopMarkets(
        data.limit,
        data.branch_id,
        data.startDate,
        data.endDate,
        data.min_orders,
        data.include_meta,
        data.all,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.top_couriers' })
  analyticsTopCouriers(
    @Payload()
    data: {
      limit?: number;
      branch_id?: string;
      startDate?: string;
      endDate?: string;
      min_orders?: number;
      include_meta?: boolean;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getTopCouriers(
        data.limit,
        data.branch_id,
        data.startDate,
        data.endDate,
        data.min_orders,
        data.include_meta,
        data.all,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.top_branches' })
  analyticsTopBranches(
    @Payload()
    data: {
      limit?: number;
      branch_id?: string;
      startDate?: string;
      endDate?: string;
      min_orders?: number;
      include_meta?: boolean;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getTopBranches(
        data.limit,
        data.branch_id,
        data.startDate,
        data.endDate,
        data.min_orders,
        data.include_meta,
        data.all,
      ),
    );
  }

  /**
   * 2026-11-20: komissiya «o'tgan sotuvlarga hisoblash» — shu market, shu
   * operator, hozir sotilgan buyurtmalar (id, narx). Gateway (market) beradi.
   * Audit 2026-11-22: `after_id` — keyingi sahifa (#9), `order_ids` — faqat
   * shu buyurtmalardan hozir sotilganlari (#8).
   */
  @MessagePattern({ cmd: 'order.operator.sold_orders' })
  operatorSoldOrders(
    @Payload()
    data: {
      market_id: string;
      operator_id: string;
      after_id?: string;
      order_ids?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOperatorSoldOrders(
        data?.market_id,
        data?.operator_id,
        { afterId: data?.after_id, orderIds: data?.order_ids },
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.top_operators_by_market' })
  analyticsTopOperatorsByMarket(
    @Payload() data: { requester: { id: string }; limit?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getTopOperatorsByMarket(
        data.requester.id,
        data.limit,
      ),
    );
  }

  /**
   * 2026-11-20: market «Operatorlar → To'lovlar» hisobi — har operator
   * bo'yicha buyurtmalar soni (jami / sotilgan / yo'lda). `market_id` —
   * gateway JWT'dan (market o'zi), operatorlar — shu market ro'yxatidan.
   */
  @MessagePattern({ cmd: 'order.operator.order_counts' })
  operatorOrderCounts(
    @Payload() data: { market_id: string; operator_ids: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOperatorOrderCounts(
        data?.market_id,
        data?.operator_ids,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.courier_stat' })
  analyticsCourierStat(
    @Payload()
    data: {
      requester: { id: string };
      startDate?: string;
      endDate?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getCourierStat(
        data.requester.id,
        data.startDate,
        data.endDate,
        data.all,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.market_stat' })
  analyticsMarketStat(
    @Payload()
    data: {
      requester: { id: string };
      startDate?: string;
      endDate?: string;
      all?: boolean;
      /**
       * Market operatori dashboardi (ega 2026-11-11): faqat shu operator
       * (`orders.operator_id`) buyurtmalari. Yo'q — butun market.
       */
      operator_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getMarketStat(
        data.requester.id,
        data.startDate,
        data.endDate,
        data.all,
        data.operator_id,
      ),
    );
  }

  /**
   * HQ'ning «Marketga to'lov» kartasi (2026-12-10): market dashboard'idagi
   * summalar bilan AYNI hisob (`getMarketSaleAmounts`) — marketga berilgan pul
   * ayrilgan «Sotilgan» va «Tasdiqlangan» (48 soat). Ruxsat gateway'da
   * (faqat superadmin/admin).
   */
  @MessagePattern({ cmd: 'order.analytics.market_amounts' })
  analyticsMarketAmounts(
    @Payload() data: { market_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getMarketSaleAmounts(String(data.market_id)),
    );
  }

  /** (mKS1mjNr) KPI yetkazish vaqti / SLA — bitta SQL agregatsiyasi. */
  @MessagePattern({ cmd: 'order.analytics.fulfillment_stats' })
  analyticsFulfillmentStats(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getFulfillmentStats(
        data?.startDate,
        data?.endDate,
        data?.branch_id,
        // (XdKajqLe) «Barchasi» KPI.
        data?.all === true,
      ),
    );
  }

  /** (W20LoskP) Buyurtmalar hisoboti: barcha statuslar — bitta GROUP BY. */
  @MessagePattern({ cmd: 'order.analytics.status_distribution' })
  analyticsStatusDistribution(
    @Payload()
    data: { startDate?: string; endDate?: string; branch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOrderStatusDistribution(
        data?.startDate,
        data?.endDate,
        data?.branch_id,
      ),
    );
  }

  /** (W20LoskP) Buyurtmalar hisoboti: viloyat kesimi — GROUP BY region_id. */
  /**
   * (2026-12-24) `/regions` va viloyat tafsiloti — bosh sahifa bilan AYNI
   * «davrda nima bo'ldi» ta'rifi (qabul / jarayonda / sotilgan / bekor /
   * tushum), viloyat yoki viloyat ichida tuman × kuryer kesimida.
   */
  @MessagePattern({ cmd: 'order.analytics.region_period_stats' })
  analyticsRegionPeriodStats(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      all?: boolean;
      region_id?: string | number | null;
      group?: 'region' | 'district_courier';
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getRegionPeriodStats(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.by_region' })
  analyticsByRegion(
    @Payload()
    data: { startDate?: string; endDate?: string; branch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOrdersByRegion(
        data?.startDate,
        data?.endDate,
        data?.branch_id,
      ),
    );
  }

  /** (W20LoskP) Buyurtmalar hisoboti: top mahsulotlar — SUM(quantity). */
  @MessagePattern({ cmd: 'order.analytics.top_products' })
  analyticsTopProducts(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getTopOrderedProducts(
        data?.startDate,
        data?.endDate,
        data?.branch_id,
        data?.limit,
      ),
    );
  }

  /** (Celz3rKJ) AI xarajat paneli: davr buyurtmalari manba bo'yicha. */
  @MessagePattern({ cmd: 'order.analytics.source_distribution' })
  analyticsSourceDistribution(
    @Payload()
    data: { startDate?: string; endDate?: string; branch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getOrderSourceDistribution(
        data?.startDate,
        data?.endDate,
        data?.branch_id,
      ),
    );
  }

  /** (DwrMygfo) Dashboard/KPI: oldingi davr + 14 kunlik seriya, bitta RPC. */
  @MessagePattern({ cmd: 'order.analytics.trend' })
  analyticsTrend(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      branch_id?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getDashboardTrend(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.analytics.revenue' })
  analyticsRevenue(
    @Payload()
    data: {
      startDate?: string;
      endDate?: string;
      period?: string;
      branch_id?: string;
      all?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderAnalyticsService.getRevenueStats(
        data.startDate,
        data.endDate,
        data.period,
        // (6CYRjoZG) filial kesimi; yo'q bo'lsa — butun kompaniya (eski xulq).
        data.branch_id,
        // (XdKajqLe) «Barchasi» — 366 kunlik chegara bilan.
        data.all === true,
      ),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.create' })
  createTransferBatch(
    @Payload()
    data: {
      source_branch_id: string;
      destination_branch_id: string;
      order_ids?: string[];
      direction?: 'FORWARD' | 'RETURN';
      request_key: string;
      requester_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.createBranchTransferBatches(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.create_return' })
  createReturnTransferBatch(
    @Payload()
    data: {
      source_branch_id: string;
      order_ids: string[];
      request_key: string;
      requester_id?: string;
      notes?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.createBranchReturnBatches(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.cancel_many' })
  cancelTransferBatches(
    @Payload()
    data: {
      batch_ids: string[];
      remove_order_bindings?: boolean;
      requester_id?: string;
      notes?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.cancelBranchTransferBatches(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.history.add' })
  addTransferBatchHistory(
    @Payload()
    data: {
      batch_id?: string;
      user_id?: string;
      action?: 'CREATED' | 'SENT' | 'RECEIVED' | 'CANCELLED';
      notes?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.addBranchTransferBatchHistory(data),
    );
  }

  // (3HKvAyhm) paket tarixini o'qish (ilgari faqat `history.add` bor edi).
  @MessagePattern({ cmd: 'order.transfer_batch.history.find' })
  findTransferBatchHistory(
    @Payload() data: { id?: string; batch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findBranchTransferBatchHistory(
        data?.id ?? data?.batch_id ?? '',
      ),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.find_by_id' })
  findTransferBatchById(
    @Payload() data: { id?: string; batch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findBranchTransferBatchById(
        data?.id ?? data?.batch_id ?? '',
      ),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.find_all' })
  findTransferBatches(
    @Payload()
    data: {
      source_branch_id?: string;
      destination_branch_id?: string;
      status?: string;
      direction?: string;
      period?: string;
      date?: string;
      page?: number;
      limit?: number;
      /** Z3pUOxou (N17): maqsad viloyat filtri. */
      target_region_id?: string;
      /** Z3pUOxou: logist doirasi; bo'sh massiv — hech narsa. */
      target_region_ids?: string[];
      /** Registrator doirasi — manzil filiallar; bo'sh massiv — hech narsa. */
      destination_branch_ids?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findBranchTransferBatches(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.find_branches_with_sent' })
  findBranchesWithSentTransferBatches(
    @Payload()
    data: {
      direction?: string;
      side?: string;
      /** Registrator doirasi — manzil filiallar; bo'sh massiv — hech narsa. */
      destination_branch_ids?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findBranchesWithSentTransferBatches(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.send' })
  sendTransferBatch(
    @Payload()
    data: {
      batch_id?: string;
      order_ids?: string[];
      orderIds?: string[];
      vehicle_plate?: string;
      driver_name?: string;
      driver_phone?: string;
      requester_id?: string;
      requester_name?: string;
      requester_roles?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.sendBranchTransferBatch(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.find_remaining' })
  findRemainingTransferBatchItems(
    @Payload() data: { id?: string; batch_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findRemainingBranchTransferBatchItems(
        data?.id ?? data?.batch_id ?? '',
      ),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.receive' })
  receiveTransferBatch(
    @Payload()
    data: {
      batch_id?: string;
      requester_id?: string;
      requester_name?: string;
      requester_roles?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.receiveBranchTransferBatch(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.receive_orders' })
  receiveTransferBatchOrders(
    @Payload()
    data: {
      batch_id?: string;
      order_ids?: string[];
      requester_id?: string;
      requester_name?: string;
      requester_roles?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.receiveBranchTransferBatchOrders(data),
    );
  }

  /**
   * P1b — kuryer skani orqali BITTA buyurtmani filialga qabul qilish.
   * `receive_orders`dan farqi: paket YOPILMAYDI va qolgan buyurtmalar
   * tegilmaydi (inkremental). Faqat logistics `scanAssignOrder` chaqiradi.
   */
  @MessagePattern({ cmd: 'order.transfer_batch.receive_one_by_scan' })
  receiveTransferBatchOneByScan(
    @Payload()
    data: {
      order_id?: string;
      courier_branch_id?: string;
      requester_id?: string;
      requester_name?: string;
      requester_roles?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.receiveOneOrderByScan(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.cancel' })
  cancelTransferBatchSingle(
    @Payload()
    data: {
      batch_id?: string;
      reason?: string;
      requester_id?: string;
      requester_name?: string;
      requester_roles?: string[];
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.cancelBranchTransferBatch(data),
    );
  }

  @MessagePattern({ cmd: 'order.transfer_batch.find_by_qr' })
  findTransferBatchByQr(
    @Payload() data: { token?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.findBranchTransferBatchByQrToken(
        String(data?.token ?? '').trim(),
      ),
    );
  }

  @MessagePattern({ cmd: 'order.bulk_assign_batch' })
  bulkAssignBatch(
    @Payload()
    data: {
      batch_id?: string;
      order_ids?: string[];
      message_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.bulkAssignBatch(data),
    );
  }

  @MessagePattern({ cmd: 'order.bulk_remove_from_batch' })
  bulkRemoveFromBatch(
    @Payload()
    data: {
      batch_id?: string;
      message_id?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.transferBatchService.bulkRemoveFromBatch(data),
    );
  }

  // Status-only terminal transition reported by an external delivery provider
  // (no cashbox movement — see OrderServiceService.markByProvider).
  @MessagePattern({ cmd: 'order.provider.mark' })
  markByProvider(
    @Payload()
    data: {
      order_id: string;
      action: 'sell' | 'cancel' | 'return';
      provider_slug?: string | null;
      external_ref?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.lifecycleService.markByProvider(data),
    );
  }

  // Enriched, render-ready rows for label / receipt printing (gateway renders
  // the PDF/HTML). Cross-service batch resolution lives in the service layer.
  @MessagePattern({ cmd: 'order.print.find' })
  findOrdersForPrint(
    @Payload() data: { order_ids: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.findOrdersForPrint(data?.order_ids ?? []),
    );
  }

  /** Faoliyat jurnali «Buyurtma ID yoki telefon» → bog'liq buyurtma id'lari. */
  @MessagePattern({ cmd: 'order.activity_refs.resolve' })
  activityRefsResolve(
    @Payload() data: { query?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.resolveActivityOrderRefs(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.activity_log.find_all' })
  activityLogFindAll(
    @Payload() data: { query?: ActivityLogQuery },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.auditLogQuery(data?.query ?? {}),
    );
  }

  @MessagePattern({ cmd: 'order.activity_log.find_by_entity' })
  activityLogFindByEntity(
    @Payload()
    data: { entity_type: string; entity_id: string; limit?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.orderService.auditLogByEntity(
        data.entity_type,
        data.entity_id,
        data.limit,
      ),
    );
  }
}
