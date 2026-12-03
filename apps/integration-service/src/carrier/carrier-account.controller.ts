import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import { CarrierAccountService } from './carrier-account.service';

type Requester = { id?: string; roles?: string[] } | null;

/**
 * Carrier API akkauntlari — RMQ kirish nuqtalari.
 *
 * `validate_key` gateway'dagi `CarrierApiKeyGuard` dan, qolganlari
 * `/admin/carriers` (SUPERADMIN/ADMIN) dan chaqiriladi.
 */
@Controller()
export class CarrierAccountController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly carrierService: CarrierAccountService,
  ) {}

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'integration.carrier.validate_key' })
  validateKey(
    @Payload() data: { api_key?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.validateKey(data?.api_key ?? ''),
    );
  }

  /**
   * Olcha uslubidagi Bearer token egasi (`POST /carrier/auth/token` bergan
   * JWT; imzo/muddatni gateway tekshirgan). Javob `validate_key` bilan bir xil.
   */
  @MessagePattern({ cmd: 'integration.carrier.validate_token' })
  validateToken(
    @Payload() data: { id?: string; token_fp?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.validateToken(data ?? {}),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.create' })
  create(
    @Payload()
    data: {
      name?: string;
      courier_id?: string | number;
      /** «Yangi kuryer» — akkaunt bilan birga HQ'da yaratiladi. */
      courier?: {
        name?: unknown;
        phone?: unknown;
        tariff_home?: unknown;
        tariff_center?: unknown;
      } | null;
      ip_allowlist?: string[] | null;
      requester?: Requester;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.create(data ?? {}),
    );
  }

  /**
   * Ichki: kuryer id'lari → bog'langan carrier `{courier_user_id, name,
   * is_active}` (gateway: «HQ kuryeriga» ro'yxatidagi belgi va kuryerni
   * HQ'dan chiqarish to'sig'i). Kalit, IP va yashirin ruxsatlar qaytmaydi.
   */
  @MessagePattern({ cmd: 'integration.carrier.find_by_courier_ids' })
  findByCourierIds(
    @Payload() data: { courier_ids?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.findByCourierIds(data?.courier_ids),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.list' })
  list(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.carrierService.list());
  }

  /** Bitta akkaunt + `status_map_defaults` (admin sahifasi). */
  @MessagePattern({ cmd: 'integration.carrier.find_one' })
  findOne(@Payload() data: { id?: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.carrierService.findOne(String(data?.id ?? '')),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.update' })
  update(
    @Payload()
    data: {
      id?: string;
      name?: string;
      ip_allowlist?: string[] | null;
      rollback_enabled?: boolean;
      status_map?: unknown;
      requester?: Requester;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.update(
        String(data?.id ?? ''),
        {
          name: data?.name,
          ip_allowlist: data?.ip_allowlist,
          rollback_enabled: data?.rollback_enabled,
          status_map: data?.status_map,
        },
        data?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.rotate_key' })
  rotateKey(
    @Payload() data: { id?: string; requester?: Requester },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.rotateKey(String(data?.id ?? ''), data?.requester),
    );
  }

  @MessagePattern({ cmd: 'integration.carrier.set_active' })
  setActive(
    @Payload()
    data: { id?: string; is_active?: boolean; requester?: Requester },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.carrierService.setActive(
        String(data?.id ?? ''),
        data?.is_active as boolean,
        data?.requester,
      ),
    );
  }
}
