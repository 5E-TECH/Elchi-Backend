import {
  NotificationCategory,
  NotificationChannel,
  NotificationPriority,
  Roles,
} from '../../enums';

/**
 * BILDIRISHNOMA TURLARI REYESTRI (Eh8y21Ha) — `notification.dispatch.type`
 * uchun YAGONA manba: backend validatsiyasi, sukut sozlamalari va frontend
 * (`GET /notifications/types`) shu ro'yxatdan oladi. Frontendda qo'lda
 * takrorlanmasin — vaqt o'tib ikkisi ajralib ketadi.
 *
 * ⚠️ MIGRATSIYA KERAK EMAS: katalog — kod, DB emas. `notifications.type`
 * oddiy VARCHAR (migrations/1716000000008:36), yangi tur qo'shish = shu faylga
 * bitta yozuv.
 *
 * ⚠️ `category` esa Postgres ENUM (migrations/1716000000008:17-21: order,
 * finance, branch, logistics, account, system, marketing). Yangi kategoriya =
 * migratsiya, shuning uchun har yangi tur MAVJUD 7 kategoriyaga sig'dirilsin.
 * Masalan `integration.sync_failed` va `ai.*` — `category: system`
 * (istisno: `ai.advisor_alert` — `finance`, maslahatchi moliyaviy ogohlantirishi).
 *
 * ⚠️ IKKI YO'L: reyestr faqat `notification.dispatch` (inbox) yo'lini
 * qamraydi. `notification.send` (to'g'ridan-to'g'ri Telegram guruh relay'i,
 * integration-service admin ogohlantirishlari) turi yo'q va inboxga
 * yozilmaydi — u bu reyestrdan ATAYLAB tashqarida.
 */
export interface NotificationTypeDefinition {
  /** `{domen}.{hodisa}` — `notifications.type` ga aynan shu yoziladi. */
  key: string;
  category: NotificationCategory;
  priority: NotificationPriority;
  /** Dispatch `channels` bermasa shu kanallar ishlatiladi. */
  default_channels: readonly NotificationChannel[];
  /**
   * (7Ec56EIw) Shu tur uchun RUXSAT etilgan kanallar: dispatch `channels`
   * bersa — KESISHMA olinadi (chaqiruvchi faqat toraytira oladi, katalogda
   * yo'q kanal qo'shilmaydi). Sukut — `default_channels`. Qo'lda yuboriladigan
   * (`*.manual`) va `x.` turlar uchun — barcha kanallar.
   */
  allowed_channels: readonly NotificationChannel[];
  /**
   * Dedupe kaliti shabloni: `{{o'zgaruvchi}}` lar `dto.data` dan to'ldiriladi
   * (masalan `order:{{order_id}}:status`). O'zgaruvchi yetishmasa `group_key`
   * UMUMAN berilmaydi (bo'sh satr emas). `null` — har dispatch yangi qator.
   */
  group_key_pattern: string | null;
  /** Inbox / sozlamalar UI uchun o'zbekcha yorliq. */
  label_uz: string;
  /** Odatdagi qabul qiluvchi rollar (ma'lumot uchun; nishonni chaqiruvchi beradi). */
  default_audience: readonly string[];
  /** Foydalanuvchi bu turni o'chira oladimi. `critical` uchun DOIM false. */
  user_can_mute: boolean;
  /**
   * `critical` tur o'qilmasa N daqiqadan keyin SMS'ga ko'tarilsinmi
   * (pog'onali eskalatsiya). Sukut — ha; `false` — kanallar aniq
   * belgilangan tur (masalan `ai.advisor_alert`, §9.2: R7 faqat ilova ichi).
   */
  escalation?: boolean;
  /**
   * (2026-12-19 audit) Tur katalogda bor, lekin hali HECH QAYSI xizmat uni
   * yubormaydi. Dispatch uni qabul qiladi (eski chaqiruvchilar buzilmasin),
   * lekin `GET /notifications/types` qaytarmaydi: foydalanuvchi sozlamalarida
   * hech qachon kelmaydigan xabarni yoqib-o'chirib o'tirmasin. Ishlab chiqaruvchi
   * qo'shilganda bayroq olib tashlanadi.
   */
  planned?: true;
}

/** Vaqtinchalik (reyestrga kiritilmagan) turlar uchun yagona ochiq yo'l. */
export const FREE_NOTIFICATION_TYPE_PREFIX = 'x.';

