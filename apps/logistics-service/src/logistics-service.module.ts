import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LogisticsServiceController } from './logistics-service.controller';
import { LogisticsServiceService } from './logistics-service.service';
import {
  AppLoggerModule,
  BusinessDayModule,
  RmqModule,
  DatabaseModule,
  logisticsValidationSchema,
  ActivityLogModule,
  OutboxModule,
} from '@app/common';
import { Post } from './entities/post.entity';
import { Region } from './entities/region.entity';
import { District } from './entities/district.entity';
import { DistrictResolverService } from './district-resolver/district-resolver.service';
import { LogisticsNotificationService } from './notification/logistics-notification.service';
import { DeliveryTariff } from './entities/delivery-tariff.entity';
import { DeliveryPricingSettings } from './entities/delivery-pricing-settings.entity';
import { DistrictCoverageExemption } from './entities/district-coverage-exemption.entity';
import { CityTariffVersion } from './entities/city-tariff-version.entity';
import { CityFallbackDistance } from './entities/city-fallback-distance.entity';
import { ServiceArea } from './entities/service-area.entity';
import { DeliveryPricingController } from './delivery-pricing/delivery-pricing.controller';
import { DeliveryPricingService } from './delivery-pricing/delivery-pricing.service';
import { CityAdminController } from './city-admin/city-admin.controller';
import { CityAdminService } from './city-admin/city-admin.service';
import { CityPricingController } from './city-pricing/city-pricing.controller';
import { CityPricingService } from './city-pricing/city-pricing.service';
import { YandexRouterClient } from './city-pricing/yandex-router.client';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: logisticsValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'logistics-service' }),
    // xhiXv3w3 — ish kuni jadvali (kun almashish soati), daqiqada bir.
    BusinessDayModule.forRoot(),
    RmqModule,
    RmqModule.register({ name: 'ORDER' }),
    RmqModule.register({ name: 'BRANCH' }),
    RmqModule.register({ name: 'IDENTITY' }),
    RmqModule.register({ name: 'SEARCH' }),
    // (DAqXPeSy) Yetkazish narxi: `product_id` bo'yicha o'lchov o'qish
    // (`catalog.product.find_by_ids`, faqat o'qish).
    RmqModule.register({ name: 'CATALOG' }),
    // (ePpLHPX2) Pochta filialga keldi → bildirishnoma. FAQAT outbox maqsadi
    // sifatida (LogisticsNotificationService) — to'g'ridan-to'g'ri rmqSend
    // TAQIQ (pochta yozuvi rollback bo'lsa ham xabar ketardi).
    RmqModule.register({ name: 'NOTIFICATION' }),
    // Elchi Tezkor (BE-02 PR-C): tarif taklifi → finance `approval.create`
    // (`tariff_change`, sinxron RPC; qo'llash — finance outbox orqali).
    RmqModule.register({ name: 'FINANCE' }),
    DatabaseModule,
    // (ePpLHPX2) Transactional outbox — `logistics_schema.outbox_events`
    // (migrations/1716000000064). Bildirishnoma javobi KUTILMAYDI
    // (fire-and-forget): notification-service yiqilsa publisher osilmaydi.
    OutboxModule.forService({
      targets: ['NOTIFICATION'],
      options: { fireAndForgetPatterns: ['notification.dispatch'] },
    }),
    TypeOrmModule.forFeature([
      Post,
      Region,
      District,
      DeliveryTariff,
      DeliveryPricingSettings,
      // Tuman qamrovi imtiyozlari (migratsiya 1716000000203).
      DistrictCoverageExemption,
      // Elchi Tezkor BE-02 — shahar tarifi, zaxira masofa, xizmat hududi
      // (migratsiya 1716000000306).
      CityTariffVersion,
      CityFallbackDistance,
      ServiceArea,
    ]),
    ActivityLogModule.forService('logistics-service'),
  ],
  controllers: [
    LogisticsServiceController,
    DeliveryPricingController,
    CityPricingController,
    CityAdminController,
  ],
  providers: [
    LogisticsServiceService,
    DistrictResolverService,
    LogisticsNotificationService,
    DeliveryPricingService,
    CityPricingService,
    CityAdminService,
    YandexRouterClient,
  ],
})
export class LogisticsServiceModule {}
