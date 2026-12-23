import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { RpcException } from '@nestjs/microservices';
import {
  DataSource,
  In,
  IsNull,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { randomBytes } from 'node:crypto';
import { Order, OrderHolderType } from '../entities/order.entity';
import { OrderTracking } from '../entities/order-tracking.entity';
import { OrderCustodyEvent } from '../entities/order-custody-event.entity';
import { BranchTransferBatch } from '../entities/branch-transfer-batch.entity';
import { BranchTransferBatchItem } from '../entities/branch-transfer-batch-item.entity';
import { BranchTransferBatchHistory } from '../entities/branch-transfer-batch-history.entity';
import { OrderBatchInboxMessage } from '../entities/order-batch-inbox-message.entity';
import {
  ActivityAction,
  ActivityDescribeUz,
  ActivityLogService,
  BranchTransferBatchAction,
  BranchTransferBatchStatus,
  BranchTransferDirection,
  Order_status,
  businessDayEnd,
  businessDayKey,
  businessDayStart,
  endOfBusinessDay,
  endOfBusinessMonth,
  isDayKey,
  isHqBranch,
  startOfBusinessDay,
  startOfBusinessMonth,
  startOfBusinessWeek,
  transferBatchCancelBlock,
  formatOrderRef,
  cityOrderHubFlowForbidden,
  isHubOrder,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { OrderCustodyService } from '../custody/order-custody.service';
import { OrderWarehouseService } from '../warehouse/order-warehouse.service';
import { OrderLifecycleService } from '../lifecycle/order-lifecycle.service';

/**
 * Branch transfer-batch orchestration, extracted from the OrderServiceService
 * god object (Audit: "single-class god object with no domain layer"). This is
 * a self-contained workflow: every method opens its OWN queryRunner from the
 * DataSource (no shared/external transaction is ever passed in) and it is never
 * called from outside the cluster, so it moves as a pure, behaviour-preserving
 * unit — the safest first split before the money-critical settlement/lifecycle.
 *
 * The tiny leaf helpers (badRequest/notFound/auditActor/toTrackingRole and the
 * tracking/custody event writers) are DUPLICATED from OrderServiceService rather
 * than shared, following the OrderAnalyticsService precedent — a pure move with
 * no change to the god object.
 * TODO: consolidate createTrackingEvent/createCustodyEvent into a shared
 * OrderCustodyService, and the shared lookup resolvers into OrderLookupService.
 */
@Injectable()
export class BranchTransferBatchService {
  private readonly logger = new Logger(BranchTransferBatchService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(BranchTransferBatch)
    private readonly transferBatchRepo: Repository<BranchTransferBatch>,
    @InjectRepository(BranchTransferBatchItem)
    private readonly transferBatchItemRepo: Repository<BranchTransferBatchItem>,
    @InjectRepository(BranchTransferBatchHistory)
    private readonly transferBatchHistoryRepo: Repository<BranchTransferBatchHistory>,
    @InjectRepository(Order)
    private readonly orderRepo: Repository<Order>,
    @InjectRepository(OrderTracking)
    private readonly orderTrackingRepo: Repository<OrderTracking>,
    @InjectRepository(OrderCustodyEvent)
    private readonly orderCustodyEventRepo: Repository<OrderCustodyEvent>,
    private readonly activityLog: ActivityLogService,
    private readonly custody: OrderCustodyService,
    // VkKDSNNn: HQ'ga qaytish partiyasi qabul qilinganda Markaziy ombor
    // buyurtmasi omborga qaytadi. Ixtiyoriy — usiz (eski spec'lar) hook yo'q.
    @Optional() private readonly orderWarehouse?: OrderWarehouseService,
    // T1 K3: FORWARD jo'natishda hamkorga `on the road` webhooki. Ixtiyoriy —
    // usiz (eski spec'lar) signal yo'q.
    @Optional() private readonly lifecycle?: OrderLifecycleService,
  ) {}

  // ===== leaf helpers duplicated from OrderServiceService (see class doc) =====

  private notFound(message: string): never {
    throw new RpcException({ statusCode: 404, message });
  }

  private badRequest(message: string): never {
    throw new RpcException({ statusCode: 400, message });
  }

  /**
   * ⚠️ PAKETGA QO'SHIB BO'LMAGAN BUYURTMA — SABABI BILAN (skan auditi
   * 2026-11-23, #88).
   *
   * MUAMMO. Ilgari har qanday sabab bitta matn edi: «…topilmadi, yangi
   * (NEW) holatda emas yoki allaqachon boshqa paketga biriktirilgan». Filial
   * xodimi skanerlaganda frontend «allaqachon» so'zini ko'rib buyurtmani
   * «allaqachon qabul qilingan» deb ro'yxatdan yashirardi — aslida u
   * topilmagan yoki begona filialniki bo'lishi mumkin edi.
   *
   * Endi birinchi sabab aniq `code` va alohida matn bilan: faqat haqiqatan
   * paketda turgan buyurtma matnida «allaqachon» bor (takror skan — to'g'ri
   * «allaqachon» javobi).
   */
  private async rejectUnassignableOrders(
    sourceBranchId: string,
    selectedOrderIds: string[],
    assignableIds: string[],
  ): Promise<never> {
    const assignable = new Set(assignableIds);
    const missingIds = selectedOrderIds.filter((id) => !assignable.has(id));
    const rows = await this.orderRepo.find({
      where: { id: In(missingIds), isDeleted: false },
      select: [
        'id',
        'branch_id',
        'status',
        'current_batch_id',
        'delivery_mode',
      ],
    });
    // Elchi Tezkor (PR-B): shahar buyurtmasi filial o'tkazma paketiga
    // tushmaydi — aniq 409 `CITY_ORDER_HUB_FLOW_FORBIDDEN`.
    const cityRow = rows.find((row) => !isHubOrder(row));
    if (cityRow) {
      throw new RpcException(cityOrderHubFlowForbidden(cityRow.id));
    }
    const byId = new Map(rows.map((row) => [String(row.id), row]));
    const rejection = (
      code: string,
      message: string,
      details: Record<string, unknown>,
    ) => new RpcException({ statusCode: 400, code, message, details });
    for (const id of missingIds) {
      const row = byId.get(id);
      if (!row) {
        throw rejection(
          'ORDER_NOT_FOUND',
          `Buyurtma ${formatOrderRef(id)} topilmadi`,
          {
            order_id: id,
          },
        );
      }
      if (String(row.branch_id ?? '') !== String(sourceBranchId)) {
        throw rejection(
          'ORDER_OTHER_BRANCH',
          `Buyurtma ${formatOrderRef(id)} boshqa filialga tegishli — paketga qo'shilmadi`,
          { order_id: id },
        );
      }
      if (row.current_batch_id) {
        throw rejection(
          'ORDER_ALREADY_IN_BATCH',
          `Buyurtma ${formatOrderRef(id)} allaqachon paketga qo'shilgan`,
          { order_id: id, batch_id: String(row.current_batch_id) },
        );
      }
      if (row.status !== Order_status.NEW) {
        throw rejection(
          'ORDER_NOT_NEW',
          `Buyurtma ${formatOrderRef(id)} yangi holatda emas (${row.status}) — paketga qo'shilmadi`,
          { order_id: id, status: row.status },
        );
      }
    }
    // Poyga: so'rovlar orasida holat o'zgargan — umumiy, lekin «allaqachon»siz.
    throw rejection(
      'ORDER_NOT_ASSIGNABLE',
      "Buyurtmalarning bir qismini paketga qo'shib bo'lmadi — ro'yxatni yangilang",
      { order_ids: missingIds },
    );
  }

  private transferTokenPrefix(
    direction: BranchTransferDirection,
  ): 'BTB' | 'BTR' {
    return direction === BranchTransferDirection.RETURN ? 'BTR' : 'BTB';
  }

  private normalizeTransferDirection(value?: string): BranchTransferDirection {
    const normalized = String(value ?? '')
      .trim()
      .toUpperCase();
    if (
      normalized !== BranchTransferDirection.FORWARD &&
      normalized !== BranchTransferDirection.RETURN
    ) {
      this.badRequest(
        `direction quyidagilardan biri bo'lishi kerak: ${BranchTransferDirection.FORWARD}, ${BranchTransferDirection.RETURN}`,
      );
    }
    return normalized as BranchTransferDirection;
  }

  private normalizeTransferRequestKey(value?: string): string {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
      this.badRequest('request_key majburiy');
    }
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(normalized)) {
      this.badRequest("request_key formati noto'g'ri");
    }
    return normalized;
  }

  private normalizeInboxMessageId(value?: string): string {
    const normalized = String(value ?? '').trim();
    if (!normalized) {
      this.badRequest('message_id majburiy');
    }
    if (!/^[A-Za-z0-9:_-]{8,128}$/.test(normalized)) {
      this.badRequest("message_id formati noto'g'ri");
    }
    return normalized;
  }

  private isDuplicateMessageError(error: unknown): boolean {
    const code = (
      error as { code?: string; driverError?: { code?: string } } | null
    )?.code;
    const driverCode = (error as { driverError?: { code?: string } } | null)
      ?.driverError?.code;
    return code === '23505' || driverCode === '23505';
  }

  /**
   * Paket yaratishdagi yagonalik buzilishi (23505) — aniq 409. Xom
   * `QueryFailedError` RMQ javobida `statusCode`siz kelardi va branch-service
   * uni 502 «Buyurtmalar xizmati javob bermadi» qilardi (ekranda «Internet
   * aloqasi yo'q»). Endi faqat parallel takroriy so'rovda bo'ladi
   * (`UQ_BRANCH_TRANSFER_BATCHES_REQUEST_TARGET`, QR token).
   */
  private toBatchCreateError(error: unknown): unknown {
    if (error instanceof RpcException) return error;
    if (this.isDuplicateMessageError(error)) {
      return new RpcException({
        statusCode: 409,
        message:
          "Paket shu orada boshqa so'rov bilan yaratildi — ro'yxatni yangilab, qayta urinib ko'ring",
      });
    }
    return error;
  }

  private async generateTransferQrToken(
    repo: Repository<BranchTransferBatch>,
    direction: BranchTransferDirection,
  ): Promise<string> {
    const prefix = this.transferTokenPrefix(direction);
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const suffix =
        `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.toLowerCase();
      const candidate = `${prefix}-${suffix}`;
      const exists = await repo.findOne({
        where: {
          qr_code_token: candidate,
          isDeleted: false,
        },
        select: ['id'],
      });
      if (!exists) {
        return candidate;
      }
    }
    throw new RpcException({
      statusCode: 500,
      message: "QR token yaratib bo'lmadi",
    });
  }

  /**
   * Paket viloyatlari — ichidagi buyurtmalardan: umumiy filial paketi
   * (2026-11-14 dan) bitta viloyatga bog'lanmaydi (`target_region_id = NULL`).
   * `batch_id → region_id[]` (son bo'yicha o'sish tartibida).
   */
  private async regionIdsByBatch(
    batchIds: string[],
  ): Promise<Map<string, string[]>> {
    const byBatch = new Map<string, string[]>();
    if (!batchIds.length) {
      return byBatch;
    }
    const rows = await this.transferBatchItemRepo
      .createQueryBuilder('item')
      .innerJoin(Order, 'regionOrder', 'regionOrder.id = item.order_id')
      .select('item.batch_id', 'batch_id')
      .addSelect('regionOrder.region_id', 'region_id')
      .distinct(true)
      .where('item.batch_id IN (:...batchIds)', { batchIds })
      .andWhere('item.isDeleted = false')
      .andWhere('regionOrder.region_id IS NOT NULL')
      .getRawMany<{ batch_id: string; region_id: string }>();
    for (const row of rows) {
      const key = String(row.batch_id);
      const list = byBatch.get(key) ?? [];
      list.push(String(row.region_id));
      byBatch.set(key, list);
    }
    for (const list of byBatch.values()) {
      list.sort((a, b) => Number(a) - Number(b));
    }
    return byBatch;
  }

  /**
   * `region_ids` — paketdagi buyurtmalar viloyatlari; bo'sh paketda eski
   * `target_region_id` (bo'lsa).
   */
  private regionIdsOf(
    batch: { id: string; target_region_id?: string | null },
    byBatch: Map<string, string[]>,
  ): string[] {
    const fromItems = byBatch.get(String(batch.id)) ?? [];
    if (fromItems.length) {
      return fromItems;
    }
    const own = String(batch.target_region_id ?? '').trim();
    return own ? [own] : [];
  }

  private async listBatchesWithItems(batchIds: string[]) {
    if (!batchIds.length) {
      return [];
    }

    const batches = await this.transferBatchRepo.find({
      where: { id: In(batchIds), isDeleted: false },
      order: { createdAt: 'ASC' },
    });
    const items = await this.transferBatchItemRepo.find({
      where: { batch_id: In(batchIds), isDeleted: false },
      order: { createdAt: 'ASC' },
    });

    const itemsByBatch = new Map<string, BranchTransferBatchItem[]>();
    for (const item of items) {
      const list = itemsByBatch.get(String(item.batch_id)) ?? [];
      list.push(item);
      itemsByBatch.set(String(item.batch_id), list);
    }

    const regionIds = await this.regionIdsByBatch(batchIds);
    return batches.map((batch) => ({
      ...batch,
      region_ids: this.regionIdsOf(batch, regionIds),
      items: (itemsByBatch.get(String(batch.id)) ?? []).map((item) => ({
        id: item.id,
        order_id: item.order_id,
        snapshot_price: item.snapshot_price,
        snapshot_market_id: item.snapshot_market_id,
      })),
    }));
  }

  async createBranchTransferBatches(input: {
    source_branch_id: string;
    destination_branch_id: string;
    order_ids?: string[];
    direction?: BranchTransferDirection | string;
    request_key?: string;
    requester_id?: string;
  }) {
    const sourceBranchId = String(input?.source_branch_id ?? '').trim();
    const destinationBranchId = String(
      input?.destination_branch_id ?? '',
    ).trim();
    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const direction = this.normalizeTransferDirection(input?.direction);
    const requestKey = this.normalizeTransferRequestKey(input?.request_key);

    if (!sourceBranchId || !destinationBranchId) {
      this.badRequest('source_branch_id va destination_branch_id majburiy');
    }

    const existing = await this.transferBatchRepo.find({
      where: {
        source_branch_id: sourceBranchId,
        request_key: requestKey,
        status: In([
          BranchTransferBatchStatus.PENDING,
          BranchTransferBatchStatus.SENT,
          BranchTransferBatchStatus.RECEIVED,
        ]),
        isDeleted: false,
      },
      order: { createdAt: 'ASC' },
    });

    if (existing.length) {
      const existingList = await this.listBatchesWithItems(
        existing.map((batch) => String(batch.id)),
      );
      return successRes(
        {
          idempotent: true,
          batches: existingList,
        },
        200,
        'Branch transfer batches (idempotent)',
      );
    }

    const selectedOrderIds = Array.from(
      new Set(
        (input?.order_ids ?? [])
          .map((id) => String(id ?? '').trim())
          .filter(Boolean),
      ),
    );
    const whereClause: {
      branch_id: string;
      current_batch_id: ReturnType<typeof IsNull>;
      isDeleted: false;
      status: Order_status;
      delivery_mode: 'hub';
      id?: ReturnType<typeof In>;
    } = {
      branch_id: sourceBranchId,
      current_batch_id: IsNull(),
      isDeleted: false,
      status: Order_status.NEW,
      // Elchi Tezkor (PR-B): filialdagi shahar (NEW) buyurtmasi «hammasini
      // paketlash» ga tushmaydi; tanlangani — `rejectUnassignableOrders` 409.
      delivery_mode: 'hub',
    };
    if (selectedOrderIds.length) {
      whereClause.id = In(selectedOrderIds);
    }

    const unassignedOrders = await this.orderRepo.find({
      where: whereClause,
      select: ['id', 'region_id', 'market_id', 'total_price'],
      order: { createdAt: 'ASC' },
    });

    if (
      selectedOrderIds.length &&
      unassignedOrders.length !== selectedOrderIds.length
    ) {
      await this.rejectUnassignableOrders(
        sourceBranchId,
        selectedOrderIds,
        unassignedOrders.map((order) => String(order.id)),
      );
    }

    const candidateOrders = unassignedOrders.filter((order) =>
      Boolean(order.region_id),
    );
    if (!candidateOrders.length) {
      this.badRequest('Paketga biriktirilmagan buyurtmalar topilmadi');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchItemRepo = queryRunner.manager.getRepository(
        BranchTransferBatchItem,
      );
      const batchHistoryRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);

      /**
       * Bitta yo'nalishga (manba → manzil) BITTA umumiy PENDING paket — barcha
       * viloyatlar birga (Dilshod 2026-11-14: «paketlar hamma viloyatniki
       * umumiy 1 ta bo'lishi kerak, alohida-alohida emas»). Ilgari har
       * viloyatga alohida paket ochilardi (ko'pi bilan 13 ta). Paket viloyatga
       * bog'lanmaydi: `target_region_id = NULL`, ro'yxatdagi viloyatlar —
       * `region_ids` (paketdagi buyurtmalardan). Mavjud PENDING paket bo'lsa —
       * eng eskisiga qo'shiladi; bazada bitta yo'nalishga bitta PENDING FORWARD
       * paket — `UQ_BRANCH_TRANSFER_BATCHES_PENDING_FORWARD_ROUTE` (parallel
       * so'rov 23505 → 409).
       */
      const pendingBatch = await batchRepo.findOne({
        where: {
          source_branch_id: sourceBranchId,
          destination_branch_id: destinationBranchId,
          direction,
          status: BranchTransferBatchStatus.PENDING,
          isDeleted: false,
        },
        order: { createdAt: 'ASC', id: 'ASC' },
      });

      const batch =
        pendingBatch ??
        (await batchRepo.save(
          batchRepo.create({
            qr_code_token: await this.generateTransferQrToken(
              batchRepo,
              direction,
            ),
            request_key: requestKey,
            source_branch_id: sourceBranchId,
            destination_branch_id: destinationBranchId,
            direction,
            target_region_id: null,
            status: BranchTransferBatchStatus.PENDING,
            order_count: 0,
            total_price: 0,
            vehicle_plate: null,
            driver_name: null,
            driver_phone: null,
            sent_at: null,
            received_at: null,
            cancelled_at: null,
          }),
        ));

      const orderIds = candidateOrders.map((order) => String(order.id));
      const updateResult = await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({ current_batch_id: String(batch.id) })
        .where('id IN (:...orderIds)', { orderIds })
        .andWhere('"current_batch_id" IS NULL')
        .andWhere('"is_deleted" = false')
        .execute();

      if (Number(updateResult.affected ?? 0) !== orderIds.length) {
        throw new RpcException({
          statusCode: 409,
          message:
            'Buyurtmalarning bir qismi allaqachon boshqa paketga biriktirilgan',
        });
      }

      const addedTotalPrice = candidateOrders.reduce(
        (sum, order) => sum + Number(order.total_price ?? 0),
        0,
      );
      batch.order_count =
        Number(batch.order_count ?? 0) + candidateOrders.length;
      batch.total_price = Number(batch.total_price ?? 0) + addedTotalPrice;
      // Eski (viloyatli) PENDING paketga boshqa viloyat qo'shilishi mumkin —
      // paket endi umumiy.
      batch.target_region_id = null;
      await batchRepo.save(batch);

      await batchItemRepo.save(
        candidateOrders.map((order) =>
          batchItemRepo.create({
            batch_id: String(batch.id),
            order_id: String(order.id),
            snapshot_price: Number(order.total_price ?? 0),
            snapshot_market_id: String(order.market_id),
          }),
        ),
      );
      await batchHistoryRepo.save([
        batchHistoryRepo.create({
          batch_id: String(batch.id),
          user_id: requesterId,
          action: BranchTransferBatchAction.CREATED,
          notes: pendingBatch ? '[STEP] BATCH_REUSED' : '[STEP] BATCH_CREATED',
        }),
        batchHistoryRepo.create({
          batch_id: String(batch.id),
          user_id: requesterId,
          action: BranchTransferBatchAction.CREATED,
          notes: '[STEP] ORDERS_ASSIGNED',
        }),
      ]);
      await queryRunner.commitTransaction();

      const touchedBatchIdList = [String(batch.id)];
      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: touchedBatchIdList[0] ?? sourceBranchId,
        action: ActivityAction.CREATED,
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          source_branch_id: sourceBranchId,
          destination_branch_id: destinationBranchId,
          direction,
          batch_ids: touchedBatchIdList,
          order_count: candidateOrders.length,
          order_ids: candidateOrders.slice(0, 20).map((o) => String(o.id)),
        },
        description: ActivityDescribeUz.branchTransferCreated({
          batchId: touchedBatchIdList[0],
          fromBranchId: sourceBranchId,
          toBranchId: destinationBranchId,
          orderCount: candidateOrders.length,
        }),
      });

      const batches = await this.listBatchesWithItems(touchedBatchIdList);
      return successRes(
        {
          idempotent: false,
          batches,
          /**
           * Shu so'rovda YANGI ochilgan paketlar (skan auditi #99). Mavjud
           * PENDING paketga qo'shilganda bo'sh — branch-service QR rasmini va
           * «QR_GENERATED» tarixini faqat yangi paket uchun yaratadi (token
           * o'zgarmaydi; ilgari har skanda PNG qayta chizilib yuklanardi).
           */
          created_batch_ids: pendingBatch ? [] : [String(batch.id)],
        },
        201,
        'Branch transfer batches created',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw this.toBatchCreateError(error);
    } finally {
      await queryRunner.release();
    }
  }

  async createBranchReturnBatches(input: {
    source_branch_id: string;
    order_ids: string[];
    request_key?: string;
    requester_id?: string;
    notes?: string | null;
  }) {
    const sourceBranchId = String(input?.source_branch_id ?? '').trim();
    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requestKey = this.normalizeTransferRequestKey(input?.request_key);
    const direction = BranchTransferDirection.RETURN;
    const orderIds = Array.from(
      new Set(
        (input?.order_ids ?? [])
          .map((id) => String(id ?? '').trim())
          .filter(Boolean),
      ),
    );

    if (!sourceBranchId) {
      this.badRequest('source_branch_id majburiy');
    }
    if (!orderIds.length) {
      this.badRequest('order_ids majburiy');
    }

    const existing = await this.transferBatchRepo.find({
      where: {
        source_branch_id: sourceBranchId,
        request_key: requestKey,
        status: In([
          BranchTransferBatchStatus.PENDING,
          BranchTransferBatchStatus.SENT,
          BranchTransferBatchStatus.RECEIVED,
        ]),
        isDeleted: false,
      },
      order: { createdAt: 'ASC' },
    });

    if (existing.length) {
      const existingList = await this.listBatchesWithItems(
        existing.map((batch) => String(batch.id)),
      );
      return successRes(
        {
          idempotent: true,
          batches: existingList,
        },
        200,
        'Branch return batches (idempotent)',
      );
    }

    const orders = await this.orderRepo.find({
      where: {
        id: In(orderIds),
        current_batch_id: IsNull(),
        isDeleted: false,
      },
      select: [
        'id',
        'branch_id',
        'home_branch_id',
        'region_id',
        'market_id',
        'total_price',
        'status',
        // Ushlovchi (custody) tekshiruvi uchun — pastda.
        'holder_type',
        'holder_branch_id',
        'courier_id',
        'holder_courier_id',
        'source',
        'canceled_post_id',
      ],
    });

    if (orders.length !== orderIds.length) {
      this.badRequest(
        'Buyurtmalarning bir qismi topilmadi yoki allaqachon boshqa paketga biriktirilgan',
      );
    }

    // Status eligibility (Audit I11): money-bearing (SOLD/PAID/PARTLY_PAID) and
    // already-terminal (RETURNED_TO_MARKET/CLOSED) orders must NOT enter a RETURN
    // batch — a sold order would otherwise reach RETURNED_TO_MARKET with its
    // collected COD still owed up the chain. Roll such orders back first.
    const ineligibleReturn = orders.filter((order) =>
      [
        Order_status.SOLD,
        Order_status.PAID,
        Order_status.PARTLY_PAID,
        Order_status.RETURNED_TO_MARKET,
        Order_status.CLOSED,
      ].includes(order.status),
    );
    if (ineligibleReturn.length) {
      this.badRequest(
        `Quyidagi buyurtmalar holati return paketiga mos emas (avval rollback qiling): ${ineligibleReturn
          .map((order) => String(order.id))
          .join(', ')}`,
      );
    }

    // Tuman ↔ filial qamrovi (ega qarori): return paketiga faqat MANBA filial
    // haqiqatan ushlab turgan buyurtma kiradi. Ilgari ushlovchi tekshirilmasdi —
    // boshqa filial yoki kuryer qo'lidagi buyurtmani shu filialning return
    // paketiga qo'shib yuborish mumkin edi. Hammasi HECH NARSA yozilmasdan oldin.
    const rejectOrders = (
      reason: string,
      message: string,
      rejected: Order[],
    ): never => {
      const rejectedIds = rejected.map((order) => String(order.id));
      // `order_ids` — `details` ichida: gateway `publicErrorData` faqat
      // reason/usage/details ni FE'ga o'tkazadi.
      throw new RpcException({
        statusCode: 400,
        message: `${message}: ${rejectedIds.join(', ')}`,
        data: { reason, details: { order_ids: rejectedIds } },
      });
    };

    // Kuryer qo'lidagi buyurtma filialda emas — avval filialga qabul qilinadi.
    const withCourier = orders.filter(
      (order) =>
        order.holder_type === OrderHolderType.COURIER ||
        Boolean(String(order.courier_id ?? '').trim()) ||
        Boolean(String(order.holder_courier_id ?? '').trim()),
    );
    if (withCourier.length) {
      rejectOrders(
        'order_with_courier',
        "Quyidagi buyurtmalar kuryer qo'lida — avval filialga qabul qiling, keyin return paketiga qo'shing",
        withCourier,
      );
    }

    // Bekor pochta jo'natilgan, lekin hali qabul qilinmagan (`cancelled (sent)`
    // / `canceled_post_id` bor): jo'natishda holder allaqachon maqsadga
    // o'tadi, lekin posilka hali kuryerda yoki yo'lda. Market topshirish
    // filtri bilan bir xil — qabul `canceled_post_id` ni tozalaydi.
    const cancelPostNotReceived = orders.filter(
      (order) =>
        order.status === Order_status.CANCELLED_SENT ||
        Boolean(String(order.canceled_post_id ?? '').trim()),
    );
    if (cancelPostNotReceived.length) {
      rejectOrders(
        'cancel_post_not_received',
        "Quyidagi buyurtmalarning bekor pochtasi hali qabul qilinmagan — avval bekor pochtani qabul qiling, keyin return paketiga qo'shing",
        cancelPostNotReceived,
      );
    }

    // CODE-11 (logistics `assignOrdersToCourier` bilan bir xil qoida) — tashqi
    // manbadan kelgan NEW posilka faqat skan bilan qabul qilinadi; jismonan
    // qabul qilinmagan posilka paketga qo'shilmaydi.
    const unscannedExternal = orders.filter(
      (order) =>
        order.status === Order_status.NEW &&
        String(order.source ?? '')
          .trim()
          .toLowerCase() === 'external',
    );
    if (unscannedExternal.length) {
      rejectOrders(
        'external_order_not_received',
        'Quyidagi buyurtmalar tashqi manbadan kelgan va hali qabul qilinmagan — avval skanerlab qabul qiling (Kiruvchi posilkalar ekrani)',
        unscannedExternal,
      );
    }

    // Ushlovchi doirasi: `holder_branch_id ?? branch_id` manba filialga teng
    // bo'lishi shart; marketga topshirilgan (MARKET) buyurtma hech qaysi
    // filialda emas. HQ ushlagan buyurtma (holder_branch_id yo'q) faqat manba
    // HQ bo'lsa o'tadi — filial turi `branch_schema.branches` dan (faqat HQ
    // ushlagan buyurtma bo'lganda) o'qiladi. Turi aniqlanmasa (so'rov yiqildi
    // yoki filial topilmadi) — zaxira: `branch_id` manba filialga teng bo'lsa.
    const isHqHeld = (order: Order): boolean =>
      !String(order.holder_branch_id ?? '').trim() &&
      (!order.holder_type || order.holder_type === OrderHolderType.HQ);
    // null — manba turi aniqlanmadi.
    let sourceIsHq: boolean | null = null;
    if (orders.some(isHqHeld)) {
      try {
        const rows = await this.dataSource.query<Array<{ type?: unknown }>>(
          `SELECT "type"::text AS "type"
             FROM "branch_schema"."branches"
            WHERE "id" = $1::bigint
            LIMIT 1`,
          [sourceBranchId],
        );
        if (rows?.[0]) {
          sourceIsHq = isHqBranch(rows[0]);
        }
      } catch (error) {
        this.logger.warn(
          `Return paketi: manba filial #${sourceBranchId} turini o'qib bo'lmadi — ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    const notHeldBySource = orders.filter((order) => {
      if (order.holder_type === OrderHolderType.MARKET) return true;
      if (isHqHeld(order) && sourceIsHq !== null) return !sourceIsHq;
      return (
        String(order.holder_branch_id ?? order.branch_id ?? '').trim() !==
        sourceBranchId
      );
    });
    if (notHeldBySource.length) {
      rejectOrders(
        'order_not_held_by_source',
        "Quyidagi buyurtmalar manba filialda emas (boshqa filial yoki bosh ofis ushlab turibdi) — ularni bu filialning return paketiga qo'shib bo'lmaydi",
        notHeldBySource,
      );
    }

    // A return ships goods from where they currently are (source) back to the
    // order's HOME (owning) branch. If an order's home IS the source branch it
    // is already home — it must be handed to the market directly, not via a
    // cross-branch return batch (which can't target its own source).
    const resolveReturnDestination = (order: {
      home_branch_id?: string | null;
      branch_id?: string | null;
    }): string => String(order.home_branch_id ?? order.branch_id ?? '').trim();

    const invalidSourceOrder = orders.find(
      (order) => resolveReturnDestination(order) === sourceBranchId,
    );
    if (invalidSourceOrder) {
      this.badRequest(
        "Bu order allaqachon o'z (home) filialida — uni return paket bilan emas, to'g'ridan-to'g'ri market egasiga topshiring",
      );
    }

    const groupedByDestinationBranch = new Map<string, Order[]>();
    for (const order of orders) {
      const destinationBranchId = resolveReturnDestination(order);
      if (!destinationBranchId) {
        this.badRequest(
          `Buyurtma ${formatOrderRef(order.id)} uchun asosiy filial (branch_id) aniqlanmagan`,
        );
      }
      const list = groupedByDestinationBranch.get(destinationBranchId) ?? [];
      list.push(order);
      groupedByDestinationBranch.set(destinationBranchId, list);
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchItemRepo = queryRunner.manager.getRepository(
        BranchTransferBatchItem,
      );
      const batchHistoryRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);

      const newlyCreatedBatchEntities: BranchTransferBatch[] = [];
      const batchByDestinationBranch = new Map<string, BranchTransferBatch>();
      for (const [
        destinationBranchId,
        branchOrders,
      ] of groupedByDestinationBranch.entries()) {
        const totalPrice = branchOrders.reduce(
          (sum, order) => sum + Number(order.total_price ?? 0),
          0,
        );
        const targetRegionId = String(branchOrders[0]?.region_id ?? '').trim();
        if (!targetRegionId) {
          this.badRequest(
            `Manzil filiali ${destinationBranchId} uchun buyurtmalarda region_id bo'lishi kerak`,
          );
        }

        const existingPendingBatch = await batchRepo.findOne({
          where: {
            source_branch_id: sourceBranchId,
            destination_branch_id: destinationBranchId,
            direction,
            target_region_id: targetRegionId,
            status: BranchTransferBatchStatus.PENDING,
            isDeleted: false,
          },
          order: { createdAt: 'DESC' },
        });

        if (existingPendingBatch) {
          existingPendingBatch.order_count =
            Number(existingPendingBatch.order_count ?? 0) + branchOrders.length;
          existingPendingBatch.total_price =
            Number(existingPendingBatch.total_price ?? 0) + totalPrice;
          await batchRepo.save(existingPendingBatch);
          batchByDestinationBranch.set(
            destinationBranchId,
            existingPendingBatch,
          );
          continue;
        }

        const qrToken = await this.generateTransferQrToken(
          batchRepo,
          direction,
        );
        const newBatch = batchRepo.create({
          qr_code_token: qrToken,
          request_key: requestKey,
          source_branch_id: sourceBranchId,
          destination_branch_id: destinationBranchId,
          direction,
          target_region_id: targetRegionId,
          status: BranchTransferBatchStatus.PENDING,
          order_count: branchOrders.length,
          total_price: totalPrice,
          vehicle_plate: null,
          driver_name: null,
          driver_phone: null,
          sent_at: null,
          received_at: null,
          cancelled_at: null,
        });
        const savedNewBatch = await batchRepo.save(newBatch);
        newlyCreatedBatchEntities.push(savedNewBatch);
        batchByDestinationBranch.set(destinationBranchId, savedNewBatch);
      }

      const itemEntities: BranchTransferBatchItem[] = [];
      const historyEntities: BranchTransferBatchHistory[] = [];

      for (const [
        destinationBranchId,
        branchOrders,
      ] of groupedByDestinationBranch.entries()) {
        const batch = batchByDestinationBranch.get(destinationBranchId);
        if (!batch) {
          throw new RpcException({
            statusCode: 500,
            message: "Qaytarish paketini yaratib bo'lmadi",
          });
        }

        const branchOrderIds = branchOrders.map((order) => String(order.id));
        const updateResult = await orderRepo
          .createQueryBuilder()
          .update(Order)
          .set({ current_batch_id: String(batch.id) })
          .where('id IN (:...orderIds)', { orderIds: branchOrderIds })
          .andWhere('"current_batch_id" IS NULL')
          .andWhere('"is_deleted" = false')
          .execute();

        if (Number(updateResult.affected ?? 0) !== branchOrderIds.length) {
          throw new RpcException({
            statusCode: 409,
            message:
              'Buyurtmalarning bir qismi allaqachon boshqa paketga biriktirilgan',
          });
        }

        for (const order of branchOrders) {
          itemEntities.push(
            batchItemRepo.create({
              batch_id: String(batch.id),
              order_id: String(order.id),
              snapshot_price: Number(order.total_price ?? 0),
              snapshot_market_id: String(order.market_id),
            }),
          );
        }

        historyEntities.push(
          batchHistoryRepo.create({
            batch_id: String(batch.id),
            user_id: requesterId,
            action: BranchTransferBatchAction.CREATED,
            notes: newlyCreatedBatchEntities.some(
              (created) => String(created.id) === String(batch.id),
            )
              ? `[STEP] RETURN_BATCH_CREATED${input?.notes ? ` | ${String(input.notes).trim()}` : ''}`
              : `[STEP] RETURN_BATCH_APPENDED${input?.notes ? ` | ${String(input.notes).trim()}` : ''}`,
          }),
        );
        historyEntities.push(
          batchHistoryRepo.create({
            batch_id: String(batch.id),
            user_id: requesterId,
            action: BranchTransferBatchAction.CREATED,
            notes: '[STEP] ORDERS_ASSIGNED',
          }),
        );
      }

      await batchItemRepo.save(itemEntities);
      await batchHistoryRepo.save(historyEntities);
      await queryRunner.commitTransaction();

      const affectedBatchIds = [
        ...new Set(
          [...batchByDestinationBranch.values()].map((batch) =>
            String(batch.id),
          ),
        ),
      ];
      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: affectedBatchIds[0] ?? sourceBranchId,
        action: ActivityAction.CREATED,
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          source_branch_id: sourceBranchId,
          direction,
          batch_ids: affectedBatchIds,
          order_count: orders.length,
          order_ids: orders.slice(0, 20).map((o) => String(o.id)),
        },
      });
      const batches = await this.listBatchesWithItems(affectedBatchIds);
      return successRes(
        {
          idempotent: false,
          batches,
        },
        201,
        'Branch return batches created',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw this.toBatchCreateError(error);
    } finally {
      await queryRunner.release();
    }
  }

  async cancelBranchTransferBatches(input: {
    batch_ids: string[];
    remove_order_bindings?: boolean;
    requester_id?: string;
    notes?: string | null;
  }) {
    const batchIds = Array.from(
      new Set(
        (input?.batch_ids ?? []).map((id) => String(id).trim()).filter(Boolean),
      ),
    );
    if (!batchIds.length) {
      this.badRequest('batch_ids majburiy');
    }

    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchHistoryRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);

      const now = new Date();
      await batchRepo
        .createQueryBuilder()
        .update(BranchTransferBatch)
        .set({
          status: BranchTransferBatchStatus.CANCELLED,
          cancelled_at: now,
        })
        .where('id IN (:...batchIds)', { batchIds })
        .andWhere('"is_deleted" = false')
        .execute();

      let unboundOrderCount = 0;
      if (input?.remove_order_bindings) {
        const unbindResult = await orderRepo
          .createQueryBuilder()
          .update(Order)
          .set({ current_batch_id: null })
          .where('"current_batch_id" IN (:...batchIds)', { batchIds })
          .andWhere('"is_deleted" = false')
          .execute();
        unboundOrderCount = Number(unbindResult.affected ?? 0);
      }

      const histories = batchIds.map((batchId) =>
        batchHistoryRepo.create({
          batch_id: batchId,
          user_id: requesterId,
          action: BranchTransferBatchAction.CANCELLED,
          notes: input?.notes?.trim() || null,
        }),
      );
      await batchHistoryRepo.save(histories);

      await queryRunner.commitTransaction();
      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: batchIds[0],
        action: ActivityAction.STATUS_CHANGE,
        new_value: { status: BranchTransferBatchStatus.CANCELLED },
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          batch_ids: batchIds,
          order_count: unboundOrderCount,
          remove_order_bindings: Boolean(input?.remove_order_bindings),
        },
      });
      return successRes(
        { batch_ids: batchIds },
        200,
        'Branch transfer batches cancelled',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async bulkAssignBatch(input: {
    batch_id?: string;
    order_ids?: string[];
    message_id?: string;
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const messageId = this.normalizeInboxMessageId(input?.message_id);
    const orderIds = Array.from(
      new Set(
        (input?.order_ids ?? []).map((id) => String(id).trim()).filter(Boolean),
      ),
    );

    if (!orderIds.length) {
      this.badRequest('order_ids majburiy');
    }

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const inboxRepo = queryRunner.manager.getRepository(
        OrderBatchInboxMessage,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);

      try {
        await inboxRepo.insert(
          inboxRepo.create({
            command: 'order.bulk_assign_batch',
            message_id: messageId,
          }),
        );
      } catch (error) {
        if (this.isDuplicateMessageError(error)) {
          await queryRunner.rollbackTransaction();
          return successRes(
            {
              idempotent: true,
              message_id: messageId,
              batch_id: batchId,
            },
            200,
            'Bulk assign already processed',
          );
        }
        throw error;
      }

      // current_batch_id IS NULL guards against concurrent batches racing for
      // the same order (each batch insert here is atomic; affected-count
      // mismatch below triggers rollback if any order was already taken).
      const result = await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({ current_batch_id: batchId })
        .where('id IN (:...orderIds)', { orderIds })
        .andWhere('"is_deleted" = false')
        .andWhere('current_batch_id IS NULL')
        // Elchi Tezkor (PR-B): shahar buyurtmasi yozilmaydi — soni mos
        // kelmaydi, pastdagi 409 butun partiyani qaytaradi.
        .andWhere(`"delivery_mode" = 'hub'`)
        .execute();

      if (Number(result.affected ?? 0) !== orderIds.length) {
        throw new RpcException({
          statusCode: 409,
          message:
            'Buyurtmalarning bir qismi topilmadi yoki allaqachon boshqa paketga biriktirilgan',
        });
      }

      await queryRunner.commitTransaction();
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: batchId,
        action: ActivityAction.ASSIGN,
        metadata: {
          batch_id: batchId,
          message_id: messageId,
          order_count: orderIds.length,
          order_ids: orderIds.slice(0, 20),
        },
      });
      return successRes(
        {
          idempotent: false,
          message_id: messageId,
          batch_id: batchId,
          affected: Number(result.affected ?? 0),
        },
        200,
        'Orders assigned to batch',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async bulkRemoveFromBatch(input: { batch_id?: string; message_id?: string }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const messageId = this.normalizeInboxMessageId(input?.message_id);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const inboxRepo = queryRunner.manager.getRepository(
        OrderBatchInboxMessage,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);

      try {
        await inboxRepo.insert(
          inboxRepo.create({
            command: 'order.bulk_remove_from_batch',
            message_id: messageId,
          }),
        );
      } catch (error) {
        if (this.isDuplicateMessageError(error)) {
          await queryRunner.rollbackTransaction();
          return successRes(
            {
              idempotent: true,
              message_id: messageId,
              batch_id: batchId,
            },
            200,
            'Bulk remove already processed',
          );
        }
        throw error;
      }

      const result = await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({ current_batch_id: null })
        .where('"current_batch_id" = :batchId', { batchId })
        .andWhere('"is_deleted" = false')
        .execute();

      await queryRunner.commitTransaction();
      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: batchId,
        action: ActivityAction.UNASSIGN,
        metadata: {
          batch_id: batchId,
          message_id: messageId,
          order_count: Number(result.affected ?? 0),
        },
      });
      return successRes(
        {
          idempotent: false,
          message_id: messageId,
          batch_id: batchId,
          affected: Number(result.affected ?? 0),
        },
        200,
        'Orders removed from batch',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async addBranchTransferBatchHistory(input: {
    batch_id?: string;
    user_id?: string;
    action?: BranchTransferBatchAction | string;
    notes?: string | null;
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const userId = String(input?.user_id ?? '').trim() || '0';
    const actionRaw = String(input?.action ?? BranchTransferBatchAction.CREATED)
      .trim()
      .toUpperCase();
    const allowedActions = new Set<string>(
      Object.values(BranchTransferBatchAction),
    );
    if (!allowedActions.has(actionRaw)) {
      this.badRequest(
        `action quyidagilardan biri bo'lishi kerak: ${Object.values(BranchTransferBatchAction).join(', ')}`,
      );
    }

    const batch = await this.transferBatchRepo.findOne({
      where: { id: batchId, isDeleted: false },
      select: ['id'],
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    const entity = this.transferBatchHistoryRepo.create({
      batch_id: batchId,
      user_id: userId,
      action: actionRaw as BranchTransferBatchAction,
      notes: input?.notes?.trim() || null,
    });
    await this.transferBatchHistoryRepo.save(entity);
    await this.activityLog.log({
      entity_type: 'BranchTransferBatchHistory',
      entity_id: batchId,
      action: ActivityAction.CREATED,
      ...this.custody.auditActor({ id: userId }),
      metadata: { batch_id: batchId, action_in_history: actionRaw },
    });
    return successRes(entity, 201, 'Transfer batch history added');
  }

  /**
   * (3HKvAyhm) Paket tarixini O'QISH: ilgari tarix faqat yozilardi
   * (`order.transfer_batch.history.add`), o'qish yo'li yo'q edi — FE «Tarix»
   * kartasi doim bo'sh edi. Xronologik tartibda (eng eskisi birinchi).
   * Kirish huquqi branch-service'da (`findTransferBatchHistory`) tekshiriladi.
   */
  async findBranchTransferBatchHistory(batchId: string) {
    const id = String(batchId ?? '').trim();
    if (!id) {
      this.badRequest('batch_id majburiy');
    }

    const batch = await this.transferBatchRepo.findOne({
      where: { id, isDeleted: false },
      select: ['id'],
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    const rows = await this.transferBatchHistoryRepo.find({
      where: { batch_id: id },
      order: { created_at: 'ASC', id: 'ASC' },
    });
    return successRes(
      rows.map((row) => ({
        id: row.id,
        batch_id: row.batch_id,
        user_id: row.user_id,
        action: row.action,
        notes: row.notes ?? null,
        created_at: row.created_at,
      })),
      200,
      'Transfer batch history',
    );
  }

  /**
   * Skan auditi 2026-11-23 (#15/#49): paket qatorida QR token — O'Z
   * bazamizdan, bitta so'rov bilan. Ilgari token faqat branch-service'ning
   * har-buyurtma boyitishidan kelardi; yuk ostida boyitish yiqilsa qator
   * tokensiz qolar va skaner haqiqiy posilkani «Bu paketda yo'q» derdi.
   */
  private async qrTokensByOrderId(
    orderIds: string[],
  ): Promise<Map<string, string>> {
    const ids = [...new Set(orderIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const rows = await this.orderRepo.find({
      where: { id: In(ids) },
      select: ['id', 'qr_code_token'],
    });
    return new Map(
      rows
        .filter((row) => Boolean(row.qr_code_token))
        .map((row) => [String(row.id), String(row.qr_code_token)]),
    );
  }

  async findBranchTransferBatchById(batchId: string) {
    const id = String(batchId ?? '').trim();
    if (!id) {
      this.badRequest('batch_id majburiy');
    }

    const batch = await this.transferBatchRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    const items = await this.transferBatchItemRepo.find({
      where: { batch_id: String(batch.id), isDeleted: false },
      order: { createdAt: 'ASC' },
    });
    const regionIds = await this.regionIdsByBatch([String(batch.id)]);
    const qrTokens = await this.qrTokensByOrderId(
      items.map((item) => String(item.order_id)),
    );

    return successRes(
      {
        ...batch,
        region_ids: this.regionIdsOf(batch, regionIds),
        items: items.map((item) => ({
          id: item.id,
          order_id: item.order_id,
          qr_code_token: qrTokens.get(String(item.order_id)) ?? null,
          snapshot_price: item.snapshot_price,
          snapshot_market_id: item.snapshot_market_id,
          sent_at: item.sent_at,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        })),
      },
      200,
      'Transfer batch found',
    );
  }

  async findBranchTransferBatches(input: {
    source_branch_id?: string;
    destination_branch_id?: string;
    status?: string;
    direction?: string;
    period?: string;
    date?: string;
    page?: number;
    limit?: number;
    /** Z3pUOxou (N17): maqsad viloyat filtri. */
    target_region_id?: string;
    /**
     * Z3pUOxou — LOGIST doirasi: faqat shu maqsad viloyatlari. Bo'sh massiv —
     * HECH NARSA (fail-closed), `undefined` — filtr yo'q.
     */
    target_region_ids?: string[];
    /**
     * Registrator doirasi («Filial paketlari»): faqat shu manzil filiallarga
     * kelgan paketlar. Bo'sh massiv — HECH NARSA (fail-closed), `undefined` —
     * filtr yo'q.
     */
    destination_branch_ids?: string[];
  }) {
    const sourceBranchId = String(input?.source_branch_id ?? '').trim();
    const destinationBranchId = String(
      input?.destination_branch_id ?? '',
    ).trim();
    const statusRaw = String(input?.status ?? '')
      .trim()
      .toUpperCase();
    const directionRaw = String(input?.direction ?? '')
      .trim()
      .toUpperCase();
    const periodRaw = String(input?.period ?? '')
      .trim()
      .toLowerCase();
    const dateRaw = String(input?.date ?? '').trim();

    const page = Number(input?.page) > 0 ? Number(input?.page) : 1;
    const limit =
      Number(input?.limit) > 0 ? Math.min(Number(input?.limit), 100) : 20;
    const skip = (page - 1) * limit;

    const qb = this.transferBatchRepo
      .createQueryBuilder('batch')
      .where('batch.isDeleted = :isDeleted', { isDeleted: false });

    if (sourceBranchId) {
      qb.andWhere('batch.source_branch_id = :sourceBranchId', {
        sourceBranchId,
      });
    }

    if (destinationBranchId) {
      qb.andWhere('batch.destination_branch_id = :destinationBranchId', {
        destinationBranchId,
      });
    }
    this.applyDestinationScope(qb, input?.destination_branch_ids);

    /**
     * Paket viloyati: eski paket — `target_region_id`, umumiy filial paketi
     * (`NULL`, 2026-11-14 dan) — ichidagi buyurtmalar viloyati.
     */
    const regionMatchSql = (param: string) => {
      const inItems = this.transferBatchItemRepo
        .createQueryBuilder('regionItem')
        .select('1')
        .innerJoin(
          Order,
          'regionItemOrder',
          'regionItemOrder.id = regionItem.order_id',
        )
        .where('regionItem.batch_id = batch.id')
        .andWhere('regionItem.isDeleted = false')
        .andWhere(`regionItemOrder.region_id IN (:...${param})`);
      return `(batch.target_region_id IN (:...${param}) OR EXISTS (${inItems.getQuery()}))`;
    };

    // Z3pUOxou (N17): maqsad viloyat filtri; buzuq id — 400 (bazaga yetmaydi).
    const targetRegionId = String(input?.target_region_id ?? '').trim();
    if (targetRegionId) {
      if (!/^[0-9]{1,19}$/.test(targetRegionId)) {
        this.badRequest("target_region_id noto'g'ri");
      }
      qb.andWhere(regionMatchSql('targetRegionIds'), {
        targetRegionIds: [targetRegionId],
      });
    }
    // Z3pUOxou: logist doirasi — maqsad viloyat to'plami.
    if (Array.isArray(input?.target_region_ids)) {
      const scopedRegionIds = Array.from(
        new Set(
          input.target_region_ids
            .map((id) => String(id ?? '').trim())
            .filter((id) => /^[0-9]{1,19}$/.test(id)),
        ),
      );
      if (scopedRegionIds.length) {
        qb.andWhere(regionMatchSql('scopedTargetRegionIds'), {
          scopedTargetRegionIds: scopedRegionIds,
        });
      } else {
        qb.andWhere('1 = 0');
      }
    }

    if (statusRaw) {
      if (
        !Object.values(BranchTransferBatchStatus).includes(
          statusRaw as BranchTransferBatchStatus,
        )
      ) {
        this.badRequest(
          `status quyidagilardan biri bo'lishi kerak: ${Object.values(BranchTransferBatchStatus).join(', ')}`,
        );
      }
      qb.andWhere('batch.status = :status', { status: statusRaw });
    }

    if (directionRaw) {
      if (
        !Object.values(BranchTransferDirection).includes(
          directionRaw as BranchTransferDirection,
        )
      ) {
        this.badRequest(
          `direction quyidagilardan biri bo'lishi kerak: ${Object.values(BranchTransferDirection).join(', ')}`,
        );
      }
      qb.andWhere('batch.direction = :direction', { direction: directionRaw });
    }

    const parseDate = (value: string, field: 'date') => {
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        this.badRequest(`${field} sana formati noto'g'ri`);
      }
      return parsed;
    };

    // Kun/davr chegaralari — ISH KUNI (xhiXv3w3, `business-day.ts`; sukut
    // Toshkent 00:00, SqVMuhKo). Ilgari server TZ'idagi setHours va qo'lda
    // +5/-5 soat edi: natija faqat konteyner UTC'da bo'lganda to'g'ri chiqardi.
    // (15N7AHkp) PENDING yig'ishdagi "yangiroq partiya" ham AYNI vaqt
    // oynasidan bo'lishi kerak (sahifa ichidagi eski xulq bilan bir xil).
    let collapseWindowSql: string | null = null;
    if (dateRaw) {
      const parsedDate = parseDate(dateRaw, 'date');
      // `YYYY-MM-DD` — o'sha ish kuni; to'liq ISO — lahza tushgan ish kuni.
      const dayKey = isDayKey(dateRaw.trim())
        ? dateRaw.trim()
        : businessDayKey(parsedDate);
      const dayStart = businessDayStart(dayKey);
      const dayEnd = businessDayEnd(dayKey);
      qb.andWhere('batch.createdAt BETWEEN :dayStart AND :dayEnd', {
        dayStart,
        dayEnd,
      });
      collapseWindowSql = 'newer.createdAt BETWEEN :dayStart AND :dayEnd';
    } else if (periodRaw) {
      const allowedPeriods = new Set(['today', 'week', 'month']);
      if (!allowedPeriods.has(periodRaw)) {
        this.badRequest(
          "period quyidagilardan biri bo'lishi kerak: today, week, month",
        );
      }

      const now = new Date();
      let periodStart = startOfBusinessDay(now);
      let periodEnd = endOfBusinessDay(now);

      if (periodRaw === 'week') {
        periodStart = startOfBusinessWeek(now);
      }

      if (periodRaw === 'month') {
        periodStart = startOfBusinessMonth(now);
        periodEnd = endOfBusinessMonth(now);
      }

      qb.andWhere('batch.createdAt BETWEEN :periodStart AND :periodEnd', {
        periodStart,
        periodEnd,
      });
      collapseWindowSql = 'newer.createdAt BETWEEN :periodStart AND :periodEnd';
    }

    /**
     * (15N7AHkp) PENDING yig'ish SQL'da. Bir xil yo'nalishdagi (manba, manzil,
     * yo'nalish, hudud) bir nechta PENDING partiyadan faqat ENG YANGISI
     * (`createdAt`, teng bo'lsa `id`) qoladi (umumiy filial paketi — hudud
     * `NULL`, bazada bitta yo'nalishga bittadan ortiq bo'lmaydi). Ilgari bu sahifa ichida
     * (xotirada) qilinardi va `meta.total` = sahifadagi qatorlar soni edi:
     * /returns sahifalashi 1-sahifada to'xtardi, /batches tab sonlari ko'pi
     * bilan 1 bo'lardi, keyingi sahifada esa "yig'ilgan" dublikat qayta
     * chiqardi. Endi COUNT ham aynan shu shart bilan — total haqiqiy.
     */
    const shouldCollapsePending =
      !statusRaw || statusRaw === BranchTransferBatchStatus.PENDING;
    if (shouldCollapsePending) {
      const newerPending = this.transferBatchRepo
        .createQueryBuilder('newer')
        .select('1')
        .where('newer.isDeleted = false')
        .andWhere('newer.status = :collapseStatus')
        .andWhere('newer.source_branch_id = batch.source_branch_id')
        .andWhere('newer.destination_branch_id = batch.destination_branch_id')
        .andWhere('newer.direction = batch.direction')
        .andWhere(
          'newer.target_region_id IS NOT DISTINCT FROM batch.target_region_id',
        )
        .andWhere(
          '(newer.createdAt > batch."createdAt" OR (newer.createdAt = batch."createdAt" AND newer.id > batch.id))',
        );
      if (collapseWindowSql) {
        newerPending.andWhere(collapseWindowSql);
      }
      qb.andWhere(
        `NOT (batch.status = :collapseStatus AND EXISTS (${newerPending.getQuery()}))`,
        { collapseStatus: BranchTransferBatchStatus.PENDING },
      );
    }

    const [rows, total] = await qb
      .orderBy('batch.createdAt', 'DESC')
      .addOrderBy('batch.id', 'DESC')
      .skip(skip)
      .take(limit)
      .getManyAndCount();

    const batchIds = rows.map((row) => String(row.id));
    const items = batchIds.length
      ? await this.transferBatchItemRepo.find({
          where: { batch_id: In(batchIds), isDeleted: false },
          order: { createdAt: 'ASC' },
        })
      : [];

    const itemsByBatch = new Map<string, BranchTransferBatchItem[]>();
    for (const item of items) {
      const key = String(item.batch_id);
      const list = itemsByBatch.get(key) ?? [];
      list.push(item);
      itemsByBatch.set(key, list);
    }

    const regionIdsByBatch = await this.regionIdsByBatch(batchIds);
    const mappedRows = rows.map((batch) => {
      const region_ids = this.regionIdsOf(batch, regionIdsByBatch);
      const mappedItems = (itemsByBatch.get(String(batch.id)) ?? []).map(
        (item) => ({
          id: item.id,
          order_id: item.order_id,
          snapshot_price: item.snapshot_price,
          snapshot_market_id: item.snapshot_market_id,
          sent_at: item.sent_at,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        }),
      );

      if (batch.status !== BranchTransferBatchStatus.PENDING) {
        return {
          ...batch,
          region_ids,
          items: mappedItems,
        };
      }

      const remainingItems = mappedItems.filter((item) => !item.sent_at);
      const remainingCount = remainingItems.length;
      const remainingTotalPrice = remainingItems.reduce(
        (sum, item) => sum + Number(item.snapshot_price ?? 0),
        0,
      );

      return {
        ...batch,
        region_ids,
        order_count: remainingCount,
        total_price: remainingTotalPrice,
        items: remainingItems,
      };
    });

    return successRes(
      {
        items: mappedRows,
        meta: {
          page,
          limit,
          // (15N7AHkp) yig'ish SQL'da — COUNT haqiqiy jami.
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      },
      200,
      'Transfer batches found',
    );
  }

  /**
   * Manzil filial doirasi (registrator «Filial paketlari»): `undefined` — filtr
   * yo'q; massiv — faqat shu filiallarga kelgan paketlar, bo'sh/buzuq id'lar
   * qolmasa — hech narsa (fail-closed).
   */
  private applyDestinationScope(
    qb: SelectQueryBuilder<BranchTransferBatch>,
    destinationBranchIds: string[] | undefined,
  ) {
    if (!Array.isArray(destinationBranchIds)) {
      return;
    }
    const ids = Array.from(
      new Set(
        destinationBranchIds
          .map((id) => String(id ?? '').trim())
          .filter((id) => /^[0-9]{1,19}$/.test(id)),
      ),
    );
    if (ids.length) {
      qb.andWhere('batch.destination_branch_id IN (:...scopedDestinationIds)', {
        scopedDestinationIds: ids,
      });
    } else {
      qb.andWhere('1 = 0');
    }
  }

  async findBranchesWithSentTransferBatches(input?: {
    direction?: string;
    side?: string;
    /** Registrator doirasi — `applyDestinationScope` bilan bir xil qoida. */
    destination_branch_ids?: string[];
  }) {
    const directionRaw = String(input?.direction ?? '')
      .trim()
      .toUpperCase();
    const sideRaw = String(input?.side ?? 'source')
      .trim()
      .toLowerCase();
    const side: 'source' | 'destination' =
      sideRaw === 'destination' ? 'destination' : 'source';
    const column =
      side === 'destination' ? 'destination_branch_id' : 'source_branch_id';

    if (directionRaw) {
      if (
        !Object.values(BranchTransferDirection).includes(
          directionRaw as BranchTransferDirection,
        )
      ) {
        this.badRequest(
          `direction quyidagilardan biri bo'lishi kerak: ${Object.values(BranchTransferDirection).join(', ')}`,
        );
      }
    }

    const qb = this.transferBatchRepo
      .createQueryBuilder('batch')
      .select(`batch.${column}`, 'branch_id')
      .addSelect('COUNT(*)::int', 'sent_batches_count')
      .addSelect(
        'COALESCE(SUM(batch.total_price), 0)::bigint',
        'sent_total_price',
      )
      .where('batch.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('batch.status = :status', {
        status: BranchTransferBatchStatus.SENT,
      })
      .andWhere(`batch.${column} IS NOT NULL`);

    if (directionRaw) {
      qb.andWhere('batch.direction = :direction', { direction: directionRaw });
    }
    this.applyDestinationScope(qb, input?.destination_branch_ids);

    const rows = await qb
      .groupBy(`batch.${column}`)
      .orderBy(`batch.${column}`, 'ASC')
      .getRawMany<{
        branch_id: string;
        sent_batches_count: string | number;
        sent_total_price: string | number;
      }>();

    const items = rows
      .map((row) => ({
        branch_id: String(row?.branch_id ?? '').trim(),
        sent_batches_count: Number(row?.sent_batches_count ?? 0),
        sent_total_price: Number(row?.sent_total_price ?? 0),
      }))
      .filter((row) => Boolean(row.branch_id));

    return successRes(
      {
        side,
        direction: directionRaw || undefined,
        items,
      },
      200,
      'Branches with sent transfer batches found',
    );
  }

  async findRemainingBranchTransferBatchItems(batchId: string) {
    const id = String(batchId ?? '').trim();
    if (!id) {
      this.badRequest('batch_id majburiy');
    }

    const batch = await this.transferBatchRepo.findOne({
      where: { id, isDeleted: false },
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    const items = await this.transferBatchItemRepo.find({
      where: { batch_id: id, isDeleted: false },
      order: { createdAt: 'ASC' },
    });

    const remainingItems = items.filter((item) => !item.sent_at);
    const regionIds = await this.regionIdsByBatch([id]);
    const qrTokens = await this.qrTokensByOrderId(
      remainingItems.map((item) => String(item.order_id)),
    );
    return successRes(
      {
        ...batch,
        region_ids: this.regionIdsOf(batch, regionIds),
        items: remainingItems.map((item) => ({
          id: item.id,
          order_id: item.order_id,
          qr_code_token: qrTokens.get(String(item.order_id)) ?? null,
          snapshot_price: item.snapshot_price,
          snapshot_market_id: item.snapshot_market_id,
          sent_at: item.sent_at,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        })),
      },
      200,
      'Remaining transfer batch items found',
    );
  }

  async findBranchTransferBatchByQrToken(token: string) {
    const normalizedToken = String(token ?? '').trim();
    if (!normalizedToken) {
      this.badRequest('token majburiy');
    }

    const batch = await this.transferBatchRepo.findOne({
      where: { qr_code_token: normalizedToken, isDeleted: false },
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    const items = await this.transferBatchItemRepo.find({
      where: { batch_id: String(batch.id), isDeleted: false },
      order: { createdAt: 'ASC' },
    });
    const regionIds = await this.regionIdsByBatch([String(batch.id)]);

    return successRes(
      {
        ...batch,
        region_ids: this.regionIdsOf(batch, regionIds),
        items: items.map((item) => ({
          id: item.id,
          order_id: item.order_id,
          snapshot_price: item.snapshot_price,
          snapshot_market_id: item.snapshot_market_id,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        })),
      },
      200,
      'Transfer batch found',
    );
  }

  async sendBranchTransferBatch(input: {
    batch_id?: string;
    order_ids?: string[];
    orderIds?: string[];
    vehicle_plate?: string;
    driver_name?: string;
    driver_phone?: string;
    requester_id?: string;
    requester_name?: string;
    requester_roles?: string[];
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    const vehiclePlate = String(input?.vehicle_plate ?? '').trim();
    const driverName = String(input?.driver_name ?? '').trim();
    const driverPhone = String(input?.driver_phone ?? '').trim();

    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const orderIds = Array.from(
      new Set(
        (input?.orderIds ?? input?.order_ids ?? [])
          .map((id) => String(id ?? '').trim())
          .filter(Boolean),
      ),
    );
    if (!orderIds.length) {
      this.badRequest('orderIds majburiy');
    }

    if (!vehiclePlate || !driverName || !driverPhone) {
      this.badRequest("Avtomobil ma'lumotlari majburiy");
    }
    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requesterRole = this.custody.toTrackingRole(input?.requester_roles);

    const batch = await this.transferBatchRepo.findOne({
      where: { id: batchId, isDeleted: false },
    });
    if (!batch) {
      this.notFound('Paket topilmadi');
    }

    if (batch.status === BranchTransferBatchStatus.CANCELLED) {
      this.badRequest("Bekor qilingan paketni jo'natib bo'lmaydi");
    }
    if (batch.status === BranchTransferBatchStatus.RECEIVED) {
      this.badRequest("Qabul qilingan paketni qayta jo'natib bo'lmaydi");
    }
    if (
      ![
        BranchTransferBatchStatus.PENDING,
        BranchTransferBatchStatus.SENT,
      ].includes(batch.status)
    ) {
      this.badRequest(
        `Paketni jo'natib bo'lmaydi. Current status: ${batch.status}`,
      );
    }

    const batchItems = await this.transferBatchItemRepo.find({
      where: { batch_id: batchId, isDeleted: false },
    });
    const itemByOrderId = new Map(
      batchItems.map((item) => [String(item.order_id), item]),
    );
    const selectedItems = orderIds
      .map((orderId) => itemByOrderId.get(orderId))
      .filter((item): item is BranchTransferBatchItem => Boolean(item));

    if (selectedItems.length !== orderIds.length) {
      this.badRequest("Tanlangan buyurtmalarning bir qismi bu paketda yo'q");
    }

    const now = new Date();
    const toMark = selectedItems.filter((item) => !item.sent_at);
    if (!toMark.length) {
      this.badRequest("Tanlangan orderlar allaqachon jo'natilgan");
    }
    toMark.forEach((item) => {
      item.sent_at = now;
    });
    await this.transferBatchItemRepo.save(toMark);

    const toMarkOrderIds = toMark.map((item) => String(item.order_id));
    const priorOrders = await this.orderRepo.find({
      where: { id: In(toMarkOrderIds), isDeleted: false },
      select: ['id', 'status'],
    });
    const priorById = new Map(
      priorOrders.map((order) => [String(order.id), order.status]),
    );

    const refreshedItems = await this.transferBatchItemRepo.find({
      where: { batch_id: batchId, isDeleted: false },
    });
    const allSent =
      refreshedItems.length > 0 &&
      refreshedItems.every((item) => Boolean(item.sent_at));

    let sentBatch = batch;
    if (!allSent) {
      const sentTotalPrice = toMark.reduce(
        (sum, item) => sum + Number(item.snapshot_price ?? 0),
        0,
      );
      const sentQrToken = await this.generateTransferQrToken(
        this.transferBatchRepo,
        batch.direction,
      );
      sentBatch = await this.transferBatchRepo.save(
        this.transferBatchRepo.create({
          qr_code_token: sentQrToken,
          request_key: `split_send_${batchId}_${Date.now()}_${randomBytes(4).toString('hex')}`,
          source_branch_id: batch.source_branch_id,
          destination_branch_id: batch.destination_branch_id,
          direction: batch.direction,
          target_region_id: batch.target_region_id,
          status: BranchTransferBatchStatus.SENT,
          order_count: toMark.length,
          total_price: sentTotalPrice,
          vehicle_plate: vehiclePlate,
          driver_name: driverName,
          driver_phone: driverPhone,
          sent_at: now,
          received_at: null,
          cancelled_at: null,
        }),
      );

      await this.transferBatchItemRepo
        .createQueryBuilder()
        .update(BranchTransferBatchItem)
        .set({ batch_id: String(sentBatch.id) })
        .where('batch_id = :batchId', { batchId })
        .andWhere('order_id IN (:...orderIds)', { orderIds: toMarkOrderIds })
        .andWhere('"is_deleted" = false')
        .execute();

      const remainingItems = refreshedItems.filter((item) => !item.sent_at);
      batch.status = BranchTransferBatchStatus.PENDING;
      batch.sent_at = null;
      batch.order_count = remainingItems.length;
      batch.total_price = remainingItems.reduce(
        (sum, item) => sum + Number(item.snapshot_price ?? 0),
        0,
      );
      batch.vehicle_plate = null;
      batch.driver_name = null;
      batch.driver_phone = null;
      await this.transferBatchRepo.save(batch);
    } else {
      batch.status = BranchTransferBatchStatus.SENT;
      batch.sent_at = now;
      batch.vehicle_plate = vehiclePlate;
      batch.driver_name = driverName;
      batch.driver_phone = driverPhone;
      sentBatch = await this.transferBatchRepo.save(batch);
    }

    const sentBatchId = String(sentBatch.id);
    if (toMarkOrderIds.length) {
      await this.orderRepo
        .createQueryBuilder()
        .update(Order)
        .set(
          batch.direction === BranchTransferDirection.FORWARD
            ? {
                current_batch_id: sentBatchId,
                status: Order_status.ON_THE_ROAD,
              }
            : { current_batch_id: sentBatchId },
        )
        .where('id IN (:...orderIds)', { orderIds: toMarkOrderIds })
        .andWhere('"current_batch_id" = :batchId', { batchId })
        .andWhere('"is_deleted" = false')
        .execute();
    }

    if (
      batch.direction === BranchTransferDirection.FORWARD &&
      toMarkOrderIds.length
    ) {
      for (const orderId of toMarkOrderIds) {
        const fromStatus = priorById.get(orderId);
        if (!fromStatus || fromStatus === Order_status.ON_THE_ROAD) {
          continue;
        }
        await this.custody.createTrackingEvent({
          order_id: orderId,
          from_status: fromStatus,
          to_status: Order_status.ON_THE_ROAD,
          changed_by: requesterId,
          changed_by_role: requesterRole,
          action: 'branch_batch_sent',
          description: `Pochta #${sentBatchId} filialdan jo'natildi`,
          note: `Batch #${sentBatchId} jo'natildi`,
        });
      }
    }

    /**
     * T1 K3 — holat xom UPDATE bilan o'zgardi (`updateFull` chetlab
     * o'tiladi), shu bois hamkor webhooki shu yerda: allaqachon yo'lda
     * bo'lganlar (takroriy jo'natish) chiqarib tashlanadi. Kutilmaydi.
     */
    if (
      batch.direction === BranchTransferDirection.FORWARD &&
      toMarkOrderIds.length &&
      this.lifecycle
    ) {
      void this.lifecycle.notifyPartnerStatusChanged(
        toMarkOrderIds.filter(
          (orderId) => priorById.get(orderId) !== Order_status.ON_THE_ROAD,
        ),
        'on_the_road',
        priorById,
        Order_status.ON_THE_ROAD,
      );
    }

    const actor =
      String(input?.requester_name ?? '').trim() ||
      String(input?.requester_id ?? '').trim() ||
      'unknown';
    await this.transferBatchHistoryRepo.save(
      this.transferBatchHistoryRepo.create({
        batch_id: sentBatchId,
        user_id: String(input?.requester_id ?? '').trim() || '0',
        action: BranchTransferBatchAction.SENT,
        notes: `Operator ${actor} paketni jo'natdi. Avtomobil: ${vehiclePlate}`,
      }),
    );

    await this.activityLog.log({
      entity_type: 'BranchTransferBatch',
      entity_id: sentBatchId,
      action: ActivityAction.STATUS_CHANGE,
      new_value: { status: sentBatch.status },
      ...this.custody.auditActor({
        id: String(input?.requester_id ?? '').trim(),
      }),
      metadata: {
        batch_id: sentBatchId,
        source_batch_id: batchId,
        order_count: toMark.length,
        order_ids: orderIds.slice(0, 20),
      },
    });

    return successRes(sentBatch, 200, 'Transfer batch sent');
  }

  async receiveBranchTransferBatch(input: {
    batch_id?: string;
    requester_id?: string;
    requester_name?: string;
    requester_roles?: string[];
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requesterName =
      String(input?.requester_name ?? '').trim() || requesterId || 'unknown';
    const requesterRole = this.custody.toTrackingRole(input?.requester_roles);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchItemRepo = queryRunner.manager.getRepository(
        BranchTransferBatchItem,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);
      const historyRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );

      const batch = await batchRepo.findOne({
        where: { id: batchId, isDeleted: false },
      });
      if (!batch) {
        this.notFound('Paket topilmadi');
      }

      if (batch.status === BranchTransferBatchStatus.RECEIVED) {
        this.badRequest('Bu paket allaqachon qabul qilingan');
      }
      if (batch.status === BranchTransferBatchStatus.PENDING) {
        this.badRequest("Hali jo'natilmagan paketni qabul qilib bo'lmaydi");
      }
      if (batch.status === BranchTransferBatchStatus.CANCELLED) {
        this.badRequest("Bekor qilingan paketni qabul qilib bo'lmaydi");
      }
      if (batch.status !== BranchTransferBatchStatus.SENT) {
        this.badRequest(
          `Paketni qabul qilib bo'lmaydi. Current status: ${String(batch.status)}`,
        );
      }

      const items = await batchItemRepo.find({
        where: { batch_id: String(batch.id), isDeleted: false },
      });

      const orderIds = items.map((item) => String(item.order_id));

      batch.status = BranchTransferBatchStatus.RECEIVED;
      batch.received_at = new Date();
      batch.received_by_user_id = requesterId;
      const savedBatch = await batchRepo.save(batch);

      if (orderIds.length) {
        const destinationBranchId = String(batch.destination_branch_id);
        const handoverAt = new Date();

        // Capture prior status/holder BEFORE overwriting, so tracking + custody
        // reflect the real previous state. (Audit I9 — the whole-batch receive
        // used to set only branch_id, leaving holder_branch_id stale at the
        // source and writing no custody event, which mis-scoped bulk assign.)
        const orders = await orderRepo.find({
          where: { id: In(orderIds), isDeleted: false },
          select: [
            'id',
            'region_id',
            'status',
            'holder_type',
            'holder_branch_id',
            'holder_courier_id',
          ],
        });

        await orderRepo
          .createQueryBuilder()
          .update(Order)
          .set({
            current_batch_id: null,
            branch_id: destinationBranchId,
            // Custody moves to the receiving branch (mirror of the per-order
            // receive path) — the goods physically arrived here.
            holder_type: OrderHolderType.BRANCH,
            holder_branch_id: destinationBranchId,
            holder_courier_id: null,
            last_handover_at: handoverAt,
            last_handover_by: requesterId,
          })
          .where('id IN (:...orderIds)', { orderIds })
          .andWhere('"is_deleted" = false')
          .execute();

        // Umumiy filial paketi (`target_region_id = NULL`, 2026-11-14 dan) —
        // tranzit yo'q, hammasi shu filialda qabul qilinadi. Eski viloyatli
        // paket — avvalgidek: boshqa viloyatniki tranzit (NEW).
        const batchRegionId = String(batch.target_region_id ?? '').trim();
        const isTransitOrder = (order: Order) =>
          Boolean(batchRegionId) &&
          String(order.region_id ?? '').trim() !== batchRegionId;
        const localOrderIds = orders
          .filter((order) => !isTransitOrder(order))
          .map((order) => String(order.id));
        const transitOrderIds = orders
          .filter((order) => isTransitOrder(order))
          .map((order) => String(order.id));

        if (localOrderIds.length) {
          await orderRepo
            .createQueryBuilder()
            .update(Order)
            .set({ status: Order_status.RECEIVED })
            .where('id IN (:...localOrderIds)', { localOrderIds })
            .andWhere('"is_deleted" = false')
            .execute();
        }

        if (transitOrderIds.length) {
          await orderRepo
            .createQueryBuilder()
            .update(Order)
            .set({ status: Order_status.NEW })
            .where('id IN (:...transitOrderIds)', { transitOrderIds })
            .andWhere('"is_deleted" = false')
            .execute();
        }

        const ordersById = new Map(
          orders.map((order) => [String(order.id), order]),
        );
        for (const localOrderId of localOrderIds) {
          const order = ordersById.get(String(localOrderId));
          const fromStatus = order?.status;
          if (!fromStatus) continue;
          if (fromStatus !== Order_status.RECEIVED) {
            await this.custody.createTrackingEvent(
              {
                order_id: String(localOrderId),
                from_status: fromStatus,
                to_status: Order_status.RECEIVED,
                changed_by: requesterId,
                changed_by_role: requesterRole,
                action: 'branch_batch_received',
                description: `Pochta #${batchId} filial tomonidan qabul qilindi`,
                note: `Batch #${batchId} qabul qilindi`,
              },
              trackingRepo,
            );
          }
        }

        for (const transitOrderId of transitOrderIds) {
          const order = ordersById.get(String(transitOrderId));
          const fromStatus = order?.status;
          if (!fromStatus) continue;
          if (fromStatus !== Order_status.NEW) {
            await this.custody.createTrackingEvent(
              {
                order_id: String(transitOrderId),
                from_status: fromStatus,
                to_status: Order_status.NEW,
                changed_by: requesterId,
                changed_by_role: requesterRole,
                action: 'branch_batch_requeued',
                description: `Pochta #${batchId} tranzit uchun qayta navbatga qo'yildi`,
                note: `Batch #${batchId} tranzit uchun qayta navbatga qo'yildi`,
              },
              trackingRepo,
            );
          }
        }

        // Custody handover into the receiving branch for ALL received orders
        // (local + transit — transit orders are physically here until re-sent).
        for (const order of orders) {
          const fromHolderType = order.holder_type ?? null;
          const fromBranchId = order.holder_branch_id ?? null;
          const fromCourierId = order.holder_courier_id ?? null;
          const custodyChanged =
            fromHolderType !== OrderHolderType.BRANCH ||
            String(fromBranchId ?? '') !== destinationBranchId ||
            Boolean(fromCourierId);
          if (custodyChanged) {
            await this.custody.createCustodyEvent(
              {
                order_id: String(order.id),
                from_holder_type: fromHolderType,
                to_holder_type: OrderHolderType.BRANCH,
                from_branch_id: fromBranchId,
                to_branch_id: destinationBranchId,
                from_courier_id: fromCourierId,
                to_courier_id: null,
                changed_by: requesterId,
                changed_by_role: requesterRole,
                note: `Batch #${batchId} dan filialga qabul qilindi`,
              },
              custodyRepo,
            );
          }
        }

        // VkKDSNNn: HQ'ga qaytish partiyasi — Markaziy ombor buyurtmalari
        // (yangi holat bilan) Markaziy omborga qaytadi va yopiladi; shu
        // tranzaksiyada (outbox). Viloyat ombori buyurtmasi — tegilmaydi.
        // Sotilgan/yopilgan buyurtma QB'dan OLDINGI holat bo'yicha ajratiladi
        // (yuqoridagi QB hammasini RECEIVED/NEW ga yozdi).
        if (batch.direction === BranchTransferDirection.RETURN) {
          await this.orderWarehouse?.onReturnBatchReceived(
            {
              orderIds: orders.map((order) => String(order.id)),
              destinationBranchId,
              priorStatusById: new Map(
                orders.map((order) => [String(order.id), order.status]),
              ),
              requester: {
                id: String(input?.requester_id ?? '').trim() || null,
                roles: input?.requester_roles ?? [],
              },
            },
            queryRunner.manager,
          );
        }
      }

      await historyRepo.save(
        historyRepo.create({
          batch_id: batchId,
          user_id: requesterId,
          action: BranchTransferBatchAction.RECEIVED,
          notes: `Xodim ${requesterName} paketni qabul qildi`,
        }),
      );

      await queryRunner.commitTransaction();
      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: batchId,
        action: ActivityAction.STATUS_CHANGE,
        new_value: { status: BranchTransferBatchStatus.RECEIVED },
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          batch_id: batchId,
          order_count: orderIds.length,
          order_ids: orderIds.slice(0, 20),
        },
      });
      return successRes(savedBatch, 200, 'Transfer batch received');
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async receiveBranchTransferBatchOrders(input: {
    batch_id?: string;
    order_ids?: string[];
    requester_id?: string;
    requester_name?: string;
    requester_roles?: string[];
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const orderIds = Array.isArray(input?.order_ids)
      ? input.order_ids
          .map((value) => String(value ?? '').trim())
          .filter(Boolean)
      : [];
    if (!orderIds.length) {
      this.badRequest("order_ids bo'sh bo'lmasligi kerak");
    }
    const uniqueOrderIds = [...new Set(orderIds)];

    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requesterName =
      String(input?.requester_name ?? '').trim() || requesterId || 'unknown';
    const requesterRole = this.custody.toTrackingRole(input?.requester_roles);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    let remainingOrderIdsForRequeue: string[] = [];
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchItemRepo = queryRunner.manager.getRepository(
        BranchTransferBatchItem,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);
      const historyRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );

      const batch = await batchRepo.findOne({
        where: { id: batchId, isDeleted: false },
      });
      if (!batch) {
        this.notFound('Paket topilmadi');
      }

      if (batch.status === BranchTransferBatchStatus.RECEIVED) {
        this.badRequest('Bu paket allaqachon qabul qilingan');
      }
      if (batch.status === BranchTransferBatchStatus.PENDING) {
        this.badRequest("Hali jo'natilmagan paketdan qabul qilib bo'lmaydi");
      }
      if (batch.status === BranchTransferBatchStatus.CANCELLED) {
        this.badRequest("Bekor qilingan paketdan qabul qilib bo'lmaydi");
      }
      if (batch.status !== BranchTransferBatchStatus.SENT) {
        this.badRequest(
          `Paketdan qabul qilib bo'lmaydi. Current status: ${String(batch.status)}`,
        );
      }

      const selectedItems = await batchItemRepo.find({
        where: {
          batch_id: batchId,
          isDeleted: false,
          order_id: In(uniqueOrderIds),
        },
      });
      if (!selectedItems.length) {
        this.badRequest('Berilgan orderlar bu batch ichida topilmadi');
      }

      const selectedOrderIds = selectedItems.map((item) =>
        String(item.order_id),
      );
      const missingOrderIds = uniqueOrderIds.filter(
        (id) => !selectedOrderIds.includes(id),
      );
      if (missingOrderIds.length) {
        this.badRequest(
          `Quyidagi orderlar batch ichida yo'q: ${missingOrderIds.join(', ')}`,
        );
      }

      const notSentOrderIds = selectedItems
        .filter((item) => !item.sent_at)
        .map((item) => String(item.order_id));
      if (notSentOrderIds.length) {
        this.badRequest(
          `Quyidagi orderlar hali jo'natilmagan: ${notSentOrderIds.join(', ')}`,
        );
      }

      // Capture prior status + custody BEFORE overwriting, so tracking and
      // custody events reflect the real previous state. (Previously this was
      // read AFTER the update, so from_status was always RECEIVED and no
      // tracking event was ever written.)
      const priorOrders = await orderRepo.find({
        where: { id: In(selectedOrderIds), isDeleted: false },
        select: [
          'id',
          'status',
          'holder_type',
          'holder_branch_id',
          'holder_courier_id',
        ],
      });
      const priorById = new Map(
        priorOrders.map((order) => [String(order.id), order]),
      );

      const destinationBranchId = String(batch.destination_branch_id);
      const handoverAt = new Date();

      await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({
          current_batch_id: null,
          branch_id: destinationBranchId,
          status: Order_status.RECEIVED,
          // Custody now sits with the receiving branch — the goods physically
          // arrived. Keeps the holder model in sync with the batch movement.
          holder_type: OrderHolderType.BRANCH,
          holder_branch_id: destinationBranchId,
          holder_courier_id: null,
          last_handover_at: handoverAt,
          last_handover_by: requesterId,
        })
        .where('id IN (:...orderIds)', { orderIds: selectedOrderIds })
        .andWhere('"is_deleted" = false')
        .execute();

      for (const selectedOrderId of selectedOrderIds) {
        const prior = priorById.get(String(selectedOrderId));
        const fromStatus = prior?.status;
        if (fromStatus && fromStatus !== Order_status.RECEIVED) {
          await this.custody.createTrackingEvent(
            {
              order_id: String(selectedOrderId),
              from_status: fromStatus,
              to_status: Order_status.RECEIVED,
              changed_by: requesterId,
              changed_by_role: requesterRole,
              action: 'branch_batch_received',
              description: `Pochta #${batchId} dan tanlangan buyurtma qabul qilindi`,
              note: `Batch #${batchId} dan qabul qilindi`,
            },
            trackingRepo,
          );
        }

        // Record the custody handover into the receiving branch.
        const fromHolderType = prior?.holder_type ?? null;
        const fromBranchId = prior?.holder_branch_id ?? null;
        const fromCourierId = prior?.holder_courier_id ?? null;
        const custodyChanged =
          fromHolderType !== OrderHolderType.BRANCH ||
          String(fromBranchId ?? '') !== destinationBranchId ||
          Boolean(fromCourierId);
        if (custodyChanged) {
          await this.custody.createCustodyEvent(
            {
              order_id: String(selectedOrderId),
              from_holder_type: fromHolderType,
              to_holder_type: OrderHolderType.BRANCH,
              from_branch_id: fromBranchId,
              to_branch_id: destinationBranchId,
              from_courier_id: fromCourierId,
              to_courier_id: null,
              changed_by: requesterId,
              changed_by_role: requesterRole,
              note: `Batch #${batchId} dan filialga qabul qilindi`,
            },
            custodyRepo,
          );
        }
      }

      // VkKDSNNn: HQ'ga qaytish partiyasidan tanlab qabul — Markaziy ombor
      // buyurtmalari Markaziy omborga qaytadi (shu tranzaksiyada). Sotilgan/
      // yopilgan — QB'dan OLDINGI holat bo'yicha ajratiladi (`priorOrders`).
      if (batch.direction === BranchTransferDirection.RETURN) {
        await this.orderWarehouse?.onReturnBatchReceived(
          {
            orderIds: selectedOrderIds,
            destinationBranchId,
            priorStatusById: new Map(
              priorOrders.map((order) => [String(order.id), order.status]),
            ),
            requester: {
              id: String(input?.requester_id ?? '').trim() || null,
              roles: input?.requester_roles ?? [],
            },
          },
          queryRunner.manager,
        );
      }

      await batchItemRepo
        .createQueryBuilder()
        .update(BranchTransferBatchItem)
        .set({ isDeleted: true })
        .where('batch_id = :batchId', { batchId })
        .andWhere('order_id IN (:...orderIds)', { orderIds: selectedOrderIds })
        .andWhere('"is_deleted" = false')
        .execute();

      const remainingItems = await batchItemRepo.find({
        where: { batch_id: batchId, isDeleted: false },
      });

      if (remainingItems.length) {
        const remainingOrderIds = remainingItems.map((item) =>
          String(item.order_id),
        );
        const remainingPriorOrders =
          batch.direction === BranchTransferDirection.FORWARD
            ? await orderRepo.find({
                where: { id: In(remainingOrderIds), isDeleted: false },
                select: ['id', 'status'],
              })
            : [];

        // FORWARD: un-received orders go back to NEW so they re-enter the
        // assignable pool. RETURN: returning orders must NOT be reset to NEW
        // (that would drop them into the new-orders flow and reverse their
        // direction) — only detach them from the batch and keep their status.
        const remainingUpdate: {
          current_batch_id: null;
          status?: Order_status;
        } =
          batch.direction === BranchTransferDirection.RETURN
            ? { current_batch_id: null }
            : { current_batch_id: null, status: Order_status.NEW };

        await orderRepo
          .createQueryBuilder()
          .update(Order)
          .set(remainingUpdate)
          .where('id IN (:...orderIds)', { orderIds: remainingOrderIds })
          .andWhere('"is_deleted" = false')
          .execute();

        for (const remainingOrder of remainingPriorOrders) {
          if (remainingOrder.status === Order_status.NEW) continue;
          await this.custody.createTrackingEvent(
            {
              order_id: String(remainingOrder.id),
              from_status: remainingOrder.status,
              to_status: Order_status.NEW,
              changed_by: requesterId,
              changed_by_role: requesterRole,
              action: 'branch_batch_requeued',
              description: `Pochta #${batchId} qisman qabul qilindi, buyurtma jo'natuvchiga qaytarildi`,
              note: `Batch #${batchId} qisman qabul qilindi, order qayta navbatga qo'yildi`,
            },
            trackingRepo,
          );
        }

        await batchItemRepo
          .createQueryBuilder()
          .update(BranchTransferBatchItem)
          .set({ isDeleted: true })
          .where('batch_id = :batchId', { batchId })
          .andWhere('order_id IN (:...orderIds)', {
            orderIds: remainingOrderIds,
          })
          .andWhere('"is_deleted" = false')
          .execute();

        remainingOrderIdsForRequeue = remainingOrderIds;
      }

      batch.order_count = selectedItems.length;
      batch.total_price = selectedItems.reduce(
        (acc, item) => acc + Number(item.snapshot_price ?? 0),
        0,
      );
      batch.status = BranchTransferBatchStatus.RECEIVED;
      batch.received_at = new Date();
      batch.received_by_user_id = requesterId;

      const savedBatch = await batchRepo.save(batch);

      await historyRepo.save(
        historyRepo.create({
          batch_id: batchId,
          user_id: requesterId,
          action: BranchTransferBatchAction.RECEIVED,
          notes:
            remainingOrderIdsForRequeue.length > 0
              ? `Xodim ${requesterName} batchdan ${selectedOrderIds.length} ta order qabul qildi, ${remainingOrderIdsForRequeue.length} ta order qayta batchlandi`
              : `Xodim ${requesterName} batchdan ${selectedOrderIds.length} ta order qabul qildi`,
        }),
      );

      await queryRunner.commitTransaction();

      // Qabul allaqachon COMMIT qilingan: qayta batchlash xatosi (masalan,
      // return paketi ushlovchi tekshiruvi — 400) qabulni xato qilib
      // ko'rsatmasin. Qolgan buyurtmalar paketdan ajratilgan holda qoladi —
      // ro'yxati paket tarixi va activity log'ga yoziladi.
      let requeueFailedOrderIds: string[] = [];
      if (remainingOrderIdsForRequeue.length > 0) {
        try {
          // Re-batch the un-received orders preserving the original direction —
          // returns stay returns, forwards stay forwards.
          if (batch.direction === BranchTransferDirection.RETURN) {
            await this.createBranchReturnBatches({
              source_branch_id: String(batch.source_branch_id),
              order_ids: remainingOrderIdsForRequeue,
              request_key: `rtn_from_partial_receive_${batchId}_${Date.now()}`,
              requester_id: requesterId,
            });
          } else {
            await this.createBranchTransferBatches({
              source_branch_id: String(batch.source_branch_id),
              destination_branch_id: String(batch.destination_branch_id),
              direction: BranchTransferDirection.FORWARD,
              order_ids: remainingOrderIdsForRequeue,
              request_key: `fwd_from_partial_receive_${batchId}_${Date.now()}`,
              requester_id: requesterId,
            });
          }
        } catch (requeueError) {
          requeueFailedOrderIds = remainingOrderIdsForRequeue;
          // RpcException ham `message` ni xato obyektidan oladi.
          this.logger.warn(
            `Batch #${batchId}: qabul qilinmagan buyurtmalar qayta batchlanmadi (${requeueFailedOrderIds.join(', ')}) — ${
              requeueError instanceof Error
                ? requeueError.message
                : String(requeueError)
            }`,
          );
          try {
            await this.transferBatchHistoryRepo.save(
              this.transferBatchHistoryRepo.create({
                batch_id: batchId,
                user_id: requesterId,
                action: BranchTransferBatchAction.RECEIVED,
                notes: `Qabul qilinmagan ${requeueFailedOrderIds.length} ta order qayta batchlanmadi (paketsiz qoldi): ${requeueFailedOrderIds.join(', ')}`,
              }),
            );
          } catch (historyError) {
            this.logger.warn(
              `Batch #${batchId}: qayta batchlash xatosi tarixga yozilmadi — ${
                historyError instanceof Error
                  ? historyError.message
                  : String(historyError)
              }`,
            );
          }
        }
      }

      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: batchId,
        action: ActivityAction.STATUS_CHANGE,
        new_value: { status: BranchTransferBatchStatus.RECEIVED },
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          batch_id: batchId,
          order_count: selectedOrderIds.length,
          order_ids: selectedOrderIds.slice(0, 20),
          requeued_count:
            remainingOrderIdsForRequeue.length - requeueFailedOrderIds.length,
          ...(requeueFailedOrderIds.length
            ? { requeue_failed_order_ids: requeueFailedOrderIds.slice(0, 20) }
            : {}),
        },
      });

      return successRes(
        savedBatch,
        200,
        'Selected transfer batch orders received',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  /**
   * P1b — BITTA buyurtmani skan orqali filialga qabul qilish (inkremental).
   *
   * NEGA ALOHIDA METOD. `receiveBranchTransferBatchOrders` (yuqorida) —
   * "tanlanganlarni qabul qil, QOLGANINI qaytarib yubor, paketni YOP" semantikasi.
   * Kuryer bitta buyurtmani skan qilganda bu FALOKAT bo'lardi: paketdagi qolgan
   * hamma buyurtma `NEW`ga qaytib, qayta batchlanib ketardi. Shu bois bu metod
   * INKREMENTAL: faqat bitta buyurtmani qabul qiladi va paket ochiq qoladi;
   * paket faqat OXIRGI element qabul qilinganda yopiladi.
   *
   * NEGA `current_batch_id`GA TAYANADI, STATUSGA EMAS. `ON_THE_ROAD` Elchi'da
   * IKKI MA'NOLI: (a) filiallar orasida yo'lda (holder=HQ, courier_id=null) va
   * (b) kuryer qo'lida. Statusdan kelib chiqib qaror qilish umumiy guardni
   * bo'shatib yuborardi. `current_batch_id` esa bir ma'noli: buyurtma aynan shu
   * paket ichida yo'lda.
   *
   * SAQLANISHI SHART GUARDLAR — bu metodning butun xavfsizlik hikoyasi:
   *   - paket `SENT` (PENDING = hali HQ'dan chiqmagan → posilka jismonan yo'q);
   *   - paket manzili = kuryer filiali (boshqa filial posilkasini tortib olmasin);
   *   - yo'nalish `FORWARD` (qaytarish paketi bu yo'l bilan qabul qilinmasin);
   *   - element paketda va `sent_at` bor.
   * Bo'shatilsa — kuryer yetib kelmagan posilkani o'ziga yozib oladi va
   * mas'uliyat zanjiri (custody) buziladi.
   *
   * Yozuvlar `receiveBranchTransferBatchOrders` bilan AYNAN bir xil (branch_id,
   * status, holder, tracking, custody) — zanjir HQ → FILIAL → KURYER uzilmaydi.
   * Chaqiruvchi (logistics `scanAssignOrder`) shundan keyin kuryerga biriktiradi,
   * ya'ni bitta skan → daftarda ikki bo'g'in.
   *
   * `order_count` / `total_price` ATAYLAB o'zgartirilmaydi — ular paket
   * JO'NATILGANDA nima borligini bildiradi. (Partial-receive yo'li ularni qayta
   * hisoblaydi, chunki u qolganini tashlab yuboradi; bu yerda tashlanmaydi.)
   *
   * Idempotentlik: muvaffaqiyatdan keyin `current_batch_id = null` bo'ladi, ya'ni
   * takroriy skan `no_batch` qaytaradi va chaqiruvchi o'z mantiqini davom ettiradi
   * (o'sha paytda buyurtma allaqachon kuryer filialida bo'ladi).
   */
  async receiveOneOrderByScan(input: {
    order_id?: string;
    courier_branch_id?: string;
    requester_id?: string;
    requester_name?: string;
    requester_roles?: string[];
  }) {
    const orderId = String(input?.order_id ?? '').trim();
    const courierBranchId = String(input?.courier_branch_id ?? '').trim();
    if (!orderId) {
      this.badRequest('order_id majburiy');
    }
    if (!courierBranchId) {
      this.badRequest('courier_branch_id majburiy');
    }

    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requesterName =
      String(input?.requester_name ?? '').trim() || requesterId || 'unknown';
    const requesterRole = this.custody.toTrackingRole(input?.requester_roles);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const batchItemRepo = queryRunner.manager.getRepository(
        BranchTransferBatchItem,
      );
      const orderRepo = queryRunner.manager.getRepository(Order);
      const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
      const custodyRepo = queryRunner.manager.getRepository(OrderCustodyEvent);
      const historyRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );

      const order = await orderRepo.findOne({
        where: { id: orderId, isDeleted: false },
        select: [
          'id',
          'status',
          'region_id',
          'current_batch_id',
          'holder_type',
          'holder_branch_id',
          'holder_courier_id',
        ],
      });
      if (!order) {
        this.notFound('Buyurtma topilmadi');
      }

      const batchId = String(order.current_batch_id ?? '').trim();
      if (!batchId) {
        // Buyurtma paketda yo'lda EMAS — bu metodning ishi emas. Chaqiruvchi
        // o'zining odatdagi filial tekshiruvini qo'llaydi.
        await queryRunner.commitTransaction();
        return successRes(
          { received: false, reason: 'no_batch' },
          200,
          'Order is not in transit inside a batch',
        );
      }

      const batch = await batchRepo.findOne({
        where: { id: batchId, isDeleted: false },
      });
      if (!batch) {
        this.notFound('Paket topilmadi');
      }

      // Manzil mos kelmasa — bu boshqa filialning posilkasi. Chaqiruvchi o'zining
      // "boshqa filial orderi" xabarini beradi (ma'no bir xil).
      if (String(batch.destination_branch_id) !== courierBranchId) {
        await queryRunner.commitTransaction();
        return successRes(
          { received: false, reason: 'other_branch' },
          200,
          'Batch is addressed to another branch',
        );
      }

      // Quyidagilar KURYERGA AYTILADIGAN xatolar — sababini bilishi kerak.
      if (batch.direction !== BranchTransferDirection.FORWARD) {
        this.badRequest("Qaytarish paketini skan orqali qabul qilib bo'lmaydi");
      }
      if (batch.status === BranchTransferBatchStatus.PENDING) {
        this.badRequest(
          "Paket hali jo'natilmagan — posilka filialga yetib kelmagan",
        );
      }
      if (batch.status === BranchTransferBatchStatus.CANCELLED) {
        this.badRequest('Paket bekor qilingan');
      }
      if (batch.status !== BranchTransferBatchStatus.SENT) {
        this.badRequest(
          `Paketdan qabul qilib bo'lmaydi. Current status: ${batch.status}`,
        );
      }

      const item = await batchItemRepo.findOne({
        where: { batch_id: batchId, order_id: orderId, isDeleted: false },
      });
      if (!item) {
        this.badRequest('Buyurtma bu paket ichida topilmadi');
      }
      if (!item.sent_at) {
        this.badRequest("Buyurtma hali jo'natilmagan");
      }

      const destinationBranchId = String(batch.destination_branch_id);
      const handoverAt = new Date();
      const priorStatus = order.status;
      const priorHolderType = order.holder_type ?? null;
      const priorHolderBranchId = order.holder_branch_id ?? null;
      const priorHolderCourierId = order.holder_courier_id ?? null;

      /**
       * ⚠️ fix3b (CODE-11) — TRANZIT BUYURTMA `RECEIVED` EMAS, `NEW`.
       *
       * Butun paketni qabul qilish (`receiveBranchTransferBatch`) paket hududi
       * (`target_region_id`) dagi buyurtmani RECEIVED, boshqa hududnikini
       * (tranzit) NEW qiladi: u bu filialda faqat qayta jo'natilguncha turadi.
       * Skan yo'li esa HAR DOIM RECEIVED qilardi — tranzit buyurtma shu
       * filial kuryeriga yetkazishga chiqib ketardi. Endi xuddi o'sha qoida:
       * saqlanish (custody) filialga o'tadi, holat NEW, javob esa
       * `received: false, reason: 'transit'` — chaqiruvchi (logistika skani)
       * buyurtmani kuryerga BIRIKTIRMAYDI.
       */
      const targetRegionId = String(batch.target_region_id ?? '').trim();
      const isTransit =
        Boolean(targetRegionId) &&
        String(order.region_id ?? '').trim() !== targetRegionId;
      const nextStatus = isTransit ? Order_status.NEW : Order_status.RECEIVED;

      await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set({
          current_batch_id: null,
          branch_id: destinationBranchId,
          status: nextStatus,
          holder_type: OrderHolderType.BRANCH,
          holder_branch_id: destinationBranchId,
          holder_courier_id: null,
          last_handover_at: handoverAt,
          last_handover_by: requesterId,
        })
        .where('id = :orderId', { orderId })
        .andWhere('"is_deleted" = false')
        // Poyga qulfi: oradan boshqa qabul o'tib ketgan bo'lsa (menejer qo'lda
        // qabul qildi) `current_batch_id` allaqachon null bo'ladi va bu update
        // hech nimani o'zgartirmaydi.
        .andWhere('"current_batch_id" = :batchId', { batchId })
        .execute();

      if (priorStatus !== nextStatus) {
        await this.custody.createTrackingEvent(
          isTransit
            ? {
                order_id: orderId,
                from_status: priorStatus,
                to_status: Order_status.NEW,
                changed_by: requesterId,
                changed_by_role: requesterRole,
                action: 'branch_batch_requeued',
                description: `Pochta #${batchId} tranzit uchun qayta navbatga qo'yildi (kuryer skani)`,
                note: `Batch #${batchId} — skan, tranzit buyurtma qayta navbatga qo'yildi`,
              }
            : {
                order_id: orderId,
                from_status: priorStatus,
                to_status: Order_status.RECEIVED,
                changed_by: requesterId,
                changed_by_role: requesterRole,
                action: 'branch_batch_received_by_scan',
                description: `Kuryer skani orqali filialga qabul qilindi (paket #${batchId})`,
                note: `Batch #${batchId} — skan orqali qabul`,
              },
          trackingRepo,
        );
      }

      const custodyChanged =
        priorHolderType !== OrderHolderType.BRANCH ||
        String(priorHolderBranchId ?? '') !== destinationBranchId ||
        Boolean(priorHolderCourierId);
      if (custodyChanged) {
        await this.custody.createCustodyEvent(
          {
            order_id: orderId,
            from_holder_type: priorHolderType,
            to_holder_type: OrderHolderType.BRANCH,
            from_branch_id: priorHolderBranchId,
            to_branch_id: destinationBranchId,
            from_courier_id: priorHolderCourierId,
            to_courier_id: null,
            changed_by: requesterId,
            changed_by_role: requesterRole,
            note: `Batch #${batchId} — kuryer skani orqali filialga qabul`,
          },
          custodyRepo,
        );
      }

      await batchItemRepo
        .createQueryBuilder()
        .update(BranchTransferBatchItem)
        .set({ isDeleted: true })
        .where('batch_id = :batchId', { batchId })
        .andWhere('order_id = :orderId', { orderId })
        .andWhere('"is_deleted" = false')
        .execute();

      // Paket faqat OXIRGI element qabul qilinganda yopiladi. Aks holda SENT
      // holicha qoladi — qolgan buyurtmalar TEGILMAYDI (bu partial-receive
      // yo'lidan asosiy farq).
      const remaining = await batchItemRepo.count({
        where: { batch_id: batchId, isDeleted: false },
      });
      const batchClosed = remaining === 0;
      if (batchClosed) {
        batch.status = BranchTransferBatchStatus.RECEIVED;
        batch.received_at = new Date();
        batch.received_by_user_id = requesterId;
        await batchRepo.save(batch);
      }

      await historyRepo.save(
        historyRepo.create({
          batch_id: batchId,
          user_id: requesterId,
          action: BranchTransferBatchAction.RECEIVED,
          notes:
            (batchClosed
              ? `Kuryer ${requesterName} skan orqali oxirgi buyurtmani qabul qildi — paket yopildi`
              : `Kuryer ${requesterName} skan orqali 1 ta buyurtmani qabul qildi (paketda ${remaining} ta qoldi)`) +
            (isTransit
              ? ` — #${orderId} tranzit, filialda qayta navbatga qo'yildi`
              : ''),
        }),
      );

      await queryRunner.commitTransaction();

      await this.activityLog.log({
        entity_type: 'Order',
        entity_id: orderId,
        action: ActivityAction.STATUS_CHANGE,
        old_value: { status: priorStatus },
        new_value: { status: nextStatus },
        ...this.custody.auditActor({ id: requesterId }),
        metadata: {
          batch_id: batchId,
          branch_id: destinationBranchId,
          via: 'courier_scan',
          batch_closed: batchClosed,
          ...(isTransit
            ? { transit: true, target_region_id: targetRegionId }
            : {}),
        },
      });

      if (isTransit) {
        // Filialga qabul qilindi, lekin kuryerga EMAS: `received: false`
        // chaqiruvchini (logistika `scanAssignOrder`) biriktirishdan to'xtatadi.
        return successRes(
          {
            received: false,
            reason: 'transit',
            order_id: orderId,
            batch_id: batchId,
            branch_id: destinationBranchId,
            status: Order_status.NEW,
            batch_closed: batchClosed,
          },
          200,
          'Tranzit buyurtma filialga qabul qilindi (NEW) — kuryerga biriktirilmaydi',
        );
      }

      return successRes(
        {
          received: true,
          order_id: orderId,
          batch_id: batchId,
          branch_id: destinationBranchId,
          batch_closed: batchClosed,
        },
        200,
        'Order received into branch by courier scan',
      );
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async cancelBranchTransferBatch(input: {
    batch_id?: string;
    reason?: string;
    requester_id?: string;
    requester_name?: string;
    requester_roles?: string[];
  }) {
    const batchId = String(input?.batch_id ?? '').trim();
    if (!batchId) {
      this.badRequest('batch_id majburiy');
    }

    const reason = String(input?.reason ?? '').trim();
    if (!reason || reason.length < 10) {
      this.badRequest(
        "Bekor qilish sababi kamida 10 ta belgidan iborat bo'lishi kerak",
      );
    }

    const requesterId = String(input?.requester_id ?? '').trim() || '0';
    const requesterName =
      String(input?.requester_name ?? '').trim() || requesterId || 'unknown';
    const requesterRole = this.custody.toTrackingRole(input?.requester_roles);

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const batchRepo = queryRunner.manager.getRepository(BranchTransferBatch);
      const orderRepo = queryRunner.manager.getRepository(Order);
      const historyRepo = queryRunner.manager.getRepository(
        BranchTransferBatchHistory,
      );

      // oP02jE2P — qator qulflanadi: holat tekshiruvi va bekor qilish orasida
      // paket jo'natilib (SENT) qolmasin.
      const batch = await batchRepo.findOne({
        where: { id: batchId, isDeleted: false },
        lock: { mode: 'pessimistic_write' },
      });
      if (!batch) {
        this.notFound('Paket topilmadi');
      }

      // oP02jE2P — faqat jo'natilmagan (PENDING) paket. Yo'ldagi (SENT) paket
      // hech kimga bekor qilinmaydi (409 `batch_in_transit`): aks holda
      // posilkalar tizimda manba filialda «yangi» bo'lib qolardi.
      const block = transferBatchCancelBlock(batch.status);
      if (block) {
        throw new RpcException({
          statusCode: block.statusCode,
          message: block.message,
          data: {
            reason: block.reason,
            details: {
              batch_id: String(batch.id),
              status: String(batch.status),
            },
          },
        });
      }

      batch.status = BranchTransferBatchStatus.CANCELLED;
      batch.cancelled_at = new Date();
      const savedBatch = await batchRepo.save(batch);

      const batchOrders = await orderRepo.find({
        where: { current_batch_id: String(batch.id), isDeleted: false },
        select: ['id', 'status'],
      });
      const batchOrderIds = batchOrders.map((order) => String(order.id));
      const shouldRequeueForwardOrders =
        batch.direction === BranchTransferDirection.FORWARD &&
        batchOrderIds.length > 0;

      await orderRepo
        .createQueryBuilder()
        .update(Order)
        .set(
          shouldRequeueForwardOrders
            ? { current_batch_id: null, status: Order_status.NEW }
            : { current_batch_id: null },
        )
        .where('"current_batch_id" = :batchId', { batchId: String(batch.id) })
        .andWhere('"is_deleted" = false')
        .execute();

      if (shouldRequeueForwardOrders) {
        const trackingRepo = queryRunner.manager.getRepository(OrderTracking);
        for (const order of batchOrders) {
          if (order.status === Order_status.NEW) {
            continue;
          }
          await this.custody.createTrackingEvent(
            {
              order_id: String(order.id),
              from_status: order.status,
              to_status: Order_status.NEW,
              changed_by: requesterId,
              changed_by_role: requesterRole,
              action: 'branch_batch_cancelled',
              description: `Pochta #${batchId} bekor qilindi, buyurtma qayta yangi holatga qaytarildi`,
              note: `Batch #${batchId} bekor qilindi`,
            },
            trackingRepo,
          );
        }
      }

      await historyRepo.save(
        historyRepo.create({
          batch_id: String(batch.id),
          user_id: requesterId,
          action: BranchTransferBatchAction.CANCELLED,
          notes: `Operator ${requesterName} paketni bekor qildi. Sabab: ${reason}`,
        }),
      );

      await queryRunner.commitTransaction();
      await this.activityLog.log({
        entity_type: 'BranchTransferBatch',
        entity_id: batchId,
        action: ActivityAction.STATUS_CHANGE,
        new_value: { status: BranchTransferBatchStatus.CANCELLED },
        ...this.custody.auditActor({ id: requesterId }),
        metadata: { batch_id: batchId, reason },
      });
      return successRes(savedBatch, 200, 'Transfer batch cancelled');
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }
}
