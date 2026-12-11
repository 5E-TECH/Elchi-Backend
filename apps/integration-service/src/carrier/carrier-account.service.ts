import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ClientProxy, RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import {
  ActivityAction,
  ActivityLogService,
  CARRIER_COURIER_STATUS_DEFAULTS,
  type CarrierStatusMap,
  IP_ALLOWLIST_MAX_ENTRIES,
  Roles,
  Status,
  normalizeIpAllowlistRules,
  parseCarrierStatusMap,
  rmqSend,
  sanitizeCarrierStatusMap,
} from '@app/common';
import { CarrierAccount } from '../entities/carrier-account.entity';
import { ExternalIntegration } from '../entities/external-integration.entity';
import { errorRes, successRes } from '../../../../libs/common/helpers/response';
import { CarrierAdminNotifier } from './carrier-admin-notifier';

type Requester = { id?: string; roles?: string[] } | null | undefined;

/** Guard'ga qaytadigan ma'lumot — `CarrierApiKeyGuard` qaror qiladi. */
export type CarrierKeyValidation = {
  id: string;
  name: string;
  is_active: boolean;
  ip_allowlist: string[] | null;
  courier_user_id: string;
  /**
   * Bog'langan kurier HOZIR faolmi (role = courier, status = active,
   * o'chirilmagan). `false` — guard 403 qaytaradi. Faqat `is_active` akkaunt
   * uchun tekshiriladi (o'chiq akkaunt baribir 403).
   */
  courier_active: boolean;
  /**
   * `status: rollback` shu kompaniyaga ruxsatmi (sukut `false`). Akkaunt
   * qatori har so'rovda bazadan o'qiladi (kesh YO'Q) — admin toggle'i
   * keyingi so'rovdan kuchga kiradi.
   */
  rollback_enabled: boolean;
  /**
   * Courier API status lug'ati (`null` — standart lug'at). Har so'rovda
   * qatordan o'qiladi (kesh yo'q) — admin o'zgartirsa keyingi so'rovdan
   * kuchga kiradi. Yaroqsiz qatorlar tashlanadi (`sanitizeCarrierStatusMap`).
   */
  status_map: CarrierStatusMap | null;
  /**
   * Joriy kalitning BARMOQ IZI — `POST /carrier/auth/token` (Olcha uslubidagi
   * JWT) tokeniga yoziladi. Har Bearer so'rovida `validate_token` uni bazadagi
   * joriy kalitdan qayta hisoblab solishtiradi: kalit almashtirilsa (rotate)
   * eski tokenlar 1 soat kutmasdan DARHOL bekor bo'ladi. Kalitning o'zi ham,
   * hash'i ham tashqariga chiqmaydi (`carrierTokenFingerprint`).
   */
  token_fp: string;
};

/**
 * Kalit hash'idan token barmoq izi (domen ajratilgan SHA-256, 32 hex).
 *
 * Nega hash'ning o'zi emas: JWT tanasi mijozga ochiq (base64). Barmoq izi
 * faqat «token shu kalit bilan olinganmi» degan savolga javob beradi — undan
 * kalitni ham, `api_key_hash` ni ham tiklab bo'lmaydi.
 */
export function carrierTokenFingerprint(apiKeyHash: string): string {
  return createHash('sha256')
    .update(`elchi:carrier-token-fp:v1:${apiKeyHash}`)
    .digest('hex')
    .slice(0, 32);
}

/** «Yangi kuryer» (`POST /admin/carriers { courier }`) xom kiritmasi. */
type NewCourierInput = {
  name?: unknown;
  phone?: unknown;
  tariff_home?: unknown;
  tariff_center?: unknown;
};

/** Ro'yxat va javoblardagi xavfsiz ko'rinish (hash hech qachon chiqmaydi). */
type CarrierAccountView = {
  id: string;
  name: string;
  courier_user_id: string;
  ip_allowlist: string[] | null;
  is_active: boolean;
  /** Yashirin rollback ruxsati — faqat admin ko'radi (`/admin/carriers`). */
  rollback_enabled: boolean;
  /** Status lug'ati; `null` — standart (`CARRIER_COURIER_STATUS_DEFAULTS`). */
  status_map: CarrierStatusMap | null;
  createdAt: Date;
  updatedAt: Date;
};

/** `update` da o'zgartirish mumkin bo'lgan ustunlar (kurier va kalit — yo'q). */
type CarrierAccountEditable = Pick<
  CarrierAccount,
  'name' | 'ip_allowlist' | 'rollback_enabled' | 'status_map'
>;

type IdentityUser = {
  id: string;
  name?: string | null;
  role?: string;
  status?: string;
};

/**
 * Admin yaratish yo'li: identity'ga ≈6.5 s dan oshmaymiz — gateway
 * `POST /admin/carriers` 20 s kutadi. Ilgari 5 s × 2 urinish ≈ 10.2 s edi va
 * gateway 10 s da voz kechgach ham akkaunt YARATILIB, bir martalik kalit
 * hech kimga yetmay yo'qolardi.
 */
const IDENTITY_ADMIN_OPTS = { timeoutMs: 3000, retries: 1, deadlineMs: 6500 };
/**
 * Har so'rovdagi kurier tekshiruvi: guard `validate_key` ni 5 s kutadi —
 * identity'ga bitta qisqa urinish, natija keshlanadi.
 */
const IDENTITY_KEY_CHECK_OPTS = { timeoutMs: 2500, retries: 0 };
/** Kurier holati keshi. Bloklangan kurier kaliti ko'pi bilan shuncha ishlaydi. */
const COURIER_STATE_TTL_MS = 30_000;
const COURIER_STATE_CACHE_MAX = 1000;

/**
 * HQ tekshiruvi (`create`): branch-service'ga ≈6.5 s dan oshmaymiz. Filial
 * turi javobda bo'lmasa `branch.find_hq` bitta qisqa urinish (3 s). Eng yomon
 * holat: identity 6.5 + filial 6.5 + HQ 3 = 16 s — gateway
 * (`POST /admin/carriers`) 20 s kutadi.
 */
const BRANCH_ADMIN_OPTS = { timeoutMs: 3000, retries: 1, deadlineMs: 6500 };
const BRANCH_HQ_FALLBACK_OPTS = { timeoutMs: 3000, retries: 0 };
/** branch-service tizim so'rovchisi (doira tekshiruvisiz o'qish). */
const BRANCH_SYSTEM_REQUESTER = { id: 'system', roles: ['superadmin'] };

/** Ega qarori 2026-11-15: tashqi yetkazuvchi FAQAT HQ'da ochilgan kuryerga. */
export const CARRIER_COURIER_NOT_HQ_MESSAGE =
  "Tashqi yetkazuvchiga faqat bosh ofisda ochilgan kuryer bog'lanadi — bu kuryer bosh ofisda emas";
