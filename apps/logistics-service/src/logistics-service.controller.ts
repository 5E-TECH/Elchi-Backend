import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
  RpcException,
} from '@nestjs/microservices';
import {
  RmqService,
  executeAndAck,
  hqDispatchSelectionOf,
} from '@app/common';
import { LogisticsServiceService } from './logistics-service.service';
import type { RejectedPostDirection } from './logistics-service.service';
import { CreateDistrictDto } from './dto/create-district.dto';
import { UpdateDistrictDto } from './dto/update-district.dto';
import { UpdateDistrictNameDto } from './dto/update-district-name.dto';
import { UpdateDistrictSatoCodeDto } from './dto/update-district-sato-code.dto';
import { CreateRegionDto } from './dto/create-region.dto';
import { UpdateRegionDto } from './dto/update-region.dto';
import type {
  AssignRegionLogistPayload,
  BulkAssignRegionLogistPayload,
  ClearRegionLogistPayload,
  RegionLogistRequester,
} from './dto/region-logist.dto';
import { errorRes, successRes } from '../../../libs/common/helpers/response';
import { ReceivePostDto } from './dto/receive-post.dto';
import { SendCanceledOrdersDto } from './dto/send-canceled-orders.dto';
import { PostIdDto } from './dto/post-id.dto';
import { Post_status } from '@app/common';
import type { ActivityLogQuery } from '@app/common';
import { DistrictResolverService } from './district-resolver/district-resolver.service';
import type { DistrictResolveByTextPayload } from './district-resolver/district-resolver.types';

/**
 * CODE-12 — eski, tekshiruvsiz pochta buyruqlari ishga tushirishda O'CHIQ.
 *
 * - `logistics.post.create` — chaqiruvchisi yo'q; buyurtmalarni holat
 *   tekshiruvisiz RECEIVED qilardi;
 * - `logistics.post.update` (sendPost) — pochtani filial tekshiruvisiz istalgan
 *   kuryerga berardi va tanlanmagan buyurtmalarga RECEIVED yozardi;
 * - `logistics.post.reassign` — faqat post.courier_id ni almashtirardi,
 *   buyurtmalar custody'si eski kuryerda qolardi.
 *
 * Frontend ularni chaqirmaydi. Ish oqimlari: filialga —
 * POST /branches/posts/:postId/dispatch, HQ pochtasini HQ kuryeriga —
 * POST /branches/posts/:postId/dispatch-to-courier (2026-11-15), kuryerga —
 * POST /orders/assign-to-courier yoki skan. Servis metodlari o'zgarmagan:
 * qayta yoqish = shu handlerlarni qaytarish.
 */
export const LEGACY_POST_COMMAND_DISABLED_MESSAGE =
  "Bu eski pochta amali o'chirilgan (buyurtma custody'sini tekshiruvsiz o'zgartirardi). Pochtani filialga POST /branches/posts/:postId/dispatch, HQ kuryeriga POST /branches/posts/:postId/dispatch-to-courier, kuryerga esa POST /orders/assign-to-courier yoki skan orqali bering";

const rejectLegacyPostCommand = (): never => {
  throw new RpcException(errorRes(LEGACY_POST_COMMAND_DISABLED_MESSAGE, 410));
};

