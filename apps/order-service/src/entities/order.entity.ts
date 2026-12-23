import {
  AfterLoad,
  Column,
  DeleteDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
} from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';
import {
  Order_status,
  resolveOrderDisplayStatus,
  Where_deliver,
  type OrderDeliveryMode,
} from '@app/common';
import { OrderItem } from './order-item.entity';
import { OrderTracking } from './order-tracking.entity';
import { Branch } from './branch.entity';
import { OrderCustodyEvent } from './order-custody-event.entity';
import type { CancelHandoverMethod } from '../cancel-return/cancel-return';
import type { CancelUnreceivedMark } from '../cancel-return/cancel-unreceived';

export enum Order_source {
  INTERNAL = 'internal',
  EXTERNAL = 'external',
  BRANCH = 'branch',
}

/**
 * (Celz3rKJ) Buyurtma QAYSI KANAL orqali yaratilgani — `source` (kim:
 * ichki/tashqi/filial) dan alohida o'lchov. Hozircha yagona qiymat `bot`
 * (Telegram bot WebApp, `POST /orders/telegram/bot/create`); NULL — qolgan
 * barcha yo'llar (admin paneli, market, AI tasdiqlash, tashqi API) va ustun
 * qo'shilishidan oldingi buyurtmalar.
 */
export enum OrderCreatedVia {
  BOT = 'bot',
}

/**
 * (lQjt6sKP) ALMASHTIRISH (kafolat-swap) — jismoniy qaytarish holati.
 *
 * YANGI (almashtirish) buyurtmada ham, ESKI (almashtirilayotgan) buyurtmada
 * ham turadi va kuryerning "eskisini oldim" darvozasini boshqaradi:
 *   AWAITING_OLD_PICKUP → kuryer eskini hali olmagan (yangisini SOTISH to'siladi);
 *   OLD_COLLECTED       → kuryer eskini mijozdan oldi (sotuvga ruxsat);
 *   OLD_RETURNED        → eski mahsulot marketga topshirildi (keyingi bosqich).
 *
 * ⚠️ PUL BILAN BOG'LIQ EMAS: eski buyurtmaning statusi (SOTILGAN) va pul
 * yozuvlari o'zgarmaydi — kafolat-swap, reversal yo'q (BeePost modeli).
 */
export enum OrderReplacementState {
  AWAITING_OLD_PICKUP = 'awaiting_old_pickup',
  OLD_COLLECTED = 'old_collected',
  OLD_RETURNED = 'old_returned',
}

export enum OrderHolderType {
  HQ = 'HQ',
  BRANCH = 'BRANCH',
  COURIER = 'COURIER',
  // Terminal custody state: the parcel was handed back to the market (returned /
  // cancelled-and-returned). Closes the custody chain so a returned parcel is no
  // longer attributed to a courier/branch. (Audit I10.)
  MARKET = 'MARKET',
}

@Entity({ name: 'orders' })
@Index('IDX_ORDER_DELETED_AT', ['deleted_at'], {
  where: 'deleted_at IS NOT NULL',
})
/**
 * Tashqi buyurtma dublikat tekshiruvi (`receiveExternalOrders`) shu ikki
 * ustun bo'yicha izlaydi. Indekssiz har kelgan yozuv uchun `orders` jadvali
 * TO'LIQ skanerlanardi (audit EI-11).
 *
 * UNIQUE EMAS: `external_id` NULL bo'lishi mumkin va mavjud ma'lumotda
 * dublikat bo'lsa migratsiya deploy'ni yiqitardi. Himoya kodda qoladi,
 * indeks uni tez qiladi.
 */
@Index('IDX_ORDER_EXTERNAL_LOOKUP', ['external_id', 'operator'], {
  where: '"external_id" IS NOT NULL',
})
/**
 * (lQjt6sKP) Bitta eski buyurtma faqat BITTA faol almashtirish buyurtmasiga
 * bog'lanadi — DB darajasidagi to'siq (kod darajasidagi `FOR UPDATE`
 * tekshiruvining ortida). O'chirilgan (`is_deleted`) almashtirish hisobga
 * olinmaydi: market xato yaratganini o'chirsa, eski buyurtma qayta tanlanadi.
 * Migratsiya 1716000000111.
 */