export const CARRIER_HQ_CHECK_UNAVAILABLE_MESSAGE =
  "Filial xizmati javob bermadi — kuryer bosh ofisda ekanini tekshirib bo'lmadi. Birozdan so'ng qayta urinib ko'ring";

/**
 * «Yangi kuryer» bilan yaratish (2026-12-03): identity'ga BITTA urinish —
 * yaratish idempotent emas (takror → «telefon band» 409 chalg'itardi).
 * HQ (≤ 3 s) + identity (≤ 10 s) + DB — gateway 20 s kutadi.
 */
const IDENTITY_COURIER_CREATE_OPTS = { timeoutMs: 10_000, retries: 0 };
/** Akkaunt yozilmasa kuryerni o'chirish (kompensatsiya). */
const IDENTITY_COURIER_DELETE_OPTS = { timeoutMs: 4000, retries: 1 };
const COURIER_NAME_MAX = 100;
const COURIER_TARIFF_MAX = 100_000_000;

export const CARRIER_COURIER_PHONE_TAKEN_MESSAGE =
  'Bu telefon raqam bilan foydalanuvchi allaqachon bor — boshqa raqam kiriting yoki «Mavjud bosh ofis kuryeri» ni tanlang';
export const CARRIER_COURIER_CREATE_UNAVAILABLE_MESSAGE =
  "Kuryerni yaratib bo'lmadi — identity xizmati vaqtida javob bermadi. Kuryer yaratilgan bo'lishi mumkin: kuryerlar ro'yxatini tekshiring va «Mavjud bosh ofis kuryeri» bilan ulang";

/**
 * Telefon → `+998XXXXXXXXX` (bo'sh joy, chiziq, qavslar olib tashlanadi;
 * `998…` va 9 raqamli mahalliy shakl ham). Yaroqsiz — `null`.
 */
export function normalizeUzPhone(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const compact = String(value).replace(/[\s()-]/g, '');
  const digits = compact.replace(/^\+/, '');
  if (!/^\d+$/.test(digits)) return null;
  if (/^998\d{9}$/.test(digits)) return `+${digits}`;
  if (/^\d{9}$/.test(digits) && !compact.startsWith('+'))
    return `+998${digits}`;
  return null;
}

/** Kompaniyaga ko'rsatilmaydigan tasodifiy parol (siyosatga mos: katta/kichik harf, raqam). */
function technicalPassword(): string {
  return `Ec${randomBytes(18).toString('hex')}9`;
}

/** `integration.carrier.find_by_courier_ids` — bir so'rovdagi id'lar chegarasi. */
export const CARRIER_FIND_BY_COURIER_IDS_MAX = 500;

/**
 * Kuryer ro'yxatidagi «Tashqi: …» belgisi uchun MINIMAL ko'rinish: kalit
 * hash'i, IP ro'yxati, akkaunt id'si va yashirin ruxsatlar CHIQMAYDI.
 */
export type CarrierCourierLink = {
  courier_user_id: string;
  name: string;
  is_active: boolean;
};

/**
 * Kalit / token tekshiruvida o'qiladigan ustunlar. `api_key_hash` — faqat
 * `token_fp` hisoblash uchun (tashqariga chiqmaydi).
 */
const CARRIER_VALIDATION_SELECT = {
  id: true,
  name: true,
  is_active: true,
  ip_allowlist: true as never,
  courier_user_id: true,
  rollback_enabled: true,
  status_map: true as never,
  api_key_hash: true,
} as const;

/** Postgres BIGINT chegarasi — undan kattasi DB'da 22003 (500 + requeue) berardi. */
const BIGINT_MAX = 9223372036854775807n;
const isBigintId = (value: string): boolean =>
  /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= BIGINT_MAX;
/** branch-service javobidagi id (satr / son) → kanonik satr; yaroqsiz — `null`. */
const idText = (value: unknown): string | null => {
  const text =
    typeof value === 'string' || typeof value === 'number'
      ? String(value).trim()
      : '';
  return /^\d{1,19}$/.test(text) && !/^0+$/.test(text)
    ? BigInt(text).toString()
    : null;
};

/**
 * Carrier API akkauntlari (tashqi yetkazuvchi = bitta kurier).
 *
 * Kalit naqshi Partner API bilan bir xil (`IntegrationServiceService.
 * hashApiKey` / `generatePartnerApiKey`): SHA-256 hash saqlanadi, kalit
 * faqat yaratish va rotatsiya javobida BIR MARTA ko'rsatiladi. Prefiks
 * boshqacha (`elc_`) — operator va log'da partner kalitidan ajralib tursin.
 */
@Injectable()
export class CarrierAccountService {
  private readonly logger = new Logger(CarrierAccountService.name);
  /** courier_user_id → { active, at } — `validateKey` dagi kurier tekshiruvi keshi. */
  private readonly courierState = new Map<
    string,
    { active: boolean; at: number }
  >();

  constructor(
    @InjectRepository(CarrierAccount)
    private readonly carrierRepo: Repository<CarrierAccount>,
    private readonly activityLog: ActivityLogService,
    @Inject('IDENTITY') private readonly identityClient: ClientProxy,
    // Ega qarori 2026-11-15: carrier faqat HQ kuryeriga (`assertHqCourier`).
    @Inject('BRANCH') private readonly branchClient: ClientProxy,
    /**
     * «Yangi kuryer» kompensatsiyasi ham yiqilsa — admin Telegram guruhiga
     * (qo'lda tozalash uchun). Yo'q bo'lsa (eski testlar) — faqat ERROR log.
     */
    @Optional() private readonly notifier?: CarrierAdminNotifier,
    /**
     * 2-xil yetkazuvchi (2026-12-03): bitta kuryer ham 1-xil akkauntga, ham
     * 2-xil ulanishga bog'lanmasin (biriktirish qaysi oqimga ketishini
     * bilmasdi). Ixtiyoriy: eski speclar.
     */
    @Optional()
    @InjectRepository(ExternalIntegration)
    private readonly integrationRepo?: Repository<ExternalIntegration>,
  ) {}

  private badRequest(message: string): never {
    throw new RpcException(errorRes(message, 400));
  }

  private notFound(message: string): never {
    throw new RpcException(errorRes(message, 404));
  }

  private conflict(message: string): never {
    throw new RpcException(errorRes(message, 409));
  }

  private unavailable(message: string): never {
    throw new RpcException(errorRes(message, 503));
  }

  private hashApiKey(apiKey: string): string {
    return createHash('sha256').update(apiKey).digest('hex');
  }

