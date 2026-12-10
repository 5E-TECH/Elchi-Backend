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
 *
 * MARKETGA BERILGAN PUL AYRILADI (ega 2026-12-09/10, «marketga to'lagan
 * pullarimiz 3 tasidan ham ayrilishi kerak»). Market summalari endi «hali
 * berilmagan» qism:
 *   - «Jarayondagi buyurtmalar» — ikki qiymat: narx (pochta puli bilan) va
 *     narx − pochta puli (sotilganda qotirilgan `market_tariff`, sotilmaganda
 *     marketning hozirgi tarifi: markazga / uyga; otkazdan olinmaydi). Ikkalasidan
 *     ham qisman to'langan buyurtmaning to'langan qismi (`paid_amount`) ayriladi
 *     (to'liq to'langan — `paid` — bu yerda avvaldan yo'q);
 *   - «Sotuvdan sof tushum» / «Tasdiqlangan summa» — har sotilgan buyurtmaning
 *     marketga HALI BERILMAGAN sof qoldig'i (`marketSaleUnpaidSql`) minus
 *     sotilmagan (bekor/qaytgan) buyurtmalarning marketdan yechilgan qo'shimcha
 *     xarajati. Bu market kassasi bilan bir xil hisob (test bazasi, 2026-12-09:
 *     19 marketdan 17 tasida tiyinigacha; qolgan ikkitasi — sotuvsiz ortiqcha
 *     to'lov, u hech bir buyurtmaga tushmaydi).
 * «Berilgan pul» manbasi — buyurtmaning o'zi: finance har marketga to'lovda
 * (va to'lov qaytarilganda) pulni buyurtmalarga FIFO bilan yozadi
 * (`paid_amount` + `paid` / `partly_paid`). Dashboard ham, HQ'ning «Marketga
 * to'lov» kartasi ham shu bitta so'rovdan (`getMarketSaleAmounts`) o'qiydi.
 * Menejer (filial) summalari o'zgarmagan.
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

/**
 * Marketga hali to'lanayotgan (puli to'liq berilmagan) sotilgan holatlar.
 * `paid` — to'liq berilgan.
 */
export const MARKET_UNPAID_SOLD_STATUSES: readonly Order_status[] =
  Object.freeze([Order_status.SOLD, Order_status.PARTLY_PAID]);

/**
 * Otkaz holatlari — bu buyurtmalardan pochta puli olinmaydi (tovar marketga
 * qaytadi). «Jarayondagi»da ular faqat marketga hali topshirilmaganida bor.
 */
export const MARKET_REFUSED_STATUSES: readonly Order_status[] = Object.freeze([
  Order_status.CANCELLED,
  Order_status.CANCELLED_SENT,
  Order_status.CLOSED,
  Order_status.RETURNED_TO_MARKET,
]);

/**
 * Buyurtmaning marketga BERILGAN qismi (`paid_amount`), faqat puli hali
 * to'liq berilmagan sotilgan holatlarda (parametr `:unpaidSoldStatuses`).
 * Boshqa holatlarda 0: `paid` «Jarayondagi»da yo'q, sotilmaganda to'lov yo'q
 * (rollback `paid_amount` ni 0 qiladi).
 */
function inProcessPaidSql(alias = 'o'): string {
  return (
    `(CASE WHEN ${alias}.status IN (:...unpaidSoldStatuses) ` +
    `THEN COALESCE(${alias}.paid_amount, 0) ELSE 0 END)`
  );
}

/**
 * «Jarayondagi» — pochta puli bilan: narx minus marketga berilgan qism.
 */
export function inProcessGrossSql(alias = 'o'): string {
  return `(${alias}.total_price - ${inProcessPaidSql(alias)})`;
}

/**
 * «Jarayondagi» — pochta puli ayrilgan: narx − pochta puli − berilgan qism.
 * Pochta puli: sotuvda qotirilgan `market_tariff`; sotilmaganda dvigatel
 * taxmini (`quoted_market_tariff`), u ham yo'q bo'lsa marketning hozirgi
 * tarifi — sotuvdagi standart yo'l kabi (`where_deliver = center` → markaz,
 * aks holda uy; parametrlar `:centerTariff`, `:homeTariff`). Otkazdan
 * (`:refusedStatuses`) pochta puli olinmaydi.
 */
export function inProcessNetSql(alias = 'o'): string {
  const tariff =
    `COALESCE(${alias}.market_tariff, ${alias}.quoted_market_tariff, ` +
    `CASE WHEN ${alias}.where_deliver = 'center' ` +
    `THEN CAST(:centerTariff AS numeric) ELSE CAST(:homeTariff AS numeric) END)`;
  return (
    `(${alias}.total_price ` +
    `- (CASE WHEN ${alias}.status IN (:...refusedStatuses) THEN 0 ELSE ${tariff} END) ` +
    `- ${inProcessPaidSql(alias)})`
  );
}

/**
 * Sotilgan buyurtmaning marketga HALI BERILMAGAN sof qoldig'i — ISHORALI,
 * market kassasi bilan bir xil hisob:
 *   - `sold` / `partly_paid`: (narx − pochta puli) − qo'shimcha xarajat −
 *     berilgan qism (finance `marketOrderRemaining` bilan bir xil, faqat
 *     `to_be_paid` o'rniga narx − tarif: narx tarifdan kam sotuvda
 *     `to_be_paid` 0 ga qisilgan, kassadan esa farq yechilgan);
 *   - `paid`: (narx − pochta puli) − `paid_amount` — finance to'liq to'langanda
 *     `paid_amount = to_be_paid` yozadi (qo'shimcha xarajat shu ichida), odatda 0.
 */
export function marketSaleUnpaidSql(alias = 'o'): string {
  const net = marketSaleNetSql(alias);
  return (
    `(CASE WHEN ${alias}.status = '${Order_status.PAID}' ` +
    `THEN ${net} - COALESCE(${alias}.paid_amount, 0) ` +
    `ELSE ${net} - COALESCE(${alias}.extra_cost, 0) - COALESCE(${alias}.paid_amount, 0) END)`
  );
}

/**
 * Market summalari uchun ustunlar (parametrlar: `:notInProcessStatuses`,
 * `:unpaidSoldStatuses`, `:refusedStatuses`, `:centerTariff`, `:homeTariff`,
 * `:amountSoldStatuses`, `:confirmCutoffMs`).
 *   - `in_process`, `in_process_net`, `in_process_count` — «Jarayondagi»;
 *   - `sold_unpaid`, `confirmed_unpaid` — sotilganlarning berilmagan qoldig'i
 *     (hammasi / 48 soatdan oshgani);
 *   - `sold_count` — puli hali to'liq berilmagan sotilgan buyurtmalar soni;
 *   - `other_extra_cost` — sotilmagan buyurtmalarning (bekor/qaytgan)
 *     marketdan yechilgan qo'shimcha xarajati.
 */
export function marketAmountSelects(alias = 'o'): Array<[string, string]> {
  const inProcess = inProcessSql(alias);
  const isSold = `${alias}.status IN (:...amountSoldStatuses)`;
  const unpaid = marketSaleUnpaidSql(alias);
  return [
    [
      `COALESCE(SUM(${inProcessGrossSql(alias)}) FILTER (WHERE ${inProcess}), 0)`,
      'in_process',
    ],
    [
      `COALESCE(SUM(${inProcessNetSql(alias)}) FILTER (WHERE ${inProcess}), 0)`,
      'in_process_net',
    ],
    [`COUNT(*) FILTER (WHERE ${inProcess})`, 'in_process_count'],
    [`COALESCE(SUM(${unpaid}) FILTER (WHERE ${isSold}), 0)`, 'sold_unpaid'],
    [
      `COALESCE(SUM(${unpaid}) FILTER (WHERE ${isSold} ` +
        `AND ${alias}.sold_at <= :confirmCutoffMs), 0)`,
      'confirmed_unpaid',
    ],
    [
      `COUNT(*) FILTER (WHERE ${alias}.status IN (:...unpaidSoldStatuses))`,
      'sold_count',
    ],
    [
      `COALESCE(SUM(COALESCE(${alias}.extra_cost, 0)) FILTER (WHERE NOT (${isSold})), 0)`,
      'other_extra_cost',
    ],
  ];
}

export interface MarketSaleAmounts {
  /**
   * Jarayondagi buyurtmalar narxi (pochta puli bilan), marketga berilgan qismi
   * ayrilgan.
   */
  in_process: number;
  /**
   * Xuddi shu, pochta puli ham ayrilgan. `null` — market tarifini o'qib
   * bo'lmadi (identity javob bermadi / market topilmadi).
   */
  in_process_net: number | null;
  in_process_count: number;
  /**
   * Sotilgan buyurtmalar: narx − Elchi tarifi − qo'shimcha xarajat, marketga
   * berilgan pul ayrilgan (sotilmagan buyurtmalarning qo'shimcha xarajati ham).
   */
  sold_net: number;
  /** Puli hali to'liq berilmagan sotilgan buyurtmalar soni. */
  sold_count: number;
  /** Shundan sotilganiga `confirm_hours` soatdan ko'p bo'lgani. */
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
