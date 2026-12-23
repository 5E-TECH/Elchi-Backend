import { Column, Entity, ManyToOne, JoinColumn } from 'typeorm';
import { BaseEntity, numericTransformer } from '@app/common';
import { Order } from './order.entity';

@Entity({ name: 'order_items' })
export class OrderItem extends BaseEntity {
  @Column({ type: 'bigint', nullable: true })
  product_id!: string | null;

  /** External partner item nomi; internal catalog itemlarida null bo‘lishi mumkin. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  product_name!: string | null;

  @Column({ type: 'bigint' })
  order_id!: string;

  @Column({ type: 'int', default: 1 })
  quantity!: number;

  /*
   * Elchi Tezkor (BE-02, migratsiya 1716000000306) — chek va COD qatorlari
   * (M-03, M-14, fiskal). Hammasi NULL: hub buyurtmalari yozmaydi va
   * o'qimaydi. COD faqat tovar qatorlaridan hisoblanadi.
   *
   * BE-135: `unit_price` va `mxik_code` ni hamkor posilkasi (chek maydonlari
   * bilan kelgani) ham yozadi — pastdagi ustunlar bilan birga.
   */
  @Column({
    type: 'numeric',
    precision: 20,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  unit_price?: number | null;

  @Column({
    type: 'numeric',
    precision: 20,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  line_total?: number | null;

  /** MXIK (IKPU) kodi — 17 raqam (`CHK_order_items_mxik_code`). */
  @Column({ type: 'varchar', length: 17, nullable: true })
  mxik_code?: string | null;

  /** O'lchov birligi kodi (soliq klassifikatori). */
  @Column({ type: 'varchar', length: 16, nullable: true })
  unit_code?: string | null;

  /** QQS stavkasi, % (0…100). */
  @Column({
    type: 'numeric',
    precision: 5,
    scale: 2,
    nullable: true,
    transformer: numericTransformer,
  })
  vat_rate?: number | null;

  /** Markirovka kodi (markirovkali tovarda). */
  @Column({ type: 'varchar', length: 128, nullable: true })
  marking_code?: string | null;

  /** Chegirma qatori (COD/chekda manfiy summa). */
  @Column({ type: 'boolean', nullable: true })
  is_discount_line?: boolean | null;

  /*
   * BE-135 (migratsiya 1716000000312) — hamkor posilkasining fiskal chek
   * ma'lumoti (`items[].fiscal`). ⚠️ `select: false`: optovik STIRi va qolgani
   * kuryer / market / xodim javoblariga (qatorni butunligicha qaytaradigan
   * yo'llar ko'p) chiqmaydi — faqat aniq so'ralganda o'qiladi
   * (`lifecycle/order-item-receipt.ts`). Qatorni ko'chiradigan yangi yo'l
   * ularni ham ko'chirsin.
   */
  /** Chekdagi tovar nomi. */
  @Column({ type: 'varchar', length: 255, nullable: true, select: false })
  fiscal_name?: string | null;

  /** Qadoq kodi (soliq klassifikatori) — `unit_code` bilan bir narsa EMAS. */
  @Column({ type: 'varchar', length: 20, nullable: true, select: false })
  package_code?: string | null;

  /** Komitent (optovik) STIRi — 9 raqam. */
  @Column({ type: 'varchar', length: 9, nullable: true, select: false })
  commitent_tin?: string | null;

  /** Komissioner belgisi: tovar komissiya shartnomasi bilan sotiladi. */
  @Column({ type: 'boolean', nullable: true, select: false })
  is_commission?: boolean | null;

  @ManyToOne(() => Order, (order) => order.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'order_id' })
  order!: Order;
}
