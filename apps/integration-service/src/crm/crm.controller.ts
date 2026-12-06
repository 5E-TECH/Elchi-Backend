import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import { CrmService } from './crm.service';

/**
 * CRM ulagichlari (amoCRM / Bitrix24) — RMQ kirish nuqtalari.
 *
 * Admin (gateway `CrmGatewayController`, SUPERADMIN/ADMIN):
 *   `integration.crm.connect_test`, `.pipelines`, `.fields`,
 *   `.district_suggestions`, `.preview`, `.install_webhook`,
 *   `.uninstall_webhook`, `.summary`, `.deal_events`, `.deal_event_reprocess`.
 * Ochiq (gateway `POST /webhooks/crm/:slug/:token`):
 *   `integration.crm.webhook.receive` — `{ ok, code, accepted, reason }`.
 */
@Controller()
export class CrmController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly crm: CrmService,
  ) {}

  private run<T>(context: RmqContext, handler: () => Promise<T> | T) {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'integration.crm.connect_test' })
  connectTest(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.connectTest(data ?? {}));
  }

  @MessagePattern({ cmd: 'integration.crm.pipelines' })
  pipelines(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.pipelines(String(data?.id)));
  }

  @MessagePattern({ cmd: 'integration.crm.fields' })
  fields(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.fields(String(data?.id)));
  }

  @MessagePattern({ cmd: 'integration.crm.district_suggestions' })
  districtSuggestions(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () =>
      this.crm.districtSuggestions(String(data?.id), data?.field_ref),
    );
  }

  @MessagePattern({ cmd: 'integration.crm.preview' })
  preview(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () =>
      this.crm.preview(String(data?.id), data?.deal_id),
    );
  }

  @MessagePattern({ cmd: 'integration.crm.install_webhook' })
  installWebhook(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.installWebhook(String(data?.id)));
  }

  @MessagePattern({ cmd: 'integration.crm.uninstall_webhook' })
  uninstallWebhook(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () =>
      this.crm.uninstallWebhook(String(data?.id)),
    );
  }

  @MessagePattern({ cmd: 'integration.crm.summary' })
  summary(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.summary(String(data?.id)));
  }

  @MessagePattern({ cmd: 'integration.crm.deal_events' })
  dealEvents(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () =>
      this.crm.listDealEvents(String(data?.id), data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.crm.deal_event_reprocess' })
  reprocess(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () =>
      this.crm.reprocessDealEvent(String(data?.id), String(data?.event_id)),
    );
  }

  @MessagePattern({ cmd: 'integration.crm.webhook.receive' })
  receiveWebhook(@Payload() data: any, @Ctx() context: RmqContext) {
    return this.run(context, () => this.crm.receiveWebhook(data ?? {}));
  }
}
