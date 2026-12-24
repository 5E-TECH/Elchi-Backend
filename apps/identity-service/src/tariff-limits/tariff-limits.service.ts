import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Roles } from '@app/common';
import { errorRes } from '../../../../libs/common/helpers/response';
import { User } from '../entities/user.entity';

/**
 * TARIF CHEGARASI — Pochta hech bir buyurtmada zararga ishlamasin (ega,
 * 2026-12-24: «Pochtaga hech bo'lmaganda 0 ga ishlaydigan qilib
 * belgilashimiz kerak»).
 *
 * Sotuv qoidasi (order-service `assertTariffCoversShares`): market tarifi
 * sotuvchi (menejer / kuryer) ulushidan kam bo'lsa sotuv to'xtaydi. Bu xato
 * tarif KIRITILGANDA tug'iladi, lekin faqat mijoz eshigi oldida bilinardi
 * (market 35 000, menejer 40 000). Shu sabab tekshiruv tarif
 * saqlanadigan joyga ko'chirildi — ikki tomondan:
 *   - market tarifi ≥ faol sotuvchilarning ENG KATTA tarifi;
 *   - sotuvchi tarifi ≤ faol marketlarning ENG KICHIK (tarif + Pochta
 *     vaqtincha qoplaydigan farq) qiymati.
 *
 * `covered_loss_*` — faqat qoida kiritilgunga qadar ochilgan marketlarda
 * (migratsiya 1716000000314): farqni vaqtincha Pochta qoplaydi. Market
 * tarifi o'zgartirilsa — 0 ga tushadi (yangi tarif chegaradan past bo'lmaydi).
 *
 * FAOL SOTUVCHI — oxirgi 30 kunda kirgan yoki shu davrda yaratilgan. Uzoq
 * kirmagan hisobning eskirgan tarifi (masalan 50 000) hamma marketni to'sib
 * qo'ymasin; u qaytib sotsa, sotuvdagi himoya baribir ishlaydi.
 *
 * Hamkor (PARTNER) filialning buyurtma ulushi hisobga olinmaydi (hozir
 * bunday filial yo'q) — u holda ham sotuvdagi himoya qoladi.
 */
export const ACTIVE_SELLER_DAYS = 30;

export type TariffMode = 'home' | 'center';
export type TariffPair = Partial<Record<TariffMode, unknown>>;

export interface TariffLimit {
  amount: number;
  /** Chegarani belgilagan sotuvchi yoki market. */
  name: string | null;
}
export type TariffLimits = Record<TariffMode, TariffLimit | null>;

interface LimitRow {
  mode: TariffMode;
  amount: number | string | null;
  name: string | null;
}

export const TARIFF_MODES: readonly TariffMode[] = ['home', 'center'];

const MODE_LABEL: Record<TariffMode, string> = {
  home: 'Uyga',
  center: 'Markazga',
};

/**
 * Sotuvchilarning amaldagi tariflari: umumiy tarif + super-kuryerning
 * viloyat tariflari. Oylikdagi kuryer (`salary_only`) ulush olmaydi;
 * menejer esa har doim to'liq tarifni oladi (`resolveSaleActorShare`).
 */
export const ACTIVE_SELLER_TARIFFS_SQL = `
  SELECT a."id", a."name",
         GREATEST(COALESCE(a."tariff_home", 0), COALESCE(r."home", 0)) AS "home",
         GREATEST(COALESCE(a."tariff_center", 0), COALESCE(r."center", 0)) AS "center"
    FROM "identity_schema"."admins" a
    LEFT JOIN "identity_schema"."user_activity" ua ON ua."user_id" = a."id"
    LEFT JOIN (
      SELECT "courier_id", MAX("tariff_home") AS "home", MAX("tariff_center") AS "center"
        FROM "identity_schema"."courier_regions" GROUP BY "courier_id"
    ) r ON r."courier_id" = a."id" AND a."is_super_courier"
   WHERE a."role"::text IN ('manager', 'courier')
     AND NOT a."is_deleted"
     AND a."status"::text = 'active'
     AND (a."role"::text = 'manager' OR a."compensation_mode"::text <> 'salary_only')
     AND GREATEST(ua."last_seen_at", ua."last_login_at", a."createdAt")
         > now() - interval '${ACTIVE_SELLER_DAYS} days'`;

const MARKET_MIN_SQL = `
  WITH s AS (${ACTIVE_SELLER_TARIFFS_SQL})
  (SELECT 'home' AS "mode", "home" AS "amount", "name" FROM s ORDER BY "home" DESC, "id" LIMIT 1)
  UNION ALL
  (SELECT 'center', "center", "name" FROM s ORDER BY "center" DESC, "id" LIMIT 1)`;

/**
 * Tarifi kiritilmagan (NULL / 0) market bu yerga kirmaydi: unda sotuv
 * baribir to'xtaydi, u hamma sotuvchining tarifini 0 ga cheklab qo'ymasin.
 */
const sellerMaxModeSql = (mode: TariffMode) => `
  (SELECT '${mode}' AS "mode",
          "tariff_${mode}" + "covered_loss_${mode}" AS "amount", "name"
     FROM "identity_schema"."admins"
    WHERE "role"::text = 'market' AND NOT "is_deleted"
      AND "status"::text = 'active' AND "tariff_${mode}" > 0
    ORDER BY 2, "id" LIMIT 1)`;
