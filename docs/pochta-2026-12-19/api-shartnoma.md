# Pochta tuzatishlari — API shartnomasi (2026-12-19)

Backend avval chiqadi, keyin frontend (gateway noma'lum maydonni 400 qiladi).
Eski frontend yangi backend bilan ishlayveradi: hamma yangi maydon ixtiyoriy.

## 1. Bekorlarni jo'natish — `POST /post/cancel`

Kuryer → filial, filial menejeri → Bosh ofis (rolga qarab).

So'rov: `{ order_ids?: string[] }` (ko'pi bilan 1000) yoki `{ all: true }` —
jo'natuvchi qo'lidagi hamma bekor buyurtma. Gateway 60 s kutadi.

Javob `data`:

| maydon | ma'nosi |
|---|---|
| `post_id` | buyurtmalar tushgan pochta (hech narsa ketmasa `null`) |
| `order_ids` | shu pochtadagilar (hozir ketgan + avval ketgan) |
| `sent_count` | hozir ketgani |
| `already_sent_count` | avval ketgani (qayta bosish xato emas) |
| `skipped: [{ order_id, reason, message }]` | ketmaganlar va sababi |
| `failed: [{ order_id, reason, message }]` | yozilmay qolgan (qayta urinish mumkin) |

`reason`: `not_found`, `not_cancelled`, `not_with_courier`, `not_in_branch`,
`sent_by_other`, `order_in_return_batch` (marketga qaytarish partiyasida),
`changed` (shu orada boshqa xodim o'zgartirdi), `update_failed`.
Hech biri yaramasa — 400/403, `data.reason` (bitta sabab bo'lsa o'sha, aks holda
`nothing_eligible`) va `data.details.skipped`.
Oldingi jo'natish tugamagan — 409 `data.reason = canceled_send_busy`.

### `GET /post/cancel/unsent-count` (kuryer, filial menejeri)

`data: { count, total_price }` — `{ all: true }` hozir aynan jo'natadigan
buyurtmalar. «Hammasini jo'natish — N ta» soni shundan olinadi
(`GET /orders?cancel_stage=branch` dan emas: u boshqa filialda turgan va
qaytarish partiyasidagilarni ham sanaydi).

## 2. Oddiy pochtani qabul qilish — `PATCH /post/receive/:id`

So'rov: `{ order_ids: string[], not_arrived_order_ids?: string[] }`.

- `not_arrived_order_ids` berilsa (bo'sh massiv ham) — FAQAT shular «kelmagan»
  belgilanadi; qolgan belgilanmaganlarga tegilmaydi, pochta ochiq qoladi.
- berilmasa — avvalgidek: belgilanmaganlarning hammasi «kelmagan».

Javob: `data` (qabul qilinganlar), `not_received_order_ids: string[]`,
`already_received: boolean` (qayta bosilgan, hammasi avval qabul qilingan — 200),
`post_status: 'sent' | 'received'`, `remaining_count: number | null`.
Boshqa xodim shu payt qabul qilyapti — 409 `post_receive_busy`. Gateway 60 s.
Buyurtma raqami son bo'lmasa — 400 «Buyurtma raqami noto'g'ri» (§1–3, §6).

## 3. Bekor pochtani qabul qilish — `POST /post/cancel/receive/:id`

So'rov: `{ order_ids: string[], return_order_ids?: string[] }`.

Ega qarori 2026-12-20 (BeePost kabi): qabul qilinmagani jo'natuvchining ODDIY
bekor ro'yxatiga qaytadi — kuryer jo'natgan bo'lsa kuryerga, filial jo'natgan
bo'lsa filialga. Alohida qaytarish pochtasi endi ochilmaydi.

- `return_order_ids` — qabul qilinmaganlar; Bosh ofisda ham, filialda ham bir xil.
  Na `order_ids`, na shu ro'yxatda bo'lgani pochtada kutadi (pochta ochiq).
  `order_ids: []` — hech biri kelmagan.
- Berilmasa: filialda — belgilanmaganlarning hammasi qaytadi; Bosh ofisda —
  pochtada qoladi (tezkor / universal skan-qabul shunday ishlaydi).
- Bosh ofis filialga qaytargan pochtada (`returned_from_post_id`) qaytaradigan
  joy yo'q — buyurtma pochtada qoladi, `failed[].reason = sender_unknown`.

Javob `data`: `order_ids` (hozir qabul qilingani), `already_received_order_ids`,
`failed: [{ order_id, reason, message }]`, `returned_order_ids`, `returned_to`
(`COURIER` | `BRANCH` | null), `requeued_post_ids` (doim bo'sh — eski frontend
uchun), `remaining_order_ids` (pochtada qolgani), `post_status`, `post_closed`.
Qayta bosish — 200. Band — 409 `canceled_post_busy`.
`failed[].reason`: `not_in_post` (bu pochtada emas), `returned_to_sender` (hamkasbi
«kelmagan» deb qaytargan), `sender_unknown`, `changed`, `update_failed`.

### «Qabul qilinmadi» belgisi (migratsiya 1716000000300)

- Buyurtmada `cancel_unreceived: { at, post_id, holder_type, by_hq, by_branch_id,
  by_branch_name } | null`. Qayta jo'natilsa, qabul qilinsa yoki holati o'zgarsa —
  `null`. Ekranda faqat `status = cancelled` va `holder_type` mos bo'lganda.
- Pochta ro'yxatlarida `unreceived_orders: [{ order_id, at }]` — yopilgan pochtada
  ham qaysi buyurtmalar qabul qilinmagani.
- `GET /post/orders/:id` eski pochtada (`view: all`) — qatorda `unreceived_at`.
- Tarixda `cancelled_post_unreceived` amali.

`POST /post/cancel/return/:id` — tanasi o'zgarmadi, javobga `failed` qo'shildi.

## 4. Bekor pochtalar ro'yxati

`GET /post/rejected?direction=incoming|outgoing|branches`

- `incoming` (sukut) — avvalgi ro'yxat: menga kelgan ochiq bekor pochtalar.
- `outgoing` — filialim Bosh ofisga jo'natganlari: ochiqlari + oxirgi 14 kunda
  qabul qilinganlari (`status: canceled | canceled_received`). Bosh ofis
  xodimiga — bo'sh ro'yxat.
- `branches` — filiallar hali qabul qilmagan ochiq bekor pochtalar, eng ko'p
  kutgani tepada. Faqat admin/superadmin; boshqalarga 403.

`GET /post/courier/rejected?with_received=true` — kuryerning ochiq bekor
pochtalari + filial oxirgi 14 kunda qabul qilganlari (`canceled_received`).
Parametrsiz — faqat ochiqlari (avvalgidek).

Har qatorda qo'shimcha:

| maydon | ma'nosi |
|---|---|
| `sender: { id, name, role, branch: { id, name } \| null } \| null` | kim va qaysi filialdan jo'natgan |
| `destination_branch: { id, name } \| null` | qayerga |
| `returned_from_post_id: string \| null` | bo'sh emas — Bosh ofis filialga qaytargan pochta (qaysi pochtadan) |
| `unreceived_orders: [{ order_id, at }]` | shu pochtada qabul qilinmay jo'natuvchiga qaytganlari |

`order_quantity` / `post_total_price` — faqat SHU pochtaning buyurtmalari
(egizak pochtalar endi qo'shib yuborilmaydi). Buyurtmasi qolmagan ochiq bekor
pochta ro'yxatda ko'rinmaydi.

`GET /post/orders/rejected/:id` — jo'natuvchining o'zi va jo'natgan filial xodimi
ham ocha oladi (faqat ko'rish).

### Yo'ldagi pochtada qolgani (2026-12-20)

`GET /post` va `GET /post/on-the-road` qatorlarida ikki yangi maydon:
`remaining_count`, `remaining_total_price` — pochtada hali qabul qilinmagan
(yo'ldagi) buyurtmalar soni va summasi. Faqat `status: sent` pochtada; boshqa
holatda yoki son olinmaganda `null`. `order_quantity` o'zgarmaydi: u jo'natilgandagi
jami son va qisman qabuldan keyin kamaymaydi.

## 5. Kuryerga biriktirish — `POST /orders/assign-to-courier`

Tanasi o'zgarmadi; gateway 60 s. Buyurtma allaqachon AYNI kuryerning bugungi
pochtasida bo'lsa — xato emas (200). Javob `data` ga `assigned_order_ids`,
`already_assigned_order_ids`, `failed: [{ order_id, reason, message }]` qo'shildi:
bittasi yozilmasa qolganlari kuryerda qoladi. Shu kuryerga boshqa xodim ham
berayotgan bo'lsa — 409 `courier_assign_busy`.

`POST /branches/posts/:id/dispatch-to-courier` — javobga `failed` qo'shildi.
`POST /branches/posts/:postId/dispatch` (Bosh ofis → filial) — `failed` va
`already_sent_order_ids` qo'shildi; `moved_order_ids` — faqat haqiqatan ketganlari.
Boshqa xodim shu payt jo'natgan bo'lsa — `already_sent_order_ids` da, xato emas.

## 6. «Kelmagan» so'rovlari — `POST /post/return-requests/approve|reject`

Tanasi o'zgarmadi; gateway 60 s. Hammasi avval ko'rib chiqilgan bo'lsa — 200 va
`already_processed: true` (avval 404 / 409 edi).

## 7. Vaqt tugashi

504 matni: yozuvda «Javob kechikdi. Amal serverda davom etayotgan bo'lishi mumkin —
qayta bosmang, ro'yxatni yangilab tekshiring», o'qishda «Ma'lumot vaqtida kelmadi —
qayta urinib ko'ring». `data.reason = upstream_timeout`.

## 8. Boshqa xato kodlari

- `GET /post/orders/rejected/:id` — kuryer faqat o'zi jo'natgan (yoki o'ziga
  qaytgan) bekor pochtani ochadi; boshqa kuryerniki — 403.
- 503 `branch_lookup_unavailable`, `hq_lookup_unavailable` — filial ma'lumoti
  vaqtincha olinmadi, qayta urinish kerak (avval 403 «biriktirilmagan» edi).
- `DELETE /post/:id` — ichida buyurtma bo'lsa 409 `post_not_empty`.