@Index('UQ_ORDER_REPLACEMENT_OF', ['replacement_of_order_id'], {
  unique: true,
  where: '"replacement_of_order_id" IS NOT NULL AND "is_deleted" = false',
})
@Index('IDX_ORDER_REPLACEMENT_RETURN', ['replacement_state'], {
  where: '"is_replacement_return" = true',
})
/**
 * fL79tFbs / M0EPcJVf — market «Olganlarim» (topshirilganlar) sana oralig'i
 * bilan: `market_id` + topshirish vaqti. Migratsiya 1716000000155.
 */
@Index('IDX_orders_market_handover', ['market_id', 'market_handover_at'], {
  where: '"market_handover_at" IS NOT NULL',
})
/**
 * vNKGbg5q (BG7) — HQ/filialda turgan bekorlar (kichik qism indeks).
 * Migratsiya 1716000000174. Shartdagi `handover_escalated_at` — olib
 * tashlangan 7 kunlik eskalatsiyadan qolgan (endi hech qachon yozilmaydi).
 */
@Index('IDX_orders_cancel_return_waiting', ['market_id'], {
  where:
    '"status" = \'cancelled\' AND "holder_type" IN (\'HQ\', \'BRANCH\') AND "handover_escalated_at" IS NULL',
})
/**
 * onXzDc5n — kuryerdagi buyurtmalar (72 / 48 soat ro'yxatlari, kuryer
 * jamlamasi, 36 soatlik ogohlantirish cron'i): faqat kuryer qo'lidagi faol
 * buyurtmalar, custody vaqti bo'yicha. Migratsiya 1716000000254.
 */
@Index('IDX_orders_courier_hold', ['last_handover_at'], {
  where:
    "\"holder_type\" = 'COURIER' AND \"status\" IN ('on the road', 'waiting', 'waiting_customer') AND \"is_deleted\" = false",
})
/**
 * Elchi Tezkor (BE-02) — faqat `delivery_mode = 'city'` qatorlar (kichik
 * qisman indeks; hub filtri indeksdan foydalanmaydi). Migratsiya
 * 1716000000306.
 */
@Index('IDX_orders_delivery_mode_city', ['market_id', 'createdAt'], {
  where: `"delivery_mode" = 'city'`,
})
/**
 * «Limitdan oshganlar» (ega 2026-12-23) — `GET /orders?overdue=`: ifoda
 * indeksi `COALESCE(last_handover_at, "createdAt")`, faqat bizdagi ochiq
 * buyurtmalar. Ifoda indeksini dekorator ifodalay olmaydi — faqat qayd
 * (`synchronize: false`); haqiqiysi migratsiya 1716000000307 da.
 */
@Index('IDX_orders_overdue', { synchronize: false })
export class Order extends BaseEntity {
  @Column({ type: 'bigint' })
  market_id!: string;

  @Column({ type: 'bigint' })
  customer_id!: string;

  @Column({ type: 'int', default: 0 })
  product_quantity!: number;

  @Column({ type: 'enum', enum: Where_deliver, default: Where_deliver.CENTER })
  where_deliver!: Where_deliver;

  // Money is stored as numeric(14,2) (exact fixed-point) to match
  // order_settlement and keep SUM()/financial aggregations drift-free. The
  // numericTransformer keeps the JS field a `number`, so existing arithmetic
  // and the API contract (still a number) are unchanged.
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  total_price!: number;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  market_tariff!: number | null;