const SELLER_MAX_SQL = `${sellerMaxModeSql('home')} UNION ALL ${sellerMaxModeSql('center')}`;

const som = (value: number): string =>
  `${String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} so'm`;

const isSet = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== '';

@Injectable()
export class TariffLimitsService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /** Market tarifi kamida shuncha bo'lishi kerak. */
  async marketMin(): Promise<TariffLimits> {
    return this.read(MARKET_MIN_SQL);
  }

  /** Sotuvchi tarifi ko'pi bilan shuncha bo'lishi mumkin. */
  async sellerMax(): Promise<TariffLimits> {
    return this.read(SELLER_MAX_SQL);
  }

  async coveredLoss(marketId: string): Promise<Record<TariffMode, number>> {
    const market = await this.users.findOne({
      where: { id: String(marketId), role: Roles.MARKET },
      select: {
        id: true,
        covered_loss_home: true,
        covered_loss_center: true,
      },
    });
    return {
      home: Number(market?.covered_loss_home ?? 0),
      center: Number(market?.covered_loss_center ?? 0),
    };
  }

  /** Yangi market: berilmagan tarif — eng kam ruxsat etilgan narx. */
  async resolveNewMarketTariffs(
    next: TariffPair,
    showNames: boolean,
  ): Promise<Record<TariffMode, number | null>> {
    const min = await this.marketMin();
    this.assertMarket(next, min, showNames);
    const resolve = (mode: TariffMode) =>
      isSet(next[mode]) ? Number(next[mode]) : (min[mode]?.amount ?? null);
    return { home: resolve('home'), center: resolve('center') };
  }

  /**
   * Market tarifi o'zgarganda. Qaytadi — o'zgargan turlar (ularda vaqtincha
   * qoplash bekor bo'ladi). O'zgarmagan tarif tekshirilmaydi: forma hamma
   * maydonni qayta yuboradi, eski marketning nomini o'zgartirish to'silmasin.
   */
  async assertMarketChange(
    next: TariffPair,
    current: TariffPair,
    showNames: boolean,
  ): Promise<TariffMode[]> {
    const changed = TARIFF_MODES.filter(
      (mode) =>
        next[mode] !== undefined &&
        Number(next[mode] ?? 0) !== Number(current[mode] ?? 0),
    );
    if (!changed.length) return [];
    const picked = Object.fromEntries(
      changed.map((mode) => [mode, next[mode] ?? 0]),
    ) as TariffPair;
    this.assertMarket(picked, await this.marketMin(), showNames);
    return changed;
  }

  /** Menejer / kuryer tarifi OSHGANDA (kamaytirish Pochtaga zarar emas). */
  async assertSellerRaise(
    next: TariffPair,
    current: TariffPair,
    showNames: boolean,
  ): Promise<void> {
    const raised = TARIFF_MODES.filter(
      (mode) =>
        isSet(next[mode]) && Number(next[mode]) > Number(current[mode] ?? 0),
    );
    if (!raised.length) return;
    const max = await this.sellerMax();
    const errors: Record<string, string> = {};
    for (const mode of raised) {
      const limit = max[mode];
      if (!limit || Number(next[mode]) <= limit.amount) continue;
      errors[`tariff_${mode}`] = showNames
        ? `${MODE_LABEL[mode]} tarif ko'pi bilan ${som(limit.amount)} bo'lishi mumkin: ` +
          `«${limit.name ?? 'market'}» buyurtmasida Pochta zarar ko'radi. Avval market tarifini oshiring`
        : `${MODE_LABEL[mode]} tarif juda katta: ayrim marketlar buyurtmasida Pochta zarar ko'radi. Bosh ofisga murojaat qiling`;
    }
    this.reject(errors, 'tariff_above_market');
  }

  private assertMarket(
    next: TariffPair,
    min: TariffLimits,
    showNames: boolean,
  ): void {
    const errors: Record<string, string> = {};
    for (const mode of TARIFF_MODES) {
      const limit = min[mode];
      if (!limit || !isSet(next[mode])) continue;
      if (Number(next[mode]) >= limit.amount) continue;
      errors[`tariff_${mode}`] =
        `${MODE_LABEL[mode]} narx kamida ${som(limit.amount)} bo'lishi kerak` +
        (showNames && limit.name
          ? `: ${limit.name} har buyurtmadan shuncha oladi, kamida Pochta zarar ko'radi`
          : '');
    }
    this.reject(errors, 'tariff_below_share');
  }

  private reject(errors: Record<string, string>, reason: string): void {
    const messages = Object.values(errors);
    if (!messages.length) return;
    throw new RpcException(
      errorRes(messages.join('. '), 400, { reason, details: errors }),
    );
  }

  private async read(sql: string): Promise<TariffLimits> {
    const rows: LimitRow[] = await this.users.query(sql);
    const limits: TariffLimits = { home: null, center: null };
    for (const row of rows) {
      const amount = Number(row.amount ?? 0);
      if (amount > 0) limits[row.mode] = { amount, name: row.name };
    }
    return limits;
  }
}