  private generateApiKey(): string {
    return `elc_${randomBytes(32).toString('hex')}`;
  }

  private auditActor(requester: Requester): {
    user_id: string | null;
    user_role: string | null;
  } {
    const roles = requester?.roles ?? [];
    return {
      user_id: requester?.id ? String(requester.id) : null,
      user_role: roles.length ? roles.join(',') : null,
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string; driverError?: { code?: string } };
    return e?.code === '23505' || e?.driverError?.code === '23505';
  }

  /**
   * IP ro'yxatini tekshiradi va kanonik shaklga keltiradi
   * (`normalizeIpAllowlistRules`). `null`/bo'sh — cheklov yo'q. Tushunilmagan
   * yozuv — 400 (ilgari jimgina saqlanib, hech qachon mos kelmasdi).
   */
  private normalizeIpAllowlist(value: unknown): string[] | null {
    if (value === null) {
      return null;
    }
    if (!Array.isArray(value)) {
      this.badRequest("ip_allowlist massiv bo'lishi kerak");
    }
    if (value.length > IP_ALLOWLIST_MAX_ENTRIES) {
      this.badRequest(
        `ip_allowlist ${IP_ALLOWLIST_MAX_ENTRIES} tadan ko'p bo'lmasin`,
      );
    }
    const { rules, invalid } = normalizeIpAllowlistRules(value);
    if (invalid.length) {
      this.badRequest(
        `ip_allowlist da tushunilmagan yozuv: ${invalid.join(', ')}. ` +
          "Qabul qilinadi: IPv4 (203.0.113.10), IPv4 diapazon (203.0.113.0/24), IPv6 manzil (IPv6 diapazon yo'q)",
      );
    }
    return rules.length ? rules : null;
  }

