import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import {
  BranchOwnership,
  Cashbox_type,
  ExpenseProofCondition,
  rmqSend,
} from '@app/common';

/**
 * Masofaviy RPC xatosining holat kodi: mikroservisdagi `RpcException({
 * statusCode })` mijozga oddiy `{ statusCode, message }` obyekti bo'lib
 * keladi; mahalliy `RpcException` ham hisobga olinadi. Aniqlanmasa — null
 * (timeout va boshqalar).
 */
export function rpcErrorStatusOf(error: unknown): number | null {
  const payload =
    error instanceof RpcException ? (error.getError() as unknown) : error;
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const obj = payload as { statusCode?: unknown; status?: unknown };
  for (const candidate of [obj.statusCode, obj.status]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function rpcErrorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(error);
}

/**
 * Shared, side-effect-free lookups used across the order service: HQ-branch
 * resolution (with a warmed cache), market/courier/user/cashbox/integration/
 * district resolvers — all pure RMQ reads to other services. Extracted from the
 * OrderServiceService god object so the query, lifecycle and settlement paths
 * inject ONE owner of these resolvers (and ONE warmed hqBranchIdCache) instead
 * of duplicating them. onModuleInit warms the HQ cache up-front.
 */
interface ExternalDistrictRow {
  id?: string | number | null;
  sato_code?: string | null;
  isDeleted?: boolean;
}

/** Sayt / CRM kodi bo'yicha TOPILGAN tuman. */
export interface ExternalDistrictMatch {
  id: string;
  /** Rasmiy 7 raqamli SOATO kodi; noma'lum bo'lsa `null`. */
  sato_code: string | null;
}

@Injectable()
export class OrderLookupService implements OnModuleInit {
  private readonly logger = new Logger(OrderLookupService.name);
  private hqBranchIdCache: string | null = null;

  constructor(
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    @Inject('LOGISTICS') private readonly logisticsClient: ClientProxy,
    @Inject('FINANCE') private readonly financeClient: ClientProxy,
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
  ) {}

  private notFound(message: string): never {
    throw new RpcException({ statusCode: 404, message });
  }

  async onModuleInit(): Promise<void> {
    // Warm the HQ branch cache up-front. branch-service seeds HQ on its own
    // init, so this should succeed on a healthy stack. If RMQ isn't ready yet
    // (cold-start race) we just log; the first order create will retry.
    try {
      await this.getHqBranchId();
    } catch (err) {
      this.logger.warn(
        `HQ branch warm-up failed: ${(err as Error)?.message ?? err}`,
      );
    }
  }

  async getHqBranchId(): Promise<string | null> {
    if (this.hqBranchIdCache) {
      return this.hqBranchIdCache;
    }

    try {
      const response = await rmqSend<{ data?: { id?: string } }>(
        this.branchClient,
        { cmd: 'branch.find_hq' },
        {},
        { attachRequestId: false, retries: 1 },
      );
      const hqId = response?.data?.id;
      if (hqId) {
        this.hqBranchIdCache = String(hqId);
      }
    } catch {
      return null;
    }

    return this.hqBranchIdCache;
  }

  async getMarketsByIds(ids: string[], opts: { strict?: boolean } = {}) {
    if (!ids.length) return [];
    const call = rmqSend<{
      data?: Array<{
        id: string;
        name?: string;
        tariff_home?: number;
        tariff_center?: number;
        expense_proof_conditions?: ExpenseProofCondition[] | null;
        cancelled_handover_qr_required?: boolean | null;
        /** w2bDrE3i: market bo'yicha qo'shimcha xarajat darvozasi. */
        extra_cost_enabled?: boolean | null;
        extra_cost_requires_approval?: boolean | null;
        /** (ega 2026-12-24) TRUE — xarajatni market emas, Pochta qoplaydi. */
        extra_cost_paid_by_post?: boolean | null;
        /**
         * KmWO9gTA: «Vazn va hajm bo'yicha narx» (FALSE — faqat standart narx)
         * va jo'natuvchi hududi (dvigatelning `from` uchi).
         */
        weight_volume_pricing?: boolean | null;
        region_id?: string | null;
        district_id?: string | null;
        /** (2026-12-11) «Tasdiqlangan summa» toggle'i (sukut TRUE). */
        sale_confirm_enabled?: boolean | null;
      }>;
    }>(this.identityClient, { cmd: 'identity.market.find_by_ids' }, { ids });
    // `strict` (rollback, RX-3) — transport xatosi «market yo'q» (404) emas.
    const response = opts.strict
      ? await call
      : await call.catch(() => ({ data: [] }));
    return response?.data ?? [];
  }

  /**
   * Market tarifi sotuvchi ulushidan past bo'lganda Pochta vaqtincha
   * qoplaydigan summa (identity `covered_loss_*`, 2026-12-24). Faqat kamomad
   * chiqqanda so'raladi. Xato YUTILMAYDI: 0 deb olinsa kuryer noto'g'ri
   * «zarar» xabarini ko'rardi.
   */
  async getMarketCoveredLoss(
    marketId: string,
  ): Promise<{ home: number; center: number }> {
    const response = await rmqSend<{
      data?: { home?: number; center?: number };
    }>(
      this.identityClient,
      { cmd: 'identity.market.covered_loss' },
      { id: String(marketId) },
    );
    return {
      home: Number(response?.data?.home ?? 0),
      center: Number(response?.data?.center ?? 0),
    };
  }

  /**
   * hEjjuJaT: `opts.region_id` (buyurtma viloyati) berilsa identity
   * super-kuryerning shu viloyat tarifini (courier_regions ?? yassi) qaytaradi;
   * oddiy kuryer va `opts`siz chaqiruvlar o'zgarmaydi.
   */
  async getCouriersByIds(
    ids: string[],
    opts?: { region_id?: string | null; strict?: boolean },
  ) {
    if (!ids.length) return [];
    const regionId = String(opts?.region_id ?? '').trim();
    const call = rmqSend<{
      data?: Array<{
        id: string;
        name?: string;
        tariff_home?: number;
        tariff_center?: number;
        role?: string | null;
        compensation_mode?: string | null;
        can_add_extra_cost?: boolean | null;
        // Faqat tiplar birligi uchun (menejer sell/cancel guard'i union qabul
        // qiladi); kuryerlar uchun hech qachon o'rnatilmaydi, guard ham no-op.
        can_sell_cancel?: boolean | null;
      }>;
    }>(
      this.identityClient,
      { cmd: 'identity.courier.find_by_ids' },
      regionId ? { ids, region_id: regionId } : { ids },
    );
    // `strict` (rollback, A-F5) — xato yutilmaydi: tarifsiz hisob «mos emas»
    // degan soxta javob berardi.
    const response = opts?.strict
      ? await call
      : await call.catch(() => ({ data: [] }));
    return response?.data ?? [];
  }

  async getUserById(id: string) {
    const response = await rmqSend<{
      data?: {
        id: string;
        name?: string;
        tariff_home?: number;
        tariff_center?: number;
        role?: string | null;
        compensation_mode?: string | null;
        can_add_extra_cost?: boolean | null;
        can_sell_cancel?: boolean | null;
      };
    }>(
      this.identityClient,
      { cmd: 'identity.user.find_by_id' },
      { id: String(id) },
    ).catch(() => ({ data: undefined }));

    return response?.data;
  }

  /**
   * `getUserById` bilan AYNI so'rov, lekin xato YUTILMAYDI (hwTkXsGi):
   * 404 (foydalanuvchi o'chirilgan / yo'q) — `null`; boshqa xato (timeout,
   * 5xx) — chaqiruvchiga uzatiladi. Infratuzilma xatosi «foydalanuvchi yo'q»
   * bilan aralashmasin.
   */
  async getUserByIdStrict(id: string) {
    try {
      const response = await rmqSend<{
        data?: {
          id: string;
          name?: string;
          tariff_home?: number;
          tariff_center?: number;
          role?: string | null;
          compensation_mode?: string | null;
          can_add_extra_cost?: boolean | null;
          can_sell_cancel?: boolean | null;
        } | null;
      }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_id' },
        { id: String(id) },
      );
      return response?.data ?? null;
    } catch (error) {
      if (rpcErrorStatusOf(error) === 404) {
        return null;
      }
      throw error;
    }
  }

  async getBranchAssignmentByUser(userId: string) {
    const response = await rmqSend<{
      data?: {
        branch_id?: string | null;
        role?: string | null;
      } | null;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_user' },
      {
        user_id: String(userId),
        requester: { id: 'system', roles: ['superadmin'] },
      },
      { attachRequestId: false, retries: 1 },
    ).catch(() => ({ data: null }));

    return response?.data ?? null;
  }

  /**
   * `getBranchAssignmentByUser` bilan AYNI so'rov, lekin xato YUTILMAYDI
   * (fix3b). U yerda transport xatosi ham `null` bo'lib qaytadi — ya'ni
   * "filialga biriktirilmagan" va "branch-service javob bermadi" ajralmaydi.
   * Filial tanlovi xatoga bog'liq bo'lmasligi kerak bo'lgan joyda
   * (`createExternalOrder`) shu metod ishlatiladi: `null` — biriktirilmagan,
   * xato — chaqiruvchiga uzatiladi.
   */
  async getBranchAssignmentByUserStrict(userId: string) {
    const response = await rmqSend<{
      data?: {
        branch_id?: string | null;
        role?: string | null;
      } | null;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_user' },
      {
        user_id: String(userId),
        requester: { id: 'system', roles: ['superadmin'] },
      },
      { attachRequestId: false, retries: 1 },
    );

    return response?.data ?? null;
  }

  /**
   * Rollback ruxsati (D1 / D4) — bir nechta foydalanuvchining HOZIRGI
   * filiali, bitta so'rov (`branch.user.find_by_user_ids`, ≤ 500 id).
   * `strict` — xato yutilmaydi (endpoint: «biriktirilmagan» bilan
   * «branch-service javob bermadi» aralashmasin); aks holda bo'sh xarita.
   */
  async getBranchIdsByUserIds(
    userIds: string[],
    opts: { strict?: boolean } = {},
  ): Promise<Map<string, string | null>> {
    const ids = [
      ...new Set(userIds.map((id) => String(id ?? '').trim()).filter(Boolean)),
    ];
    const result = new Map<string, string | null>();
    if (!ids.length) return result;
    const call = rmqSend<{
      data?: Array<{
        user_id?: string | number;
        branch?: { id?: string | number | null } | null;
      }>;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_user_ids' },
      {
        user_ids: ids,
        requester: { id: 'system', roles: ['superadmin'] },
      },
      { attachRequestId: false, retries: 1 },
    );
    const response = opts.strict
      ? await call
      : await call.catch(() => ({ data: [] }));
    for (const row of response?.data ?? []) {
      const branchId = row?.branch?.id;
      result.set(
        String(row?.user_id ?? ''),
        branchId === null || branchId === undefined ? null : String(branchId),
      );
    }
    return result;
  }

  /**
   * LC-13 (fix3b) — tumandan viloyatni (`order.region_id`) aniqlash.
   *
   * `logistics.district.find_by_id`: avval `assigned_region` (tuman
   * biriktirilgan logistika hududi — HQ qabuli ham pochtani shu bo'yicha
   * tanlaydi), bo'lmasa tumanning o'z `region_id` si. Faqat raqamli id
   * qabul qilinadi (`region_id` — bigint). Aniqlanmasa — `null` (tuman
   * topilmadi yoki logistika javob bermadi); qaror chaqiruvchida.
   */
  async resolveRegionIdForDistrict(
    districtId: string | null | undefined,
  ): Promise<string | null> {
    const id = String(districtId ?? '').trim();
    if (!/^\d+$/.test(id)) {
      return null;
    }
    const response = await rmqSend<{
      data?: {
        assigned_region?: string | number | null;
        assignedToRegion?: { id?: string | number | null } | null;
        region_id?: string | number | null;
        region?: { id?: string | number | null } | null;
      } | null;
    }>(
      this.logisticsClient,
      { cmd: 'logistics.district.find_by_id' },
      { id },
      // Yaratish yo'lida: gateway 8 s timeout'iga yetmasin (review 2026-10-25).
      { attachRequestId: false, retries: 0, timeoutMs: 2000 },
    ).catch(() => null);
    const district = response?.data;
    const candidates = [
      district?.assigned_region,
      district?.assignedToRegion?.id,
      district?.region_id,
      district?.region?.id,
    ];
    for (const candidate of candidates) {
      const value = String(candidate ?? '').trim();
      if (/^\d+$/.test(value)) {
        return value;
      }
    }
    return null;
  }

  /**
   * IR2OHIiN — mavjud mijozning tumani (buyurtmada `district_id` bo'lmasa
   * u mijozdan olinib buyurtmaga yoziladi). `identity.customer.find_by_id`.
   *
   * `null` — mijoz topilmadi (404) yoki unda tuman yo'q: chaqiruvchi 400
   * «tuman tanlanmagan» beradi. Identity javob bermasa (timeout / 5xx) —
   * 503 (fail-closed): tumansiz buyurtma jimgina yaratilib qolmasin.
   */
  async getCustomerDistrictId(
    customerId: string | null | undefined,
  ): Promise<string | null> {
    const id = String(customerId ?? '').trim();
    if (!/^\d+$/.test(id)) {
      return null;
    }
    let response: { data?: { district_id?: unknown } | null } | null;
    try {
      response = await rmqSend<{ data?: { district_id?: unknown } | null }>(
        this.identityClient,
        { cmd: 'identity.customer.find_by_id' },
        { id },
        // Yaratish yo'lida: 503 foydalanuvchiga gateway timeout'idan (8 s) oldin yetsin.
        { attachRequestId: false, retries: 0, timeoutMs: 2500 },
      );
    } catch (error) {
      const status = rpcErrorStatusOf(error);
      if (status !== null && status >= 400 && status < 500) {
        return null;
      }
      this.logger.warn(
        `getCustomerDistrictId: mijoz o'qilmadi (customer=${id}): ${rpcErrorMessageOf(error)}`,
      );
      throw new RpcException({
        statusCode: 503,
        message:
          "Mijoz tumanini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring",
      });
    }
    const raw = response?.data?.district_id;
    const districtId =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim()
        : '';
    return districtId || null;
  }

  /**
   * Filial foydalanuvchilari — xato YUTILMAYDI (hwTkXsGi). Yagona chaqiruvchi
   * `assertCanAddExtraCost`: ilgari transport xatosi `[]` bo'lib qaytib
   * "manager ruxsati berilmagan" 403 ga aylanardi — market tasdig'ini qayta
   * ijroda bu biznes xatosi deb olinib, so'rov abadiy `void` bo'lardi.
   * Endi xato chaqiruvchiga uzatiladi (u 503 qiladi), so'rov `pending` qoladi.
   */
  async getBranchUsersStrict(branchId: string) {
    const response = await rmqSend<{
      data?: Array<{
        user_id?: string | null;
        role?: string | null;
        user?: {
          id?: string;
          role?: string | null;
          can_add_extra_cost?: boolean | null;
        } | null;
      }>;
    }>(
      this.branchClient,
      { cmd: 'branch.user.find_by_branch' },
      {
        branch_id: String(branchId),
        requester: { id: 'system', roles: ['superadmin'] },
      },
      { attachRequestId: false, retries: 1 },
    );

    return response?.data ?? [];
  }

  /**
   * `getCashboxByUser` bilan AYNI so'rov, lekin transport xatosi YUTILMAYDI
   * (rollback, WX-5): 404 — `undefined` (kassa yo'q), boshqa xato —
   * chaqiruvchiga (503 ga aylantiriladi).
   */
  async getCashboxByUserStrict(userId: string, cashboxType: Cashbox_type) {
    try {
      const response = await rmqSend<{
        data?: { id: string; balance?: number };
      }>(
        this.financeClient,
        { cmd: 'finance.cashbox.find_by_user' },
        { user_id: userId, cashbox_type: cashboxType },
      );
      return response?.data;
    } catch (error) {
      if (rpcErrorStatusOf(error) === 404) return undefined;
      throw error;
    }
  }

  async getCashboxByUser(userId: string, cashboxType: Cashbox_type) {
    const response = await rmqSend<{ data?: { id: string; balance?: number } }>(
      this.financeClient,
      { cmd: 'finance.cashbox.find_by_user' },
      { user_id: userId, cashbox_type: cashboxType },
    ).catch(() => ({ data: undefined }));

    return response?.data;
  }

  /**
   * Resolve the non-HQ branch a sale should settle through, or null for HQ /
   * unknown. Branches are separate cash owners: COD collected by a branch's
   * courier rolls courier → branch → HQ. The branch a sale belongs to is where
   * custody currently sits (holder branch, falling back to the order branch).
   */
  async resolveSettlementBranchId(order: {
    holder_branch_id?: string | null;
    branch_id?: string | null;
  }): Promise<string | null> {
    const branchId = String(
      order.holder_branch_id ?? order.branch_id ?? '',
    ).trim();
    if (!branchId) {
      return null;
    }
    const hqId = String((await this.getHqBranchId()) ?? '').trim();
    return branchId === hqId ? null : branchId;
  }

  /**
   * Ensure a branch's BRANCH-type cashbox exists before we post to it (the
   * finance balance update throws if the cashbox is missing). Idempotent — a
   * pre-existing cashbox returns an "already exists" error we deliberately
   * swallow.
   */
  async ensureBranchCashbox(branchId: string): Promise<void> {
    await rmqSend(
      this.financeClient,
      { cmd: 'finance.cashbox.create' },
      { user_id: String(branchId), cashbox_type: Cashbox_type.BRANCH },
    ).catch(() => undefined);
  }

  /**
   * The per-order amount a branch KEEPS for a sold order: its configured
   * per_order_share when the branch is PARTNER-owned, otherwise 0 (OWNED
   * branches remit everything to HQ). Returns 0 for HQ / unknown branch.
   *
   * ⚠️ CODE-05 — TIZIM REQUESTER'I UZATILADI. Ilgari so'rov requester'siz
   * ketardi: branch-service `branch.find_by_id` ni 403 'Requester aniqlanmadi'
   * bilan rad etar, `.catch` esa uni 0 ga aylantirardi — ya'ni HAMKOR
   * (PARTNER) filialning ulushi HECH QACHON yozilmas, HQ foydasi esa oshib
   * ko'rinardi. Endi boshqa ichki o'qishlar kabi `{ id: 'system', roles:
   * ['superadmin'] }` yuboriladi.
   *
   * Xatoda (sotuv tranzaksiyasidan OLDIN chaqiriladi, hech qanday pul hali
   * ko'chmagan):
   *   • 404 (filial topilmadi / o'chirilgan) — 0, avvalgidek "noma'lum filial";
   *   • boshqa xato (timeout, 5xx) — fix3b (CODE-05, ishga tushirish
   *     xavfsizligi): BALAND OVOZDA log (`logger.error`, filial va xato
   *     matni bilan) va 0. 503 EMAS: aks holda har bir filial sotuvi
   *     branch-service'ga bog'lanib qolardi, holbuki hozir HAMKOR (PARTNER)
   *     filial yo'q va ownership/per_order_share ni o'rnatib ham bo'lmaydi —
   *     ya'ni barcha filiallar uchun to'g'ri javob baribir 0. PARTNER filial
   *     ishga tushirilishidan OLDIN bu yo'l qayta ko'rib chiqilishi shart.
   */
  async resolveBranchShare(branchId: string | null): Promise<number> {
    if (!branchId) {
      return 0;
    }
    let res: {
      data?: { ownership?: string; per_order_share?: number | string };
    };
    try {
      res = await rmqSend<{
        data?: { ownership?: string; per_order_share?: number | string };
      }>(
        this.branchClient,
        { cmd: 'branch.find_by_id' },
        {
          id: String(branchId),
          requester: { id: 'system', roles: ['superadmin'] },
        },
        { attachRequestId: false, retries: 1 },
      );
    } catch (error) {
      const status = rpcErrorStatusOf(error);
      if (status === 404) {
        return 0;
      }
      this.logger.error(
        `CODE-05: branch.find_by_id (filial ulushi) xato — branch=${branchId} ` +
          `status=${status ?? "yo'q"}: ${rpcErrorMessageOf(error)}. ` +
          `Filial ulushi 0 deb olindi (hozir PARTNER filial yo'q); ` +
          `PARTNER filial bo'lsa bu sotuvning bo'linishini tekshiring.`,
      );
      return 0;
    }
    const branch = res?.data;
    if (!branch || branch.ownership !== BranchOwnership.PARTNER) {
      return 0;
    }
    const share = Number(branch.per_order_share ?? 0);
    return Number.isFinite(share) && share > 0 ? share : 0;
  }

  async getIntegrationById(
    integrationId: string,
  ): Promise<Record<string, any>> {
    const response = await rmqSend<{ data?: Record<string, any> }>(
      this.integrationClient,
      { cmd: 'integration.find_by_id' },
      { id: integrationId },
    ).catch(() => ({ data: undefined }));

    const integration = response?.data;
    if (!integration) {
      this.notFound('Integration not found');
    }
    return integration;
  }

  /**
   * SAYT / CRM TUMANINI ANIQLASH — mos kelmasa `null`.
   *
   * ⚠️ ZAXIRA TUMAN YO'Q (ega 2026-11-25: «bundan keyin bunday muammo kelib
   * chiqmasin»). Ilgari topilmagan tuman o'rniga jadvaldagi bitta tuman
   * qo'yilardi: posilka JIMGINA begona viloyat pochtasiga ketardi (logistics
   * bir lahza javob bermaganda ham). Endi buyurtma yaratilmaydi, operator
   * sababini ko'radi va tuzatadi.
   *
   * ⚠️ JAVOB TEKSHIRILADI: topilgan tumanning kodi (yoki id'si) AYNAN
   * so'ralganidek bo'lishi shart. 2026-11-24 da so'rov kaliti xato bo'lgani
   * uchun logistics har qanday kodga birinchi tumanni qaytargan va u haqiqiy
   * moslik deb qabul qilingan — bu tekshiruv o'sha javobni rad etadi.
   *
   * Moslik faqat SOATO kodi yoki ichki ID bo'yicha — NOM bo'yicha EMAS.
   */
  async resolveExternalDistrict(
    externalDistrictValue: unknown,
  ): Promise<ExternalDistrictMatch | null> {
    const raw =
      typeof externalDistrictValue === 'string' ||
      typeof externalDistrictValue === 'number' ||
      typeof externalDistrictValue === 'bigint'
        ? String(externalDistrictValue).trim()
        : '';
    if (!raw) return null;

    const find = async (
      cmd: string,
      payload: Record<string, string>,
      matches: (district: ExternalDistrictRow) => boolean,
    ): Promise<ExternalDistrictMatch | null> => {
      const response = await rmqSend<{ data?: ExternalDistrictRow | null }>(
        this.logisticsClient,
        { cmd },
        payload,
      ).catch(() => null);
      const district = response?.data;
      if (!district?.id || district.isDeleted === true) return null;
      if (!matches(district)) {
        this.logger?.error(
          `${cmd}: so'ralgan ${JSON.stringify(payload)} ga boshqa tuman qaytdi ` +
            `(#${district.id}, sato_code=${district.sato_code ?? '-'}) — rad etildi`,
        );
        return null;
      }
      return {
        id: String(district.id),
        sato_code: district.sato_code ? String(district.sato_code) : null,
      };
    };

    return (
      // Kalit AYNAN `sato_code` — logistics kontrolleri shuni o'qiydi.
      (await find(
        'logistics.district.find_by_sato',
        { sato_code: raw },
        (district) => String(district.sato_code ?? '') === raw,
      )) ??
      (await find(
        'logistics.district.find_by_id',
        { id: raw },
        (district) => String(district.id) === raw,
      ))
    );
  }
}

/**
 * Saytning viloyat kodi topilgan tumanga ZIDmi (masalan sayt 1703 — Andijon,
 * tuman esa 1726283 — Bektemir). Faqat ikkalasi ham SOATO bo'lsa solishtiriladi;
 * sayt viloyat yubormasa yoki nom yuborsa — tekshirilmaydi.
 */
export function siteRegionConflicts(
  siteRegion: unknown,
  district: ExternalDistrictMatch,
): boolean {
  const region =
    typeof siteRegion === 'string' || typeof siteRegion === 'number'
      ? String(siteRegion).trim()
      : '';
  return (
    /^17\d{2}$/.test(region) &&
    /^17\d{5}$/.test(district.sato_code ?? '') &&
    !district.sato_code!.startsWith(region)
  );
}
