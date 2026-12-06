import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { In, LessThan, MoreThanOrEqual, Repository } from 'typeorm';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import {
  ActivityAction,
  ActivityLogService,
  readOrderIntakeClosed,
} from '@app/common';
import { errorRes, successRes } from '../../../../libs/common/helpers/response';
import { ExternalIntegration } from '../entities/external-integration.entity';
import { CrmDealEvent } from '../entities/crm-deal-event.entity';
import { InboundDealRef } from '../entities/inbound-deal-ref.entity';
import { SyncQueue } from '../entities/sync-queue.entity';
import type { CrmAdapter } from './crm-adapter';
import { CrmAdapterFactory } from './crm-adapter.factory';
import {
  CrmConfigError,
  crmInboundReady,
  crmResultStage,
  normalizeAmoBaseUrl,
  normalizeBitrixWebhookUrl,
} from './crm-config';
import { CrmApiError } from './crm-http';
import {
  buildCrmOrderDraft,
  draftToExternalOrder,
  type ElchiDistrict,
  formatSom,
  suggestDistrict,
} from './crm-mapping';
import {
  constantTimeEquals,
  CrmSecretBox,
  generateCrmInboundToken,
} from './crm-secret';
import {
  extractCrmWebhookEvents,
  parseCrmWebhookBody,
} from './crm-webhook-parse';
import {
  CRM_RETRYABLE_REASONS,
  CRM_SKIP_REASON_TEXT,
  type CrmDealEventStatus,
  type CrmField,
  type CrmFieldMap,
  type CrmProvider,
  type CrmSkipReason,
  isCrmProvider,
  type StoredCrmConfig,
} from './crm.types';

/** `order.receive_external` sabablari → CRM sababi. */
const ORDER_SKIP_REASONS: ReadonlySet<string> = new Set([
  'phone_missing',
  'phone_invalid',
  'district_unresolved',
  'region_mismatch',
  'region_unresolved',
  'price_invalid',
  'price_missing',
  'customer_create_failed',
]);

/** Natija izohidagi so'z (bitimga yoziladi). */
const RESULT_LABEL: Record<string, string> = {
  sold: 'sotildi',
  canceled: 'bekor qilindi',
  rollback: 'qayta yetkazishga qaytarildi',
  waiting: 'kutilmoqda',
};

/** Saqlanish va qayta urinish qoidalari. */
export const CRM_DEAL_EVENT_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const PENDING_STALE_MS = 5 * 60 * 1000;
const RETRY_BASE_MS = 15 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const RETRY_MAX_ATTEMPTS = 8;
const MAX_QUEUED_PER_INTEGRATION = 500;
const DISTRICTS_CACHE_MS = 10 * 60 * 1000;

type DealOutcome = {
  status: CrmDealEventStatus;
  reason?: CrmSkipReason | null;
  detail?: string | null;
  meta?: Record<string, unknown> | null;
  order_id?: string | null;
  stage_id?: string | null;
  deal_name?: string | null;
};

/**
 * CRM ULAGICHLARI XIZMATI (amoCRM / Kommo, Bitrix24).
 *
 *  - Ulash ustasi: `connectTest` (yozuvsiz), `pipelines`, `fields`,
 *    `districtSuggestions`, `preview` (buyurtma YARATMAYDI),
 *    `installWebhook` / `uninstallWebhook`.
 *  - Kiruvchi: `receiveWebhook` (maxfiy havola, tez 200) → fonda
 *    `processDeal`: bitim API'dan o'qiladi → voronka/bosqich → xarita →
 *    `inbound_deal_refs` dublikat to'sig'i → `order.receive_external`
 *    (`operator = external_<slug>`, `external_id = bitim id` — chiquvchi
 *    status navbati shu bilan ishlaydi).
 *  - Natija: `sendResult` — asosiy servisning status navbati
 *    (`processQueueItem`) CRM ulanishida HTTP shablon o'rniga shuni chaqiradi.
 *  - CRM sahifasi: `summary`, `listDealEvents`, `reprocessDealEvent`.
 */
@Injectable()
export class CrmService {
  private readonly logger = new Logger(CrmService.name);
  private readonly box = new CrmSecretBox();
  private readonly chains = new Map<string, Promise<void>>();
  private readonly queued = new Map<string, number>();
  /**
   * Navbatda turgan (hali boshlanmagan) bitimlar — bir bitim ikki marta
   * navbatga qo'yilmaydi: ishlov bitimni API'dan ENG SO'NGGI holatda o'qiydi.
   * Ishlov boshlanganda kalit o'chiriladi — shu payt kelgan yangi xabar
   * yana bir o'tishni rejalashtiradi.
   */
  private readonly queuedDeals = new Set<string>();
  private districtsCache: { at: number; rows: ElchiDistrict[] } | null = null;

  constructor(
    @InjectRepository(ExternalIntegration)
    private readonly integrationRepo: Repository<ExternalIntegration>,
    @InjectRepository(CrmDealEvent)
    private readonly eventRepo: Repository<CrmDealEvent>,
    @InjectRepository(InboundDealRef)
    private readonly dealRefRepo: Repository<InboundDealRef>,
    @InjectRepository(SyncQueue)
    private readonly syncQueueRepo: Repository<SyncQueue>,
    private readonly adapters: CrmAdapterFactory,
    private readonly activityLog: ActivityLogService,
    @Inject('ORDER') private readonly orderClient: ClientProxy,
    @Optional()
    @Inject('LOGISTICS')
    private readonly logisticsClient?: ClientProxy,
  ) {}

  // ───────────────────────── yordamchilar ─────────────────────────

  private fail(message: string, status = 400, data?: unknown): never {
    throw new RpcException(errorRes(message, status, data));
  }

  private async loadIntegration(id: string): Promise<{
    integration: ExternalIntegration;
    cfg: StoredCrmConfig;
  }> {
    const integrationId = String(id ?? '').trim();
    if (!/^\d{1,19}$/.test(integrationId))
      this.fail("integration id noto'g'ri");
    const integration = await this.integrationRepo.findOne({
      where: { id: integrationId, isDeleted: false },
    });
    if (!integration) this.fail('integration not found', 404);
    const cfg = integration.crm_config;
    if (!cfg || !isCrmProvider(cfg.provider)) {
      this.fail("Bu ulanishda CRM ulagichi (amoCRM / Bitrix24) yo'q");
    }
    return { integration, cfg };
  }

