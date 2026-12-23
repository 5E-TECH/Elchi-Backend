import { Controller, Logger } from '@nestjs/common';
import {
  Ctx,
  EventPattern,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  CARRIER_DISPATCH_COURIER_CHANGED_EVENT,
  CARRIER_DISPATCH_ORDER_STATUS_EVENT,
  RmqService,
  executeAndAck,
  type PartnerItemFiscal,
} from '@app/common';
import { IntegrationServiceService } from './integration-service.service';

@Controller()
export class IntegrationServiceController {
  private readonly logger = new Logger(IntegrationServiceController.name);

  constructor(
    private readonly rmqService: RmqService,
    private readonly integrationService: IntegrationServiceService,
  ) {}

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'integration.health' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      service: 'integration-service',
      status: 'ok',
      timestamp: new Date().toISOString(),
    }));
  }

  // --- Partner API (Elchi Partner API) auth + boshqaruv ---
  @MessagePattern({ cmd: 'integration.partner.validate_key' })
  validatePartnerKey(
    @Payload() data: { api_key?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.validatePartnerKey(data?.api_key ?? ''),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.create' })
  createPartner(
    @Payload()
    data: {
      name?: string;
      kind?: string | null;
      webhook_url?: string | null;
      webhook_secret?: string | null;
      sandbox_webhook_url?: string | null;
      sandbox_webhook_secret?: string | null;
      ip_allowlist?: string[] | null;
      intake_cutoff_exempt?: boolean;
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.createPartner(data ?? {}),
    );
  }

  /** Bitta hamkor (sirlarsiz) + status lug'ati katalogi — admin sahifasi. */
  @MessagePattern({ cmd: 'integration.partner.get' })
  getPartner(@Payload() data: { id?: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.getPartner(String(data?.id ?? '')),
    );
  }

  /**
   * «Hisob-kitob» tabi — hamkor marketlari balansi (finance FOR_MARKET
   * kassalari) va oxirgi to'lov. Finance javob bermasa — fail-soft.
   */
  @MessagePattern({ cmd: 'integration.partner.balance' })
  getPartnerBalance(
    @Payload() data: { partner_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getPartnerBalance(String(data?.partner_id ?? '')),
    );
  }

  /** Hamkor sozlamalari (webhook manzili/sekreti, IP ro'yxati, nom). */
  /**
   * Sinov webhooki — hamkor manzilini haqiqiy buyurtmaga tegmasdan tekshiradi.
   * `url` berilsa saqlanganidan ustun turadi (yangi manzilni saqlashdan
   * OLDIN sinash uchun).
   */
  /**
   * Integratsiya paneli uchun metrika (hodisa, xato, navbat, javob vaqti).
   * Hodisalar ikki manbadan yig'iladi: hamkor webhook outbox'i va sinxron
   * tarixi; har ulanishda yana posilka, kiruvchi webhook va COD bloklari
   * (6qfzLBcR).
   */
  @MessagePattern({ cmd: 'integration.metrics' })
  integrationMetrics(
    @Payload() data: { hours?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.integrationMetrics(data?.hours),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.webhook.test' })
  testPartnerWebhook(
    @Payload()
    data: {
      id?: string;
      url?: string | null;
      target?: string | null;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.testPartnerWebhook(
        String(data?.id ?? ''),
        { url: data?.url ?? null, target: data?.target ?? null },
        data?.requester ?? null,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.update' })
  updatePartner(
    @Payload()
    data: {
      id?: string;
      name?: string;
      webhook_url?: string | null;
      webhook_secret?: string | null;
      sandbox_webhook_url?: string | null;
      sandbox_webhook_secret?: string | null;
      sandbox_enabled?: boolean;
      intake_cutoff_exempt?: boolean;
      ip_allowlist?: string[] | null;
      kind?: string;
      status_map?: Record<string, unknown> | null;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.updatePartner(
        String(data?.id ?? ''),
        {
          name: data?.name,
          webhook_url: data?.webhook_url,
          webhook_secret: data?.webhook_secret,
          sandbox_webhook_url: data?.sandbox_webhook_url,
          sandbox_webhook_secret: data?.sandbox_webhook_secret,
          sandbox_enabled: data?.sandbox_enabled,
          intake_cutoff_exempt: data?.intake_cutoff_exempt,
          ip_allowlist: data?.ip_allowlist,
          kind: data?.kind,
          status_map: data?.status_map,
        },
        data?.requester,
      ),
    );
  }

  /**
   * Kunlik chegaradan ozod hamkorlarning marketlari (ega 2026-12-09, P0-3) —
   * order-service «Kun tartibi» darvozasi yopiq paytda so'raydi.
   */
  @MessagePattern({ cmd: 'integration.partner.intake_exempt_markets' })
  listIntakeExemptMarkets(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listIntakeExemptMarketIds(),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.rotate_key' })
  rotatePartnerKey(
    @Payload()
    data: { id?: string; requester?: { id?: string; roles?: string[] } | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.rotatePartnerKey(
        String(data?.id),
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.set_active' })
  setPartnerActive(
    @Payload()
    data: {
      id?: string;
      is_active?: boolean;
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.setPartnerActive(
        String(data?.id),
        Boolean(data?.is_active),
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.list' })
  listPartners(
    @Payload() data: { kind?: string | null } | null,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listPartners({ kind: data?.kind ?? null }),
    );
  }

  /** Admin monitori — chiquvchi webhook outbox jurnali. */
  @MessagePattern({ cmd: 'integration.partner.webhook.list' })
  listPartnerWebhooks(
    @Payload()
    data: {
      partner_id?: string;
      status?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listPartnerWebhooks(data ?? {}),
    );
  }

  /** Muvaffaqiyatsiz webhookni qayta navbatga qo'yish (qo'lda). */
  @MessagePattern({ cmd: 'integration.partner.webhook.retry' })
  retryPartnerWebhook(
    @Payload()
    data: { id?: string; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.retryPartnerWebhook(
        String(data?.id ?? ''),
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.provision_market' })
  provisionPartnerMarket(
    @Payload()
    data: {
      partner_id?: string;
      external_seller_id?: string;
      name?: string;
      phone?: string;
      tariff_home?: number;
      tariff_center?: number;
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.provisionPartnerMarket(data ?? {}),
    );
  }

  /** T1 K1 — hamkorning faol sotuvchilari (admin). */
  @MessagePattern({ cmd: 'integration.partner.markets.list' })
  listPartnerMarkets(
    @Payload() data: { partner_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listPartnerMarkets(
        String(data?.partner_id ?? ''),
      ),
    );
  }

  /**
   * T1 K1 — hamkor sotuvchisini mavjud Elchi marketiga bog'lash (admin).
   * `mode: 'create'` — sotuvchi uchun YANGI market ochiladi (Hamkor API
   * `POST /partner/markets` bilan ayni yo'l).
   */
  @MessagePattern({ cmd: 'integration.partner.markets.link' })
  linkPartnerMarket(
    @Payload()
    data: {
      partner_id?: string;
      mode?: string;
      external_seller_id?: string;
      elchi_market_id?: string | number;
      name?: string;
      phone?: string;
      tariff_home?: number;
      tariff_center?: number;
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.linkPartnerMarket(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.create_shipment' })
  createPartnerShipment(
    @Payload()
    data: {
      partner_id?: string;
      external_order_id?: string;
      elchi_market_id?: string;
      customer?: { name?: string; phone?: string };
      address?: string | null;
      region_id?: string | null;
      district_id?: string | null;
      where_deliver?: string;
      items?: Array<{
        name?: string;
        quantity?: number;
        external_product_id?: string | null;
        price?: number | null;
        fiscal?: PartnerItemFiscal | null;
      }>;
      cod_amount?: number;
      subtotal?: number;
      delivery_price?: number | null;
      comment?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.createPartnerShipment(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.get_shipment' })
  getPartnerShipment(
    @Payload() data: { partner_id?: string; shipment_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getPartnerShipment(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.update_shipment' })
  updatePartnerShipment(
    @Payload()
    data: {
      partner_id?: string;
      shipment_id?: string;
      cod_amount?: number;
      subtotal?: number;
      address?: string | null;
      region_id?: string | null;
      district_id?: string | null;
      where_deliver?: string;
      items?: Array<{
        name?: string;
        quantity?: number;
        external_product_id?: string | null;
        price?: number | null;
        fiscal?: PartnerItemFiscal | null;
      }>;
      delivery_price?: number | null;
      comment?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.updatePartnerShipment(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.get_shipments_bulk' })
  getPartnerShipmentsBulk(
    @Payload() data: { partner_id?: string; shipment_ids?: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getPartnerShipmentsBulk(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.cancel_shipment' })
  cancelPartnerShipment(
    @Payload() data: { partner_id?: string; shipment_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.cancelPartnerShipment(data ?? {}),
    );
  }

  // yokjwjXG — superadmin hamkor buyurtmasini pochtadan o'chirdi (order-service
  // outbox'i): hamkorga `cancelled` webhooki + partner_shipment_ref yopiladi.
  @MessagePattern({ cmd: 'integration.partner.shipment.detach' })
  detachDeletedPartnerShipment(
    @Payload()
    data: {
      order_id?: string;
      external_order_id?: string;
      old_status?: string;
      reason?: string;
      post_id?: string;
      total_price?: number;
      extra_cost?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.detachDeletedPartnerShipment(data ?? {}),
    );
  }

  // C2.3 — order-service status o'zgarganда chaqiradi (external_id bo'lgan order
  // uchun). Partner order emas bo'lsa integration-service ичida no-op.
  @MessagePattern({ cmd: 'integration.partner.webhook.enqueue' })
  enqueuePartnerWebhook(
    @Payload()
    data: {
      order_id?: string;
      external_order_id?: string;
      action?: string;
      old_status?: string;
      new_status?: string;
      cod_collected?: number;
      total_price?: number;
      extra_cost?: number;
      /** E6 — qisman sotuv / qolgan qism (`enqueuePartnerWebhook` izohi). */
      partial_sale?: Record<string, unknown> | null;
      remainder_of_order_id?: string | null;
      remainder_parent_order_id?: string | null;
      remainder_items?: Array<Record<string, unknown>> | null;
      remainder_qr_code_token?: string | null;
      merged_into_order_id?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.enqueuePartnerWebhook(data ?? {}),
    );
  }

  // finance-service MARKET_PAYMENT harakatidan keyin chaqiradi. Market hamkorniki
  // bo'lmasa integration-service ichida no-op (skipped).
  @MessagePattern({ cmd: 'integration.partner.settlement.enqueue' })
  enqueueSettlementPayment(
    @Payload()
    data: {
      market_id?: string | number;
      amount?: number;
      paid_at?: number;
      payment_key?: string;
      note?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.enqueueSettlementPayment(data ?? {}),
    );
  }

  // --- ExternalIntegration ---
  @MessagePattern({ cmd: 'integration.create' })
  create(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.createIntegration(data?.dto ?? data),
    );
  }

  @MessagePattern({ cmd: 'integration.find_all' })
  findAll(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.findAllIntegrations(data?.query ?? data),
    );
  }

  @MessagePattern({ cmd: 'integration.find_by_id' })
  findById(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.findIntegrationById(String(data?.id)),
    );
  }

  @MessagePattern({ cmd: 'integration.update' })
  update(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.updateIntegration(
        String(data?.id),
        data?.dto ?? {},
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.delete' })
  remove(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.deleteIntegration(
        String(data?.id),
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.external.request' })
  externalRequest(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.externalRequest(data),
    );
  }

  @MessagePattern({ cmd: 'integration.healthcheck' })
  healthcheck(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.healthcheckIntegration(data),
    );
  }

  @MessagePattern({ cmd: 'integration.external.search_by_qr' })
  searchByQr(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.searchByQr(data),
    );
  }

  // --- Sync ---
  @MessagePattern({ cmd: 'integration.sync.trigger' })
  triggerSync(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      message: 'sync trigger hook is reserved',
    }));
  }

  @MessagePattern({ cmd: 'integration.sync.history' })
  syncHistory(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.getSyncHistory(data?.query ?? data),
    );
  }

  @MessagePattern({ cmd: 'integration.payment.list' })
  listPaymentTransactions(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listPaymentTransactions(
        data?.query ?? data ?? {},
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.webhook.logs' })
  listWebhookLogs(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listWebhookLogs(data?.query ?? data ?? {}),
    );
  }

  /** Xd88lHGq — bitta yozuv, maskalangan payload (xom tana hech qachon). */
  @MessagePattern({ cmd: 'integration.webhook.log_detail' })
  getWebhookLogDetail(
    @Payload()
    data: {
      id?: string;
      unmasked?: boolean;
      requester?: { id?: string | null; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getWebhookLogDetail(data ?? {}),
    );
  }

  /** Xd88lHGq — imzosi to'g'ri, hali qo'llanmagan hodisani qayta ishlash. */
  @MessagePattern({ cmd: 'integration.webhook.reprocess' })
  reprocessWebhookLog(
    @Payload()
    data: { id?: string; requester?: { id?: string | null; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.reprocessWebhookLog(data ?? {}),
    );
  }

  /** DOZ6dtJn — "Hoziroq tenglashtirish". */
  @MessagePattern({ cmd: 'integration.connection.reconcile_now' })
  reconcileNow(
    @Payload()
    data: { id?: string; requester?: { id?: string | null; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.reconcileNow(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.enqueue' })
  enqueueSync(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.enqueueSync(data),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.queue' })
  queueSync(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.enqueueSync(data),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.process' })
  processSync(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.processPendingSyncQueue(
        Number(data?.limit ?? 20),
        data?.integration_id ? String(data.integration_id) : undefined,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.retry' })
  retrySync(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.retrySyncQueue(
        data?.queue_id ? String(data.queue_id) : undefined,
        data?.integration_id ? String(data.integration_id) : undefined,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.retry_many' })
  retrySyncMany(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.retrySyncQueueMany({
        integration_id: String(data?.integration_id ?? ''),
        queue_ids: data?.queue_ids,
      }),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.events' })
  syncEvents(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listSyncEvents({
        integration_id: String(data?.integration_id ?? ''),
        status: data?.status,
        page: data?.page,
        limit: data?.limit,
      }),
    );
  }

  /** Sayt: navbatda yozuvi yo'q yakuniy buyurtmalar («Yuborilmagan eski»). */
  @MessagePattern({ cmd: 'integration.sync.never_sent' })
  neverSent(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listNeverSentSync({
        integration_id: String(data?.integration_id ?? ''),
        page: data?.page,
        limit: data?.limit,
      }),
    );
  }

  /** Sayt: «Yuborilmagan eski»larni navbatga qo'yish (≤ 1000, idempotent). */
  @MessagePattern({ cmd: 'integration.sync.never_sent.enqueue' })
  enqueueNeverSent(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.enqueueNeverSentSync({
        integration_id: String(data?.integration_id ?? ''),
        limit: data?.limit,
        requester: data?.requester ?? null,
      }),
    );
  }

  /** Sayt: shu saytdan olingan buyurtmalar + oxirgi status hodisasi. */
  @MessagePattern({ cmd: 'integration.site.orders' })
  siteOrders(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listSiteOrders({
        integration_id: String(data?.integration_id ?? ''),
        page: data?.page,
        limit: data?.limit,
        today: data?.today,
      }),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.status_test' })
  statusTest(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.testStatusUpdate({
        integration_id: String(data?.integration_id ?? ''),
        external_order_id: String(data?.external_order_id ?? ''),
        action: data?.action,
      }),
    );
  }

  @MessagePattern({ cmd: 'integration.sync.queue_status' })
  queueStatus(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.getQueueStatus(),
    );
  }

  // --- Inbound webhooks ---
  @MessagePattern({ cmd: 'integration.webhook.receive' })
  receiveWebhook(
    @Payload()
    data: {
      slug: string;
      raw_body_base64?: string;
      raw_body?: string;
      headers?: Record<string, string>;
      trace_id?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.receiveWebhook(data),
    );
  }

  // --- Provider shipments ---
  @MessagePattern({ cmd: 'integration.shipment.upsert' })
  upsertShipment(
    @Payload()
    data: {
      order_id: string;
      integration_id: string;
      provider_slug?: string | null;
      external_ref?: string | null;
      tracking_number?: string | null;
      provider_status?: string | null;
      internal_status?: string | null;
      last_request_id?: string | null;
      meta?: Record<string, unknown> | null;
      increment_attempt?: boolean;
      last_error?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.upsertShipment(data),
    );
  }

  @MessagePattern({ cmd: 'integration.shipment.get' })
  getShipment(
    @Payload() data: { order_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getShipmentByOrder(data.order_id),
    );
  }

  /**
   * Kichik sayt uchun ODDIY qabul yo'li: QR → saytning API'si → buyurtma.
   * Ilgari zanjir uzuq edi (audit EI-01).
   */
  @MessagePattern({ cmd: 'integration.scan_intake' })
  scanIntake(
    @Payload()
    data: {
      slug: string;
      qr_code: string;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.scanIntake(data),
    );
  }

  /**
   * 2-xil yetkazuvchi — order-service hodisalari (outbox `emit`, javobsiz).
   * Faqat navbatga yozadi; xato yutiladi (logga) va DOIM ack — qayta
   * yetkazish shart emas: qayta biriktirish yoki «Qayta yuborish» tiklaydi.
   */
  @EventPattern({ cmd: CARRIER_DISPATCH_COURIER_CHANGED_EVENT })
  async onCarrierCourierChanged(
    @Payload() data: Record<string, unknown>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    try {
      await this.integrationService.onCarrierCourierChanged(data ?? {});
    } catch (error) {
      this.logger.warn(
        `courier_changed (order ${String(data?.order_id)}): ${
          (error as Error)?.message ?? String(error)
        }`,
      );
    } finally {
      this.rmqService.ack(context);
    }
  }

  @EventPattern({ cmd: CARRIER_DISPATCH_ORDER_STATUS_EVENT })
  async onCarrierOrderStatus(
    @Payload() data: Record<string, unknown>,
    @Ctx() context: RmqContext,
  ): Promise<void> {
    try {
      await this.integrationService.onCarrierOrderStatusChanged(data ?? {});
    } catch (error) {
      this.logger.warn(
        `order_status (order ${String(data?.order_id)}): ${
          (error as Error)?.message ?? String(error)
        }`,
      );
    } finally {
      this.rmqService.ack(context);
    }
  }

  /** Yiqilgan jo'natish / bekor so'rovlarini qayta navbatga (admin). */
  @MessagePattern({ cmd: 'integration.shipment.retry_failed' })
  retryFailedShipments(
    @Payload()
    data: {
      integration_id?: string;
      order_ids?: string[];
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.retryFailedShipments(data ?? {}),
    );
  }

  /**
   * 2-xil: sinov posilkasi (faqat sinov rejimi). `integration_id` — saqlangan
   * ulanish; yo'q bo'lsa `dto` — yaratish formasi (hech narsa saqlanmaydi).
   */
  @MessagePattern({ cmd: 'integration.dispatch.test' })
  testDispatch(
    @Payload()
    data: {
      integration_id?: string;
      dto?: Record<string, unknown>;
      requester?: { id?: string; roles?: string[] } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.testDispatchParcel({
        integration_id: data?.integration_id,
        dto: data?.dto,
        requester: data?.requester ?? null,
      }),
    );
  }

  /** 2-xil: «Oqim» — biriktirildi → yuborildi → qabul → yetkazildi · bekor. */
  @MessagePattern({ cmd: 'integration.dispatch.flow' })
  dispatchFlow(
    @Payload() data: { integration_id?: string; days?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getDispatchFlow({
        integration_id: String(data?.integration_id ?? ''),
        days: data?.days,
      }),
    );
  }

  /** `/dispatch` kuryer tanlovi: 2-xil kompaniyaga bog'langan kuryerlar (sirsiz). */
  @MessagePattern({ cmd: 'integration.dispatch.carrier_links' })
  dispatchCarrierLinks(@Payload() _data: unknown, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.listDispatchCarrierLinks(),
    );
  }

  /** Webhook sekretini yangilash — yangisi faqat javobda (admin). */
  @MessagePattern({ cmd: 'integration.webhook_secret.rotate' })
  rotateWebhookSecret(
    @Payload()
    data: { id?: string; requester?: { id?: string; roles?: string[] } | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.rotateWebhookSecret(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.shipment.dispatch' })
  dispatchShipment(
    @Payload()
    data: {
      slug?: string;
      integration_id?: string;
      order_id: string;
      context?: Record<string, string>;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.dispatchShipment(data),
    );
  }

  // ===== Provider COD reconciliation =====

  /**
   * ⚠️ BU NAQSH ILGARI IKKI MARTA RO'YXATDAN O'TGAN EDI (audit M1) — bu
   * mening o'z xatom: jo'natmalar ro'yxatini qo'shganda mavjud
   * `listShipments` handlerini sezmadim. Ikki handler bir naqshda bo'lsa
   * bittasi SOYA ostida qoladi va qaysi biri ishlashi implementatsiyaga
   * bog'liq — ya'ni gateway mening filtrlarimni (`status`, `failed_only`,
   * `page`) yuborardi-yu, eski handler ularni E'TIBORSIZ qoldirishi mumkin
   * edi va panel filtrlanmagan ma'lumot ko'rsatardi.
   *
   * Eski handler va uning `listShipments` metodi o'lik edi (hech bir
   * gateway marshruti chaqirmasdi, testda ham ishlatilmasdi) — ikkisi ham
   * olib tashlandi.
   */
  @MessagePattern({ cmd: 'integration.shipment.list' })
  listProviderShipments(
    @Payload()
    data: {
      integration_id?: string;
      status?: string;
      failed_only?: boolean;
      filter?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listProviderShipments(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.partner.shipment.list' })
  listPartnerShipments(
    @Payload() data: { partner_id?: string; page?: number; limit?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listPartnerShipments(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.receivable.list' })
  listReceivables(
    @Payload()
    data: {
      integration_id?: string;
      status?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listReceivables(data),
    );
  }

  @MessagePattern({ cmd: 'integration.receivable.balance' })
  getProviderBalance(
    @Payload() data: { integration_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.getProviderBalance(data.integration_id),
    );
  }

  /**
   * Barcha kargolarning umumiy qarzi — moliyaviy balans formulasi uchun
   * (audit M5).
   */
  @MessagePattern({ cmd: 'integration.receivable.outstanding_total' })
  getProviderOutstandingTotal(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.getProviderOutstandingTotal(),
    );
  }

  @MessagePattern({ cmd: 'integration.remittance.create' })
  createRemittance(
    @Payload()
    data: {
      integration_id: string;
      amount: number;
      reference?: string | null;
      note?: string | null;
      order_ids?: string[];
      created_by?: string | null;
      idempotency_key?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.createRemittance(data),
    );
  }

  /** DxdZFdIk — kargo to'lovlari ro'yxati (sana filtri, paginatsiya). */
  @MessagePattern({ cmd: 'integration.remittance.find_all' })
  listRemittances(
    @Payload()
    data: {
      integration_id: string;
      status?: string;
      from_date?: string;
      to_date?: string;
      page?: number;
      limit?: number;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.listRemittances(data),
    );
  }

  /**
   * DxdZFdIk — kargo to'lovini bekor qilish: status=cancelled, qarz
   * qatorlari PENDING, MAIN kassadan teskari chiqim (bir marta).
   */
  @MessagePattern({ cmd: 'integration.remittance.cancel' })
  cancelRemittance(
    @Payload()
    data: {
      integration_id: string;
      remittance_id: string;
      reason?: string | null;
      reverse_cashbox?: boolean | null;
      cancelled_by?: string | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.integrationService.cancelRemittance(data),
    );
  }

  // --- Activity log (audit) read fan-in ---
  @MessagePattern({ cmd: 'integration.activity_log.find_all' })
  activityLogFindAll(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.auditLogQuery(data?.query ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.activity_log.find_by_entity' })
  activityLogFindByEntity(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.integrationService.auditLogByEntity(
        data.entity_type,
        data.entity_id,
        data.limit,
      ),
    );
  }
}
