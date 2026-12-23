import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import {
  AppLoggerModule,
  DatabaseModule,
  RmqModule,
  dispatchValidationSchema,
} from '@app/common';
import { DispatchServiceController } from './dispatch-service.controller';

/**
 * Elchi Tezkor dispatch-service (BE-01 PR-2, skelet).
 *
 * `DatabaseModule` — `dispatch_schema` (DB_SCHEMA sukuti, Joi). Entity hali
 * yo'q: `autoLoadEntities` bo'sh ro'yxat bilan ham ulanadi, so'rov
 * yuborilmaydi. Jadvallar keyingi epiklarda `TypeOrmModule.forFeature([...])`
 * bilan shu yerga qo'shiladi.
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
    DatabaseModule,
  ],
  controllers: [DispatchServiceController],
})
export class DispatchServiceModule {}
