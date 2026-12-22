# Pochta — sinov ssenariylari (2026-12-19)

Ega topshirig'i bo'yicha: pochtada kelib chiqishi mumkin bo'lgan hamma holat.
Staging'da **oddiy xodim kabi, ilova ekranidan** bajariladi. P0 — har relizda,
P1 — pochta o'zgarganda, P2 — kengroq tekshiruvda.

Natija belgisi: `—` hali sinalmagan, `✅` o'tdi, `❌` xato (izohda), `⚠️` qisman.

## Sinov tartibi (staging)

Avval production xatosiga to'g'ridan-to'g'ri tegishlilari, har bosqich oldingisining
ma'lumotini ishlatadi:

1. **Kuryer → filial:** P03, P04 (telefon), P06 (qayta bosish), P07, P09 (sekin internet).
2. **Kuryerda rad etilgan pochta ko'rinishi:** P15, P16, keyin P17 va P18.
3. **Filial qabul qiladi:** P19, P20.
4. **Filial → Bosh ofis (Navoiy hodisasi):** P29, P31 (telefon), P32 (150+), P33 (qayta bosish), P34, P36.
5. **Bosh ofis qabul qiladi:** P42, P43, P44.
6. **Yangi pochta:** P54, P55.
7. **Qabul qilinmagani qaytadi (2026-12-20):** P71, P72, P75; qabul sahifasi: P76, P77.
8. Qolgan P1, keyin P2.

Biror P0 yiqilsa — to'xtab tuzatiladi, reliz tavsiya qilinmaydi.

**Kerakli hisoblar (hammasi TEST):** filial kuryeri (2 ta: biri P60 uchun), filial
menejeri (ikki filialdan), filial registratori, Bosh ofis registratori, Bosh ofis
kuryeri, admin, logist, market, superadmin.

**Ma'lumot:** ~600 ta sinov buyurtmasi API orqali yaratiladi (oddiy xodim qo'lda
bunchasini qila olmaydi); bekor qilish, jo'natish va qabul qilish — faqat ekranda.
Izohi «TEST 1033». Sotuv faqat P13 va P62 da (bittadan). Boshlashdan oldin sinov filiallarida turgan boshqa bekorlar va
ochiq pochtalar yozib olinadi: «Hammasini jo'natish» ularni ham olib ketadi.

## Holat (2026-12-20)

Hamma P0 va P1/P2 ning katta qismi staging'da ekrandan o'tkazildi, yiqilgani yo'q. Ikki bosqichda:
kunduzgi sinov va 02:38–02:52 UTC dagi davomi (kichik hajmda, 20 tagacha buyurtma bilan).

Topilib, tuzatilgan kamchiliklar:

