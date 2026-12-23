import { Module } from '@nestjs/common';
import { MarketRequisitesController } from './tezkor/market-requisites.controller';
import { MarketRequisitesService } from './tezkor/market-requisites.service';
import { CourierProfileController } from './tezkor/courier-profile.controller';
import { CourierProfileService } from './tezkor/courier-profile.service';
import { CourierProfile } from './entities/courier-profile.entity';
import { CourierDevice } from './entities/courier-device.entity';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  AppLoggerModule,
  RmqModule,
  DatabaseModule,
  identityValidationSchema,
  ActivityLogModule,
} from '@app/common';
import { IdentityController } from './identity.controller';
import { UserServiceService } from './user-service.service';
import { AuthService } from './auth/auth.service';
import { AuthSessionService } from './auth/auth-session.service';
import { SessionKickPublisher } from './auth/session-kick.publisher';
import {
  AuthLoginThrottle,
  LoginThrottleService,
} from './auth/login-throttle.service';
import { User } from './entities/user.entity';
import { SalaryChange } from './entities/salary-change.entity';
import { SalaryTermsService } from './salary/salary-terms.service';
import { SalaryTermsController } from './salary/salary-terms.controller';
import { CourierRegion } from './entities/courier-region.entity';
import { UserSession } from './entities/user-session.entity';
import { UserActivity } from './entities/user-activity.entity';
import { UserActivityService } from './activity/user-activity.service';
import { MarketOperatorMembership } from './entities/market-operator-membership.entity';
import { MarketOperatorMembershipService } from './market-operator/market-operator-membership.service';
import { AppSetting } from './entities/app-setting.entity';
import { ContactsService } from './contacts/contacts.service';
import { ContactsController } from './contacts/contacts.controller';
import { BcryptEncryption } from '../../../libs/common/helpers/bcrypt';
import type { StringValue } from 'ms';

import { ScheduleModule } from '@nestjs/schedule';
import { OtpCode } from './entities/otp-code.entity';
import { OtpService } from './otp/otp.service';
import { UserPasswordSms } from './entities/user-password-sms.entity';
import { TempPasswordService } from './temp-password/temp-password.service';
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: identityValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'identity-service' }),
    RmqModule,
    RmqModule.register({ name: 'SEARCH' }),
    RmqModule.register({ name: 'CATALOG' }),
    RmqModule.register({ name: 'ORDER' }),
    RmqModule.register({ name: 'LOGISTICS' }),
    RmqModule.register({ name: 'FINANCE' }),
    RmqModule.register({ name: 'BRANCH' }),
    // OTP SMS (rkz0yBxr) notification-service orqali.
    RmqModule.register({ name: 'NOTIFICATION' }),
    // (Elchi Pochta #3, 2026-10-24) `auth.sessions.kick` → gateway navbati
    // (RABBITMQ_GATEWAY_QUEUE; sozlanmasa e'lon qilinmaydi).
    RmqModule.register({ name: 'GATEWAY' }),
    ScheduleModule.forRoot(),
    DatabaseModule,
    ActivityLogModule.forService('identity-service'),
    TypeOrmModule.forFeature([
      User,
      OtpCode,
      CourierRegion,
      UserSession,
      // (pe71yf8L) oxirgi kirish / oxirgi faollik.
      UserActivity,
      MarketOperatorMembership,
      AuthLoginThrottle,
      AppSetting,
      // (aidsxJ2H) vaqtinchalik parol SMS jurnali.
      UserPasswordSms,
      // (2026-12-07) maosh o'zgarishlari tarixi.
      SalaryChange,
      // Elchi Tezkor (BE-03 PR-A) — kuryer profili va qurilmalari.
      CourierProfile,
      CourierDevice,
    ]),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret: configService.getOrThrow<string>('ACCESS_TOKEN_KEY'),
        signOptions: {
          expiresIn: (configService.get<string>('ACCESS_TOKEN_TIME') ??
            '1h') as StringValue,
        },
      }),
    }),
  ],
  controllers: [
    IdentityController,
    ContactsController,
    SalaryTermsController,
    MarketRequisitesController,
    CourierProfileController,
  ],
  providers: [
    MarketRequisitesService,
    CourierProfileService,
    UserServiceService,
    AuthService,
    AuthSessionService,
    UserActivityService,
    MarketOperatorMembershipService,
    SessionKickPublisher,
    LoginThrottleService,
    BcryptEncryption,
    OtpService,
    ContactsService,
    TempPasswordService,
    SalaryTermsService,
  ],
})
export class IdentityServiceModule {}
