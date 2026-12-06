# Elchi Pochta — tashqi sayt integratsiyasi

**Internet-do'kon dasturchilari uchun** · Versiya 1 · 2026-12-03

> Bu hujjat Elchi Pochta orqali posilka yuboradigan internet-do'kon (sayt) dasturchisi uchun.
> Elchi bilan ishlash uchun saytingiz **3 ta yo'l (endpoint)** tayyorlashi kerak.
> Beepost (Post Control System) ga ulangan bo'lsangiz, **hech narsani o'zgartirish shart emas**: yo'llar,
> maydonlar va status qiymatlari bir xil. Bizga faqat kalit yoki login berasiz.

---

## 1. Umumiy sxema

```
┌──────────────────────┐                      ┌──────────────────────┐
│     ELCHI POCHTA     │                      │     SIZNING SAYT     │
│                      │                      │                      │
│  1. Kirish ──────────────────────────────▶  │  /auth/token         │
│                      │  ◀────────────────── │  (token qaytaradi)   │
│                      │                      │                      │
│  2. QR bo'yicha ─────────────────────────▶  │  /qrorder/find       │
│     buyurtma         │  ◀────────────────── │  (buyurtma)          │
│                      │                      │                      │
│  3. Status ──────────────────────────────▶  │  /orderstatus/update │
│                      │  ◀────────────────── │  (natija)            │
└──────────────────────┘                      └──────────────────────┘
```

Ish tartibi:

1. Siz posilkaga QR kod yopishtirasiz va uni Elchi'ga topshirasiz.
2. Elchi operatori QR'ni skanerlaydi. Elchi `qrorder/find` orqali buyurtmani sizdan oladi va qabul qiladi.
3. Posilka holati o'zgarganda (sotildi, bekor, qaytarildi, kutilmoqda) Elchi sizga avtomatik xabar beradi.

---

## 2. Kirish (autentifikatsiya)

Ikki usuldan birini tanlang.

### A. Login orqali (tavsiya etiladi)

```
POST {api_url}/auth/token
Content-Type: application/json

{ "username": "elchi", "password": "kelishilgan_parol" }
```

Javob:

```json
{ "access_token": "eyJhbGciOiJIUzI1NiIs...", "token_type": "Bearer", "expires_in": 3600 }
```

- Token maydoni `access_token` yoki `token` bo'lishi mumkin (`data.` ichida ham).
- Elchi tokenni keyingi so'rovlarda `Authorization: Bearer {token}` sarlavhasida yuboradi.
- Token muddati tugasa yoki 401 qaytarsangiz, Elchi yangi token oladi va so'rovni qaytaradi.
- Login yo'li boshqacha bo'lsa (masalan `/auth/login`), bizga ayting.

### B. Doimiy kalit

Login tizimi bo'lmasa, bizga doimiy kalit bering. Elchi uni har so'rovda `Authorization: Bearer {kalit}`
sifatida yuboradi.

---

## 3. QR bo'yicha buyurtma

```
POST {api_url}/qrorder/find
Authorization: Bearer {token}
Content-Type: application/json

{ "qr_code": "1737123456789123" }
```

Javob — bitta buyurtma, buyurtmalar massivi yoki `{ success, msg, data }` qobig'i. Uchalasi ham qabul qilinadi:

```json
{
  "success": true,
  "msg": "Buyurtma topildi",
  "data": {
    "id": 12345,
    "qrCode": "1737123456789123",
    "full_name": "Alisher Navoiy",
    "phone": "998901234567",
    "additional_phone": "998909876543",
    "region": 1726,
    "district": 1726266,
    "address": "Chilonzor 10-kvartal, 5-uy",
    "comment": "Qo'ng'iroq qiling",
    "total_price": 250000,
    "delivery_price": 0,
    "total_count": 2,
    "items": "Futbolka x 2 = 200 000 so'm, Shapka x 1 = 50 000 so'm",
    "created_at": "2026-12-03 14:30:00"
  }
}
```

### Maydonlar