- admin filialda kutayotgan bekor pochtani ko'rmasdi (BE #1043, FE #620);
- tarixda «branch ID: 6» degan xom matn (BE #1043, FE #620);
- pochta ekranlarida ichki «№686» o'rniga yorliqdagi «№EL-100686» (FE #621);
- rad xabarlarida ichki «#1261» o'rniga «№EL-101261»; admin yoki kuryer filialda kutayotgan bekor
  pochtani havoladan ochsa qabul tugmasi chiqardi, server esa rad etardi; qaytarish so'rovlarida
  buyurtma raqami yo'q edi; bir zumda ikki marta bosilsa ikkita so'rov ketardi (zararsiz) —
  `fix/pochta-xabar-el-raqam` (BE) va `fix/pochta-staging-kamchiliklar` (FE).

Uchinchi bosqich (17:28–17:50 UTC, filial 4, 578 / 573 / 328 hisoblari; P49 — 721) — P13, P24, P38, P39, P40, P49, P62, P66, P67
ekrandan o'tkazildi. Topilgani:

- **P39:** pochtani jo'natgan menejer boshqa filialga o'tgach, Bosh ofis oynasi va xabari uning YANGI filialini
  yozardi (buyurtmalar to'g'ri filialga qaytardi); menejer filialsiz qolsa tugma yo'qolardi —
  `fix/pochta-qaytish-filiali` (BE);
- kuryerni ko'chirish va filialga jo'natish rad xabarlarida ichki «#352» — shu BE va `fix/pochta-raqam-va-izoh` (FE);
- qaytarish so'rovini tasdiqlash oynasida «№1224», registratorga «skanerlab qabul qiling» izohi — shu FE.

Hajm sinovi (2026-12-20, 18:50–20:20 UTC, filial 6, kuryer 319, 151 ta TEST buyurtma): P05, P37, P39, P53, P63,
P64, P70 — o'tdi. Har amalda bildirishnoma hisoblagichi (unread-count) eng uzun 1,2 s, 5xx yo'q; bildirishnomalar
151/151 yetdi. Filial qabuli va bitta biriktirish admin nomidan qilingan (admin ekranida filial pochtasini qabul qilish
tugmasi yo'q). Topilgani:

- «Faqat bekorlar» tugagach xabar «Kun yakunlandi» deydi — kun yopilmagan;
- faoliyat jurnalida filialga jo'natma yozuvi buyurtmalarning faqat birinchi 20 tasida ko'rinadi (soni to'liq),
  jurnalda raqamlar ichki («Buyurtma №1448», «Pochta #328»);
- 150 ta buyurtmani «Tezkor amal»da bekor qilish 48 s davom etadi.

## Jadval

| № | Daraja | Kim | Holat | Natija |
|---|---|---|---|---|
| P01 | P1 | Filial kuryeri | Bitta bekor buyurtmani jo'natish | ✅ |
| P02 | P1 | Filial kuryeri (telefon 390 px) | Telefonda 10 tasini tanlab jo'natish | ✅ telefonda 10 ta |
| P03 | P0 | Filial kuryeri | 50 ta bekorni bir bosishda xatosiz jo'natish (ega shikoyati) | ✅ 50 ta, 1 so'rov |
| P04 | P0 | Filial kuryeri (telefon) | «Hammasini filialga jo'natish» — 100 ta, boshqa sahifalardagilar bilan birga | ✅ 100 ta, 2,6 s |
| P05 | P1 | Filial kuryeri | 150 dan ko'p bekorni bir martada jo'natish | ✅ kuryerda 150 ta: «Tezkor amal» bilan bekor (48 s), keyin «Hammasini jo'natish» 3 marta bosildi — bitta so'rov, 5 s, yangi №328 (150 ta), o'tkazib yuborilgan va xato 0; kechagi №282 o'zgarmadi. Kamchilik: tugagach «Kun yakunlandi» deydi |
| P06 | P0 | Filial kuryeri | Jo'natish tugmasini ketma-ket 3 marta tez bosish | ✅ 3 marta bosish = 1 so'rov |
| P07 | P0 | Filial kuryeri + menejer | Aralash tanlov: ichida jo'natib bo'lmaydigan buyurtma bor | ✅ |
| P08 | P2 | Filial kuryeri + menejer | Tanlanganlarning hammasi endi jo'natib bo'lmaydigan | ✅ har buyurtma sababi bilan oyna |
| P09 | P0 | Filial kuryeri (sekin internet) | Internet sekin yoki jo'natish paytida uzildi, keyin qayta urinish | ✅ takror pochta yo'q |
| P10 | P1 | Filial kuryeri (telefon va kompyuter) | Bitta kuryer ikki qurilmadan bir vaqtda jo'natadi | ✅ bitta pochta (8 ta), ikkinchi qurilmada «Jo'natiladigan buyurtma yo'q» |
| P11 | P2 | Filial kuryeri | Bekor buyurtmani qidirib yoki QR skan qilib belgilash | ✅ |
| P12 | P1 | Filial kuryeri + menejer | Bir marta jo'natilib qaytgan buyurtma qayta bekor bo'lsa yana ko'rinadi | ✅ ochiq pochtaga qo'shildi |
| P13 | P1 | Filial kuryeri | Qisman sotuvdan qolgan mahsulotni jo'natish va «Jami» soni | ✅ 2 donadan 1 tasi sotildi, qolgani EL-101295; uch joyda ham 5 ta; 5 tasi ham jo'nadi |
| P14 | P1 | Bosh ofis kuryeri + HQ registrator | Bosh ofis kuryerining bekorlari to'g'ri Bosh ofisga boradi | ✅ (koordinator) |
| P15 | P0 | Filial kuryeri | Bekor qildi, lekin hali jo'natmadi — «Rad etilgan» tabi nima deydi | ✅ |
| P16 | P0 | Filial kuryeri | Jo'natgandan keyin pochta darhol ko'rinadi | ✅ |
| P17 | P0 | Filial kuryeri + menejer | Filial to'liq qabul qilgach ham kuryer pochtasini ko'radi | ✅ |
| P18 | P0 | Filial kuryeri + menejer | Filial bir qismini kuryerga qaytarganda kuryer nima ko'radi | ✅ yangi qoidada: qaytgan buyurtma bekorlar ro'yxatida |
| P19 | P0 | Filial menejeri | 100 talik bekor pochtani to'liq qabul qilish | ✅ 180 ta, 7,4 s |
| P20 | P0 | Filial menejeri + kuryer | Qisman qabul: belgilanmaganlar pochtada kutib turadi | ✅ yangi qoidada: belgilanmagani kuryerga qaytadi (P71) |
| P21 | P1 | Filial menejeri | Topilmagan posilkani ataylab kuryerga qaytarish | ✅ P18 va P72 ichida |
| P22 | P2 | Filial menejeri | Hech narsa tanlanmaganda qabul qilish | ✅ |
| P23 | P1 | Filial menejeri | Pochtani posilkama-posilka skan qilib qabul qilish | ✅ |
| P24 | P1 | Filial registratori | Registrator kuryer pochtasini qabul qila oladi | ⚠️ registrator qabul qila olmaydi, sababi yozilgan ✅; huquq berish — ega qarori |
| P25 | P1 | Filial menejeri + registrator | Ikki xodim bitta pochtani bir vaqtda qabul qiladi | ✅ 3 ta qabul, 2 ta qaytdi; ikkinchi oynada aniq sabab |
| P26 | P1 | Filial menejeri + kuryer | Menejer qabul qilayotganda kuryer yana jo'natadi | ✅ |
| P27 | P1 | Filial menejeri | Qabuldan keyin ekran bo'shab qolmaydi, keyingi qadam aniq | ✅ |
| P28 | P2 | Boshqa filial menejeri | Begona filial pochtasini havola orqali ochish | ✅ ochilmaydi (matni umumiyroq) |
| P29 | P0 | Filial menejeri | «Hammasini Bosh ofisga jo'natish» — 60+ ta (Navoiy hodisasi) | ✅ 183 ta, 4,1 s |
| P30 | P1 | Filial menejeri | Tanlab jo'natish: avval 1 ta, keyin 10 ta | ✅ 1 + 5 ta — bitta pochta |
| P31 | P0 | Filial menejeri (telefon 390 px) | Telefonda 80+ bekorni bir bosishda jo'natish | ✅ 73 ta, 1,8 s |
| P32 | P0 | Filial menejeri | 150 tadan ko'p bekorni Bosh ofisga jo'natish | ✅ 183 ta, 4,1 s |
| P33 | P0 | Filial menejeri | Javobni kutmasdan qayta bosish yoki sahifani yangilab yana jo'natish | ✅ 17 ta bilan |
| P34 | P0 | Filial menejeri | Tanlovda hali kuryerdagi buyurtma bor | ✅ 1-qadam |
| P35 | P1 | Filial menejeri | Qidiruv yoki chip almashtirilganda tanlov saqlanadi | ✅ |
| P36 | P0 | Filial menejeri va registratori | Filial o'zi jo'natgan pochtani ko'radi | ✅ registratorda ham (#616) |
| P37 | P1 | Admin + filial menejeri + kuryer | Kun chegarasi 04:00: 03:50 va 04:10 dagi jo'natmalar | ✅ yangi ish kunida kuryer ham (№324, kechagi №315 alohida), menejer ham (№325, №316 alohida) yangi pochta ochdi. Staging'da kun 00:00 da almashadi («Kun tartibi» sozlamasi), 04:00 da emas |
| P38 | P1 | Bir filialning ikki menejeri | Ikki menejer bir vaqtda «hammasini» jo'natadi | ✅ bitta pochta (№310), ikkinchisiga «boshqa xodim jo'natgan»; u hamkasbining pochtasini ochadi |
| P39 | P1 | Admin + HQ registrator + ikki filial menejeri | Jo'natgan menejer boshqa filialga o'tgach pochta qayerga qaytadi | ✅ tuzatishdan keyin: menejer filial 4 dan 7 ga o'tgach oyna, xabar va yangi pochta (№326) №325 jo'natilgan filialni ko'rsatdi |
| P40 | P2 | Filial registratori | Registratorda «Bosh ofisga jo'natish» | ✅ «Bosh ofisga jo'natish» tugmasi yo'q |
| P41 | P1 | Filial menejeri | Bekorlar chiplari: Barchasi, Kuryerda, Yo'lda, Filialda, Bosh ofisda | ✅ «Qo'ldagilar» (#617) |
| P42 | P0 | HQ registrator | 100+ talik filial pochtasini to'liq qabul qilish | ✅ 180 ta, 4,8 s |
| P43 | P1 | HQ registrator | Pochtaning bir qismini qabul qilish | ✅ |
| P44 | P1 | HQ registrator + filial menejeri | «Filialga qaytarish» va filialning qayta jo'natishi | ✅ |
| P45 | P1 | HQ registrator | Universal qabul: turli pochtalardagi posilkalarni ketma-ket skan | ✅ 19 ta skan, 5,0 s |
| P46 | P2 | HQ registrator | Universal qabul rad etadigan holatlar | ✅ 7 xil holat, har biri aniq sabab bilan |
| P47 | P1 | HQ registrator + filial menejeri | Menejer jo'natayotgan paytda HQ shu posilkani skan qiladi | ✅ takror yo'q |
| P48 | P1 | HQ registrator / admin | Ro'yxatda pochta qaysi filialdan kelgani ko'rinadi | ✅ |
| P49 | P2 | HQ registrator | HQ kuryeri pochtasida «Filialga qaytarish» yo'q | ✅ kuryer 721, №319: tugma yo'q; 1 tasi qabul qilindi, kelmagani kuryerga «Qabul qilinmadi» belgisi bilan qaytdi, qayta jo'natildi (№320) |
| P50 | P1 | Admin / superadmin | Eskirib qolgan va filiallarda qabul qilinmagan pochtalar ko'zga tashlanadi | ⚠️ kutgan kuni ko'rinadi; admin filialda kutayotganini ko'rmasdi → BE #1043 + FE #620 (dev) |
| P51 | P1 | HQ registrator | Skan bilan bo'shagan pochta | ✅ |
| P52 | P1 | Admin va HQ registrator | «Bugungi» tabi tez ochiladi va to'g'ri | ✅ 1,2–2 s |
| P53 | P1 | HQ registrator / admin | Filialga 100 ta buyurtmali pochta jo'natish va qayta bosish | ✅ 100 ta: tugma 3 marta bosildi — bitta so'rov, bitta pochta (№322), 9,1 s; keyingi 51 tasi shu pochtaga qo'shildi, 2,9 s |
| P54 | P0 | Filial menejeri | 100 talik yangi pochtani to'liq qabul qilish va qayta bosish | ✅ 201 ta, 4,9 s |
| P55 | P0 | Filial menejeri + HQ registrator | Qisman qabul va sahifa ochiq turganda qo'shilgan buyurtmalar | ✅ |
| P56 | P1 | Filial menejeri | Yangi pochtani skan bilan qabul qilish | ✅ 5 ta skan; qayta skan va begona posilka xabari to'g'ri |
| P57 | P1 | Filial menejeri + HQ registrator | Menejer «Kelmagan» deydi, Bosh ofis tasdiqlaydi | ✅ 2 ta |
| P58 | P1 | HQ registrator + filial menejeri | Bosh ofis «kelmagan» so'rovini rad etadi | ✅ |
| P59 | P1 | Filial menejeri + kuryer | Kuryerga 100 ta buyurtma biriktirish va takror urinish | ✅ 15 ta skan; qayta skan sababi bilan |
| P60 | P2 | Filial menejeri + admin | Ikki xodim bitta buyurtmani ikki xil kuryerga biriktiradi | ✅ biri 200, ikkinchisi 409; 5 tasi ham bitta kuryerda |
| P61 | P1 | Filial kuryeri (telefon) | Kuryer pochtani hammasini, bir qismini va skan bilan qabul qiladi | ✅ hammasi (15 ta), 3 skan + 4 tanlab, 3 tasi qoldi |
| P62 | P1 | Filial kuryeri + menejer | Kuryer «Kelmadi» dedi, lekin posilka topilib sotildi | ✅ tasdiq, rad, sotuv; eski oynadagi tasdiq «avval ko'rib chiqilgan», sotuv saqlandi |
| P63 | P2 | HQ registrator / filial menejeri | 100 ta qaytarish so'rovini birdan tasdiqlash va takrorlash | ✅ 100 ta: filial menejeri tugmani 2 marta bosdi — bitta so'rov, 6,1 s, «Qaytarish» 100 → 0; oynada №EL raqamlari; qayta biriktirish 100 ta 6,8 s, kuryer qabuli 5,5 s |
| P64 | P2 | Filial kuryeri va menejeri | Kechagi, yarmi qabul qilingan pochta «Bugungi»da qanday ko'rinadi | ✅ №302 kuryerda: «Kecha, 07:47 · Qisman qabul qilingan · 10 tadan 3 tasi qoldi», bugungi №323 alohida; bo'shagan pochta yopiladi |
| P65 | P1 | Kuryer, menejer, registrator, HQ registrator, admin | Tab sonlari ichidagi ro'yxatga teng va sahifa bir qismi ishlamasa ham ochiladi | ✅ 4 rolda |
| P66 | P1 | Kuryer va menejer | Matnlar uch tilda va xato xabarlari tushunarli | ✅ ru/en: sahifalar, jo'natish / qabul / qaytarish / «Kelmadi» / «Hech biri kelmadi» oynalari va aloqa xatosi matnlari |
| P67 | P1 | Admin / superadmin | Ochiq pochtasi bor kuryerni ko'chirish yoki faolsizlantirish | ✅ ko'chirish rad etildi (pul, 9 buyurtma, №307); nofaol kuryer pochtasi qabul qilindi, qolgan 5 bekori ko'rinadi |
| P68 | P2 | Logist | Logist pochta amallarini bajara olmaydi | ✅ ruxsat yo'q |
| P69 | P2 | Market | Market o'z bekor buyurtmasining yo'lini to'g'ri ko'radi | ⚠️ yo'li to'g'ri; tarixda «branch ID: 6» chiqardi → BE #1043 + FE #620 (dev) |
| P70 | P2 | Superadmin | Pochta tarixi, jurnal va bitta buyurtma ikki joyda bo'lmasligi | ✅ jurnalda №328: 150 ta id va son 150; №328 dagi buyurtma filial bekorlariga tushmaydi. Kuzatuv: filialga jo'natma yozuvida id ro'yxati 20 ta bilan kesilgan (soni to'liq) |
| P71 | P0 | HQ registrator + HQ kuryeri | Kuryer pochtasida kelmagani kuryerning bekorlariga qaytadi | ✅ №276, №277 |
| P72 | P0 | HQ registrator + filial menejeri | Filial pochtasida kelmagani filial bekorlariga qaytadi | ✅ |
| P73 | P1 | HQ registrator | Pochtaning hech biri kelmagan | ✅ |
| P74 | P1 | HQ registrator | Qolganini keyinroq qabul qilish | ✅ |
| P75 | P0 | HQ registrator + kuryer | Universal qabul avvalgidek: qolganiga tegilmaydi | ✅ |
| P76 | P0 | HQ registrator | «Qabul va yaratish»: bugungi buyurtmalar tanlangan holda ochiladi | ✅ |
| P77 | P0 | HQ registrator | «Qabul va yaratish»: qidiruvda faqat topilganlar tanlanadi | ✅ |

## A. Kuryer bekorlarni filialga jo'natadi

### P01. Bitta bekor buyurtmani jo'natish (P1)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryer qo'lida kamida 1 ta «Bekor qilingan» buyurtma bor. Kuryer viloyat filialiga biriktirilgan.

1. «Buyurtmalar» → «Bekor qilingan» tabini ochish.
2. Bitta buyurtmani belgilash.
3. «1 ta buyurtmani filialga jo'natish» tugmasini bosish.
4. Chiqqan xabardagi «Ochish»ni bosish.

**Kutiladi:** «1 ta buyurtma filialga jo'natildi» va «Pochta №X» xabari chiqadi. «Ochish» aynan shu pochtani ochadi, ichida shu buyurtma bor. Buyurtma «Bekor qilingan» ro'yxatidan sahifani yangilamasdan yo'qoladi.

### P02. Telefonda 10 tasini tanlab jo'natish (P1)

**Kim:** Filial kuryeri (telefon 390 px)  
**Tayyorgarlik:** Kuryerda 15 ta atrofida bekor buyurtma bor. Ekran eni 390 px.

1. «Bekor qilingan» tabida 10 ta kartani belgilash.
2. Tanlov panelidagi sonni o'qish.
3. Jo'natish tugmasini bosish.
4. Ro'yxatga qarash.

**Kutiladi:** Panelda bitta aniq son — 10 ta. Tugma pastki menyu ortida qolmaydi, matn kesilmaydi. 10 tasi ketadi, 5 tasi ro'yxatda qoladi, yangi pochta soni 10.

### P03. 50 ta bekorni bir bosishda xatosiz jo'natish (ega shikoyati) (P0)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryerda 50 ta bekor buyurtma tayyorlangan (masalan «Tezkor amal» → «Faqat bekorlar» bilan).

1. «Bekor qilingan» tabida 50 tasini tanlash.
2. Jo'natish tugmasini bir marta bosish.
3. Javobni kutish va vaqtini yozib qo'yish.
4. Pochtani ochib ichini sanash.

**Kutiladi:** Xato chiqmaydi. «50 ta buyurtma filialga jo'natildi» xabari keladi. Pochta bitta, ichida 50 ta, kuryerda shu buyurtmalardan 0 ta qoladi. Oldingi «8 soniyada xato» takrorlanmaydi.

### P04. «Hammasini filialga jo'natish» — 100 ta, boshqa sahifalardagilar bilan birga (P0)

**Kim:** Filial kuryeri (telefon)  
**Tayyorgarlik:** Kuryerda 100 ta bekor buyurtma bor, ro'yxat bir necha sahifaga bo'lingan. Filtr yoki qidiruvda biror narsa yozilgan.

1. «Bekor qilingan» tabini ochish.
2. «Hammasini filialga jo'natish — N ta» tugmasidagi sonni o'qish.
3. Bosish, tasdiq oynasini o'qish, «Hammasini jo'natish»ni bosish.
4. Ro'yxat va pochtani tekshirish.

**Kutiladi:** Tugmadagi N kuryerdagi barcha jo'natilmagan bekorlar soniga teng (100), faqat ko'rinib turgan 10 ta emas. Oynada «Hozirgi filtr va qidiruv hisobga olinmaydi» deyilgan. Bir bosishda 100 tasi ketadi, ro'yxat bo'shaydi, pochta soni 100.

### P05. 150 dan ko'p bekorni bir martada jo'natish (P1)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryerda 160–200 ta bekor buyurtma bor (bir necha kunlik to'planib qolgan holat).

1. «Hammasini filialga jo'natish» → tasdiqlash.
2. Vaqtni o'lchash.
3. Pochta ichini va «Bekor qilingan» ro'yxatini sanash.

**Kutiladi:** Hammasi bir bosishda ketadi yoki «Javob kechikdi — natija tekshirilmoqda» deb ogohlantirib, ro'yxat o'zi yangilanadi. Yakunda pochtadagi son bilan kuryerda qolgani yig'indisi boshidagi songa teng; hech bir buyurtma yo'qolmaydi. Vaqt natijaga yoziladi.

### P06. Jo'natish tugmasini ketma-ket 3 marta tez bosish (P0)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryerda 30 ta bekor buyurtma bor va bugun hali pochta jo'natmagan.

1. Hammasini tanlash.
2. Jo'natish tugmasini juda tez 3 marta bosish.
3. «Pochta» → «Rad etilgan» tabini ochish.

**Kutiladi:** Faqat bitta pochta ochiladi. Undagi son 30, summa 30 ta buyurtma yig'indisiga teng (2–3 barobar emas). Ikkinchi bosish yo ishlamaydi, yo «avval jo'natilgan» deydi — qizil xato chiqmaydi.

### P07. Aralash tanlov: ichida jo'natib bo'lmaydigan buyurtma bor (P0)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** Kuryerda 10 ta bekor bor. Kuryer ro'yxatni ochib 10 tasini belgilab qo'yadi va sahifani yangilamaydi. Shu paytda menejer yoki admin ulardan 1 tasini qayta «Kutilmoqda»ga tiklaydi.

1. Kuryer eski sahifada 10 tasini jo'natadi.
2. Chiqqan oynani o'qiydi.
3. Pochtani tekshiradi.

**Kutiladi:** 9 tasi ketadi. «1 ta buyurtma jo'natilmadi» oynasida aynan o'sha buyurtmaning №EL-… raqami va tushunarli sababi yozilgan («Bekor qilingan holatda emas»). Bitta buyurtma qolgan 9 tasini to'xtatib qo'ymaydi.

### P08. Tanlanganlarning hammasi endi jo'natib bo'lmaydigan (P2)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** Kuryer 2 ta bekorni belgilab turibdi; ikkalasi ham boshqa xodim tomonidan qayta tiklangan.

1. Kuryer eskirgan sahifada jo'natishni bosadi.
2. Xabarni o'qiydi.
3. «Rad etilgan» tabini ochadi.

**Kutiladi:** Hech narsa jo'natilmagani va sababi o'zbekcha, buyurtma raqamlari bilan aytiladi. Bo'sh (0 talik) pochta paydo bo'lmaydi. Ro'yxat yangilanib, bu ikkitasi undan chiqadi.

### P09. Internet sekin yoki jo'natish paytida uzildi, keyin qayta urinish (P0)

**Kim:** Filial kuryeri (sekin internet)  
**Tayyorgarlik:** Kuryerda 40 ta bekor bor. Brauzerda tarmoq «Slow 3G» ga qo'yilgan.

1. Hammasini jo'natishni bosish.
2. So'rov ketgach 2–3 soniyadan keyin internetni o'chirish.
3. Xabarni o'qish.
4. Internetni yoqish va 15 soniya kutish.
5. Ro'yxatda qolgani bo'lsa yana jo'natish.

**Kutiladi:** «Aloqa uzildi — natija noma'lum» yoki «Javob kechikdi — natija tekshirilmoqda» chiqadi, «xato, jo'natilmadi» deb aldamaydi. Aloqa qaytgach ro'yxat o'zi yangilanadi. Qayta bosilganda ham ikkinchi nusxa pochta ochilmaydi, jami son 40 bo'lib qoladi.

### P10. Bitta kuryer ikki qurilmadan bir vaqtda jo'natadi (P1)

**Kim:** Filial kuryeri (telefon va kompyuter)  
**Tayyorgarlik:** Bitta kuryer akkaunti telefonda va kompyuterda ochiq, 30 ta bekor bor. Ikkalasida ham hammasi tanlangan.

1. Ikkala qurilmada jo'natishni deyarli bir vaqtda bosish.
2. Ikkala ekrandagi xabarni o'qish.
3. «Rad etilgan» tabini tekshirish.

**Kutiladi:** Bitta pochta, ichida 30 ta, son va summa to'g'ri. Birinchi qurilmada muvaffaqiyat; ikkinchisida «Bu buyurtmalar avval jo'natilgan» yoki «Oldingi jo'natish hali tugamadi». Tushunarsiz xato yo'q.

### P11. Bekor buyurtmani qidirib yoki QR skan qilib belgilash (P2)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryerda 25 tadan ko'p bekor bor; kerakli buyurtma ikkinchi sahifada.

1. «Bekor qilingan» tabida buyurtma raqami yoki telefonini qidirish.
2. Uni belgilash.
3. Qidiruvni tozalash.
4. Yana bitta posilkani QR skaner bilan belgilash.
5. Jo'natish.

**Kutiladi:** Boshqa sahifadagi buyurtma ham topiladi va belgilanadi. Qidiruv tozalangach birinchi tanlov saqlanadi. Jami 2 tasi jo'natiladi. Kuryerga tegishli bo'lmagan QR uchun aniq sabab yoziladi.

### P12. Bir marta jo'natilib qaytgan buyurtma qayta bekor bo'lsa yana ko'rinadi (P1)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** Buyurtma kuryer tomonidan bekor qilinib jo'natilgan, filial qabul qilgan, menejer uni tiklab yana shu kuryerga biriktirgan.

1. Kuryer buyurtmani yana bekor qiladi.
2. «Bekor qilingan» tabini ochadi.
3. Uni yana filialga jo'natadi.

**Kutiladi:** Buyurtma ro'yxatda ko'rinadi va belgilanadi (eski pochtada bo'lgani uchun yashirilmaydi). Yangi pochta bilan ketadi, eski pochta sonlari o'zgarmaydi.

### P13. Qisman sotuvdan qolgan mahsulotni jo'natish va «Jami» soni (P1)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** 2 dona mahsulotli buyurtma bor: 1 tasi sotiladi, 1 tasi qaytadi. Yonida 3 ta oddiy bekor bor.

1. Kuryer buyurtmani qisman sotadi.
2. «Bekor qilingan» tabida qolgan qismni topadi.
3. Tabdagi «Jami» sonini qatorlar bilan solishtiradi.
4. «Hammasini filialga jo'natish»ni bosadi.

**Kutiladi:** Qolgan qism ro'yxatda ko'rinadi va belgilanadi. «Jami», tugmadagi son va ko'ringan qatorlar bir xil (4 ta). Jo'natilgach hammasi bitta pochtada, sotilgan qism kuryer sotuvida qoladi.

### P14. Bosh ofis kuryerining bekorlari to'g'ri Bosh ofisga boradi (P1)

**Kim:** Bosh ofis kuryeri + HQ registrator  
**Tayyorgarlik:** Bosh ofisga biriktirilgan kuryerda 10 ta bekor bor.

1. Kuryer hammasini jo'natadi va tugma matnini o'qiydi.
2. HQ registrator «Pochta» → «Rad etilgan» → «Pochtalar»ni ochadi.
3. Pochtani topib ichini ko'radi.

**Kutiladi:** Tugmada manzil to'g'ri yozilgan (Bosh ofis). Pochta HQ ro'yxatida jo'natgan kuryer nomi bilan chiqadi, ichida 10 ta. Filial menejerlari uni ko'rmaydi.

## B. Kuryer o'zining rad etilgan pochtasini ko'radi

### P15. Bekor qildi, lekin hali jo'natmadi — «Rad etilgan» tabi nima deydi (P0)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryer 5 ta buyurtmani bekor qilgan, jo'natmagan. Ochiq rad etilgan pochtasi yo'q.

1. «Pochta» → «Rad etilgan» tabini ochish.
2. Yozilgan matnni o'qish.
3. Undagi havola yoki tugmani bosish.

**Kutiladi:** Bo'sh sahifa emas: sizda jo'natilmagan 5 ta bekor borligi aytiladi va bir bosishda «Buyurtmalar» → «Bekor qilingan»ga olib boradi. Kuryer nega pochta ko'rinmayotganini o'zi tushunadi.

### P16. Jo'natgandan keyin pochta darhol ko'rinadi (P0)

**Kim:** Filial kuryeri  
**Tayyorgarlik:** Kuryer hozirgina 12 ta bekorni jo'natdi, filial hali qabul qilmagan.

1. Sahifani qo'lda yangilamasdan «Pochta» → «Rad etilgan»ga o'tish.
2. Kartadagi son va summani o'qish.
3. Kartani ochib qatorlarni sanash.

**Kutiladi:** Yangi pochta ro'yxatda bor, holati «filial hali qabul qilmagan» ma'nosida tushunarli. Kartadagi son 12, ichida ham 12 ta, summa mos. Kuryer faqat ko'radi, qabul qilish tugmasi yo'q.

### P17. Filial to'liq qabul qilgach ham kuryer pochtasini ko'radi (P0)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** P16 dagi pochta bor.

1. Filial menejeri pochtani to'liq qabul qiladi.
2. Kuryer «Rad etilgan» tabini yangilaydi.
3. Pochtani ochadi.

**Kutiladi:** Pochta yo'qolib qolmaydi: qabul qilingani yozilib, 14 kun ko'rinib turadi. Ichida qaysi buyurtmalar topshirilgani ko'rinadi. Jo'natilmagan bekorlar soniga qo'shilmaydi.

### P18. Filial bir qismini kuryerga qaytarganda kuryer nima ko'radi (P0)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** Kuryer 10 ta jo'natgan.

1. Menejer 8 tasini qabul qiladi, qolgan 2 tasi kuryerga qaytishini tasdiqlaydi.
2. Kuryer «Rad etilgan» va «Bekor qilingan» tablarini ochadi.
3. Qaytgan 2 tasini yana jo'natadi.

**Kutiladi:** Kuryer aynan qaysi 2 tasi qaysi pochtadan qaytganini ko'radi va nima qilish kerakligini tushunadi. Ularni qayta jo'nata oladi. 8 tasi qabul qilingan deb turadi; sonlar 8 + 2 = 10.

## C. Filial kuryer pochtasini qabul qiladi

### P19. 100 talik bekor pochtani to'liq qabul qilish (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Kuryer jo'natgan 100 talik ochiq pochta bor.

1. «Pochta» → «Rad etilgan»da pochtani ochish.
2. «Barchasini tanlash».
3. «Pochtani qabul qilish — 100 ta»ni bosish.
4. «Buyurtmalar» → «Bekor qilingan» → «Filialda» chipini ochish.

**Kutiladi:** Xatosiz yakunlanadi yoki kechiksa tushunarli «natija tekshirilmoqda» xabari chiqib, o'zi yangilanadi. 100 tasi «Filialda»da, pochta yopilgan. Hech bir buyurtma kuryerda ham, filialda ham bo'lmay qolmaydi.

### P20. Qisman qabul: belgilanmaganlar pochtada kutib turadi (P0)

**Kim:** Filial menejeri + kuryer  
**Tayyorgarlik:** 10 talik ochiq bekor pochta bor.

1. Pochtada 6 tasini belgilab, oynada «Pochtada qolsin»ni tanlab qabul qilish.
2. Tasdiq matnini o'qish.
3. Pochtani qayta ochish.
4. Keyin qolgan 4 tasini qabul qilish.

**Kutiladi:** Tasdiqda qolgan 4 tasi bilan nima bo'lishi yozilgan. Birinchi qabuldan keyin pochta ochiq qoladi, ichida 4 ta, son va summa 4 taniki. Qolganlar kuryerga qaytmaydi (sukutdagi tanlov — «qaytadi», P21). Ikkinchi qabuldan keyin pochta yopiladi.

### P21. Topilmagan posilkani ataylab kuryerga qaytarish (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** 5 talik ochiq bekor pochta; 1 ta posilka jismonan kelmagan.

1. 4 tasini qabul qilish.
2. Oynada qolgan 1 tasi kuryerga qaytishini tasdiqlash.
3. Buyurtma tarixini ochish.

**Kutiladi:** Faqat shu bitta buyurtma kuryerga qaytadi, tarixda kim va qachon qabul qilmagani yozilgan. Buyurtma kuryerning «Bekor qilingan» ro'yxatida «Qabul qilinmadi» belgisi bilan yana paydo bo'ladi, alohida pochta ochilmaydi.

### P22. Hech narsa tanlanmaganda qabul qilish (P2)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Ochiq bekor pochta bor.

1. Pochtani ochish.
2. «Tanlovni bekor qilish»ni bosish.
3. Qabul tugmasiga qarash va bosib ko'rish.

**Kutiladi:** Tugma o'chiq yoki «avval buyurtma tanlang» deyiladi. Hech narsa o'zgarmaydi, buyurtmalar kuryerga qaytib ketmaydi, pochta yopilmaydi.

### P23. Pochtani posilkama-posilka skan qilib qabul qilish (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** 8 talik bekor pochta, yorliqlar qo'lda. Yana bitta begona (boshqa pochtadagi) yorliq bor.

1. Pochta ichida 8 ta QR ni ketma-ket skan qilish.
2. Bittasini ikkinchi marta skan qilish.
3. Begona yorliqni skan qilish.
4. Qabul qilish.

**Kutiladi:** Har skan aynan o'sha qatorni belgilaydi, belgilangan son ko'rinib turadi. Takror skan belgini olib tashlamaydi. Begona yorliqda «bu pochtada yo'q» ma'nosidagi aniq xabar chiqadi. 8 tasi qabul qilinadi.

### P24. Registrator kuryer pochtasini qabul qila oladi (P1)

**Kim:** Filial registratori  
**Tayyorgarlik:** Filialga kuryerdan kelgan ochiq bekor pochta bor.

1. Registrator «Pochta» → «Rad etilgan»ni ochadi.
2. Pochtani ochib buyurtmalarni belgilaydi.
3. Qabul tugmasini bosadi.

**Kutiladi:** Tugma ishlaydi va qabul o'tadi. Agar biror sababdan mumkin bo'lmasa, sababi tugma yonida yozilgan — sababsiz o'chiq tugma qolmaydi.

### P25. Ikki xodim bitta pochtani bir vaqtda qabul qiladi (P1)

**Kim:** Filial menejeri + registrator  
**Tayyorgarlik:** 20 talik bekor pochta ikkala xodimda ochiq. Menejer birinchi 12 tasini, registrator oxirgi 12 tasini belgilagan (4 tasi umumiy).

1. Ikkalasi deyarli bir vaqtda qabulni bosadi.
2. Xabarlarni o'qiydi.
3. Sahifani yangilab pochta va «Filialda» sonini tekshiradi.

**Kutiladi:** Birinchisi o'tadi; ikkinchisi yo o'tadi, yo «boshqa xodim hozir qabul qilyapti» ma'nosidagi xabar oladi. Yakunda 20 ta buyurtmaning har biri bitta joyda, hech biri kuryerga qaytib ketmagan, ikki marta sanalmagan.

### P26. Menejer qabul qilayotganda kuryer yana jo'natadi (P1)

**Kim:** Filial menejeri + kuryer  
**Tayyorgarlik:** Kuryerning bugungi 10 talik pochtasi ochiq, kuryerda yana 5 ta bekor bor.

1. Menejer pochtani ochib 10 tasini belgilaydi.
2. Kuryer 5 tasini jo'natadi.
3. Menejer sahifani yangilamasdan qabul qiladi.
4. Pochtani qayta ochadi.

**Kutiladi:** Menejer ko'rgan 10 tasi qabul bo'ladi. Keyin kelgan 5 tasi «jo'natilgan» holatda ochiq pochtada kutadi — jimgina qabul ham bo'lmaydi, yopiq pochtada ham qolib ketmaydi.

### P27. Qabuldan keyin ekran bo'shab qolmaydi, keyingi qadam aniq (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda 3 ta ochiq bekor pochta bor.

1. Birinchisini to'liq qabul qilish.
2. Qabuldan keyingi ekranga qarash.
3. Ro'yxatga qaytish.

**Kutiladi:** Natija yozuvi (nechtasi qabul qilindi) va ro'yxatga yoki «Bosh ofisga jo'natish»ga o'tish yo'li bor. «Pochta bo'sh» degan bo'm-bo'sh sahifa ko'rsatilmaydi. Ro'yxatda 2 ta ochiq pochta qoladi va tab soni ham 2.

### P28. Begona filial pochtasini havola orqali ochish (P2)

**Kim:** Boshqa filial menejeri  
**Tayyorgarlik:** A filialining ochiq bekor pochtasi havolasi (manzili) ma'lum. B filial menejeri kirgan.

1. B menejeri havolani brauzerga qo'yib ochadi.
2. Ekranni o'qiydi.

**Kutiladi:** Pochta ichi va mijoz ma'lumotlari ko'rinmaydi. Tushunarli «bu pochta sizning filialingizga tegishli emas» ma'nosidagi xabar chiqadi. Qabul qilish imkoni yo'q.

## D. Filial bekorlarni Bosh ofisga jo'natadi

### P29. «Hammasini Bosh ofisga jo'natish» — 60+ ta (Navoiy hodisasi) (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda qabul qilingan 60 tadan ko'p bekor buyurtma bor, ro'yxat bir necha sahifali.

1. «Buyurtmalar» → «Bekor qilingan»ni ochish.
2. «Hammasini Bosh ofisga jo'natish — N ta» tugmasini bosish.
3. Tasdiq oynasidagi sonni o'qib «Hammasini jo'natish»ni bosish.
4. Xabardagi «Ochish»ni bosish.

**Kutiladi:** Tushunarsiz xato chiqmaydi. N filialdagi jo'natilmagan bekorlar soniga teng. Hammasi bir bosishda ketadi, muvaffaqiyat xabarida son va pochta raqami bor. «Filialda» chipi 0 bo'ladi.

### P30. Tanlab jo'natish: avval 1 ta, keyin 10 ta (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda kamida 15 ta bekor bor, hammasi bir ish kunida jo'natiladi.

1. Bittasini belgilab «Bosh ofisga jo'natish».
2. So'ng 10 tasini belgilab jo'natish.
3. «Rad etilgan»dagi pochtalar sonini ko'rish.

**Kutiladi:** Faqat tanlanganlari ketadi. Shu kunning ikkala jo'natmasi bitta pochtaga tushadi, soni 11. Filialda 4 ta qoladi.

### P31. Telefonda 80+ bekorni bir bosishda jo'natish (P0)

**Kim:** Filial menejeri (telefon 390 px)  
**Tayyorgarlik:** Filialda 80 tadan ko'p bekor bor. Ekran eni 390 px.

1. «Bekor qilingan» tabini ochish.
2. Ro'yxatni pastga surish va jo'natish tugmasini qidirish.
3. «Hammasini Bosh ofisga jo'natish»ni bosish, tasdiqlash.
4. Bitta kartani belgilab ko'rib panelni tekshirish.

**Kutiladi:** Tugma ko'rinadi yoki surganda ham qo'l ostida qoladi; tepaga qaytib qidirish shart emas. Sahifama-sahifa belgilash talab qilinmaydi. Matnlar sig'adi, tugmalar bir-birini yopmaydi.

### P32. 150 tadan ko'p bekorni Bosh ofisga jo'natish (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda 150–200 ta bekor bor, ular har xil kuryer va viloyat tumanlaridan.

1. «Hammasini Bosh ofisga jo'natish» → tasdiqlash.
2. Vaqtni o'lchash.
3. Ekran xabarini yozib olish.
4. HQ tomonda pochta sonini solishtirish.

**Kutiladi:** Hammasi ketadi. Uzoq davom etsa «natija tekshirilmoqda» deyiladi va natija o'zi yangilanadi. HQ ko'rgan son filial jo'natgan songa teng. Boshqa sahifalar shu paytda sekinlashib qolmaydi.

### P33. Javobni kutmasdan qayta bosish yoki sahifani yangilab yana jo'natish (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda 100 ta bekor bor.

1. Hammasini jo'natishni bosish.
2. Javob kelmasdan sahifani yangilash.
3. Ro'yxatda qolganlar bo'lsa yana hammasini jo'natish.
4. «Rad etilgan»dagi pochtalarni sanash.

**Kutiladi:** «Oldingi jo'natish hali tugamadi» deb kutishni so'raydi yoki ikkinchi urinish «avval jo'natilgan» deydi. Shu kun uchun 2–3 ta takror pochta ochilmaydi, son 100 dan oshmaydi.

### P34. Tanlovda hali kuryerdagi buyurtma bor (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** «Bekor qilingan» ro'yxatida filialdagi 9 ta va hali kuryer qo'lidagi 1 ta bekor bor («Kuryerda» chipi).

1. «Kuryerda» chipida buyurtmani belgilashga urinish.
2. «Barchasi»da hammasini tanlab «Bosh ofisga jo'natish»ni bosish.
3. Natija oynasini o'qish.

**Kutiladi:** Filialdagi 9 tasi ketadi. Kuryerdagi bittasi yo belgilanmaydi (sababi yozilgan), yo «N ta jo'natilmadi» oynasida raqami va «hali kuryerda» sababi bilan chiqadi. «Bitta buyurtma sabab hammasi rad» holati yo'q.

### P35. Qidiruv yoki chip almashtirilganda tanlov saqlanadi (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialda 30 tadan ko'p bekor bor.

1. 3 tasini belgilash.
2. Qidiruvga boshqa buyurtma raqamini yozib uni ham belgilash.
3. Qidiruvni tozalash, 2-sahifaga o'tib yana 1 ta belgilash.
4. Panel sonini o'qib jo'natish.

**Kutiladi:** Panelda 5 ta turadi, tanlov jimgina yo'qolmaydi. Aynan shu 5 tasi jo'natiladi. «Tanlovni bekor qilish» bir bosishda hammasini tozalaydi.

### P36. Filial o'zi jo'natgan pochtani ko'radi (P0)

**Kim:** Filial menejeri va registratori  
**Tayyorgarlik:** Menejer bugun Bosh ofisga pochta jo'natgan, HQ hali qabul qilmagan.

1. «Pochta» → «Rad etilgan»ni ochish.
2. Bosh ofisga jo'natilganlarni topish.
3. Pochtani ochish.
4. HQ qabul qilgach yana ochish.
5. Shu filial registratori bilan takrorlash.

**Kutiladi:** Jo'natilgan pochta alohida (kelganlardan ajratib) ko'rinadi: holati, soni, summasi, manzili. Ichi faqat ko'rish uchun, qabul tugmasi yo'q. HQ qabul qilgach 14 kun «qabul qilingan» bo'lib turadi.

### P37. Kun chegarasi 04:00: 03:50 va 04:10 dagi jo'natmalar (P1)

**Kim:** Admin + filial menejeri + kuryer  
**Tayyorgarlik:** Avval staging'da Operatsiyalar → «Kun tartibi» qiymatini tekshirib yozib olish; 04:00 bo'lishi kerak. Kechasi kutmaslik uchun chegarani vaqtincha hozirgidan 10 daqiqa keyinga qo'yish va sinovdan so'ng qaytarish mumkin.

1. Chegaradan 10 daqiqa oldin menejer 3 ta jo'natadi, kuryer ham 2 ta.
2. Chegaradan 10 daqiqa keyin yana shuncha jo'natadi.
3. Pochtalar sanasi va sonini solishtirish.
4. 00:00 dan keyin, lekin chegaradan oldin jo'natilganini ham ko'rish.

**Kutiladi:** Chegaragacha jo'natilganlar oldingi kun pochtasida, keyingilari yangi kun pochtasida: menejerda ham, kuryerda ham 2 tadan pochta. Yarim tun (00:00) yangi pochta ochmaydi. Ko'rsatilgan sana ish kuniga mos.

### P38. Ikki menejer bir vaqtda «hammasini» jo'natadi (P1)

**Kim:** Bir filialning ikki menejeri  
**Tayyorgarlik:** Filialda 2 ta menejer akkaunti, 40 ta bekor bor.

1. Ikkala menejer deyarli bir vaqtda «Hammasini Bosh ofisga jo'natish»ni bosadi.
2. Ikkala xabarni o'qish.
3. HQ tomonda pochta(lar) sonini va ichini sanash.
4. Ikkinchi menejer birinchisi jo'natgan pochtani ochadi.

**Kutiladi:** Har buyurtma faqat bitta pochtada. Pochta(lar) sonlari yig'indisi 40. Ikkinchi menejer «Boshqa xodim allaqachon jo'natgan» sababini ko'radi. Hamkasbining pochtasini ocha oladi, 403 chiqmaydi.

### P39. Jo'natgan menejer boshqa filialga o'tgach pochta qayerga qaytadi (P1)

**Kim:** Admin + HQ registrator + ikki filial menejeri  
**Tayyorgarlik:** A filial menejeri Bosh ofisga pochta jo'natgan. Keyin admin uni B filialga o'tkazgan va A ga yangi menejer qo'ygan.

1. HQ registrator pochta kartasidagi filial nomini o'qiydi.
2. 2 ta buyurtmani «Filialga qaytarish» qiladi.
3. A va B menejerlari «Rad etilgan» tabini ochadi.

**Kutiladi:** Kartada jo'natgan filial A bo'lib turadi. Qaytarilgan 2 tasi A filialga keladi, B menejeriga emas. A dagi yangi menejer uni ko'radi va qabul qiladi.

### P40. Registratorda «Bosh ofisga jo'natish» (P2)

**Kim:** Filial registratori  
**Tayyorgarlik:** Filialda bekor buyurtmalar bor. Registrator kirgan.

1. «Buyurtmalar» → «Bekor qilingan»ni ochish.
2. Buyurtma belgilash va jo'natish yo'lini qidirish.

**Kutiladi:** Qoida bo'yicha jo'natishni menejer qiladi: registratorda tugma yo'q yoki «buni menejer qiladi» degan izoh bor. Bosilib, keyin «ruxsat yo'q» chiqadigan tugma bo'lmasin.

### P41. Bekorlar chiplari: Barchasi, Kuryerda, Yo'lda, Filialda, Bosh ofisda (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Har bir bosqichda kamida 1 ta bekor buyurtma bor: kuryerda, filialga yo'lda, filialda, Bosh ofisga jo'natilgan, Bosh ofis qabul qilgan.

1. «Bekor qilingan» tabida har chipni navbat bilan bosish.
2. Ro'yxatdagi buyurtmalarning haqiqiy joyini solishtirish.
3. «Barchasi»dagi sonni tekshirish.

**Kutiladi:** Har buyurtma o'z joyiga mos bitta chipda chiqadi. «Barchasi» faqat filialdagilarni emas, hammasini ko'rsatadi yoki nimani ko'rsatayotgani aniq yozilgan. Sonlar qatorlarga teng.

## E. Bosh ofis bekor pochtani qabul qiladi

### P42. 100+ talik filial pochtasini to'liq qabul qilish (P0)

**Kim:** HQ registrator  
**Tayyorgarlik:** Filialdan kelgan 100 tadan ko'p buyurtmali ochiq bekor pochta bor.

1. «Pochta» → «Rad etilgan» → «Pochtalar»dan pochtani ochish.
2. «Barchasini tanlash» → «Pochtani qabul qilish».
3. Javob kechiksa kutib, sahifani yangilash.
4. Yana bir marta qabulni bosib ko'rish.

**Kutiladi:** Hammasi qabul qilinadi, pochta yopiladi va ochiqlar ro'yxatidan chiqadi. Takror bosish «allaqachon qabul qilingan» deydi, qizil xato bermaydi. Buyurtmalar «Bosh ofisda» holatida ko'rinadi.

### P43. Pochtaning bir qismini qabul qilish (P1)

**Kim:** HQ registrator  
**Tayyorgarlik:** Filialdan kelgan 12 talik pochta bor, 3 ta posilka hali yetib kelmagan.

1. 9 tasini belgilab, oynada «Pochtada qolsin»ni tanlab qabul qilish.
2. Ro'yxatda karta sonini o'qish.
3. Ertasi kuni yoki keyinroq qolgan 3 tasini qabul qilish.

**Kutiladi:** Pochta ochiq qoladi, kartada 3 ta va ularning summasi. Belgilanmagan 3 tasi filialga o'z-o'zidan qaytmaydi. Oxirgisi qabul qilingach pochta yopiladi.

### P44. «Filialga qaytarish» va filialning qayta jo'natishi (P1)

**Kim:** HQ registrator + filial menejeri  
**Tayyorgarlik:** Filialdan kelgan 6 talik ochiq pochta bor.

1. HQ 2 tasini belgilab «Filialga qaytarish — 2 ta»ni bosadi.
2. Menejer «Rad etilgan»da qaytgan pochtani topib qabul qiladi.
3. Menejer shu 2 tasini yana Bosh ofisga jo'natadi.
4. HQ qabul qiladi.

**Kutiladi:** Qaytgan pochta filialda «Bosh ofisdan qaytdi» ma'nosidagi belgi va qaysi pochtadan kelgani bilan ko'rinadi. Asl pochtada 4 ta qoladi. Qayta jo'natish yangi pochta bilan to'siqsiz o'tadi. Tarixda har qadam bor.

### P45. Universal qabul: turli pochtalardagi posilkalarni ketma-ket skan (P1)

**Kim:** HQ registrator  
**Tayyorgarlik:** 2 xil filialdan kelgan katta (100+ va 10 talik) pochtalardan jami 20 ta posilka va yorlig'i bor.

1. «Rad etilgan» → «Universal qabul»ni ochish.
2. 20 tasini tez ketma-ket skan qilish.
3. Birini ikkinchi marta skan qilish.
4. Sonlarni va ikkala pochtani tekshirish.

**Kutiladi:** Har skan 1–2 soniyada natija beradi, skan yo'qolmaydi. «Qabul qilindi» 20, takror skan «Allaqachon» 1. Har buyurtma o'z pochtasidan chiqadi, pochtalardagi qoldiq son to'g'ri kamayadi. Oxirgisi skan qilingan pochta yopiladi.

### P46. Universal qabul rad etadigan holatlar (P2)

**Kim:** HQ registrator  
**Tayyorgarlik:** Yorliqlar bor: kuryerda turgan bekor, kutilayotgan (bekor emas) buyurtma, filialga yo'ldagi bekor, marketga topshirilgan bekor, begona QR.

1. Har birini «Universal qabul»da skan qilish.
2. Har birining xabarini o'qish.
3. Buyurtmalar holatini tekshirish.

**Kutiladi:** Har biri «Rad etildi» hisobiga tushadi va har birida o'z sababi sodda tilda yozilgan (nima qilish kerakligi bilan). Hech bir buyurtma holati o'zgarmaydi.

### P47. Menejer jo'natayotgan paytda HQ shu posilkani skan qiladi (P1)

**Kim:** HQ registrator + filial menejeri  
**Tayyorgarlik:** Filialda 80 ta bekor; ulardan 5 tasining yorlig'i HQ da (posilka oldindan yetib kelgan).

1. Menejer hammasini jo'natishni bosadi.
2. HQ shu zahoti 5 tasini Universal qabulda skan qiladi.
3. Jo'natish tugagach 5 ta buyurtma holatini tekshirish.

**Kutiladi:** Skan qilingan 5 tasi «Bosh ofis qabul qildi» holatida qoladi — sekin jo'natish ularni «jo'natilgan»ga qaytarib yubormaydi. Pochtada 75 ta kutadi va son ham 75.

### P48. Ro'yxatda pochta qaysi filialdan kelgani ko'rinadi (P1)

**Kim:** HQ registrator / admin  
**Tayyorgarlik:** Kamida 2 xil filial va 1 ta HQ kuryeridan ochiq bekor pochtalar bor.

1. «Rad etilgan» → «Pochtalar»ni ochish.
2. Har karta/qatordagi «Filial» va jo'natgan odamni o'qish.
3. Telefonda ham ko'rish.

**Kutiladi:** Har pochtada jo'natgan filial va odam nomi yozilgan; hamma qatorda bir xil «Bosh ofis» turmaydi. HQ kuryerinikida kuryer nomi chiqadi. Telefonda ham shu ma'lumot bor.

### P49. HQ kuryeri pochtasida «Filialga qaytarish» yo'q (P2)

**Kim:** HQ registrator  
**Tayyorgarlik:** HQ kuryeri jo'natgan ochiq bekor pochta bor (P14).

1. Pochtani ochish.
2. Mavjud tugmalarni ko'rish.
3. Bir qismini qabul qilish.

**Kutiladi:** «Filialga qaytarish» ko'rsatilmaydi, chunki qaytaradigan filial yo'q. Qabul odatdagidek ishlaydi, qolgani pochtada kutadi.

### P50. Eskirib qolgan va filiallarda qabul qilinmagan pochtalar ko'zga tashlanadi (P1)

**Kim:** Admin / superadmin  
**Tayyorgarlik:** Bir necha kun oldin jo'natilgan, hali qabul qilinmagan bekor pochta bor (HQ ga va filialga bittadan).

1. Admin «Rad etilgan»ni ochadi.
2. Eski pochtani qidiradi.
3. Filialda kutib turgan kuryer pochtasini topadi.

**Kutiladi:** Necha kundan beri kutayotgani yozilgan va ajralib turadi. Admin filiallarda yotib qolgan kuryer pochtalarini ham topa oladi, faqat HQ ga kelganlarni emas.

### P51. Skan bilan bo'shagan pochta (P1)

**Kim:** HQ registrator  
**Tayyorgarlik:** 3 talik ochiq pochta bor. Uning sahifasi bitta tabda ochiq.

1. Ikkinchi tabda 3 tasini Universal qabulda skan qilish.
2. Birinchi tabni yangilash.
3. Ro'yxatga qaytish.

**Kutiladi:** Pochta ichida begona (shu viloyatdagi boshqa) buyurtmalar chiqib qolmaydi — «hammasi qabul qilingan» deyiladi. Ro'yxatda 0 talik osilib qolgan karta yo'q.

## F. Yangi pochta: jo'natish va qabul

### P52. «Bugungi» tabi tez ochiladi va to'g'ri (P1)

**Kim:** Admin va HQ registrator  
**Tayyorgarlik:** Staging'da bir necha viloyat bo'yicha yangi (jo'natilmagan) pochtalar bor.

1. «Pochta»ni ochish, vaqtini o'lchash.
2. Boshqa tablarga o'tib qaytish.
3. Bitta viloyat pochtasini ochib sonini solishtirish.

**Kutiladi:** Sahifa xatosiz ochiladi, qabul qilinadigan vaqtda (taxminan 3 soniyagacha) ma'lumot chiqadi. Tablar orasida yurganda osilib qolmaydi. Kartadagi son ichidagi qatorlarga teng.

### P53. Filialga 100 ta buyurtmali pochta jo'natish va qayta bosish (P1)

**Kim:** HQ registrator / admin  
**Tayyorgarlik:** Bitta viloyatga 100 talik yangi pochta tayyor, u yerda faol filial bor.

1. Pochtani ochib 90 tasini tanlash.
2. «Pochtani jo'natish — 90 ta» → «Manzilni tanlang» → filial.
3. Javob kelguncha yana bosish yoki sahifani yangilab qayta urinish.
4. Filialda ko'rish.

**Kutiladi:** 90 tasi bitta pochta bo'lib ketadi, 10 tasi yangi pochtada qoladi. Takror bosish ikkinchi jo'natma yaratmaydi. Yarmi jo'natilib, yarmi eski joyda qolib ketmaydi. Filial menejeri aynan 90 ta ko'radi.

### P54. 100 talik yangi pochtani to'liq qabul qilish va qayta bosish (P0)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Bosh ofisdan kelgan 100 talik pochta «Bugungi» tabida turibdi.

1. Pochtani ochib hammasini tanlash.
2. Qabul qilishni bosish.
3. Kechiksa sahifani yangilash.
4. Yana bir marta qabul qilishga urinish.

**Kutiladi:** 100 tasi filial qo'liga o'tadi, pochta «qabul qilingan» bo'ladi. Ikkinchi urinish «allaqachon qabul qilingan» deydi — «pochta topilmadi» yoki umumiy xato chiqmaydi. Amal bajarilgan bo'lsa, ekranda xato deb ko'rsatilmaydi.

### P55. Qisman qabul va sahifa ochiq turganda qo'shilgan buyurtmalar (P0)

**Kim:** Filial menejeri + HQ registrator  
**Tayyorgarlik:** 20 talik yo'ldagi pochta menejerda ochiq. Shu paytda HQ registrator shu filialga yana 3 ta buyurtma jo'natadi (o'sha pochtaga tushsa).

1. Menejer sahifani yangilamasdan 15 tasini belgilab qabul qiladi.
2. Tasdiq matnini o'qiydi.
3. Pochtani yangilab qolganini ko'radi.

**Kutiladi:** 15 tasi qabul qilinadi. Qolgan 5 tasi va keyin qo'shilgan 3 tasi jimgina «kelmagan» deb belgilanmaydi — yo'lda turadi va pochta ochiq qoladi. «Kelmagan» faqat menejer aniq tanlaganda qo'yiladi. Pochta soni haqiqiy qoldiqqa teng.

### P56. Yangi pochtani skan bilan qabul qilish (P1)

**Kim:** Filial menejeri  
**Tayyorgarlik:** Filialga yo'ldagi 2 ta pochta va 10 ta yorliq bor. Yana bitta boshqa filialga ketgan buyurtma yorlig'i bor.

1. Skaner orqali 10 tasini ketma-ket qabul qilish.
2. Birini takror skan qilish.
3. Boshqa filial yorlig'ini skan qilish.
4. Ikkala pochta qoldig'ini ko'rish.

**Kutiladi:** Har skan bitta buyurtmani qabul qiladi va son o'zgaradi. Takrorda «allaqachon qabul qilingan». Begona filialnikida aniq rad sababi. Registrator bu amalni qila olmasligi ham tushunarli yozilgan.

### P57. Menejer «Kelmagan» deydi, Bosh ofis tasdiqlaydi (P1)

**Kim:** Filial menejeri + HQ registrator  
**Tayyorgarlik:** Yo'ldagi pochtada jismonan yetib kelmagan 2 ta posilka bor.

1. Menejer 2 tasini «Kelmagan — qaytarish» qilib so'rov yuboradi.
2. HQ «Qaytarish» tabida «Filial: … — kelmagan» guruhini topadi.
3. «Tasdiqlash»ni bosadi.
4. Buyurtmalar qayerda ekanini tekshiradi.

**Kutiladi:** So'rov filial nomi bilan HQ ga tushadi, filial menejerining o'zi tasdiqlay olmaydi. Tasdiqdan keyin 2 tasi Bosh ofisdagi yangi pochtaga qaytadi va qayta jo'natsa bo'ladi. Filial pochtasi osilib qolmaydi.

### P58. Bosh ofis «kelmagan» so'rovini rad etadi (P1)

**Kim:** HQ registrator + filial menejeri  
**Tayyorgarlik:** Menejer 1 ta buyurtmani «kelmagan» deb yuborgan, keyin posilka topilgan.

1. HQ «Qaytarish» tabida «Rad etish»ni bosadi.
2. Menejer pochtani qayta ochadi.
3. Topilgan buyurtmani qabul qiladi.

**Kutiladi:** Buyurtma filial pochtasida yo'lda qoladi, «kelmagan» belgisi yo'qoladi. Menejer uni odatdagidek qabul qiladi. «Qaytarish» tabidagi son kamayadi.

### P59. Kuryerga 100 ta buyurtma biriktirish va takror urinish (P1)

**Kim:** Filial menejeri + kuryer  
**Tayyorgarlik:** Filialda qabul qilingan 100 ta buyurtma va faol kuryer bor.

1. «Kuryerga biriktirish»da 100 tasini tanlab kuryerni belgilash.
2. Javob kechiksa yoki darhol yana bir marta biriktirish.
3. Kuryer «Bugungi» tabini ochadi.

**Kutiladi:** Biriktirish o'tadi. Takror bosilsa shu kuryerga «allaqachon biriktirilgan» deyiladi, «holati mos emas» chiqmaydi. Kuryerda 100 talik bitta pochta bor; ichi ochilmaydigan yoki yo'q pochtaga tushgan buyurtma qolmaydi.

### P60. Ikki xodim bitta buyurtmani ikki xil kuryerga biriktiradi (P2)

**Kim:** Filial menejeri + admin  
**Tayyorgarlik:** Filialda 5 ta buyurtma, 2 ta kuryer. Ikki xodimda shu 5 tasi ochiq va tanlangan.

1. Menejer A kuryerga, admin B kuryerga deyarli bir vaqtda biriktiradi.
2. Ikkala kuryer ro'yxatini tekshirish.

**Kutiladi:** Har buyurtma faqat bitta kuryerda. Kechikkan xodim qaysi buyurtma kimga berilganini aytadigan xabar oladi. Ikkala kuryer pochtasidagi sonlar o'z ichiga mos.

### P61. Kuryer pochtani hammasini, bir qismini va skan bilan qabul qiladi (P1)

**Kim:** Filial kuryeri (telefon)  
**Tayyorgarlik:** Kuryerga 3 ta alohida pochta berilgan (30, 10 va 5 talik).

1. 30 taligini hammasini tanlab qabul qilish va darhol yana bosib ko'rish.
2. 10 taligidan 7 tasini qabul qilish.
3. 5 taligini QR skan bilan qabul qilish.
4. «Kutilmoqda» ro'yxatini sanash.

**Kutiladi:** Qabul qilinganlar «Kutilmoqda»ga o'tadi (30 + 7 + 5). Qolgan 3 tasi pochtada turadi va son 3 deb yoziladi, o'z-o'zidan «kelmagan» bo'lmaydi. Takror bosish xato bermaydi.

### P62. Kuryer «Kelmadi» dedi, lekin posilka topilib sotildi (P1)

**Kim:** Filial kuryeri + menejer  
**Tayyorgarlik:** Kuryer pochtasida 3 ta buyurtma bor.

1. Kuryer 3 tasini «Kelmagan — qaytarish» qilib so'rov yuboradi.
2. Menejer 1-sini tasdiqlaydi, 2-sini rad etadi.
3. Kuryer 3-sini topib sotadi.
4. Menejer eski sahifada 3-sini tasdiqlashga urinadi.

**Kutiladi:** 1-si filialga qaytadi. 2-si kuryerda «Kutilmoqda», belgisi yo'q. 3-si sotilgan bo'lib qoladi: menejerga «buyurtma allaqachon sotilgan» ma'nosidagi aniq xabar chiqadi, sotuv va pul buzilmaydi.

### P63. 100 ta qaytarish so'rovini birdan tasdiqlash va takrorlash (P2)

**Kim:** HQ registrator / filial menejeri  
**Tayyorgarlik:** «Qaytarish» tabida 100 tagacha so'rov to'plangan.

1. Hammasini tanlab «Tasdiqlash»ni bosish.
2. Javobni kutmasdan yana bosish yoki sahifani yangilab qayta urinish.
3. Tab sonini tekshirish.

**Kutiladi:** Hammasi ko'rib chiqiladi. Takrorda «allaqachon ko'rib chiqilgan» deyiladi, «topilmadi» xatosi chiqmaydi. Tab soni 0 bo'ladi va bo'sh holat matni chiqadi.

### P64. Kechagi, yarmi qabul qilingan pochta «Bugungi»da qanday ko'rinadi (P2)

**Kim:** Filial kuryeri va menejeri  
**Tayyorgarlik:** Kecha jo'natilgan 10 talik pochtaning 6 tasi qabul qilingan. Yana bitta pochtada qabul qilinadigan buyurtma qolmagan.

1. «Bugungi» tabini ochish.
2. Eski pochta belgisi, sanasi va sonini o'qish.
3. Bo'sh qolgan pochtani ochib yopishga urinish.

**Kutiladi:** Eski pochta «Yangi» deb aldamaydi: sanasi va qolgan soni (4 ta) yozilgan. Ichida buyurtma qolmagan pochta ro'yxatda osilib qolmaydi yoki uni yopish yo'li bor.

## G. Umumiy

### P65. Tab sonlari ichidagi ro'yxatga teng va sahifa bir qismi ishlamasa ham ochiladi (P1)

**Kim:** Kuryer, menejer, registrator, HQ registrator, admin  
**Tayyorgarlik:** Har rolda Bugungi, Qaytarish, Rad etilgan va Eski tablarida ma'lumot bor.

1. Har rol bilan kirib har tabdagi sonni yozib olish.
2. Tabni ochib kartalarni, kartani ochib buyurtmalarni sanash.
3. Bitta jo'natish va bitta qabuldan keyin sonlarni qayta ko'rish.

**Kutiladi:** Tabdagi son = kartalar soni; kartadagi son va summa = ichidagi qatorlar. Amaldan keyin sonlar sahifani qo'lda yangilamasdan to'g'rilanadi. Bitta pochta ma'lumoti kelmasa ham qolgan ro'yxat ko'rinadi.

### P66. Matnlar uch tilda va xato xabarlari tushunarli (P1)

**Kim:** Kuryer va menejer  
**Tayyorgarlik:** Til sozlamasini o'zgartirish mumkin. Bekor buyurtmalar va bitta jo'natib bo'lmaydigan buyurtma bor (P07).

1. uz, ru, en tillarida «Bekor qilingan» va «Rad etilgan» sahifalarini ochish.
2. Har tilda tasdiq oynasi, muvaffaqiyat, kechikish va «jo'natilmadi» oynasini ko'rish.
3. 390 px va 1440 px, yorug' va qorong'i ko'rinishda qarash.

**Kutiladi:** Tarjima qilinmagan kalit, aralash til yoki texnik matn (timeout, 500, post, branch) yo'q. Bir xil ish hamma joyda bir xil nomlanadi. Uzun ruscha matnlar tugmadan chiqib ketmaydi.

### P67. Ochiq pochtasi bor kuryerni ko'chirish yoki faolsizlantirish (P1)

**Kim:** Admin / superadmin  
**Tayyorgarlik:** Sinov kuryerida 3 ta jo'natilmagan bekor va 1 ta ochiq rad etilgan pochta bor.

1. Kuryerni boshqa filialga o'tkazishga urinish.
2. Filialdan chiqarishga urinish.
3. Akkauntini faolsizlantirish.
4. Menejer bilan kirib ochiq pochtani qabul qilish va qo'lidagi 3 ta bekorni topish.
5. Kuryerni qayta faollashtirish.

**Kutiladi:** 1–2: ruxsat berilmaydi, xabarda qaysi pochta va nechta buyurtma to'sayotgani yozilgan. 3: faolsizlantirilsa ham ochiq pochta filialda ko'rinadi va qabul qilinadi; qo'lidagi 3 tasi menejer ro'yxatida «Kuryerda» bo'lib turadi va yo'qolmaydi. Natija batafsil yozib olinadi, chunki 3-qadam qoidasi hali belgilanmagan.

### P68. Logist pochta amallarini bajara olmaydi (P2)

**Kim:** Logist  
**Tayyorgarlik:** Logist akkaunti bitta viloyatga biriktirilgan. Shu viloyat va begona viloyat pochtalari havolasi ma'lum.

1. Menyuda «Pochta» bo'limini qidirish.
2. Pochta havolasini to'g'ridan-to'g'ri ochish.
3. Begona viloyat pochtasi havolasini ochish.

**Kutiladi:** Menyuda «Pochta» yo'q. Havola bilan jo'natish yoki qabul qilish mumkin emas, tushunarli xabar chiqadi. Begona viloyat mijozlari va pul summalari ko'rinmaydi.

### P69. Market o'z bekor buyurtmasining yo'lini to'g'ri ko'radi (P2)

**Kim:** Market  
**Tayyorgarlik:** Market buyurtmasi bekor qilingan va P03 → P19 → P29 → P42 yo'lidan o'tmoqda.

1. Har bosqichdan keyin market buyurtma tafsilotini ochadi.
2. Holat va tarixni o'qiydi.
3. Oxirida «Bekor qilinganlar»dan olish mumkinligini ko'radi.

**Kutiladi:** Holat va joy har bosqichda haqiqatga mos: kuryerda, filialda, Bosh ofisda. Bir amal tarixda ikki marta yozilmagan (takror bosish bo'lgan bo'lsa ham). Ichki pochta amallari tugmasi ko'rinmaydi. Olish faqat posilka topshirishga tayyor bo'lganda chiqadi.

### P70. Pochta tarixi, jurnal va bitta buyurtma ikki joyda bo'lmasligi (P2)

**Kim:** Superadmin  
**Tayyorgarlik:** P32 va P42 bajarilgan (150+ talik pochta jo'natilgan va qabul qilingan). Filialda bitta buyurtma hali qabul qilinmagan bekor pochtada turibdi.

1. Faoliyat jurnalida jo'natish va qabul yozuvini topib sonini o'qish.
2. Jarayon yarmida qabul qilinmagan buyurtmani qaytarish partiyasiga qo'shishga urinish.
3. Filial va Bosh ofis xodimida bildirishnoma kelganini tekshirish.

**Kutiladi:** Jurnalda to'liq son (150+) ko'rinadi, faqat 10 ta emas. Pochtadagi buyurtma partiyaga qo'shilmaydi, sababi yozilgan. Bekor pochta bo'yicha bildirishnoma hozir yo'q bo'lsa, natijaga kamchilik deb yoziladi.

## K. Qabul qilinmagani qaytadi va «Qabul va yaratish» tanlovi (2026-12-20)

### P71. Kuryer pochtasida kelmagani kuryerning bekorlariga qaytadi (P0)

**Kim:** HQ registrator + HQ kuryeri  
**Tayyorgarlik:** HQ kuryeri 10 ta bekorni Bosh ofisga jo'natgan.

1. HQ 8 tasini belgilab (skanerlab) qabul qiladi.
2. Oynada qolgan 2 tasi raqami va kimga qaytishini o'qib tasdiqlaydi.
3. Kuryer «Bekor qilingan» tabini ochadi.
4. Kuryer «Rad etilgan»da shu pochtani ko'radi.

**Kutiladi:** Pochta yopiladi, 8 tasi «Bosh ofisda». 2 tasi kuryerning «Bekor qilingan» ro'yxatida, har birida «Qabul qilinmadi», sana-vaqt, pochta raqami va kim olmagani yozilgan. Yopilgan pochtada «8 ta qabul qilindi · 2 ta qabul qilinmadi» va aynan qaysilari. Buyurtma tarixida ham shu qator bor.

### P72. Filial pochtasida kelmagani filial bekorlariga qaytadi (P0)

**Kim:** HQ registrator + filial menejeri  
**Tayyorgarlik:** Filial menejeri 12 ta bekorni Bosh ofisga jo'natgan.

1. HQ 9 tasini qabul qiladi, qolgani «filialga qaytadi»ni tasdiqlaydi.
2. Menejer «Bekor qilingan» → «Filialda»ni ochadi.
3. Menejer 3 tasini yana jo'natadi.

**Kutiladi:** 3 tasi filialda «Qabul qilinmadi» belgisi bilan turadi (kuryer qo'liga o'tib ketmaydi). Qayta jo'natilgach belgi yo'qoladi va yangi pochtada ko'rinadi.

### P73. Pochtaning hech biri kelmagan (P1)

**Kim:** HQ registrator  
**Tayyorgarlik:** 5 talik ochiq bekor pochta bor, posilkalar kelmagan.

1. Hech narsa tanlamasdan qabul oynasini ochish.
2. Hammasini «qabul qilinmadi» deb tasdiqlash.

**Kutiladi:** Hammasi jo'natuvchiga qaytadi, pochta yopiladi: «0 ta qabul qilindi · 5 ta qabul qilinmadi».

### P74. Qolganini keyinroq qabul qilish (P1)

**Kim:** HQ registrator  
**Tayyorgarlik:** 10 talik ochiq pochta, 4 ta posilka yo'lda.

1. 6 tasini belgilash.
2. Oynada «Pochtada qolsin»ni tanlab tasdiqlash.
3. Keyin qolgan 4 tasini qabul qilish.

**Kutiladi:** Birinchi qabuldan keyin pochta 4 ta bilan ochiq, hech narsa qaytmaydi. Ikkinchisidan keyin yopiladi.

### P75. Universal qabul avvalgidek: qolganiga tegilmaydi (P0)

**Kim:** HQ registrator + kuryer  
**Tayyorgarlik:** Kuryerning 5 talik ochiq bekor pochtasi bor.

1. Universal qabulda 2 tasini skan qilish.
2. Pochtani va kuryer ro'yxatini ochish.

**Kutiladi:** 2 tasi qabul qilinadi, pochta 3 ta bilan ochiq qoladi. Kuryerga hech narsa qaytmaydi, belgi chiqmaydi.

### P76. «Qabul va yaratish»: bugungi buyurtmalar tanlangan holda ochiladi (P0)

**Kim:** HQ registrator  
**Tayyorgarlik:** Marketning 5 ta yangi buyurtmasi bor.

1. Market ichiga kirish.
2. Bittasini belgidan chiqarish.
3. Qabul qilish.

**Kutiladi:** Kirganda 5 tasi ham tanlangan. 4 tasi qabul qilinadi, belgidan chiqarilgani ro'yxatda qoladi.

### P77. «Qabul va yaratish»: qidiruvda faqat topilganlar tanlanadi (P0)

**Kim:** HQ registrator  
**Tayyorgarlik:** Marketning 5 ta yangi buyurtmasi bor.

1. Tanlovni tozalash, qidiruvga bitta raqam yozish.
2. Pastdagi tanlash tugmasini bosish.
3. Qabul oynasidagi sonni o'qish.
4. Qidiruvni tozalash.

**Kutiladi:** Faqat topilgan 1 tasi tanlanadi va qabul qilinadi. Ko'rinmagan tanlanganlar bo'lsa soni yozilgan, lekin qabulga kirmaydi.

## L. Universal qabul kuryer qo'lidagi bekorni ham oladi (2026-12-21)

Ega 2026-12-21: «kurier qo'lida bo'lsa ham qabul qilaversin!» (BE #1061, FE #636). Kuryer→filial pochtasida yo'lda turgan buyurtma avvalgidek rad etiladi.

### P78. Kuryerdagi bekor, pochtaga solinmagan (P0)

**Kim:** HQ registrator  
**Tayyorgarlik:** Bosh ofis kuryerida bekor buyurtma bor, u hech qaysi pochtaga solinmagan.

1. Universal qabulda skan qilish.
2. Kuryerning bekorlar ro'yxatini ochish.

**Kutiladi:** «Kuryerdan qabul qilindi: Ism» (viloyat kuryerida «· Filial» ham). Buyurtma kuryer ro'yxatidan chiqadi, Bosh ofisda turadi. Qayta skan qilinsa «allaqachon bosh ofisda».

### P79. Qabul qilinmay kuryerga qaytganini skan qilish (P0)

**Kim:** HQ registrator + kuryer  
**Tayyorgarlik:** Kuryerning 3 talik bekor pochtasi. Universal qabulda 2 tasi olingan, qolgani «Hech biri kelmadi» bilan kuryerga qaytarilgan.

1. Kuryer ro'yxatida qaytganini ko'rish.
2. Uni universal qabulda skan qilish.

**Kutiladi:** Qaytgani «Qabul qilinmadi · Bosh ofis · Pochta №… · vaqt» belgisi bilan turadi. Skandan keyin u qabul qilinadi va kuryer ro'yxatidan chiqadi.

### P80. Universal qabul tarixda (P1)

**Kim:** Bosh ofis xodimi  
**Tayyorgarlik:** Filialdan va kuryerdan pochtasiz skan qilingan bekor buyurtmalar.

1. Buyurtma tafsilotida «Buyurtma tarixi»ni ochish.

**Kutiladi:** Bitta qator: «Ro'yxatchi … bekor buyurtmani kuryerdan (Ism) / filialdan (Filial) skaner bilan bosh ofisga qabul qildi», belgisi «Skaner bilan qabul qilindi». Alohida «tahrirladi» qatori va inglizcha izoh bo'lmaydi. «Qaytarish yo'li»da «Qabul qilindi — Bosh ofis» qadami bor.

## M. Bekor pochta qabuli tezligi (2026-12-22)

Staging'da filial 150 talik bekor pochtani 9,75 s da qabul qildi. Logistics har buyurtmaga alohida `order.update` yuborardi. Har biri esa tranzaksiya ichida filial nomini 2 marta va kuryer ismini 1 marta boshqa servisdan so'rardi. Natijada har buyurtmaga 4 ta RMQ aylanishi bo'lardi.

Endi buyurtmalar 100 tadan `order.update_many` bilan ketadi. Nomlar to'plamda bir marta so'raladi. Har buyurtma avvalgidek o'z tranzaksiyasi va qulfi bilan yoziladi.

Lokal o'lchov (haqiqiy Postgres, RMQ aylanishi taqlid, `cancelled-post-receive.bench.pg.spec.ts`):

| Holat | Eski yo'l | Yangi yo'l |
|---|---|---|
| 150 ta, aylanish 10 ms | 1,17 s | 0,53 s |
| 150 ta, aylanish 50 ms | 4,53 s | 1,00 s |
| 300 ta, aylanish 50 ms | 9,20 s | 1,53 s |

Logistics logida har qabulning bosqichlari chiqadi: «bekor pochta qabuli #N: … jami X ms (tayyorlash, yozish, qaytarish va yopish)».

### P81. 150 talik bekor pochtani filial menejeri qabul qiladi (P0)

- **Rol:** filial menejeri.
- **Qadamlar:** 150 talik bekor pochtani oching, «Barchasini tanlash», «Qabul qilish».
- **Kutiladi:** 3 s dan kam. Natija xabari «150 ta qabul qilindi». Pochta yopiladi, logda «jami … ms».

### P82. 300 talik pochta (P1)

- **Qadamlar:** P81 dagidek, 300 ta.
- **Kutiladi:** 10 s ga yetmaydi; hammasi qabul.

### P83. Qisman qabul va «kelmadi» (to'plam bilan qaytarish) (P0)

- **Qadamlar:** 150 tadan 140 tasini tanlang, qolgan 10 tasini «Kelmadi» qiling.
- **Kutiladi:** 140 ta qabul, 10 tasi jo'natuvchiga «Qabul qilinmadi» belgisi bilan qaytadi, pochta yopiladi. Tarixda har buyurtmada bitta qator.

### P84. Shu payt boshqa xodim bittasini qaytargan (P1)

- **Qadamlar:** qabuldan oldin bitta buyurtma holatini boshqa oynadan o'zgartiring.
- **Kutiladi:** qolgani qabul, o'sha bittasi «o'zgardi» sababi bilan. Pochta ochiq qoladi.

## Staging natijalari 2026-12-22 (BE 87eec0c4, FE 8a0633b6)

Hammasi ekran orqali bajarildi. Hisoblar: HQ registrator 9, Bosh ofis kuryeri 721 (telefon ko'rinishi), menejer 578 (sinov vaqtida filial 6 da, keyin filial 4 ga qaytarildi). Yangi TEST buyurtmalar: EL-101449 … EL-101452 («TEST Claude F Market K1»). Filial yo'li uchun №328 dagi 150 ta TEST bekor ishlatildi.

| Ssenariy | Natija |
|---|---|
| «Faqat bekorlar» (FE #629), 721 da EL-101449 | O'TDI: «Bekorlar bajarildi / 1 ta buyurtma bekor qilindi.», «Kun yakunlandi» yo'q |
| 721: 4 tasini bekor qilib, 3 tasini belgilab jo'natish | O'TDI: №331 da 3 ta; EL-101452 kuryerda qoldi |
| P78 kuryerdagi bekor (EL-101452) | O'TDI: «Kuryerdan qabul qilindi: TEST Claude Sekin Internet Kuryer»; qayta skan qilinganda «allaqachon» |
| P75 №331 dan 2 tasi skan | O'TDI: «Pochta №331 dan qabul qilindi», pochta ochiq qoldi |
| P73/P71 «Hech biri kelmadi» (EL-101451) | O'TDI: 721 ro'yxatida «Qabul qilinmadi · Bosh ofis · Pochta №331»; karta «1 tasi qabul qilinmadi» |
| P79 qaytganini skan qilish (EL-101451) | O'TDI: kuryerdan qabul qilindi, ro'yxatdan chiqdi |
| Filial 6: №328 qabuli (150 ta) | O'TDI, lekin 9,75 s — 10 s chegarasiga yaqin |
| P72 filial: №332 (6 ta), 3 tasi skan, qolgani «kelmadi» | O'TDI: filialda 3 tasi belgi bilan; filial kartasi «3 tasi qabul qilinmadi» |
| Filialdagi bekor, pochtasiz (EL-101445) | O'TDI: «… filialidan qabul qilindi», filial ro'yxatidan chiqdi |
| P80 tarix | XATO → tuzatildi: alohida «tahrirladi» qatori inglizcha izoh bilan, skaner qatori «bekor qildi» + «Cancelled Hq Scan Received». BE #1063 + FE #638 |
| 721 bildirishnomalari | «Buyurtma kuryerga biriktirildi» → `/inbox/<id>` tafsilot → «Buyurtmani ochish» → `/orders/edit/<id>`. Buyurtma Bosh ofisga o'tgan bo'lsa «Bu ma'lumotni ko'rishga ruxsatingiz yo'q» chiqadi: to'g'ri, lekin sababi yozilmagan |

Kuzatuvlar (tuzatilmadi):

- Kuryerga «buyurtma qabul qilinmay qaytdi» degan bildirishnoma kelmaydi, faqat ro'yxatdagi belgi bor.
- Filialning «Bosh ofisga jo'natilgan» chipidagi son faqat kutilayotganlarni sanaydi (0), ro'yxatda esa yopilgan pochtalar ham turadi.
- Yopilgan pochta kartasidagi «qabul qilinmadi: №EL-…» ro'yxati keyin skan qilinganlarni ham ko'rsataveradi (o'sha paytdagi holat).
- Bekorlar ro'yxatidagi katakchalarning ekran o'quvchi nomi ichki raqam bilan («№1452 ni tanlash»), EL- bilan emas.

## Ro'yxatdan tashqari xavflar

Ssenariylar yozilganda topilgan, alohida qarash kerak bo'lgan joylar.

1. Tashqi yetkazuvchi (carrier) API: `POST /carrier/returns` (apps/api-gateway/src/carrier-gateway.controller.ts, taxminan 1315–1345-qatorlar) xuddi shu jo'natish buyrug'ini chaqiradi, lekin yangi `skipped` va `failed` ro'yxatlarini o'qimaydi. Bir qismi jo'natilmasa ham tashqi tizimga hamma id uchun «tayyor» deb javob beradi. U yerda kutish vaqti ham 20 soniya, 60 emas. Tuzatish va unit test kerak. **Holati: tuzatildi (hamkorga aniq 503 qaytadi).**
2. Bitta filialning ikki menejeri: jo'natish qulfi odam bo'yicha (`canceled_send:<senderId>`), filial bo'yicha emas. Ikkalasi bir vaqtda «hammasini» bossa, bir buyurtmani ikkalasi ham o'qishi mumkin; oxirgi yozuv yutadi va bitta pochtaning soni oshib qoladi. P38 buni qo'lda ushlashi qiyin — haqiqiy bazada (pg) parallel test kerak. **Holati: tuzatildi (yozuv himoyasi + test).**
3. Baza ulanishlari tugab qolish xavfi: yangi qulf (`withBulkLock`) butun amal davomida bitta ulanishni band qiladi va 30 soniyagacha kutadi, ish esa ikkinchi ulanishni so'raydi. Sukutdagi `DB_POOL_MAX` 10 ta. Ertalab ko'p filial birdan jo'natsa yoki qayta bossa, butun logistics xizmati to'xtashi mumkin. Yuklama testi qilinmagan. **Holati: tuzatildi (bir vaqtda ko'pi bilan 5 ta ommaviy amal, kutayotgani baza ulanishini band qilmaydi).**
4. Kuryerning qisman sotuvdan qolgan qismi: ro'yxatda ko'rinishi, QR skan bilan belgilanishi, «Hammasini jo'natish» soniga kirishi uch xil yo'ldan hisoblanadi. Uchala son tengligi kodda isbotlanmagan (P13 faqat bitta holatni ko'radi).
5. Kuryer buyurtmani qaytarish (rollback) orqali «bekor, jo'natilgan» holatiga o'tkazganda ham shu jo'natish buyrug'i ishlaydi (order-lifecycle.service.ts, taxminan 7435-qator). Yangi qisman natija (`skipped`/`failed`) u yerda tekshirilmaydi. **Holati: tekshirildi: bitta buyurtma jo'natilmasa amal xato beradi.**
6. Akkauntni faolsizlantirish (`setUserStatus`) kuryer yoki menejer qo'lidagi bekorlarni va ochiq pochtani tekshirmaydi, faqat sessiyani yopadi. Filialga o'tkazish va chiqarishda bunday tekshiruv bor. Faolsizlantirilgan kuryerning bekorlarini kim va qaysi tugma bilan yig'ib olishi belgilanmagan — ega qarori kerak.
7. Filialni nofaol qilish yoki o'chirish tekshiruvi (`order.branch_can_delete`) «Bekor qilingan» buyurtmalarni yakunlangan deb hisoblaydi va faqat buyurtmaning o'z filialiga qaraydi, hozir kim ushlab turganiga emas. Omborida jo'natilmagan bekor posilkalar turgan filialni yopib qo'yish mumkin; ochiq bekor pochtalar ham tekshirilmaydi.
8. Menejerning «Bugungi» ro'yxati 100 ta pochta bilan cheklangan. 100 tadan ko'p ochiq pochta bo'lsa qolgani ko'rinadimi va foydalanuvchiga aytiladimi — tekshirilmagan.
9. Pochtaning viloyati birinchi buyurtma viloyatidan olinadi. Bir necha viloyat buyurtmasi bor kuryer pochtasi faqat bitta viloyat filtrida topiladi, kuryerga qaytganda viloyat bo'yicha bir necha pochtaga bo'linadi, logist ko'radigan doira ham shunga bog'liq. Bu aralash holat uchun alohida sinov yo'q.
10. Bildirishnomalar: faqat filialga partiya yetib kelgani haqida xabar bor. Bekor pochta jo'natilganda, qabul qilinganda, qaytarilganda yoki kunlab qolib ketganda hech kimga xabar bormaydi. Kimga, qachon va qaysi kanalda yuborish — ega qarori.
11. Eski frontend va yangi backend aralash davri: telefonda keshlangan ilova eski «qisman qabul» so'rovini yuboradi va yangi sonlarni tushunmaydi. Reliz kuni eski sahifa ochiq turgan holat (belgilanmaganlar qayerga ketadi) alohida sinalmagan. Migratsiya 1716000000298 dan oldin va keyingi holat ham shu jumladan.
12. Production'dagi eski osilib qolgan ochiq bekor pochtalar (507, 1562, 2326, 2206, 2205, 1981, 1318, 247) va 31 ta eski yo'ldagi pochta: tuzatish ularni o'zi yopmaydi. Tozalash tartibi, kim tasdiqlashi va soni noto'g'ri saqlangan eski pochtalarni qayta hisoblash rejasi yo'q.
13. Rad etilgan pochta bo'yicha Excel hisobot, chek va yorliq chop etish ko'rilmagan: yangi «qolgan son» va yangi jo'natgan filial maydonidan keyin ulardagi son va summa to'g'ri chiqadimi, noma'lum.
14. Hamkorlar va sayt integratsiyalariga (tashqi do'kon, Rizo, BeePost) yuboriladigan status xabarlari: 100–150 ta buyurtma birdan jo'natilganda yoki amal takrorlanganda takror yoki kechikkan xabar ketishi tekshirilmagan.
15. Buyurtma hali pochtada turganda marketga «bekorni topshirish» (QR/PIN) qilinsa nima bo'lishi: pochta soni kamayadimi, pochta yopiladimi, qabul tugmasi xato beradimi — hech kim ko'rmagan.
16. O'rnatilgan ilova (PWA) oflayn holati: internet yo'qligida bosilgan jo'natish navbatga tushadimi, keyin o'zi takrorlanadimi va ikki marta ketmaydimi — tekshirilmagan. P09 faqat oddiy brauzer uzilishini qamraydi.
17. `post/check/cancel` yo'li va BRANCH rolli akkaunt (rad etilgan pochtani o'qiy oladi, lekin qabul qila olmaydi) bo'yicha ekran va xabarlar ko'rilmagan. Eski skan yo'llarining boshqa rollar uchun himoyasi ham alohida ruxsat testini talab qiladi.
18. Global qidiruv va statistika: yangi ochilgan, bo'shab o'chirilgan yoki filiali o'zgargan pochtalar qidiruv indeksida va qaytarishlar statistikasida (kuryer, filial va ombor sonlari) to'g'ri yangilanishi tekshirilmagan.
19. Brauzer sahifani avtomatik tarjima qilgan holat (Chrome tarjimasi) yangi tasdiq va «jo'natilmadi» oynalarida sinalmagan. Ilgari kuryer va marketda aynan shu sabab «Kutilmagan xato» chiqqan edi.
20. Umumiy server yuklamasi: 60 soniyalik yangi kutish vaqti oldidagi server (proksi) chegaralari bilan mos ekanini repo fayllaridan tasdiqlab bo'lmadi. Staging'da 150+ talik jo'natishda xato 60 soniyadan oldin proksidan kelmasligini alohida o'lchash kerak.