  private adapterFor(cfg: StoredCrmConfig): CrmAdapter {
    return this.adapters.create({
      provider: cfg.provider,
      base_url: cfg.base_url,
      token: this.box.decrypt(cfg.token),
      webhook_url: this.box.decrypt(cfg.webhook_url),
    });
  }

  /** CRM xatosi — operator tilida. Sirlarsiz. */
  humanizeError(provider: CrmProvider, error: unknown): string {
    if (error instanceof CrmConfigError) return error.message;
    if (!(error instanceof CrmApiError)) {
      return (error as Error)?.message ?? "Noma'lum xato";
    }
    const name = provider === 'amocrm' ? 'amoCRM' : 'Bitrix24';
    if (error.code === 'timeout' || error.code === 'network') {
      return error.message;
    }
    if (error.code === 'ssrf_blocked') return error.message;
    if (error.code === 'insufficient_scope') {
      return "Bitrix24 webhookida «CRM (crm)» ruxsati yo'q";
    }
    if (error.status === 401 || error.status === 403) {
      return provider === 'amocrm'
        ? "amoCRM kalitni rad etdi — kalit noto'g'ri yoki muddati o'tgan"
        : "Bitrix24 havolani rad etdi — webhook o'chirilgan yoki kaliti noto'g'ri";
    }
    if (error.status === 402) return "amoCRM hisobi to'lanmagan (402)";
    if (error.status === 429) {
      return `${name} so'rovlar chegarasi — birozdan keyin urinib ko'ring`;
    }
    if (error.isNotFound) {
      return `${name} manzili yoki yozuv topilmadi — manzilni tekshiring`;
    }
    return `${name} xatosi${error.status ? ` (${error.status})` : ''}: ${error.message}`;
  }

  private crmFail(provider: CrmProvider, error: unknown): never {
    if (error instanceof RpcException) throw error;
    if (error instanceof CrmConfigError) this.fail(error.message, 400);
    const status = error instanceof CrmApiError && error.isNotFound ? 404 : 502;
    this.fail(this.humanizeError(provider, error), status);
  }

  private dealUrl(cfg: StoredCrmConfig, dealId: string): string | null {
    if (!cfg.base_url) return null;
    return cfg.provider === 'amocrm'
      ? `${cfg.base_url}/leads/detail/${dealId}`
      : `${cfg.base_url}/crm/deal/details/${dealId}/`;
  }

  private pipelineOf(cfg: StoredCrmConfig): string | null {
    return (
      (cfg.provider === 'amocrm' ? cfg.pipeline_id : cfg.category_id) ?? null
    );
  }

