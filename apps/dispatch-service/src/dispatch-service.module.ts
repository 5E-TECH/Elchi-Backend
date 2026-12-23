import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AppLoggerModule,
  DatabaseModule,
  IdempotencyModule,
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

/**
 * Elchi Tezkor dispatch-service.
 *
 * BE-01 PR-2 — skelet; BE-03 PR-A — ma'lumotlar modeli (`dispatch_schema`,
 * migratsiya 1716000000309), kuryer smenasi / preflight / tanaffus, GPS
 * qabul qilish (`courier_location` kunlik bo'limlari, J-29 cron'i) va
 * pauza kalitlari (DP-07). Takliflar va biriktirish — PR-B, ishlar va
 * qo'lda rejim — PR-C.
 *
 * RMQ mijozlari: IDENTITY (kuryer profili), BRANCH (HQ filiali), ORDER
 * (`tezkor_settings`). Navbat nomlari Joi sukutlari bilan (env kalitsiz
 * ham ko'tariladi).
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
    ScheduleModule.forRoot(),
    DatabaseModule,
    TypeOrmModule.forFeature(DISPATCH_ENTITIES),
    IdempotencyModule.forService(),
  ],
  controllers: [
    DispatchServiceController,
    CourierController,
    ServiceSwitchController,
  ],
  providers: [
    DispatchExternalsService,
    DispatchSettingsService,
    CourierShiftService,
    CourierLocationService,
    CourierLocationPartitionScheduler,
    ServiceSwitchService,
  ],
})
export class DispatchServiceModule {}
