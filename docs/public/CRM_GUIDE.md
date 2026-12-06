# Elchi Pochta — CRM ulash (amoCRM / Kommo, Bitrix24)

**Elchi xodimlari va do'kon uchun** · Versiya 1 · 2026-12-06

> Do'kon buyurtmalarini CRM'da (amoCRM, Kommo yoki Bitrix24) yuritsa, bitim kerakli
> bosqichga yetganda Elchi'da buyurtma **o'zi yaratiladi**. Yetkazish natijasi
> (sotildi, bekor, qaytarildi, kutilmoqda) bitimga **o'zi qaytadi**: bitim
> tanlangan bosqichga o'tadi va izoh yoziladi. Dasturchi shart emas.

---

## 1. Umumiy sxema

```
┌──────────────────────┐                         ┌──────────────────────┐
│      DO'KON CRM      │                         │     ELCHI POCHTA     │
│                      │                         │                      │
│  Bitim «Yetkazishga  │  1. xabar (webhook) ──▶ │  maxfiy havola       │
│  tayyor» bosqichiga  │                         │                      │
│  o'tdi               │  ◀── 2. bitimni o'qish ─│  (CRM API orqali)    │
│                      │                         │  3. buyurtma yaratadi│
│                      │                         │                      │
│  Bitim «Yetkazildi»  │  ◀── 4. natija ──────── │  sotildi / bekor /   │
│  bosqichiga o'tadi,  │      (bosqich + izoh)   │  qaytarildi /        │
│  izoh yoziladi       │                         │  kutilmoqda          │
└──────────────────────┘                         └──────────────────────┘
```

1. Menejer bitimni CRM'da tanlangan bosqichga (masalan «Yetkazishga tayyor») o'tkazadi.
2. CRM Elchi'ga xabar yuboradi. Elchi bitimni CRM'ning o'zidan o'qiydi: mijoz ismi,
   telefon, manzil, tuman, summa, mahsulotlar.
