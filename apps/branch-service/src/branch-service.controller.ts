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
  hqDispatchSelectionOf,
} from '@app/common';
import {
  BranchServiceService,
  type GeoReassignInput,
} from './branch-service.service';

@Controller()
export class BranchServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly branchService: BranchServiceService,
  ) {}

  private getRequester(data: Record<string, any>) {
    return data?.requester;
  }

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'branch.health' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      service: 'branch-service',
      status: 'ok',
      timestamp: new Date().toISOString(),
    }));
  }

  // --- Branch ---
  @MessagePattern({ cmd: 'branch.create' })
  create(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.createBranch(
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.find_all' })
  findAll(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.findAllBranches(
        data?.query ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.find_by_code' })
  findByCode(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchByCode(data?.code),
    );
  }

  @MessagePattern({ cmd: 'branch.find_hq' })
  findHq(@Payload() _data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.branchService.findHqBranch());
  }

  // oNAE3LW9: hudud o'chirish himoyasi va tumanlarni birlashtirish.
  @MessagePattern({ cmd: 'branch.geo_usage' })
  geoUsage(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.countGeoUsage({
        district_id: data?.district_id,
        region_id: data?.region_id,
      }),
    );
  }

  // Ko'chgan ID'larni qaytaradi; `ids` + `restore_regions` — kompensatsiya.
  @MessagePattern({ cmd: 'branch.reassign_district' })
  geoReassignDistrict(
    @Payload() data: GeoReassignInput,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.reassignDistrict({
        from_district_id: data?.from_district_id,
        to_district_id: data?.to_district_id,
        to_region_id: data?.to_region_id,
        ids: data?.ids,
        restore_regions: data?.restore_regions,
      }),
    );
  }

  @MessagePattern({ cmd: 'branch.find_by_id' })
  findById(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchById(data?.id, this.getRequester(data)),
    );
  }

  // 0Rn5U6AD: buyurtma tafsilotidagi filial kontakti (faqat telefon va menejer;
  // doira — gateway'da, shu pattern tashqariga chiqmaydi).
  @MessagePattern({ cmd: 'branch.contact' })
  findContact(@Payload() data: { id?: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchContact(String(data?.id ?? '')),
    );
  }

  @MessagePattern({ cmd: 'branch.tree' })
  findTree(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchTree(),
    );
  }

  @MessagePattern({ cmd: 'branch.descendants' })
  findDescendants(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchDescendants(data?.id),
    );
  }

  @MessagePattern({ cmd: 'branch.dashboard' })
  getDashboard(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.getBranchStats(
        data?.id,
        this.getRequester(data),
        data?.filter ?? {},
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.analytics.markets' })
  getMarketsAnalytics(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.getBranchMarketsAnalytics(
        data?.id,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.new_orders.branches' })
  getBranchesWithNewOrders(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.getBranchesWithNewOrders(this.getRequester(data)),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.create' })
  createTransferBatches(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.createTransferBatches(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.return_batches.create' })
  createReturnBatches(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.createReturnBatches(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.send' })
  sendTransferBatch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.sendTransferBatch(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.find_all' })
  findTransferBatches(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findTransferBatches(
        data?.query ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.sent_branches' })
  findBranchesWithSentBatches(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchesWithSentBatches(
        data?.query ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.find_by_id' })
  findTransferBatchById(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findTransferBatchById(
        data?.id,
        this.getRequester(data),
      ),
    );
  }

  // (3HKvAyhm) paket tarixi — GET /transfer-batches/:id/history.
  @MessagePattern({ cmd: 'branch.transfer_batches.history' })
  findTransferBatchHistory(
    @Payload()
    data: {
      id?: string;
      requester?: { id?: string; roles?: string[] };
    },
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findTransferBatchHistory(
        String(data?.id ?? ''),
        data?.requester as Parameters<
          BranchServiceService['findTransferBatchHistory']
        >[1],
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.find_remaining' })
  findRemainingTransferBatchById(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findRemainingTransferBatchById(
        data?.id,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batch.find_by_token' })
  findTransferBatchByToken(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findTransferBatchByToken(
        data?.token,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.receive' })
  receiveTransferBatch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.receiveTransferBatch(
        data?.id,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.receive_orders' })
  receiveTransferBatchOrders(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.receiveTransferBatchOrders(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.transfer_batches.cancel' })
  cancelTransferBatch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.cancelTransferBatch(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.post.dispatch' })
  dispatchPostToBranch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.dispatchPostToBranch(
        data?.source_branch_id,
        data?.post_id,
        data?.destination_branch_id,
        data?.order_ids,
        this.getRequester(data),
        // ZQ5cb1KC: HAR DOIM obyekt — belgisiz so'rov ham tekshiriladi.
        hqDispatchSelectionOf(data),
      ),
    );
  }

  // Jo'natilgan, hali qabul qilinmagan pochtani boshqa filialga o'tkazish.
  @MessagePattern({ cmd: 'branch.post.reassign_branch' })
  reassignPostToBranch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.reassignPostToBranch(
        data?.post_id,
        data?.destination_branch_id,
        this.getRequester(data),
      ),
    );
  }

  // Pochta jo'natish oynasi uchun manzil filiallar (pul maydonlarisiz).
  @MessagePattern({ cmd: 'branch.dispatch_destinations' })
  findDispatchDestinations(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findDispatchDestinations(
        data?.query ?? {},
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.update' })
  update(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.updateBranch(
        data?.id,
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.delete' })
  remove(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.deleteBranch(data?.id, this.getRequester(data)),
    );
  }

  // --- BranchUser ---
  @MessagePattern({ cmd: 'branch.user.assign' })
  assignUser(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.assignUserToBranch(
        data?.dto ?? data,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.user.remove' })
  removeUser(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.removeUserFromBranch(
        {
          branch_id: data?.branch_id ?? data?.id,
          user_id: data?.user_id,
        },
        this.getRequester(data),
      ),
    );
  }

  /**
   * R3 — kuryer o'tkazish tekshiruvi (faqat o'qiydi). Gateway GET
   * /couriers/:id/transfer-check va identity deleteUser chaqiradi.
   */
  @MessagePattern({ cmd: 'branch.user.courier_transfer_check' })
  courierTransferCheck(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.courierTransferCheck(
        { user_id: data?.user_id },
        this.getRequester(data),
      ),
    );
  }

  /** R3 — kuryerni boshqa filialga o'tkazish (PATCH /couriers/:id/branch). */
  @MessagePattern({ cmd: 'branch.user.transfer_courier' })
  transferCourier(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.transferCourierToBranch(
        { user_id: data?.user_id, branch_id: data?.branch_id },
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.user.find_by_branch' })
  findUsersByBranch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findUsersByBranch(
        data?.branch_id ?? data?.id,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.user.find_by_user' })
  findUserBranch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findUserBranch(data?.user_id, this.getRequester(data)),
    );
  }

  // YEThmZBn — GET /users «Filial» ustuni: bir nechta foydalanuvchi, bitta SQL.
  @MessagePattern({ cmd: 'branch.user.find_by_user_ids' })
  findBranchesByUserIds(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.findBranchesByUserIds(
        data?.user_ids as unknown,
        this.getRequester(data) as Parameters<
          BranchServiceService['findBranchesByUserIds']
        >[1],
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.cashbox.resolve_for_manager' })
  resolveCashboxBranchForManager(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.resolveCashboxBranchForManager(
        data?.requested_id,
        this.getRequester(data),
      ),
    );
  }

  // --- BranchConfig ---
  // RlMb3F26: gateway set/update'ni `{ requester, dto: { branch_id, config_key,
  // ...dto } }` qilib yuboradi, get/find_one/delete esa tekis
  // `{ branch_id, config_key }`. Avval faqat yuqori daraja o'qilardi —
  // `data.dto.branch_id` ko'rinmay, POST/PATCH har doim 400 'branch_id
  // majburiy' qaytarardi. Ikkala shakl ham (va eski `id`/`key` aliaslari) qabul
  // qilinadi; `dto` ichidagi qiymat ustun.
  private configPayload(data: Record<string, any>): {
    branch_id?: string;
    config_key?: string;
    config_value?: Record<string, unknown> | null;
  } {
    const dto: Record<string, any> =
      data?.dto && typeof data.dto === 'object' ? data.dto : {};
    return {
      branch_id: dto.branch_id ?? data?.branch_id ?? data?.id,
      config_key: dto.config_key ?? data?.config_key ?? data?.key,
      config_value:
        'config_value' in dto ? dto.config_value : data?.config_value,
    };
  }

  @MessagePattern({ cmd: 'branch.config.set' })
  setConfig(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.setBranchConfig(
        this.configPayload(data),
        this.getRequester(data),
      ),
    );
  }

  // Alias for compatibility with older/newer callers
  @MessagePattern({ cmd: 'branch.config.create' })
  createConfig(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.setBranchConfig(
        this.configPayload(data),
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.config.get' })
  getConfig(@Payload() data: Record<string, any>, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.branchService.getBranchConfig(
        this.configPayload(data).branch_id as string,
        this.getRequester(data),
      ),
    );
  }

  // Alias for compatibility with older/newer callers
  @MessagePattern({ cmd: 'branch.config.find_by_branch' })
  findConfigByBranch(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.getBranchConfig(
        this.configPayload(data).branch_id as string,
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.config.find_one' })
  getConfigByKey(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    const { branch_id, config_key } = this.configPayload(data);
    return this.executeAndAck(context, () =>
      this.branchService.getBranchConfigByKey(
        { branch_id, config_key },
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.config.update' })
  updateConfig(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.updateBranchConfig(
        this.configPayload(data),
        this.getRequester(data),
      ),
    );
  }

  @MessagePattern({ cmd: 'branch.config.delete' })
  deleteConfig(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    const { branch_id, config_key } = this.configPayload(data);
    return this.executeAndAck(context, () =>
      this.branchService.deleteBranchConfig(
        { branch_id, config_key },
        this.getRequester(data),
      ),
    );
  }

  // --- Activity log (audit) ---
  @MessagePattern({ cmd: 'branch.activity_log.find_all' })
  activityLogFindAll(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.auditLogQuery(data?.query ?? {}),
    );
  }

  @MessagePattern({ cmd: 'branch.activity_log.find_by_entity' })
  activityLogFindByEntity(
    @Payload() data: Record<string, any>,
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () =>
      this.branchService.auditLogByEntity(
        data?.entity_type,
        data?.entity_id,
        data?.limit,
      ),
    );
  }
}
