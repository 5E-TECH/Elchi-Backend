import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrderServiceController } from './order-service.controller';
import { OrderServiceService } from './order-service.service';
import { OrderAnalyticsService } from './analytics/order-analytics.service';
import { BranchTransferBatchService } from './transfer-batch/branch-transfer-batch.service';
import { OrderSettlementService } from './settlement/order-settlement.service';
import { HandoverStatusService } from './settlement/handover-status.service';
import { OrderLookupService } from './lookup/order-lookup.service';
import { OrderLifecycleService } from './lifecycle/order-lifecycle.service';
import { ExtraCostAutoApproveScheduler } from './lifecycle/extra-cost-auto-approve.scheduler';
import { CancelDailyDigestService } from './cancel-return/cancel-daily-digest.service';
import { CancelDailyDigestScheduler } from './cancel-return/cancel-daily-digest.scheduler';
import { CourierHoldService } from './courier-hold/courier-hold.service';
import { CourierHoldWarningScheduler } from './courier-hold/courier-hold.scheduler';
import { OrderCustodyService } from './custody/order-custody.service';
import { OrderTelegramCardPublisher } from './notification/order-telegram-card.publisher';
import { OrderNotificationService } from './notification/order-notification.service';
import { ProductResolverService } from './ai/product-resolver.service';
import { AiPreviewService } from './ai/ai-preview.service';
import {
  PRODUCT_DISAMBIGUATOR,
  RmqProductDisambiguator,
} from './ai/product-disambiguator';
import {
  DISTRICT_PICKER,
  DistrictLlmFallbackService,
  RmqDistrictPicker,
} from './ai/district-llm-fallback';
import {
  AppLoggerModule,
  BusinessDayModule,
  RmqModule,
  DatabaseModule,
  orderValidationSchema,
  IdempotencyModule,
  OutboxModule,
  ActivityLogModule,
  DEFAULT_PERSISTENT_OUTBOX_PATTERNS,
} from '@app/common';
import { Order } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { OrderTracking } from './entities/order-tracking.entity';
import { OrderCustodyEvent } from './entities/order-custody-event.entity';
import { OrderSettlement } from './entities/order-settlement.entity';
import { OrderSettlementCarry } from './entities/order-settlement-carry.entity';
import { OrderSettlementBranchMarketCarry } from './entities/order-settlement-branch-market-carry.entity';
import { Branch } from './entities/branch.entity';
import { BranchTransferBatch } from './entities/branch-transfer-batch.entity';
import { BranchTransferBatchItem } from './entities/branch-transfer-batch-item.entity';
import { BranchTransferBatchHistory } from './entities/branch-transfer-batch-history.entity';
import { OrderBatchInboxMessage } from './entities/order-batch-inbox-message.entity';
import { MarketCancelledHandoverSession } from './entities/market-cancelled-handover-session.entity';
import { OrderExtraCostApproval } from './entities/order-extra-cost-approval.entity';
import { OrderSetting } from './entities/order-setting.entity';
import { OrderIntakeService } from './intake/order-intake.service';
import { PartnerIntakeExemptionService } from './intake/partner-intake-exemption.service';

