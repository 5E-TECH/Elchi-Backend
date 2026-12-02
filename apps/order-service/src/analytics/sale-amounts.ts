import { Order_status } from '@app/common';
import { cancelReturnStageSql } from '../cancel-return/cancel-return';

/**
 * 8Bn5CEjh — DASHBOARD SUMMALARI (ega so'rovi 2026-12-02).
 *
 * Market bosh sahifasida 3 ta, filial panelida (menejer) 2 ta summa:
 *   - «Pochtaga berilgan» (faqat market) — pochta qabul qilgan buyurtmalar,
 *     marketga to'liq to'langan (`paid`) va otkaz bo'lib marketga
 *     topshirilganlari («Marketga topshirildi», `cancel_stage=market`)
 *     AYIRILGAN holda (ega: «qachonki buyurtma to'landi yoki otkaz bo'lib
 *     marketga topshirildi bo'lsa shu buyurtmani summasini ayirib ket»);
 *   - «Sotilgan» — «Sotilgan» kartasida sanalgan buyurtmalar summasi;
 *   - «Tasdiqlangan» — shulardan «Sotish» bosilganiga (`sold_at`) market uchun
 *     48, menejer uchun 24 soatdan ko'p bo'lganlari.
 *
 * SUMMA — buyurtmaning `total_price` i: buyurtmalar ro'yxatidagi «Summa» va
 * filial panelidagi «Market kesimi» bilan bir xil maydon.
 *
 * Davr — dashboardning davri, yonidagi kartalar bilan AYNI oyna (summalar
 * shu kartalarning so'rovlariga qo'shilgan). Alohida «tasdiq» yozuvi yo'q:
 * `sold_at` har sotuvda yangidan yoziladi, sotuv ortga qaytarilsa o'chadi —
 * shuning uchun rollback qilingan sotuv summalardan o'zi chiqadi.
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

/** «Tasdiqlangan» summa ifodasi (parametr `:confirmCutoffMs`). */
export function confirmedSaleAmountSql(alias = 'o'): string {
  return (
    `COALESCE(SUM(CASE WHEN ${alias}.sold_at <= :confirmCutoffMs ` +
    `THEN ${alias}.total_price ELSE 0 END), 0)`
  );
}

/** Buyurtmalar summasi ifodasi. */
export function orderAmountSql(alias = 'o'): string {
  return `COALESCE(SUM(${alias}.total_price), 0)`;
}

/**
 * «Pochtaga berilgan»dan tashqaridagi holatlar: pochta hali qabul qilmagan
 * («Yangi» — tovar marketda) va marketga to'liq to'langan. Qisman to'langan
 * (`partly_paid`) — pul hali to'liq berilmagan, summada QOLADI.
 */
export const NOT_HANDED_OR_PAID_STATUSES: readonly Order_status[] =
  Object.freeze([Order_status.CREATED, Order_status.NEW, Order_status.PAID]);

/**
 * «Marketga topshirildi» — `GET /orders?cancel_stage=market` tabi bilan AYNI
 * shart (`cancelReturnStageSql`), bu buyurtmalar «Pochtaga berilgan»dan
 * ayiriladi. `COALESCE(…, false)` — `NOT` bilan ishlatiladi: shartdagi
 * NULL ustun (masalan eski `holder_type`) qatorni jimgina tushirib qoldirmasin.
 */
export function handedBackToMarketSql(alias = 'o'): string {
  return `COALESCE(${cancelReturnStageSql('market', alias)}, false)`;
}

export interface MarketSaleAmounts {
  /** Pochtaga berilgan, yakunlanmagan (to'lanmagan, marketga qaytarilmagan). */
  handed_to_post: number;
  /** «Sotilgan» kartasidagi buyurtmalar summasi. */
  sold: number;
  /** Shulardan sotilganiga `confirm_hours` soatdan ko'p bo'lgani. */
  confirmed: number;
  confirm_hours: number;
}

export interface BranchSaleAmounts {
  sold: number;
  confirmed: number;
  confirm_hours: number;
}

/** numeric(14,2) yig'indisini songa (2 xona) o'tkazadi; buzuq qiymat — 0. */
export function toAmount(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 100) / 100 : 0;
}
