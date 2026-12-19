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

- Filial: `return_order_ids` berilsa — faqat shular kuryerga qaytadi, qolgani
  pochtada kutadi (pochta ochiq). Berilmasa — avvalgidek belgilanmaganlarning
  hammasi kuryerga qaytadi.
- Bosh ofis: `return_order_ids` e'tiborga olinmaydi (qolgani doim pochtada qoladi).

Javob `data`: `order_ids` (hozir qabul qilingani), `already_received_order_ids`,
`failed: [{ order_id, reason, message }]`, `returned_order_ids`,
`requeued_post_ids`, `remaining_order_ids` (pochtada qolgani), `post_status`,
`post_closed`. Qayta bosish — 200. Band — 409 `canceled_post_busy`.
`failed[].reason`: `not_in_post` (bu pochtada emas), `changed`, `update_failed`.

`POST /post/cancel/return/:id` — tanasi o'zgarmadi, javobga `failed` qo'shildi.

## 4. Bekor pochtalar ro'yxati

`GET /post/rejected?direction=incoming|outgoing`

- `incoming` (sukut) — avvalgi ro'yxat: menga kelgan ochiq bekor pochtalar.
- `outgoing` — filialim Bosh ofisga jo'natganlari: ochiqlari + oxirgi 14 kunda
  qabul qilinganlari (`status: canceled | canceled_received`). Bosh ofis
  xodimiga — bo'sh ro'yxat.

`GET /post/courier/rejected?with_received=true` — kuryerning ochiq bekor
pochtalari + filial oxirgi 14 kunda qabul qilganlari (`canceled_received`).
Parametrsiz — faqat ochiqlari (avvalgidek).

Har qatorda qo'shimcha:

| maydon | ma'nosi |
|---|---|
| `sender: { id, name, role, branch: { id, name } \| null } \| null` | kim va qaysi filialdan jo'natgan |
| `destination_branch: { id, name } \| null` | qayerga |
| `returned_from_post_id: string \| null` | bo'sh emas — qabul qiluvchi olmagan, jo'natuvchiga qaytgan buyurtmalar pochtasi (qaysi pochtadan) |

`order_quantity` / `post_total_price` — faqat SHU pochtaning buyurtmalari
(egizak pochtalar endi qo'shib yuborilmaydi). Buyurtmasi qolmagan ochiq bekor
pochta ro'yxatda ko'rinmaydi.

`GET /post/orders/rejected/:id` — jo'natuvchining o'zi va jo'natgan filial xodimi
ham ocha oladi (faqat ko'rish).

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
