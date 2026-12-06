import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { IntegrationServiceController } from './integration-service.controller';
import { IntegrationServiceService } from './integration-service.service';
import {
  AppLoggerModule,
  RmqModule,
  DatabaseModule,
  integrationValidationSchema,
  ActivityLogModule,
} from '@app/common';
import { ExternalIntegration } from './entities/external-integration.entity';
import { SyncQueue } from './entities/sync-queue.entity';
import { SyncHistory } from './entities/sync-history.entity';
import { ProviderWebhookLog } from './entities/provider-webhook-log.entity';
import { ProviderShipment } from './entities/provider-shipment.entity';
import { ProviderReceivable } from './entities/provider-receivable.entity';
import { ProviderRemittance } from './entities/provider-remittance.entity';
import { Partner } from './entities/partner.entity';
import { PartnerShipmentRef } from './entities/partner-shipment-ref.entity';
import { InboundDealRef } from './entities/inbound-deal-ref.entity';
import { PaymentTransaction } from './entities/payment-transaction.entity';
import { PartnerProductRef } from './entities/partner-product-ref.entity';
import { PartnerMarketRef } from './entities/partner-market-ref.entity';
import { PartnerWebhookOutbox } from './entities/partner-webhook-outbox.entity';
import { CarrierAccount } from './entities/carrier-account.entity';
import { CarrierRequestLog } from './entities/carrier-request-log.entity';
import { CarrierAccountController } from './carrier/carrier-account.controller';
import { CarrierAccountService } from './carrier/carrier-account.service';
import { CarrierActivityController } from './carrier/carrier-activity.controller';
import { CarrierActivityService } from './carrier/carrier-activity.service';
import { CarrierActivityScheduler } from './carrier/carrier-activity.scheduler';
import { CarrierAdminNotifier } from './carrier/carrier-admin-notifier';
import { SyncQueueScheduler } from './sync-queue.scheduler';
import { ReconcileScheduler } from './reconcile.scheduler';
import { PartnerWebhookDigestScheduler } from './partner-webhook-digest.scheduler';
import { CrmDealEvent } from './entities/crm-deal-event.entity';
import { CrmController } from './crm/crm.controller';
import { CrmService } from './crm/crm.service';
import { CrmScheduler } from './crm/crm.scheduler';
import { CrmAdapterFactory } from './crm/crm-adapter.factory';
import { DispatchQueueScheduler } from './dispatch/dispatch-queue.scheduler';
import { DispatchSweepScheduler } from './dispatch/dispatch-sweep.scheduler';
import { CARRIER_LINK_PROVIDER } from './dispatch/carrier-link.token';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: integrationValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'integration-service' }),
    RmqModule,
    RmqModule.register({ name: 'IDENTITY' }),
    RmqModule.register({ name: 'CATALOG' }),
    RmqModule.register({ name: 'ORDER' }),
    RmqModule.register({ name: 'NOTIFICATION' }),
    // Kargo hisob-kitobi endi MAIN kassaga kirim yozadi (audit M5).
    RmqModule.register({ name: 'FINANCE' }),
    // fix3b (LC-13): hamkor posilkasida `region_id` berilmasa viloyat
    // tumandan olinadi (`logistics.district.find_by_id`). Navbat nomi
    // (`RABBITMQ_LOGISTICS_QUEUE`) umumiy `.env.production` da bor.
    RmqModule.register({ name: 'LOGISTICS' }),
    // Carrier akkaunti faqat HQ kuryeriga ochiladi (ega qarori 2026-11-15):
    // `branch.user.find_by_user` / `branch.find_hq`. Navbat nomi
    // (`RABBITMQ_BRANCH_QUEUE`) umumiy `.env.production` da bo'lishi SHART —
    // bootda tekshirilmaydi; yo'q bo'lsa carrier yaratish 503 qaytaradi.
    RmqModule.register({ name: 'BRANCH' }),
    DatabaseModule,
    ScheduleModule.forRoot(),
    ActivityLogModule.forService('integration-service'),
    TypeOrmModule.forFeature([
      ExternalIntegration,
      SyncQueue,
      SyncHistory,
      ProviderWebhookLog,
      ProviderShipment,
      ProviderReceivable,
      ProviderRemittance,
      Partner,
      PartnerShipmentRef,
      InboundDealRef,
      PaymentTransaction,
      PartnerProductRef,
      PartnerMarketRef,
      PartnerWebhookOutbox,
      CarrierAccount,
      CarrierRequestLog,
      // CRM ulagichlari (amoCRM / Bitrix24) — bitimlar jurnali (migratsiya 270).
      CrmDealEvent,
    ]),
  ],
  controllers: [
    IntegrationServiceController,
    CarrierAccountController,
    CarrierActivityController,
    CrmController,
  ],
  providers: [
    IntegrationServiceService,
    CarrierAccountService,
    CarrierAdminNotifier,
    CarrierActivityService,
    CarrierActivityScheduler,
    SyncQueueScheduler,
    ReconcileScheduler,
    PartnerWebhookDigestScheduler,
    CrmAdapterFactory,
    CrmService,
    CrmScheduler,
    DispatchQueueScheduler,
    // Hodisa yo'qolsa: kuryerga biriktirilgan, navbatda yo'q posilkalar (har 10 daqiqa).
    DispatchSweepScheduler,
    // 2-xil yetkazuvchi kuryerini bog'lash (1-xil bilan AYNI identity/branch).
    { provide: CARRIER_LINK_PROVIDER, useExisting: CarrierAccountService },
  ],
})
export class IntegrationServiceModule {}
