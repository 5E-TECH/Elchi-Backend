import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AppLoggerModule,
  DatabaseModule,
  IdempotencyModule,
  OutboxModule,
  RmqModule,
  dispatchValidationSchema,
} from '@app/common';
import { DispatchServiceController } from './dispatch-service.controller';
import { DISPATCH_ENTITIES } from './entities';
import { DispatchExternalsService } from './common/dispatch-externals.service';
import { DispatchSettingsService } from './common/dispatch-settings.service';
import { CourierController } from './courier/courier.controller';
import { CourierShiftService } from './courier/courier-shift.service';
import { CourierLocationService } from './courier/courier-location.service';
import { CourierLocationPartitionScheduler } from './courier/courier-location-partition.scheduler';
import { ServiceSwitchController } from './switch/service-switch.controller';
import { ServiceSwitchService } from './switch/service-switch.service';
import { DispatchAssignService } from './offers/dispatch-assign.service';
import { DispatchCandidateService } from './offers/dispatch-candidate.service';
import { DispatchEventsService } from './offers/dispatch-events.service';
import { DispatchJobService } from './offers/dispatch-job.service';
import { DispatchOfferController } from './offers/dispatch-offer.controller';
import { DispatchOfferService } from './offers/dispatch-offer.service';
import { DispatchTickService } from './offers/dispatch-tick.service';
import { YandexMatrixClient } from './offers/yandex-matrix.client';
import { DispatchBackgroundService } from './jobs/dispatch-background.service';
import { DispatchJobsScheduler } from './jobs/dispatch-jobs.scheduler';
import { DispatchRuntimeService } from './jobs/dispatch-runtime.service';
import { DispatchSystemController } from './jobs/dispatch-system.controller';
import { DispatchSystemService } from './jobs/dispatch-system.service';

/**
 * Elchi Tezkor dispatch-service.
 *
 * BE-01 PR-2 — skelet; BE-03 PR-A — ma'lumotlar modeli (`dispatch_schema`,
 * migratsiya 1716000000309), kuryer smenasi / preflight / tanaffus, GPS
 * qabul qilish (`courier_location` kunlik bo'limlari, J-29 cron'i) va
 * pauza kalitlari (DP-07). PR-B — `dispatch_job` (buyurtma hodisalari +
 * sverka), tanlash / takliflar / biriktirish (J-01, `DispatchTickService`),
 * kuryer va dispetcher RPC'lari, COD bloki. PR-C — fon ishlari (J-02 «aloqa
 * yo'q», J-06 «Ko'rdim» muddati, J-07 avto-tanaffus, J-08 kun oxiri;
 * `DispatchJobsScheduler`), J-35 sog'liq va qo'lda rejim (DP-09,
 * `dispatch_runtime`), dispetcher T-05, E-05 paneli.
 *
 * RMQ mijozlari: IDENTITY (kuryer profili), BRANCH (HQ filiali), ORDER
 * (`tezkor_settings`, buyurtma suratlari, T-04/T-05/T-03 outbox), GATEWAY
 * (`realtime.notify`; navbat sozlanmagan bo'lsa push yozilmaydi). Navbat
 * nomlari Joi sukutlari bilan (env kalitsiz ham ko'tariladi).
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: dispatchValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'dispatch-service' }),
    RmqModule,
    RmqModule.register({ name: 'IDENTITY' }),
    RmqModule.register({ name: 'BRANCH' }),
    RmqModule.register({ name: 'ORDER' }),
    RmqModule.register({ name: 'GATEWAY' }),
    ScheduleModule.forRoot(),
    DatabaseModule,
    TypeOrmModule.forFeature(DISPATCH_ENTITIES),
    IdempotencyModule.forService(),
    OutboxModule.forService({
      targets: ['ORDER', 'GATEWAY'],
      options: {
        // T-04 / T-05 / T-03 — yetkazilguncha (order-service handler'lari
        // holat bo'yicha idempotent). Push — javob kutilmaydi.
        persistentPatterns: ['order.city.*'],
        fireAndForgetPatterns: ['realtime.notify'],
      },
    }),
  ],
  controllers: [
    DispatchServiceController,
    CourierController,
    ServiceSwitchController,
    DispatchOfferController,
    DispatchSystemController,
  ],
  providers: [
    DispatchExternalsService,
    DispatchSettingsService,
    CourierShiftService,
    CourierLocationService,
    CourierLocationPartitionScheduler,
    ServiceSwitchService,
    YandexMatrixClient,
    DispatchEventsService,
    DispatchCandidateService,
    DispatchAssignService,
    DispatchJobService,
    DispatchOfferService,
    DispatchTickService,
    DispatchRuntimeService,
    DispatchBackgroundService,
    DispatchJobsScheduler,
    DispatchSystemService,
  ],
})
export class DispatchServiceModule {}