  private publicBaseUrl(): string | null {
    const raw = String(process.env.PUBLIC_API_BASE_URL ?? '').trim();
    if (!raw) return null;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
    } catch {
      return null;
    }
  }

  private async saveConfig(
    integration: ExternalIntegration,
    cfg: StoredCrmConfig,
  ): Promise<void> {
    integration.crm_config = cfg;
    await this.integrationRepo.update(
      { id: integration.id },
      { crm_config: cfg },
    );
  }

  /** Elchi tumanlari (logistics, 10 daqiqa kesh). */
  private async loadDistricts(): Promise<ElchiDistrict[]> {
    const cached = this.districtsCache;
    if (cached && Date.now() - cached.at < DISTRICTS_CACHE_MS) {
      return cached.rows;
    }
    if (!this.logisticsClient) {
      throw new Error("tumanlar ro'yxati olinmadi (LOGISTICS ulanmagan)");
    }
    let res: { data?: unknown } | null = null;
    try {
      res = await firstValueFrom(
        this.logisticsClient
          .send<{ data?: unknown }>({ cmd: 'logistics.district.find_all' }, {})
          .pipe(timeout(8000)),
      );
    } catch {
      throw new Error("tumanlar ro'yxati olinmadi (logistics javob bermadi)");
    }
    const rows = (Array.isArray(res?.data) ? res.data : [])
      .map((d) => d as Record<string, any>)
      .filter((d) => d?.id != null && d.isDeleted !== true)
      .map((d) => ({
        id: String(d.id),
        name: String(d.name ?? '').trim(),
        region_id: d.region_id != null ? String(d.region_id) : null,
        region_name:
          typeof d.region?.name === 'string' ? d.region.name.trim() : null,
        sato_code: d.sato_code != null ? String(d.sato_code) : null,
      }))
      .filter((d) => d.name);
    if (!rows.length) {
      throw new Error("tumanlar ro'yxati bo'sh (logistics)");
    }
    this.districtsCache = { at: Date.now(), rows };
    return rows;
  }

  // ───────────────────────── ulash ustasi ─────────────────────────

  /**
   * 1-qadam: yozuv YARATMASDAN ulanishni sinash. `integration_id` berilsa
   * (sozlamani tahrirlash) va kalit / havola kiritilmasa — saqlangani
   * ishlatiladi. CRM rad etsa ham 200: `{ ok:false, error }` (usta xabarni
   * shu bilan ko'rsatadi).
   */
  async connectTest(input: {
    provider?: string;
    base_url?: string;
    webhook_url?: string;
    token?: string;
    integration_id?: string;
  }) {
    const provider = input?.provider;
    if (!isCrmProvider(provider)) {
      this.fail("provider: 'amocrm' yoki 'bitrix24' bo'lishi kerak");
    }
    let stored: StoredCrmConfig | null = null;
    if (input.integration_id) {
      const loaded = await this.loadIntegration(input.integration_id);
      stored = loaded.cfg.provider === provider ? loaded.cfg : null;
    }
    let adapter: CrmAdapter;
    let baseUrl: string;
    try {
      if (provider === 'amocrm') {
        baseUrl = normalizeAmoBaseUrl(input.base_url || stored?.base_url);
        const token =
          String(input.token ?? '').trim() || this.box.decrypt(stored?.token);
        if (!token) throw new CrmConfigError('amoCRM kaliti kiritilmagan');
        adapter = this.adapters.create({ provider, base_url: baseUrl, token });
      } else {
        const normalized = normalizeBitrixWebhookUrl(
          input.webhook_url || this.box.decrypt(stored?.webhook_url),
        );
        baseUrl = normalized.base_url;
        adapter = this.adapters.create({
          provider,
          base_url: baseUrl,
          webhook_url: normalized.webhook_url,
        });
      }
    } catch (error) {
      return successRes({
        ok: false,
        provider,
        account_name: null,
        base_url: null,
        pipelines: [],
        error: this.humanizeError(provider, error),
      });
    }
    try {
      const account = await adapter.getAccount();
      const pipelines = await adapter.listPipelines();
      return successRes({
        ok: true,
        provider,
        account_name: account.name,
        base_url: baseUrl,
        pipelines,
        error: null,
      });
    } catch (error) {
      this.logger.warn(
        `CRM connect-test yiqildi (${provider}): ${(error as Error)?.message}`,
      );
      return successRes({
        ok: false,
        provider,
        account_name: null,
        base_url: baseUrl,
        pipelines: [],
        error: this.humanizeError(provider, error),
      });
    }
  }

  async pipelines(id: string) {
    const { cfg } = await this.loadIntegration(id);
    try {
      const pipelines = await this.adapterFor(cfg).listPipelines();
      return successRes({ provider: cfg.provider, pipelines });
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
  }

  async fields(id: string) {
    const { cfg } = await this.loadIntegration(id);
    try {
      const fields = await this.adapterFor(cfg).listFields();
      return successRes({
        provider: cfg.provider,
        fields,
        suggested_field_map: suggestFieldMap(cfg.provider, fields),
        field_map: cfg.field_map ?? {},
      });
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
  }

  /**
   * Tuman moslash oynasi. Ro'yxat maydoni bo'lsa — har bir variant, saqlangan
   * moslik yoki tavsiya bilan. Qo'shimcha: oxirgi «tuman moslanmagan»
   * bitimlardagi qiymatlar (matn maydoni uchun ham ishlaydi).
   */
  async districtSuggestions(id: string, fieldRefInput?: string) {
    const { integration, cfg } = await this.loadIntegration(id);
    const fieldRef = String(
      fieldRefInput ?? cfg.field_map?.district ?? '',
    ).trim();
    if (!fieldRef) {
      this.fail('Tuman maydoni tanlanmagan (field_map.district)');
    }
    let districts: ElchiDistrict[];
    try {
      districts = await this.loadDistricts();
    } catch (error) {
      this.fail((error as Error).message, 503);
    }
    let field: CrmField | undefined;
    try {
      field = (await this.adapterFor(cfg).listFields()).find(
        (f) => f.ref === fieldRef,
      );
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
    const valueMap = cfg.district_value_map ?? {};
    const byId = new Map(districts.map((d) => [d.id, d]));
    const describe = (value: string, enumId: string | null) => {
      const savedId =
        valueMap[value] ?? (enumId ? valueMap[enumId] : undefined);
      const saved = savedId ? byId.get(savedId) : undefined;
      if (saved) {
        return {
          value,
          enum_id: enumId,
          district_id: saved.id,
          district_name: saved.name,
          region_name: saved.region_name,
          match: 'saved' as const,
        };
      }
      const suggestion = suggestDistrict(value, districts);
      return {
        value,
        enum_id: enumId,
        district_id: suggestion.district?.id ?? null,
        district_name: suggestion.district?.name ?? null,
        region_name: suggestion.district?.region_name ?? null,
        match: suggestion.match,
      };
    };
    const items = (field?.enums ?? []).map((e) => describe(e.value, e.id));

    const recent = await this.eventRepo.find({
      where: {
        integration_id: String(integration.id),
        status: 'skipped',
        reason: 'district_unresolved',
      },
      order: { updatedAt: 'DESC' },
      take: 200,
    });
    const listed = new Set(items.map((i) => i.value));
    const unresolved = [
      ...new Set(
        recent
          .map((row) => row.meta?.district_value)
          .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          .filter((v) => !listed.has(v)),
      ),
    ]
      .slice(0, 50)
      .map((value) => describe(value, null));

    return successRes({
      field_ref: fieldRef,
      field_name: field?.name ?? null,
      is_list: Boolean(field?.enums?.length),
      items,
      unresolved_values: unresolved,
      total: items.length,
      matched: items.filter((i) => i.district_id).length,
      districts_total: districts.length,
    });
  }

  /**
   * «Oxirgi bitimda sinab ko'rish» — bitim xaritalanadi, buyurtma
   * YARATILMAYDI (`order.receive_external` chaqirilmaydi).
   */
  async preview(id: string, dealIdInput?: string) {
    const { cfg } = await this.loadIntegration(id);
    const dealIdGiven = String(dealIdInput ?? '').trim();
    if (dealIdGiven && !/^\d{1,20}$/.test(dealIdGiven)) {
      this.fail("deal_id noto'g'ri");
    }
    if (!dealIdGiven && !cfg.create_stage_id) {
      this.fail("Yaratish bosqichi tanlanmagan — bitim id'sini kiriting");
    }
    const adapter = this.adapterFor(cfg);
    let dealId: string | null = dealIdGiven || null;
    try {
      if (!dealId) {
        dealId = await adapter.findLatestDealId(
          this.pipelineOf(cfg),
          String(cfg.create_stage_id),
        );
      }
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
    if (!dealId) {
      return successRes({
        deal: null,
        order_preview: null,
        missing: [],
        reason: 'no_deal',
        reason_text: "Bu bosqichda hozircha bitim yo'q",
        detail: null,
      });
    }
    let deal;
    try {
      deal = await adapter.getDeal(dealId);
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
    let districts: ElchiDistrict[];
    try {
      districts = await this.loadDistricts();
    } catch (error) {
      this.fail((error as Error).message, 503);
    }
    const result = buildCrmOrderDraft(deal, cfg, districts);
    return successRes({
      deal: {
        id: deal.id,
        name: deal.name,
        url: deal.url,
        pipeline_id: deal.pipeline_id,
        stage_id: deal.stage_id,
        in_create_stage:
          Boolean(cfg.create_stage_id) && deal.stage_id === cfg.create_stage_id,
      },
      order_preview: {
        customer_name: result.draft.customer_name,
        phone: result.draft.phone ?? result.draft.phone_raw,
        extra_phone: result.draft.extra_phone,
        address: result.draft.address,
        district_value: result.draft.district_value,
        district_id: result.draft.district_id,
        district_name: result.draft.district_name,
        total_price: result.draft.total_price,
        items: result.draft.items,
        comment: result.draft.comment,
      },
      missing: result.missing,
      reason: result.reason,
      reason_text: result.reason ? CRM_SKIP_REASON_TEXT[result.reason] : null,
      detail: result.detail,
    });
  }

  /** Maxfiy havola (`PUBLIC_API_BASE_URL/webhooks/crm/<slug>/<kalit>`). */
  private async inboundUrl(
    integration: ExternalIntegration,
    cfg: StoredCrmConfig,
  ): Promise<string> {
    const base = this.publicBaseUrl();
    if (!base) {
      this.fail(
        "PUBLIC_API_BASE_URL sozlanmagan — CRM xabar yuboradigan manzil noma'lum",
        503,
      );
    }
    let token = this.box.decrypt(cfg.inbound_token);
    if (!token) {
      token = generateCrmInboundToken();
      await this.saveConfig(integration, {
        ...cfg,
        inbound_token: this.box.encrypt(token),
      });
    }
    return `${base}/webhooks/crm/${encodeURIComponent(integration.slug)}/${token}`;
  }

  async installWebhook(id: string) {
    const { integration, cfg } = await this.loadIntegration(id);
    const url = await this.inboundUrl(
      integration,
      integration.crm_config ?? cfg,
    );
    const current = integration.crm_config ?? cfg;
    if (cfg.provider === 'bitrix24') {
      return successRes({
        provider: cfg.provider,
        installed: false,
        manual: true,
        url,
        events: ['ONCRMDEALADD', 'ONCRMDEALUPDATE'],
        instructions: [
          'Bitrix24 → Dasturchilar uchun (Разработчикам) → Boshqa → Chiquvchi webhook.',
          `«Обработчик» maydoniga shu manzilni qo'ying: ${url}`,
          'Hodisalar: ONCRMDEALADD (bitim yaratildi) va ONCRMDEALUPDATE (bitim yangilandi).',
          "Saqlang va Bitrix24 ko'rsatgan «Токен приложения» (application_token) ni Elchi sozlamasiga kiriting.",
        ],
      });
    }
    try {
      await this.adapterFor(current).installWebhook(url);
    } catch (error) {
      this.crmFail(cfg.provider, error);
    }
    const installedAt = new Date().toISOString();
    await this.saveConfig(integration, {
      ...current,
      webhook_destination: this.box.encrypt(url),
      webhook_installed_at: installedAt,
    });
    return successRes({
      provider: cfg.provider,
      installed: true,
      manual: false,
      url: maskInboundUrl(url),
      events: ['add_lead', 'status_lead'],
      installed_at: installedAt,
    });
  }

  async uninstallWebhook(id: string) {
    const { integration, cfg } = await this.loadIntegration(id);
    if (cfg.provider === 'bitrix24') {
      await this.saveConfig(integration, {
        ...cfg,
        webhook_installed_at: null,
      });
      return successRes({
        provider: cfg.provider,
        uninstalled: false,
        manual: true,
        instructions: [
          "Bitrix24 → Dasturchilar uchun → Chiquvchi webhook ro'yxatidan Elchi manzilini o'chiring.",
        ],
      });
    }
    const destination =
      this.box.decrypt(cfg.webhook_destination) ??
      (await this.inboundUrl(integration, cfg));
    try {
      await this.adapterFor(cfg).uninstallWebhook(destination);
    } catch (error) {
      // Allaqachon o'chirilgan bo'lsa ham bizdagi belgi tozalanadi.
      if (!(error instanceof CrmApiError && error.isNotFound)) {
        this.crmFail(cfg.provider, error);
      }
    }
    await this.saveConfig(integration, {
      ...(integration.crm_config ?? cfg),
      webhook_destination: null,
      webhook_installed_at: null,
    });
    return successRes({
      provider: cfg.provider,
      uninstalled: true,
      manual: false,
    });
  }

  // ───────────────────────── kiruvchi xabar ─────────────────────────

  /**
   * `POST /webhooks/crm/:slug/:token` (JWT'siz). Javob TEZ: bitimlar fonda
   * ishlanadi. amoCRM 2 soniyada javob kutadi va ketma-ket xatolarda
   * webhookni o'chirib qo'yadi.
   *
   * Kodlar: 404 — slug yoki kalit noto'g'ri (qaysi biri — aytilmaydi);
   * 401/403 — Bitrix24 `application_token` / portal yoki amoCRM akkaunti
   * mos emas; 400 — tana o'qilmadi; 200 — qabul qilindi (yoki ulanish
   * o'chiq / sozlanmagan — CRM qayta yubormasin).
   */
  async receiveWebhook(input: {
    slug?: string;
    token?: string;
    raw_body_base64?: string;
    content_type?: string | null;
  }): Promise<{
    ok: boolean;
    code: number;
    accepted: number;
    reason: string | null;
  }> {
    const slug = String(input?.slug ?? '').trim();
    const token = String(input?.token ?? '').trim();
    const notFound = { ok: false, code: 404, accepted: 0, reason: 'not_found' };
    if (!slug || slug.length > 128 || !token || token.length > 128) {
      return notFound;
    }
    const integration = await this.integrationRepo.findOne({
      where: { slug, isDeleted: false },
    });
    const cfg = integration?.crm_config ?? null;
    const expected = cfg ? this.box.decrypt(cfg.inbound_token) : null;
    if (
      !integration ||
      !cfg ||
      !isCrmProvider(cfg.provider) ||
      !expected ||
      !constantTimeEquals(token, expected)
    ) {
      return notFound;
    }

    if (
      integration.is_active === false ||
      integration.webhook_enabled === false
    ) {
      return { ok: true, code: 200, accepted: 0, reason: 'inactive' };
    }

    const raw = Buffer.from(String(input.raw_body_base64 ?? ''), 'base64');
    const body = parseCrmWebhookBody(raw, input.content_type);
    if (!body) {
      return { ok: false, code: 400, accepted: 0, reason: 'unreadable_body' };
    }
    const parsed = extractCrmWebhookEvents(cfg.provider, body);

    if (cfg.provider === 'amocrm' && parsed.amo_subdomain) {
      const host = safeHost(cfg.base_url);
      if (host && host.split('.')[0] !== parsed.amo_subdomain.toLowerCase()) {
        this.logger.warn(
          `CRM webhook ${slug}: amoCRM akkaunti mos emas (${parsed.amo_subdomain})`,
        );
        return {
          ok: false,
          code: 403,
          accepted: 0,
          reason: 'account_mismatch',
        };
      }
    }
    if (cfg.provider === 'bitrix24') {
      const expectedApp = this.box.decrypt(cfg.bitrix_application_token);
      if (
        expectedApp &&
        (!parsed.bitrix_application_token ||
          !constantTimeEquals(parsed.bitrix_application_token, expectedApp))
      ) {
        this.logger.warn(
          `CRM webhook ${slug}: Bitrix24 application_token mos emas`,
        );
        return {
          ok: false,
          code: 401,
          accepted: 0,
          reason: 'bad_application_token',
        };
      }
      const host = safeHost(cfg.base_url);
      if (
        parsed.bitrix_domain &&
        host &&
        parsed.bitrix_domain.toLowerCase() !== host
      ) {
        this.logger.warn(
          `CRM webhook ${slug}: Bitrix24 portali mos emas (${parsed.bitrix_domain})`,
        );
        return { ok: false, code: 403, accepted: 0, reason: 'portal_mismatch' };
      }
      if (!cfg.webhook_installed_at) {
        // Birinchi to'g'ri xabar — chiquvchi webhook qo'lda sozlangan.
        await this.saveConfig(integration, {
          ...cfg,
          webhook_installed_at: new Date().toISOString(),
        }).catch(() => undefined);
      }
    }

    if (!crmInboundReady(cfg) || !integration.market_id) {
      return { ok: true, code: 200, accepted: 0, reason: 'not_configured' };
    }
    if (!parsed.events.length) {
      return { ok: true, code: 200, accepted: 0, reason: 'no_deals' };
    }

    const integrationId = String(integration.id);
    const pipeline = this.pipelineOf(cfg);
    let accepted = 0;
    for (const ev of parsed.events) {
      // amoCRM xabarida voronka va bosqich bor — API'siz saralanadi.
      if (pipeline && ev.pipeline_id && ev.pipeline_id !== pipeline) continue;
      if (ev.stage_id && ev.stage_id !== cfg.create_stage_id) {
        await this.recordOutcome(integrationId, ev.deal_id, ev.event, {
          status: 'ignored',
          reason: 'wrong_stage',
          stage_id: ev.stage_id,
        });
        continue;
      }
      const existing = await this.eventRepo.findOne({
        where: { integration_id: integrationId, deal_id: ev.deal_id },
      });
      if (existing?.status === 'created') continue;
      if (!existing) {
        await this.recordOutcome(integrationId, ev.deal_id, ev.event, {
          status: 'pending',
          stage_id: ev.stage_id ?? null,
        });
      }
      accepted += 1;
      this.scheduleDeal(integrationId, ev.deal_id, ev.event);
    }
    return { ok: true, code: 200, accepted, reason: null };
  }

  private scheduleDeal(
    integrationId: string,
    dealId: string,
    trigger: string,
  ): void {
    const key = `${integrationId}:${dealId}`;
    if (this.queuedDeals.has(key)) return;
    this.queuedDeals.add(key);
    const queuedBefore = this.queued.get(integrationId) ?? 0;
    this.schedule(integrationId, () => {
      this.queuedDeals.delete(key);
      return this.processDealById(integrationId, dealId, trigger);
    });
    // Navbat to'la — vazifa qo'yilmadi; kalit ham qolmasin.
    if ((this.queued.get(integrationId) ?? 0) === queuedBefore) {
      this.queuedDeals.delete(key);
    }
  }

  /** Ulanish bo'yicha KETMA-KET fon ishi (CRM tezlik chegarasi, tartib). */
  private schedule(integrationId: string, task: () => Promise<unknown>): void {
    const count = this.queued.get(integrationId) ?? 0;
    if (count >= MAX_QUEUED_PER_INTEGRATION) {
      // `pending` qatori qoladi — rejalashtiruvchi keyinroq yakunlaydi.
      return;
    }
    this.queued.set(integrationId, count + 1);
    const prev = this.chains.get(integrationId) ?? Promise.resolve();
    const next = prev
      .then(task)
      .then(
        () => undefined,
        (error: unknown) => {
          this.logger.error(
            `CRM bitimini ishlash yiqildi (integration=${integrationId}): ${
              (error as Error)?.message ?? String(error)
            }`,
          );
        },
      )
      .finally(() => {
        const left = (this.queued.get(integrationId) ?? 1) - 1;
        if (left <= 0) this.queued.delete(integrationId);
        else this.queued.set(integrationId, left);
        if (this.chains.get(integrationId) === next) {
          this.chains.delete(integrationId);
        }
      });
    this.chains.set(integrationId, next);
  }

  /** Testlar va to'xtash uchun: fon ishlari tugashini kutish. */
  async drain(): Promise<void> {
    while (this.chains.size) {
      await Promise.all([...this.chains.values()]);
    }
  }

  private async processDealById(
    integrationId: string,
    dealId: string,
    trigger: string,
  ): Promise<CrmDealEvent | null> {
    const integration = await this.integrationRepo.findOne({
      where: { id: integrationId, isDeleted: false },
    });
    if (!integration || !isCrmProvider(integration.crm_config?.provider)) {
      return null;
    }
    return this.processDeal(integration, dealId, trigger);
  }

  /**
   * Bitta bitim: API'dan o'qish → voronka / bosqich → xarita → dublikat
   * to'sig'i → buyurtma. Har natija `crm_deal_events` ga yoziladi.
   */
  async processDeal(
    integration: ExternalIntegration,
    dealId: string,
    trigger: string,
  ): Promise<CrmDealEvent> {
    const integrationId = String(integration.id);
    const cfg = integration.crm_config as StoredCrmConfig;
    const record = (outcome: DealOutcome) =>
      this.recordOutcome(integrationId, dealId, trigger, outcome);

    if (integration.is_active === false) {
      return record({ status: 'skipped', reason: 'integration_inactive' });
    }
    if (!crmInboundReady(cfg) || !integration.market_id) {
      return record({ status: 'skipped', reason: 'not_configured' });
    }

    let deal;
    try {
      deal = await this.adapterFor(cfg).getDeal(dealId);
    } catch (error) {
      if (error instanceof CrmApiError && error.isNotFound) {
        return record({ status: 'ignored', reason: 'deal_not_found' });
      }
      return record({
        status: 'skipped',
        reason: 'api_error',
        detail: this.humanizeError(cfg.provider, error),
      });
    }
    const base: Pick<DealOutcome, 'deal_name' | 'stage_id'> = {
      deal_name: deal.name,
      stage_id: deal.stage_id,
    };
    const pipeline = this.pipelineOf(cfg);
    if (pipeline && deal.pipeline_id !== pipeline) {
      return record({ ...base, status: 'ignored', reason: 'wrong_pipeline' });
    }
    if (deal.stage_id !== cfg.create_stage_id) {
      return record({ ...base, status: 'ignored', reason: 'wrong_stage' });
    }

    let districts: ElchiDistrict[];
    try {
      districts = await this.loadDistricts();
    } catch (error) {
      return record({
        ...base,
        status: 'skipped',
        reason: 'order_error',
        detail: (error as Error).message,
      });
    }
    const draft = buildCrmOrderDraft(deal, cfg, districts);
    if (draft.reason) {
      return record({
        ...base,
        status: 'skipped',
        reason: draft.reason,
        detail: draft.detail,
        meta: draft.meta,
      });
    }

    const ref = await this.claimDeal(integrationId, deal.id, deal.stage_id);
    if (!ref) {
      return record({ ...base, status: 'ignored', reason: 'duplicate' });
    }

    try {
      const res = await this.receiveExternal(integrationId, [
        draftToExternalOrder(deal.id, draft.draft),
      ]);
      if (res === null) {
        // Buyurtma yaratilgan bo'lishi mumkin — band qilish SAQLANADI.
        return record({
          ...base,
          status: 'skipped',
          reason: 'order_timeout',
          detail: 'Buyurtma xizmati 30 soniyada javob bermadi',
        });
      }
      const created = res?.data?.created ?? [];
      const skipped = res?.data?.skipped ?? [];
      if (created.length) {
        const orderId = String(created[0].id);
        await this.dealRefRepo
          .update({ id: ref.id }, { order_id: orderId })
          .catch(() => undefined);
        await this.activityLog
          .log({
            entity_type: 'Order',
            entity_id: orderId,
            action: ActivityAction.CREATED,
            new_value: {
              source: 'crm_connector',
              provider: cfg.provider,
              integration: integration.slug,
              deal_id: deal.id,
              stage: deal.stage_id,
            },
            metadata: { integration_id: integrationId },
          })
          .catch(() => undefined);
        return record({ ...base, status: 'created', order_id: orderId });
      }
      const reason = String(skipped[0]?.reason ?? 'unknown');
      if (reason === 'already_exists') {
        return record({ ...base, status: 'ignored', reason: 'duplicate' });
      }
      await this.releaseDeal(ref.id);
      const mapped: CrmSkipReason = ORDER_SKIP_REASONS.has(reason)
        ? (reason as CrmSkipReason)
        : 'order_error';
      return record({
        ...base,
        status: 'skipped',
        reason: mapped,
        detail: mapped === 'order_error' ? `order-service: ${reason}` : null,
      });
    } catch (error) {
      await this.releaseDeal(ref.id);
      const closed = readOrderIntakeClosed(error);
      if (closed) {
        return record({
          ...base,
          status: 'skipped',
          reason: 'intake_closed',
          detail: closed.reopens_at
            ? `Qabul ${closed.reopens_at} da ochiladi`
            : (closed.message ?? null),
        });
      }
      return record({
        ...base,
        status: 'skipped',
        reason: 'order_error',
        detail: String((error as Error)?.message ?? error).slice(0, 300),
      });
    }
  }

  private async receiveExternal(
    integrationId: string,
    orders: Array<Record<string, unknown>>,
  ): Promise<{
    data?: {
      created?: Array<{ id: string; external_id: string | null }>;
      skipped?: Array<{ external_id: string | null; reason: string }>;
    };
  } | null> {
    try {
      return await firstValueFrom(
        this.orderClient
          .send(
            { cmd: 'order.receive_external' },
            {
              integration_id: integrationId,
              orders,
              // Qat'iy rejim (taxminsiz) + sukut kalitlari (xaritani biz qildik).
              options: { strict: true, normalized: true },
            },
          )
          .pipe(timeout(30_000)),
      );
    } catch (error) {
      if (error instanceof TimeoutError) return null;
      throw error;
    }
  }

  /** `inbound_deal_refs` — UNIQUE (integration, deal): dublikatning qat'iy to'sig'i. */
  private async claimDeal(
    integrationId: string,
    dealId: string,
    stage: string | null,
  ): Promise<InboundDealRef | null> {
    try {
      return await this.dealRefRepo.save(
        this.dealRefRepo.create({
          integration_id: integrationId,
          deal_id: dealId,
          order_id: null,
          stage,
        }),
      );
    } catch (error) {
      const code =
        (error as { code?: string })?.code ??
        (error as { driverError?: { code?: string } })?.driverError?.code;
      if (code === '23505') return null;
      throw error;
    }
  }

  private async releaseDeal(id: string): Promise<void> {
    // Haqiqiy o'chirish — UNIQUE indeks soft-delete'ni bilmaydi.
    await this.dealRefRepo.delete({ id }).catch(() => undefined);
  }

  /**
   * Natijani yozish — bitta bitim, bitta qator. `created` qatori boshqa
   * natija bilan ALMASHTIRILMAYDI (bitim keyin boshqa bosqichlarga o'tadi —
   * bu buyurtmani bekor qilmaydi).
   */
  private async recordOutcome(
    integrationId: string,
    dealId: string,
    trigger: string,
    outcome: DealOutcome,
  ): Promise<CrmDealEvent> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await this.eventRepo.findOne({
        where: { integration_id: integrationId, deal_id: dealId },
      });
      if (existing?.status === 'created' && outcome.status !== 'created') {
        return existing;
      }
      const values = {
        status: outcome.status,
        reason: outcome.reason ?? null,
        detail: outcome.detail ? String(outcome.detail).slice(0, 300) : null,
        meta: outcome.meta ?? null,
        order_id: outcome.order_id ?? null,
        stage_id: outcome.stage_id ?? existing?.stage_id ?? null,
        deal_name:
          (outcome.deal_name ?? existing?.deal_name ?? null)?.slice(0, 255) ??
          null,
        event: String(trigger ?? '').slice(0, 16) || null,
      };
      if (existing) {
        Object.assign(existing, values, {
          attempts:
            outcome.status === 'pending'
              ? existing.attempts
              : Number(existing.attempts ?? 0) + 1,
        });
        return this.eventRepo.save(existing);
      }
      try {
        return await this.eventRepo.save(
          this.eventRepo.create({
            integration_id: integrationId,
            deal_id: dealId,
            ...values,
            attempts: outcome.status === 'pending' ? 0 : 1,
          }),
        );
      } catch (error) {
        const code =
          (error as { code?: string })?.code ??
          (error as { driverError?: { code?: string } })?.driverError?.code;
        // Bir vaqtda kelgan ikkinchi xabar — mavjud qatorni yangilaymiz.
        if (code !== '23505' || attempt > 0) throw error;
      }
    }
    throw new Error("crm_deal_events: yozib bo'lmadi");
  }

  // ───────────────────────── natija CRM'ga ─────────────────────────

  /**
   * Status navbati qatori → CRM: bitimni `result_stage_map[action]`
   * bosqichiga o'tkazish (`null` — o'tkazilmaydi) va `add_note` bo'lsa izoh
   * («Elchi #58420: sotildi, 250 000 so'm»). Xato — `CrmApiError`
   * (navbat qayta urinadi, `describeSyncFailure` sababni o'qiydi).
   */
  async sendResult(
    integration: ExternalIntegration,
    queue: Pick<SyncQueue, 'order_id' | 'external_order_id' | 'action'>,
  ) {
    const cfg = integration.crm_config;
    if (!cfg || !isCrmProvider(cfg.provider)) {
      throw new CrmConfigError("Bu ulanishda CRM ulagichi yo'q");
    }
    const dealId = String(queue.external_order_id ?? '').trim();
    if (!dealId) throw new CrmConfigError("Bitim id'si yo'q (external_id)");
    const action = String(queue.action ?? '').toLowerCase();
    const stage = crmResultStage(cfg, action);
    const adapter = this.adapterFor(cfg);
    let note: string | null = null;
    if (stage) {
      await adapter.moveDeal(dealId, stage, this.pipelineOf(cfg));
    }
    if (cfg.add_note) {
      note = await this.resultNote(queue.order_id, action);
      await adapter.addNote(dealId, note);
    }
    return successRes({
      provider: cfg.provider,
      deal_id: dealId,
      action,
      stage_id: stage,
      note,
    });
  }

  private async resultNote(
    orderId: string | null,
    action: string,
  ): Promise<string> {
    const label = RESULT_LABEL[action] ?? action;
    let amount: number | null = null;
    if (orderId) {
      try {
        const res = await firstValueFrom(
          this.orderClient
            .send<Record<string, any>>(
              { cmd: 'order.find_by_id' },
              { id: orderId },
            )
            .pipe(timeout(8000)),
        );
        const order = (res?.data ?? res) as Record<string, any> | null;
        const total = Number(order?.total_price);
        amount = Number.isFinite(total) && total > 0 ? total : null;
      } catch {
        amount = null;
      }
    }
    return `Elchi #${orderId ?? '—'}: ${label}${
      amount !== null ? `, ${formatSom(amount)} so'm` : ''
    }`;
  }

  // ───────────────────────── CRM sahifasi ─────────────────────────

  async summary(id: string) {
    const { integration, cfg } = await this.loadIntegration(id);
    const integrationId = String(integration.id);
    const since = new Date(Date.now() - DAY_MS);
    const countStatus = (status: CrmDealEventStatus) =>
      this.eventRepo.count({
        where: {
          integration_id: integrationId,
          status,
          updatedAt: MoreThanOrEqual(since),
        },
      });
    const [created, skipped, pending, sent, failed] = await Promise.all([
      countStatus('created'),
      countStatus('skipped'),
      countStatus('pending'),
      this.syncQueueRepo.count({
        where: {
          integration_id: integrationId,
          status: 'completed' as SyncQueue['status'],
          synced_at: MoreThanOrEqual(since),
          isDeleted: false,
        },
      }),
      this.syncQueueRepo.count({
        where: {
          integration_id: integrationId,
          status: In([
            'failed',
            'permanently_failed',
          ]) as unknown as SyncQueue['status'],
          updatedAt: MoreThanOrEqual(since),
          isDeleted: false,
        },
      }),
    ]);
    return successRes({
      period_hours: 24,
      deals_received: created + skipped + pending,
      orders_created: created,
      skipped,
      pending,
      results_sent: sent,
      results_failed: failed,
      provider: cfg.provider,
      ready: crmInboundReady(cfg) && Boolean(integration.market_id),
      webhook_installed: Boolean(cfg.webhook_installed_at),
    });
  }

  async listDealEvents(
    id: string,
    query: { status?: string; page?: number | string; limit?: number | string },
  ) {
    const { integration, cfg } = await this.loadIntegration(id);
    const status = String(query?.status ?? 'skipped').toLowerCase();
    const allowed = ['skipped', 'created', 'ignored', 'pending', 'all'];
    if (!allowed.includes(status)) {
      this.fail(`status: ${allowed.join(' | ')}`);
    }
    const page = Math.max(1, Math.floor(Number(query?.page) || 1));
    const limit = Math.min(
      100,
      Math.max(1, Math.floor(Number(query?.limit) || 20)),
    );
    const [rows, total] = await this.eventRepo.findAndCount({
      where: {
        integration_id: String(integration.id),
        ...(status === 'all' ? {} : { status: status as CrmDealEventStatus }),
      },
      order: { updatedAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return successRes({
      items: rows.map((row) => this.toEventView(cfg, row)),
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  }

  private toEventView(cfg: StoredCrmConfig, row: CrmDealEvent) {
    const reason = row.reason as CrmSkipReason | null;
    return {
      id: String(row.id),
      deal_id: row.deal_id,
      deal_name: row.deal_name,
      deal_url: this.dealUrl(cfg, row.deal_id),
      status: row.status,
      reason,
      reason_text: reason ? (CRM_SKIP_REASON_TEXT[reason] ?? reason) : null,
      detail: row.detail,
      meta: row.meta,
      order_id: row.order_id ? String(row.order_id) : null,
      stage_id: row.stage_id,
      attempts: row.attempts,
      retryable: Boolean(reason && CRM_RETRYABLE_REASONS.has(reason)),
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  /** Operator xaritani tuzatgach — bitimni qayta ishlash (sinxron). */
  async reprocessDealEvent(id: string, eventId: string) {
    const { integration, cfg } = await this.loadIntegration(id);
    if (!/^\d{1,19}$/.test(String(eventId ?? ''))) {
      this.fail("eventId noto'g'ri");
    }
    const row = await this.eventRepo.findOne({
      where: { id: String(eventId), integration_id: String(integration.id) },
    });
    if (!row) this.fail('Bitim yozuvi topilmadi', 404);
    if (row.status === 'created') {
      this.fail(
        `Bu bitimdan buyurtma allaqachon yaratilgan (#${row.order_id ?? '—'})`,
        409,
      );
    }
    if (!crmInboundReady(cfg) || !integration.market_id) {
      this.fail(CRM_SKIP_REASON_TEXT.not_configured);
    }
    const result = await this.processDeal(
      integration,
      row.deal_id,
      'reprocess',
    );
    return successRes(this.toEventView(cfg, result));
  }

  // ───────────────────────── rejalashtiruvchi ─────────────────────────

  /**
   * (1) Osilib qolgan `pending` (jarayon qayta ishga tushgan) va (2)
   * vaqtinchalik sabab bilan o'tkazilgan bitimlarni (CRM / buyurtma xizmati
   * xatosi, kunlik qabul yopilgan) qayta ishlaydi: oraliq 15 daqiqadan
   * boshlab ikki barobar (≤ 6 soat), ko'pi bilan 8 urinish.
   */
  async retryDue(now: Date = new Date()): Promise<number> {
    const pending = await this.eventRepo.find({
      where: {
        status: 'pending',
        updatedAt: LessThan(new Date(now.getTime() - PENDING_STALE_MS)),
      },
      order: { updatedAt: 'ASC' },
      take: 50,
    });
    const retryable = await this.eventRepo.find({
      where: {
        status: 'skipped',
        reason: In([...CRM_RETRYABLE_REASONS]),
        attempts: LessThan(RETRY_MAX_ATTEMPTS),
        updatedAt: LessThan(new Date(now.getTime() - RETRY_BASE_MS)),
      },
      order: { updatedAt: 'ASC' },
      take: 50,
    });
    const due = [
      ...pending,
      ...retryable.filter((row) => {
        const wait = Math.min(
          RETRY_BASE_MS * 2 ** Math.max(0, Number(row.attempts ?? 1) - 1),
          RETRY_MAX_MS,
        );
        return now.getTime() - new Date(row.updatedAt).getTime() >= wait;
      }),
    ];
    for (const row of due) {
      this.scheduleDeal(
        String(row.integration_id),
        row.deal_id,
        row.status === 'pending' ? 'pending' : 'retry',
      );
    }
    return due.length;
  }

  /** 30 kundan eski qatorlar — partiyalab. */
  async purgeExpired(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - CRM_DEAL_EVENT_RETENTION_DAYS * DAY_MS,
    );
    let deleted = 0;
    for (let batch = 0; batch < 20; batch++) {
      const rows = await this.eventRepo.find({
        select: { id: true },
        where: { updatedAt: LessThan(cutoff) },
        order: { id: 'ASC' },
        take: 5000,
      });
      if (!rows.length) break;
      const res = await this.eventRepo.delete({
        id: In(rows.map((r) => String(r.id))),
      });
      deleted += res.affected ?? rows.length;
      if (rows.length < 5000) break;
    }
    return deleted;
  }
}