import { PostMembershipService } from './post-membership/post-membership.service';
import { OpenCustodyByDistrictService } from './custody/open-custody-by-district.service';
import { CustomerSegmentService } from './segment/customer-segment.service';
import { OrderWarehouseService } from './warehouse/order-warehouse.service';
import { CustomerSegmentController } from './segment/customer-segment.controller';
import { IntegrationOrderViewsController } from './integration-views/integration-order-views.controller';
import { IntegrationOrderViewsService } from './integration-views/integration-order-views.service';
import { TezkorSettings } from './entities/tezkor-settings.entity';
import { TezkorSettingsService } from './tezkor-settings/tezkor-settings.service';
import { TezkorSettingsController } from './tezkor-settings/tezkor-settings.controller';
import { CityOrder } from './entities/city-order.entity';
import { CityOrderStatusLog } from './entities/city-order-status-log.entity';
import { CityOrderPhoto } from './entities/city-order-photo.entity';
import { CityOrderCallLog } from './entities/city-order-call-log.entity';
import { CityOrderChange } from './entities/city-order-change.entity';
import { CityOrderRequest } from './entities/city-order-request.entity';
import { CityOrderDraft } from './entities/city-order-draft.entity';
import { PickupPoint } from './entities/pickup-point.entity';
import { CityOrderTransitionService } from './city/city-order-transition.service';
import { CityPauseGuard } from './city/city-pause.guard';
import { CityOrderController } from './city/city-order.controller';
import { CityDispatchSyncController } from './city/city-dispatch-sync.controller';
import { CityDispatchSyncService } from './city/city-dispatch-sync.service';
import { CityManualAssignController } from './city/city-manual-assign.controller';
import { CityManualAssignService } from './city/city-manual-assign.service';
import { CityOrderService } from './city/city-order.service';
import { CityPickupPointService } from './city/city-pickup-point.service';
import { CityOrderDraftService } from './city/city-order-draft.service';
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: orderValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'order-service' }),
    // xhiXv3w3 — ish kuni jadvali (kun almashish soati), daqiqada bir.
    BusinessDayModule.forRoot(),
    RmqModule,
    RmqModule.register({ name: 'SEARCH' }),
    RmqModule.register({ name: 'IDENTITY' }),
    RmqModule.register({ name: 'LOGISTICS' }),
    RmqModule.register({ name: 'CATALOG' }),
    RmqModule.register({ name: 'FINANCE' }),
    RmqModule.register({ name: 'INTEGRATION' }),
    RmqModule.register({ name: 'BRANCH' }),
    RmqModule.register({ name: 'FILE' }),
    // `ai.product.disambiguate` (noaniq mahsulotni LLM bilan aniqlashtirish) —
    // ai-service navbati. Faqat RPC mijozi; outbox maqsadi EMAS.
    RmqModule.register({ name: 'AI' }),
    // (OA16fdSq) Buyurtma hodisalari → `notification.dispatch`. FAQAT outbox
    // maqsadi sifatida (OrderNotificationService) — to'g'ridan-to'g'ri
    // rmqSend TAQIQ (tranzaksiya rollback bo'lsa ham xabar ketib qolardi).
    RmqModule.register({ name: 'NOTIFICATION' }),
    // Elchi Tezkor (BE-02 PR-B) — `dispatch.city_order.*` FAQAT outbox
    // maqsadi (T-02 qidiruv, T-10 bekor). RABBITMQ_DISPATCH_QUEUE sukuti
    // `dispatch_queue` — mavjud `.env.production` o'zgarmaydi.
    RmqModule.register({ name: 'DISPATCH' }),
    DatabaseModule,
    IdempotencyModule.forService(),
    OutboxModule.forService({
      targets: [
        'FINANCE',
        'CATALOG',
        'SEARCH',
        'IDENTITY',
        'LOGISTICS',
        'INTEGRATION',
        'BRANCH',
        'NOTIFICATION',
        'DISPATCH',
      ],
      // (OA16fdSq) Bildirishnoma javobi KUTILMAYDI: dispatch Telegram'ni ham
      // kutadi (10 s gacha), notification-service yiqilsa esa har hodisa
      // timeout'gacha osilardi — ketma-ket publisher'da ortidagi PUL
      // hodisalari kechikardi. Pul/holat hodisalari bu ro'yxatda YO'Q.
      // (h9newLsd / ysBqD9Nx) Telegram karta sinxroni ham — javob kutilmaydi.
      options: {
        fireAndForgetPatterns: [
          'notification.dispatch',
          'notification.telegram.order_status',
          // 2-xil yetkazuvchi signallari — integration-service navbatga yozadi;
          // javob kutilmaydi (ketma-ket outbox pul hodisalarini kechiktirmasin).
          'integration.dispatch.courier_changed',
          'integration.dispatch.order_status',
          // Elchi Tezkor: dispatch-service javobi KUTILMAYDI — u yiqilsa yoki
          // sekin bo'lsa, ketma-ket publisher'da ortidagi pul hodisalari
          // (FINANCE) har urinishda 5 s osilardi. Xabar baribir durable
          // `dispatch_queue` da qoladi; yo'qolgan/qayta ishlanmagan hodisa uchun
          // dispatch tomonida sverka bor (BE-03 PR-B, ~15 s): `searching` /
          // `escalated` buyurtmalar ishsiz qolmaydi, bekor qilinganlari yopiladi
          // (`order.city.dispatch_snapshots`).
          'dispatch.city_order.*',
        ],
        // 6kHnNH9j: ombor bandi/chiqimi/qaytishi — holat hodisasi, poison
        // bo'lmaydi (catalog idempotent; `out`/`release` — `lenient`).
        persistentPatterns: [
          ...DEFAULT_PERSISTENT_OUTBOX_PATTERNS,
          'catalog.warehouse.*',
        ],
      },
    }),
    ActivityLogModule.forService('order-service'),
    TypeOrmModule.forFeature([
      Order,
      OrderItem,
      OrderTracking,
      OrderCustodyEvent,
      OrderSettlement,
      OrderSettlementCarry,
      OrderSettlementBranchMarketCarry,
      Branch,
      BranchTransferBatch,
      BranchTransferBatchItem,
      BranchTransferBatchHistory,
      OrderBatchInboxMessage,
      MarketCancelledHandoverSession,
      OrderExtraCostApproval,
      OrderSetting,
      // Elchi Tezkor BE-01 — deploy'siz sozlamalar (migratsiya 305).
      TezkorSettings,
      // Elchi Tezkor BE-02 — shahar buyurtmasi modeli (migratsiya 306).
      CityOrder,
      CityOrderStatusLog,
      CityOrderPhoto,
      CityOrderCallLog,
      CityOrderChange,
      CityOrderRequest,
      CityOrderDraft,
      PickupPoint,
    ]),
  ],
  controllers: [
    OrderServiceController,
    CustomerSegmentController,
    // Integratsiyalar sahifalari — yengil o'qishlar (sayt, yetkazuvchi, hamkor).
    IntegrationOrderViewsController,
    // Elchi Tezkor BE-01 — `order.tezkor.settings.*` (2 bosqichli sozlamalar).
    TezkorSettingsController,
    // Elchi Tezkor BE-02 PR-B — do'kon kabineti (`order.city.*`).
    CityOrderController,
    CityDispatchSyncController,
    CityManualAssignController,
  ],
  providers: [
    CustomerSegmentService,
    OrderServiceService,
    OrderAnalyticsService,
    BranchTransferBatchService,
    OrderSettlementService,
    // Ega 2026-12-07: «Topshirish» holati va kassa tarkibi (faqat o'qish).
    HandoverStatusService,
    OrderLookupService,
    OrderLifecycleService,
    // (1tnpaIqd) muddat o'tgan extra-cost so'rovlarini avtomatik tasdiqlash.
    ExtraCostAutoApproveScheduler,
    // (ega 2026-12-20) marketga kuniga bitta bekorlar jamlanmasi, 20:00
    // (CANCEL_DAILY_DIGEST_ENABLED / CANCEL_DAILY_DIGEST_TIME).
    CancelDailyDigestService,
    CancelDailyDigestScheduler,
    CourierHoldService,
    CourierHoldWarningScheduler,
    OrderCustodyService,
    OrderNotificationService,
    OrderTelegramCardPublisher,
    ProductResolverService,
    AiPreviewService,
    { provide: PRODUCT_DISAMBIGUATOR, useClass: RmqProductDisambiguator },
    // 5Z1ZvvzE: tuman LLM fallback'i (ai-service `ai.district.pick`).
    { provide: DISTRICT_PICKER, useClass: RmqDistrictPicker },
    DistrictLlmFallbackService,
    // 6kHnNH9j: ombor ↔ buyurtma (yaratishda band, kuryerga chiqim, qaytish).
    OrderWarehouseService,
    // Pochta ↔ buyurtma tarixi (`order.post_membership.find`, migratsiya 201).
    PostMembershipService,
    // Tuman ko'chganda ochiq custody buyurtmalari (RMQ: order.open_custody_by_district).
    OpenCustodyByDistrictService,
    // Bugungi qabul vaqti + kun almashish soati (order.intake.*, migratsiya 213).
    OrderIntakeService,
    PartnerIntakeExemptionService,
    IntegrationOrderViewsService,
    TezkorSettingsService,
    // Elchi Tezkor BE-02 — `city_status` o'tishini atomik qo'llash (RMQ'siz).
    CityOrderTransitionService,
    CityDispatchSyncService,
    CityManualAssignService,
    // BE-03 PR-A: pauza kalitlari (DP-07) — dispatch RPC, kesh, fail-open.
    CityPauseGuard,
    CityOrderService,
    CityPickupPointService,
    CityOrderDraftService,
  ],
})
export class OrderServiceModule {}