const FREE_NOTIFICATION_TYPE_RE = /^x\.[a-z0-9][a-z0-9_.:-]{0,117}$/i;

const IN_APP_REALTIME: readonly NotificationChannel[] = Object.freeze([
  NotificationChannel.IN_APP,
  NotificationChannel.REALTIME,
]);

/** (7Ec56EIw) Barcha kanallar — `*.manual` va `x.` turlarida ruxsat. */
export const ALL_NOTIFICATION_CHANNELS: readonly NotificationChannel[] =
  Object.freeze(Object.values(NotificationChannel));

/** Buyurtma hodisalari: bir buyurtma = inboxda BITTA qator (holat yangilanadi). */
const ORDER_STATUS_GROUP = 'order:{{order_id}}:status';
// (i76gGjyq) Buyurtmaning `operator_id` si — market xodimi (`market_operator`),
// eski `operator` roli emas. LOGIST — viloyat logisti (OA16fdSq).
const ORDER_AUDIENCE: readonly string[] = Object.freeze([
  Roles.MARKET,
  Roles.MARKET_OPERATOR,
  Roles.LOGIST,
]);

const def = (
  entry: Omit<
    NotificationTypeDefinition,
    'default_channels' | 'allowed_channels'
  > & {
    default_channels?: readonly NotificationChannel[];
    allowed_channels?: readonly NotificationChannel[];
  },
): NotificationTypeDefinition => {
  const defaults = entry.default_channels ?? IN_APP_REALTIME;
  return Object.freeze({
    ...entry,
    default_channels: defaults,
    // Sukut kanallari doim ruxsat etilganlar ichida.
    allowed_channels: Object.freeze([
      ...new Set([...defaults, ...(entry.allowed_channels ?? [])]),
    ]),
    default_audience: Object.freeze([...entry.default_audience]),
  });
};

/** Admin "Xabar yuborish" formasi `${category}.manual` yuboradi — har kategoriya uchun. */
const MANUAL_TYPES: NotificationTypeDefinition[] = (
  Object.values(NotificationCategory) as NotificationCategory[]
).map((category) =>
  def({
    key: `${category}.manual`,
    category,
    priority: NotificationPriority.NORMAL,
    group_key_pattern: null,
    label_uz: "Qo'lda yuborilgan xabar",
    default_audience: [],
    user_can_mute: true,
    // Admin "Xabar yuborish" formasi telegram/sms/push ni o'zi tanlaydi.
    allowed_channels: ALL_NOTIFICATION_CHANNELS,
  }),
);