| # | Maydon | Turi | Majburiy | Tavsif |
|---|---|---|---|---|
| 1 | `id` | son yoki satr | **Ha** | Buyurtmaning sizdagi ID si. Status shu raqam bilan qaytadi |
| 2 | `qrCode` | satr | Yo'q | Posilkadagi QR. Bo'lmasa skanerlangan QR olinadi |
| 3 | `full_name` | satr | Yo'q | Mijoz ismi |
| 4 | `phone` | satr | **Ha** | Mijoz telefoni (`998901234567` yoki `+998 90 123 45 67`) |
| 5 | `additional_phone` | satr | Yo'q | Qo'shimcha telefon |
| 6 | `region` | son | Yo'q | Viloyat SOATO kodi |
| 7 | `district` | son | **Ha** | Tuman SOATO kodi |
| 8 | `address` | satr | Yo'q | To'liq manzil |
| 9 | `comment` | satr | Yo'q | Izoh |
| 10 | `total_price` | son | **Ha** | Mijozdan olinadigan summa, so'mda |
| 11 | `delivery_price` | son | Yo'q | Yetkazish narxi, so'mda (bo'lsa `total_price` ga qo'shiladi) |
| 12 | `total_count` | son | Yo'q | Mahsulotlar soni |
| 13 | `items` | satr yoki massiv | Yo'q | Mahsulotlar: `"Nomi x 2 = 250 000 so'm"` yoki `[{ "name", "quantity", "price" }]` |
| 14 | `created_at` | satr | Yo'q | Buyurtma sanasi |

Topilmasa: HTTP 404 yoki `{ "success": false, "msg": "Buyurtma topilmadi" }`.

> **Maydon nomlari boshqacha bo'lsa** (masalan `phone` o'rniga `client.mobile`), yozish shart emas: bizga
> ro'yxatini bering, Elchi'da moslab qo'yamiz. Ichma-ich maydonlar nuqta bilan yoziladi: `client.mobile`.

> **Tuman kodi topilmasa**, buyurtma darhol yaratilmaydi: operator qabul qilishdan oldin tumanni o'zi tanlaydi.
> To'g'ri yetkazish uchun SOATO kodlarini yuboring.

---

## 4. Statusni yangilash

Posilka holati o'zgarganda Elchi sizga avtomatik so'rov yuboradi.

| Bizdagi hodisa | Qachon | Standart qiymat |
|---|---|---|
| **Sotildi** | Kuryer posilkani topshirdi (to'liq yoki qisman) | `completed` |
| **Bekor qilindi** | Kuryer bekor qildi. Bir buyurtma uchun bir marta | `cancelled` |
| **Qaytarildi** | Sotilgan yoki bekor qilingan posilka xato tuzatilib, qayta kutishga qaytdi | `returned` |
| **Kutilmoqda** | Posilka kuryerga berildi yoki mijoz javob bermadi | `pending` |

> Sizda boshqa qiymatlar bo'lsa — so'z (`delivered`) yoki raqam (`12`) — bizga ro'yxatini bering, Elchi'da
> har bir hodisaga sizning qiymatingizni qo'yamiz. Biror hodisa kerak bo'lmasa, uni o'chirib qo'yamiz.

Ikki variantdan biri.

### A. Courier API varianti (ko'p saytlar shu bilan ishlaydi)

```
POST {api_url}/orderstatus/update
Authorization: Bearer {token}
Content-Type: application/json

{ "order_id": 12345, "status": "completed" }
```

### B. Yo'lda ID varianti

```
PUT {api_url}/orders/12345/status
Authorization: Bearer {token}
Content-Type: application/json

{ "status": "completed" }
```

`PUT` o'rniga `PATCH` yoki `POST` ham bo'lishi mumkin. Maydon nomlari (`order_id`, `status`) boshqacha bo'lsa,
moslab qo'yamiz. Raqamli ID va raqamli status son bo'lib ketadi (`12345`, `12`).

### Javob

- **Qabul qilindi:** HTTP 2xx. Masalan: `{ "success": true, "msg": "Holat o'zgartirildi" }`.
- **Rad etildi:** HTTP 4xx yoki 5xx, **yoki** HTTP 200 bilan `{ "success": false, "msg": "sabab" }`. Sabab
  (`msg` yoki `message`) bizning operatorga ko'rsatiladi.

### Qayta urinish

| Urinish | Qachon |
|---|---|
| 1 | Darhol |
| 2 | 1 daqiqadan keyin |
| 3 | 5 daqiqadan keyin |
| 4 | 15 daqiqadan keyin |

4 urinishdan keyin ham yetmasa, status «yetmadi» bo'lib qoladi va operatorimizga xabar boradi. Operator uni keyin
bir tugma bilan qayta yuboradi. Agar bir buyurtmaning yangi holati yetib borgan bo'lsa, eski holat qayta
yuborilmaydi.

### Eski buyurtmalar

Status yuborish ulanishdan keyinroq yoqilgan bo'lsa, undan oldin sotilgan yoki bekor qilingan buyurtmalar
haqida sizga hech narsa bormagan bo'ladi. Operatorimiz ularni bir tugma bilan yuborishi mumkin:

- har buyurtmaga **bitta** so'rov — yakuniy holati: **Sotildi** (`completed`; marketga pul o'tkazilgan
  buyurtma ham shu) yoki **Bekor qilindi** (`cancelled`);
