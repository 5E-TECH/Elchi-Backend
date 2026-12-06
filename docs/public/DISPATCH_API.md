# Elchi Pochta — Jo'natish API («Elchi standarti»)

**Yetkazib berish kompaniyalari dasturchilari uchun** · Versiya 1 · 2026-12-06

> Bu hujjat Elchi Pochta posilkalarini **o'z tizimi orqali** yetkazadigan kompaniyalar uchun.
> Elchi posilkani sizning API'ingizga **o'zi yuboradi**, siz esa posilka holati o'zgarganda
> Elchi'ga **status xabari** yuborasiz. Shu hujjat bo'yicha tayyorlasangiz, Elchi tomonida
> hech narsa moslash kerak bo'lmaydi: operator faqat manzilingiz va kalitingizni kiritadi.
>
> Sizning tizimingiz posilkani o'zi Elchi'dan oladigan bo'lsa (QR skan qilib), bu boshqa
> hujjat: **Carrier API** (`/carrier-docs`).

---

## 1. Umumiy sxema

```
┌──────────────────────┐                          ┌──────────────────────────┐
│     ELCHI POCHTA     │                          │   SIZNING TIZIMINGIZ     │
│                      │  1. Posilka yaratish     │                          │
│  posilka kuryeringiz ├─────────────────────────▶│  POST /shipments         │
│  ga berildi          │◀─────────────────────────┤  { external_ref, ... }   │
│                      │                          │                          │
│                      │  2. Status xabari        │                          │
│  /webhooks/{slug}    │◀─────────────────────────┤  (qabul qilindi, yo'lda, │
│                      │   HMAC imzo bilan        │   yetkazildi, qaytdi …)  │
│                      │                          │                          │
│                      │  3. Bekor (ixtiyoriy)    │                          │
│                      ├─────────────────────────▶│  POST /shipments/{id}/   │
│                      │                          │       cancel             │
│                      │  4. Holatni so'rash      │                          │
│                      ├─────────────────────────▶│  GET /shipments/{id}     │
│                      │   (har 15 daqiqa)        │                          │
└──────────────────────┘                          └──────────────────────────┘
```

Ish tartibi:

1. Elchi'da sizning kompaniyangiz **bitta kuryer** bo'lib turadi. Operator posilkani shu
   kuryerga biriktirganda Elchi uni avtomatik sizning API'ingizga yuboradi (§3).
2. Siz posilkani Elchi filialidan olasiz va mijozga yetkazasiz. Har holat o'zgarishini
   Elchi'ga xabar qilasiz (§5). «Yetkazildi» kelganda Elchi'da posilka **sotildi** bo'ladi.
3. Elchi posilkani yetkazilishidan oldin bekor qilsa (mijoz rad etdi, posilka boshqa
   kuryerga berildi), sizga bekor so'rovi keladi (§4).
4. Yig'ilgan naqd puldan **o'z haqingizni** ushlab, qolganini Elchi'ga topshirasiz (§8).

---

## 2. Biz sizdan nima olamiz

| Ma'lumot | Misol | Izoh |
|---|---|---|
| API manzili (`base_url`) | `https://api.kompaniya.uz/elchi/v1` | Barcha yo'llar shunga qo'shiladi. Faqat `https`. |
| API kalit | `sk_live_…` | Elchi har so'rovda `Authorization: Bearer {kalit}` yuboradi. |
| Sinov manzili (ixtiyoriy) | `https://sandbox.kompaniya.uz/elchi/v1` | Sinov rejimida so'rovlar shu yerga ketadi (§7). |
| Haqingiz | uyga 28 000, markazga 22 000 so'm | Har yetkazilgan posilka uchun (§8). |