function safeHost(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** Javobda maxfiy kalitning faqat boshi ko'rinadi. */
export function maskInboundUrl(url: string): string {
  return url.replace(/\/([^/]{6})[^/]+$/, '/$1…');
}

/**
 * 3-qadam «Taxmin qilib to'ldirdik»: sukut xaritasi + maydon nomlari
 * bo'yicha (manzil, tuman, viloyat, izoh). Operator tekshiradi.
 */
export function suggestFieldMap(
  provider: CrmProvider,
  fields: CrmField[],
): CrmFieldMap {
  const map: CrmFieldMap =
    provider === 'amocrm'
      ? {
          customer_name: 'contact.name',
          phone: 'contact.PHONE',
          total_price: 'lead.price',
        }
      : {
          customer_name: 'contact.FULL_NAME',
          phone: 'contact.PHONE',
          total_price: 'deal.OPPORTUNITY',
          comment: 'deal.COMMENTS',
        };
  const custom = fields.filter(
    (f) => f.ref.includes('.cf.') || f.ref.includes('.UF_CRM_'),
  );
  const find = (re: RegExp, preferList = false) => {
    const hits = custom.filter((f) => re.test(f.name));
    return (
      (preferList ? hits.find((f) => f.enums?.length) : undefined) ??
      hits.find((f) => f.entity === 'deal') ??
      hits[0]
    )?.ref;
  };
  const address = find(/manzil|адрес|address|адресс/i);
  const district = find(/tuman|район|district|туман/i, true);
  const region = find(/viloyat|област|region|вилоят/i, true);
  const comment = find(/izoh|комментар|comment|примечан/i);
  if (address) map.address = address;
  else if (provider === 'bitrix24') map.address = 'contact.ADDRESS';
  if (district) map.district = district;
  if (region) map.region = region;
  if (comment) map.comment = comment;
  if (fields.some((f) => f.ref === 'products')) map.items = 'products';
  return map;
}