  private toView(row: CarrierAccount): CarrierAccountView {
    return {
      id: String(row.id),
      name: row.name,
      courier_user_id: String(row.courier_user_id),
      ip_allowlist: row.ip_allowlist ?? null,
      is_active: row.is_active,
      rollback_enabled: row.rollback_enabled === true,
      status_map: sanitizeCarrierStatusMap(row.status_map),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private parseId(raw: unknown, field = 'id'): string {
    const clean = (
      typeof raw === 'string' || typeof raw === 'number' ? String(raw) : ''
    ).trim();
    if (!isBigintId(clean)) {
      this.badRequest(`${field} noto'g'ri`);
    }
    return clean;
  }

  private async findOrFail(id: string): Promise<CarrierAccount> {
    const clean = this.parseId(id);
    const row = await this.carrierRepo.findOne({
      where: { id: clean, isDeleted: false },
    });
    if (!row) {
      this.notFound('Carrier akkaunt topilmadi');
    }
    return row;
  }

  /**
   * Faqat o'zgargan ustunlarni yozadi (ilgari to'liq `save(row)` edi: parallel
   * `status` / `rotate-key` / `update` bir-birining yozuvini eski qiymat bilan
   * bosib ketardi — masalan o'chirilgan akkaunt qayta yoqilib qolardi).
   */
  private async patch(
    id: string,
    changes: Partial<
      Pick<
        CarrierAccount,
        | 'name'
        | 'ip_allowlist'
        | 'is_active'
        | 'api_key_hash'
        | 'rollback_enabled'
        | 'status_map'
      >
    >,
  ): Promise<CarrierAccount> {
    const result = await this.carrierRepo.update(
      { id, isDeleted: false },
      changes,
    );
    if (!result.affected) {
      this.notFound('Carrier akkaunt topilmadi');
    }
    return this.findOrFail(id);
  }

  private async findIdentityUser(
    courierId: string,
    opts: { timeoutMs: number; retries: number; deadlineMs?: number },
  ): Promise<IdentityUser | null> {
    let res: { data?: unknown } | null;
    try {
      res = await rmqSend<{ data?: unknown }>(
        this.identityClient,
        { cmd: 'identity.user.find_by_ids' },
        { ids: [courierId] },
        opts,
      );
    } catch (error) {
      this.logger.warn(
        `carrier: identity.user.find_by_ids failed for ${courierId}: ${
          (error as Error)?.message ?? String(error)
        }`,
      );
      this.unavailable(
        "Kurierni tekshirib bo'lmadi — identity xizmati javob bermadi",
      );
    }
    const rows = Array.isArray(res?.data) ? (res.data as unknown[]) : [];
    // identity `find_by_ids` o'chirilgan (is_deleted) foydalanuvchini qaytarmaydi.
    return (
      (rows.find(
        (r) =>
          r &&
          typeof r === 'object' &&
          String((r as { id?: unknown }).id) === courierId,
      ) as IdentityUser | undefined) ?? null
    );
  }

  private isActiveCourier(user: IdentityUser | null): boolean {
    return (
      !!user &&
      String(user.role ?? '').toLowerCase() === Roles.COURIER &&
      String(user.status ?? '').toLowerCase() === Status.ACTIVE
    );
  }

  /**
   * Kurier user'ni identity'dan tekshiradi: mavjud, role = courier, aktiv.
   *
   * ⚠️ Identity javob bermasa 503 — "kurier emas" deb 400 qaytarish noto'g'ri
   * bo'lardi: operator to'g'ri kurierni tanlagan bo'lsa ham xato qilgandek
   * ko'rardi.
   */
  private async assertActiveCourier(courierId: string): Promise<{
    id: string;
    name: string | null;
  }> {
    const user = await this.findIdentityUser(courierId, IDENTITY_ADMIN_OPTS);
    if (!user) {
      this.notFound('Kurier topilmadi');
    }
    if (String(user.role ?? '').toLowerCase() !== Roles.COURIER) {
      this.badRequest('Bu foydalanuvchi kurier emas');
    }
    if (String(user.status ?? '').toLowerCase() !== Status.ACTIVE) {
      this.badRequest('Kurier faol emas');
    }
    this.rememberCourierState(courierId, true);
    return { id: String(user.id), name: user.name ?? null };
  }

  /**
   * EGA QARORI (2026-11-15): «faqat integratsiya qilingan tashqi yetkazib
   * beruvchiga faqat HQ ga ochilgan o'z kurieri bo'lsagina biriktirish mumkin
   * bo'lishi kerak». Kuryerning faol `branch_users` qatori HQ filialida va
   * roli COURIER bo'lishi shart — aks holda 400 `courier_not_hq`.
   *
   * Filial turi javobda bo'lmasa — `branch.find_hq` bilan solishtiriladi
   * (logistics `isHqCourierAssignment` bilan bir xil). branch-service javob
   * bermadi / xato — 503 (yopiq: tekshirilmagan kuryerga kalit chiqmaydi).
   *
   * Faqat `create` da: eski (HQ'dan tashqari) akkauntlar `rotateKey` /
   * `setActive` / `validateKey` da avvalgidek ishlaydi.
   */
  private async assertHqCourier(courierId: string): Promise<void> {
    const assignment = await this.sendBranch<{
      branch_id?: unknown;
      role?: unknown;
      branch?: { id?: unknown; type?: unknown } | null;
    }>(
      { cmd: 'branch.user.find_by_user' },
      { user_id: courierId, requester: BRANCH_SYSTEM_REQUESTER },
      BRANCH_ADMIN_OPTS,
    );
    const branchId = idText(assignment?.branch_id);
    const notHq: () => never = () => {
      throw new RpcException(
        errorRes(CARRIER_COURIER_NOT_HQ_MESSAGE, 400, {
          reason: 'courier_not_hq',
          details: { courier_id: courierId, branch_id: branchId },
        }),
      );
    };
    const upper = (value: unknown): string =>
      typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (!assignment || !branchId || upper(assignment.role) !== 'COURIER') {
      notHq();
    }
    const branch = assignment.branch;
    const branchType =
      branch && idText(branch.id) === branchId ? upper(branch.type) : '';
    if (branchType) {
      if (branchType !== 'HQ') {
        notHq();
      }
      return;
    }
    const hq = await this.sendBranch<{ id?: unknown }>(
      { cmd: 'branch.find_hq' },
      {},
      BRANCH_HQ_FALLBACK_OPTS,
    );
    const hqId = idText(hq?.id);
    if (!hqId) {
      this.unavailable(CARRIER_HQ_CHECK_UNAVAILABLE_MESSAGE);
    }
    if (hqId !== branchId) {
      notHq();
    }
  }

  /** branch-service so'rovi: `data` (yo'q — `null`); har qanday xato — 503. */
  private async sendBranch<T>(
    pattern: { cmd: string },
    payload: Record<string, unknown>,
    opts: { timeoutMs: number; retries: number; deadlineMs?: number },
  ): Promise<T | null> {
    try {
      const res = await rmqSend<{ data?: T | null } | null>(
        this.branchClient,
        pattern,
        payload,
        opts,
      );
      return res?.data ?? null;
    } catch (error) {
      this.logger.warn(
        `carrier: ${pattern.cmd} failed: ${
          (error as Error)?.message ?? String(error)
        }`,
      );
      this.unavailable(CARRIER_HQ_CHECK_UNAVAILABLE_MESSAGE);
    }
  }

  private rememberCourierState(courierId: string, active: boolean): void {
    if (this.courierState.size >= COURIER_STATE_CACHE_MAX) {
      this.courierState.clear();
    }
    this.courierState.set(courierId, { active, at: Date.now() });
  }

  /**
   * BOG'LANGAN KURIER HOZIR FAOLMI — har `/carrier/*` so'rovida
   * (ultracode review, HIGH).
   *
   * MUAMMO. Kurier faqat akkaunt YARATILGANDA tekshirilardi. Operator odatdagi
   * kurier panelidan kurierni bloklasa yoki o'chirsa, JWT kurier darhol
   * chiqarib yuborilardi (sessiyalar bekor), kompaniyaning `elc_` kaliti esa
   * ishlashda davom etib, mijozlar ma'lumotini o'qir va bloklangan user
   * nomidan kassa yozuvlari qoldirardi.
   *
   * Natija 30 s keshlanadi (har so'rovda identity'ga bormaslik uchun).
   * Identity javob bermasa — 503 (yopiq: tekshirib bo'lmagan kalit o'tmaydi).
   */
  private async isCourierActiveNow(courierId: string): Promise<boolean> {
    const cached = this.courierState.get(courierId);
    if (cached && Date.now() - cached.at < COURIER_STATE_TTL_MS) {
      return cached.active;
    }
    const user = await this.findIdentityUser(
      courierId,
      IDENTITY_KEY_CHECK_OPTS,
    );
    const active = this.isActiveCourier(user);
    this.rememberCourierState(courierId, active);
    return active;
  }

  /**
   * `X-Api-Key` ni tekshiradi (gateway guard'idan). `is_active` FILTRLANMAYDI
   * — guard 401 (topilmadi) va 403 (faol emas) ni ajratsin.
   */
  async validateKey(apiKey: string): Promise<CarrierKeyValidation | null> {
    if (typeof apiKey !== 'string' || !apiKey.trim()) {
      return null;
    }
    const row = await this.carrierRepo.findOne({
      where: { api_key_hash: this.hashApiKey(apiKey.trim()), isDeleted: false },
      select: CARRIER_VALIDATION_SELECT,
    });
    return row ? this.toValidation(row) : null;
  }

  /**
   * Olcha uslubidagi Bearer token (`POST /carrier/auth/token` bergan JWT)
   * egasini tekshiradi. Imzo va muddatni gateway tekshiradi; bu yerda —
   * akkaunt hali bormi va token JORIY kalit bilan olinganmi (`token_fp`).
   * Kalit almashtirilgan yoki akkaunt o'chirilgan bo'lsa `null` (gateway 401).
   * Qolgan qaror (faol emas, IP, kurier) — `validateKey` dagidek guard'da.
   */
  async validateToken(input: {
    id?: unknown;
    token_fp?: unknown;
  }): Promise<CarrierKeyValidation | null> {
    const id =
      typeof input?.id === 'string' || typeof input?.id === 'number'
        ? String(input.id).trim()
        : '';
    const fp = typeof input?.token_fp === 'string' ? input.token_fp : '';
    if (!isBigintId(id) || !/^[0-9a-f]{32}$/.test(fp)) {
      return null;
    }
    const row = await this.carrierRepo.findOne({
      where: { id, isDeleted: false },
      select: CARRIER_VALIDATION_SELECT,
    });
    if (!row || !row.api_key_hash) {
      return null;
    }
    const current = carrierTokenFingerprint(row.api_key_hash);
    if (!timingSafeEqual(Buffer.from(current), Buffer.from(fp))) {
      return null;
    }
    return this.toValidation(row);
  }

  private async toValidation(
    row: CarrierAccount,
  ): Promise<CarrierKeyValidation> {
    const courierId = String(row.courier_user_id);
    return {
      id: String(row.id),
      name: row.name,
      is_active: row.is_active,
      ip_allowlist: row.ip_allowlist ?? null,
      courier_user_id: courierId,
      courier_active: row.is_active
        ? await this.isCourierActiveNow(courierId)
        : false,
      // Faqat aniq `true` — eski/yo'q ustun yopiq (rollback o'chiq).
      rollback_enabled: row.rollback_enabled === true,
      status_map: sanitizeCarrierStatusMap(row.status_map),
      token_fp: carrierTokenFingerprint(row.api_key_hash),
    };
  }

  async create(dto: {
    name?: string;
    courier_id?: string | number;
    courier?: NewCourierInput | null;
    ip_allowlist?: string[] | null;
    requester?: Requester;
  }) {
    const name = String(dto?.name ?? '').trim();
    if (!name) {
      this.badRequest('name majburiy');
    }
    if (name.length > 200) {
      this.badRequest('name 200 belgidan oshmasin');
    }
    const hasCourierId =
      dto?.courier_id !== undefined &&
      dto?.courier_id !== null &&
      String(dto.courier_id).trim() !== '';
    const hasNewCourier = dto?.courier !== undefined && dto?.courier !== null;
    if (hasCourierId && hasNewCourier) {
      this.badRequest(
        'Kuryer: courier_id (mavjud bosh ofis kuryeri) YOKI courier (yangi kuryer) — faqat bittasi',
      );
    }
    if (hasNewCourier) {
      return this.createWithNewCourier(name, dto);
    }
    const courierId = String(dto?.courier_id ?? '').trim();
    if (!isBigintId(courierId)) {
      this.badRequest('courier_id majburiy (kurier user id, musbat butun son)');
    }
    const ipAllowlist =
      dto.ip_allowlist === undefined
        ? null
        : this.normalizeIpAllowlist(dto.ip_allowlist);

    const courier = await this.assertActiveCourier(courierId);
    // Ketma-ket (parallel emas): identity rad etgan kuryer uchun filialga
    // bormaymiz. Mavjud akkaunt 409 dan OLDIN — HQ'dan tashqari kuryer uchun
    // aniq sabab (400 `courier_not_hq`) chiqsin.
    await this.assertHqCourier(courierId);

    await this.assertNotLinkedToIntegration(courierId);
    const existing = await this.carrierRepo.findOne({
      where: { courier_user_id: courierId, isDeleted: false },
      select: { id: true, name: true },
    });
    if (existing) {
      this.conflict(
        `Bu kurier allaqachon "${existing.name}" carrier akkauntiga bog'langan ` +
          `(id ${String(existing.id)}). Kalit yo'qolgan bo'lsa — ` +
          `POST /admin/carriers/${String(existing.id)}/rotate-key`,
      );
    }

    const apiKey = this.generateApiKey();
    let saved: CarrierAccount;
    try {
      saved = await this.carrierRepo.save(
        this.carrierRepo.create({
          name,
          courier_user_id: courierId,
          api_key_hash: this.hashApiKey(apiKey),
          ip_allowlist: ipAllowlist,
          is_active: true,
          // Yangi kompaniya — rollback DOIM o'chiq (yaratishda berilmaydi:
          // gateway DTO'sida maydon yo'q → 400; RMQ'da kelsa ham e'tiborsiz).
          rollback_enabled: false,
        }),
      );
    } catch (error) {
      // Parallel yaratish: ikkinchisi qisman unique indeksga uriladi.
      if (this.isUniqueViolation(error)) {
        this.conflict(
          "Bu kurier allaqachon boshqa carrier akkauntiga bog'langan — " +
            "ro'yxatdan topib rotate-key qiling",
        );
      }
      throw error;
    }

    // Kalit HECH QACHON log qilinmaydi.
    await this.activityLog.log({
      entity_type: 'CarrierAccount',
      entity_id: String(saved.id),
      action: ActivityAction.CREATED,
      new_value: {
        name: saved.name,
        courier_user_id: String(saved.courier_user_id),
        is_active: saved.is_active,
        rollback_enabled: saved.rollback_enabled === true,
      },
      ...this.auditActor(dto.requester),
    });

    return successRes(
      {
        ...this.toView(saved),
        courier_name: courier.name,
        // Faqat SHU javobda — keyin qayta ko'rsatilmaydi.
        api_key: apiKey,
      },
      201,
      'carrier account created',
    );
  }

  /**
   * «YANGI KURYER» BILAN YARATISH (2026-12-03, ega tasdiqlagan dizayn
   * `carrier1-new`): kuryer va carrier akkaunti BITTA amalda — «biri
   * yiqilsa, ikkinchisi ham bekor bo'ladi».
   *
   * TARTIB — kuryer OLDIN, akkaunt KEYIN (+ kompensatsiya). Nega teskarisi
   * emas: akkaunt `courier_user_id` siz (NOT NULL, unique) yozilmaydi, va
   * kuryersiz yozilgan akkaunt ishlaydigan kalit chiqarardi. Kuryer yaratish
   * identity'ning o'z sagasi (user + HQ `branch_users` + kassa; biri yiqilsa
   * identity o'zi tozalaydi). Undan keyingi yagona qadam — bitta lokal
   * INSERT; u yiqilsa kuryer identity'ning odatiy `identity.user.delete`
   * (soft-delete, sessiyalar yopiladi, filial qatori olinadi) bilan
   * o'chiriladi — yangi kuryerda buyurtma/pul yo'q, to'siq o'tadi. O'chirish
   * ham yiqilsa — ERROR log + admin Telegram (kuryer id bilan, qo'lda).
   *
   * Hammasi kuryer yaratilishidan OLDIN tekshiriladi (nom, IP, telefon
   * shakli, tarif, HQ) — oddiy xatoda hech narsa yozilmaydi. Telefon band —
   * 400 `courier_phone_taken`; boshqa identity rad javobi — 400
   * `courier_invalid`. Identity javob bermadi (timeout) — 503: kuryer
   * yaratilgan bo'lishi mumkin (id noma'lum) — matn shuni aytadi.
   *
   * Parol: SMS YUBORILMAYDI (`password_mode: manual`, hech kimga
   * ko'rsatilmaydigan tasodifiy parol, birinchi kirishda almashtirish) —
   * kompaniya Elchi'ga API kalit bilan ulanadi; kuryer ilovasiga kirish kerak
   * bo'lsa admin kuryer sahifasidan parolni tiklaydi.
   */
  private async createWithNewCourier(
    name: string,
    dto: {
      courier?: NewCourierInput | null;
      ip_allowlist?: string[] | null;
      requester?: Requester;
    },
  ) {
    const ipAllowlist =
      dto.ip_allowlist === undefined
        ? null
        : this.normalizeIpAllowlist(dto.ip_allowlist);
    const input = this.parseNewCourier(name, dto.courier);
    const hq = await this.resolveHqForNewCourier();

    const created = await this.createIdentityCourier(input, hq, dto.requester);
    const courierId = created.id;

    const apiKey = this.generateApiKey();
    let saved: CarrierAccount;
    try {
      saved = await this.carrierRepo.save(
        this.carrierRepo.create({
          name,
          courier_user_id: courierId,
          api_key_hash: this.hashApiKey(apiKey),
          ip_allowlist: ipAllowlist,
          is_active: true,
          rollback_enabled: false,
        }),
      );
    } catch (error) {
      this.logger.error(
        `carrier create: akkaunt yozilmadi (yangi kuryer ${courierId}) — kuryer o'chiriladi: ${
          (error as Error)?.message ?? String(error)
        }`,
      );
      await this.compensateNewCourier(courierId, name, dto.requester);
      if (this.isUniqueViolation(error)) {
        this.conflict(
          "Bu kurier allaqachon boshqa carrier akkauntiga bog'langan — qayta urinib ko'ring",
        );
      }
      throw new RpcException(
        errorRes(
          "Carrier akkauntni yozib bo'lmadi — yangi kuryer bekor qilindi. Qayta urinib ko'ring",
          500,
        ),
      );
    }
    this.rememberCourierState(courierId, true);

    // Kalit HECH QACHON log qilinmaydi; telefon ham (kuryer yozuvi identity'da).
    await this.activityLog.log({
      entity_type: 'CarrierAccount',
      entity_id: String(saved.id),
      action: ActivityAction.CREATED,
      new_value: {
        name: saved.name,
        courier_user_id: String(saved.courier_user_id),
        is_active: saved.is_active,
        rollback_enabled: saved.rollback_enabled === true,
        courier_created: true,
      },
      ...this.auditActor(dto.requester),
    });

    return successRes(
      {
        ...this.toView(saved),
        courier_name: created.name,
        courier_created: true,
        // Faqat SHU javobda — keyin qayta ko'rsatilmaydi.
        api_key: apiKey,
      },
      201,
      'carrier account created',
    );
  }

  /** Yangi kuryer maydonlari — identity'ga borishdan OLDIN (400). */
  private parseNewCourier(
    accountName: string,
    raw: NewCourierInput | null | undefined,
  ): {
    name: string;
    phone: string;
    tariff_home: number;
    tariff_center: number;
  } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.badRequest(
        "courier obyekt bo'lishi kerak: { name?, phone, tariff_home, tariff_center }",
      );
    }
    if (
      raw.name !== undefined &&
      raw.name !== null &&
      typeof raw.name !== 'string'
    ) {
      this.badRequest("courier.name satr bo'lishi kerak");
    }
    const nameRaw = typeof raw.name === 'string' ? raw.name.trim() : '';
    const courierName = (nameRaw || `${accountName} kuryeri`).slice(
      0,
      COURIER_NAME_MAX,
    );
    if (courierName.length < 2) {
      this.badRequest('courier.name kamida 2 belgi');
    }
    if (nameRaw.length > COURIER_NAME_MAX) {
      this.badRequest(`courier.name ${COURIER_NAME_MAX} belgidan oshmasin`);
    }
    const phone = normalizeUzPhone(raw.phone);
    if (!phone) {
      this.badRequest(
        "courier.phone noto'g'ri — O'zbekiston raqami: +998XXXXXXXXX",
      );
    }
    const tariff = (value: unknown, field: string): number => {
      const n =
        typeof value === 'number'
          ? value
          : typeof value === 'string' && value.trim()
            ? Number(value.trim())
            : NaN;
      if (!Number.isFinite(n) || n < 0 || n > COURIER_TARIFF_MAX) {
        this.badRequest(
          `courier.${field} 0–${COURIER_TARIFF_MAX} oralig'idagi son bo'lsin (kompaniya haqi, so'm)`,
        );
      }
      return n;
    };
    return {
      name: courierName,
      phone,
      tariff_home: tariff(raw.tariff_home, 'tariff_home'),
      tariff_center: tariff(raw.tariff_center, 'tariff_center'),
    };
  }