  /**
   * KmWO9gTA — buyurtma OCHILGANDA yetkazish narxi dvigateli ko'rsatgan
   * taxminiy market tarifi (faqat `SALE_PRICING_ENGINE` yoqilgan marketda,
   * migratsiya 1716000000184). Pulga TEGMAYDI — sotuvdagi qotirilgan narx
   * (`market_tariff`) bilan farq jurnalga yoziladi.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  quoted_market_tariff!: number | null;

  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  courier_tariff!: number | null;

  /**
   * Amount the courier KEEPS for this order, snapshotted at sale time per the
   * courier's compensation mode (= tariff for per-order modes, 0 for
   * salary-only). Distinct from courier_tariff (the configured tariff value).
   * Used for exact settlement and rollback math.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  courier_share!: number | null;

  /**
   * Amount the (PARTNER) branch KEEPS for this order, snapshotted at sale time
   * (= Branch.per_order_share for PARTNER branches, 0 for OWNED / HQ).
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  branch_share!: number | null;

  /**
   * Amount actually credited to the branch cashbox at sale time. Manager-direct
   * sales credit the full collected amount, while courier sales keep their
   * existing settlement-based amount. Used to reverse the exact credit.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  branch_cashbox_amount!: number | null;

  /**
   * SOTUV PAYTIDA MIJOZDAN YIG'ILGAN NAQD (snapshot).
   *
   * `total_price − paid_online_amount` — ya'ni kuryer haqiqatan qo'liga
   * olgan pul. Naqd sotuvda u `total_price` ga teng, onlayn to'langan
   * buyurtmada 0, qisman to'langanda oradagi farq.
   *
   * ⚠️ NEGA SNAPSHOT, NEGA QAYTA HISOBLANMAYDI. Rollback sotuvni AYNAN
   * teskari yozishi kerak. `paid_online_amount` esa sotuvdan KEYIN ham
   * o'zgarishi mumkin (qaytarish webhooki uni kamaytiradi). Qayta
   * hisoblansa rollback boshqa summani teskari yozardi va kassada farq
   * qolardi — `courier_share`/`branch_cashbox_amount` aynan shu sababdan
   * snapshot qilingan.
   *
   * `null` — sotuvdan oldin yoki bu ustun paydo bo'lishidan oldin sotilgan
   * eski buyurtmalar. Rollback bunda `total_price` ga qaytadi, ya'ni eski
   * ma'lumot bugungidek ishlaydi.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  sale_collectible_amount!: number | null;

  /**
   * T0UGh8bL — SOTUVDA MARKETGA TO'G'RIDAN-TO'G'RI BERILGAN NAQD (snapshot).
   *
   * `sell {paidAmount: X}`: sotuvchi (kuryer yoki menejer sotuvida filial)
   * yig'ilgan naqddan X ni marketga o'zi bergan. Sotuv tranzaksiyasida market
   * kassasi va sotuvchi kassasidan X yechiladi, settlement oyoqlari ham X ga
   * kamayadi.
   *
   * ⚠️ NEGA ALOHIDA USTUN. `paid_amount` dan X ni ajratib bo'lmaydi: unga
   * market qarzidan avtomatik yopilgan qism (autoPay) ham, HQ'ning keyingi
   * to'lovlari (finance FIFO) ham qo'shiladi. Rollback esa AYNAN sotuv yozgan
   * X oyoqlarini teskari yozishi kerak.
   *
   * `NULL` — sotilmagan, X siz sotilgan yoki ustundan oldingi sotuv (0 bilan
   * bir xil ma'no; backfill kerak emas).
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  sale_market_paid_amount!: number | null;

  /**
   * Narx tushirib qisman sotuvdan OLDINGI summa (ega 2026-11-07). Mahsulot soni
   * kamaymasdan faqat narx tushirilsa (500 000 → 350 000) bola buyurtma
   * ochilmaydi — rollback asl summani shu ustundan qaytaradi va uni tozalaydi.
   * `NULL` — narx tushirilmagan (migratsiya 1716000000212).
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  partly_sell_original_total_price!: number | null;

  /**
   * Sotuv/bekor qilishda kuryer yozgan qo'shimcha xarajat.
   *
   * Ilgari bu summa HECH QAYERDA buyurtmada saqlanmasdi — faqat kassa
   * tarixida (`source_type = EXTRA_COST`) va audit logda qolardi. Oqibati:
   * buyurtmani ko'rib turib qancha xarajat yozilganini bilish uchun kassa
   * tarixini qazish kerak edi, hamkorga (BeePost) esa u UMUMAN yetib
   * bormasdi — hamkor tomonida market hech narsa to'lamasdi va ikki
   * daftar shu summaga ajralib qolardi.
   */
  @Column({ type: 'int', default: 0 })
  extra_cost!: number;