@Controller()
export class LogisticsServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly logisticsService: LogisticsServiceService,
    private readonly districtResolver: DistrictResolverService,
  ) {}

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'logistics.health' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      successRes(
        {
          service: 'logistics-service',
          status: 'ok',
          timestamp: new Date().toISOString(),
        },
        200,
        'success',
      ),
    );
  }

  // --- Post ---
  // CODE-12: o'chiq (yuqoridagi LEGACY_POST_COMMAND_DISABLED_MESSAGE ga qarang).
  @MessagePattern({ cmd: 'logistics.post.create' })
  createPost(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, rejectLegacyPostCommand);
  }

  @MessagePattern({ cmd: 'logistics.post.find_all' })
  findAllPosts(
    @Payload()
    data: {
      query: {
        page?: number;
        limit?: number;
        branch_id?: string;
        status?: string;
        // YfrqN70i — eski pochtalar filtrlari (server tomonda).
        region_id?: string;
        courier_id?: string;
        startDate?: string;
        endDate?: string;
        has_orders?: boolean | string;
      };
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.findAllPosts(
        data?.query?.page,
        data?.query?.limit,
        {
          branch_id: data?.query?.branch_id,
          status: data?.query?.status,
          region_id: data?.query?.region_id,
          courier_id: data?.query?.courier_id,
          startDate: data?.query?.startDate,
          endDate: data?.query?.endDate,
          has_orders: data?.query?.has_orders,
        },
        requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.new' })
  newPosts(
    @Payload()
    data: {
      query?: { search?: string };
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.newPosts(data?.query, requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.rejected' })
  rejectedPosts(
    @Payload()
    data: {
      requester?: { id?: string; roles?: string[] };
      direction?: RejectedPostDirection;
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.rejectedPosts(
        requester,
        data?.direction === 'outgoing' || data?.direction === 'branches'
          ? data.direction
          : 'incoming',
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.on_the_road' })
  onTheRoadPosts(
    @Payload() data: { requester: { id: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.onTheRoadPosts(data.requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.old_for_courier' })
  oldPostsForCourier(
    @Payload()
    data: {
      page?: number;
      limit?: number;
      // YfrqN70i — kuryer eski pochtalari filtrlari (courier_id — JWT).
      region_id?: string;
      status?: string;
      startDate?: string;
      endDate?: string;
      has_orders?: boolean | string;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.oldPostsForCourier(
        data.page ?? 1,
        data.limit ?? 8,
        data.requester,
        {
          region_id: data.region_id,
          status: data.status,
          startDate: data.startDate,
          endDate: data.endDate,
          has_orders: data.has_orders,
        },
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.rejected_for_courier' })
  rejectedPostsForCourier(
    @Payload()
    data: {
      requester: { id: string; roles?: string[] };
      with_received?: boolean;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.rejectedPostsForCourier(data.requester, {
        withReceived: data?.with_received === true,
      }),
    );
  }

  // Kuryer ko'chirish/o'chirish tekshiruvi (branch-service) uchun yengil
  // o'qish: identity boyitishsiz, har bir bekor pochta — o'z soni bilan.
  @MessagePattern({ cmd: 'logistics.post.open_return_posts_for_courier' })
  openReturnPostsForCourier(
    @Payload() data: { courier_id?: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.openReturnPostsForCourier(data?.courier_id),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.my_for_courier' })
  myPostsForCourier(
    @Payload()
    data: {
      page?: number;
      limit?: number;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.myPostsForCourier(
        data.page ?? 1,
        data.limit ?? 8,
        data.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.find_by_id' })
  findPostById(
    @Payload()
    data: { id: string; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.findPostById(data.id, requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.delete' })
  deletePost(@Payload() data: { id: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.deletePost(data.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.release_unassigned' })
  releaseUnassignedOrders(
    @Payload()
    data: { post_id: string; count: number; total_price: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.releaseUnassignedOrders(
        data.post_id,
        data.count,
        data.total_price,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.reassign_branch' })
  reassignPostBranch(
    @Payload()
    data: {
      post_id: string;
      from_branch_id: string;
      to_branch_id: string;
      expected_order_quantity?: number | null;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.reassignPostBranch(
        data.post_id,
        data.from_branch_id,
        data.to_branch_id,
        data.expected_order_quantity,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.find_by_ids' })
  findPostsByIds(
    @Payload() data: { ids: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findPostsByIds(data.ids ?? []),
    );
  }

  // X4RzXk1H: requester MAJBURIY (rol + filial/kuryer doirasi); requester'siz
  // chaqiruv — 403 (fail-closed).
  @MessagePattern({ cmd: 'logistics.post.find_by_scan' })
  findPostByScan(
    @Payload()
    data: {
      id: string;
      requester?: {
        id?: string;
        roles?: string[];
        branch_id?: string | null;
      };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
          branch_id: data.requester.branch_id ?? null,
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.findPostWithQr(data?.id, requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.couriers_by_post' })
  couriersByPost(@Payload() data: { id: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findAllCouriersByPostId(data.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.orders_by_post' })
  ordersByPost(
    @Payload()
    data: {
      id: string;
      requester: { id: string; roles?: string[] };
      // T9 (BE-2): faqat gateway detali (GET /post/orders/:id) — «Qayerdan».
      with_sender_branch?: boolean;
      // Eski pochtalar: `all` — pochtaga har qachon kirgan buyurtmalar,
      // `current` — faqat hozirgilari; berilmasa pochta holatidan.
      view?: string;
    },
    @Ctx() context: RmqContext,
  ) {
    const view =
      data?.view === 'all' || data?.view === 'current' ? data.view : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.getPostOrders(data.id, data.requester, {
        withSenderBranch: data?.with_sender_branch === true,
        view,
      }),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.courier_orders_by_post' })
  courierOrdersByPost(
    @Payload()
    data: { id: string; requester: { id: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getCourierSentPostOrders(data.id, data.requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.rejected_orders_by_post' })
  rejectedOrdersByPost(
    @Payload()
    data: { id: string; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.getRejectedPostOrders(data.id, requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.check' })
  checkPost(
    @Payload() data: { id: string; dto: PostIdDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.checkPost(data.id, data.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.check_cancel' })
  checkCanceledPost(
    @Payload() data: { id: string; dto: PostIdDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.checkCancelPost(data.id, data.dto),
    );
  }

  // CODE-12: o'chiq (sendPost — filial/holat tekshiruvisiz).
  @MessagePattern({ cmd: 'logistics.post.update' })
  updatePost(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, rejectLegacyPostCommand);
  }

  // CODE-12: o'chiq (faqat post.courier_id almashardi, custody eski kuryerda).
  @MessagePattern({ cmd: 'logistics.post.reassign' })
  reassignPost(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, rejectLegacyPostCommand);
  }

  @MessagePattern({ cmd: 'logistics.post.receive' })
  receivePost(
    @Payload()
    data: {
      id: string;
      dto: ReceivePostDto;
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.receivePost(data.requester, data.id, data.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.receive_scan' })
  receivePostScan(
    @Payload()
    data: { id: string; requester: { id: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.receivePostWithScanner(data.requester, data.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.receive_order' })
  receiveOrder(
    @Payload()
    data: { id: string; requester: { id: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.receiveOrderWithScannerCourier(
        data.requester,
        data.id,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.order.scan_assign' })
  scanAssignOrder(
    @Payload()
    data: {
      dto: { qr_token: string };
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.scanAssignOrder(data.requester, data.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.order.assign_to_courier' })
  assignOrdersToCourier(
    @Payload()
    data: {
      // (1gxmqLj5) branch_id — ixtiyoriy, SUPERADMIN/ADMIN filial tanlovi.
      dto: { order_ids: string[]; courier_id: string; branch_id?: string };
      requester: { id: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.assignOrdersToCourier(data.requester, data.dto),
    );
  }

  // Pochta → HQ kuryeri (ega qarori 2026-11-15): ro'yxat va yozuv bitta
  // tekshiruvdan (`resolveHqCouriersForRegion`) o'tadi.
  @MessagePattern({ cmd: 'logistics.post.courier_destinations' })
  postCourierDestinations(
    @Payload()
    data: { post_id?: string; requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.listPostCourierDestinations(
        requester,
        data?.post_id,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.dispatch_to_courier' })
  dispatchPostToCourier(
    @Payload()
    data: {
      post_id?: string;
      courier_id?: string;
      order_ids?: string[];
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = data?.requester
      ? {
          id: String(data.requester.id ?? ''),
          roles: data.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.dispatchPostToCourier(requester, {
        post_id: data?.post_id,
        courier_id: data?.courier_id,
        order_ids: data?.order_ids,
        // ZQ5cb1KC: HAR DOIM obyekt — belgisiz so'rov ham tekshiriladi.
        selection: hqDispatchSelectionOf(data),
      }),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.cancel.create' })
  createCanceledPost(
    @Payload()
    data: {
      dto: SendCanceledOrdersDto;
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.createCanceledPost(data.requester, data.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.cancel.unsent_count' })
  countUnsentCanceledOrders(
    @Payload()
    data: {
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.countUnsentCanceledOrders(data.requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.cancel.receive' })
  receiveCanceledPost(
    @Payload()
    data: {
      id: string;
      dto: ReceivePostDto;
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.receiveCanceledPost(
        data.requester,
        data.id,
        data.dto,
      ),
    );
  }

  // Kuryer «Bu buyurtma kelmagan — qaytarish so'rovi» (yangi pochtada); filial
  // menejeri — o'z filialiga jo'natilgan SENT o'tkazma pochtasida (2026-11-04).
  @MessagePattern({ cmd: 'logistics.post.return_request.create' })
  requestCourierOrderReturn(
    @Payload()
    data: {
      post_id: string;
      order_id: string;
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.requestCourierOrderReturn(
        data.requester,
        data.post_id,
        data.order_id,
      ),
    );
  }

  // HQ «Filialga qaytarish»: bekor pochtaning tanlangan buyurtmalari
  // jo'natgan filialga qaytadi, qolganlari pochtada qoladi.
  @MessagePattern({ cmd: 'logistics.post.cancel.return' })
  returnCanceledOrdersToSender(
    @Payload()
    data: {
      id: string;
      dto: ReceivePostDto;
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.returnCanceledOrdersToSender(
        data.requester,
        data.id,
        data.dto,
      ),
    );
  }

  // CY4FfGex «Rad etilgan → Tezkor qabul»: bekor qilingan, filialda turgan
  // buyurtma skanerlansa HQ darhol qabul qiladi (viloyat va pochtadan qat'i
  // nazar). Doira (faqat HQ xodimi) logistics tomonida.
  @MessagePattern({ cmd: 'logistics.post.cancel.hq_scan_receive' })
  hqScanReceiveCanceledOrder(
    @Payload()
    data: {
      dto: { qr_token?: string | null; order_id?: string | null };
      requester: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.hqScanReceiveCanceledOrder(
        data.requester,
        data.dto ?? {},
      ),
    );
  }

  // Qaytarish so'rovlari so'rovchi doirasida: menejer/registrator — o'z
  // filiali, superadmin/admin (va HQ registratori) — HQ kuryerlari.
  @MessagePattern({ cmd: 'logistics.post.return_requests' })
  getReturnRequests(
    @Payload()
    data: {
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getReturnRequests(data?.requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.return_requests.approve' })
  approveReturnRequests(
    @Payload()
    data: {
      dto: ReceivePostDto;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.approveReturnRequests(data.dto, data.requester),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.return_requests.reject' })
  rejectReturnRequests(
    @Payload()
    data: {
      dto: ReceivePostDto;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.rejectReturnRequests(data.dto, data.requester),
    );
  }

  // --- Region ---
  @MessagePattern({ cmd: 'logistics.region.create' })
  createRegion(
    @Payload() payload: { dto: CreateRegionDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.createRegion(payload.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.find_all' })
  findAllRegions(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findAllRegions(),
    );
  }

  // uherIk8r: `requester` — so'rovchi (gateway JWT'dan); servis shu bo'yicha
  // viloyat doirasini serverda cheklaydi.
  @MessagePattern({ cmd: 'logistics.region.stats_all' })
  findAllRegionStats(
    @Payload()
    payload: {
      startDate?: string;
      endDate?: string;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getAllRegionsStats(
        payload?.startDate,
        payload?.endDate,
        payload?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.stats_by_id' })
  findRegionStatsById(
    @Payload()
    payload: {
      id: string;
      startDate?: string;
      endDate?: string;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getRegionDetailedStats(
        payload?.id,
        payload?.startDate,
        payload?.endDate,
        payload?.requester,
      ),
    );
  }

  // uherIk8r: kuryer/menejerning O'Z viloyati (tumanlar kesimida).
  @MessagePattern({ cmd: 'logistics.region.my_district_stats' })
  findMyRegionDistrictStats(
    @Payload()
    payload: {
      startDate?: string;
      endDate?: string;
      requester?: { id: string; roles?: string[]; branch_id?: string | null };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getMyRegionDistrictStats(
        payload?.startDate,
        payload?.endDate,
        payload?.requester,
      ),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.find_by_id' })
  findRegionById(
    @Payload() payload: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findRegionById(payload.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.update' })
  updateRegion(
    @Payload() payload: { id: string; dto: UpdateRegionDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.updateRegion(payload.id, payload.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.delete' })
  deleteRegion(@Payload() payload: { id: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.deleteRegion(payload.id),
    );
  }

  /** (dzyVftBx) RMQ so'rovchisini servis kutgan shaklga keltiradi. */
  private regionLogistRequester(requester?: RegionLogistRequester) {
    return requester
      ? { id: String(requester.id ?? ''), roles: requester.roles ?? [] }
      : undefined;
  }

  // (dzyVftBx) PATCH /region/:id/logist — `logist_id: null` — olib tashlash.
  @MessagePattern({ cmd: 'logistics.region.assign_logist' })
  assignRegionLogist(
    @Payload() payload: AssignRegionLogistPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.assignRegionLogist(
        payload?.id,
        payload?.logist_id,
        this.regionLogistRequester(payload?.requester),
      ),
    );
  }

  // (dzyVftBx) POST /region/logist/bulk.
  @MessagePattern({ cmd: 'logistics.region.bulk_assign_logist' })
  bulkAssignRegionLogist(
    @Payload() payload: BulkAssignRegionLogistPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.bulkAssignRegionLogist(
        payload?.logist_id,
        payload?.region_ids,
        this.regionLogistRequester(payload?.requester),
      ),
    );
  }

  // (dzyVftBx, TC4) ICHKI — identity deleteUser logistni o'chirishdan oldin.
  @MessagePattern({ cmd: 'logistics.region.clear_logist' })
  clearRegionLogist(
    @Payload() payload: ClearRegionLogistPayload,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.clearLogistFromRegions(
        payload?.logist_id,
        this.regionLogistRequester(payload?.requester),
      ),
    );
  }

  // --- District ---
  @MessagePattern({ cmd: 'logistics.district.create' })
  createDistrict(
    @Payload() payload: { dto: CreateDistrictDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.createDistrict(payload.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.find_all' })
  findAllDistricts(
    @Payload() payload: { region_id?: string } | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findAllDistricts(payload?.region_id),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.find_by_id' })
  findDistrictById(
    @Payload() payload: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findDistrictById(payload.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.find_by_sato' })
  findDistrictBySatoCode(
    @Payload() payload: { sato_code: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findDistrictBySatoCode(payload.sato_code),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.update' })
  updateDistrict(
    @Payload()
    payload: {
      id: string;
      dto: UpdateDistrictDto;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = payload?.requester
      ? {
          id: String(payload.requester.id ?? ''),
          roles: payload.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.updateDistrict(payload.id, payload.dto, requester),
    );
  }

  /**
   * Tuman boshqa viloyatga o'tkazilgach HQ NEW pochtalaridagi ochiq
   * buyurtmalarini yangi xizmat viloyati pochtasiga ko'chirish (faqat
   * superadmin/admin; idempotent; `order.region_id` o'zgarmaydi).
   */
  @MessagePattern({ cmd: 'logistics.district.rehome_open_orders' })
  rehomeOpenDistrictOrders(
    @Payload()
    payload: {
      id?: unknown;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = payload?.requester
      ? {
          id: String(payload.requester.id ?? ''),
          roles: payload.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.rehomeOpenDistrictOrders(payload?.id, requester),
    );
  }

  /**
   * Tuman ↔ filial qamrovi — filialning xizmat tumanlari (ALMASHTIRISH
   * semantikasi; faqat superadmin/admin).
   */
  @MessagePattern({ cmd: 'logistics.district.set_serving_branch' })
  setDistrictServingBranch(
    @Payload()
    payload: {
      branch_id?: unknown;
      district_ids?: unknown;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = payload?.requester
      ? {
          id: String(payload.requester.id ?? ''),
          roles: payload.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.setDistrictServingBranch(
        payload?.branch_id,
        payload?.district_ids,
        requester,
      ),
    );
  }

  /** D1: «Hududlar» qamrov ogohlantirishi (superadmin/admin). */
  @MessagePattern({ cmd: 'logistics.district.coverage_review' })
  districtCoverageReview(
    @Payload() payload: { requester?: { id?: string; roles?: string[] } },
    @Ctx() context: RmqContext,
  ) {
    const requester = payload?.requester
      ? {
          id: String(payload.requester.id ?? ''),
          roles: payload.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.districtCoverageReview(requester),
    );
  }

  /** D1: avtomatik biriktirishni tasdiqlash (idempotent, audit). */
  @MessagePattern({ cmd: 'logistics.district.confirm_assignment' })
  confirmDistrictAssignment(
    @Payload()
    payload: {
      district_id?: unknown;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    const requester = payload?.requester
      ? {
          id: String(payload.requester.id ?? ''),
          roles: payload.requester.roles ?? [],
        }
      : undefined;
    return this.executeAndAck(context, () =>
      this.logisticsService.confirmDistrictAssignment(
        payload?.district_id,
        requester,
      ),
    );
  }

  /** Tuman ↔ filial qamrovi — filialga biriktirilgan tumanlar. */
  @MessagePattern({ cmd: 'logistics.district.find_by_branch' })
  findDistrictsByServingBranch(
    @Payload() payload: { branch_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findDistrictsByServingBranch(payload?.branch_id),
    );
  }

  /**
   * ICHKI: filial o'chirilgach / nofaol qilingach uning tumanlarini bo'shatish
   * (branch-service chaqiradi).
   */
  @MessagePattern({ cmd: 'logistics.district.clear_serving_branch' })
  clearDistrictServingBranch(
    @Payload() payload: { branch_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.clearDistrictServingBranch(payload?.branch_id),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.update_name' })
  updateDistrictName(
    @Payload() payload: { id: string; dto: UpdateDistrictNameDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.updateDistrictName(payload.id, payload.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.update_sato' })
  updateDistrictSatoCode(
    @Payload() payload: { id: string; dto: UpdateDistrictSatoCodeDto },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.updateDistrictSatoCode(payload.id, payload.dto),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.sato_official' })
  listOfficialDistrictSatoCodes(
    @Payload() payload: { region_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.listOfficialDistrictSatoCodes(payload.region_id),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.sato_match_preview' })
  matchDistrictSatoCodes(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.matchDistrictSatoCodes(),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.sato_match_apply' })
  applyDistrictSatoCodes(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.logisticsService.applyDistrictSatoCodes(),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.merge' })
  mergeDistrict(
    @Payload() payload: { id: string; target_district_id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.mergeDistricts(
        payload.id,
        payload.target_district_id,
      ),
    );
  }

  /** Is1zvHN7 — tumanga bog'langan buyurtma/foydalanuvchi/filial soni. */
  @MessagePattern({ cmd: 'logistics.district.usage' })
  districtUsage(
    @Payload() payload: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.getDistrictUsage(payload.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.district.delete' })
  deleteDistrict(
    @Payload() payload: { id: string },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.deleteDistrict(payload.id),
    );
  }

  @MessagePattern({ cmd: 'logistics.post.receive_orders' })
  receiveOrdersIntoPosts(
    @Payload()
    data: {
      orders: Array<{
        order_id: string;
        assigned_region: string;
        total_price: number;
        assigned_branch?: string;
        assigned_post_status?: Post_status;
      }>;
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.receiveOrdersIntoPosts(data.orders ?? []),
    );
  }

  // --- Batch Endpoints ---

  @MessagePattern({ cmd: 'logistics.district.find_by_ids' })
  findDistrictsByIds(
    @Payload() payload: { ids: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findDistrictsByIds(payload.ids ?? []),
    );
  }

  /**
   * AI buyurtma: erkin matndan viloyat + tuman (PLAN C7, karta AnKM7xmy).
   * PARTIYA shakli — bitta preview (<= 30 buyurtma) = bitta RPC, DB bir
   * marta o'qiladi. Deterministik, LLM'siz. Javob `items` tartibida.
   */
  @MessagePattern({ cmd: 'logistics.district.resolve_by_text' })
  resolveDistrictsByText(
    @Payload() payload: DistrictResolveByTextPayload | undefined,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => {
      const items = payload?.items;
      if (!Array.isArray(items)) return successRes([]);
      return this.districtResolver.resolveBatch(items);
    });
  }

  // 4BftLLnc — ICHKI: logistning o'z viloyatlari (regions.logist_id = me).
  // Gateway logist doirasi (buyurtmalar, paketlar, kuryerlar, qidiruv) shu
  // yerdan oladi. Javob: { logist_id, region_ids, regions: [{id, name}] }.
  @MessagePattern({ cmd: 'logistics.region.find_by_logist' })
  findRegionsByLogist(
    @Payload() payload: { logist_id?: unknown },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findRegionsByLogist(payload?.logist_id),
    );
  }

  @MessagePattern({ cmd: 'logistics.region.find_by_ids' })
  findRegionsByIds(
    @Payload() payload: { ids: string[] },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.findRegionsByIds(payload.ids ?? []),
    );
  }

  // --- Activity log (read) ---
  @MessagePattern({ cmd: 'logistics.activity_log.find_all' })
  activityLogFindAll(
    @Payload() data: { query?: ActivityLogQuery },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.auditLogQuery(data?.query ?? {}),
    );
  }

  @MessagePattern({ cmd: 'logistics.activity_log.find_by_entity' })
  activityLogFindByEntity(
    @Payload() data: { entity_type: string; entity_id: string; limit?: number },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.logisticsService.auditLogByEntity(
        data.entity_type,
        data.entity_id,
        data.limit,
      ),
    );
  }
}
