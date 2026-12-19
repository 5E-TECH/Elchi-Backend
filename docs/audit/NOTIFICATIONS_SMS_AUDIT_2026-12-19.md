# Bildirishnoma va SMS tekshiruvi — 2026-12-19

Ega talabi: yangi funksiyadan («javob bermadi» bekoridan keyin mijozga SMS) oldin
bildirishnoma va SMS qismi to'liq tuzatilsin. Tekshiruv `dev` @3dacb5cd (BE) va
@92b8ef50 (FE) da kod o'qish, staging'da superadmin UI va prod'ni faqat o'qish
orqali qilindi.

Holat ustuni: **PR-1** — shu hujjat bilan kelgan backend PR; **reja** — keyingi
PR'lar (pastdagi tartib).

## Prod holati (faqat o'qildi, 30 kun)

- SMS: `SMS_ENABLED=true`, Eskiz, `SMS_DAILY_CAP=10`, lekin `sms_provider_accounts`
  bo'sh va `sms_outbox` da 0 yozuv — prod'da hech qachon SMS ketmagan.
  Staging'da ham akkaunt va tarif yo'q.
- Birinchi yakuniy holat: sotildi 7 195, bekor 7 269 (~50%).
- Bekor sabablari: «Boshqa» 41,9%, «Mijoz javob bermadi» 36,5% (~89/kun),
  «Mijoz rad etdi» 18,6%. Bekorni asosan registrator bosadi (5 583 / 7 322).

## Backend