  /**
   * MIJOZ ONLAYN TO'LAGAN SUMMA (Uzum, Alif, Payme, Click, bank).
   *
   * ⚠️ `paid_amount` BILAN ARALASHTIRMANG — ular butunlay boshqa narsa:
   *
   *   `paid_amount`        = MARKET QARZINING avtomatik to'langan qismi
   *                          (`sellOrder` da market kassasining manfiy
   *                          balansidan kelib chiqadi). Mijoz puli EMAS.
   *   `paid_online_amount` = MIJOZ to'lov tizimi orqali to'lagan pul.
   *                          Kuryer bu summani naqd YIG'MASLIGI kerak.
   *
   * `total_price` bilan bir xil tip (`numeric(14,2)`): `to_be_paid` va
   * `paid_amount` — eski `int` ustunlar, ya'ni tiyin saqlamaydi. Yangi
   * maydonni ham `int` qilsak, to'lov tizimidan kelgan tiyinli summa
   * jimgina yumaloqlanardi.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    default: 0,
    transformer: numericTransformer,
  })
  paid_online_amount!: number;

  /**
   * ONLAYN TO'LOV HOLATI.
   *
   * ⚠️ `Order_status.PAID` / `PARTLY_PAID` BILAN ARALASHTIRMANG — ular
   * MARKET bilan hisob-kitob haqida. Bu maydon esa MIJOZNING to'lovi
   * haqida; ikkisi bir-biridan mustaqil.
   *
   * Qiymatlar: `paid` | `partly` | `refunded`. `null` — onlayn to'lov
   * bo'lmagan (COD, oddiy holat).
   *
   * ⚠️ NEGA ENUM EMAS. Postgres enum'iga qiymat qo'shish `ALTER TYPE`
   * migratsiyasini talab qiladi va to'lov holatlari hali barqarorlashmagan
   * (qaytarish, qisman qaytarish, bekor qilish tafsilotlari provayderga
   * qarab farq qiladi). Qiymatlar kodda `PaymentState` tipi bilan
   * cheklanadi.
   */
  @Column({ type: 'varchar', length: 32, nullable: true })
  payment_status!: string | null;

  @Column({ type: 'int', default: 0 })
  to_be_paid!: number;

  @Column({ type: 'int', default: 0 })
  paid_amount!: number;

  @Column({ type: 'enum', enum: Order_status, default: Order_status.NEW })
  status!: Order_status;

  @Column({ type: 'text', nullable: true })
  comment!: string | null;

  @Column({ type: 'varchar', nullable: true })
  operator!: string | null;

  @Column({ type: 'bigint', nullable: true })
  operator_id!: string | null;

  /**
   * VRyloH62 — yorliq/chekdagi "Muammo bo'lsa" 1-raqami (market
   * `default_operator_phone` yoki majburiy holatda formadagi raqam). NULL —
   * raqam yo'q (chekda market raqami chiqadi). Gateway `createOrderInternal`
   * hal qiladi (`order-create/order-operator-phone.ts`).
   */
  @Column({ type: 'varchar', length: 20, nullable: true })
  operator_phone!: string | null;

  /** VRyloH62 — 2-raqam (formada kiritilgan, 1-raqamdan farqli). */
  @Column({ type: 'varchar', length: 20, nullable: true })
  secondary_operator_phone!: string | null;

  @Column({ type: 'bigint', nullable: true })
  post_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  canceled_post_id!: string | null;

  /**
   * Ega 2026-12-20: bekor pochtada qabul qilinmay jo'natuvchiga qaytgan
   * buyurtma — qachon, qaysi pochtada, kim olmagan. Qayta jo'natilsa yoki
   * ushlovchi / holat o'zgarsa tozalanadi. Migratsiya 1716000000300.
   */
  @Column({ type: 'jsonb', nullable: true })
  cancel_unreceived!: CancelUnreceivedMark | null;

  @Column({ type: 'boolean', default: false })
  return_requested!: boolean;