Biz sizga beramiz (Elchi admin panelida ulanish yaratilganda ko'rsatiladi):

| Ma'lumot | Misol |
|---|---|
| Status xabari manzili | `https://api.elchipochta.uz/webhooks/kompaniya` |
| Maxfiy kalit (imzo uchun) | `whsec_K2…9vT` — faqat bir marta ko'rsatiladi, kerak bo'lsa yangilanadi |

Test muhiti: `https://test-api.elchipochta.uz/webhooks/{slug}`.

---

## 3. Posilka yaratish — Elchi → siz

```
POST {base_url}/shipments
Authorization: Bearer {api_kalit}
Content-Type: application/json
Accept: application/json
Idempotency-Key: elchi-58501-m4q2x1
X-Elchi-Sandbox: 1            ← faqat sinov rejimida
```

### So'rov tanasi

```json
{
  "order_id": "58501",
  "order_number": "100042",
  "idempotency_key": "elchi-58501-m4q2x1",
  "test": false,
  "receiver": {
    "name": "Ali Valiyev",
    "phone": "+998901112233",
    "extra_phone": "+998939998877",
    "region":   { "soato": "1703",    "name": "Andijon viloyati" },
    "district": { "soato": "1703203", "name": "Asaka tumani" },
    "address": "Asaka sh., Navoiy ko'chasi 5",
    "delivery_type": "home"
  },
  "sender": {
    "name": "Elchi Pochta",
    "phone": "+998712000000",
    "region_soato": "1726",
    "district_soato": "1726294",
    "address": "Toshkent, Chilonzor 9-kvartal, 12"
  },
  "cod_amount": 450000,
  "declared_value": 500000,
  "currency": "UZS",
  "payer": "sender",
  "items": [
    { "name": "Telefon", "quantity": 2 },
    { "name": "Quloqchin", "quantity": 1 }
  ],
  "package": { "weight_kg": 1, "length_cm": 30, "width_cm": 20, "height_cm": 10, "seats": 1 },
  "barcode": "a7Kq92Lm",
  "comment": "Eshik oldida qo'ng'iroq qiling"
}
```

| Maydon | Turi | Majburiy | Ma'nosi |
|---|---|---|---|
| `order_id` | string | ha | Elchi buyurtma raqami. Status xabarida qaytarsangiz, posilkani shu bilan ham topamiz. |
| `order_number` | string \| null | yo'q | Yorliqdagi qisqa raqam. |
| `idempotency_key` | string | ha | `Idempotency-Key` sarlavhasi bilan bir xil (§6). |
| `test` | boolean | ha | `true` — sinov posilkasi, haqiqiy yetkazish YO'Q (§7). |
| `receiver.name` / `phone` | string | ha | Qabul qiluvchi. Telefon `+998XXXXXXXXX`. |
| `receiver.extra_phone` | string \| null | yo'q | Qo'shimcha raqam. |
| `receiver.region.soato` | string (4 xona) | ha | Viloyat SOATO kodi (**satr**). |
| `receiver.district.soato` | string (7 xona) | ha | Tuman SOATO kodi (**satr**). |
| `receiver.address` | string \| null | yo'q | Manzil matni. |
| `receiver.delivery_type` | `home` \| `center` | ha | `home` — uyga, `center` — punkt/markazga (haqingiz shunga qarab, §8). |
| `sender.*` | | ha | Jo'natuvchi (Elchi filiali) — yorliq uchun. |
| `cod_amount` | integer (so'm) | ha | **Mijozdan olinadigan naqd.** Onlayn to'langan qismi ayirilgan; `0` — hech narsa olmang. |
| `declared_value` | integer (so'm) | ha | Posilka qiymati (sug'urta / zarar uchun). |
| `payer` | `sender` \| `receiver` | ha | Yetkazish haqini kim to'laydi. `sender` — mijozdan **faqat** `cod_amount` olinadi. |
| `items[]` | `{name, quantity}` | ha | Tarkib (narx alohida yuborilmaydi). |
| `package` | | ha | O'lcham: buyurtmada bo'lmasa kelishilgan sukut qiymatlari. |
| `barcode` | string \| null | yo'q | Elchi yorlig'idagi QR. Skanerlaganingizda posilkani taniysiz. |
| `comment` | string \| null | yo'q | Kuryer uchun izoh. |

Yangi maydon qo'shilishi mumkin — noma'lum maydonlarni e'tiborsiz qoldiring.

### Javob (200 yoki 201)

```json
{ "external_ref": "SHP-000981", "tracking_number": "KMP12345678", "status": "created" }
```

`{ "data": { ... } }` ichida qaytarish ham mumkin.

| Maydon | Majburiy | Ma'nosi |
|---|---|---|
| `external_ref` | ha* | Sizdagi posilka id'si. Bekor (§4), holat so'rash (§5.4) va status xabarida shu ishlatiladi. |
| `tracking_number` | ha* | Kuzatuv raqami (mijozga ko'rsatiladi). |
| `status` | yo'q | Boshlang'ich holat (yoziladi, Elchi'da hech narsa o'zgartirmaydi). |

\* Kamida bittasi bo'lishi shart. Ikkalasi ham bo'lmasa Elchi buni xato deb hisoblaydi va
**ayni `Idempotency-Key` bilan** qayta yuboradi.

### Xatolar

| Kod | Elchi nima qiladi |
|---|---|
| `400`, `404`, `409`, `422` | So'rov noto'g'ri — **qayta yubormaydi**. Posilka «Yuborilmadi» ro'yxatiga tushadi, operatorga Telegram xabari boradi. Tanada `{"message": "..."}` bersangiz, matn operatorga ko'rinadi (masalan «bu tumanga yetkazmaymiz»). |
| `401`, `403` | Kalit noto'g'ri — qayta yubormaydi, operator kalitni tekshiradi. |
| `408`, `425`, `429`, `5xx`, javob yo'q (30 s) | Vaqtinchalik — qayta yuboradi (§6). `429` urinishga sanalmaydi, 60 soniyadan keyin qayta yuboriladi. |

---

## 4. Bekor qilish — Elchi → siz

Posilka sizga yuborilgan, lekin hali **yetkazilmagan**, va Elchi uni bekor qildi
(mijoz rad etdi, posilka boshqa kuryerga berildi, buyurtma bekor qilindi):

```
POST {base_url}/shipments/{external_ref}/cancel
Authorization: Bearer {api_kalit}
Content-Type: application/json

{ "order_id": "58501", "reason": "order_cancelled" }
```

`reason`: `order_cancelled` (Elchi'da bekor qilindi) yoki `courier_changed` (posilka sizdan
olindi). Javob: `200` (tana ixtiyoriy). Posilkani yetkazmang; agar u sizda bo'lsa, Elchi'ga
qaytaring va `returned` statusini yuboring.

- Takror bekor so'rovi xato bermasligi kerak (`200`).
- Allaqachon yetkazilgan bo'lsa — `409` qaytaring va `delivered` statusini yuboring.
- Bekor so'rovi ham §6 dagi kabi qayta yuboriladi.

---

## 5. Status xabari — siz → Elchi

### 5.1 So'rov

```
POST https://api.elchipochta.uz/webhooks/{slug}
Content-Type: application/json
X-Elchi-Timestamp: 1764763200
X-Elchi-Delivery-Id: 6f1c2a9e-7b1d-4b6e-9a0c-2d3f4e5a6b7c
X-Elchi-Signature: 9c1b…e04a
```

```json
{
  "event": "shipment.status",
  "external_ref": "SHP-000981",
  "tracking_number": "KMP12345678",
  "order_id": "58501",
  "status": "delivered",
  "occurred_at": "2026-12-03T14:52:08+05:00",
  "comment": "Mijozning o'ziga topshirildi"
}
```

| Maydon | Majburiy | Ma'nosi |
|---|---|---|
| `event` | ha | `shipment.status` (sinov uchun `test`). |
| `external_ref` | ha* | §3 javobidagi id. |
| `tracking_number` | ha* | Kuzatuv raqami. |
| `order_id` | tavsiya | Elchi buyurtma raqami — `external_ref` topilmasa ham posilka topiladi. |
| `status` | ha | §5.3 jadvali (kichik harf). |
| `occurred_at` | yo'q | Holat vaqti (ISO 8601). |
| `comment` | yo'q | Izoh. |

\* Kamida bittasi.

### 5.2 Imzo (majburiy)

```
signature = hex( HMAC_SHA256( maxfiy_kalit, X-Elchi-Timestamp + "." + xom_tana ) )
```

- `xom_tana` — yuborayotgan **aynan o'sha baytlar** (JSON'ni qayta formatlamang).
- `X-Elchi-Timestamp` — hozirgi Unix vaqt (soniya). Elchi **±300 soniyadan** eski yoki
  kelajakdagi xabarni rad etadi (eski xabarni qayta yuborishdan himoya).
- `X-Elchi-Signature` — 64 belgilik hex (`sha256=` prefiksi bilan ham qabul qilinadi).
- `X-Elchi-Delivery-Id` — har **hodisa** uchun noyob (UUID). Qayta urinishda **o'sha**
  id'ni yuboring: Elchi takrorni taniydi va ikkinchi marta qo'llamaydi.

Node.js:

```js
const crypto = require('crypto');
const body = JSON.stringify(payload);
const ts = Math.floor(Date.now() / 1000).toString();
const signature = crypto.createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex');
await fetch(WEBHOOK_URL, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Elchi-Timestamp': ts,
    'X-Elchi-Delivery-Id': crypto.randomUUID(),
    'X-Elchi-Signature': signature,
  },
  body,
});
```

PHP:

```php
$body = json_encode($payload, JSON_UNESCAPED_UNICODE);
$ts = (string) time();
$signature = hash_hmac('sha256', $ts . '.' . $body, $secret);
// sarlavhalar: X-Elchi-Timestamp: $ts, X-Elchi-Signature: $signature, X-Elchi-Delivery-Id: <uuid>
```

Maxfiy kalit yangilansa (Elchi admin panelida «Kalitni yangilash»), eski kalit yana
**24 soat** qabul qilinadi — shu orada o'zingizda almashtiring.

### 5.3 Statuslar

| `status` | Qachon | Elchi'da nima bo'ladi |
|---|---|---|
| `accepted` | Posilkani Elchi'dan jismonan oldingiz | «Kutilmoqda» (kuryeringiz qabul qildi) |
| `in_transit` | Yo'lda / filialingizda | «Kutilmoqda» |
| `out_for_delivery` | Kuryeringiz mijozga olib ketdi | «Kutilmoqda» |
| `delivered` | Topshirildi, `cod_amount` olindi | **«Sotildi»** — sizda Elchi'ning `cod_amount` miqdoridagi puli bor (§8). **Yakuniy.** |
| `cancelled` | Yetkazilmaydi (mijoz rad etdi, topilmadi), posilka hali sizda | «Bekor qilindi». Keyin posilkani qaytarib `returned` yuboring. |
| `returned` | Posilkani Elchi'ga qaytaryapsiz | «Bekor — jo'natilgan»: Elchi qaytarish pochtasini ochadi, filial posilkani qabul qiladi. **Yakuniy.** |

- Status **o'zgarganda** yuboring; ayni statusni takrorlash xato emas (hech narsa o'zgarmaydi).
- Tartib buzilsa ham xavfsiz: `delivered` dan keyin kelgan `in_transit` posilkani orqaga
  qaytarmaydi.
- Qisman yetkazish (bir qismi sotildi) bu versiyada **yo'q** — bunday holatda Elchi
  operatoriga murojaat qiling.

### 5.4 Holatni so'rash — Elchi → siz (tavsiya etiladi)

Xabar yo'qolsa (tarmoq, kalit almashuvi), Elchi har 15 daqiqada ochiq posilkalar holatini so'raydi:

```
GET {base_url}/shipments/{external_ref}
Authorization: Bearer {api_kalit}
```

```json
{ "external_ref": "SHP-000981", "tracking_number": "KMP12345678", "status": "in_transit" }
```

`status` — §5.3 qiymatlari. Bu yo'l bo'lmasa (`404`), Elchi faqat status xabarlariga tayanadi.

### 5.5 Elchi javobi

| Kod | Ma'nosi | Siz nima qilasiz |
|---|---|---|
| `200` | Qabul qilindi (takror ham `200`) | Hech narsa |
| `401` | Imzo noto'g'ri / vaqt eskirgan / kalit sozlanmagan | Kalit va soatni tekshiring. Elchi operatoriga ham xabar boradi. |
| `5xx`, javob yo'q | Elchi'da vaqtinchalik muammo | **Qayta yuboring**: 1, 5, 15, 60 daqiqa … 24 soat davomida, **o'sha** `X-Elchi-Delivery-Id` bilan |

---

## 6. Qayta urinishlar va idempotentlik

**Elchi → siz.** Vaqtinchalik xatoda posilka 2, 4, 6 … daqiqa (eng ko'pi 30) oraliq bilan
**8 martagacha** qayta yuboriladi; hammasi o'tmasa — «Yuborilmadi», operatorga xabar. Har
urinish **o'sha** `Idempotency-Key` bilan keladi:

- Ayni kalit bilan ikkinchi so'rov — yangi posilka **yaratmang**, birinchi javobni qaytaring
  (`200`, o'sha `external_ref`).
- Posilka Elchi'ga qaytib, keyin yana sizga berilsa — bu **yangi** posilka: yangi kalit keladi.

So'rovlar navbat orqali ketma-ket yuboriladi (bir vaqtda ko'pi bilan bir nechta), shuning uchun yuklama past.

**Siz → Elchi.** `X-Elchi-Delivery-Id` bo'yicha takrorlar qo'llanmaydi; 24 soatgacha qayta
yuborishingiz mumkin.

---

## 7. Sinov rejimi

- Elchi'da ulanishning «Sinov rejimi» yoqilsa:
  - so'rovlar sinov manzilingizga ketadi (berilgan bo'lsa, aks holda asosiy manzilga);
  - tanada `"test": true`, sarlavhada `X-Elchi-Sandbox: 1`.
- Sinov posilkasini haqiqiy kuryerga bermang. Status xabarlarini odatdagidek (test webhook
  manziliga) yuborib, butun oqimni tekshiring.
- Ulanishni tekshirish uchun `"event": "test"` xabarini yuboring — `200` qaytadi, hech narsa
  o'zgarmaydi.

### 7.1 Sinov posilkasi (Elchi → siz)

Operatorimiz ulanishni saqlashdan oldin yoki keyin «Sinov posilkasi bilan tekshirish» tugmasini bosishi
mumkin. Shunda Elchi sizga **bitta** `POST /shipments` yuboradi:

- **faqat sinov manzilingizga** (sinov rejimi yoqiq va sinov manzili berilgan bo'lsa; asosiy manzilga
  sinov posilkasi hech qachon yuborilmaydi);
- tanada `"test": true`, sarlavhada `X-Elchi-Sandbox: 1`, `order_id` va `Idempotency-Key` —
  `elchi-test-…` ko'rinishida (bunday buyurtma Elchi'da yo'q);
- qabul qiluvchi — jo'natuvchining o'zi (telefon va manzil), `cod_amount: 0`, bitta «Sinov posilkasi».

Odatdagi javobni qaytaring (`external_ref` va/yoki `tracking_number`). Operator javob kodini, kuzatuv
raqamini va javob parchasini ko'radi. Bu posilka bo'yicha status xabari yuborish shart emas — yuborilsa,
Elchi uni o'z buyurtmasiga bog'lay olmaydi va hech narsa o'zgarmaydi.

---

## 8. Pul hisob-kitobi

- `delivered` kelganda Elchi sizni `cod_amount` miqdorida **qarzdor** deb yozadi.
- Sizning **haqingiz** — har yetkazilgan posilka uchun kelishilgan tarif:
  `delivery_type = home` — «uyga», `center` — «markazga» (Elchi'da sizning kuryeringiz
  tarifi). U qarzdan avtomatik ayiriladi.
- Siz Elchi'ga **`cod_amount − haq`** topshirasiz. Elchi operatori «Pul olindi»ni bosadi:
  summa Elchi asosiy kassasiga kirim bo'ladi va eng eski posilkalar ketma-ket yopiladi
  (to'lovning ortig'i keyingi safar hisobga olinadi).
- Onlayn oldindan to'langan posilkada `cod_amount = 0` — mijozdan pul olmang.

---

## 9. Tayyorlik ro'yxati

- [ ] `POST /shipments` — kalitni tekshiradi, `Idempotency-Key` bo'yicha takrorni taniydi,
      `external_ref` va/yoki `tracking_number` qaytaradi.
- [ ] SOATO kodlarini **satr** sifatida qabul qiladi (`"1703"`, `"1703203"`).
- [ ] `cod_amount` dan ortiq pul olinmaydi; `0` — hech narsa olinmaydi.
- [ ] `POST /shipments/{external_ref}/cancel` — takrorda `200`, yetkazilgan bo'lsa `409`.
- [ ] (Tavsiya) `GET /shipments/{external_ref}` — joriy `status`.
- [ ] Status xabarlari: 6 ta status, imzo `HMAC_SHA256(kalit, timestamp + "." + tana)`,
      noyob `X-Elchi-Delivery-Id`, `5xx` da qayta yuborish.
- [ ] Sinov rejimida (`test: true`) butun oqim tekshirildi: yaratish → `accepted` →
      `delivered`, va yaratish → `cancelled` → `returned`.
- [ ] Elchi'ga berildi: API manzili, kalit, (sinov manzili), haq (uyga / markazga).
- [ ] Elchi'dan olindi: status xabari manzili va maxfiy kalit.

Savollar: Elchi integratsiya bo'limi.