| # | Daraja | Kamchilik | Holat |
|---|---|---|---|
| BE-1 | yuqori | Shaxsiy sozlamalar ikki joyda: FE `auth/my-settings` ga yozadi, dispatch esa faqat `notification_preferences` ni o'qiydi. Telegram DM'ni o'chirib bo'lmaydi. | **PR-3** (#1004: `scope '*'` umumiy kanal kaliti, Telegram DM — shaxsiy kanal; FE panel shu API'ga ulandi) |
| BE-2 | yuqori | `marketing` sukut bo'yicha o'chiq, sozlama yozuvi hech kimda yo'q — «Reklama» xabari hech kimga yetmaydi. | **PR-3** (#1004: sukut — ilova ichida; push/SMS/Telegram faqat o'zi yoqsa) |
| BE-3 | yuqori | `ai.wallet.*` turlari katalogda yo'q edi: dispatch 400, notifier faqat log — AI hamyon xabarlari hech qachon kelmagan. | **PR-1** (`ai.wallet_*` nomi bilan katalogga qo'shildi + yuboruvchilar testi) |
| BE-4 | yuqori | «Xabar yuborish» orqali mijozlarga SMS `transactional` — rozilik, bekor havolasi, tungi taqiqsiz. | **PR-1** (mijoz va `marketing` qatorlari doim `promo`) |
| BE-5 | yuqori | Qayta urinish oynasi ~90 s; har 4xx (balans tugagan, login xato) qatorni butunlay yiqitadi; qayta navbatga qo'yish yo'q. | **PR-4a** (#1005: 6 urinish; hisob xatosi — urinish sarflanmaydi, 15 daq, 24 soatda terminal) |
| BE-6 | yuqori | Provayder shablon tasdig'i yuborishda tekshirilmaydi; dispatch erkin matn yuboradi. | reja — Eskiz akkaunti bilan (matnlar Eskiz'da tasdiqlanadi; tasdiqsiz matn qanday yuborilishi — ega qarori) |
| BE-7 | o'rta | Xizmat va reklama SMS bitta kunlik kvotada; kvota yiqilgan qatorlarni ham sanaydi. | **PR-4d** (#1009: reklama — umumiy kvota ichida `SMS_PROMO_DAILY_CAP`, sukut yarmi; yetmagan yiqilganlar sanalmaydi) |
| BE-8 | o'rta | DLR kelmasa qator abadiy «sent»; zaxira so'rovi yo'q. | qisman **PR-4b** (#1006: sutkada DLR kelmasa `sms.dlr_missing`, hisobotda `no_report`); provayderdan so'rash — Eskiz akkaunti bilan (BE-26) |
| BE-9 | o'rta | Balans monitori faqat `default` akkaunt, faqat `admin` ga, xatolar faqat logda. | **PR-4b** (#1006: asosiy + OTP akkaunt, superadmin + admin, `sms.account_error`) |
| BE-10 | o'rta | Yetkazilmagan SMS ro'yxati, qidiruv va qayta yuborish yo'q. | **PR-6** (BE: `GET /sms/undelivered`, `POST …/:id/retry` — sabab, qidiruv, xavfsiz qayta yuborish; FE tabi — alohida) |
| BE-11 | o'rta | Obunadan chiqish havolasida telefon raqami; oddiy `GET` obunadan chiqaradi (skaner ham). | **PR-4c** (havolada raqam shifrlangan; ochish — tasdiq sahifasi, chiqish — tugma/POST) |
| BE-12 | o'rta | `ʻ ʼ ‘ ’ « »` va emoji butun SMS'ni UCS-2 ga o'tkazadi; bildirishnoma SMS'i 640 belgigacha. | **PR-1** (tinish belgilari GSM-7 ga, emoji olib tashlanadi, 459 belgi) |
| BE-13 | o'rta | Katalogdagi 11 tur hech qachon yuborilmaydi, lekin `/notifications/types` da ko'rinadi. | **PR-1** (`planned` bayrog'i, ro'yxatdan yashirildi) |
| BE-14 | o'rta | Xarajat hisoboti yiqilgan/bekor/staging qatorlarini ham qo'shadi; Eskiz `sms_count` saqlanmaydi. | **PR-4b** (#1006: pul faqat provayder qabul qilganlar; `not_sent`; Eskiz `sms_count`) |
| BE-15 | o'rta | Takroriy SMS (23505) chaqiruvchi tranzaksiyasini buzadi, xato jimgina yutiladi. | **PR-1** (SAVEPOINT) |
| BE-16 | o'rta | 10 s timeout qayta yuboriladi (ikki marta yetishi mumkin); OTP muddati o'tgach ham yuboriladi; qatorda muddat yo'q. | **PR-4a** (#1005: reklama timeout'da qayta yuborilmaydi; eskirgan OTP yuborilmaydi) |
| BE-17 | past | Yetkazish holati orqaga qaytishi mumkin (delivered → sent). | **PR-4a** (#1005) |
| BE-18 | past | Kalit almashtirilganda adapter keshi faqat bitta replikada tozalanadi. | reja |
| BE-19 | past | Rejalashtirilgan kampaniyalar SMS tik'ida, global qulf ostida chiqariladi. | reja |
| BE-20 | past | Operator rozilik bersa mijozning o'zi chiqqani ustidan yozadi. | **PR-4c** (o'zi chiqqan raqamga faqat veb-forma; operator — 409) |
| BE-21 | past | ADMIN `otp.login` / `user.temp_password` shablonlarini o'zgartira oladi. | **PR-4c** (tizim shablonlari va `security` sinfi — faqat SUPERADMIN) |
| BE-22 | past | SMS uchun shahar raqamlari (71…) ham qabul qilinadi. | reja — mobil/shahar kodlari ro'yxatini ega tasdiqlasin (noto'g'ri to'siq oddiy mijozni SMS'siz qoldiradi) |
| BE-23 | past | `phone_verify` OTP har raqamga; kvotani tugatish hamma kirishni to'sadi. | **PR-7** (`phone_verify` — butun tizim bo'yicha 20/soat, 100/kun; IP chegarasi ataylab yo'q — CGNAT) |
| BE-24 | past | `sms_outbox` tozalanmaydi; inbox saqlash muddati sukut o'chiq. | reja — saqlash muddati ega qarori (`sms_outbox` xarajat hisobotining manbai) |
| BE-25 | past | Bir nechta SMS env kalitlari `.env.example` da yo'q edi. | **PR-1** |
| BE-26 | past | Eskiz `send()` har 2xx ni qabul deb hisoblaydi; adapter real akkauntda sinalmagan; Play Mobile — skelet. | reja (Eskiz akkaunti bilan sinov) |
| BE-27 | past | Telegram DM «sending» qatori ishchi o'lsa tiklanmaydi. | reja — alohida: qotgan `sending` ni tiklash ikki marta yuborish xavfi bilan (bot outbox bilan birga ko'rish) |
| BE-28 | past | FE `SmsStatus` da OTP kvota maydonlari yo'q. | **PR-5** (Elchi-Frontend#580: OTP va reklama kvotasi kartada) |

## Frontend