  // MinIO object keys of proof files (image/video) attached to the most recent
  // proof-required sell/cancel operation on this order. Covers proof conditions
  // that produce no expense (e.g. cancelling a zero-total order). Expense-bearing
  // proofs are additionally stored on the matching cashbox_history row.
  @Column({ type: 'jsonb', nullable: true })
  proof_files!: string[] | null;

  /**
   * T8 (0OUcHZ7R) — maxsus belgilar (`OrderSpecialCategory` kodlari, kanonik
   * tartibda). Yaratishda beriladi, keyin faqat
   * `order.special_categories.set` (PUT /orders/:id/special-categories)
   * o'zgartiradi; `update_full` bu maydonni e'tiborsiz qoldiradi.
   */
  @Column({ type: 'varchar', length: 32, array: true, default: () => "'{}'" })
  special_categories!: string[];

  @Column({ type: 'bigint', nullable: true })
  sold_at!: string | null;

  @Column({ type: 'bigint', nullable: true })
  district_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  region_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  branch_id!: string | null;

  /**
   * The order's home (owning/creating) branch — the branch the market submitted
   * it to. Set once at creation and never overwritten, unlike `branch_id` which
   * tracks the current physical location. Drives the return-to-market rules
   * (market may collect at HQ or at the home branch).
   */
  @Column({ type: 'bigint', nullable: true })
  home_branch_id!: string | null;

  @ManyToOne(() => Branch, {
    nullable: true,
    createForeignKeyConstraints: false,
  })
  @JoinColumn({ name: 'branch_id' })
  branch!: Branch | null;

  @Column({ type: 'bigint', nullable: true })
  current_batch_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  courier_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  assigned_at!: Date | null;

  @Column({ type: 'enum', enum: OrderHolderType, default: OrderHolderType.HQ })
  holder_type!: OrderHolderType;

  @Column({ type: 'bigint', nullable: true })
  holder_branch_id!: string | null;

  @Column({ type: 'bigint', nullable: true })
  holder_courier_id!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  last_handover_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  last_handover_by!: string | null;

  /**
   * fL79tFbs (BG2) — posilka MARKETGA TOPSHIRILGAN payt, xodim, usul va joy.
   *
   * Ilgari topshirish faqat holat (`returned_to_market`) va tracking izohi
   * bilan qolardi: QR yo'lida tracking `metadata` siz yozilardi, yagona
   * `mark-returned-to-market` esa `last_handover_at` ni ham yangilamasdi —
   * ro'yxatda «qachon, qayerda, qanday topshirildi» ni ko'rsatib bo'lmasdi.
   * Endi ikkala topshirish yo'li (`completeMarketCancelledHandover`,
   * `markReturnedToMarket`) shu ustunlarni yozadi; eski yozuvlar migratsiya
   * 1716000000155 da tracking/custody tarixidan to'ldirilgan (usul aniqlanmasa
   * — NULL). Ombor buyurtmasining omborga qaytishi (`warehouse_returned`)
   * marketga topshirish EMAS — bu ustunlar unda NULL qoladi.
   *
   *   - `market_handover_method` — `CancelHandoverMethod` (`qr` | `manual` |
   *     `no_qr` | `pin` | `admin`), DB CHECK bilan (migratsiya 287);
   *   - `market_handover_branch_id` — topshirilgan joy (HQ ham filial).
   */
  @Column({ type: 'timestamptz', nullable: true })
  market_handover_at!: Date | null;

  @Column({ type: 'bigint', nullable: true })
  market_handover_by!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  market_handover_method!: CancelHandoverMethod | null;

  @Column({ type: 'bigint', nullable: true })
  market_handover_branch_id!: string | null;

  /**
   * Ega 2026-12-16 («Omborga qaytdi», B varianti): ombor buyurtmasi bekor
   * bo'lib omborga qaytgan payt (`OrderWarehouseService.returnToWarehouse`).
   * Holat `returned_to_market` QOLADI (pul, hisob-kitob, hamkor — o'zgarmaydi);
   * ekranda `display_status = 'returned_to_warehouse'` («Omborga qaytdi»).
   * Migratsiya 1716000000294 (tracking `warehouse_returned` dan backfill).
   */
  @Column({ type: 'timestamptz', nullable: true })
  returned_to_warehouse_at!: Date | null;