  /** HQ filiali (id + viloyat) — kuryer shu yerda ochiladi. Yo'q/xato — 503. */
  private async resolveHqForNewCourier(): Promise<{
    id: string;
    region_id: string | null;
  }> {
    const hq = await this.sendBranch<{
      id?: unknown;
      region_id?: unknown;
      status?: unknown;
    }>({ cmd: 'branch.find_hq' }, {}, BRANCH_HQ_FALLBACK_OPTS);
    const id = idText(hq?.id);
    if (!id) {
      this.unavailable(CARRIER_HQ_CHECK_UNAVAILABLE_MESSAGE);
    }
    return { id, region_id: idText(hq?.region_id) };
  }

  /**
   * `identity.courier.create` — admin `POST /couriers` (SA/ADMIN, HQ) bilan
   * AYNI buyruq va maydonlar. Rad javobi → 400 (telefon band —
   * `courier_phone_taken`); javob yo'q → 503 (kuryer yaratilgan bo'lishi
   * mumkin).
   */
  private async createIdentityCourier(
    input: {
      name: string;
      phone: string;
      tariff_home: number;
      tariff_center: number;
    },
    hq: { id: string; region_id: string | null },
    requester: Requester,
  ): Promise<{ id: string; name: string | null }> {
    let res: { data?: { id?: unknown; name?: unknown } | null } | null;
    try {
      res = await rmqSend<{ data?: { id?: unknown; name?: unknown } | null }>(
        this.identityClient,
        { cmd: 'identity.courier.create' },
        {
          dto: {
            name: input.name,
            phone_number: input.phone,
            password_mode: 'manual',
            password: technicalPassword(),
            must_change_password: true,
            tariff_home: input.tariff_home,
            tariff_center: input.tariff_center,
            region_id: hq.region_id ?? undefined,
            branch_id: hq.id,
          },
          requester: requester ?? undefined,
        },
        IDENTITY_COURIER_CREATE_OPTS,
      );
    } catch (error) {
      const e = error as {
        statusCode?: unknown;
        message?: unknown;
        name?: string;
      };
      const status = Number(e?.statusCode);
      const message =
        typeof e?.message === 'string' && e.message.trim()
          ? e.message.trim()
          : 'Kuryerni yaratib bo‘lmadi';
      const clientError = status >= 400 && status < 500;
      if (clientError && /telefon/i.test(message)) {
        throw new RpcException(
          errorRes(CARRIER_COURIER_PHONE_TAKEN_MESSAGE, 400, {
            reason: 'courier_phone_taken',
          }),
        );
      }
      if (clientError) {
        throw new RpcException(
          errorRes(`Kuryer yaratilmadi: ${message}`, 400, {
            reason: 'courier_invalid',
          }),
        );
      }
      this.logger.error(
        `carrier create: identity.courier.create javob bermadi/xato (${
          Number.isFinite(status) ? status : (e?.name ?? 'error')
        }): ${message}`,
      );
      this.unavailable(CARRIER_COURIER_CREATE_UNAVAILABLE_MESSAGE);
    }
    const id = idText(res?.data?.id);
    if (!id) {
      this.logger.error(
        'carrier create: identity.courier.create javobida kuryer id yo‘q',
      );
      this.unavailable(CARRIER_COURIER_CREATE_UNAVAILABLE_MESSAGE);
    }
    const createdName =
      typeof res?.data?.name === 'string' ? res.data.name : input.name;
    return { id, name: createdName };
  }