- so'rov formati, qiymatlar va qayta urinishlar — yuqoridagi bilan bir xil;
- siz bilan kelishib o'chirilgan hodisa (masalan bekor) yuborilmaydi;
- avval sizga yuborilgan (yoki yuborishga urinilgan) buyurtma bu tugma bilan qayta yuborilmaydi.

So'rovlar navbat bilan, partiya-partiya (har 30 soniyada) ketadi — bir martada yuzlab so'rov kelishi mumkin.

---

## 5. Texnik talablar

| # | Talab | Tushuntirish |
|---|---|---|
| 1 | HTTPS | Barcha yo'llar HTTPS orqali |
| 2 | JSON | So'rov va javob JSON, UTF-8 |
| 3 | Bearer token | `Authorization: Bearer {token}` sarlavhasini qabul qilish |
| 4 | Javob vaqti | QR so'roviga 15 soniya, status so'roviga 30 soniya ichida javob |
| 5 | SOATO | Viloyat va tuman kodlari SOATO bo'yicha |
| 6 | Takror xavfsiz | Bir xil statusni ikki marta olsangiz ham xato bo'lmasin |

---

## 6. Ulashdan oldin tekshirish ro'yxati

1. `POST /auth/token` to'g'ri login bilan token, noto'g'risi bilan 401 qaytaradi.
2. `POST /qrorder/find` haqiqiy QR bilan buyurtmani qaytaradi: `id`, `phone`, `district`, `total_price` bor.
3. Noma'lum QR uchun 404 yoki `success: false` qaytadi.
4. `district` — SOATO tuman kodi (7 xonali), viloyat kodi emas.
5. `total_price` — mijozdan olinadigan haqiqiy summa (onlayn to'langan bo'lsa, ayirilgan).
6. Status yo'li `completed` (yoki sizning qiymatingiz) bilan buyurtmani yangilaydi va 2xx qaytaradi.
7. Noto'g'ri status qiymati uchun 400 yoki `success: false` va tushunarli `msg` qaytadi.
8. Elchi qaysi IP'dan murojaat qilishini so'rang, kerak bo'lsa ruxsat bering.

Elchi operatori ulashda uchala yo'lni ham haqiqiy so'rov bilan sinaydi va natijani sizga aytadi.

---

## 7. Bizga nima berasiz

| # | Nima |
|---|---|
| 1 | API manzili (masalan `https://api.sizningsayt.uz`) |
| 2 | Login va parol (yoki doimiy kalit) |
| 3 | Status qiymatlaringiz ro'yxati (standartdan farq qilsa) |
| 4 | Maydon nomlari ro'yxati (standartdan farq qilsa) |
| 5 | Sinov uchun bitta haqiqiy QR kod |

---

## 8. To'liq misol

```
1. KIRISH
   POST https://api.sizningsayt.uz/auth/token
   { "username": "elchi", "password": "••••" }
   → { "access_token": "eyJhbG...", "expires_in": 3600 }

2. QR BO'YICHA BUYURTMA
   POST https://api.sizningsayt.uz/qrorder/find
   Authorization: Bearer eyJhbG...
   { "qr_code": "1737123456789123" }
   → { "success": true, "data": { "id": 12345, "phone": "998901234567", "district": 1726266, "total_price": 250000, ... } }

3. STATUS (posilka sotilganda)
   POST https://api.sizningsayt.uz/orderstatus/update
   Authorization: Bearer eyJhbG...
   { "order_id": 12345, "status": "completed" }
   → { "success": true }
```

---

## Aloqa

Savol, maydon yoki status nomlarini moslash va sinov uchun Elchi Pochta integratsiya bo'limiga murojaat qiling.
Biz sizning formatingizga moslasha olamiz: yuqoridagi 3 ta yo'lni tayyorlashingiz kifoya.