  /**
   * Ko'rsatish holati (ustun EMAS): `status`, faqat omborga qaytganida
   * `returned_to_warehouse`. O'qilgan (`find`/`getMany`) har buyurtmada —
   * ro'yxat, tafsilot, qidiruv, market va menejer ko'rinishlari bir xil.
   */
  display_status?: string;

  /**
   * Jonli maydon (getter): o'qilgandan keyin `status` o'zgarsa ham (sotish,
   * bekor, omborga qaytish …) javob / spread / JSON hozirgi holatni beradi —
   * yuklashdagi eski qiymat qolib ketmaydi. Qo'lda yozish e'tiborsiz
   * (`status` va `returned_to_warehouse_at` dan hisoblanadi). Qisman select
   * (`status` yo'q) — maydon qo'shilmaydi.
   */
  @AfterLoad()
  protected computeDisplayStatus(): void {
    if (this.status === undefined) return;
    Object.defineProperty(this, 'display_status', {
      enumerable: true,
      configurable: true,
      get: (): string =>
        resolveOrderDisplayStatus(this.status, this.returned_to_warehouse_at),
      set: (): void => undefined,
    });
  }

  /**
   * Bekor posilka HQ/filialda olib ketishga tayyor ekani marketga BIRINCHI
   * marta aytilgan payt — kunlik jamlanma (`CancelDailyDigestService`, 20:00)
   * faqat bo'sh bo'lsa to'ldiradi. Holat o'zgarmaydi. Migratsiya 1716000000174.
   */
  @Column({ type: 'timestamptz', nullable: true })
  handover_notified_at!: Date | null;

  /**
   * ESKIRGAN: 7 kunlik admin eskalatsiyasi olib tashlandi (ega 2026-12-20) —
   * endi yozilmaydi; eski qiymatlar tarix uchun qoladi.
   */
  @Column({ type: 'timestamptz', nullable: true })
  handover_escalated_at!: Date | null;

  /**
   * onXzDc5n — buyurtma kuryerda 36 soatga yetganda («48 soatga
   * yaqinlashdi») kuryer va marketga ogohlantirish ketgan payt. Takror
   * yubormaslik belgisi: `>= last_handover_at` — shu kuryerga topshirishda
   * xabar ketgan (`CourierHoldWarningService` shartli UPDATE bilan qo'yadi).
   * Holat o'zgarmaydi. Migratsiya 1716000000254.
   */
  @Column({ type: 'timestamptz', nullable: true })
  courier_hold_warned_at!: Date | null;

  @Column({ type: 'text', nullable: true })
  return_reason!: string | null;

  @Column({ type: 'varchar', nullable: true })
  address!: string | null;

  /**
   * txmkXVBa: mijoz qo'shimcha raqamining buyurtmadagi nusxasi («Faqat shu
   * buyurtmada» — karta o'zgarmaydi). Migratsiya 1716000000157.
   */
  @Column({ type: 'varchar', length: 32, nullable: true })
  extra_number!: string | null;

  // Skaner qidiruvi shu ustun bo'yicha (D148eHMA) — migratsiya 1716000000058.
  @Index('IDX_ORDER_QR_CODE_TOKEN', {
    where: '"qr_code_token" IS NOT NULL',
  })
  @Column({ type: 'varchar', nullable: true })
  qr_code_token!: string | null;

  // Qisman sotuv bolalari bo'yicha qidiruv (hamkor GET, rollback) —
  // migratsiya 1716000000293.
  @Index('IDX_ORDERS_PARENT_ORDER_ID', {
    where: '"parent_order_id" IS NOT NULL',
  })
  @Column({ type: 'bigint', nullable: true })
  parent_order_id!: string | null;