export const NOTIFICATION_TYPES: readonly NotificationTypeDefinition[] =
  Object.freeze([
    // ---- Buyurtma (order-service pilot, OA16fdSq) ----
    def({
      key: 'order.created',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma yaratildi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.accepted',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma qabul qilindi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.on_way',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: "Buyurtma yo'lda",
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.sold',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma sotildi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      // (ega 2026-11-07, BeePost'dagidek) Kuryer/menejer mahsulot sonini
      // kamaytirmasdan narxni tushirib sotdi — `order.sold` O'RNIGA. Market
      // kuryer bilan telefonda kelishgan bo'lsa ham guruhda eski → yangi
      // narxni ko'rsin: Telegram ham.
      key: 'order.sold_cheaper',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma arzonroq sotildi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.cancelled',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      // Market "bekor qilinganlar" Telegram guruhiga ham (BeePost order.service:3557).
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma bekor qilindi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.partly_cancelled',
      planned: true,
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma qisman bekor qilindi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.returned',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma marketga qaytarildi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.exchanged',
      planned: true,
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: 'Buyurtma almashtirildi',
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),
    def({
      key: 'order.not_accepted',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: ORDER_STATUS_GROUP,
      label_uz: "Mijoz buyurtmani qabul qilmadi (yetkazib bo'lmadi)",
      default_audience: ORDER_AUDIENCE,
      user_can_mute: true,
    }),

    // (ePpLHPX2) Kuryerga biriktirish — buyurtma domeni hodisasi (kartadagi
    // kalit aynan shu). `logistics.assigned` bilan bir xil guruh kaliti:
    // bitta buyurtmaning kuryer bildirishnomasi inboxda BITTA qator.
    def({
      key: 'order.assigned_to_courier',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'order:{{order_id}}:courier',
      label_uz: 'Buyurtma kuryerga biriktirildi',
      default_audience: [Roles.COURIER, Roles.MARKET],
      user_can_mute: true,
    }),

    // (vNKGbg5q, BG7) Bekor posilka HQ/filialda 3 kundan ko'p turibdi —
    // marketga eslatma (marketning «bekor» Telegram guruhiga ham; BeePost
    // market-handover.cron). Market bo'yicha BITTA qator (yangisi ustiga).
    def({
      key: 'order.cancel_return_reminder',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'cancel_return:reminder:{{market_id}}',
      label_uz: 'Bekor buyurtmalarni olib ketish eslatmasi',
      default_audience: [Roles.MARKET],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (vNKGbg5q, BG7) 7 kundan beri olib ketilmagan bekor — admin navbatiga
    // (buyurtma bo'yicha bitta qator).
    def({
      key: 'order.cancel_return_escalated',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'cancel_return:escalated:{{order_id}}',
      label_uz: 'Bekor buyurtmani market olib ketmadi',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (onXzDc5n) Buyurtma kuryerda 36 soatga yetdi («48 soatga yaqinlashdi»)
    // — kuryerga (ilova + Telegram shaxsiy chat) va marketga (ilova + market
    // guruhi). Har dispatch yangi qator (bir tikdagi yangi buyurtmalar
    // ro'yxati); har buyurtmaga har kuryer topshirishida BIR marta
    // (`orders.courier_hold_warned_at`).
    def({
      key: 'order.courier_hold_warning',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: null,
      label_uz: 'Buyurtma kuryerda 48 soatga yaqinlashdi',
      default_audience: [Roles.COURIER, Roles.MARKET],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // Ega 2026-12-18 (qaytarish/topshirish 3-bosqich): menejer kuryer
    // QO'LIDAGI buyurtmani kuryer nomidan sotdi (LC-04) — naqd kuryer
    // kassasiga yozildi, kuryer bilishi shart. Ilova + shaxsiy Telegram.
    // Yakka sotuv — buyurtma boshiga; «Tezkor amal» — kuryer bo'yicha BITTA
    // jamlangan xabar. Har dispatch yangi qator.
    def({
      key: 'order.sold_for_courier',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: 'Buyurtma siz nomingizdan sotildi',
      default_audience: [Roles.COURIER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // Q-B (ega 2026-12-09): kargo SOTILGAN posilkani «qaytdi» dedi — sotuv
    // avtomatik bekor qilinmadi (to'xtatildi) yoki bekor bo'ldi, lekin
    // sotuvchiga oldin to'langan (qarz). Superadminlarga; buyurtma boshiga
    // bitta qator (takroriy webhook yangi xabar ochmaydi).
    def({
      key: 'order.provider_return_review',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'order:{{order_id}}:provider_return',
      label_uz: 'Kargo sotilgan posilkani qaytardi',
      default_audience: [Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),

    // ---- Moliya ----
    // (VICfJuoi / 2crjWf7v) HQ → market to'lovi (marketga) va kuryerdan pul
    // qabul qilish kvitansiyasi (kuryerga) — Telegram DM ham (faqat shaxsiy
    // chat; guruh nishoni hech qachon berilmaydi).
    def({
      key: 'finance.payment_received',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'finance:payment:{{payment_id}}',
      label_uz: "To'lov qabul qilindi",
      default_audience: [Roles.MARKET, Roles.COURIER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (2crjWf7v #4) Kuryer kvitansiyada "❗️ Noto'g'ri" ni bosdi — qabul
    // qilgan xodim va filial boshlig'iga. Kassaga ta'sir YO'Q (faqat audit).
    def({
      key: 'finance.payment_disputed',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'finance:payment:{{payment_id}}:dispute',
      label_uz: "Kuryer to'lov kvitansiyasiga e'tiroz bildirdi",
      default_audience: [Roles.MANAGER, Roles.ADMIN, Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (2crjWf7v #2) Kuryer kassasidagi naqd chegaradan oshdi — kuniga bir marta.
    def({
      key: 'finance.cash_reminder',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'finance:cash_reminder:{{courier_id}}',
      label_uz: 'Kassadagi pulni topshirish eslatmasi',
      default_audience: [Roles.COURIER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (T6-BE-4) Superadmin to'lovni QAYTARDI yoki summasini TUZATDI —
    // tomonlarga (kuryer, filial boshlig'i, market). O'chirib bo'lmaydi;
    // Telegram faqat shaxsiy chat (guruh nishoni berilmaydi). Sabab matnda YO'Q.
    def({
      key: 'finance.payment_corrected',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'finance:payment_correction:{{correction_id}}',
      label_uz: "To'lov qaytarildi / summasi tuzatildi",
      default_audience: [Roles.COURIER, Roles.MARKET, Roles.MANAGER],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (ePpLHPX2) Balans to'ldirildi (BeePost notifyBalanceTopup analogi).
    def({
      key: 'finance.balance_topup',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: "Balans to'ldirildi",
      default_audience: [Roles.MARKET, Roles.COURIER],
      user_can_mute: true,
    }),
    // (gWI4gYkw) Smena yopildi — hisobot: superadminga to'liq (+ PDF/XLSX
    // ilova), kuryerga faqat o'z operatsiyalari, marketga faqat o'z
    // to'lovlari. Nishon — har doim aniq `recipient_ids` (rol/broadcast EMAS).
    // Har yuborish raundi — inboxda alohida qator.
    def({
      key: 'finance.shift_closed',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'finance:shift:{{shift_id}}:report:{{round}}',
      label_uz: 'Smena yopildi — hisobot',
      default_audience: [
        Roles.SUPERADMIN,
        Roles.COURIER,
        Roles.MARKET,
        Roles.MANAGER,
      ],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (y8Tqm9Ap / gWI4gYkw) Smena jadval bo'yicha AVTOMATIK yopildi — hisobot.
    def({
      key: 'finance.shift_auto_closed',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'finance:shift:{{shift_id}}:report:{{round}}',
      label_uz: 'Smena avtomatik yopildi — hisobot',
      default_audience: [
        Roles.SUPERADMIN,
        Roles.COURIER,
        Roles.MARKET,
        Roles.MANAGER,
      ],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // «Kun tartibi» (2026-11-11) — «Smena vaqtida ochilmadi / yopilmadi»
    // superadminlarga (kassa / smena × slot uchun bir marta; tizimning
    // avtomatik ochishi / yopishi xato bilan tugasa — sababi bilan).
    // Kanallar — superadmin sozlamasidan (`late_alert.channels`).
    def({
      key: 'finance.shift_late',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern:
        'finance:shift-late:{{kind}}:{{cashbox_user_id}}:{{slot}}',
      label_uz: 'Smena vaqtida ochilmadi / yopilmadi',
      default_audience: [Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (y8Tqm9Ap #4) «Smena N daqiqadan keyin avtomatik yopiladi» — smenani
    // ochgan xodimga (slot uchun bir marta).
    def({
      key: 'finance.shift_auto_close_warning',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'finance:shift:{{shift_id}}:warn:{{slot}}',
      label_uz: 'Smena tez orada avtomatik yopiladi',
      default_audience: [
        Roles.SUPERADMIN,
        Roles.ADMIN,
        Roles.REGISTRATOR,
        Roles.MANAGER,
      ],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'finance.settlement_closed',
      planned: true,
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'finance:settlement:{{settlement_id}}',
      label_uz: 'Hisob-kitob yopildi',
      default_audience: [Roles.MARKET, Roles.COURIER, Roles.BRANCH],
      user_can_mute: true,
    }),
    // Bot kassir yordamchisi (ega 2026-12-07, qaror 3): admin botda tasdiqlagan
    // amal SHUBHALI bo'lsa (summa farqi, takroriy chek, karta mos emas, 24
    // soatda o'xshash amal, eski chek, katta summa) — superadminlarga.
    def({
      key: 'finance.bot_cashier_alert',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: null,
      label_uz: 'Bot kassir: shubhali amal',
      default_audience: [Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'finance.manual_expense',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: null,
      label_uz: "Qo'lda xarajat yozildi",
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: true,
    }),

    // ---- Filial ----
    def({
      key: 'branch.transfer_sent',
      planned: true,
      category: NotificationCategory.BRANCH,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'branch:transfer:{{batch_id}}',
      label_uz: "Filialga pochta jo'natildi",
      default_audience: [Roles.BRANCH, Roles.MANAGER],
      user_can_mute: true,
    }),
    def({
      key: 'branch.transfer_received',
      planned: true,
      category: NotificationCategory.BRANCH,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'branch:transfer:{{batch_id}}',
      label_uz: 'Filial pochtani qabul qildi',
      default_audience: [Roles.BRANCH, Roles.MANAGER],
      user_can_mute: true,
    }),

    // ---- Logistika ----
    def({
      key: 'logistics.assigned',
      planned: true,
      category: NotificationCategory.LOGISTICS,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'order:{{order_id}}:courier',
      label_uz: 'Kuryerga biriktirildi',
      default_audience: [Roles.COURIER],
      user_can_mute: true,
    }),
    // (ePpLHPX2) Pochta (partiya) manzil filialiga yetib keldi.
    def({
      key: 'logistics.batch_arrived',
      category: NotificationCategory.LOGISTICS,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'logistics:post:{{post_id}}',
      label_uz: 'Pochta filialga yetib keldi',
      default_audience: [Roles.BRANCH, Roles.MANAGER],
      user_can_mute: true,
    }),
    def({
      key: 'logistics.return_approved',
      planned: true,
      category: NotificationCategory.LOGISTICS,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'order:{{order_id}}:return',
      label_uz: 'Qaytarish tasdiqlandi',
      default_audience: [Roles.COURIER, Roles.MANAGER],
      user_can_mute: true,
    }),

    // ---- Akkaunt xavfsizligi (o'chirib bo'lmaydi) ----
    def({
      key: 'account.password_changed',
      planned: true,
      category: NotificationCategory.ACCOUNT,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: null,
      label_uz: "Parol o'zgartirildi",
      default_audience: [],
      user_can_mute: false,
    }),
    def({
      key: 'account.login_new_device',
      planned: true,
      category: NotificationCategory.ACCOUNT,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: null,
      label_uz: 'Yangi qurilmadan kirildi',
      default_audience: [],
      user_can_mute: false,
    }),

    // ---- Tizim ----
    // `integration` Postgres kategoriya enumida YO'Q — ataylab `system`.
    def({
      key: 'integration.sync_failed',
      planned: true,
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'integration:{{integration_id}}:sync',
      label_uz: 'Integratsiya sinxronlash xatosi',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: true,
    }),
    def({
      key: 'system.announcement',
      planned: true,
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: "Tizim e'loni",
      default_audience: [],
      user_can_mute: true,
    }),
    // ai-service kunlik shift bildirishnomalari (ai-budget.notifier.ts).
    def({
      key: 'ai.cap_warning',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'ai.cap_warning:{{period_key}}',
      label_uz: 'AI kunlik byudjeti tugashga yaqin',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: true,
    }),
    def({
      key: 'ai.cap_exceeded',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: 'ai.cap_exceeded:{{period_key}}',
      label_uz: 'AI kunlik byudjeti tugadi',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (BE-5 LhTIno57) AI maslahatchi — JIDDIY ogohlantirish, bir marta.
    // `category: finance` (hisobot/ogohlantirish — «Moliya»), boshqa `ai.*` —
    // `system`. Telegram SUKUTDA EMAS: dispatcher doim aniq `channels`
    // yuboradi (`settings.telegram.enabled` VA `rules.<R>.telegram`).
    def({
      key: 'ai.advisor_alert',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: 'ai.advisor_alert:{{alert_id}}',
      label_uz: 'AI maslahatchi: jiddiy ogohlantirish',
      default_audience: [Roles.SUPERADMIN],
      user_can_mute: false,
      // §9.2 / ega: kanallar dispatcher'da aniq (in_app + realtime, Telegram
      // sozlamaga ko'ra; R7 — Telegram'siz). SMS eskalatsiyasi YO'Q (round-2).
      escalation: false,
      default_channels: IN_APP_REALTIME,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    // (2026-12-19 audit BE-3) AI hamyon — ai-service `AiWalletNotifier`. Ilgari
    // katalogda yo'q edi: dispatch 400 qaytarardi, notifier esa faqat logga
    // yozardi, shuning uchun market va superadmin bu xabarlarni HECH QACHON
    // olmagan. Kategoriya — notifier yuboradigan `finance`.
    def({
      key: 'ai.wallet_topup',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: "AI balansi to'ldirildi",
      default_audience: [Roles.MARKET, Roles.MARKET_OPERATOR],
      user_can_mute: true,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    def({
      key: 'ai.wallet_low_balance',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      // Bir market — inboxda bitta qator (balans har tushganda yangilanadi).
      group_key_pattern: 'ai.wallet_balance:{{market_id}}',
      label_uz: 'AI balansi kam qoldi',
      default_audience: [Roles.MARKET, Roles.MARKET_OPERATOR],
      user_can_mute: true,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    def({
      key: 'ai.wallet_empty',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'ai.wallet_balance:{{market_id}}',
      label_uz: 'AI balansi tugadi',
      default_audience: [Roles.MARKET, Roles.MARKET_OPERATOR],
      user_can_mute: true,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    def({
      key: 'ai.wallet_mode',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: "AI to'lov tartibi o'zgardi",
      default_audience: [Roles.MARKET, Roles.MARKET_OPERATOR],
      user_can_mute: true,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    def({
      key: 'ai.wallet_legacy_cutoff',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'ai.wallet_legacy_cutoff:{{market_id}}',
      label_uz: "AI: eski to'lov tartibi tugash sanasi",
      default_audience: [Roles.MARKET, Roles.MARKET_OPERATOR],
      user_can_mute: true,
      allowed_channels: [NotificationChannel.TELEGRAM],
    }),
    def({
      key: 'ai.wallet_digest',
      category: NotificationCategory.FINANCE,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: 'AI balansi kam marketlar (kunlik)',
      default_audience: [Roles.SUPERADMIN],
      user_can_mute: true,
    }),
    // (8auPBa1O #7) SMS provayder balansi chegaradan tushdi — notification-service
    // SmsBalanceMonitor, Toshkent kuniga bir marta. Katalogda bo'lmasa dispatch
    // 400 qaytarib, ogohlantirish adminlarga UMUMAN yetmasdi.
    def({
      key: 'sms.balance_low',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: 'sms:balance_low:{{day}}',
      label_uz: 'SMS balansi tugayapti',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (2026-12-19 BE-9) SMS akkauntiga ulanib bo'lmadi (login/parol, ruxsat) yoki
    // akkaunt kiritilmagan — SMS va OTP to'xtagan. Toshkent kuniga bir marta.
    def({
      key: 'sms.account_error',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: 'sms:account_error:{{day}}',
      label_uz: 'SMS akkaunti ishlamayapti',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (2026-12-19 BE-8) Provayder SMS'larni qabul qilyapti, lekin yetkazish
    // hisobotlari (DLR) kelmayapti — webhook manzili/tokeni buzilgan bo'lishi mumkin.
    def({
      key: 'sms.dlr_missing',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'sms:dlr_missing:{{day}}',
      label_uz: 'SMS yetkazish hisobotlari kelmayapti',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // «AI kalit va modellar» (be-brief §10): kalit/model o'zgarishi va runtime
    // nosozligi — superadmin + admin inbox'iga (ops Telegram xabaridan tashqari).
    // Matn (title/body) ai-service'da; kalit qiymati hech qachon yo'q (faqat hint).
    def({
      key: 'ai.key_alert',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.CRITICAL,
      group_key_pattern: 'ai.key_alert:{{audit_id}}',
      label_uz: "AI kaliti o'zgardi yoki ishlamay qoldi",
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    def({
      key: 'ai.model_alert',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'ai.model_alert:{{audit_id}}',
      label_uz: "AI modeli o'zgardi yoki mavjud emas",
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (DuST9k8j / 1tnpaIqd) Qo'shimcha xarajat — market EGASIGA (DM tugmalar
    // bilan); eslatma va avtomatik tasdiq ham shu guruhda (bitta qator).
    def({
      key: 'order.extra_cost_requested',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat tasdig'i so'raldi",
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'order.extra_cost_reminder',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat: avtomatik tasdiq yaqin",
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'order.extra_cost_auto_approved',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat avtomatik tasdiqlandi",
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (ega 2026-12-17) «Tasdiqsiz» market (`extra_cost_requires_approval =
    // false`): xarajat darhol yozildi — market rad eta olmaydi, faqat bilib
    // turadi (buyurtma, summa, kim, sabab). Tugmasiz.
    def({
      key: 'order.extra_cost_charged',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat yozildi (tasdiqsiz)",
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (GykuOz8f) So'rov yozgan kuryer / menejerga: market tasdiqladi
    // (yoki muddat o'tib avtomatik), rad etdi, so'rov yopildi (void).
    // Havola — «Qo'shimcha xarajatli buyurtmalar» sahifasi.
    def({
      key: 'order.extra_cost_approved',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat tasdiqlandi",
      default_audience: [Roles.COURIER, Roles.MANAGER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'order.extra_cost_rejected',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat rad etildi",
      default_audience: [Roles.COURIER, Roles.MANAGER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    def({
      key: 'order.extra_cost_voided',
      category: NotificationCategory.ORDER,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'extra_cost:{{approval_id}}',
      label_uz: "Qo'shimcha xarajat so'rovi yopildi",
      default_audience: [Roles.COURIER, Roles.MANAGER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (4BirMSVp) Kuryerning kunlik hisoboti — /kun yoki avtomatik; Telegram
    // DM sukut kanallardan biri (bot o'zi xabar yasamaydi — yadro orqali).
    def({
      key: 'courier.daily_report',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.LOW,
      group_key_pattern: null,
      label_uz: 'Kunlik hisobot',
      default_audience: [Roles.COURIER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (MWYaqprw #6) Skan Mini App'i «✅ Tayyor» — "N ta buyurtma qabul
    // qilindi" kuryerning o'ziga (in-app + shaxsiy Telegram).
    def({
      key: 'courier.scan_summary',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: null,
      label_uz: 'Skan yakunlandi',
      default_audience: [Roles.COURIER],
      user_can_mute: true,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (4TfLyTrL #8) Market guruhi bir martalik havola bilan ulandi.
    def({
      key: 'telegram.group_connected',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.NORMAL,
      group_key_pattern: 'telegram:group_connected:{{market_id}}',
      label_uz: 'Telegram guruhi ulandi',
      default_audience: [Roles.MARKET],
      user_can_mute: true,
    }),
    // (ysBqD9Nx) Market guruhiga yangi a'zo — guruhda buyurtma kartalari
    // (mijoz PII bilan) ko'rinadi: egasi bilishi shart (o'chirib bo'lmaydi).
    def({
      key: 'telegram.group_member_joined',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: null,
      label_uz: "Telegram guruhiga yangi a'zo qo'shildi",
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // (9HIaV80X #1) Bot guruhdan chiqarildi / bloklandi — kanal nofaol
    // (`telegram_markets.is_active = false`), admin qayta ulashi kerak.
    def({
      key: 'telegram.channel_inactive',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'telegram:channel_inactive:{{chat_id}}',
      label_uz: 'Telegram kanali nofaol',
      default_audience: [Roles.SUPERADMIN, Roles.ADMIN],
      user_can_mute: false,
    }),
    // (BOT-3 #6) Market guruhi nofaol bo'ldi (bot chiqarildi / huquq olindi) —
    // market EGASI ham biladi (avval faqat admin bilardi).
    def({
      key: 'telegram.market_channel_inactive',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'telegram:market_channel_inactive:{{chat_id}}',
      label_uz: 'Telegram guruhingiz nofaol',
      default_audience: [Roles.MARKET],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),

    // Filial kassasi Telegram guruhi nofaol (bot chiqarildi / huquq olindi) —
    // guruhni ulagan xodim (menejer / admin) biladi: hisobot guruhga bormaydi.
    def({
      key: 'telegram.branch_channel_inactive',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: 'telegram:branch_channel_inactive:{{chat_id}}',
      label_uz: 'Filial kassa guruhi nofaol',
      default_audience: [Roles.MANAGER, Roles.ADMIN, Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),
    // Filial kassasi guruhiga yangi a'zo — guruhda kassa summalari ko'rinadi.
    def({
      key: 'telegram.branch_group_member_joined',
      category: NotificationCategory.SYSTEM,
      priority: NotificationPriority.HIGH,
      group_key_pattern: null,
      label_uz: "Filial kassa guruhiga yangi a'zo qo'shildi",
      default_audience: [Roles.MANAGER, Roles.ADMIN, Roles.SUPERADMIN],
      user_can_mute: false,
      default_channels: [
        NotificationChannel.IN_APP,
        NotificationChannel.REALTIME,
        NotificationChannel.TELEGRAM,
      ],
    }),

    // ---- Marketing ----
    def({
      key: 'marketing.promo',
      category: NotificationCategory.MARKETING,
      priority: NotificationPriority.LOW,
      group_key_pattern: 'marketing:promo:{{campaign_id}}',
      label_uz: 'Aksiya / promo',
      default_audience: [],
      user_can_mute: true,
    }),

    ...MANUAL_TYPES,
  ]);

const BY_KEY: ReadonlyMap<string, NotificationTypeDefinition> = new Map(
  NOTIFICATION_TYPES.map((entry) => [entry.key, entry]),
);

export function findNotificationType(
  key: string | null | undefined,
): NotificationTypeDefinition | undefined {
  return BY_KEY.get(String(key ?? '').trim());
}

/** Vaqtinchalik `x.` prefiksli erkin tur. */
export function isFreeNotificationType(key: string | null | undefined) {
  return FREE_NOTIFICATION_TYPE_RE.test(String(key ?? '').trim());
}

/**
 * (7Ec56EIw) Tur uchun ruxsat etilgan kanallar: katalogdagi
 * `allowed_channels`; katalogdan tashqari (`x.`) tur — barcha kanallar.
 */
export function allowedNotificationChannels(
  key: string | null | undefined,
): readonly NotificationChannel[] {
  return (
    findNotificationType(key)?.allowed_channels ?? ALL_NOTIFICATION_CHANNELS
  );
}

/** Fail-closed: katalogda bor YOKI `x.` prefiksli bo'lsagina true. */
export function isKnownNotificationType(key: string | null | undefined) {
  return Boolean(findNotificationType(key)) || isFreeNotificationType(key);
}

export function notificationTypeErrorMessage(key: unknown): string {
  const value = typeof key === 'string' ? key.trim() : '';
  return (
    `Noma'lum bildirishnoma turi "${value.slice(0, 120)}". Ruxsat etilgan turlar ` +
    `GET /notifications/types katalogida; vaqtinchalik (katalogga kiritilmagan) ` +
    `tur faqat "${FREE_NOTIFICATION_TYPE_PREFIX}" prefiksi bilan, masalan "x.test".`
  );
}

/**
 * `order:{{order_id}}:status` + `{ order_id: 81 }` → `order:81:status`.
 * Biror o'zgaruvchi yo'q / bo'sh / obyekt bo'lsa — `null` (group_key
 * berilmaydi; bo'sh satr yoki `order::status` QO'YILMAYDI).
 */
export function renderNotificationGroupKey(
  pattern: string | null | undefined,
  data: Record<string, unknown> | null | undefined,
): string | null {
  if (!pattern) return null;
  let missing = false;
  const rendered = pattern.replace(
    /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g,
    (_match, name: string) => {
      const value = data?.[name];
      const text =
        typeof value === 'string'
          ? value.trim()
          : typeof value === 'number' && Number.isFinite(value)
            ? String(value)
            : typeof value === 'bigint'
              ? value.toString()
              : '';
      if (!text) missing = true;
      return text;
    },
  );
  if (missing || !rendered.trim() || rendered.length > 255) return null;
  return rendered;
}

/**
 * (A1HzKEby) Shablondagi qaysi o'zgaruvchilar `data` da YO'Q (yoki bo'sh) —
 * dispatch 400 xabarida aniq aytish uchun. Pattern yo'q — bo'sh ro'yxat.
 */
export function missingGroupKeyVariables(
  pattern: string | null | undefined,
  data: Record<string, unknown> | null | undefined,
): string[] {
  if (!pattern) return [];
  const missing = new Set<string>();
  for (const match of pattern.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)) {
    if (!renderNotificationGroupKey(`{{${match[1]}}}`, data)) {
      missing.add(match[1]);
    }
  }
  return [...missing];
}

export interface ResolvedNotificationDefaults {
  category: NotificationCategory;
  priority: NotificationPriority;
  group_key: string | null;
  channels: NotificationChannel[];
}

/**
 * Dispatch'da berilmagan maydonlarni katalogdan to'ldiradi. DTO'da berilgan
 * qiymat DOIM ustun. `x.` turlar va katalogdan tashqari turlar uchun eski
 * sukutlar (SYSTEM / NORMAL / [in_app, realtime]).
 */
export function resolveNotificationDefaults(input: {
  type: string;
  category?: NotificationCategory | null;
  priority?: NotificationPriority | null;
  group_key?: string | null;
  channels?: NotificationChannel[] | null;
  data?: Record<string, unknown> | null;
}): ResolvedNotificationDefaults {
  const entry = findNotificationType(input.type);
  const explicitGroupKey =
    typeof input.group_key === 'string' && input.group_key.trim()
      ? input.group_key
      : null;
  return {
    category: input.category ?? entry?.category ?? NotificationCategory.SYSTEM,
    priority: input.priority ?? entry?.priority ?? NotificationPriority.NORMAL,
    group_key:
      explicitGroupKey ??
      renderNotificationGroupKey(entry?.group_key_pattern, input.data),
    channels: input.channels?.length
      ? [...input.channels]
      : [...(entry?.default_channels ?? IN_APP_REALTIME)],
  };
}