  /**
   * Akkaunt yozilmadi — yangi kuryer o'chiriladi (identity `deleteUser`:
   * soft-delete, telefon bo'shatiladi, sessiyalar va filial qatori yopiladi).
   * Yiqilsa — ERROR log + admin Telegram, so'rov baribir xato bilan tugaydi.
   */
  private async compensateNewCourier(
    courierId: string,
    accountName: string,
    requester: Requester,
  ): Promise<void> {
    try {
      await rmqSend(
        this.identityClient,
        { cmd: 'identity.user.delete' },
        { id: courierId, requester: requester ?? undefined },
        IDENTITY_COURIER_DELETE_OPTS,
      );
      this.courierState.delete(courierId);
      this.logger.warn(
        `carrier create: yangi kuryer ${courierId} o'chirildi (akkaunt yozilmadi)`,
      );
    } catch (error) {
      const reason = (error as Error)?.message ?? String(error);
      this.logger.error(
        `carrier create: yangi kuryer ${courierId} O'CHIRILMADI — qo'lda o'chiring: ${reason}`,
      );
      await this.notifier
        ?.send(
          `Carrier akkaunt yaratilmadi, yangi kuryer o'chirilmadi
` +
            `Kompaniya: ${accountName}
` +
            `Kuryer id: ${courierId}
` +
            `Kuryerni admin paneldan qo'lda o'chiring yoki «Mavjud bosh ofis kuryeri» bilan qayta ulang.`,
        )
        .catch(() => false);
    }
  }