3. Hammasi to'g'ri bo'lsa — Elchi'da buyurtma yaratiladi (do'kon marketi nomidan).
   **Bitta bitimdan faqat bitta buyurtma**: bitim bu bosqichga qayta qaytsa ham.
4. Kuryer topshirsa, bekor bo'lsa, qayta yetkazishga qaytsa yoki mijoz kutilayotgan
   bo'lsa — bitim siz tanlagan bosqichga o'tadi va izoh yoziladi, masalan:
   «Elchi #58420: sotildi, 250 000 so'm». **«To'landi» CRM'ga yuborilmaydi.**

---

## 2. Do'kon nima beradi

### 2.1. amoCRM / Kommo — uzoq muddatli kalit

1. amoCRM'ga **administrator** sifatida kiring.
2. **Sozlamalar → Integratsiyalar** (Настройки → Интеграции) → o'ng yuqorida
   **«Integratsiya yaratish»** (Создать интеграцию) → **«Shaxsiy integratsiya»**
   (внешняя / private).
3. Ruxsatlar: **hamma ruxsatlar** (bitimlar, kontaktlar, kataloglar, izohlar, webhooklar)
   yoqilgan bo'lsin. Nomi: «Elchi Pochta».
4. Saqlang → integratsiya oynasida **«Kalitlar va kirish»** (Ключи и доступы) →
   **«Uzoq muddatli kalit yaratish»** (Сгенерировать долгосрочный токен), muddati —
   eng uzoq (masalan 5 yil).
5. Elchi xodimiga ikkita narsa bering:
   - amoCRM manzili: `mebelsavdo.amocrm.ru` (Kommo — `….kommo.com`);
   - uzoq muddatli kalit (uzun matn, `eyJ…` bilan boshlanadi).

> Kalitni faqat Elchi xodimiga, yopiq kanal orqali bering. Elchi uni shifrlab
> saqlaydi va hech qayerda ko'rsatmaydi. Kalit muddati tugasa yoki o'chirilsa,
> Elchi'dagi «Ulanishni sinash» xato beradi — yangisini yarating.

### 2.2. Bitrix24 — kiruvchi webhook havolasi

1. Bitrix24'ga **administrator** sifatida kiring.
2. **Dasturchilar uchun** (Разработчикам) → **Boshqa** (Другое) →
   **«Kiruvchi webhook»** (Входящий вебхук).
3. Ruxsatlar (Настройка прав): **CRM (`crm`)** — majburiy. Boshqasi shart emas.
4. Saqlang va **havolani** nusxalang:
   `https://firma.bitrix24.uz/rest/1/abc123def456/` — shu havolani Elchi xodimiga bering.

> Havolaning o'zi kalit hisoblanadi. Uni faqat Elchi xodimiga bering.

---

## 3. Elchi xodimi: ulash ustasi (Integratsiyalar → CRM → «CRM ulash»)

| Qadam | Nima qilinadi |
|---|---|
| **1. Kirish** | amoCRM: manzil va kalit. Bitrix24: havola. «Davom etish»dan oldin Elchi CRM'ga ulanib ko'radi va voronkalar sonini ko'rsatadi. |
| **2. Voronka** | Voronka (Bitrix24'da — yo'nalish) va **buyurtma yaratiladigan bosqich** ro'yxatdan tanlanadi. Oldingi bosqichlarga qaralmaydi. |
| **3. Maydonlar** | Mijoz ismi, telefon, manzil, tuman, summa, mahsulotlar CRM'ning qaysi maydonida — ro'yxatdan tanlanadi (Elchi taxmin qilib to'ldiradi). Tuman ro'yxat maydoni bo'lsa, qiymatlari Elchi tumanlariga **bir marta** moslanadi. «Oxirgi bitimda sinab ko'rish» — qanday buyurtma chiqishini ko'rsatadi, **buyurtma yaratilmaydi**. |
| **4. Natija va market** | Market (buyurtmalar shu nomdan), har natija uchun CRM bosqichi yoki «o'zgartirmaslik», bitimga izoh yozish. «Yakunlash» — amoCRM'da webhook avtomatik o'rnatiladi. |

### 3.1. Bitrix24: chiquvchi webhookni qo'lda qo'yish

Bitrix24 bu sozlamani API orqali qilishga ruxsat bermaydi. «Yakunlash»dan keyin Elchi
**maxfiy manzil** ko'rsatadi:

1. Bitrix24 → **Dasturchilar uchun → Boshqa → «Chiquvchi webhook»** (Исходящий вебхук).
2. **«Обработчик»** maydoniga Elchi bergan manzilni qo'ying
   (`https://…/webhooks/crm/<ulanish>/<maxfiy kalit>`).
3. Hodisalar: **ONCRMDEALADD** (bitim yaratildi) va **ONCRMDEALUPDATE** (bitim yangilandi).
4. Saqlang. Bitrix24 **«Токен приложения»** (application_token) ko'rsatadi — uni Elchi
   sozlamasiga kiriting. Shundan keyin boshqa portaldan yoki boshqa tokendan kelgan xabar
   qabul qilinmaydi.

Birinchi to'g'ri xabar kelganda CRM sahifasida «Webhook ulangan» belgisi yonadi.

---

## 4. Elchi bitim bilan nima qiladi

| Holat | Natija |
|---|---|
| Bitim boshqa voronkada | E'tiborsiz (yozilmaydi). |
| Bitim tanlangan bosqichda emas | E'tiborsiz («boshqa bosqich»). |
| Telefon bo'sh yoki noto'g'ri | **Buyurtma yaratilmaydi** — «Buyurtma bo'lmagan bitimlar» ro'yxatida. |
| Tuman bo'sh / Elchi'da moslanmagan | **Yaratilmaydi**. «Moslashtirish» — tumanni bir marta tanlang, bitim qayta ishlanadi. |
| Summa bo'sh yoki 0 | **Yaratilmaydi**. |
| Bu bitimdan buyurtma bor | Takror yaratilmaydi. |
| CRM vaqtincha javob bermadi / bugungi qabul yopilgan | Ro'yxatda; Elchi o'zi qayta urinadi (15 daqiqadan 6 soatgacha oraliq, 8 martagacha). |
| Hammasi to'g'ri | **Buyurtma yaratiladi** (holati «Yangi», posilka kelganda skanerlanadi). |

**Tuman qanday aniqlanadi:** (1) siz moslagan qiymat; (2) SOATO kodi; (3) tuman nomi
Elchi'dagi bilan **aniq** mos kelsa (lotin/kirill, «tumani» qo'shimchasi farqi hisobga
olinmaydi). Ikki viloyatda bir xil nomli tuman bo'lsa — viloyat maydoni bilan ajratiladi.
Taxminiy moslik buyurtmada **ishlatilmaydi**: aniqlanmasa — buyurtma yaratilmaydi va
siz tanlaysiz.

**Natija bitimga:** sotildi, bekor (bir marta), qaytarildi, kutilmoqda — saytlardagi
4 ta status bilan bir xil. «O'zgartirmaslik» tanlangan va izoh o'chiq bo'lsa — hech narsa
yuborilmaydi. CRM xato bersa Elchi 1, 5, 15 daqiqadan keyin qayta urinadi.

---

## 5. Xavfsizlik

- Kalit va havola shifrlangan holda saqlanadi, javoblarda ko'rinmaydi.
- CRM xabarlari faqat **maxfiy havola** orqali qabul qilinadi (amoCRM xabarlari imzosiz).
  Bitrix24'da qo'shimcha `application_token` va portal nomi tekshiriladi, amoCRM'da —
  akkaunt (subdomen).
- Kalit sizib chiqqan deb o'ylasangiz: CRM'da kalitni / webhookni o'chiring, yangisini
  yarating va Elchi'da yangilang. Maxfiy havolani almashtirish — sozlamada
  «havolani yangilash» (keyin amoCRM webhookini qayta o'rnating, Bitrix24'da manzilni
  almashtiring).

---

## 6. Boshqa CRM (dasturchi uchun)

amoCRM / Bitrix24 bo'lmagan CRM uchun eski umumiy yo'l o'zgarmagan:
`POST /webhooks/<ulanish>` (HMAC imzo majburiy, faqat JSON) va `inbound_order_config`
(voronka, bosqich, JSON yo'llar) — Integratsiyalar → CRM → «Boshqa CRM».
