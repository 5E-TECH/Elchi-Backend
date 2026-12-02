import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import {
  RmqService,
  executeAndAck,
  ActivityLogQuery,
  ProductRequester,
} from '@app/common';
import {
  CatalogServiceService,
  ProductCreateDto,
  ProductMeasureFillDto,
  ProductWriteDto,
} from './catalog-service.service';

@Controller()
export class CatalogServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly catalogService: CatalogServiceService,
  ) {}

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'catalog.health' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      message: 'Salom! Men Catalog Service man.',
      status: 'Hammasi chotki ishlayapti!',
      timestamp: new Date().toISOString(),
    }));
  }

  @MessagePattern({ cmd: 'catalog.product.create' })
  create(
    @Payload()
    data: {
      // MH-3: o'lchov (weight_kg, length_cm, width_cm, height_cm,
      // volumetric_enabled) va barcode — ixtiyoriy (hamkor yo'li o'lchovsiz
      // ham yaratadi).
      dto: ProductCreateDto;
      // 6tGZzupr: HTTP — foydalanuvchi, hamkor yo'li — `system`.
      requester?: ProductRequester;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.create(data.dto, data.requester),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.fill_missing_measure' })
  fillMissingMeasure(
    @Payload()
    data: {
      id: string;
      dto: ProductMeasureFillDto;
      requester?: ProductRequester;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.fillMissingMeasure(data.id, data.dto, data.requester),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.find_all' })
  findAll(
    @Payload()
    data: {
      query: {
        user_id?: string;
        /** 3b: 2+ faol marketli operator — hamma marketlari. */
        user_ids?: string[];
        search?: string;
        page?: number;
        limit?: number;
        sort_by?: string;
        sort_dir?: string;
        needs_measurement?: boolean;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.findAll(data.query),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.find_by_id' })
  findById(@Payload() data: { id: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.catalogService.findById(data.id),
    );
  }

  /**
   * hY7uacJu: skaner kodi (`ELC-P-…` yoki zavod shtrix kodi) → mahsulot(lar).
   * `user_id` — market scoping (gateway rolga qarab qo'yadi).
   */
  @MessagePattern({ cmd: 'catalog.product.find_by_code' })
  findByCode(
    @Payload() data: { code: string; user_id?: string | null },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.findByCode(data?.code, data?.user_id),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.update' })
  update(
    @Payload() data: { id: string; dto: ProductWriteDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.update(data.id, data.dto),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.update_own' })
  updateOwn(
    @Payload()
    data: {
      id: string;
      user_id: string;
      dto: ProductWriteDto;
      actor?: { id?: string; role?: string } | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.updateOwn(
        data.id,
        data.user_id,
        data.dto,
        data.actor,
      ),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.delete' })
  remove(
    @Payload()
    data: { id: string; requester?: { id: string; roles: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.remove(data.id, data.requester),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.delete_by_market' })
  removeByMarket(
    @Payload() data: { user_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.removeByMarket(data.user_id),
    );
  }

  @MessagePattern({ cmd: 'catalog.product.find_by_ids' })
  findByIds(@Payload() data: { ids: string[] }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.catalogService.findByIds(data.ids ?? []),
    );
  }

  @MessagePattern({ cmd: 'catalog.activity_log.find_all' })
  auditLogFindAll(
    @Payload() data: { query?: ActivityLogQuery },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.auditLogQuery(data?.query ?? {}),
    );
  }

  @MessagePattern({ cmd: 'catalog.activity_log.find_by_entity' })
  auditLogFindByEntity(
    @Payload() data: { entity_type: string; entity_id: string; limit?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.catalogService.auditLogByEntity(
        data.entity_type,
        data.entity_id,
        data.limit,
      ),
    );
  }
}