  // ==================== 2-xil yetkazuvchi (integratsiya) ====================

  /**
   * 2-XIL YETKAZUVCHI (`external_integrations.courier_user_id`) uchun mavjud
   * kuryer: faol, HQ'da (`create` dagi AYNI tekshiruvlar, 503 xatti-harakati
   * ham bir xil) va 1-xil Carrier API akkauntiga bog'lanmagan (409).
   */
  async assertLinkableCourier(
    courierId: string,
  ): Promise<{ id: string; name: string | null }> {
    if (!isBigintId(courierId)) {
      this.badRequest('courier_user_id musbat butun son bo‘lsin');
    }
    const courier = await this.assertActiveCourier(courierId);
    await this.assertHqCourier(courierId);
    const account = await this.carrierRepo.findOne({
      where: { courier_user_id: courierId, isDeleted: false },
      select: { id: true, name: true },
    });
    if (account) {
      this.conflict(
        `Bu kuryer "${account.name}" Carrier API akkauntiga (1-xil) bog'langan — ` +
          '2-xil ulanish uchun boshqa kuryer tanlang yoki yangisini yarating',
      );
    }
    return courier;
  }

  /**
   * 2-xil ulanish bilan birga YANGI HQ kuryeri (`carrier1-new` bilan AYNI:
   * `parseNewCourier` → `branch.find_hq` → `identity.courier.create`, SMS yo'q,
   * tarif = kompaniya haqi). Ulanish yozilmasa chaqiruvchi
   * `compensateLinkedCourier` ni chaqiradi.
   */
  async createLinkedCourier(
    accountName: string,
    raw: unknown,
    requester: Requester,
  ): Promise<{ id: string; name: string | null }> {
    const input = this.parseNewCourier(
      accountName,
      raw as NewCourierInput | null | undefined,
    );
    const hq = await this.resolveHqForNewCourier();
    const created = await this.createIdentityCourier(input, hq, requester);
    this.rememberCourierState(created.id, true);
    return created;
  }

  async compensateLinkedCourier(
    courierId: string,
    accountName: string,
    requester: Requester,
  ): Promise<void> {
    await this.compensateNewCourier(courierId, accountName, requester);
  }

  private async assertNotLinkedToIntegration(courierId: string): Promise<void> {
    if (!this.integrationRepo) return;
    const linked = await this.integrationRepo.findOne({
      where: { courier_user_id: courierId, isDeleted: false },
      select: { id: true, name: true },
    });
    if (linked) {
      this.conflict(
        `Bu kuryer "${linked.name}" ulanishiga (2-xil: biz ularga jo'natamiz) bog'langan — ` +
          'Carrier API uchun boshqa kuryer tanlang',
      );
    }
  }

  /**
   * `integration.carrier.find_by_courier_ids` (ichki): kuryerlar ro'yxatidagi
   * «Tashqi: …» belgisi va kuryerni HQ'dan chiqarish to'sig'i uchun. Faqat
   * o'chirilmagan akkauntlar va faqat `{courier_user_id, name, is_active}`.
   * Id'lar takrorsiz, BIGINT; boshqasi — 400; 500 tadan ko'p — 400.
   */
  async findByCourierIds(raw: unknown) {
    if (!Array.isArray(raw)) {
      this.badRequest("courier_ids massiv bo'lishi kerak");
    }
    const ids = Array.from(
      new Set(
        raw.map((value) =>
          typeof value === 'string' || typeof value === 'number'
            ? String(value).trim()
            : '',
        ),
      ),
    );
    if (ids.some((id) => !isBigintId(id))) {
      this.badRequest("courier_ids da noto'g'ri id bor");
    }
    if (ids.length > CARRIER_FIND_BY_COURIER_IDS_MAX) {
      this.badRequest(
        `courier_ids ${CARRIER_FIND_BY_COURIER_IDS_MAX} tadan oshmasin`,
      );
    }
    if (!ids.length) {
      return successRes([], 200, 'carrier links');
    }
    const rows = await this.carrierRepo.find({
      where: { courier_user_id: In(ids), isDeleted: false },
      select: { courier_user_id: true, name: true, is_active: true },
    });
    const links: CarrierCourierLink[] = rows.map((row) => ({
      courier_user_id: String(row.courier_user_id),
      name: row.name,
      is_active: row.is_active === true,
    }));
    return successRes(links, 200, 'carrier links');
  }

