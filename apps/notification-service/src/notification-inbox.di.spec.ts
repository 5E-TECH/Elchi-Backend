import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ActivityLogService, OutboxService } from '@app/common';
import { ChannelPlannerService } from './channels/channel-planner.service';
import { Notification } from './entities/notification.entity';
import { NotificationPreference } from './entities/notification-preference.entity';
import { PushSubscription } from './entities/push-subscription.entity';
import { NotificationInboxService } from './notification-inbox.service';
import { NotificationServiceService } from './notification-service.service';
import { NotificationPreferencesService } from './preferences/notification-preferences.service';
import { PushDeliveryService } from './push/push-delivery.service';
import { WebPushService } from './push/web-push.service';
import { SmsConfigService } from './sms/sms-config.service';
import { SmsDispatchService } from './sms/sms-dispatch.service';

/**
 * (7Ec56EIw / mP1WGG1W) Nest DI: `@Optional()` planner modulda bor bo'lsa
 * HAQIQATAN inject qilinadi (aks holda prod'da jimgina eski xulq —
 * sozlamasiz — ishlab ketardi).
 */
describe('NotificationInboxService — DI (planner)', () => {
  it('ChannelPlannerService inject qilinadi', async () => {
    const stub = {};
    const moduleRef = await Test.createTestingModule({
      providers: [
        NotificationInboxService,
        ChannelPlannerService,
        NotificationPreferencesService,
        PushDeliveryService,
        { provide: getRepositoryToken(Notification), useValue: stub },
        { provide: getRepositoryToken(PushSubscription), useValue: stub },
        { provide: getRepositoryToken(NotificationPreference), useValue: stub },
        { provide: 'IDENTITY', useValue: stub },
        { provide: 'GATEWAY', useValue: stub },
        { provide: NotificationServiceService, useValue: stub },
        { provide: ActivityLogService, useValue: stub },
        { provide: SmsDispatchService, useValue: stub },
        { provide: SmsConfigService, useValue: stub },
        { provide: WebPushService, useValue: stub },
        { provide: OutboxService, useValue: stub },
        { provide: DataSource, useValue: stub },
        { provide: ConfigService, useValue: { get: () => undefined } },
      ],
    }).compile();

    const inbox = moduleRef.get(NotificationInboxService);
    expect(inbox['planner']).toBeInstanceOf(ChannelPlannerService);
    const push = moduleRef.get(PushDeliveryService);
    expect(push['gatewayClient']).toBe(stub);
    expect(push['config']).toBeDefined();
  });
});