| # | Daraja | Kamchilik | Holat |
|---|---|---|---|
| FE-1 | yuqori | Yon paneldagi «Bildirishnoma sozlamalari» aslida market Telegram guruhlari; «Bildirishnoma qo'shish» guruh ulaydi. | **PR-2** (Elchi-Frontend#575: «Xabar yuborish» bo'limi, tablar) |
| FE-2 | yuqori | Yuborish, Yuborilganlar va SMS'ga menyuda kirish yo'q — faqat qo'ng'iroqcha → quti → tugma. | **PR-2** (Elchi-Frontend#575) |
| FE-3 | yuqori | `/notifications/send|sent|sms` da yon panel «Bildirishnoma sozlamalari» (Telegram) ni belgilaydi. | **PR-2** (Elchi-Frontend#575) |
| FE-4 | yuqori | Sozlamalar → Bildirishnomalar `/notifications/preferences` ni chaqirmaydi; «faqat saqlanadi» ogohlantirishi noto'g'ri. | **PR-3** (FE: panel `/notifications/preferences` ga ulandi, ogohlantirish olib tashlandi, eski tanlov bir marta ko'chiriladi) |
| FE-5 | yuqori | «Reklama» kategoriyasi formada bor, lekin backend uni hamma uchun o'chiq ko'radi. | **PR-3** (#1004 sukut + FE izohi; /inbox da «Sozlamalar») |
| FE-6 | yuqori | SMS yuborishning uch yo'li, uch xil qoida; uch xil tarix. | qisman **PR-2** (bitta bo'lim); qoidalar — PR-5 |
| FE-7 | o'rta | Quti nomi rol va ekranga qarab har xil. | **PR-2** (Elchi-Frontend#575: hamma rolda «Bildirishnomalar», qutida yuborish tugmalari yo'q) |
| FE-8 | o'rta | Bildirishnoma havolasi tekshirilmaydi; quti qatori haqiqiy havola emas. | **PR-5** (Elchi-Frontend#580: bitta `toInAppLink`, quti qatori haqiqiy havola, formada `/…`; BE gateway `IN_APP_LINK` — dispatch va kampaniya) |
| FE-9 | o'rta | Quti sahifasi oxirgi element o'chirilganda bo'sh qoladi. | **PR-5** (Elchi-Frontend#580) |
| FE-10 | o'rta | SMS sahifasida orqaga havola yo'q; «Yuborilganlar» va yuborish sahifasi qutiga qaytaradi. | **PR-2** (Elchi-Frontend#575: orqaga havola o'rniga bo'lim tablari) |
| FE-11 | o'rta | «Qayta yuborish» bo'sh forma ochadi. | **PR-5** (Elchi-Frontend#580: forma router state bilan to'ldiriladi) |
| FE-12 | o'rta | Formada texnik «Guruh kaliti» majburiy maydon. | **PR-5** (Elchi-Frontend#580: maydon yo'q, kalit takrorlanmas) |
| FE-13 | o'rta | Telegram guruhlarida market qidiruvi va «Nofaol» filtri yo'q. | **PR-5** (Elchi-Frontend#580: market va «Faol/Nofaol» filtri) |
| FE-14…23 | past | Nofaol market nomi, telefonda tugmalar, kesh yangilanmasligi, sahifalash, xato holatida «Qayta urinish», sonlar filtrga mos emas, kod nomlari va h.k. | qisman **PR-5** (Elchi-Frontend#580: FE-14, 16, 18, 19 sonlari, 20, 21; FE-15 — PR-2). Qoldi: FE-17 (SMS kampaniya tarixi sahifalash — BE), FE-19 «Barchasini o'qilgan» kategoriya bo'yicha — **PR-8** (BE `read-all?category=`, FE keyingi PR), FE-22/23 (refaktor) |

## Tuzatish tartibi

1. **PR-1 (BE, #1003 — dev'da):** katalog (BE-3, BE-13), mijozga SMS faqat reklama qoidasida
   (BE-4), GSM-7 matn (BE-12), SAVEPOINT (BE-15), `.env.example` (BE-25).
2. **PR-2 (FE, Elchi-Frontend#575):** navigatsiya: qo'ng'iroqcha → shaxsiy «Bildirishnomalar»;
   yon panelda bitta «Xabar yuborish» bo'limi, tablari: Yangi xabar · Yuborilganlar · SMS ·
   Telegram guruhlari (yangi menyu bandi qo'shilmadi — maket qoidasi).
3. **PR-3 (BE #1004 + FE):** shaxsiy sozlamalarni `/notifications/preferences` ga ulash
   (umumiy kanal kaliti `*`, Telegram DM), «Reklama» sukuti — ilova ichida.
4. **PR-4 (BE + FE):** SMS ishonchliligi (BE-5…11, 14, 16, 17, 20, 21, 28) — uch qismga bo'lindi:
   4a #1005 yuborish (BE-5, 16, 17; `dev`'da), 4b #1006 kuzatuv va xarajat (BE-8, 9, 14),
   4c rozilik va havola (BE-11, 20, 21). Qoldi: BE-6, BE-7, BE-10, BE-28 (FE bilan).
5. **PR-5 (FE):** quti va yuborish formasidagi mayda kamchiliklar.
