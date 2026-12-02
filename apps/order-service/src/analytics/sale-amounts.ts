import { Order_status } from '@app/common';
import { cancelReturnStageSql } from '../cancel-return/cancel-return';

/**
 * 8Bn5CEjh — DASHBOARD SUMMALARI (ega so'rovi va aniqlashtirishi 2026-12-02).
 *
 * Market bosh sahifasida 3 ta, filial panelida (menejer) 2 ta summa:
 *   - «Jarayondagi buyurtmalar» (faqat market) — pochta qabul qilgan
 *     buyurtmalar NARXI (tarif AYIRILMAYDI), puli marketga to'liq berilgan
 *     (`paid`) va otkaz bo'lib marketga topshirilganlari («Marketga
 *     topshirildi», `cancel_stage=market`) AYIRILGAN holda. Mijoz to'lagan,
 *     lekin puli marketga hali berilmagan (`sold`, `partly_paid`) — QOLADI;
 *   - «Sotuvdan sof tushum» — sotilgan buyurtmalar narxi MINUS tarif:
 *       market  — Elchi (pochta) tarifi, sotuvda qotirilgan `market_tariff`;
 *       filial  — filial tarifi: sotuvda qotirilgan kuryer/menejer ulushi
 *                 (`courier_share`, eski qatorda `courier_tariff`) + hamkor
 *                 filial ulushi (`branch_share`). Sotuv daftaridagi «filial
 *                 HQ'ga qarzdor: yig'ilgan − kuryer ulushi − filial ulushi»
 *                 va `PROFIT_SQL` dagi AYNI ulushlar;
 *   - «Tasdiqlangan summa» — shu sof tushumning «Sotish» bosilganiga
 *     (`sold_at`) market uchun 48, menejer uchun 24 soatdan ko'p bo'lgan qismi.
 *
 * DAVR YO'Q — summalar HAMMA VAQT bo'yicha (ega: «sana bilan cheklanmaydi»);
 * dashboard davri (Bugun / Bu hafta / …) ularni o'zgartirmaydi. Alohida
 * «tasdiq» yozuvi yo'q: `sold_at` har sotuvda yangidan yoziladi, sotuv ortga
 * qaytarilsa o'chadi (holat ham sotilmagan bo'ladi) — rollback qilingan sotuv
 * summalardan o'zi chiqadi.
 */

export const MARKET_SALE_CONFIRM_HOURS = 48;
export const BRANCH_SALE_CONFIRM_HOURS = 24;

const HOUR_MS = 60 * 60 * 1000;

/**
 * «Tasdiqlangan» chegarasi: `sold_at` (epoch ms, bigint) shu qiymatdan katta
 * bo'lmasa — sotilganiga `hours` soatdan ko'p (aniq vaqt farqi, ish kuni
 * sozlamasi bu yerga tegmaydi — onXzDc5n soatlari kabi).
 */
export function saleConfirmCutoffMs(now: Date, hours: number): string {
  return String(now.getTime() - hours * HOUR_MS);
}

/** Sotilgan buyurtma: narx minus Elchi (pochta) tarifi. */
export function marketSaleNetSql(alias = 'o'): string {
  return `(${alias}.total_price - COALESCE(${alias}.market_tariff, 0))`;
}

/** Sotilgan buyurtma: narx minus filial tarifi (kuryer/menejer + hamkor ulushi). */
export function branchSaleNetSql(alias = 'o'): string {
  return (
    `(${alias}.total_price ` +
    `- COALESCE(${alias}.courier_share, ${alias}.courier_tariff, 0) ` +
    `- COALESCE(${alias}.branch_share, 0))`
  );
}

/**
 * Sotilgan buyurtmalar uchun 3 ta ustun: `sold_count`, `sold_net`,
 * `confirmed` (parametrlar `:amountSoldStatuses`, `:confirmCutoffMs`).
 * `netSql` — `marketSaleNetSql` yoki `branchSaleNetSql`.
 */
export function soldAmountSelects(
  netSql: string,
  alias = 'o',
): Array<[string, string]> {
  const isSold = `${alias}.status IN (:...amountSoldStatuses)`;
  return [
    [`COUNT(*) FILTER (WHERE ${isSold})`, 'sold_count'],
    [`COALESCE(SUM(${netSql}) FILTER (WHERE ${isSold}), 0)`, 'sold_net'],
    [
      `COALESCE(SUM(${netSql}) FILTER (WHERE ${isSold} ` +
        `AND ${alias}.sold_at <= :confirmCutoffMs), 0)`,
      'confirmed',
    ],
  ];
}

/**
 * «Jarayondagi buyurtmalar»dan tashqaridagi holatlar: pochta hali qabul
 * qilmagan («Yangi» — tovar marketda) va puli marketga to'liq berilgan.
 * Qisman to'langan (`partly_paid`) — pul hali to'liq berilmagan, QOLADI.
 */
export const NOT_IN_PROCESS_STATUSES: readonly Order_status[] = Object.freeze([
  Order_status.CREATED,
  Order_status.NEW,
  Order_status.PAID,
]);

/**
 * «Marketga topshirildi» — `GET /orders?cancel_stage=market` tabi bilan AYNI
 * shart (`cancelReturnStageSql`), bu buyurtmalar «Jarayondagi buyurtmalar»dan
 * ayiriladi. `COALESCE(…, false)` — `NOT` bilan ishlatiladi: shartdagi
 * NULL ustun (masalan eski `holder_type`) qatorni jimgina tushirib qoldirmasin.
 */
export function handedBackToMarketSql(alias = 'o'): string {
  return `COALESCE(${cancelReturnStageSql('market', alias)}, false)`;
}

/** «Jarayondagi buyurtmalar» sharti (parametr `:notInProcessStatuses`). */
export function inProcessSql(alias = 'o'): string {
  return (
    `(${alias}.status NOT IN (:...notInProcessStatuses) ` +
    `AND NOT ${handedBackToMarketSql(alias)})`
  );
}

export interface MarketSaleAmounts {
  /** Jarayondagi buyurtmalar narxi (tarif ayirilmagan). */
  in_process: number;
  in_process_count: number;
  /** Sotilgan buyurtmalar: narx − Elchi tarifi. */
  sold_net: number;
  sold_count: number;
  /** Shulardan sotilganiga `confirm_hours` soatdan ko'p bo'lgani. */
  confirmed: number;
  confirm_hours: number;
}

export interface BranchSaleAmounts {
  /** Sotilgan buyurtmalar: narx − filial tarifi. */
  sold_net: number;
  sold_count: number;
  confirmed: number;
  confirm_hours: number;
}

/** numeric(14,2) yig'indisini songa (2 xona) o'tkazadi; buzuq qiymat — 0. */
export function toAmount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0;
}

/** COUNT natijasini butun songa; buzuq qiymat — 0. */
export function toCount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(Math.trunc(number), 0) : 0;
}