  /**
   * (lQjt6sKP) YANGI buyurtma qaysi ESKI (yetkazilgan) buyurtma O'RNIGA
   * almashtirish sifatida ketayotgani. `parent_order_id` dan ALOHIDA (u
   * qisman sotuv bola-buyurtmasiniki). Faqat yaratishda yoziladi
   * (`POST /orders` → `replaced_order_id`), PATCH orqali o'zgarmaydi.
   */
  @Column({ type: 'bigint', nullable: true })
  replacement_of_order_id!: string | null;

  /** (lQjt6sKP) Jismoniy qaytarish holati — `OrderReplacementState`. */
  @Column({
    type: 'enum',
    enum: OrderReplacementState,
    enumName: 'orders_replacement_state_enum',
    nullable: true,
  })
  replacement_state!: OrderReplacementState | null;

  /**
   * (lQjt6sKP) ESKI buyurtmada `true` — u almashtirishga tanlangan va
   * mahsuloti qaytarilishi kerak. Statusi (SOTILGAN) va puli O'ZGARMAYDI.
   */
  @Column({ type: 'boolean', default: false })
  is_replacement_return!: boolean;

  /** (lQjt6sKP) Kuryer "eskisini oldim" deb tasdiqlagan vaqt (sotuvda). */
  @Column({ type: 'timestamptz', nullable: true })
  old_item_collected_at!: Date | null;

  @Column({ type: 'varchar', nullable: true })
  external_id!: string | null;

  /**
   * KIRUVCHI QOP — hamkor bir qopda yuborgan posilkalar guruhi.
   *
   * ⚠️ NEGA KERAK. Hamkor posilkalari bittalab keladi va kiruvchi ekranda
   * tekis ro'yxat bo'lib turardi. Operator "12 posilka kelayotgan edi,
   * 11 tasi yetdi" degan holatni KO'RMASDI, va 12 posilkani bittalab
   * skanerlashga majbur edi.
   *
   * `external_batch_ref`   — hamkor tomonidagi qop id'si (guruhlash uchun)
   * `external_batch_token` — QOP USTIDAGI QR (bitta skan, butun qop)
   * `external_batch_size`  — hamkor AYTGAN son
   *
   * ⚠️ `external_batch_size` biz sanagan son EMAS. Ikkisi farq qilsa qop
   * to'liq yetib kelmagan degani — biz sanagan son bilan almashtirish bu
   * farqni YASHIRARDI.
   */
  @Column({ type: 'varchar', nullable: true })
  external_batch_ref!: string | null;

  @Index('IDX_ORDER_EXTERNAL_BATCH_TOKEN', { where: 'is_deleted = false' })
  @Column({ type: 'varchar', nullable: true })
  external_batch_token!: string | null;

  @Column({ type: 'int', nullable: true })
  external_batch_size!: number | null;

  /**
   * BE-135 (migratsiya 1716000000312): mijoz to'laydigan yetkazish, so'm —
   * hamkor `delivery_price` i, fiskal chekdagi yetkazish qatori uchun.
   *
   * ⚠️ PUL HISOBIGA KIRMAYDI: Elchi tarifi emas (`market_tariff`), summa
   * `total_price` ICHIDA turibdi — qo'shib yuborilmasin. `select: false`:
   * mavjud javoblar o'zgarmaydi. NULL — chek ma'lumoti kelmagan.
   */
  @Column({
    type: 'numeric',
    precision: 14,
    scale: 2,
    nullable: true,
    select: false,
    transformer: numericTransformer,
  })
  customer_delivery_price?: number | null;

