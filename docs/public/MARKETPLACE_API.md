# Elchi Pochta — Hamkor API

**Dasturchilar uchun qo'llanma** · Versiya 1 · Oxirgi yangilanish: 2026-12-09

> Hamkor API ikki xil hamkorga xizmat qiladi: posilkani bizga topshiradigan
> **yetkazish xizmatlari** (masalan Beepost) va ko'p sotuvchili
> **marketplace'lar** (masalan Elchi Marketplace). Endpointlar, kalit va
> webhook ikkalasi uchun bir xil. (Hujjat ilgari «Marketplace API» deb
> atalgan — fayl nomi havolalar buzilmasligi uchun o'zgartirilmadi.)

> Tayyor so'rovlar to'plami (Postman): [`elchi-partner-api.postman_collection.json`](./elchi-partner-api.postman_collection.json)
> — o'zgaruvchilar `{{base_url}}`, `{{api_key}}`, `{{elchi_market_id}}`, `{{shipment_id}}`.

Bu hujjat marketplace, do'kon, CRM yoki boshqa tizim dasturchisi uchun: Elchi
Pochta'ga qanday ulanish, buyurtmani yetkazishga topshirish va statusni
real vaqtda qabul qilish.

> **Kimga kerak emas:** agar siz Elchi operatori bo'lsangiz, bu hujjat sizga
> kerak emas — admin panelidan ishlang.

---

## 1. Umumiy tasavvur

Siz **hamkor** (partner) sifatida ro'yxatga olinasiz va API kaliti olasiz.
Keyin ish oqimi shunday:

```
1. Sotuvchini ro'yxatga olish        POST /partner/markets
   (bir marta, har sotuvchi uchun)

2. Buyurtmani yetkazishga topshirish POST /partner/shipments
   (har buyurtma uchun)

3. Statusni kutish                   webhook (biz sizga POST qilamiz)
   yoki so'rash                      GET  /partner/shipments/:id
   ko'pini birdan so'rash            POST /partner/shipments/status

4. Kerak bo'lsa yangilash            PATCH /partner/shipments/:id
   yoki bekor qilish                 POST /partner/shipments/:id/cancel
```

**Muhim tushuncha:** buyurtma sizda yaratiladi, Elchi faqat **yetkazadi**.
Shuning uchun har bir posilkada sizning `external_order_id` bo'lishi shart —
biz shu id bilan sizga javob qaytaramiz.

### Baza manzili

```
https://api.elchipochta.uz
```

---

## 2. Autentifikatsiya

Har bir so'rovda **`X-Api-Key`** sarlavhasi:

```http
GET /partner/ping HTTP/1.1
Host: api.elchipochta.uz
X-Api-Key: elp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- JWT **ishlatilmaydi** — faqat API kalit.
- Kalit **bir marta** ko'rsatiladi (yaratilganda). Bazada faqat uning
  SHA-256 hash'i saqlanadi, ya'ni biz ham uni tiklab bera olmaymiz —
  yo'qotsangiz yangisini olish kerak.
- Kalit har so'rovda yuboriladi, muddati tugamaydi. Aylantirish
  (rotate) operator tomonidan bajariladi va **eski kalit darhol
  ishlamaydi**.

### IP cheklovi (ixtiyoriy)

Operator sizning hamkor yozuvingizga IP ro'yxatini qo'yishi mumkin. Qo'yilsa,
faqat o'sha manzillardan kelgan so'rovlar qabul qilinadi.

- Aniq manzil: `203.0.113.10`
- Diapazon (CIDR): `203.0.113.0/24`
- Ro'yxat **bo'sh bo'lsa cheklov yo'q**.

Ro'yxatdan tashqari manzildan so'rov kelsa **403** qaytadi va xabarda
aniqlangan IP ko'rsatiladi — sozlashni osonlashtirish uchun.

### Rate limit

Har hamkor uchun alohida: **daqiqada 120 so'rov** (standart). Oshsa **429**
qaytadi. Limitdan oshmaslik uchun:

- statusni **so'rab turmang** — webhook ishlatib turing (§6);
- solishtirish kerak bo'lsa posilkalarni **bittalab emas**, 100 tadan
  `POST /partner/shipments/status` bilan so'rang (§5.6);
- geo ma'lumotlarini (viloyat/tuman) **keshlang** — u kamdan-kam o'zgaradi.

---

## 3. Javob shakllari

### Xatolar — bir xil shakl

```json
{
  "statusCode": 400,
  "message": "elchi_market_id majburiy",
  "trace_id": "eaff465b-4c89-4721-b7c8-30cf22fb403e"
}
```

`trace_id` ni **saqlab qo'ying**: muammo bo'lganda biz shu id bo'yicha
loglardan aniq so'rovni topamiz.

| Kod | Ma'nosi | Qayta urinishmi |
|---|---|---|
| `400` | So'rov noto'g'ri (majburiy maydon yo'q, format xato) | ❌ yo'q — so'rovni tuzatish kerak |
| `401` | `X-Api-Key` yo'q yoki yaroqsiz | ❌ yo'q |
| `403` | Hamkor o'chirilgan yoki IP ruxsat etilmagan | ❌ yo'q |
| `404` | Topilmadi (market, posilka) | ❌ yo'q |
| `409` | Ziddiyat — masalan yetkazilgan posilkani bekor qilish | ❌ yo'q |
| `409` `ORDER_INTAKE_CLOSED` | Elchi bugungi qabulni yopgan (§5.2) | ✅ ha — `reopens_at` dan keyin |
| `409` `SHIPMENT_DELIVERED` / `SHIPMENT_NOT_CANCELLABLE` | Posilkani hozirgi holatida bekor qilib bo'lmaydi (§5.4) | ❌ yo'q |
| `429` | Rate limitdan oshdi | ✅ ha, kutib |
| `5xx` | Bizning tomonimizdagi xato | ✅ ha, backoff bilan |

### Muvaffaqiyat — bitta shakl

**Barcha** `/partner/*` javobi shu qobiqda:

```json
{
  "statusCode": 200,
  "message": "regions",
  "data": [ ... ]
}
```

| Maydon | Izoh |
|---|---|
| `statusCode` | HTTP kodi bilan bir xil |
| `message` | Qisqa yorliq (`regions`, `shipment created`, `shipment already exists`) |
| `data` | Foydali yuk — obyekt yoki massiv |

Foydali yukni o'qish:

```js
const { data } = await res.json();
```

> **Tarixiy qayd.** 2026-09-12 gacha `ping`, `regions`, `districts` va
> `tariff` marshrutlari qobiqSIZ (xom) qaytarardi, `markets`/`shipments` esa
> qobiqli. Endi hammasi birxil. Agar siz eski xulqqa moslashgan kod yozgan
> bo'lsangiz, `body.data ?? body` naqshi ikkalasida ham ishlaydi.

---

## 4. Geo ma'lumotlari

Posilka yaratishda `region_id` va `district_id` **Elchi'dagi** id bo'lishi
kerak. Ularni bir marta olib keshlang.

### `GET /partner/regions`

```json
{
  "statusCode": 200,
  "message": "regions",
  "data": [
    { "id": "3",  "name": "Andijon", "sato_code": "1703" },
    { "id": "14", "name": "Qoraqalpog'iston Respublikasi", "sato_code": "1735" }
  ]
}
```

### `GET /partner/districts?region_id=3`

```json
{
  "statusCode": 200,
  "message": "districts",
  "data": [
    { "id": "28", "name": "Andijon", "region_id": "3", "sato_code": "1703203" },
    { "id": "31", "name": "Asaka",   "region_id": "3", "sato_code": "1703224" }
  ]
}
```

**`sato_code` — eng ishonchli kalit.** Bu O'zbekiston rasmiy SOATO
klassifikatori kodi. Agar sizning tizimingizda ham SOATO bo'lsa, tumanlarni
**nom bo'yicha emas, SOATO bo'yicha** moslang: nomlar imlo bilan farq qiladi
(`Xo'jaobod` / `Khojaobod`), SOATO esa aniq.

### `GET /partner/tariff?elchi_market_id=121&where_deliver=center`

| Query | Majburiy | Izoh |
|---|---|---|
| `elchi_market_id` | ✅ | Sizning sotuvchingiz marketi (§5.1) |
| `where_deliver` | — | `center` (punktdan olib ketish) yoki `address` (uyga yetkazish). Standart: `address` |
| `weight_kg` | — | Posilkaning **jami** og'irligi, kg (0.001–10000, ko'pi bilan 3 kasr). Bir nechta mahsulot bo'lsa — yig'indi |
| `length_cm`, `width_cm`, `height_cm` | — | Posilka o'lchami, sm (butun son, 1–1000). **Uchalasi birga** — bittasi yetishmasa 400 |
| `express` | — | `true` / `false` — tezkor yetkazish |
| `pickup` | — | `true` / `false` — kuryer chaqiruvi (bitta posilkali tashrif) |
| `region_id`, `district_id` | — | Qabul qiluvchi hududi (§4). Berilmasa yo'nalish `where_deliver` bo'yicha olinadi — Toshkent shahri ichidagi arzonroq tarif hisobga olinmaydi |

Yangi parametrlarsiz so'rov avvalgidek ishlaydi: `market_tariff` o'zgarmaydi,
javobga qo'shimcha maydonlar qo'shiladi xolos.

```json
{
  "statusCode": 200,
  "message": "tariff",
  "data": {
    "elchi_market_id": "121",
    "where_deliver": "center",
    "market_tariff": 15000,
    "tariff_source": "profile",
    "estimated": false,
    "quote": {
      "tariffId": "center",
      "base": 40000,
      "perExtraKg": 4000,
      "actualKg": 3,
      "volumetricKg": 4.8,
      "volumetricFromKg": 0,
      "volumetricApplied": true,
      "billableKg": 4.8,
      "extraKg": 4,
      "extra": 16000,
      "subtotal": 56000,
      "expressFee": 0,
      "pickupFee": 0,
      "total": 56000,
      "totalWithPickup": 56000,
      "basis": "volume",
      "missingDimensionItems": 0,
      "estimated": false,
      "daysMin": 1,
      "daysMax": 2,
      "days": [1, 2],
      "cityRoute": false
    }
  }
}
```

| Javob maydoni | Ma'nosi |
|---|---|
| `market_tariff` | **Elchi sotuvda oladigan summa** — mijozga shuni ko'rsating. Sotuv hisobi bilan bitta manbadan chiqadi |
| `tariff_source` | `profile` — market profilidagi kelishilgan tarif; `engine` — vazn/hajm dvigateli (standart narx + qo'shimcha) |
| `estimated` | `true` — narx **taxminiy**: o'lchov berilmagan yoki to'liq emas, ya'ni baza tarif olingan. Haqiqiy narx mahsulot o'lchangandan keyin farq qilishi mumkin |
| `quote` | Dvigatel hisobi (`billableKg`, `extra`, `total` va h.k.). O'lchov, `express` yoki `pickup` berilganda keladi; dvigatel o'chiq bo'lsa ham ma'lumot uchun qaytadi. Boshqa holatda `null` |

- **`market_tariff` va `quote.total` farq qiladi.** Birinchisi — market
  shartnomasidagi narx (+ yoqilgan bo'lsa vazn/hajm qo'shimchasi), ikkinchisi —
  Elchi umumiy tarif jadvali. Mijozga `market_tariff` ko'rsatiladi.
- **`express` va `pickup`** faqat `quote` da (`expressFee`, `pickupFee`,
  `totalWithPickup`); `market_tariff` ga kirmaydi.
- **Profilda tarif yo'q (`null`)** — `market_tariff` tarif jadvalidagi baza
  (jimgina 0 emas), `estimated: true`. Tarif jadvali ham javob bermasa — **503**,
  keyinroq qayta so'rang.
- **Profilda aniq `0`** (§5.1: tarif berilmasa — 0) — bu kelishuv: `market_tariff`
  `0` qoladi, chunki sotuvda ham 0 olinadi. Taqqoslash uchun `quote` qaytadi.
- Dvigatel vaqtincha javob bermasa — so'rov yiqilmaydi: profil tarifi,
  `estimated: true`, `quote: null`.
- `elchi_market_id` sizniki bo'lmasa — **404**. Noto'g'ri o'lchov — **400**.

#### Savatdagi narx va Elchi oladigan narx

Tarif so'rovida qanday o'lchov bersangiz, posilkada ham shuni yuboring (§5.2) —
aks holda savatdagi narx bilan Elchi oladigan narx ajraladi:

| Holat | Savatda (`market_tariff`) | Elchi sotuvda | Farq |
|---|---|---|---|
| Vazn/hajm narxi o'chiq (hozirgi holat) | Profil tarifi | Profil tarifi | Yo'q |
| Yoqiq, posilka `{ name, quantity }` — katalogsiz | Profil tarifi | Profil tarifi (o'lchovsiz — qo'shimcha 0) | Yo'q, faqat minimal narx qoidasi sotuvda tarifni ko'tarishi mumkin |
| Yoqiq, mahsulot o'lchovi Elchi'da bor, tarif o'lchovsiz so'ralgan | Profil tarifi, `estimated: true` | Profil + vazn/hajm qo'shimchasi | **Bor** — o'lchovni `GET /partner/tariff` ga yuboring |
| Tarif savat va sotuv orasida o'zgardi | Eski tarif | Yangi tarif | **Bor** — tarif sotuv paytida qotiriladi |

---

## 5. Asosiy oqim

### 5.1 Sotuvchini ro'yxatga olish

Har bir sotuvchi (do'kon) Elchi tomonida **market akkaunti** oladi. Bu bir
marta bajariladi va **idempotent** — takror chaqirsangiz o'sha akkaunt
qaytadi, yangisi ochilmaydi.

```http
POST /partner/markets
X-Api-Key: elp_...
Content-Type: application/json

{
  "external_seller_id": "seller-4471",
  "name": "Zamon Store",
  "phone": "+998901234567",
  "tariff_home": 25000,
  "tariff_center": 15000
}
```

**Birinchi chaqiruv** — yangi market ochildi, **201**:

```json
{
  "statusCode": 201,
  "message": "market provisioned",
  "data": { "elchi_market_id": "121" }
}
```

**Takror chaqiruv** (ayni `external_seller_id`) — **200**, yangi market
ochilmaydi:

```json
{
  "statusCode": 200,
  "message": "market already provisioned",
  "data": { "elchi_market_id": "121", "idempotent": true, "tariff_updated": false }
}
```

| Maydon | Majburiy | Izoh |
|---|---|---|
| `external_seller_id` | ✅ | **Idempotency kaliti** — sizning tizimingizdagi sotuvchi id'si. O'zgarmas bo'lishi kerak |
| `name`, `phone` | ✅ | Faqat **birinchi** chaqiruvda ishlatiladi (market nomi va telefoni) |
| `tariff_home`, `tariff_center` | — | Elchi xizmat haqi (so'm): uyga / punktgacha. Birinchi chaqiruvda berilmasa — 0 |
| `region_id`, `district_id` | — | Qabul qilinadi, hozircha ishlatilmaydi |

- `elchi_market_id` ni **saqlab qo'ying** — har posilkada kerak (§5.2).
- **Tarif yangilash.** Takror chaqiruvda tarif berilsa, Elchi'dagi tarif
  **ustidan yoziladi** va javobda `tariff_updated: true`. Faqat bittasini
  yuborsangiz (masalan `tariff_center`), ikkinchisi **o'zgarmaydi** (0 ga
  tushib, bepul yetkazishga aylanib qolmaydi). Tarif berilmasa — hech narsa
  o'zgarmaydi.
- **Market kabinetiga kirish.** Market akkaunti tasodifiy parol bilan
  ochiladi — sotuvchi Elchi kabinetiga kirishi kerak bo'lsa, login/parolni
  Elchi operatori o'rnatadi.
- **Sotuvchi Elchi'da allaqachon market bo'lsa.** Yangi market ochish o'rniga
  Elchi operatori sizning `external_seller_id` ni o'sha **mavjud marketga
  bog'laydi** (admin panel). Shundan keyin `POST /partner/markets` ni
  **tarifsiz** chaqiring — javob 200 `idempotent: true` va mavjud
  `elchi_market_id` bo'ladi (tarif yuborsangiz, ichki tarif ustidan yoziladi).

### 5.2 Buyurtmani topshirish

```http
POST /partner/shipments
X-Api-Key: elp_...
Content-Type: application/json

{
  "external_order_id": "ORD-2026-55123",
  "elchi_market_id": "121",
  "customer": { "name": "Aziz Karimov", "phone": "+998935551122" },
  "region_id": "3",
  "district_id": "31",
  "address": "Asaka sh., Navoiy ko'chasi 12",
  "where_deliver": "address",
  "items": [
    { "name": "Simsiz quloqchin", "quantity": 1, "external_product_id": "SKU-8891" }
  ],
  "cod_amount": 450000,
  "subtotal": 450000
}
```

```json
{
  "statusCode": 201,
  "message": "shipment created",
  "data": {
    "shipment_id": "124",
    "order_status": "new",
    "qr_code_token": "c0ae6c9e2b92c13cc05f5b2b",
    "to_be_paid": 450000
  }
}
```

#### Maydonlar

| Maydon | Majburiy | Izoh |
|---|---|---|
| `external_order_id` | ✅ | **Idempotency kaliti.** Sizning buyurtma id'ingiz |
| `elchi_market_id` | ✅ | §5.1 dan |
| `customer.name`, `customer.phone` | ✅ | Mijoz — telefon bo'yicha topiladi/yaratiladi. Telefon O'zbekiston raqami bo'lishi shart (pastga qara) |
| `district_id` | ✅ | §4 dan |
| `region_id` | — | §4 dan. Berilmasa tumandan aniqlanadi |
| `where_deliver` | — | `center` \| `address` (**standart: `center`** — punktdan olib ketish) |
| `address` | — | Uyga yetkazish manzili. ⚠️ `where_deliver: "address"` da bo'sh manzil ham **qabul qilinadi** (rad etilmaydi) — lekin kuryer manzilni mijozdan so'rab aniqlaydi, shuning uchun **yuboring** |
| `items[]` | — | `{ name, quantity?, external_product_id?, weight_kg?, length_cm?, width_cm?, height_cm?, price?, fiscal? }` — o'lchov va chek maydonlari ixtiyoriy (pastga qara) |
| `cod_amount` | ✅ | Kuryer mijozdan **yig'adigan** summa. `0` = oldindan to'langan |
| `subtotal` | ✅ | Buyurtma summasi — **`cod_amount` bilan teng yuboring** (pastga qara). Berilmasa `cod_amount` olinadi |
| `delivery_price` | — | Mijoz to'laydigan yetkazish, butun so'm — fiskal chek uchun (pastga qara). `cod_amount` **ichida**, pul hisobini o'zgartirmaydi |
| `label_token` | — | Sizning **yorlig'ingizdagi QR** qiymati: 8–128 belgi, faqat `A-Z a-z 0-9 _ -`. Berilsa Elchi uni posilkaga yozadi va yorliq **QR sifatida chop etiladi / skanerlanadi**. Boshqa posilkada band bo'lsa — **409**. Berilmasa Elchi o'z tokenini yaratadi (javobdagi `qr_code_token`) |
| `batch_ref` | — | Qop / pochta id'ingiz (≤128) — kiruvchi ekranda posilkalarni guruhlash uchun |
| `batch_label_token` | — | **Qop ustidagi QR** (format `label_token` bilan bir xil). Operator bitta skan bilan qopdagi barcha posilkani qabul qiladi |
| `batch_size` | — | Qopdagi posilka soni (1–10000) — Elchi o'zi sanagani bilan solishtiradi |
| `comment` | — | Izoh (≤1000) — Elchi kuryeri yetkazishda ko'radi. Berilmasa mahsulotlar ro'yxatidan tuziladi |

Jadvalda yo'q maydon yuborilsa — **400** (`property … should not exist`).

#### ⚠️ `cod_amount` va `subtotal` teng bo'lishi kerak

Elchi'ning sotuv matematikasi buyurtma **to'liq narxi** ustida ishlaydi. Ikki
maydon farq qilsa, pul hisobi siz kutgandan boshqacha chiqadi. Oldindan
to'langan buyurtmada esa ikkalasini ham to'g'ri yuborish muhim:

```
Naqd (COD):        cod_amount = 450000,  subtotal = 450000
Oldindan to'langan: cod_amount = 0,      subtotal = 450000
```

#### Telefon formati

Telefon **`+998XXXXXXXXX`** ko'rinishiga keltiriladi. Qabul qilinadi:
`+998901234567`, `998901234567`, `0901234567`, `901234567`, probel, qavs va
defis bilan ham (`+998 (90) 123-45-67`). Boshqa narsa (`not-a-phone`, chet el
raqami) — **400**.

Nega: mijoz telefon bo'yicha topiladi. Ilgari raqam xom holda saqlanardi va
bitta odam formatiga qarab bir nechta mijozga bo'linib ketardi.

#### `external_product_id` — nega muhim

Berilsa, Elchi katalogida mahsulot **avtomatik yaratiladi** (yo'q bo'lsa) va
keyingi posilkalarda **qayta ishlatiladi**. Bog'lanish **id bo'yicha**, nom
bo'yicha emas — shuning uchun mahsulot nomini o'zgartirsangiz katalogda
dublikat paydo bo'lmaydi va hisobot buzilmaydi.

Berilmasa nom faqat matn bo'lib qoladi: posilka ishlaydi, lekin mahsulot
bo'yicha hisobotda qatnashmaydi.

#### Mahsulot o'lchovi — `weight_kg`, `length_cm`, `width_cm`, `height_cm`

Ixtiyoriy: eski so'rovlar o'zgarishsiz ishlaydi. O'lchov yetkazish narxiga
kiradi, shuning uchun imkon bo'lsa yuboring.

- Birliklar: og'irlik — kg (0.001–1000, ko'pi bilan 3 kasr), o'lchamlar — sm
  (butun son, 1–1000). `length_cm`, `width_cm`, `height_cm` **uchalasi birga** —
  bittasi yetishmasa **400**.
- O'lchov **`external_product_id` bilan birga** ishlaydi: Elchi uni avtomatik
  yaratilayotgan mahsulotga yozadi. Mahsulot avval o'lchovsiz yaratilgan bo'lsa,
  bo'sh maydonlari to'ldiriladi. Elchi xodimi kiritgan o'lchov **almashtirilmaydi**.
  `external_product_id` siz o'lchov saqlanmaydi (saqlaydigan mahsulot yo'q).
- O'lchovsiz mahsulot ham **qabul qilinadi** — posilka rad etilmaydi. Mahsulot
  Elchi'da «o'lchov kutilmoqda» deb belgilanadi va xodim o'lchaguncha narx baza
  tarifga tushadi.

#### Fiskal chek maydonlari — `price`, `fiscal`, `delivery_price`

Ixtiyoriy: eski so'rovlar o'zgarishsiz ishlaydi. Elchi bu ma'lumotni qabul
qilib **saqlaydi**; chekni kuryer chiqarishi keyingi bosqichda qo'shiladi —
hozircha bu maydonlar chek chiqarmaydi va pul hisobiga (`cod_amount`, tarif,
hisob-kitob) ta'sir qilmaydi.

```json
{
  "items": [
    {
      "name": "Simsiz quloqchin", "quantity": 1, "external_product_id": "SKU-8891",
      "price": 425000,
      "fiscal": {
        "name": "Simsiz quloqchin",
        "mxik_code": "06402001001000000",
        "package_code": "1505012",
        "commitent_tin": "301234567",
        "commission": true
      }
    }
  ],
  "delivery_price": 25000,
  "cod_amount": 450000
}
```

- `items[].price` — **bir dona** sotuv narxi, butun so'm (0 yoki katta).
- `items[].fiscal.name` — chekdagi tovar nomi (≤255).
- `items[].fiscal.mxik_code` — MXIK (IKPU), 17 raqam, **satr**.
- `items[].fiscal.package_code` — qadoq kodi, 1–20 raqam, **satr**.
- `items[].fiscal.commitent_tin` — komitent (optovik) STIRi, 9 raqam, **satr**.
- `items[].fiscal.commission` — komissioner belgisi, hozircha faqat `true`.
- `delivery_price` — mijoz to'laydigan yetkazish, butun so'm; bepul bo'lsa `0`.

Maydonlar **to'plam**: birortasi yuborilsa — har qatorda `price` va `fiscal`,
buyurtmada `delivery_price` bo'lishi, `Σ(price × quantity) + delivery_price`
esa `cod_amount` ga **teng** bo'lishi shart. Aks holda **400** va `message` da
aniq sabab (posilka yaratilmaydi, `external_order_id` band bo'lmaydi):

```json
{
  "statusCode": 400,
  "message": "Fiskal chek ma'lumoti noto'g'ri: chek jami (225000) cod_amount (220000) ga teng emas. …"
}
```

Saqlanganini `GET /partner/shipments/:id` dagi `receipt` dan tekshiring (§5.3).

#### Idempotentlik

Bir xil `external_order_id` bilan takror yuborsangiz **yangi posilka
YARATILMAYDI**:

```json
{
  "statusCode": 200,
  "message": "shipment already exists",
  "data": {
    "shipment_id": "124",
    "order_status": "new",
    "qr_code_token": "c0ae6c9e2b92c13cc05f5b2b",
    "to_be_paid": 450000,
    "cod_amount": 450000,
    "total_price": 450000,
    "idempotent": true,
    "mismatched_fields": []
  }
}
```

`statusCode` `201` emas `200` va `idempotent: true` — shundan bilib olasiz.

> ⚠️ **Takror yuborish QIYMATLARNI YANGILAMAYDI.** Narx yoki manzilni
> o'zgartirib qayta `POST` qilsangiz, Elchi'dagi posilka o'zgarmaydi. Javobda
> Elchi'da **haqiqatan turgan** `cod_amount`/`total_price` va siz yuborgandan
> farq qilgan maydonlar (`mismatched_fields`) qaytadi — bo'sh bo'lmasa,
> o'zgarishni `PATCH /partner/shipments/:id` bilan yuboring (§5.5).
> `mismatched_fields` da `receipt` — chek maydonlari (`price`, `fiscal`,
> `delivery_price`) saqlanganidan farq qiladi; ularsiz takror farq emas.

> **Istisno — qop.** Posilkani **boshqa qopga** solib qayta `POST` qilsangiz
> (`batch_ref` yoki `batch_label_token` berilgan va Elchi'dagidan farq
> qiladi), qop maydonlari **qo'llanadi** — lekin faqat posilka hali Elchi'da
> qabul qilinmagan bo'lsa (`order_status: "new"`). Javobda doim Elchi'dagi
> **joriy** qop keladi:
>
> | Maydon | Ma'nosi |
> |---|---|
> | `batch_ref`, `batch_label_token`, `batch_size` | Posilka Elchi'da hozir turgan qop |
> | `batch_updated: true` | Yangi qop qo'llandi — posilka yangi qop QR skanida chiqadi, eski qopdan chiqib ketdi |
> | `batch_mismatch: true` | Qop **qo'llanmadi**: posilka Elchi'da allaqachon qabul qilingan (yoki Elchi vaqtincha javob bermadi — qayta `POST` qilsangiz yana urinadi). Elchi'dagi qop yuborganingizdan farq qiladi — tizimingizda nomuvofiqlik sifatida ko'rsating |
>
> Bu maydonlar faqat `POST` da qop berilganda qaytadi. Qop berilmasa
> (`batch_ref` ham, `batch_label_token` ham yo'q) mavjud qopga tegilmaydi.
> `batch_size` berilmasa: qop o'sha bo'lsa joriy hajm saqlanadi, yangi qop
> bo'lsa bu posilka uchun hajm noma'lum qoladi — **yangi qopda hajmni doim
> yuboring**.

> **Timeout bo'lsa qayta yuboring.** Posilka yaratish bir necha bosqichdan
> iboratlashi mumkin. Javob kelmasa ayni `external_order_id` bilan qayta
> yuborish **xavfsiz** — dublikat bo'lmaydi.

> **Rad javobi sababi bilan keladi.** Elchi posilkani biznes sababi bilan
> rad etsa (tuman topilmadi, narx yoki telefon noto'g'ri…), javob `400` /
> `404` / `409` / `422` va `message` da aniq sabab bo'ladi — qayta
> urinmang, ma'lumotni tuzatib, **ayni `external_order_id`** bilan qayta
> yuboring (rad etilgan urinish kalitni band qilmaydi). `502` faqat bizning
> tomondagi vaqtinchalik nosozlikda — uni backoff bilan qayta yuboring.

#### Bugungi qabul yopiq — `409 ORDER_INTAKE_CLOSED`

Elchi qabulni har kuni belgilangan soatda yopishi mumkin (masalan 10:00).
Shundan keyin **ish kuni almashguncha** yangi posilka qabul qilinmaydi:

```json
{
  "statusCode": 409,
  "message": "Order intake is closed for today (cutoff 10:00 Asia/Tashkent). New shipments are accepted again from 2026-11-09T19:00:00.000Z.",
  "code": "ORDER_INTAKE_CLOSED",
  "reopens_at": "2026-11-09T19:00:00.000Z",
  "cutoff_time": "10:00",
  "trace_id": "…"
}
```

Posilka **yaratilmagan**. `reopens_at` dan keyin ayni
`external_order_id` bilan qayta yuboring — oldingi rad javobi kalitni band
qilmaydi. Allaqachon yaratilgan posilkaning takroriy `POST` i yopiq paytda
ham `200 idempotent: true` qaytaradi.

> **Chegaradan ozod ulanish.** Elchi admini ulanishingizni «kunlik chegaraga
> bo'ysunmaydi» deb belgilashi mumkin (masalan, barcha pochtasini Elchi'ga
> topshiradigan hamkor). Shunda bu `409` umuman kelmaydi va qop o'sha kuni
> qabul qilinadi. Belgi Elchi tomonida sozlanadi — siz hech narsa
> yubormaysiz.

### 5.3 Statusni so'rash

```http
GET /partner/shipments/124
X-Api-Key: elp_...
```

```json
{
  "statusCode": 200,
  "message": "shipment",
  "data": {
    "shipment_id": "124",
    "external_order_id": "ORD-2026-55123",
    "status": "sold",
    "cod_amount": 435000,
    "cod_collected": 0,
    "total_price": 450000,
    "extra_cost": 0,
    "tracking": "c0ae6c9e2b92c13cc05f5b2b",
    "remainders": []
  }
}
```

`:id` sifatida **ikkalasi ham** ishlaydi: `shipment_id` (`124`) yoki sizning
`external_order_id` (`ORD-2026-55123`).

`remainders` — posilkadan ajralgan, hali alohida yurgan qolgan qismlar
(§6.5.4, 4-band); bunday qism bo'lmasa `[]`. Kuryer posilkaning faqat bir
qismini sotgan bo'lsa, javobga qisman sotuv maydonlari ham qo'shiladi.
`remainders` maydoni umuman kelmasa — Elchi qolgan qism ma'lumotini
vaqtincha o'qiy olmagan (posilkaning o'z holati baribir to'g'ri).

`receipt` — posilka fiskal chek maydonlari bilan yuborilgan bo'lsa (§5.2),
Elchi'da **saqlangan** chek ma'lumoti (chek chiqarilganini bildirmaydi):

```json
"receipt": {
  "complete": true,
  "problem": null,
  "total": 450000,
  "delivery_price": 25000,
  "items": [
    {
      "name": "Simsiz quloqchin", "quantity": 1, "external_product_id": "SKU-8891",
      "price": 425000,
      "fiscal": { "name": "Simsiz quloqchin", "mxik_code": "06402001001000000", "package_code": "1505012", "commitent_tin": "301234567", "commission": true }
    }
  ]
}
```

- `complete: false` — ma'lumot joyida, lekin **hozirgi** posilkaga mos emas:
  narx, mahsulotlar yoki COD keyin o'zgargan (`PATCH`, qisman sotuv, narx
  tushirish). Sababi `problem` da.
- Chek maydonlarisiz yuborilgan posilkada, yoki chekli mahsulotlarning
  **hammasi** keyin cheksiz almashtirilgan bo'lsa, `receipt` **kelmaydi**;
  `null` — Elchi uni vaqtincha o'qiy olmagan.

#### ⚠️ Pul maydonlarini aralashtirmang

| Maydon | Ma'nosi |
|---|---|
| `total_price` | Buyurtma narxi. Elchi tomonida o'zgargan bo'lishi mumkin (kuryer chegirma bilan sotgan) |
| `cod_amount` | Elchi sizga **qarz** summasi. Sotuvdan keyin Elchi undan o'z tarifini ushlab qoladi |
| `cod_collected` | Elchi sizga **allaqachon to'lab bergan** qismi. ⚠️ "kuryer yiqqan naqd" **EMAS** |
| `extra_cost` | Kuryer yozgan qo'shimcha xarajat (yo'l, qayta urinish) |

Ya'ni: `Elchi ushlab qolgan tarif = total_price − cod_amount`.

Bu raqamlarni **o'z daftaringiz bilan solishtirib turing** — farq bo'lsa
tarif yoki narx o'zgargan.

### 5.4 Bekor qilish

```http
POST /partner/shipments/124/cancel
X-Api-Key: elp_...
```

Javob posilkaning joriy Elchi holatiga bog'liq:

| Joriy `status` | Javob |
|---|---|
| `new` (hali qabul qilinmagan) | **200** — bekor qilindi |
| `waiting` (kuryerda) | **200** — bekor qilindi, posilka odatdagi qaytish bilan qaytadi |
| `cancelled`, `cancelled (sent)`, `returned_to_market` | **200** va `idempotent: true` |
| `sold`, `paid`, `partly_paid` | **409** `SHIPMENT_DELIVERED` — yetkazilgan |
| `received`, `on the road`, `waiting_customer`, `closed` | **409** `SHIPMENT_NOT_CANCELLABLE` — Elchi qo'lida, hamkor bekor qila olmaydi |

409 javobida `code` va `status` (joriy holat) bor; qayta urinmang.
`SHIPMENT_NOT_CANCELLABLE` da Elchi operatori bilan bog'laning — posilka
yetkazilmasa odatdagi qaytish zanjiri bilan qaytadi.

```json
{
  "statusCode": 409,
  "message": "Posilka Elchi'da «received» holatida — hamkor uni bekor qila olmaydi. …",
  "code": "SHIPMENT_NOT_CANCELLABLE",
  "status": "received"
}
```

Muvaffaqiyatli bekor qilishda webhook `status: "cancelled"` keladi (§6.5).

### 5.5 Yangilash

```http
PATCH /partner/shipments/124
X-Api-Key: elp_...
Content-Type: application/json

{ "cod_amount": 420000, "subtotal": 420000 }
```

Faqat yuborilgan maydonlar o'zgaradi: `cod_amount`, `subtotal`, `items`,
`delivery_price`, `address`, `district_id`, `region_id`, `where_deliver`,
`comment`. Javob — §5.3 dagi shakl va `updated_fields`.

| Nima | Qachongacha mumkin | Keyin |
|---|---|---|
| Narx (`cod_amount`, `subtotal`), `items`, chek maydonlari | Elchi posilkani **qabul qilmaguncha** (`created`, `new`) | **409** — posilkani bekor qilib, qayta yuboring |
| Manzil, tuman, `where_deliver` | Posilka filialga **jo'natilmaguncha** | **400** |
| Hammasi | Yakuniy holatgacha | Sotilgan / bekor / qaytarilgan → **409** |

Qoidalar Elchi'ning ichki tahrir qoidalari bilan bir xil: qabul qilingan
posilkaning summasi pochta va kassa bilan bog'langan bo'ladi.

**Chek maydonlari (§5.2).** Ularni yangilash uchun to'plamni butunligicha
yuboring: `items` (har qatorda `price` + `fiscal`) va `delivery_price`; jami
yangilangandan keyingi `cod_amount` ga teng bo'lmasa — **400**. `items` chek
maydonlarisiz yuborilsa, avval ham bor bo'lgan mahsulotning saqlangan cheki
o'zida qoladi, yangi mahsulot cheksiz bo'ladi. Narx yoki mahsulotni cheksiz
o'zgartirsangiz javobdagi `receipt` ga qarang — `complete: false` bo'lsa yoki
`receipt` kelmasa chekni ham yangilang.

### 5.6 Ko'p posilka holati — bitta so'rovda

```http
POST /partner/shipments/status
X-Api-Key: elp_...
Content-Type: application/json

{ "shipment_ids": ["124", "ORD-2026-55124", "125"] }
```

```json
{
  "statusCode": 200,
  "message": "shipments",
  "data": {
    "items": [ { "shipment_id": "124", "status": "sold", "...": "..." } ],
    "not_found": ["ORD-2026-55124"],
    "failed": []
  }
}
```

- 100 tagacha id; `shipment_id` yoki `external_order_id`.
- `items[]` elementlari **§5.3 bilan aynan bir xil** shaklda.
- Topilmagan (yoki boshqa hamkorga tegishli) id — `not_found`; vaqtinchalik
  xato — `failed` (shu id larni keyinroq qayta so'rang).

---

## 6. Webhook — statusni real vaqtda olish

Buyurtma statusi o'zgarganda biz **sizning manzilingizga POST** qilamiz.
Statusni so'rab turishdan (`polling`) **ancha yaxshi**: tez va rate limitni
yemaydi.

Operatorga bering:
- **`webhook_url`** — bizning POST manzilimiz (HTTPS, ommaviy).

**`webhook_secret`** — imzo kaliti. Odatda uni **Elchi yaratadi**
(`whsec_…`, 64 ta hex belgi) va API kalit bilan birga **bir marta**
beradi — xavfsiz saqlang. O'z kalitingizdan foydalanmoqchi bo'lsangiz
(uzun tasodifiy satr), operatorga ulanishni yaratishdan oldin bering.

### 6.1 So'rov

Uch xil hodisa keladi (`event` maydoni): `shipment.status_changed` — posilka
holati (§6.5), `shipment.remainder_status_changed` — qisman sotuvdan **qolgan
qism** holati (§6.5.4) va `settlement.payment` — Elchi sotuvchiga to'lov
qildi (§6.6). Noma'lum `event` kelsa — 2xx qaytarib, e'tiborsiz qoldiring.

```http
POST /your/webhook HTTP/1.1
Content-Type: application/json
X-Elchi-Signature: 5d41402abc4b2a76b9719d911017c592...

{
  "event": "shipment.status_changed",
  "event_id": "9f1c2e40-7b44-4d91-9f02-1c5e6d8a4b30",
  "external_order_id": "ORD-2026-55123",
  "shipment_id": "124",
  "status": "sold",
  "cod_collected": 0,
  "market_paid_amount": 0,
  "collected_from_customer": 450000,
  "elchi_fee": 15000,
  "market_amount": 435000,
  "total_price": 450000,
  "extra_cost": 0,
  "occurred_at": "2026-09-12T09:30:01.235Z"
}
```

`collected_from_customer` (kuryer mijozdan yig'gan naqd), `elchi_fee` (Elchi
ushlagan tarif) va `market_amount` (Elchi sizga qarz) — sotuvdan keyin
(`sold`, `paid`, `partly_paid`) raqam; boshqa har holatda — sotuvgacha
(`received`, `on the road`, `waiting` …) va sotuv orqaga qaytarilgandan
keyin ham (§6.5.2) — **`null`** — "hisoblanmagan", 0 emas. `cod_collected` /
`market_paid_amount` — sotuv holatlaridan boshqasida 0.

`partner_status` — **faqat status lug'ati sozlangan bo'lsa** va shu status
uchun sizning qiymatingiz yozilgan bo'lsa keladi (§6.5.1), `status` dan
keyin turadi. `status` maydoni **hech qachon o'zgarmaydi** — u har doim
Elchi kodi (§6.5).

### 6.2 Imzoni tekshirish — MAJBURIY

`X-Elchi-Signature` = **HMAC-SHA256**(so'rov tanasi, `webhook_secret`), hex.

> ⚠️ **Xom tanani** (raw body) ishlating. JSON'ni parse qilib qayta
> serializatsiya qilsangiz bayt-baytga farq chiqadi va imzo **mos
> kelmaydi** — bu eng ko'p uchraydigan xato.

**Node.js (Express):**

```js
const crypto = require('crypto');

// Xom tanani saqlash — parse qilishdan OLDIN
app.use('/your/webhook', express.raw({ type: 'application/json' }));

app.post('/your/webhook', (req, res) => {
  const raw = req.body;                          // Buffer
  const expected = crypto
    .createHmac('sha256', process.env.ELCHI_WEBHOOK_SECRET)
    .update(raw)
    .digest('hex');
  const got = String(req.get('X-Elchi-Signature') || '');

  // Doimiy vaqtli solishtirish — timing attack'dan himoya
  const ok =
    expected.length === got.length &&
    crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got));

  if (!ok) return res.status(401).json({ message: 'invalid signature' });

  const event = JSON.parse(raw.toString('utf8'));
  // ... ishlov berish
  return res.status(200).json({ ok: true });
});
```

**PHP:**

```php
$raw = file_get_contents('php://input');
$expected = hash_hmac('sha256', $raw, getenv('ELCHI_WEBHOOK_SECRET'));
$got = $_SERVER['HTTP_X_ELCHI_SIGNATURE'] ?? '';

if (!hash_equals($expected, $got)) {
    http_response_code(401);
    exit(json_encode(['message' => 'invalid signature']));
}
$event = json_decode($raw, true);
```

**Python (Flask):**

```python
import hmac, hashlib

@app.post("/your/webhook")
def webhook():
    raw = request.get_data()  # xom baytlar
    expected = hmac.new(SECRET.encode(), raw, hashlib.sha256).hexdigest()
    got = request.headers.get("X-Elchi-Signature", "")
    if not hmac.compare_digest(expected, got):
        return {"message": "invalid signature"}, 401
    event = request.get_json()
    return {"ok": True}, 200
```

### 6.3 Javob va qayta urinish

- **2xx** qaytarsangiz — yetkazilgan hisoblanadi.
- **Vaqtinchalik xato** — biz **qayta urinamiz**: `1 daqiqa`, `5 daqiqa`,
  `15 daqiqa`. Undan keyin to'xtatiladi va operator panelida "yetkazilmadi"
  bo'lib ko'rinadi (qo'lda qayta yuborish mumkin). Vaqtinchalik hisoblanadi:
  - javob kelmadi (tarmoq xatosi, 10 s timeout);
  - `5xx`;
  - `408`, `409`, `423`, `425`, `429` — «hozir emas, keyinroq»: so'rov
    vaqti tugadi, yozuv band yoki parallel yangilanmoqda, juda ko'p so'rov.
- **Boshqa `4xx`** (`400`, `401`, `403`, `404`, `410`, `413`, `422` …) —
  **doimiy xato**: ayni tana ayni javobni oladi, shuning uchun **qayta
  urinilmaydi**. Hodisa darhol "yetkazilmadi" bo'ladi, operatorga xabar
  boradi; sabab tuzatilgach (masalan imzo siri moslangach) operator uni
  qo'lda qayta yuboradi. Shuning uchun:
  - imzo xato — `401` (sirni tekshiring);
  - **«keyinroq urinib ko'ring»** demoqchi bo'lsangiz — `409`/`423`/`429`
    yoki `5xx` qaytaring, `400` emas.
- **Tez javob bering** (< 10 s). Og'ir ishni navbatga qo'yib, darhol 2xx
  qaytaring.

### 6.4 Takrorni ajratish — MAJBURIY

Ayni hodisa **bir necha marta** kelishi mumkin (qayta urinish, tarmoq
uzilishi). `event_id` **noyob** — uni saqlab, takrorini tashlab yuboring:

```js
if (await seen(event.event_id)) return res.status(200).json({ ok: true });
await remember(event.event_id);
```

Busiz bitta sotuv ikki marta hisoblanib, **pul xatosi** bo'ladi.

### 6.5 Statuslar

`shipment.status_changed` hodisasida **haqiqatan yuboriladigan** `status`
qiymatlari:

| `status` | Ma'nosi | Yakuniymi |
|---|---|---|
| `received` | Elchi posilkani **qabul qildi** (HQ / punktga keldi, skanerlandi) | yo'q |
| `on the road` | Posilka **pochta bilan yo'lda** — filial / viloyat punktiga ketmoqda (kuryer qo'lida mijozga ketayotgani **emas**) | yo'q |
| `waiting` | Yetkazish jarayonida (kuryerda / yetkazib bo'lmadi, qayta uriniladi; bekor yoki sotuvdan qaytarilganda ham shu — §6.5.2) | yo'q |
| `waiting_customer` | Kuryer mijozga yetkaza olmadi (javob bermadi / keyinga qoldirdi) — hali terminal emas | yo'q |
| `sold` | **Yetkazildi**, pul yig'ildi | ⚠️ yo'q — orqaga qaytishi mumkin (§6.5.2) |
| `paid` / `partly_paid` | Yetkazildi va hisob-kitob qilindi | ⚠️ yo'q — orqaga qaytishi mumkin (§6.5.2) |
| `cancelled` | Bekor qilindi | ⚠️ yo'q — orqaga qaytishi mumkin (§6.5.2) |
| `cancelled (sent)` | Bekor qilindi va posilka sotuvchiga qaytarish pochtasiga qo'shildi | ✅ ha |
| `returned_to_market` | Sotuvchiga qaytarildi | ✅ ha |
| `closed` | Elchi posilkani yopdi — hamkor posilkasida odatda kelmaydi (pastda) | ⚠️ yo'q — orqaga qaytishi mumkin (§6.5.2) |

`new` (posilka Elchi'da **yaratildi**, hali qabul qilinmagan) — `POST
/partner/shipments` javobidagi `order_status` va `GET /partner/shipments/:id`
da ko'rinadi; webhook sifatida **kelmaydi**.

`closed` — Elchi posilkani yakuniy yopdi. Hamkor posilkasida **odatda
kelmaydi**: tashqi yetkazib beruvchi «qaytdi» desa ham posilka Elchi orqali
sizga qaytadi (§6.5.3). Kelsa — **webhook bilan keladi** (`status:
"closed"`, qo'shimcha maydonsiz), pul maydonlari `null`; yozib qo'ying va
posilka qayerdaligini Elchi operatoridan so'rang. Elchi administratori uni
`waiting` ga qaytarsa, sizga `waiting` keladi (§6.5.2).

Ro'yxatda yo'q statusni **xato deb hisoblamang** — yozib qo'ying va
e'tiborsiz qoldiring. Biz yangi oraliq status qo'shishimiz mumkin.

#### 6.5.2 Orqaga qaytarish — `sold` va `cancelled` yakuniy EMAS

Elchi xodimi xatoni tuzatishda posilkani orqaga qaytarishi mumkin: kuryer
yoki menejer — `sold` / `cancelled` ni, Elchi administratori — `paid` /
`partly_paid` va `closed` ni ham. Har qaytarishda **odatdagi `shipment.status_changed`**
keladi (alohida hodisa turi yo'q). Yangi `status` avvalgisidan "orqaga"
bo'lgani orqaga qaytarish belgisi:

| Avvalgi `status` | Yangi `status` | Ma'nosi |
|---|---|---|
| `sold` / `paid` / `partly_paid` | `cancelled` | Sotuv bekor qilindi — posilka bekor qilingan, sotuvchiga qaytadi |
| `sold` / `paid` / `partly_paid` | `waiting` | Sotuv bekor qilindi — posilka yana yetkazishda |
| `cancelled` | `waiting` | Bekor qilish bekor qilindi — posilka yana yetkazishda |
| `closed` | `waiting` | Yopilish bekor qilindi — posilka yana yetkazishda |
| `closed` | `cancelled` | Yopilish bekor qilindi — posilka bekor, Elchi orqali sotuvchiga qaytadi |

Qaytarish hodisasida:

- `collected_from_customer`, `elchi_fee`, `market_amount` — **`null`**
  (sotuv yo'q). Eski sotuv summalari **kelmaydi**: o'z tomoningizdagi
  sotuv yozuvini (sotuvchiga qarz, Elchi tarifi) bekor qiling.
- `cod_collected` / `market_paid_amount` — `0`.
- `extra_cost` — qaytarishdan **keyingi** qiymat: Elchi qo'shimcha
  xarajatni sotuvchiga qaytargan bo'lsa `0` (avvalgi qiymatdan kamayadi —
  farqni sotuvchiga qaytaring).
- `total_price` — qaytarishdan keyingi narx (qisman sotuv bekor qilinsa
  asl narx tiklanadi).
- Posilka keyin yana sotilishi mumkin — yangi `sold` hodisasi **yangi
  `event_id`** bilan keladi (§6.4: takrorni `status` bo'yicha emas,
  `event_id` bo'yicha ajrating).
- Hodisa yo'qolsa ham `GET /partner/shipments/:id` shu qiymatlarni beradi:
  sotuv holatidan boshqa har holatda pul maydonlari `null`.

#### 6.5.1 Status lug'ati — o'z qiymatlaringiz

Tizimingiz statuslarni boshqa nom yoki raqam bilan yuritsa (masalan `5` =
sotildi), Elchi operatori hamkor sozlamasida **status lug'ati**ni yozadi:
yuqoridagi jadvaldagi har `status` uchun sizning qiymatingiz (1–64 belgi,
har biri boshqalaridan farqli).

- Webhookda **`status` o'zgarmaydi** (Elchi kodi), yoniga
  **`partner_status`** — sizning qiymatingiz qo'shiladi:

  ```json
  { "event": "shipment.status_changed", "status": "sold", "partner_status": "5", "...": "..." }
  ```

- Lug'atda qiymati yozilmagan status uchun `partner_status` **kelmaydi** —
  `status` ga qarang.
- Lug'at sozlanmagan bo'lsa tana avvalgidek, hech narsa o'zgarmaydi.
- `GET /partner/shipments/:id` va `POST /partner/shipments/status`
  javobidagi `status` — hozircha faqat Elchi kodi (lug'at qo'llanmaydi).
- Teskari yo'nalish (sizning qiymatingiz → Elchi statusi) ham shu lug'at
  bilan ishlaydi. Hozirgi Hamkor API'da status qiymatini **qabul
  qiladigan** endpoint yo'q; kelajakda qo'shilsa, sizning qiymatingiz
  ham, Elchi kodi ham qabul qilinadi.

#### 6.5.3 Posilka tashqi yetkazib beruvchi orqali yetkazilganda

Elchi posilkangizni mijozga o'z kuryeri o'rniga **tashqi yetkazib beruvchi**
(kargo kompaniya) orqali yetkazishi mumkin. Siz uchun Hamkor API o'zgarmaydi:
holatlar odatdagi `shipment.status_changed` webhooki bilan keladi,
`GET /partner/shipments/:id` ham aynan shu qiymatlarni beradi.

| Yetkazib beruvchi aytdi | Sizga keladigan `status` | Pul maydonlari |
|---|---|---|
| Yetkazildi | `sold` | son (pastda) |
| Bekor (posilka hali yetkazib beruvchida) | `cancelled` | `null` |
| Qaytdi — posilka Elchi'ga qaytmoqda | `cancelled` → `cancelled (sent)` → Elchi sizga topshirganda `returned_to_market` | `null` |

**Pul (`sold`).** Qoida Elchi kuryeri sotgandagi bilan bir xil:

- `collected_from_customer` — yetkazib beruvchi mijozdan yig'adigan naqd:
  `total_price` minus oldindan to'langan qism (§5.2);
- `elchi_fee` — Elchi tarifi;
- `market_amount` — ularning farqi (to'liq oldindan to'langan posilkada
  manfiy: tarifni sotuvchi Elchi'ga qarz).

**Sotuvchiga to'lov qachon.** Elchi sotuvchiga qarzni (`market_amount`)
yetkazib beruvchi «yetkazildi» degan paytda yozadi — yetkazib beruvchi
naqdni Elchi'ga o'tkazishini **kutmaydi**. Ya'ni bunday posilka Elchi'ning
sotuvchiga **navbatdagi** to'loviga kiradi (ichki kuryer sotgan posilka
bilan bir xil): to'lov posilkalarni eng eskisidan boshlab yopadi — har biri
uchun `paid` / `partly_paid` keladi — va to'lovning o'zi `settlement.payment`
bo'lib keladi (§6.6). Yetkazib beruvchi bilan hisob-kitob Elchi'ning ichki
ishi, bu haqda sizga alohida hodisa kelmaydi.

**Posilka jismonan qayerga qaytadi.** Elchi yetkazib beruvchiga jo'natuvchi
sifatida **Elchi'ning o'z manzilini** beradi (ulanish sozlamasidagi bitta
manzil) — sizning omboringiz yoki sotuvchi manzili unga berilmaydi.
Shuning uchun qaytarilgan posilka avval Elchi'ga keladi
(`cancelled (sent)`), keyin Elchi uni bekor qilingan boshqa posilkalar kabi
qaytaradi (`returned_to_market`). Hamkor posilkasida yetkazib beruvchining
har qanday «qaytdi» xabari shu zanjirga tushadi — `closed` bo'lib qolmaydi.

Yetkazish xizmati (masalan Beepost) uchun `returned_to_market` — posilka
**sizga (omboringizga) topshirildi** degani, so'nggi sotuvchiga
to'g'ridan-to'g'ri emas: posilkani omboringizda skanerlab qabul qiling va
sotuvchiga o'zingiz bering.

**`sold` dan keyin «qaytdi».** Yetkazib beruvchi posilkani «yetkazildi»
degandan keyin «qaytdi» desa, Elchi sotuvni **avtomatik bekor qiladi** va
posilka yuqoridagi zanjir bilan qaytadi: `cancelled` (pul maydonlari `null`)
→ `cancelled (sent)` → `returned_to_market`. Sotuvchiga bu posilka uchun pul
oldin to'langan bo'lsa, summa sotuvchining keyingi to'lovidan ayiriladi
(`settlement.payment` da shunchalik kam keladi).

Ba'zi holatlarda Elchi sotuvni avtomatik bekor qilmaydi — masalan,
yetkazib beruvchi bu posilka pulini Elchi'ga allaqachon topshirgan bo'lsa.
Unda posilka `sold` (yoki `paid` / `partly_paid`) bo'lib qoladi va Elchi
operatori ko'rib chiqadi. Sotuv keyin bekor qilinsa, odatdagi hodisalar
keladi (§6.5.2).

#### 6.5.4 Qisman sotuv va qolgan qism

Kuryer posilkadagi mahsulotlarning **bir qismini** sotishi mumkin (mijoz 3
tadan 2 tasini oldi). Shunda Elchi posilkani ikkiga bo'ladi:

- **sotilgan qism** sizning posilkangizda qoladi (`shipment_id` o'zgarmaydi) —
  unga odatdagi `sold` (yoki `paid` / `partly_paid`) keladi, `total_price` —
  sotilgan qism summasi;
- **qolgan qism** Elchi'da **alohida posilka** bo'ladi (o'z id'si va
  yorlig'i bilan), bekor holatida boshlanadi va odatdagi qaytish zanjiri
  bilan sizga qaytadi.

Barcha qo'shimcha maydonlar **ixtiyoriy va faqat qo'shimcha**: mavjud
maydonlarning nomi va ma'nosi o'zgarmaydi, to'liq sotuvda tana avvalgidek.

**1) Qisman sotuv hodisasi** — `shipment.status_changed`, qo'shimcha maydonlar
bilan. Faqat qisman sotuv paytidagi hodisada keladi (keyingi `paid` /
`partly_paid` da takrorlanmaydi):

| Maydon | Ma'nosi |
|---|---|
| `partial_sale` | `true` — bu sotuv qisman |
| `original_total_price` | Sotuvdan **oldingi** posilka summasi (`= total_price + remaining_total_price`) |
| `sold_items[]` | Sotilgan mahsulotlar: `{ external_product_id, name, quantity }` |
| `remaining_items[]` | Qolgan (qaytadigan) mahsulotlar — ayni shakl |
| `remaining_total_price` | Qolgan qism summasi |
| `remaining_shipment_id` | Qolgan qism posilkasining Elchi id'si; narx tushirib sotuvda `null` |

- `external_product_id` — siz §5.2 da yuborgan id. Yubormagan bo'lsangiz yoki
  Elchi uni aniq bog'lay olmasa — `null`, mahsulotni `name` bo'yicha
  toping.
- **Narx har mahsulot bo'yicha EMAS**, guruh bo'yicha: Hamkor API mahsulot
  narxini qabul qilmaydi, kuryer esa sotilgan qismning umumiy summasini
  kiritadi. Sotilgan qism — `total_price`, qolgani — `remaining_total_price`.
- **Narx tushirib sotuv** (mahsulot soni o'zgarmagan, mijoz arzonroq oldi,
  sotuvchi rozi): `partial_sale: true`, `remaining_items: []`,
  `remaining_total_price: 0`, `remaining_shipment_id: null` — hech narsa
  qaytmaydi, `original_total_price − total_price` — chegirma.
- Pul maydonlari (`collected_from_customer`, `elchi_fee`, `market_amount`)
  faqat **sotilgan qism** bo'yicha (§6.1).

**2) Qolgan qism holati** — yangi hodisa turi `shipment.remainder_status_changed`.
U **sizning** posilkangizga bog'langan (`external_order_id`, `shipment_id` —
asl posilka), qolgan qism esa `remaining_shipment_id` da:

| Maydon | Ma'nosi |
|---|---|
| `external_order_id`, `shipment_id` | Asl posilkangiz (sotilgan qism shu yerda) |
| `remaining_shipment_id` | Qolgan qism posilkasi (Elchi id) |
| `parent_shipment_id` | Qolgan qism **to'g'ridan-to'g'ri** qaysi posilkadan ajralgan (Elchi id): odatda `shipment_id` ga teng; «qolgan qismning qolgan qismi»da — o'sha qolgan qism (pastda). Elchi aniqlay olmasa `null` |
| `status` | Qolgan qism holati — §6.5 jadvalidagi qiymatlar yoki `merged` (pastda) |
| `partner_status` | Status lug'ati bo'lsa (§6.5.1) |
| `total_price` | Qolgan qism summasi |
| `extra_cost`, `cod_collected`, `market_paid_amount`, `collected_from_customer`, `elchi_fee`, `market_amount` | §6.1 dagi qoida bilan; qolgan qism sotilmagan bo'lsa pul maydonlari `null` |
| `remaining_items[]` | Qolgan qism mahsulotlari (`{ external_product_id, name, quantity }`) |
| `remaining_qr_code_token` | Qolgan qism posilkasidagi **Elchi yorlig'i** QR qiymati (`CANCEL-…`) — topshirishda shu skanerlanadi |
| `merged_into_shipment_id` | Faqat `status: "merged"` da (pastda) |

Odatdagi zanjir: `cancelled` (qisman sotuv paytida, kuryerda) →
`cancelled (sent)` (qaytish pochtasida) → `cancelled` (filial / bosh ofis
qabul qildi; takrorlanishi mumkin) → `returned_to_market` (sizga
topshirildi). Elchi xodimi qolgan qismning bekorini qaytarib uni alohida
sotsa — `waiting` → `sold` keladi va pul maydonlari **son** bo'ladi: bu
asl posilka sotuviga **qo'shimcha** sotuv.

**Qolgan qismning qolgan qismi.** Qayta ochilgan qolgan qism ham **qisman**
sotilishi mumkin. Shunda undan yana bir qolgan qism ajraladi va uning
hodisalari ham `shipment.remainder_status_changed` bilan keladi:
`external_order_id` / `shipment_id` — hamon **asl** posilkangiz,
`remaining_shipment_id` — yangi qolgan qism, `parent_shipment_id` — u
ajralgan qolgan qism (`shipment_id` dan farqli). Uni asl posilkaning
emas, `parent_shipment_id` dagi qolgan qismning bo'lagi sifatida yozing —
aks holda asl posilkaning sotilgan mahsuloti noto'g'ri kamayadi. Ajralgan
qolgan qismning o'ziga esa `sold` keladi (`total_price` — uning sotilgan
qismi, `remaining_items` — undagi joriy, ya'ni sotilgan mahsulotlar).

**3) Qisman sotuv orqaga qaytarildi** (§6.5.2). Asl posilkaga odatdagi
`waiting` / `cancelled` keladi — `total_price` asl summaga tiklangan. Qolgan
qism hali kuryer qo'lida bo'lsa, u asl posilkaga **qayta qo'shiladi** va
qolgan qism uchun `shipment.remainder_status_changed` keladi:
`status: "merged"`, `merged_into_shipment_id` — qo'shilgan posilka (odatda
`shipment_id`). Qolgan qism uchun ochgan qaytish yozuvingizni yoping —
mahsulotlar endi asl posilkada. Qolgan qism qaytish pochtasiga solingan
yoki u bilan jo'natilgan bo'lsa (filial yoki bosh ofisda qabul qilingan
bo'lsa ham) u qo'shilmaydi va o'z zanjiri bilan davom etadi; asl
posilkaning `total_price` iga uning summasi qaytmaydi. Qaysi qolgan qism
qo'shilganini faqat `merged` hodisasi bo'yicha aniqlang: pochtaga solingan,
lekin hali jo'natilmagan qolgan qism uchun sizga `cancelled (sent)` hali
kelmagan bo'lishi mumkin.

**4) `GET` bilan so'rash** (§5.3). Hodisa yetkazilmasa ham solishtiruvchingiz
qolgan qismni ko'radi: `GET /partner/shipments/:id` va
`POST /partner/shipments/status` da **asl posilka** javobiga qo'shimcha
maydonlar keladi. Ular posilkaning **hozirgi** holatini beradi (hodisa
paytidagi emas):

| Maydon | Qachon | Ma'nosi |
|---|---|---|
| `remainders[]` | **Har doim** (posilka holati qanday bo'lmasin); tirik qolgan qism yo'q bo'lsa `[]`. Faqat o'qishda xato bo'lsa maydon yo'q | Har qolgan qism — `shipment.remainder_status_changed` tanasi kabi: `remaining_shipment_id`, `parent_shipment_id`, `status`, pul maydonlari, `total_price`, `extra_cost`, `remaining_items[]`, `remaining_qr_code_token` |
| `partial_sale`, `original_total_price`, `sold_items[]`, `remaining_items[]`, `remaining_total_price`, `remaining_shipment_id` | Posilka `sold` / `paid` / `partly_paid` va qisman sotilgan bo'lsa | 1-banddagi ma'no, joriy holat bo'yicha |

- `remainders[]` da **qolgan qismning qolgan qismi** ham bor (qolgan qism
  o'zi qisman sotilsa) — webhook ham ularni asl posilkangizga bog'laydi.
  Tartib — ajralish vaqti bo'yicha, ko'pi bilan 50 ta.
- Bir necha qolgan qism bo'lsa, `remaining_items[]` va
  `remaining_total_price` — **barchasi** bo'yicha,
  `remaining_shipment_id` — eng so'nggi ajralgani. Odatdagi holatda (bitta
  qolgan qism) qiymatlar sotuv hodisasidagi bilan bir xil.
- Joriy sotuv **narx tushirib sotuv** bo'lsa (mahsulot soni o'zgarmagan),
  `remaining_shipment_id` — `null`, sotuv hodisasidagi kabi: bu sotuv
  qolgan qism ochmagan. Avvalgi sotuvdan qolgan qism hali qaytayotgan
  bo'lsa, u `remainders[]` da (va `remaining_items[]` /
  `remaining_total_price` da) qoladi.
- Qisman sotuv orqaga qaytarilib (3-band), qolgan qism asl posilkaga
  **qayta qo'shilsa** (`merged`), u `remainders[]` dan chiqadi —
  mahsulotlari endi asl posilkada.
- Qisman sotilmagan posilkada faqat `remainders: []` qo'shiladi.
- `remainders: []` va maydon **yo'qligi** — har xil narsa:
  - `[]` — Elchi'da hozir alohida yurgan qolgan qism yo'q: posilka qisman
    sotilmagan yoki qolgan qismlar asl posilkaga qayta qo'shilgan. Sizda
    ochiq qolgan qism bo'lsa-yu, u bu ro'yxatda yo'q bo'lsa — uni
    `merged` hodisasi bo'yicha yoping (hodisa kelmagan bo'lsa, qo'lda
    tekshiring).
  - maydon yo'q — Elchi qolgan qism ma'lumotini vaqtincha o'qiy olmadi;
    javob baribir qaytadi, faqat bu qo'shimcha maydonlarsiz. Bu holatda
    qolgan qismlar haqida xulosa chiqarmang — keyingi so'rovda ular keladi.
- ⚠️ `remaining_shipment_id` ning **o'zi** bilan so'rash hamon `404` /
  `not_found`. Bu ataylab: uning holatini (`cancelled`) asl posilka
  id'lari bilan qaytarsak, solishtiruvchi uni **sotilgan** asl posilkaga
  yozib yuborardi. Qolgan qismni asl posilka orqali so'rang.

**Tartib va takror.** Elchi avval sotuv, keyin qolgan qism hodisasini
navbatga qo'yadi, lekin qayta urinishlar sababli ular **teskari tartibda**
kelishi mumkin. Qolgan qismni `external_order_id` + `remaining_shipment_id`
bo'yicha yozing; takrorni `event_id` bo'yicha ajrating (§6.4).

Misollar (`external_order_id` qisqartirilgan):

```jsonc
// To'liq sotuv — o'zgarishsiz (yangi maydon yo'q)
{ "event": "shipment.status_changed", "event_id": "…", "external_order_id": "ORD-1",
  "shipment_id": "558", "status": "sold", "cod_collected": 0, "market_paid_amount": 0,
  "collected_from_customer": 450000, "elchi_fee": 25000, "market_amount": 425000,
  "total_price": 450000, "extra_cost": 0, "occurred_at": "2026-12-11T09:30:01.235Z" }

// Qisman sotuv: 3 dan 2 tasi sotildi, 1 tasi №561 bo'lib qaytadi
{ "event": "shipment.status_changed", "event_id": "…", "external_order_id": "ORD-1",
  "shipment_id": "558", "status": "sold", "cod_collected": 0, "market_paid_amount": 0,
  "collected_from_customer": 300000, "elchi_fee": 25000, "market_amount": 275000,
  "total_price": 300000, "extra_cost": 0,
  "partial_sale": true, "original_total_price": 450000,
  "sold_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 2 } ],
  "remaining_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 1 } ],
  "remaining_total_price": 150000, "remaining_shipment_id": "561",
  "occurred_at": "2026-12-11T09:30:01.235Z" }

// Qolgan qism: bekor (kuryerda) → … → sizga topshirildi
{ "event": "shipment.remainder_status_changed", "event_id": "…", "external_order_id": "ORD-1",
  "shipment_id": "558", "remaining_shipment_id": "561", "parent_shipment_id": "558", "status": "cancelled",
  "cod_collected": 0, "market_paid_amount": 0,
  "collected_from_customer": null, "elchi_fee": null, "market_amount": null,
  "total_price": 150000, "extra_cost": 0,
  "remaining_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 1 } ],
  "remaining_qr_code_token": "CANCEL-1765445401235-k3j9x2",
  "occurred_at": "2026-12-11T09:30:01.512Z" }
// … keyin ayni shaklda "status": "cancelled (sent)", "cancelled", "returned_to_market"

// Qisman sotuv qaytarildi — qolgan qism asl posilkaga qo'shildi
{ "event": "shipment.remainder_status_changed", "event_id": "…", "external_order_id": "ORD-1",
  "shipment_id": "558", "remaining_shipment_id": "561", "parent_shipment_id": "558", "status": "merged",
  "cod_collected": 0, "market_paid_amount": 0,
  "collected_from_customer": null, "elchi_fee": null, "market_amount": null,
  "total_price": 150000, "extra_cost": 0,
  "remaining_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 1 } ],
  "remaining_qr_code_token": "CANCEL-1765445401235-k3j9x2",
  "merged_into_shipment_id": "558", "occurred_at": "2026-12-11T10:05:44.010Z" }

// GET /partner/shipments/558 — qisman sotilgan, qolgan qism qaytish pochtasida
{ "shipment_id": "558", "external_order_id": "ORD-1", "status": "sold",
  "cod_amount": 275000, "cod_collected": 0,
  "collected_from_customer": 300000, "elchi_fee": 25000, "market_amount": 275000,
  "total_price": 300000, "extra_cost": 0, "tracking": "c0ae6c9e2b92c13cc05f5b2b",
  "partial_sale": true, "original_total_price": 450000,
  "sold_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 2 } ],
  "remaining_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 1 } ],
  "remaining_total_price": 150000, "remaining_shipment_id": "561",
  "remainders": [
    { "remaining_shipment_id": "561", "parent_shipment_id": "558", "status": "cancelled (sent)",
      "cod_collected": 0, "market_paid_amount": 0,
      "collected_from_customer": null, "elchi_fee": null, "market_amount": null,
      "total_price": 150000, "extra_cost": 0,
      "remaining_items": [ { "external_product_id": "SKU-8891", "name": "Simsiz quloqchin", "quantity": 1 } ],
      "remaining_qr_code_token": "CANCEL-1765445401235-k3j9x2" } ] }
```

### 6.6 `settlement.payment` — sotuvchiga to'lov

Elchi sizning sotuvchingizga (market) pul to'laganda yuboriladi. Imzo, qayta
urinish va `event_id` qoidalari — yuqoridagidek.

```json
{
  "event": "settlement.payment",
  "event_id": "5b0e7d0a-2f7f-4c43-9a4a-2a8d6c1f8e11",
  "payment_id": "8812",
  "amount": 1250000,
  "paid_at": 1789203601000,
  "market_id": "121",
  "occurred_at": "2026-09-12T09:40:01.000Z",
  "note": null
}
```

| Maydon | Izoh |
|---|---|
| `payment_id` | To'lovning barqaror id'si — **daftaringizda takror kaliti** (bir to'lov ikki marta kelsa ham bir marta yozing) |
| `amount` | To'langan summa (so'm, > 0) |
| `paid_at` | To'lov vaqti, epoch **millisekund** |
| `occurred_at` | O'sha vaqt ISO formatda |
| `market_id` | `elchi_market_id` (§5.1) |
| `note` | Izoh yoki `null` |

Faqat sizga **faol bog'langan** marketlar bo'yicha keladi.

### 6.7 Sandbox — sinov manzili

Operator qo'shimcha **`sandbox_webhook_url`** qo'yishi mumkin. Unda har bir
hodisaning **nusxasi** o'sha manzilga ham boradi:

- yukda `"sandbox": true`;
- sarlavhada `X-Elchi-Sandbox: 1`.

Bu prodakshn qabul qiluvchisiga tegmasdan haqiqiy hodisalar oqimini
kuzatish uchun. Sandbox xatosi **asosiy yetkazishga ta'sir qilmaydi** va
qayta urinilmaydi.

### 6.8 Ulanishni sinash

Operator admin panelidan **sinov hodisasi** yubora oladi — haqiqiy buyurtma
kutmasdan:

```json
{
  "event": "webhook.test",
  "event_id": "...",
  "test": true,
  "message": "Elchi sinov webhooki — buyurtmaga ta'sir qilmaydi",
  "occurred_at": "2026-09-12T09:00:00.000Z"
}
```

Sizning tomoningiz shu hodisani **imzo tekshiruvidan o'tkazib**, 2xx
qaytarishi kerak. `event === 'webhook.test'` bo'lsa buyurtma bilan hech
narsa qilmang.

---

## 7. Ulanish tartibi (checklist)

- [ ] Operatordan **API kalit** oling, `GET /partner/ping` bilan tekshiring
- [ ] `regions` va `districts` ni olib **keshlang**, tumanlarni **SOATO
      bo'yicha** moslang
- [ ] Har sotuvchi uchun `POST /partner/markets`, `elchi_market_id` ni saqlang
      (sotuvchi Elchi'da allaqachon market bo'lsa — avval operator bog'laydi, §5.1)
- [ ] Webhook endpointini yozing: **xom tana** + **imzo tekshiruvi** +
      **`event_id` bo'yicha takror himoyasi** + tez 2xx
- [ ] Operatorga `webhook_url` bering; `webhook_secret` ni operatordan
      oling (yoki o'zingiznikini oldindan bering, §6)
- [ ] Statuslaringiz boshqa nom/raqam bilan bo'lsa — operatorga status
      lug'atini bering (§6.5.1)
- [ ] Operator **sinov hodisasini** yuborsin — 2xx kelishini tasdiqlang
- [ ] Sinov buyurtmasini `POST /partner/shipments` bilan yuboring
- [ ] Statusni webhook orqali olganingizni tekshiring
- [ ] Pul maydonlarini o'z daftaringiz bilan solishtirib ko'ring (§5.3)
- [ ] `429` va `5xx` uchun backoff bilan qayta urinish yozing (sizning
      so'rovlaringiz uchun)
- [ ] Webhookda vaqtinchalik muammoda `4xx` emas, `409`/`423`/`429` yoki
      `5xx` qaytaring — boshqa `4xx` qayta urinilmaydi (§6.3)
- [ ] `trace_id` ni loglaringizda saqlang

---

## 8. Tez-tez uchraydigan xatolar

| Alomat | Sabab |
|---|---|
| Webhookda `401 invalid signature` | JSON parse qilib qayta serializatsiya qilingan — **xom tana** kerak |
| Bitta sotuv ikki marta hisoblandi | `event_id` bo'yicha takror himoyasi yo'q |
| `403 IP ruxsat etilmagan` | Operator IP ro'yxatini qo'ygan, sizning chiquvchi IP'ingiz unda yo'q |
| Posilka dublikat bo'ldi | Timeoutdan keyin **boshqa** `external_order_id` bilan yuborilgan |
| Pul summasi mos kelmaydi | `cod_amount` va `subtotal` teng yuborilmagan (§5.2) |
| Tuman topilmadi | Nom bo'yicha moslangan — **SOATO** bo'yicha moslash kerak |
| `data` `undefined` chiqdi | Javob qobig'i `{statusCode, message, data}` — `body.data` ni o'qing |
| Katalogda mahsulot dublikati | `external_product_id` yuborilmagan |

---

## 9. Yordam

Muammo bo'lsa quyidagilarni bering:

- `trace_id` (xato javobidan)
- `external_order_id` yoki `shipment_id`
- so'rov vaqti (UTC)
- `event_id` (webhook muammosi bo'lsa)

Bu ma'lumot bilan biz loglardan aniq so'rovni topamiz.