  async list() {
    const rows = await this.carrierRepo.find({
      where: { isDeleted: false },
      order: { id: 'DESC' },
    });
    return successRes(
      rows.map((r) => this.toView(r)),
      200,
      'carrier accounts',
    );
  }

  /**
   * Bitta akkaunt (admin «Tashqi yetkazuvchi» sahifasi): ro'yxatdagi
   * ko'rinish + `status_map_defaults` — `status_map: null` bo'lsa UI jadvalni
   * shu standart qiymatlar bilan ko'rsatadi (saqlanganda butun jadval yoziladi).
   */
  async findOne(id: string) {
    const row = await this.findOrFail(id);
    return successRes(
      {
        ...this.toView(row),
        status_map_defaults: CARRIER_COURIER_STATUS_DEFAULTS,
      },
      200,
      'carrier account',
    );
  }

  /**
   * Nom, IP ro'yxati, rollback ruxsati va status lug'atini yangilaydi (har
   * biri ixtiyoriy, birga yoki alohida).
   *
   * `status_map` — `{ "<ularning qiymati>": "sold|cancelled|rollback|ack" }`
   * (≤ 50 qator, kalit 1–32 belgi, kichik harfga keltiriladi) yoki `null`
   * (standart lug'at); bo'sh obyekt ham `null`. Yaroqsiz — 400, hech narsa
   * yozilmaydi. `rollback` qatori ish vaqtida `rollback_enabled` ni baribir
   * talab qiladi. Kurier bog'lanishi va kalit bu yerda O'ZGARMAYDI:
   * kurier almashsa — yangi akkaunt (eski buyurtmalar va kassa eski kurierda
   * qoladi); kalit uchun `rotateKey`.
   *
   * `rollback_enabled` — `status: rollback` ruxsati (yashirin, sukut false).
   * Kuchga kirishi: keyingi `/carrier/*` so'rovidan (akkaunt qatori
   * keshlanmaydi). Audit: o'zgargan maydonlarning eski → yangi qiymati.
   */
  async update(
    id: string,
    dto: {
      name?: string;
      ip_allowlist?: string[] | null;
      rollback_enabled?: boolean;
      status_map?: unknown;
    },
    requester?: Requester,
  ) {
    const cleanId = this.parseId(id);
    const changed: Partial<CarrierAccountEditable> = {};

    if (dto?.name !== undefined) {
      const name = String(dto.name ?? '').trim();
      if (!name) {
        this.badRequest("name bo'sh bo'lishi mumkin emas");
      }
      if (name.length > 200) {
        this.badRequest('name 200 belgidan oshmasin');
      }
      changed.name = name;
    }
    if (dto?.ip_allowlist !== undefined) {
      changed.ip_allowlist = this.normalizeIpAllowlist(dto.ip_allowlist);
    }
    if (dto?.rollback_enabled !== undefined) {
      if (typeof dto.rollback_enabled !== 'boolean') {
        this.badRequest("rollback_enabled boolean bo'lishi kerak");
      }
      changed.rollback_enabled = dto.rollback_enabled;
    }
    if (dto?.status_map !== undefined) {
      const { map, errors } = parseCarrierStatusMap(dto.status_map);
      if (errors.length) {
        this.badRequest(errors.join('; '));
      }
      changed.status_map = map;
    }
    if (!Object.keys(changed).length) {
      this.badRequest("O'zgartirish uchun hech qanday maydon berilmadi");
    }

    // Audit uchun eski qiymatlar (faqat o'zgartirilayotgan maydonlar).
    const before = await this.findOrFail(cleanId);
    const oldValue: Partial<CarrierAccountEditable> = {};
    if (changed.name !== undefined) {
      oldValue.name = before.name;
    }
    if (changed.ip_allowlist !== undefined) {
      oldValue.ip_allowlist = before.ip_allowlist ?? null;
    }
    if (changed.rollback_enabled !== undefined) {
      oldValue.rollback_enabled = before.rollback_enabled === true;
    }
    if (changed.status_map !== undefined) {
      oldValue.status_map = sanitizeCarrierStatusMap(before.status_map);
    }

    const saved = await this.patch(cleanId, changed);
    await this.activityLog.log({
      entity_type: 'CarrierAccount',
      entity_id: cleanId,
      action: ActivityAction.UPDATED,
      old_value: oldValue,
      new_value: changed,
      ...this.auditActor(requester),
    });
    if (
      changed.rollback_enabled !== undefined &&
      changed.rollback_enabled !== (before.rollback_enabled === true)
    ) {
      this.logger.log(
        `carrier ${cleanId}: rollback ${
          changed.rollback_enabled ? 'YOQILDI' : "O'CHIRILDI"
        } (requester ${requester?.id ?? '-'})`,
      );
    }
    return successRes(this.toView(saved), 200, 'carrier account updated');
  }

  /**
   * Yangi kalit — eski kalit DARHOL ishlamay qoladi (hash almashadi).
   * Bloklangan/o'chirilgan kurierga yangi kalit chiqarilmaydi.
   */
  async rotateKey(id: string, requester?: Requester) {
    const row = await this.findOrFail(id);
    await this.assertActiveCourier(String(row.courier_user_id));
    const apiKey = this.generateApiKey();
    await this.patch(String(row.id), { api_key_hash: this.hashApiKey(apiKey) });

    await this.activityLog.log({
      entity_type: 'CarrierAccount',
      entity_id: String(row.id),
      action: ActivityAction.UPDATED,
      new_value: { key_rotated: true },
      ...this.auditActor(requester),
    });
    return successRes(
      {
        id: String(row.id),
        api_key: apiKey,
        rollback_enabled: row.rollback_enabled === true,
      },
      200,
      'carrier key rotated',
    );
  }

  /**
   * Faol emas akkaunt bilan `/carrier/*` → 403. Yoqishda bog'langan kurier
   * faol bo'lishi shart (bloklangan kurier kaliti qayta tirilmasin).
   */
  async setActive(id: string, isActive: boolean, requester?: Requester) {
    if (typeof isActive !== 'boolean') {
      this.badRequest("is_active boolean bo'lishi kerak");
    }
    const row = await this.findOrFail(id);
    if (isActive) {
      await this.assertActiveCourier(String(row.courier_user_id));
    }
    const saved = await this.patch(String(row.id), { is_active: isActive });

    await this.activityLog.log({
      entity_type: 'CarrierAccount',
      entity_id: String(row.id),
      action: ActivityAction.UPDATED,
      new_value: { is_active: saved.is_active },
      ...this.auditActor(requester),
    });
    return successRes(
      {
        id: String(row.id),
        is_active: saved.is_active,
        rollback_enabled: saved.rollback_enabled === true,
      },
      200,
      'carrier status updated',
    );
  }
}