  /**
   * HAMKOR POSILKASI SKANERGACHA YASHIRIN (ega 2026-12-09, Rizo qopi).
   *
   * `true` — Partner API oldindan yuklagan, Elchi xodimi hali jismonan
   * SKANERLAMAGAN posilka. Faqat hamkor yaratish yo'li (`order.create` +
   * `partner:<pid>:…` kaliti, so'rovchi aynan o'sha hamkor) yozadi; oddiy
   * POST /orders, bot, AI, sayt importi HECH QACHON yozmaydi.
   *
   * Yashirin posilka xodim/market ro'yxatlari, sonlari, qidiruvi, eksporti,
   * dashboard va hisobotlariga KIRMAYDI (`intakeVisibleSql`), qidiruv
   * indeksiga yozilmaydi, «yangi buyurtma» bildirishnomasi va Telegram
   * kartasi yuborilmaydi. Skan yo'llari (`receive-by-scan`, `/scan/:token`,
   * QR lookup), Partner API o'qishlari va hamkor bekor qilishi uni
   * BARIBIR topadi.
   *
   * `false` ga faqat qabul (`receiveNewOrders`, NEW → RECEIVED shartli
   * UPDATE'i) o'tkazadi — o'sha UPDATE `createdAt` ni ham skan vaqtiga
   * suradi (ega: ro'yxat va hisobotdagi sana — skan kuni). Hamkor qabul
   * qilinmagan posilkani bekor qilsa — yashirin QOLADI. Migratsiya
   * 1716000000290 (backfill yo'q).
   */
  @Column({ type: 'boolean', default: false })
  intake_hidden!: boolean;

  @Column({ type: 'enum', enum: Order_source, default: Order_source.INTERNAL })
  source!: Order_source;

  /**
   * (Celz3rKJ) Yaratish kanali (`OrderCreatedVia`): faqat gateway bot yo'li
   * `order.create` payloadining YUQORI darajasida `created_via: 'bot'`
   * yuboradi (mijoz DTO'sida emas — soxtalashtirib bo'lmaydi). NULL —
   * boshqa kanallar va eski buyurtmalar (backfill yo'q). "AI xarajat" paneli
   * buyurtma manbasidagi `bot` ulushi shu ustundan.
   */
  @Column({ type: 'varchar', length: 16, nullable: true })
  created_via!: string | null;

  /**
   * 6kHnNH9j — buyurtma qayerdan ketadi: `HQ` (hozirgi oqim) yoki
   * `WAREHOUSE` (viloyat filiali omboridan, `warehouse_id` bilan; band/chiqim/
   * qaytish — `warehouse/order-warehouse.service.ts`). Faqat order-service
   * yozadi (yaratishda), API orqali o'zgarmaydi. Migratsiya 1716000000153.
   */
  @Column({ type: 'varchar', length: 16, default: 'HQ' })
  fulfillment_source!: 'HQ' | 'WAREHOUSE';

  /**
   * Elchi Tezkor (BE-02) — yetkazish rejimi: `hub` (viloyat oqimi, sukut —
   * barcha eski buyurtmalar) yoki `city` (shahar ichida COD, statuslari
   * 1:1 `city_order` da). CHECK `CHK_orders_delivery_mode`, qisman indeks
   * `IDX_orders_delivery_mode_city`. Migratsiya 1716000000306.
   *
   * ⚠️ Hub ro'yxat/son/hisobotlari Tezkor qatorini ko'rmasligi kerak —
   * `hubDeliveryModeSql(alias)` (`@app/common`). PR-A da hali qo'shilmagan
   * (Tezkor buyurtmasi PR-B gacha yaratilmaydi); joylar ro'yxati —
   * docs/BACKEND_MAP.md «Elchi Tezkor — city order model».
   */
  @Column({ type: 'varchar', length: 8, default: 'hub' })
  delivery_mode?: OrderDeliveryMode;

  /** 6kHnNH9j — catalog `warehouses.id` (faqat `WAREHOUSE` buyurtmada). */
  @Column({ type: 'bigint', nullable: true })
  warehouse_id!: string | null;

  /**
   * Soft delete marker. NULL when the order is active.
   *
   * TypeORM auto-filters `deleted_at IS NULL` from every query unless the
   * caller opts in with `withDeleted()`. The legacy `isDeleted` boolean is
   * still kept in sync by the soft-delete helper so existing code that
   * filters on it continues to work.
   */
  @DeleteDateColumn({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deleted_at!: Date | null;

  @OneToMany(() => OrderItem, (item) => item.order, { cascade: true })
  items!: OrderItem[];

  @OneToMany(() => OrderTracking, (tracking) => tracking.order)
  tracking!: OrderTracking[];

  @OneToMany(() => OrderCustodyEvent, (event) => event.order)
  custody_events!: OrderCustodyEvent[];
}
