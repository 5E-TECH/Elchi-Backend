# Frontend Changelog & Action Items

> **Maqsad.** Backend audit/hardening jarayonida frontend'ga taalluqli har bir
> o'zgarishni shu yerda yozib boramiz: yangi/o'zgargan endpointlar, kontrakt
> (request/response) o'zgarishlari, va frontend bajarishi kerak bo'lgan ishlar.
>
> To'liq integratsiya qo'llanmasi: [`FRONTEND_INTEGRATION_GUIDE.md`](./FRONTEND_INTEGRATION_GUIDE.md).
> Qoplama holati: [`COVERAGE_REPORT.md`](./COVERAGE_REPORT.md).
> Backend tomon jurnali: [`../audit/AUDIT_LOG.md`](../audit/AUDIT_LOG.md).
>
> **Action item turi:** 🆕 yangi endpoint · ✏️ kontrakt o'zgardi · ⚠️ breaking change ·
> 🔧 frontend tuzatishi kerak · 🟢 info (o'zgarish shart emas, faqat xabardorlik uchun).

---

## Format

Har yozuv: `[sana] [tur] [servis] — tavsif → frontendda nima qilish kerak`.

---

## Yozuvlar

<!-- Yangi yozuvlar shu yerga (eng yangisi tepada) -->

### 2026-12-24 — Elchi Tezkor BE-03 PR-C: fon ishlari (J-02/J-06/J-07/J-08), qo'lda rejim (J-35, DP-09)

Deploy: **api-gateway**, **dispatch-service**, **order-service** (`libs/common`), migratsiya `1716000000311` (dispatch_schema: `dispatch_runtime`, `dispatch_job.ack_escalated_at`, `courier_state.gps_alert_*`). Env (ixtiyoriy): dispatch-service — `DISPATCH_JOBS=off` (hamma fon ishlari), `DISPATCH_J02|DISPATCH_J06|DISPATCH_J07|DISPATCH_J08=off` (bittasi); gateway — `TEZKOR_HEALTH_MONITOR=off` (J-35 kuzatuvini o'chirish). Hammasi `TEZKOR_ENABLED=true` bo'lgandagina.

- 🆕 [gateway] **Tizim holati — panel banneri** (`superadmin`, `admin`, `dispatcher`, `senior_dispatcher`): `GET /tezkor/system/status` → `{auto_dispatch: on|off, changed_at, checked_at, monitor_enabled, dispatch{reachable, healthy, reasons[] (unreachable|tick_disabled|tick_stale|queue_lag|not_checked), tick_age_seconds, lag_seconds, manual_mode{active, since, until}}}`. `auto_dispatch: off` — «Avtomatik tanlash o'chiq, qo'lda biriktiring» banneri. Socket (dispetcher rollari): `tezkor.system.status` (shu tana) — holat almashganda; panel ochilganda bir marta GET qiling. Holat 2 ketma-ket tekshiruvda (har 10 s) almashadi.
- ✏️ [gateway] **Qo'lda rejimda** (`auto_dispatch: off`): `POST /tezkor/dispatch/jobs/:orderId/assign` o'sha tana bilan ishlaydi, lekin order-service bajaradi — javob `{order_id, status: assigned, mode: manual, outcome: assigned, assigned_courier_id, assigned_at, version, already_assigned, unchecked[] (shift|gps|cash_on_hand|finance_cod_block), overridden[], cash_override}`. `unchecked` — tekshirilmagan shartlar: UI «Smena, GPS va qo'ldagi naqd tekshirilmadi — kuryer bilan telefonda kelishing» deb ko'rsatsin. O'zini o'zi band kuryer ham taklifsiz darhol biriktiriladi. Xatolar avvalgidek (409 `TEZKOR_COURIER_NOT_ELIGIBLE`/`TEZKOR_TRANSPORT_SIZE_MISMATCH`/`TEZKOR_CASH_LIMIT_EXCEEDED`/`TEZKOR_JOB_NOT_SEARCHING`), identity javob bermasa — 503. `GET /tezkor/dispatch/jobs` (`status` yo'q yoki `searching`) — order navbati: `{items[], meta, source: 'order'}`, element `{order_id, market_id, status: searching, city_status, escalated, mode: manual, priority, service_level, size_class, pickup, dropoff, payment_method, cod_amount, max_cash_exposure, requires_thermo, distance_m, created_at}` (taklif / radius maydonlari yo'q). Tiklanganda qo'lda biriktirilganlar dispatch'da `mode: manual` ish bo'lib ko'rinadi.
- 🆕 [gateway → dispatch] **Biriktirishni olish (dispetcher T-05):** `POST /tezkor/dispatch/jobs/:orderId/unassign` (**`Idempotency-Key` majburiy**) `{reason: no_ack|gps_lost|courier_request|other, comment? (≤ 500; other — majburiy)}` → ish + `unassigned_courier_id`; buyurtma qidiruvga qaytadi, bu kuryerga qayta taklif qilinmaydi. 409: `TEZKOR_ORDER_NOT_ASSIGNED`, `TEZKOR_UNASSIGN_NOT_ALLOWED` (`city_status` — tovar olingan / yopilgan).
- ✏️ [dispatch] **J-06 «Ko'rdim» kechikdi:** `GET /tezkor/dispatch/jobs?ack_overdue=true` — shtat kuryeri muddatida bosmagan biriktirishlar (ro'yxatda tepada). Ish elementida yangi `ack_escalated_at`, `ack_overdue`. Socket: `tezkor.dispatch.ack_overdue` `{order_id, courier_id, assigned_at, ack_due_at, overdue_seconds}` — bir marta. Avtomatik olib qo'yilmaydi — dispetcher qo'ng'iroq qiladi yoki `unassign` (`no_ack`).
- 🆕 [gateway → dispatch] **«Aloqa yo'q» (E-05, J-02):** `GET /tezkor/dispatch/gps-alerts?page=&limit=(≤100)` → `{items[], meta}`, element `{courier_id, stage: alert|escalated, work_state, last_seen_at, silent_seconds, lat, lng, alert_at, escalated_at, acked_at, acked_by, active_orders, cash_on_hand, order_ids[]}`. `POST /tezkor/dispatch/couriers/:courierId/gps-alert/ack` (kalit ixtiyoriy) → `{courier_id, stage, acked_at}`; ochiq ogohlantirish yo'q — 404 `TEZKOR_GPS_ALERT_NOT_FOUND`. Socket: `tezkor.dispatch.gps_alert` `{stage: alert|escalated|restored|acked, courier_id, …}`; `escalated` — `released_order_ids[]` (qidiruvga qaytdi), `kept_order_ids[]` (tovar kuryerda), `senior_required`.
- 🆕 [gateway → dispatch] **Kun oxiri (J-08, E-18):** `GET /tezkor/dispatch/day-end?date=YYYY-MM-DD` → `{date, ready, report}`; `report {date, created_at, searching[], assigned[], couriers_with_orders[]}`. `date` yo'q — bugungi (bo'lmasa kechagi). Socket: `tezkor.dispatch.day_end` `{date, searching, assigned, couriers_with_orders}` (21:00 dan keyin bir marta).
- ✏️ [kuryer ilovasi] Socket (`user:<id>`): yangi `tezkor.courier.state` `{work_state, reason}` — `auto_unanswered` (3 ta javobsiz taklif → avtomatik tanaffus 15 daqiqa, `break_ends_at`, `unanswered`), `break_timeout` (tanaffus tugadi, yana online), `gps_lost` (5 daqiqa signal yo'q — smena yopildi), `day_end` (21:00 — smena yopildi, `cash_on_hand`), `day_end_finish_orders` (21:00 — qo'lingizdagi buyurtmalarni tugating, `active_orders`). `tezkor.order.unassigned` `{order_id, reason: gps_lost|no_ack|courier_request|other|reassigned}` — buyurtma sizdan olindi. Har xabarda `GET /tezkor/courier/state` va `offers/current` ni qayta o'qing. `tezkor.offer.withdrawn` `reason: courier_unavailable` — tanaffus / smena tugashi / aloqa yo'qligi sababli taklif olindi.
- 🟢 21:00 dan keyin yangi taklif yuborilmaydi (PR-B dan); J-08 endi bo'sh kuryerlar smenasini avtomatik yopadi.

### 2026-12-24 — Elchi Tezkor BE-03 PR-B: kuryer tanlash, takliflar, biriktirish, dispetcher ishlari

Deploy: **api-gateway**, **dispatch-service**, **order-service** (`libs/common`), migratsiya `1716000000310` (dispatch_schema: `outbox_events`, `dispatch_job` yangi ustunlari). Env (ixtiyoriy): dispatch-service — `RABBITMQ_GATEWAY_QUEUE` (bo'lsa — socket xabarlari), `YANDEX_ROUTER_API_KEY` (bo'lsa — yo'l ETA'si, aks holda to'g'ri chiziq), `DISPATCH_TICK=off` (tanlash tick'ini o'chirish). RMQ: dispatch → gateway yuborish huquqi.
Hammasi `TEZKOR_ENABLED=true` bo'lgandagina (aks holda 404).

- 🆕 [gateway → dispatch] **Kuryer ilovasi** (faqat `courier`, `courier_id` tokendan; `Idempotency-Key` ixtiyoriy — tarmoq uzilsa o'sha kalit bilan qayta yuboring):
  - `GET /tezkor/courier/offers/current` → `{offer, assignments[]}`. `offer` (yo'q — `null`): `{offer_id, order_id, kind (auto|dispatcher), sent_at, expires_at, seconds_left, service_level, size_class, requires_thermo, pickup{point_id, lat, lng, district_id}, dropoff{district_id}, route_distance_m, payment_method, cash_to_collect, max_cash_exposure, earning}`. Topshirish manzili qabul qilingandan keyin ochiladi. `earning` — taklifdagi daromad surati (hozircha `amount: null`, `status: tariff_pending` — kuryer tarifi keyingi epikda; masofalar va `cash_to_collect` bor). `assignments[]` — `{order_id, assigned_by, assigned_at, ack_due_at, acked_at}`.
  - `POST /tezkor/courier/offers/:id/accept` → `{offer_id, order_id, status: accepted, assigned_at, earning}`. 409: `TEZKOR_OFFER_EXPIRED` (muddat o'tdi / olib qo'yildi — «Taklif muddati tugadi»), `TEZKOR_OFFER_ALREADY_TAKEN`, `TEZKOR_JOB_NOT_SEARCHING` (`status` — buyurtma bekor), `TEZKOR_COURIER_NOT_ELIGIBLE` (`reasons[]`), `TEZKOR_COD_BLOCKED` (`reasons[]`); 404 `TEZKOR_OFFER_NOT_FOUND`.
  - `POST /tezkor/courier/offers/:id/reject` `{reason?: far|too_big|too_much_cash|other}` → `{offer_id, status: rejected, reject_reason}`. Shu buyurtma bu kuryerga qayta taklif qilinmaydi.
  - `POST /tezkor/courier/orders/:id/ack` — shtat kuryeri «Ko'rdim, boshladim» (`ack_due_at` gacha; sukut 60 s) → `{order_id, acked_at}`.
  - `POST /tezkor/courier/orders/:id/decline` `{reason: transport_broken|too_far|personal|health|other, comment? (≤ 500)}` — «Bajara olmayman» (T-05): buyurtma qidiruvga qaytadi → `{order_id, status: searching}`. Biriktirilmagan — 409 `TEZKOR_ORDER_NOT_ASSIGNED`.
  - Socket (`user:<id>`): `tezkor.offer.new` `{offer_id, order_id, kind, expires_at}`, `tezkor.offer.withdrawn` `{offer_id, order_id, reason (expired|order_cancelled|reassigned|courier_unavailable)}`, `tezkor.order.assigned` (taklifsiz biriktirish), `tezkor.order.cancelled`. Xabar kelganda `offers/current` ni qayta o'qing (socket — faqat signal).
- 🆕 [gateway → dispatch] **Dispetcher** (`superadmin`, `admin`, `dispatcher`, `senior_dispatcher`):
  - `GET /tezkor/dispatch/jobs?status=searching|offered|assigned|cancelled|done&escalated=true&page=&limit=(≤100)` → `{items[], meta{page, limit, total}}`; `status` yo'q — faollari. Element: `{order_id, market_id, status, mode, priority, service_level, size_class, pickup, dropoff, payment_method, cod_amount, max_cash_exposure, requires_thermo, distance_m, attempt, radius_m, radius_attempts, excluded_courier_ids[], next_action_at, escalate_at, escalated_at, assigned_courier_id, assigned_by, assigned_at, assignment_ack_due_at, assignment_ack_at, cash_override, cancelled_at, version, created_at, offers_count}`.
  - `GET /tezkor/dispatch/jobs/:orderId` → ish + `offers[]{id, courier_id, kind, status, attempt, sent_at, expires_at, responded_at, reject_reason, score, created_by}`; 404 `TEZKOR_JOB_NOT_FOUND`.
  - `POST /tezkor/dispatch/jobs/:orderId/assign` (**`Idempotency-Key` majburiy**) `{courier_id, cash_override_reason? (5…500)}` → ish + `outcome` (`assigned` — shtat kuryeri darhol; `offered` — o'zini o'zi band kuryerga 60 s dispetcher taklifi). Chetlab o'tib bo'lmaydi: 409 `TEZKOR_COD_BLOCKED`, `TEZKOR_TRANSPORT_SIZE_MISMATCH` (`transport`, `size_class`), `TEZKOR_COURIER_NOT_ELIGIBLE` (`reasons[]`: not_on_shift, not_available, profile_not_approved, device_not_approved, pilot_hq_only, thermo_required, busy, express_busy, pending_offer), `TEZKOR_JOB_NOT_SEARCHING` (`status`). Chetlab o'tiladi (UI ogohlantirsin): radius, eski GPS, oldin rad etgan, 21:00 dan keyin. Naqd limiti: sababsiz — 409 `TEZKOR_CASH_LIMIT_EXCEEDED` (`cash_on_hand`, `max_cash_exposure`, `cash_limit`, `max_override_pct`); oddiy dispetcher sabab bersa — 403 `TEZKOR_CASH_OVERRIDE_FORBIDDEN`; katta dispetcher / admin — limitdan ≤ 20 % ortiq.
  - Socket (dispetcher rollari): `tezkor.dispatch.escalated` `{order_id, escalated_at}` — 10 daqiqada (tezkor — 5) kuryer topilmadi.
- ✏️ [order] Tezkor buyurtma holati endi dispatch'dan o'zgaradi: `escalated` (T-03), `assigned` (T-04), `assigned → searching` (T-05). Do'kon sahifasida `assigned` da kuryer ma'lumoti keyingi PR'da.
- ✏️ `GET /tezkor/courier/state` → `no_offer_reasons[]` da endi `mock_suspected` yo'q (ega qarori: avtomatik firibgarlik bloki pilotdan keyin).


### 2026-12-23 — Elchi Tezkor BE-02 PR-B: do'kon buyurtmasi API (narx, yaratish, bekor qilish), olish nuqtalari, qoralamalar

Deploy: **api-gateway**, **order-service**, **logistics-service**, **identity-service**, **dispatch-service**, **finance-service**, **branch-service** (`libs/common`). Migratsiya yo'q (jadvallar 306 da). Yangi env: `YANDEX_ROUTER_API_KEY` (logistics, ixtiyoriy — bo'sh bo'lsa masofa tuman jadvali / to'g'ri chiziq × 1,4 bilan, `price_needs_review: true`).
Hammasi `TEZKOR_ENABLED=true` bo'lgandagina ishlaydi (aks holda 404). Rollar: `market`, `market_operator`. `market_id` TOKENDAN olinadi — tanada yubormang (400); bir nechta do'konli operator `?market_id=` bilan tanlaydi (begona — 403, tanlovsiz yozish — 400).

- 🆕 [gateway → logistics] `POST /tezkor/quote` `{pickup_point_id, dropoff:{lat,lng}, size_class, service_level?, payment_method?, goods_total?}` → `{quote_id, expires_at (15 daqiqa), fee, delivery_fee, cod_commission, distance_m, price_source, price_needs_review, breakdown}`. `quote_id` ni yaratishda yuboring — narx qotiriladi.
- 🆕 [gateway → order] `POST /tezkor/orders` (**`Idempotency-Key` majburiy**) — buyurtma darhol `searching` ga o'tadi. Qayta yuborish (o'sha kalit) — 200 `idempotent_replay: true`, o'sha buyurtma. `GET /tezkor/orders` (`status` vergulli, `from`/`to` `YYYY-MM-DD`, `search`, `page`, `limit ≤ 100`), `GET /tezkor/orders/:id` (tovarlar, `status_log`, `changes`).
- 🆕 `PATCH /tezkor/orders/:id` (kalit majburiy) — olib ketilgunga qadar oluvchi, izoh, tovarlar, manzil; olingandan keyin faqat izoh va COD KAMAYISHI. Narxni o'zgartiradigan manzil — `pending_change` qaytadi → `POST /tezkor/orders/:id/changes/:changeId/confirm|reject` (15 daqiqa).
- 🆕 `GET /tezkor/orders/:id/cancel/preview` → `{cancellable, cancel_fee, rule, grace_until}`; `POST /tezkor/orders/:id/cancel` `{reason_code, comment?, expected_version?}` (kalit majburiy).
- 🆕 `GET|POST /tezkor/pickup-points`, `GET|PATCH|DELETE /tezkor/pickup-points/:id` (`work_hours`: `{mon..sun: {open:"HH:MM", close:"HH:MM"} | null}`). `GET|POST /tezkor/drafts`, `GET|PATCH|DELETE /tezkor/drafts/:id`, `POST /tezkor/drafts/:id/submit` (kalit majburiy, `quote_id?`).
- Xato kodlari (`code` + qo'shimcha maydonlar): 409 `TEZKOR_CUTOFF_PASSED` / `PICKUP_POINT_CLOSED` (`reason`, `draft_allowed: true` — «Qoralama sifatida saqlash» taklif qiling), `SERVICE_PAUSED` (`scope`), `MARKET_REQUISITES_PENDING` (`field`), `OUTSIDE_SERVICE_AREA` (`field`), `DISTANCE_TOO_LONG` (`distance_m`, `max_distance_km`), `COD_LIMIT_EXCEEDED` / `DECLARED_VALUE_LIMIT_EXCEEDED` (`max`), `CITY_TARIFF_NOT_CONFIGURED`, `CITY_SERVICE_AREA_NOT_CONFIGURED`, `CITY_QUOTE_EXPIRED` (`reason` — narxni qayta so'rang), `CITY_ORDER_NOT_EDITABLE`, `CITY_ORDER_CHANGE_NOT_PENDING`, `ACTIVE_ORDERS_EXIST` (`count`), `PICKUP_POINT_INACTIVE`, `CITY_DRAFT_ALREADY_SUBMITTED` (`order_id`), `CITY_ORDER_VERSION_CONFLICT` (`current_version`); 404 `CITY_ORDER_NOT_FOUND`, `PICKUP_POINT_NOT_FOUND`, `CITY_DRAFT_NOT_FOUND`; 400 `CITY_COD_INCREASE_NOT_ALLOWED`.
- Hub sahifalari o'zgarmaydi: Tezkor buyurtmalari hub ro'yxatlari, hisoblagichlari, qabul/skan va kuryer pochtalariga tushmaydi (hub amali urinilsa — 409 `CITY_ORDER_HUB_FLOW_FORBIDDEN`).

### 2026-12-23 — Elchi Tezkor BE-03 PR-A: kuryer smenasi, preflight, tanaffus, GPS, pauza kalitlari

Deploy: **api-gateway**, **dispatch-service**, **identity-service**, **order-service** (`libs/common`), migratsiya `1716000000309` (dispatch_schema: kuryer holati, smena, tanaffus, GPS — kunlik bo'limlar, pauza kalitlari, fraud signallari; identity_schema: `courier_profile`, `courier_device`). Yangi env (hammasi ixtiyoriy): `TEZKOR_GPS_THROTTLE_LIMIT` (sukut 40) / `TEZKOR_GPS_THROTTLE_TTL_MS` (60000) — api-gateway; `DISPATCH_PARTITION_SCHEDULER=off` — dispatch-service. RMQ: dispatch → identity / branch / order yuborish huquqi (`docs/ops/rmq-service-users.md`).
Hammasi `TEZKOR_ENABLED=true` bo'lgandagina ishlaydi (aks holda 404). Kuryer yo'llari — faqat `courier` roli, `courier_id` TOKENDAN (tanada yubormang — 400). Kuryer Tezkor'ga faqat tasdiqlangan profil bilan kiradi (pilot: faqat HQ kuryerlari) — aks holda 403 `TEZKOR_COURIER_NOT_APPROVED` (`reason`: `no_profile` | `application_not_approved` | `pilot_hq_only` | `user_inactive`).

- 🆕 [gateway → dispatch] `GET /tezkor/courier/state` → `{work_state (offline|online|on_order|break|emergency|blocked), work_state_label, allowed_events[], shift, break, breaks_used_today, breaks_left_today, last_gps_at, mock_suspected, cash_on_hand, cod_allowed, cod_block_reasons[], shift_window, preflight, server_checks, no_offer_reasons[], eligibility:{ok, reason}}` — bosh ekran uchun (403 EMAS: tasdiqlanmagan kuryerga `eligibility.ok=false`).
- 🆕 `POST /tezkor/courier/shift/preflight` (200, `Idempotency-Key` ixtiyoriy) `{device_id, app_version "x.y.z", location_permission (always|foreground|denied), gps_enabled, gps_accuracy_m?, notifications_enabled, battery_optimization_disabled, autostart_enabled?, battery_pct, is_charging?, mock_location}` → `{ok, checks[{code, ok, severity (blocker|warning), message}], failed[], warnings[], valid_until (10 daqiqa), cod_allowed, cod_block_reasons[]}`. Bloklovchi tekshiruvlar: qurilma tasdiqlangan, ilova versiyasi, joylashuv «doim», GPS yoqilgan va aniqligi ≤ 100 m, soxta joylashuv yo'q, bildirishnomalar, batareya optimizatsiyasi o'chiq, batareya ≥ 20 % (quvvatlanayotgan bo'lsa — o'tadi), akkaunt faol, ish vaqti (09:00 dan 60 daqiqa oldin … 21:00, bayram/dam olish kuni yopiq), qo'ldagi naqd limitdan oshmagan. Ogohlantirish (to'smaydi): avtostart, COD bloki, sanitariya kitobchasi.
- 🆕 `POST /tezkor/courier/shift/start` (201, **`Idempotency-Key` majburiy**) `{device_id, app_version?}` — oxirgi 10 daqiqadagi o'tgan preflight shart (o'sha qurilma); ochiq smena bo'lsa — 200 `already_open: true`. `POST /tezkor/courier/shift/end` (200, kalit majburiy) → `{online_seconds, break_seconds, cash_on_hand, cash_reminder}` — faol buyurtma bo'lsa 409 `ACTIVE_ORDERS_EXIST` (`count`).
- 🆕 `POST /tezkor/courier/shift/break/start` / `.../break/end` (200, kalit majburiy) — kuniga 3 ta, har biri ≤ 30 daqiqa (`planned_end_at`), tanaffusda takliflar kelmaydi.
- 🆕 `POST /tezkor/courier/locations` (200) `{points:[{lat, lng, accuracy_m?, speed?, battery?, device_time (ISO), is_mock?, offline?}]}` (≤ 20 nuqta; oflayn yig'ilganini paket bilan yuboring) → `{accepted, duplicates, rejected:{reason: n}, shift_open, server_time}`. Smena yopiq bo'lsa yozilmaydi (`shift_open:false` — yuborishni to'xtating). Takror yuborish xavfsiz (nuqta vaqti bo'yicha takror tashlanadi). Limit: kuryerga 40 so'rov/daqiqa (429), javob ≤ 5 s (aks holda 504 — nuqtalarni saqlab, keyin qayta yuboring).
- 🆕 [gateway → dispatch] **Pauza kalitlari** (o'qish: `superadmin`, `admin`, `dispatcher`, `senior_dispatcher`; yoqish/o'chirish: `superadmin`, `admin`, `senior_dispatcher`): `GET /tezkor/dispatch/switches?status=active|all&limit=` → `{items[{id, scope (all|express|district), district_id, reason_internal, public_text_key, public_text, started_by, started_at, ended_at, active}], public_text_keys[]}`; `POST /tezkor/dispatch/switches` (201, kalit majburiy) `{scope, district_id? (faqat district), reason_internal (3…1000), public_text_key (temporary|high_demand|weather|technical|district_unavailable), duration_minutes? (5…10080)}`; `POST /tezkor/dispatch/switches/:id/end` `{note?}` (200, kalit majburiy; `DELETE /tezkor/dispatch/switches/:id` — xuddi shu).
- ✏️ [order] `POST /tezkor/orders` — pauza endi shu kalitlardan: 409 `SERVICE_PAUSED` (`scope`, `public_text_key`) va UMUMIY matn (ichki sabab do'konga ko'rinmaydi). `district` pauzasi olish yoki topshirish tumaniga tegishli. Eski `tezkor_settings.dispatch` guruhi endi o'qilmaydi.
- Xato kodlari: 403 `TEZKOR_COURIER_NOT_APPROVED` (`reason`), `DEVICE_NOT_APPROVED`; 409 `SHIFT_PREFLIGHT_REQUIRED` (`reason`: missing | expired | device_mismatch, `valid_minutes`), `SHIFT_PREFLIGHT_FAILED` (`failed[]`), `SHIFT_NOT_OPEN`, `BREAK_LIMIT_REACHED` (`used`, `max_per_day`), `BREAK_NOT_ACTIVE`, `COURIER_WORK_STATE_TRANSITION_NOT_ALLOWED` (`from_state`, `event`), `ACTIVE_ORDERS_EXIST` (`count`), `SERVICE_SWITCH_ALREADY_ACTIVE` (`switch_id`); 404 `SERVICE_SWITCH_NOT_FOUND`; 400 `TEZKOR_DISPATCH_INPUT_INVALID` (`field`).

### 2026-12-23 — «Limitdan oshganlar»: `GET /orders?overdue=24|48|72&holder=`

Deploy: **api-gateway**, **order-service** (`libs/common`), migratsiya `1716000000307` (faqat indeks
`IDX_orders_overdue`, ustun/backfill yo'q). Env yo'q.

- ✏️ [gateway → order] `GET /orders`, `GET /orders/export/excel`, `GET /orders/status-counts` — yangi `overdue`
  (`24` | `48` | `72` soat): bizning qo'limizdagi (kuryer, filial, HQ) ochiq buyurtmalar — qabul qilingan, yo'lda,
  kutilmoqda, mijoz kutilmoqda, bekor (marketga topshirilmagan), bekor — jo'natilgan — hozirgi joyida
  (`last_handover_at`, bo'sh bo'lsa `createdAt`) shu soatdan ko'p turgani. Muddat (limit) — kuryer muddati 48 soat
  (filial / HQ uchun alohida muddat yo'q). `holder` — `COURIER` | `BRANCH` | `HQ` (vergul bilan bir nechtasi; faqat
  `overdue` bilan). Qolgan filtrlar (market, filial, viloyat, kuryer, holat, sana, qidiruv) va rol doirasi bilan AND.
  `sort_by` berilmasa — eng uzoq turgani birinchi. Rollar: superadmin, admin, manager, logist, courier, market —
  boshqasi 403; noto'g'ri qiymat 400. Qatorda `holder_type` va `last_handover_at` allaqachon bor.
- 🔧 FE: Buyurtmalar sarlavhasida «Limitdan oshganlar» tugmasi — `/orders?overdue=48` rejimi (eski
  «Kuryerdagi buyurtmalar» o'rniga, `courier_hold` filtri o'zgarmagan).

### 2026-12-23 — Elchi Tezkor BE-01 PR-2: dispatch-service skeleti

Deploy: yangi konteyner **dispatch-service** (port 3025) + hamma servislar (`libs/common`). Migratsiya va yangi env yo'q.

- 🟢 [gateway] `GET /health/readiness` — `services[]` da 15-qator: `DISPATCH` (`dispatch.health`). «Tizim holati» sahifasi (`HEALTH_SERVICE_KEYS`, `systemHealth.ts`) uni hozircha noma'lum kalit sifatida ko'rsatadi (`known: false`, nomi — `DISPATCH`); xohlansa ro'yxatga «Dispetcherlik (Tezkor)» yorlig'i bilan qo'shiladi. Asosiy xizmat EMAS (S1 ro'yxati o'zgarmaydi).
- Yangi HTTP marshrut yo'q (`openapi.json` o'zgarmagan).

### 2026-12-22 — Elchi Tezkor BE-01: yangi rollar, 2 bosqichli tasdiq, sozlamalar

Deploy: **api-gateway**, **identity-service**, **order-service**, **finance-service**, **branch-service** (enum), migratsiya `1716000000305`.
Env: `TEZKOR_ENABLED` (sukut `false` — barcha `/tezkor/*` 404). Hub oqimi o'zgarmaydi.

- 🟢 [identity] `GET /roles` katalogida 6 ta yangi xodim roli: `dispatcher`, `senior_dispatcher`, `finance`, `support` (almashtiriladi — `PATCH /users/:id/role`), `branch_cashier`, `branch_head` (almashtirilmaydi). Hech biriga yaratish marshruti yo'q. Rol tanlovchilari katalogdan quriladi — qo'shimcha ish shart emas.
- 🆕 [gateway → finance] `GET /tezkor/approvals`, `GET /tezkor/approvals/:id`, `POST /tezkor/approvals/:id/approve` / `reject` (`{reason}`) / `cancel` — umumiy 2 bosqichli tasdiq navbati (superadmin, admin, finance, senior_dispatcher). Kodlar: 403 `APPROVAL_SAME_USER` (o'z so'rovi), 403 `APPROVAL_ROLE_FORBIDDEN`, 403 `APPROVAL_NOT_REQUESTER`, 409 `APPROVAL_NOT_PENDING` (`status`), 409 `APPROVAL_PENDING_EXISTS` (`approval_id`); takroriy bosish — 200 `idempotent: true`.
- 🆕 [gateway → order] `GET /tezkor/admin/settings`, `GET /tezkor/admin/settings/:group` (faol qiymat + versiyalar + `pending`), `POST /tezkor/admin/settings/:group` (`{payload, reason}`) — sozlama darhol o'zgarmaydi, tasdiq so'rovi (201) qaytadi; boshqa admin tasdiqlagach yangi versiya kuchga kiradi. Kodlar: 400 `TEZKOR_SETTINGS_GROUP_INVALID`, 400 `TEZKOR_SETTINGS_PAYLOAD_INVALID` (`field`).
- Frontend (Elchi Tezkor paneli) — keyingi epiklarda; hozir faqat xabardorlik.

### 2026-12-21 — Universal qabul: kuryer qo'lidagi bekor ham qabul qilinadi

Deploy: **logistics-service**, **order-service**, **api-gateway** (faqat hujjat). Migratsiya va env yo'q.
Ega: «kuryer qo'lida bo'lsa ham qabul qilaversin».

- ✏️ `POST post/cancel/hq-receive` — bekor, kuryerda turgan buyurtma (kuryer filialga topshirmagan) endi rad etilmaydi:
  HQ darhol qabul qiladi. Holat `cancelled` qoladi, ushlovchi → Bosh ofis, kuryer bo'shaydi; pul harakati yo'q.
  Natija kuryer HQ'ga bekor pochta jo'natib, HQ uni qabul qilgandek, faqat bir qadamda.
  Javob: `data.source: "courier"`, `data.from_courier: { id, name }` (nom topilmasa `name: null`),
  `data.from_branch` — kuryerning filiali (Bosh ofis kuryeri — `null`), `message`: «Buyurtma kuryerdan bosh ofisga qabul qilindi».
- ✏️ `cancelled_with_courier` rad sababi endi qaytmaydi (lokal matni qolsa zarari yo'q).
- 🟢 Kuryer shu orada pochtaga solgan bo'lsa — 409 `hq_cancelled_receive_conflict` emas: backend qayta o'qiydi va
  pochta HQ'ga atalgan bo'lsa o'sha pochtadan qabul qiladi (`source: "post"`), filialga atalgan bo'lsa —
  `cancelled_in_transit_to_branch`.
- 🟢 Tarix: `cancelled_hq_scan_received` qatorida `metadata.source_type: "COURIER"`, `source_courier_id`, `source_courier`;
  tavsif «Bosh ofis bekor qilingan buyurtmani kuryerdan skaner bilan qabul qildi (Ism)». Bu qatorda `note` endi `null`
  (filialdan qabulda ham) — avval inglizcha texnik izoh o'zbekcha tavsifni yopib qo'yardi.
- 🔧 Frontend: «Universal qabul» natija qatorida `source: "courier"` uchun matn («Kuryerdan qabul qilindi: Ism»)
  va izoh matni («filialda yoki kuryerda turgan»).

### 2026-12-21 — Bildirishnoma havolalari: har bir rol o'z sahifasiga

Deploy: **order-service**, **finance-service**, **notification-service**, **ai-service**. Migratsiya va env yo'q.
Tur, muhimlik va kanallar o'zgarmagan — faqat `link` (va ba'zi turlarda rol bo'yicha alohida dispatch).

- 🟢 [notif] Yangi / tuzatilgan `link`:
  - `order.extra_cost_requested`, `order.extra_cost_reminder` → `/extra-costs?tab=pending`;
    `order.extra_cost_auto_approved` → `/extra-costs?tab=approved` (avval havolasiz).
  - `sms.balance_low`, `sms.account_error`, `sms.dlr_missing` → superadmin / admin'ga `/notifications/sms`;
    `SMS_ALERT_RECIPIENT_IDS` dagi boshqa rolga — havolasiz (alohida dispatch, admin takrorlanmaydi).
  - `finance.payment_disputed` → bosh kassaga qabul qilgan superadmin / admin'ga
    `/payments/cash-detail/:courier_id?type=courier&history=payments`; menejerga avvalgidek `/cash-box`.
  - `finance.shift_late` (filial kassasi) → `/payments/cash-detail/:branch_id?type=branch` (avval `/ops?tab=daily-schedule`).
  - `ai.cap_warning`, `ai.cap_exceeded`, `ai.key_alert`, `ai.model_alert` → superadmin'ga `/ops?tab=system`,
    admin'ga havolasiz (`/ops` unga yopiq).
  - `telegram.market_channel_inactive` → `/profile` («Telegram guruhi» kartasi);
    `telegram.channel_inactive` (admin / superadmin) → `/notifications/telegram-groups`.
  → **Frontendda:** o'zgarish shart emas; `link` bo'lmagan turda (masalan `ai.wallet_*`, `finance.bot_cashier_alert`)
  xabarning o'zi ochiladi.

### 2026-12-20 — Push bildirishnomalar ishlaydi: kalitni server o'zi yaratadi (ega: «push notificationlar ishlaydigan qilish kerak»)

Deploy: **migration-runner** (304), **notification-service**, **identity-service**, **api-gateway** (faqat swagger). Yangi env
yo'q: `VAPID_*` bo'sh qoladi, `INTEGRATION_CREDENTIAL_SECRET` (kamida 32 belgi) allaqachon bor.

- 🟢 [notif] `GET /notifications/push/public-key` — shakli o'zgarmagan, lekin endi `enabled: true` va kalit qaytadi (avval
  prod'da doim `enabled: false` edi). Kalit almashsa `public_key` o'zgaradi.
  → **Frontendda:** ilova ochilganda obunaning `applicationServerKey` i shu kalit bilan solishtiriladi, farq qilsa qayta obuna.
- ✏️ [notif] `POST /notifications/push/subscribe` — `endpoint` faqat ochiq internetdagi oddiy https manzil (aks holda 400);
  server push'ni qo'llamasa 503. Bir odamda ko'pi bilan 10 ta qurilma: 11-si qo'shilsa eng uzoq ishlatilmagani o'chadi.
- ✏️ [notif] Push yuborilmagan sabablar (`reason_code`) qatoriga qo'shildi: `read` — ilovada allaqachon o'qilgan,
  `inactive` — foydalanuvchi faol emas, `too_late` — navbatda 2 soatdan ko'p qolib ketgan. Yangi oraliq holat `sending` — «jarayonda».
  → **Frontendda:** kampaniya hisobotidagi sabablar xaritasiga shu uchta kodga matn kerak (matnsiz faqat umumiy holat ko'rinadi).

### 2026-12-20 — Bildirishnomalar: kunlik bekor jamlanmasi, eskalatsiya yo'q, muhimlik qayta ko'rildi (ega)

Deploy: **migration-runner** (303), **notification-service**, **order-service**, **finance-service**,
**logistics-service**, **ai-service**, **api-gateway**. Majburiy env yo'q; ixtiyoriy (order-service):
`CANCEL_DAILY_DIGEST_ENABLED` (sukut yoqiq), `CANCEL_DAILY_DIGEST_TIME` (sukut `20:00`, Toshkent).
Olib tashlandi: `CANCEL_RETURN_REMINDER_*`, `CANCEL_RETURN_REMIND_AFTER_DAYS`, `CANCEL_RETURN_ESCALATE_AFTER_DAYS`,
`NOTIF_ESCALATION_MINUTES` (env'da qolsa ham hech narsa qilmaydi).

- 🆕 [notif] `order.cancel_daily_digest` — market egasiga kuniga ko'pi bilan **bitta** xabar, 20:00 da
  (ilova + push + marketning «bekor» Telegram guruhi). `link: /new-orders/cancelled/{market_id}`,
  `data: { market_id, day, cancelled, arrived, waiting, ... }`. Yangilik bo'lmagan kuni xabar yo'q.
- ✏️ [notif] Katalogda (`GET /notifications/types`) yangi maydon **`inbox`**: `row` — oddiy o'qilmagan qator;
  `quiet` — qator **o'qilgan** holda yoziladi (sanoq va toast yo'q, tarixda ko'rinadi). Inbox qatori umuman
  yozilmaydigan turlar (`order.cancelled`) ro'yxatda qaytmaydi.
  - `quiet`: `order.created`, `order.accepted`, `order.on_way`, `order.sold`, `order.returned`, `order.not_accepted`,
    `order.assigned_to_courier`.
- ✏️ [notif] Shu turlarda socket `notification:new` — **signal**: `{ type, category, priority }`, `id` va `title` yo'q.
  → **Frontendda:** toast faqat `id` va `title` bo'lganda; `category: "order"` kelganda ro'yxatlar yangilanadi (hozirgi xulq).
- ✏️ [notif] `GET /notifications/unread-count` — `{ unread, important_unread }`; `important_unread` — o'qilmaganlardan
  muhimlari (`critical` / `high`). `unread` o'zgarmagan.
- ✏️ [notif] Muhimlik (`priority`) qayta taqsimlandi: oddiy buyurtma holatlari — `low`, `high` faqat harakat talab
  qiladiganlarda, `critical` faqat `account.*` da. Muhim turlarning sukut kanallariga **`push`** qo'shildi.
- ✏️ [notif] `order.courier_hold_warning` marketga — kuniga **bitta** qator (shu kuni ogohlantirilgan, hali kuryerdagi
  hamma buyurtma), `normal`, push'siz. Kuryerga — avvalgidek, push bilan.
- ✏️ [notif] `order.provider_return_review` da endi `link` bor.
- ⚠️ [notif] `order.cancel_return_reminder` (3 kun) va `order.cancel_return_escalated` (7 kun) **endi yuborilmaydi**.
  Buyurtmadagi `handover_escalated_at` yangi yozilmaydi (eski qiymat qaytadi); `handover_notified_at` — jamlanmada
  birinchi marta aytilgan payt. Muhim xabar 10 daqiqada o'qilmasa ketadigan SMS ham olib tashlandi.
  → **Frontendda:** «admin navbatida» belgisini `handover_escalated_at` ga bog'lamang.
- 🟢 [notif] Migratsiya 303: yuqoridagi turlarning eski o'qilmagan qatorlari «o'qilgan» bo'ladi, hech narsa o'chirilmaydi.

### 2026-12-20 — Katta isbot fayllari: bo'laklab yuklash, video serverda siqiladi (ega: «BeePost'dagidek»)

Deploy: **migration-runner** (299), **file-service** (image'ga ffmpeg), **api-gateway**, **notification-service**. Env yo'q.
Orqaga mos: `POST /files/upload` o'zgarmagan (rasm 10 MB, video 20 MB).

- 🆕 [gateway] `POST /files/uploads` `{file_name, mime_type, size}` → `{data: {upload_id, chunk_size, total_chunks}}`.
  Video (mp4/mov/webm) 80 MB gacha, rasm 10 MB gacha; oshsa 413. Rollar: superadmin, admin, menejer, kuryer.
- 🆕 [gateway] `POST /files/uploads/:id/chunks/:index` (multipart `chunk`) — hajmi aynan `chunk_size`, oxirgisi qolgani.
  Takror yuborish xavfsiz. 600 so'rov/daqiqa.
- 🆕 [gateway] `GET /files/uploads/:id` → `received: number[]` — uzilishdan keyin faqat qolganini yuborish uchun.
- 🆕 [gateway] `POST /files/uploads/:id/complete` → `{data: {key, mime_type, size}}`; `key` — `proofFileKeys` uchun.
  Bo'lak yetishmasa 409, takror chaqirish xavfsiz. Yuborilgan bo'lak 1 soat saqlanadi: eskirgani `received` da bo'lmaydi, qayta yuboriladi.
- 404 — seans eskirgan (24 soat) yoki begona: yuklash boshidan boshlanadi.
- 🟢 [file] Yuklangan har video fonda 720p mp4 ga siqiladi, kaliti o'zgarmaydi (`.mov` kalitida ham mp4 bo'lishi mumkin).
- 🟢 [gateway] `GET /files/:key/content` 4 MB dan katta faylni oqim bilan beradi; javob shakli o'zgarmagan.
  → **Frontendda:** 5 tagacha fayl, 1 MB dan kattasi bo'laklab, yuklanish foizi.

### 2026-12-20 — Pochta: ommaviy jo'natish va qabul qilish (ega)

Deploy: **logistics-service**, **order-service**, **branch-service**, **api-gateway**;
avval backend, keyin frontend. Migratsiya **298** (`posts.source_branch_id`,
`posts.returned_from_post_id`, backfill yo'q). To'liq shartnoma:
[`../pochta-2026-12-19/api-shartnoma.md`](../pochta-2026-12-19/api-shartnoma.md).

- ✏️ `POST /post/cancel` — `{ all: true }`, qisman natija (`skipped`, `failed`), qayta bosish xato emas.
- ➕ `GET /post/cancel/unsent-count` — `{ count, total_price }`: `{ all: true }` jo'natadiganlari soni.
- ✏️ `PATCH /post/receive/:id` — `not_arrived_order_ids`; `POST /post/cancel/receive/:id` — `return_order_ids`.
- ✏️ `GET /post/rejected?direction=outgoing`, `GET /post/courier/rejected?with_received=true`; qatorda `sender`, `destination_branch`, `returned_from_post_id`.
- ✏️ `POST /orders/assign-to-courier`, `dispatch`, `dispatch-to-courier` — `failed`, avval berilganlari alohida.
- ✏️ `POST /post/return-requests/approve|reject` — hammasi ko'rib chiqilgan bo'lsa 404/409 o'rniga 200 `already_processed`.
- 🔧 504 — `data.reason = upstream_timeout`, matnda nima qilish kerakligi aytiladi (hamma endpoint).

### 2026-12-19 — AI yordamchi va Telegram kassir yordamchisi: bitta kalit (ega)

Deploy: **api-gateway**, **notification-service** (bot matnlari). Migratsiya/env yo'q.

- ✏️ [gateway] `PATCH /ai/assistant/access` — `enabled` endi Telegram botdagi kassir yordamchisini ham boshqaradi
  (`admins.bot_cashier_enabled` shu qiymatga tenglashadi); javobda `bot_cashier_enabled` qo'shildi. Body o'zgarmagan.
  Yarmida xato bo'lsa — xato qaytadi, shu so'rovni qayta yuborish xavfsiz.
- 🔧 [gateway] `PATCH /users/:id` `{bot_cashier_enabled}` ishlayveradi (superadminning o'z akkaunti uchun); adminda kalit
  «AI yordamchi → Kirish huquqi» oynasida bitta bo'ladi. Eskidan farqli holat (`GET /users?role=admin` dagi
  `bot_cashier_enabled` ≠ `GET /ai/assistant/access` dagi `enabled`) oynada ko'rsatiladi va saqlanganda tenglashadi.

### 2026-12-19 — Karta «Ko'chirma»: «Maosh» qatorida xodim, Excel «Davr boshida» 00:00

Deploy: **finance-service**, **api-gateway**. Migratsiya/env yo'q. Orqaga mos.

- ✏️ [finance] `GET /finance/cashbox/cards/:id/ledger` — `source_type: 'salary'` qatorlarida (to'lov va uning
  qaytarilishi) endi `source_party: 'user'`: `source_user_id` — maosh olgan xodimning identity id si.
- ✏️ [gateway] Shu qatorlarda `source_user: { id, name }` — xodim ismi (PII yo'q, identity ishlamasa `null`).
  Excel «Manba»: «Maosh · <xodim>».
- 🟢 [gateway] `…/ledger/export` «Davr boshida» qatori sanasi ish kuni chegarasida aynan 00:00 (avval yashirin 05:00;
  ko'rinishi o'zgarmagan — `dd.mm.yyyy`).
  → **Frontendda:** o'zgarish shart emas — `cardLedgerView` `source_user.name` ni sarlavha, «Maosh» ni tur qiladi.

### 2026-12-19 — Karta «Ko'chirma»: har qatorda kimga / nima uchun / kim (ega, maket v3)

Deploy: **finance-service**, **api-gateway**. Migratsiya/env yo'q. Hammasi QO'SHIMCHA kalitlar — eski frontend
o'zgarishsiz ishlaydi (`normalizeCashboxCardLedger` noma'lum kalitlarni tashlab yuboradi).

- ✏️ [finance] `GET /finance/cashbox/cards/:id/ledger` → `data.items[]` tarix qatorlari (`source: 'history'`) endi:
  `source_id`, `source_user_id`, `source_party` (`'user'` — market/kuryer, `'branch'` — filial id si, `null`),
  `expense_category_name`, `reverses_history_id`. HAR qatorda (harakatlar ham) `day_key` — ish kuni `YYYY-MM-DD`
  («Kun almashish vaqti» bo'yicha).
- 🆕 [finance] `data.day_totals` — `{ [day_key]: { total_in, total_out, net, count } }`: faqat SAHIFADAGI kunlar uchun,
  lekin BUTUN oraliq bo'yicha (kun ikki sahifaga bo'linsa ham sarlavha summasi bir xil).
- 🆕 [gateway] Har qatorda nomlar (faqat `{ id, name }`, PII yo'q; identity/branch ishlamasa `null`, javob baribir 200):
  `created_by_user` (kim kiritgan), `source_user` (`source_party: 'user'` — market yoki kuryer), `source_branch`
  (`source_party: 'branch'` — `branch_to_main` va uni qaytargan `payment_reversal`).
- ✏️ [gateway] `…/ledger/export` Excel «Manba» ustuni: «tur · kontragent · kategoriya» (masalan
  «Market to'lovi · Elchi_Netline», «Qo'lda chiqim · Qaytarilgan pullar»). Ustunlar tartibi o'zgarmadi.
  → **Frontendda:** `CardLedgerDialog` qatorlari maket v3 bo'yicha — kun guruhlari (`day_key` + `day_totals.net`),
  sarlavha = kontragent / kategoriya, ostida «tur · vaqt · kim», izoh alohida, chiqim qizil / kirim yashil.

### 2026-12-19 — Market kassasida `data.user` va qaytarish xabarida ajratilgan summa

🟢 info · api-gateway, order-service · Migratsiya / env yo'q. Orqaga mos.

- `GET /finance/cashbox/user/:id?cashbox_type=markets` (superadmin / admin) javobiga `data.user`
  qo'shildi: `{ id, name, phone_number, role, status }` — kuryer kassasidagi bilan AYNI shakl.
  Identity javob bermasa — `null`. Marketning o'z kassasi va menejer ko'rinishi o'zgarmadi.
  Ilgari sahifa havola yoki F5 bilan ochilsa, market nomi o'rnida «Foydalanuvchi» chiqardi.
- `POST /orders/rollback/:id` xabaridagi kredit summalari ajratib yoziladi: `100000 so'm` → `100 000 so'm`
  (kuryer, filial, market qismlari). Matnning qolgan qismi o'zgarmadi.

→ Frontendda ish yo'q: `cashDetail` nomni `data.user` dan o'zi oladi, xabar matni o'zgarishsiz chiqadi.

### 2026-12-19 — «Filialdan bosh ofisga o'tkazma»: «Qaytarish» va «Summani tahrirlash» (ega)

Deploy: **finance-service**, **api-gateway**, order-service (faqat izoh) + **migratsiya 1716000000297** (yangi
`payment_kind`, eski juftlarni bog'lash; env yo'q).
Chiqish tartibi ixtiyoriy, lekin birga chiqqani ma'qul: eski frontend noma'lum turda tugmalarni ko'rsatadi, faqat matn
umumiy («Pul teskari yo'nalishda qaytadi»; qayerdan → qayerga yo'q); yangi frontend eski backendda tugma chizmaydi.

- ✏️ [finance] Oddiy `branch_to_main` (naqd va `click`) endi T6 qamrovida: `GET /finance/history/:id` →
  `correctable` (oldin `null`): `transfer.kind: 'branch_payment'`, `transfer.variant: 'branch'`, `edit_allowed: true`,
  `receiver` — pul QAYTADIGAN filial kassasi `{ cashbox_type: 'branch', branch_id, name }`, `courier` va `market` —
  `null`. Ikkala oyoqdan (filial chiqimi, asosiy kassa kirimi) ham.
- ✏️ [finance] `POST /finance/history/:id/reverse` va `…/correct-amount` shu turda ham ishlaydi. Filial +X, asosiy kassa −X
  (`click` da pul tushgan karta ham); filialning bosh ofisga qarzi tiklanadi. Tahrirda 409 `AMOUNT_EXCEEDS` + `max` —
  filial kassasidagi pul + X. Asosiy kassada / kartada pul yetmasa — 409 `INSUFFICIENT_BALANCE` + `required`.
- 🆕 `correction.payment_kind` va `finance.payment.corrected` realtime hodisasida yangi qiymat `branch_payment` (hodisa
  filial menejerlariga ham, asosiy kassa xodimlariga ham boradi).
- ⚠️ Migratsiya bog'lay olmagan eski yozuv — `allowed: false`, `code: 'LEGACY_UNLINKED'`.
- ✏️ `GET /finance/history/:id` → `source_branch` teskari qatorda (`payment_reversal`) ham keladi.
- ✏️ Menejer hisob-kitobidagi `hq_ga_tollangan` qaytarilgan / tahrirlangan asl to'lovni sanamaydi.
  → **Frontendda:** 🔧 `branch_payment` / `branch` uchun «Filial kassasi → Bosh ofis» matnlari (uz/ru/en); tugmalar
  ikkala oyoqdan.

### 2026-12-19 — Skaner: biriktirib bo'lmaydigan buyurtmalar ro'yxati va `unmatched[].code`

Deploy: **logistics-service**, **order-service** (tartib ahamiyatsiz), gateway — faqat hujjat. Migratsiya/env yo'q.
Orqaga mos.

- ✏️ `POST /orders/assign-to-courier` — sotilgan / yopilgan / topilmagan buyurtmalar HAMMASI bitta javobda:
  `data.reason = "orders_not_assignable"`, `data.details.order_ids` va shu tartibda `data.details.statuses` (buyurtma
  holati, `deleted` yoki `other_branch`; ≤ 50). Holat kodi 400; faqat topilmaganlar bo'lsa 404, faqat begona
  filialniki bo'lsa avvalgidek 403/400. Holat endi filial tekshiruvidan OLDIN qaraladi.
  → Frontend: jo'natish savati shu buyurtmalarni o'zi chiqaradi va sababini aytadi.
- ✏️ `POST /orders/external/receive-by-scan` — `unmatched[]` da `code`: `not_found` | `not_external` |
  `wrong_status` | `not_receivable` (`reason` matni o'zgarmadi).
  → Frontend: `not_found` kodi bir daqiqa eslab qolinadi, qayta skan so'rov yubormaydi.

### 2026-12-19 — Tarmoq uzilishlari jurnali (sekin internet rejasi, 0-qadam)

Deploy: **api-gateway**. Migratsiya/env yo'q. Orqaga mos.

- 🆕 `POST /client-errors/network` (har qanday kirgan foydalanuvchi; 6 / daqiqa) →
  `{ events: [{ kind: offline|network|timeout, method, route, result: failed|recovered|cancelled, attempts, ms, ago_s,
  conn?, background? }] (1–30), dropped? }` → 204. Bazaga yozilmaydi: gateway jurnalida bitta `client_network` qatori.
  `route` — yo'l shabloni (`orders/:id/tracking`); so'rov satri, id yoki telefon raqami bo'lsa — 400.
  → Frontend: uzilishlarni telefonda yig'ib, aloqa qaytgach bitta so'rovda yuboradi (foydalanuvchiga ko'rinmaydi).

### 2026-12-19 — «Barchasini o'qilgan» faqat joriy kategoriya (FE-19)

Deploy: **notification-service** + **api-gateway**. Migratsiya/env yo'q. Orqaga mos.

- 🔄 `PATCH /notifications/inbox/read-all?category=order|finance|branch|logistics|account|system|marketing` — faqat
  shu kategoriya o'qilgan bo'ladi. `category` berilmasa — avvalgidek hammasi. Noma'lum kategoriya — 400.
  → Frontend: inbox'da kategoriya tabi tanlangan bo'lsa, «Barchasini o'qilgan» shu `category` bilan.

### 2026-12-19 — Yetkazilmagan SMS'lar ro'yxati va qayta yuborish (BE-10)

Deploy: **notification-service** + **api-gateway** (birga). Migratsiya/env yo'q. Rollar: SUPERADMIN, ADMIN.

- 🆕 `GET /notifications/sms/undelivered?from&to&search&message_class&page&limit` → `{ items, meta }`. Sukut 7 kun.
  Qator: `id, to, message_class, template_code, text` (`security` — har doim `null`), `reason`
  (`cancelled | no_consent | otp_expired | maybe_delivered | not_delivered | provider_error`), `attempts,
  created_at, sent_at, campaign_id, notification_id, retried_id, retryable, not_retryable_reason`
  (`security | reason | too_old | already_retried`). `search` — telefon raqami (kamida 4 raqam).
- 🆕 `POST /notifications/sms/undelivered/:id/retry` → `{ id, retried_from, scheduled_at, cost }`. Bir SMS — bir
  marta; mumkin bo'lmasa 409 (`reason`), kvota/o'chiq — 400 (`daily_cap_exceeded` va h.k.).
  → Frontend: SMS bo'limida «Yetkazilmaganlar» tabi (keyingi FE PR).

### 2026-12-19 — SMS holati: reklama kvotasi

Deploy: **notification-service**. Migratsiya yo'q; env ixtiyoriy `SMS_PROMO_DAILY_CAP`.

- ✏️ `GET /notifications/sms/status` — yangi maydonlar `promo_used_today`, `promo_daily_cap` (reklama umumiy
  `daily_cap` ichida, sukut — yarmi). `used_today` / `otp_used_today` / `promo_used_today` endi provayderga
  yetmay yiqilgan SMS'larni sanamaydi. → Frontend: SMS sahifasidagi kvota kartasida OTP va reklama
  kvotasini ko'rsatish (BE-28, `otp_used_today`/`otp_daily_cap` hozir ham ko'rsatilmaydi).
- ✏️ Reklama yuborishda `daily_cap_exceeded` endi `details.stream: 'promo'` bilan ham kelishi mumkin.

### 2026-12-19 — SMS xarajat hisoboti: faqat yuborilganlar puli; yangi ogohlantirishlar

Deploy: **notification-service**. Migratsiya, env yo'q.

- ✏️ `GET /notifications/sms/report` (`days[]`, `months[]`, `by_class[]`, `totals`): `cost` va `parts` endi
  faqat provayder qabul qilgan SMS'lar bo'yicha (bekor qilingan, rozilik yo'q, staging'da to'silgan
  qatorlar pulga qo'shilmaydi). Yangi maydonlar: `not_sent` — yiqilganlardan provayderga yetmaganlari;
  `no_report` — qabul qilingan, 48 soatda yetkazish hisoboti kelmagan. `totals.success_rate` — faqat
  provayderga yetganlar orasida. → Frontend: o'zgarish shart emas; xohlasa `not_sent`/`no_report` ni ko'rsatish mumkin.
- 🟢 Yangi bildirishnoma turlari (superadmin + admin, o'chirib bo'lmaydi): `sms.account_error`
  (CRITICAL — SMS akkauntiga ulanib bo'lmadi yoki kiritilmagan), `sms.dlr_missing` (HIGH — yetkazish
  hisobotlari kelmayapti). `sms.balance_low` endi OTP akkauntini ham tekshiradi.

### 2026-12-18 — Omborlar: `hq_tier_enabled` (Markaziy ombor pog'onasi yoqiqmi)

Deploy: **catalog-service** (gateway faqat Swagger). Migratsiya, env yo'q.

- 🆕 `hq_tier_enabled: boolean` — catalog `WAREHOUSE_HQ_TIER_ENABLED` kaliti. Javobning YUQORI darajasida:
  - `GET /warehouses/:id` (va undan qaytadigan `POST /warehouses`, `PATCH /warehouses/:id`, pause/resume);
  - `GET /warehouses` — `{ data, total, page, limit, counts, summary, hq_tier_enabled }`; qatorlarda yo'q (kalit global);
  - `GET /market/warehouse-stock`.
- Kalit o'chiq — `false`. Eski backend javobida maydon yo'q — FE avvalgidek ishlasin.
- Maqsad (ega, HQ tier e2e 1-band): W-HQ sahifasidagi «Markaziy ombor qoldig'i buyurtmalarga keyingi bosqichda ulanadi…» eslatmasi faqat `hq_tier_enabled === false` bo'lsa chiqsin.

### 2026-12-18 — Qaytarishda kredit kassa tarixidagi «Tuzatish» izohida

🟢 info · order-service

- Har bir qaytarish «Tuzatish» qatori izohi endi buyurtma raqami bilan
  boshlanadi (ega «Izohga yozilsin»): `[ROLLBACK] EL-100641 · Sabab: Adashib bosildi`.
  «Tuzatish» qatori FE'da buyurtmaga bog'lanmaydi (`correction` — buyurtma
  manbasi emas), shuning uchun raqam izohda; kim bosgani — `created_by_user`
  (qator ostida, avvalgidek).
- Pul allaqachon yuqoriga o'tgan buyurtma qaytarilsa, daftarga yoziladigan
  kredit/debet endi o'sha tomonning `[ROLLBACK]` CORRECTION qatori izohida
  (`comment`) aniq summa bilan:
  - kuryer: `… · Kredit 220 000 so'm: bu buyurtma pulini topshirgansiz — keyingi topshirishdan ayriladi`;
  - market (superadmin D2): `… · 205 000 so'm bu buyurtma uchun oldin olingan — keyingi to'lovdan ushlab qolinadi`;
  - filial: filial kassasi oyog'i bo'lsa `… · Kredit …: filial bu buyurtma bo'yicha to'lagan — …`
    (kuryer sotuvida filial oyog'i yo'q — kredit faqat daftarda).
- Yangi pul qatori yo'q, balans o'zgarmaydi; `[ROLLBACK]` boshi o'zgarmaydi
  (`PaymentHistoryList` «Tuzatish» belgisi va finance bog'lash avvalgidek).

→ Frontendda majburiy ish yo'q (izoh `whitespace-pre-line` bilan to'liq chiqadi).

### 2026-12-18 — Kuryer ro'yxatida ham «Pul holati» filtri (`GET /orders/courier/orders?cash_handover=`)

✏️ api-gateway · Migratsiya / env yo'q. Parametr ixtiyoriy — eski FE o'zgarishsiz.

- `GET /orders/courier/orders` (va `courier-orders`) — `cash_handover=open|partial|handed`, `GET /orders` bilan
  AYNI ma'no: kuryer — o'z bo'g'ini (kuryer → filial / HQ), menejer / filial — filial bo'g'ini. Registrator — 403,
  noto'g'ri qiymat — 400. «Bekor qilingan» tabida (`status=cancelled`) e'tiborsiz.
- `GET /orders/courier/orders/counts` (tab sonlari) o'zgarmadi — filtrsiz.

→ FE: kuryer ro'yxatining «Barchasi» tabida «Pul holati: Topshirilmagan / Qisman / Topshirilgan».

### 2026-12-18 — Menejer kuryer nomidan sotsa: kuryerga xabar (`order.sold_for_courier`)

🟢 info · order-service, notification-service

- Menejer kuryer QO'LIDAGI buyurtmani sotganda (yakka `POST /orders/sell/:id`
  yoki «Tezkor amal» `POST /orders/bulk/sell`) kuryerga yangi bildirishnoma
  `order.sold_for_courier` keladi: ilova ichi + realtime + shaxsiy Telegram.
  Matn: kim (menejer), qaysi buyurtma(lar), naqd summa. «Tezkor amal» da
  kuryer bo'yicha BITTA jamlangan xabar (20 tasi alohida emas).
- Havola (`link`): bitta buyurtma — `/orders/edit/:id`, bir nechta — `/orders`.
- `POST /orders/sell/:id` javobi (`data`) — kuryer nomidan sotuvda qo'shimcha
  `sold_for_courier: { courier_id, amount }` (amount — naqd, narx − onlayn).
  Ixtiyoriy maydon, mavjud klient o'zgarishsiz ishlaydi.
- Bildirishnoma sozlamalarida (o'chirish mumkin) yangi tur «Buyurtma siz
  nomingizdan sotildi» katalogdan avtomatik chiqadi.

→ Frontendda majburiy ish yo'q.

### 2026-12-18 — ⚠️ Buyurtmani qaytarish: sabab MAJBURIY (`POST /orders/rollback/:id`)

Deploy: **api-gateway**, **order-service**, **notification-service** (bot). Migratsiya / env yo'q.
**FE [Elchi-Frontend#550] bilan BIRGA chiqsin** — eski FE sababsiz yuboradi va 400 oladi (eski BE esa
`forbidNonWhitelisted` sababli yangi FE'ning `reason` maydonini rad etadi).

- ⚠️ Tana: `reason` (majburiy) — `mistake` «Adashib bosildi», `wrong_order` «Boshqa buyurtma o'rniga
  bosildi», `wrong_amount` «Summa yoki mahsulot noto'g'ri kiritildi», `customer_changed_mind` «Mijoz
  fikrini o'zgartirdi», `other` «Boshqa». `reason_comment` — `other` da majburiy (≥3 belgi), boshqalarida
  ixtiyoriy, ≤300 belgi. `target_status` avvalgidek ixtiyoriy.
- Xatolar (400, `message`): «Qaytarish sababini tanlang», «Noto'g'ri qaytarish sababi», ««Boshqa»
  sababini yozing (kamida 3 belgi)», «Qaytarish izohi 300 belgidan oshmasin». Sababsiz so'rov
  order-service'ga yetmaydi (kassa tegilmaydi).
- Natija: buyurtma tarixida (`GET /orders/:id/tracking`, rollback hodisasining `audit.note`) sabab matni
  («Adashib bosildi», «Boshqa: …», «… — izoh»); kassa tarixidagi qaytarish qatori izohi
  `[ROLLBACK] Sabab: <matn>` (+ ` · <buyurtma izohi>`). `[ROLLBACK]` boshi o'zgarmagan.
- 🔧 FE: qaytarish oynasida sabab tanlovi (5 ta) + «Boshqa» da matn maydoni; `Idempotency-Key` sabab
  o'zgarsa yangilansin (ayni kalit + boshqa tana → 422).
- Bot: kuryer «↩️ Ortga qaytarish» → avval sabab (4 ta, «Boshqa» saytda) → «✅ Ha».
- Kargo (provayder) qaytarishi o'zgarmagan — sabab talab qilinmaydi.

### 2026-12-18 — Buyurtmalar ro'yxatida «Pul holati» filtri (`cash_handover`)

Deploy: **order-service**, **api-gateway**. Migratsiya / env / backfill yo'q. FE'siz ham xavfsiz (parametr ixtiyoriy).

- 🆕 [gateway] `GET /orders`, `GET /orders/status-counts`, `GET /orders/export/excel` — `cash_handover=open|partial|handed`:
  `open` — topshirilmagan, `partial` — qisman yoki oldindan topshirilgan puldan yopiladi, `handed` — topshirilgan.
  Guruh ro'yxatdagi `handover` belgisi (`cashHandoverBadge`) bilan AYNI — rang bo'yicha: `warning` (`open`,
  `at_courier`) → `open`, `info` (`partial`, `covered`) → `partial`, `success` (`handed`) → `handed`;
  `nothing_due` hech biriga kirmaydi. Kuryer — o'z bo'g'ini; menejer / filial / superadmin — eng ilg'or bo'g'in.
  Faqat courier, manager, branch, superadmin, admin — boshqa rol 403; noto'g'ri qiymat 400. Boshqa filtrlar bilan AND.
  → FE: kuryer va menejer ro'yxati filtrlariga «Pul holati: Topshirilmagan / Qisman / Topshirilgan» (registrator,
  market — yo'q).

### 2026-12-17 — Qo'shimcha xarajat: «Tasdiqsiz» marketga xabar, sabab majburiy va marketga ko'rinadi

Deploy: **api-gateway**, **order-service** (+ `libs/common` bildirishnoma katalogi — notification-service ham
yangilansin). Migratsiya / env yo'q. Market bo'yicha kalit avvalgidek `extra_cost_requires_approval`
(`PATCH /admin/markets/:id`, faqat superadmin/admin; o'zgarish `activity_logs` da).

- 🆕 [notification] `order.extra_cost_charged` — market `extra_cost_requires_approval = false` («Tasdiqsiz»)
  bo'lsa, kuryer/menejer xarajat yozganda market EGASIGA (in_app + realtime + telegram, o'chirib bo'lmaydi):
  «Qo'shimcha xarajat yozildi: buyurtma EL-…», matnda amal, kim, summa, `Sabab: …`, tovarlar va «tasdiq talab
  qilinmaydi». Tugma yo'q, `link: /extra-costs?tab=approved`, `data: { approval_id, order_id, order_number,
  action, amount, mode: 'immediate', reason, products }`. Xabar xarajat bilan bitta tranzaksiyada.
- ✏️ [order] `order.extra_cost_requested` (tasdiq so'rovi) matniga `Sabab: …` qatori, `data.reason`.
- ✏️ [order] `GET /orders/extra-costs` qatorlari, `extra-cost-approvals` va buyurtmadagi `extra_cost_request` →
  yangi `requester_comment: string | null` — xarajat yozuvchining izohi (sotish / bekor / qisman sotish
  `comment`), bo'shliqlar siqilgan, ≤300 belgi. 🔧 Marketga «Sabab» sifatida ko'rsating.
- ⚠️ [gateway] `POST /orders/sell/:id`, `/orders/cancel/:id`, `/orders/partly-sell/:id`: `extraCost > 0` bo'lsa
  `comment` MAJBURIY (bo'shliqsiz kamida 3 belgi), aks holda 400 «Qo'shimcha xarajat sababini «Izoh» maydoniga
  yozing — market uni ko'radi». Tekshiruv amaldan oldin (isbot yuklanmaydi, «Yo'lda» qabul qilinmaydi).
  🔧 Sotish / bekor / qisman sotish oynasida xarajat > 0 bo'lsa izohni «Xarajat sababi» deb majburiy qiling.
  Carrier API va bot `extraCost` yubormaydi — ularga ta'sir yo'q; market tasdig'ini qayta ijro tekshirilmaydi.
- 🆕 [gateway/identity] `GET /users?extra_cost_approval=required|not_required` — «Xarajat tasdig'i» filtri
  (faqat marketlar; `meta.total` / `countsByRole` filtrdan keyin; boshqa qiymat — 400). Qatorda
  `extra_cost_requires_approval` avvaldan bor. 🔧 «Marketlar» tabida filtr va har qatorda kalit (superadmin/admin,
  `PATCH /admin/markets/:id`).

### 2026-12-17 — Tarix tafsiloti: «Marketga o'tkazma» qarshi tomoni (`market_transfer`)

Deploy: **api-gateway**, **finance-service**. Migratsiya yo'q. FE (Elchi-Frontend `FinanceHistoryDetailPopup`) shu bilan birga.

- ➕ [gateway/finance] `GET /finance/history/:id` → `market_transfer` (faqat superadmin, admin, menejer,
  registrator; kuryer va marketda kalit yo'q). `click_to_market` yozuvida
  `{ variant, leg, amount, market: { id, name, phone_number }, from: { kind: 'branch'|'courier', id, name,
  phone_number, manager: { id, name, phone_number } | null, via_branch: { id, name } | null } }`, boshqa
  yozuvda (naqd, click, eski `transfer_id` siz, shakl topilmadi) — `null`.
- `leg`: `payer` — pulni o'tkazgan filial / kuryer kassasi yozuvi, `market` — market kassasi yozuvi, `trace` —
  oraliq iz (MAIN ning +X/−X, kuryer → filial → market da filialning +X/−X). `variant`: `branch_click_market`
  (filial → market), `courier_click` (kuryer → MAIN → market), `courier_click_branch` (kuryer → filial → market).
- `from.manager` — filialning hozirgi faol menejeri (`branch.contact`), faqat `kind: 'branch'`;
  `from.via_branch` — `courier_click_branch` da pul o'tgan filial. `amount` — o'tkazmaning hamma oyog'idagi bir
  xil summa. Nom va telefonlar fail-open (`null`).
- 🔧 FE: `leg: 'payer'` — «Qayerga» o'rnida «Qaysi marketga» (market + telefon; ilgari yozuvni kiritgan xodim
  chiqardi); `leg: 'market'` — «Kimdan tushdi» (filial + «Menejer: …» + telefon, yoki kuryer + telefon +
  «… orqali»; ilgari marketning o'zi chiqardi); `trace` va kalit yo'q — avvalgidek.

### 2026-12-17 — `courier_hold=none`: ochiq, lekin kuryer qo'lida emas («Qaytgan» chipi)

Deploy: **order-service**, **api-gateway**. Migratsiya, env yo'q.

- 🆕 `GET /orders?courier_hold=none` (ham `GET /orders/status-counts`) — holat «Yo'lda» / «Kutilmoqda» / «Mijoz kutilmoqda», lekin kuryer qo'lida EMAS (`holder_type` COURIER emas yoki `last_handover_at` bo'sh). E01, ega tanlovi: alohida «Qaytgan» chipi.
  - FE chipi: `status=on the road,waiting,waiting_customer&courier_hold=none`.
  - `any` ning to'ldiruvchisi: shu holatlar ichida `any` + `none` = hammasi, kesishma yo'q. `received` kirmaydi.
  - Soat oralig'i yo'q. Saralash oddiy (`createdAt DESC`) — `last_handover_at` bo'yicha EMAS.
  - Ruxsat `any` bilan bir xil: SA/admin, menejer (o'z filiali), kuryer (o'zi), market (o'zi); boshqa rol 403.

### 2026-12-16 — «Marketga topshirildi» va «Omborga qaytdi» bir-birini to'ldiradi

Deploy: **order-service**, **api-gateway**. Migratsiya, env yo'q (mig 294 belgisiga tayanadi). FE o'zgarishi shart emas.

- 🐛 `cancel_stage=market` («Marketga topshirildi» tabi, uning soni `returned_to_market`, dashboard «Jarayondagi») endi omborga qaytganni faqat `returned_to_warehouse_at` bo'yicha chiqaradi — `display_status` va `status=returned_to_warehouse` bilan aynan bir xil.
  - Ilgari taxmin edi: ombor buyurtmasi + `market_handover_at` bo'sh. Eski (BG2 ustunisiz) haqiqiy marketga topshirishlar ikki tabning hech biriga tushmasdi, faqat «Barchasi»da qolardi (D10, staging №56/№103).
  - Har bir `returned_to_market` buyurtma endi aniq bitta tabda.
- Excel «Holati»: `display_status` bor bo'lsa faqat u hal qiladi («Omborga qaytdi» yoki bosqich) — tab bilan bir xil.

### 2026-12-16 — Ombor buyurtmasi boshqa viloyatga o'tkazilmaydi; qisman sotuv qoldig'i jurnalda aniq

Deploy: **order-service**. Migratsiya, env yo'q.

- 🐛 Viloyat ombori buyurtmasida (`fulfillment_source = WAREHOUSE`, Markaziy ombor emas) «Manzilni tahrirlash»da boshqa viloyat tanlansa — endi **400**:
  «Mahsulotlar viloyat omborida band qilingan — buyurtmani boshqa viloyatga o'tkazib bo'lmaydi. Kerak bo'lsa buyurtmani bekor qilib, yangi viloyat uchun qaytadan yarating».
  - Ilgari 200 qaytardi, band esa eski viloyat omborida qolardi, buyurtma kuryerga biriktirilmay qotardi (ombor auditi №9).
  - Shu viloyat ichida tuman va manzil avvalgidek o'zgaradi. Markaziy ombor va oddiy buyurtmalarga ta'sir yo'q.
  - `region_id` yuborilmasa, viloyat yangi tumandan aniqlanadi; aniqlab bo'lmasa — 503.
  - FE uchun tavsiya: ombor buyurtmasida tahrir oynasida viloyat tanlovini qulflash (faqat tuman).
- Ombor tarixi: qisman sotuv qoldig'i qaytganda izoh endi «Buyurtma #622 qisman sotildi — qoldiq (#623) omborga qaytdi» (ilgari «#623 bekor — omborga qaytdi»). Yangi yozuvlar uchun; eskilari o'zgarmaydi.

### 2026-12-16 — Menejer «kelmagan» tasdig'idan keyingi buyurtmani filialda sotadi/bekor qiladi

Deploy: **order-service**. Migratsiya, env yo'q. FE o'zgarishi shart emas (tugmalar endi ishlaydi).

- 🐛 Kuryer «Bu buyurtma kelmagan» → menejer tasdiqlaydi → buyurtma «Kutilmoqda», filialda, pochtasiz.
  Ilgari menejer «Sotish» / «Qisman sotish» / «Bekor qilish» bossa — 400 «Buyurtma hech qaysi pochtada emas».
  Endi o'tadi — menejer pul modeli bilan (naqd filial kassasiga), boshqa filialda turgan buyurtma kabi.
- Pochta talabi kuryer, superadmin va kuryer qo'lidagi buyurtma uchun o'zgarmadi (o'sha 400).
- Ombor buyurtmasi uy filialida bekor qilinsa — avvalgidek omborga qaytadi.

### 2026-12-16 — «Omborga qaytdi»: ombor buyurtmasi omborga qaytganda «Marketga topshirildi» emas

Deploy: **order-service** (migratsiya 1716000000294), **api-gateway**, **notification-service** (bot matni),
**logistics-service**, **branch-service** (skan xulosasi). Ega qarori: B varianti, «faqat ekranda». FE jufti — Elchi-Frontend #519.

- Holat o'zgarmaydi: ichkarida `returned_to_market` qoladi. Pul, hisob-kitob, hamkor webhook va holat
  katalogiga tegilmadi. Yangi bot xabari yo'q (mavjud kartalar matni — pastda).
- ✏️ [order] Buyurtma obyektiga (GET /orders, GET /orders/:id, qidiruv, market/menejer ro'yxatlari) qo'shildi:
  - `returned_to_warehouse_at: string | null` — omborga qaytgan payt;
  - `display_status: string` — `status`, faqat omborga qaytganida `'returned_to_warehouse'`.
  - 🔧 FE: badge va matn `display_status` dan: `returned_to_warehouse` → «Omborga qaytdi».
    Kuryer/filial/menejer/registratorga `paid`/`partly_paid` → `sold` niqobi bu maydonga ham qo'llanadi.
- ✏️ [gateway] Filtr `status=returned_to_warehouse` — virtual qiymat (GET /orders, status-counts, Excel eksport;
  vergul bilan aralashtirsa bo'ladi). ⚠️ `status=returned_to_market` endi omborga qaytganlarni CHIQARMAYDI.
- ✏️ GET /orders/status-counts → yangi `returned_to_warehouse` (yuqori daraja va `by_status`).
  `by_status.returned_to_market` ularsiz; `all` o'zgarmadi.
  `by_status` da 0 li kalit kelmaydi; yuqori darajadagi `returned_to_warehouse` esa doim son (0 ham).
- ✏️ Menejer/filial paneli (`orders_card`) → `returned_to_warehouse` (`returned` ichidagi qism; `returned` o'zgarmadi).
- ✏️ `display_status` qo'lda yig'iladigan javoblarda ham bor:
  - skaner kartasi (`scan` xulosasi);
  - pochta QR skani (`orders[]`);
  - filial partiyasi (`items[].order`, `ScanOrderSummaryRef`);
  - `order.summary_by_ids` (u yerda `returned_to_warehouse_at` ham);
  - almashtirish qatorlari.
- ✏️ `display_status` — jonli maydon: mutatsiya javobida (sotish, bekor …) ham yangi holat, eski qiymat qolmaydi.
- ✏️ GET /search (global qidiruv) → `metadata.display_status` va `metadata.returned_to_warehouse_at`.
  - Faqat deploydan keyin yangilangan hujjatlarda; eskilarida yo'q — `metadata.status` ga qarang.
  - LOGIST javobida `metadata` umuman yo'q (avvalgidek).
- 🟢 Bot (mavjud matnlar, yangi xabar yo'q): kuryer kartasi, /ishim ro'yxati va market guruhi kartasi
  «Omborga qaytdi» 🏬 ko'rsatadi («Marketga qaytdi» emas).
- 🟢 Excel: «Omborga qaytdi» (avvalgidek, endi `display_status` dan ham).
- 🟢 Tarix (tracking): `action: 'warehouse_returned'` — avvalgidek.

### 2026-12-16 — Ombor tarixi: sabab, davr jami, band yozuvlarisiz ko'rinish

Deploy: **api-gateway**, **catalog-service**. Migratsiya yo'q. Eski maydonlar o'zgarmadi (qo'shimcha xolos).
Ega so'rovi: «qachon qancha kirim, qancha chiqim, qaysi buyurtmaga nechta mahsulot ketdi va qaysi bekor
buyurtmadan nechta kirib keldi — bir ko'rishda».

- ✏️ [gateway] `GET /warehouses/:id/movements` — yangi query:
  - `physical=true` — faqat qoldiqni o'zgartiruvchi yozuvlar (IN, OUT, RETURN, ADJUST). Ega: band
    (RESERVE/RELEASE) yozuvlari sukut bo'yicha yashirin, ya'ni FE sukut bo'yicha `physical=true` yuboradi;
    «Barchasi» tanlansa — yubormaydi.
  - `order_id` — buyurtma bo'yicha (otaning qisman sotuv bolalari qaytishi ham kiradi).
  - `q` — mahsulot nomi, ELC-P kodi yoki shtrix kod.
- ✏️ Har qatorda:
  - `reason: { code, label }` — `label` tayyor o'zbekcha matn. `code` qiymatlari: `stock_in` «Kirim»,
    `inventory` «Inventarizatsiya», `remove` «Ombordan o'chirildi», `order_out` «Buyurtma #N ga chiqdi»,
    `order_return` «Bekor buyurtma #N dan qaytdi», `partial_return` «Qisman sotuv qoldig'i #N (ota #M) qaytdi»,
    `reserve`, `release`, `move`, `other`.
  - `parent_order_id: string | null` — qisman sotuv qoldig'i qaytganda ota buyurtma (`order_id` — bola).
- ✏️ Javobda `summary` — butun filtrlangan to'plam bo'yicha (sahifadan qat'i nazar):
  `{ in, out, returned, adjust_plus, adjust_minus, net, opening_on_hand, closing_on_hand }`.
  - `in`, `out`, `returned`, `adjust_plus`, `adjust_minus` — musbat dona. `net` — imzoli sof o'zgarish.
  - `opening_on_hand` / `closing_on_hand` — faqat `product_id` berilganda (davr boshidagi va oxiridagi
    qoldiq), aks holda `null`.
- 🔧 FE: tarix jadvalida «Sabab» ustuni (`reason.label`, #N — buyurtmaga havola); tepada davr jami
  kartochkalari (`summary`); «Band yozuvlarini ko'rsatish» tugmasi (sukut — o'chiq → `physical=true`).

### 2026-12-16 — Ombor: registratorga kirim va inventarizatsiya (faqat o'z filiali ombori)

Deploy: **api-gateway**. Migratsiya va env yo'q. FE jufti — «ombor-fe» sessiyasi.

Ega qarori («Bosh ofis registratoriga ombor kirimi va inventarizatsiyasini ruxsat beraylikmi?» — «Ha, ruxsat ber»).

- ✏️ [gateway] `POST /warehouses/:id/stock-in`, `POST /warehouses/:id/inventory`,
  `GET /warehouses/:id/lookup` — rollar: superadmin, admin va **registrator**
  (`x-roles`). Registrator FAQAT o'z filiali omborida ishlaydi:
  - filiali — `branch_users` (bo'lmasa tokendagi `branch_id`); filialga
    biriktirilmagan registrator — Bosh ofis (HQ), ya'ni Markaziy ombor;
  - begona filial ombori — **404** (mavjudligi oshkor qilinmaydi);
  - filiali aniqlanmasa (branch-service xatosi, HQ topilmadi) — **403**.
- 🟢 Shtrix kodni mahsulotga bog'lash (`PATCH /product/:id { barcode }`)
  registratorga avvaldan ochiq — o'zgarish yo'q.
- 🟢 Ombor ochish/tahrir, pauza/yoqish, «Kam qoldiq» chegarasi, ombordan
  o'chirish, market kaliti — avvalgidek faqat superadmin/admin (registratorga 403).
- 🔧 FE: registratorga «Kirim» va «Inventarizatsiya» tugmalarini faqat o'z
  filiali omborida ko'rsating (o'qish — avvalgidek hamma ombor). 404/403 ni
  oddiy xato sifatida ko'rsating.

### 2026-12-15 — /payments «Berilishi kerak»: market kassalarining IMZOLI yig'indisi

Deploy: **api-gateway**, **finance-service**. Migratsiya yo'q. FE (Elchi-Frontend 8be9c1ab) shu bilan birga.

- ✏️ [gateway] `GET /finance/cashbox/all-info` → `berilishi_kerak` endi
  `marketCashboxTotal` — barcha o'chirilmagan market kassalarining IMZOLI
  yig'indisi (Moliyaviy balans market qarzi bilan bir xil). Avans / ortiqcha
  to'lov (manfiy kassa) ham ayriladi, jami **manfiy bo'lishi mumkin**. Avvalgi
  «faqat musbat kassalar» qiymati `marketPayableTotal` da o'zgarishsiz qoladi.
- ✏️ [finance] `GET /finance/cashbox/payments-meta` → `payable`:
  `amount` == `berilishi_kerak` (imzoli, manfiy bo'lishi mumkin);
  `markets_count` — nol bo'lmagan market kassalari soni (avval: musbatlari);
  `top_markets` — eng katta musbat kassalar (o'zgarmadi); `others` — qolgan
  barcha nol bo'lmagan kassalar, manfiylari bilan (`amount` manfiy bo'lishi
  mumkin). Doim: Σtop + `others.amount` == `amount`, top soni + `others.count`
  == `markets_count`. `share` — segbar ulushi: Σtop + max(`others.amount`, 0)
  ga nisbatan; manfiy `others` ulushi 0.
- 🔧 FE: summa ≥ 0 deb faraz qilinmasin (karta, «Kassa holati», «Berilishi
  kerak» oynasi «jami», segbar) — Elchi-Frontend 8be9c1ab da qilingan.
- 🟢 Kunlik snapshot `market_payable_total` (faqat musbat) o'zgarmadi.

### 2026-12-11 — Market «Tasdiqlangan»: berilgan pul avval tasdiqlangandan ayriladi

Deploy: **order-service**. Migratsiya yo'q. Frontend PR shart emas.

- 🟢 [order] `amounts.confirmed` (market dashboardi) va `sale_amounts.confirmed`
  (HQ «Marketga to'lov» kartasi, `GET /finance/cashbox/user/:id`) — bitta hisob
  (`order.analytics.market_amounts`). Endi marketga berilgan pul AVVAL
  tasdiqlangan qismdan ayriladi: `confirmed = max(0, sold_net − P)`, P — hali
  tasdiqlanmagan sotuvlarning to'liq sof summasi. Finance FIFO (yaratilgan vaqt
  bo'yicha) eski, hali kutayotgan buyurtmani yopsa ham «Tasdiqlangan» kamayadi
  (ilgari kamaymasdi). `sold_net`, kassa, `paid_amount`, holatlar — o'zgarmagan;
  `confirmed` manfiy bo'lmaydi. FE'dagi `lessPaidToMarket` (to'lovdan keyin
  vaqtincha ayirish) shu qoidaga mos.

### 2026-12-11 — Telefon raqam: mijoz va xodim alohida (kuryer raqamiga ham buyurtma ochiladi)

Deploy: **identity-service**. Migratsiya **1716000000292** (backfill / env yo'q). Frontend PR shart emas.

- 🟢 [identity] Mijoz raqami kuryer / market / xodim raqami bilan bir xil bo'lsa ham buyurtma ochiladi
  (`POST /orders`, `/orders/external`, bot, `POST /orders/ai-confirm`, hamkor `POST /partner/shipments`,
  sayt importi): ilgari **409** «Bu telefon raqam boshqa rolda allaqachon mavjud», endi shu raqamli
  **alohida mijoz** yaratiladi (yoki mavjud mijoz topiladi). Xodim yozuviga tegilmaydi. → Frontendda shu 409
  matniga bog'langan maxsus ishlov bo'lsa — endi kelmaydi.
- 🟢 [identity] Xodim yaratish / tahrirlash (`POST /couriers`, `/markets`, `/admins`, `/managers`, market
  operatori va h.k.) — raqam takrori faqat **xodimlar orasida** tekshiriladi: mijozda bor raqam bilan xodim
  ochiladi; boshqa xodimda band raqam — avvalgidek **409** «Bu telefon raqam allaqachon mavjud».
- 🟢 [identity] Parol bilan kirish (`POST /auth/login`) faqat xodim yozuvini ko'radi — bir raqam mijozda ham
  bo'lsa, kuryer avvalgidek kiradi. Mijoz OTP'si avvalgidek faqat mijoz yozuvi bilan.

### 2026-12-11 — «Tasdiqlangan summa»: filial bo'yicha muddat va market toggle'i

Deploy: **migration 1716000000291**, **branch-service**, **identity-service**, **order-service**, **api-gateway**.
Env / backfill yo'q. Hamma mavjud filial — muddat bo'sh (48 soat), hamma market — toggle yoqiq (avvalgidek).

- 🆕 [gateway] `PATCH /branches/:id` — `sale_confirm_hours` (0..720 butun soat; `null` yoki `''` — sukut 48; faqat
  SA/admin, HQ ham). `GET /branches/:id` va ro'yxatda qaytadi. Shu filial SOTGAN buyurtma (`orders.branch_id`) puli
  market bosh sahifasida va HQ market kartasida shuncha soatdan keyin «Tasdiqlangan». O'zgartirilsa — allaqachon
  sotilganlarga ham darhol. Menejer panelidagi filialning o'z 24 soati o'zgarmaydi.
  → FE: filial tafsilotida «Market pulini tasdiqlash muddati» (soat) maydoni.
- 🆕 [gateway] `PATCH /admin/markets/:id` — `sale_confirm_enabled` (boolean, sukut `true`, faqat SA/admin). Market
  ob'ektida qaytadi. → FE: market tafsilotida «Tasdiqlangan summa» switch'i.
- ✏️ [gateway] Market `myStat.amounts` va HQ kartasi `sale_amounts`: yangi `confirm_hours_min`, `confirm_hours_max`
  (puli berilmagan sotuvlardagi filial muddatlari; sotuv yo'q — 48), `confirm_enabled`. `confirm_hours` endi = max
  (avval doim 48). → FE: `confirm_enabled === false` bo'lsa «Tasdiqlangan» kartasi yashiriladi (HQ kartasida katta son
  — «Sotilgan»); matnda min ≠ max bo'lsa oraliq (masalan «24–72 soat»).

### 2026-12-07 — «Pul holati» (topshirish) va kassa tarkibi; kuryer / filial xodimiga market to'lovi ko'rinmaydi

Deploy: **order-service**, **api-gateway**, **logistics-service** (matn), **notification-service** (bot tugmasi).
Migratsiya / env / backfill yo'q. ⚠️ **Elchi-Frontend «handover-status» PR bilan BIRGA chiqadi** (kuryer kartasi
`to_be_paid` / `paid_amount` ni o'qimasligi kerak — aks holda eski FE kuryerga «0 so'm» ko'rsatadi).

- ⚠️ [gateway] KURYER, MENEJER, FILIAL, REGISTRATOR (superadmin/admin va market tomonisiz): buyurtma holati `paid` /
  `partly_paid` → `sold` hamma buyurtma javobida (ro'yxat, tafsilot, QR, skan, pochta, paket, sotish javobi, kassa
  tarixi, almashtirish, qo'shimcha xarajatlar `order_status`), tarixda (sold ↔ paid hodisalari olib tashlanadi,
  qolganida `sold`), eksportlarda. Status filtri: `sold` / `paid` / `partly_paid` dan biri — uchalasi;
  `GET /orders/status-counts` — `sold` ga qo'shiladi, `paid` = 0. `GET /orders/:id/settlement` — `market_settled`
  → `branch_settled`, `hq_to_market_at/_by` yo'q. → FE: bu rollarda «To'langan» tabi va filtr variantini yashiring.
- ⚠️ [gateway] KURYER javobida `to_be_paid`, `paid_amount`, `sale_market_paid_amount`, `sale_market_paid_max` YO'Q.
- 🆕 [gateway] Buyurtma ro'yxati / tafsilotida `handover` (kuryer, menejer, filial, superadmin, admin; boshqalarga
  maydon yo'q; xato / timeout — `null`): `{ courier: { to: 'branch'|'hq', stage, amount, handed, open } | null,
  branch: { stage | 'at_courier', amount, handed, open, paid_to_market_by_branch } | null }`. `stage`: `open` (hali
  topshirilmagan), `partial` (oldindan topshirilgan pul qisman qoplaydi — FIFO navbatidagi), `covered` (to'liq
  qoplaydi, keyingi topshirishda yopiladi), `handed` (topshirilgan), `nothing_due` (topshiriladigan pul yo'q).
  Kuryer — faqat o'z bo'g'ini; menejer — o'z filiali; superadmin — hammasi.
- 🆕 [gateway] `GET /finance/cashbox/courier/breakdown?courier_id=` (kuryer — o'zi; menejer — o'z filiali kuryeri;
  superadmin/admin) — kassa tarkibi: `rows[]` (`order_id`, `order_number`, `kind`, `created_at`, `amount`, `handed`,
  `open`, `stage` | `credit`) FIFO tartibida, `carry`, `leftover`, `debt`, `total` (= Σ summa − qoldiq),
  `cashbox_balance`, `difference` (kassa − total; 0 bo'lmasa — buyurtmaga bog'lanmagan yozuv), `truncated`.
- 🆕 [gateway] `GET /finance/cashbox/manager/breakdown` (menejer — o'z filiali; superadmin/admin `?branch_id=`):
  `from_couriers.couriers[]` (kuryer bo'yicha bo'limlar + `courier_name`), `to_hq.at_courier`, `to_hq.at_branch`,
  `to_hq.branch_market_prepaid`, `kassa`, `olinishi_kerak`, `berilishi_kerak`, `hq_qarzi` — `cashbox/manager/settlement`
  raqamlari bilan AYNI.
- 🟢 [bot] Kuryer kartasidagi «Qayta tiklash» tugmasi `rollback.allowed === false` da chiqmaydi.

### 2026-12-06 — Qo'shimcha xarajat «Daftar»ga yozilmaydi, eski izlar bitta tuzatish bilan qaytarildi (ega qarori)

Deploy: **order-service**, **finance-service**, **api-gateway** (faqat hujjat) (+ `@app/common`). Migratsiya
**274** (`ExtraCostLedgerNeutralize`) — bir martalik daftar tuzatishi. FE bog'liqligi yo'q.

- 🟢 Buyurtma qo'shimcha xarajati kompaniya pulini o'zgartirmaydi: market kassasidan E va pulni sarflagan
  kuryer/filial kassasidan E chiqim (avvalgidek). Endi **Balans → Yozuvlar** («Daftar»,
  `GET /finance/financial-balance/history`) ga `sell_extra_cost` / `cancel_extra_cost` va rollback'dagi
  `correction` (`rollback-extra:*`) yozuvlari **qo'shilmaydi** — «Daftar qoldig'i» endi ularga tushmaydi.
- 🟢 Eski yozuvlar o'chirilmaydi (tarix saqlanadi). Migratsiya ularni bitta `correction` qatori bilan
  neytrallaydi: `dedup_key` = `extra-cost-neutralize:<id>`, izoh «Qo'shimcha xarajat izlari daftardan
  chiqarildi (N ta yozuv, X so'm) — pul asosiy kassaga tegmagan…». Prod'da ~+3 428 000 so'm (summa
  migratsiya ishga tushganda hisoblanadi). Ro'yxatda u «Tuzatish (rollback)» manbasi bilan ko'rinadi.
- 🟢 Tizim P&L (`GET /finance/pnl`) va investor ulushi o'zgarmaydi — qo'shimcha xarajat va
  uning tuzatishlari avvalgidek hisobga kirmaydi.
- 🟢 Xarajat hisoboti (`GET /finance/financial-balance/expense-report`, «Kuryer haqi») natijasi o'zgarmaydi —
  qo'shimcha xarajat endi daftardan emas, market kassasidagi `extra_cost` oyoqlaridan sanaladi.

### 2026-12-06 — Chekda tuman o'tkazilgan (xizmat) viloyati nomi (ega talabi)

Deploy: **order-service** (+ `@app/common`). Migratsiya, env, backfill yo'q. FE PR bilan birga chiqadi
(Elchi-Frontend `fix/receipt-service-region`).

- ✏️ Yorliq/chek chop etish (`order.find_for_print` → gateway PDF yorlig'i): tuman boshqa viloyatga
  o'tkazilgan bo'lsa `region_name` — o'tkazilgan (xizmat) viloyat nomi (masalan, Qoraqalpog'istondan
  Xorazmga o'tkazilgan To'rtko'l — «Xorazm»). O'tkazilmagan tumanlarda o'zgarish yo'q. Buyurtma
  `region_id` si o'zgarmaydi.
- 🟢 Buyurtma javoblaridagi `district` obyekti (`logistics.district.find_by_ids`) allaqachon
  `assigned_region` va `assignedToRegion { id, name }` ni beradi — FE chek modeli shundan foydalanadi:
  `assigned_region ≠ region_id` bo'lsa viloyat o'rniga `district.assignedToRegion.name`.

### 2026-12-06 — Tuman boshqa viloyatga o'tkazilsa, HQ'dagi buyurtmalari ham yangi viloyat pochtasiga ko'chadi (prod xatosi)

Deploy: **logistics-service** + **api-gateway**. Migratsiya, env, backfill yo'q. Pul oyoqlariga tegilmaydi.

**Xato (prod, ~10 kun).** «Hududlar» sahifasida tuman boshqa viloyatga o'tkazilganda frontend faqat
`PATCH /district/:id { assigned_region }` yuboradi. Shu tumanning HQ'da qabul qilingan (eski viloyat YANGI
pochtasida turgan) buyurtmalari joyida qolardi va hech qaysi filialga jo'natilmasdi: eski viloyat filialiga
409 `district_not_served_by_branch` (tuman endi u viloyatniki emas), yangi viloyat filialiga esa pochta
hududi (LC-09) yo'l bermasdi. Ko'chirish yo'li (`rehome_open_orders: true` /
`POST /district/:id/rehome-open-orders`) bor edi, lekin hech qayerda chaqirilmasdi.

**Endi:**
- ✏️ `PATCH /district/:id` — xizmat viloyati amalda o'zgarsa, `rehome_open_orders` berilmasa ham shu tuman
  ochiq HQ buyurtmalari yangi viloyat YANGI pochtasiga ko'chadi. Natija `data.rehome` da
  (`{ moved, order_ids, from_post_ids, to_post_id, skipped }`), xato bo'lsa `data.rehome_error`
  (tuman baribir saqlangan, PATCH 200). `rehome_open_orders: false` — ko'chirmaslik.
  Buyurtma viloyati (`region_id`) o'zgarmaydi (ega qarori).
- 🟢 `GET /post/new` («Yangi pochtalar») — pochtasiz (filial partiyasi bilan HQ'ga kelgan) buyurtmalar endi
  `order.region_id` emas, tumanning XIZMAT viloyati pochtasiga yig'iladi. Prod'da aynan shu yo'l bilan
  Xorazmga o'tkazilgan Qoraqalpog'iston tumanlari buyurtmalari Qoraqalpog'iston pochtasiga tushib qotgan
  (menejer yaratgan buyurtmada `region_id` — geografik viloyat).
- 🟢 `GET /post/new` — boshqa viloyat pochtasida qolib ketgan shunday buyurtmalarni
  fonda o'zi to'g'ri viloyat pochtasiga ko'chiradi (javobni kutdirmaydi; sahifani yangilaganda to'g'ri
  pochtada). Tuzatishdan oldin o'tkazilgan tumanlar ham shu yo'l bilan tuzaladi. Audit:
  `logistics.post_rehome_district_orders`, `metadata.source = new_posts_self_heal`.

**Frontend:** majburiy o'zgarish yo'q. Ixtiyoriy — tuman ko'chirilgach `data.rehome.moved > 0` bo'lsa
«N ta buyurtma yangi viloyat pochtasiga ko'chirildi» deb ko'rsatish; `data.rehome_error` bo'lsa ogohlantirish.

### 2026-12-04 — Kuryer pochtasida topilmagan buyurtma kuryerda «Kutilmoqda» qoladi (ega talabi, kartasiz)

Deploy: **logistics-service** + **order-service** + **api-gateway** (birga). Migratsiya, env, backfill yo'q.
Pul oyoqlariga tegilmaydi.

- ✏️ [gateway] `PATCH /post/receive/:id` (kuryer o'z pochtasi, bulk): belgilanmay qolgan yo'ldagi buyurtma endi
  `on the road` emas — **`waiting` + `return_requested: true`**, kuryerda qoladi (`courier_id`/`post_id` o'zgarmaydi,
  `branch_id` — kuryer filiali). Yo'lda hech narsa qolmasa pochta `received`. HQ → filial o'tkazma pochtasi
  (menejer qabuli) — **o'zgarmagan** (yo'lda + belgi).
- ✏️ [gateway] `POST /post/:postId/orders/:orderId/return-request` (kuryer «kelmagan»): buyurtma `waiting` + belgi,
  kuryerda. Javobga `status` (`waiting`) va `post_status` qo'shildi (oxirgi yo'ldagisi bo'lsa pochta `received`).
  Qayta bosish — 200 `already_requested: true` (pochta yopilgan bo'lsa ham). Xabar: «… buyurtma sizda «Kutilmoqda» qoladi».
- ✏️ [gateway] `GET /post/orders/:id` — kuryer o'z **jo'natilgan** (`sent`) pochtasini ochsa: yo'ldagilar + shu pochtaning
  kuryerdagi `waiting` + `return_requested` (sababsiz) qatorlari (ilgari ular `on the road` bo'lib shu ro'yxatda edi).
  FE ularni jadvalda emas, «so'rov yuborilgan» izohida ko'rsatadi; skanerlansa so'rov qaytarib olinadi.
- ✏️ [gateway] `PATCH /post/receive/:id` `{ scan: true }`: kuryer o'z `waiting` + belgili buyurtmasini skanerlasa —
  so'rov qaytarib olinadi (faqat belgi o'chadi), `received_order_ids` da. Marketga qaytarish sababi (`return_reason`)
  bor qatorga tegilmaydi (`already_received`). So'rov shu orada ko'rib chiqilgan bo'lsa — `not_received` + tushunarli xato.
- ✏️ «Qaytarish» ro'yxati (`GET /post/return-requests/list`) — kuryer qatorlari endi `status: waiting` bo'ladi.
  Tasdiq — kuryerdan yechiladi (avvalgidek omborga); rad — kuryerda `waiting` qoladi, kuryer sotadi/bekor qiladi.
  Kuryer sotgan/bekor qilgan bo'lsa tasdiq o'sha qatorni o'tkazib yuboradi (409 qulf ostida), pulga tegilmaydi.
- ✏️ [order] Bekor qilish (`cancel`) kuryerdagi «topilmagan» so'rovni (sababsiz belgi) yopadi (sotuv kabi);
  marketga qaytarish niyati (initiate-return, sababli belgi) — o'zgarmaydi.
- ✏️ [order] «Marketga topshirildi» (to'g'ridan-to'g'ri, batchsiz): kuryer qo'lidagi belgili buyurtma uchun faqat
  `return_reason` (initiate-return) bo'lsa — «topilmagan» so'rovida 400.
- 🆕 Tarix (tracking) action'lari: `courier_return_requested` endi `on the road → waiting` ham bo'ladi
  (`metadata.source`: `post_receive` | `not_arrived`); yangi: `courier_return_withdrawn` (kuryer topdi),
  `return_request_approved`, `return_request_rejected` (holat o'zgarmagan qatorlar, `old/new_value.return_requested`).
- 🔧 Frontend: kuryer «Kutilmoqda»da «Qaytarish so'ralgan» belgisi; pochta sahifasida `waiting` + belgili qatorlar
  ham «so'ralgan» hisobida va skan bilan qaytarib olinadi; «Qaytarish» ro'yxati matnlari; yangi tarix yorliqlari.

### 2026-12-03 — «Rad etilgan → Tezkor qabul»: bekor buyurtmani HQ skaner bilan qabul qiladi (CY4FfGex)

Deploy: **api-gateway** + **logistics-service** + **order-service** (birga). Migratsiya, env, backfill yo'q.
Pulga tegilmaydi.

- 🆕 [gateway] `POST /post/cancel/hq-receive` `{ qr_token }` yoki qo'lda `{ order_id }` («EL-100081» → `81`).
  Rollar: superadmin, admin, HQ filialidagi menejer/registrator (boshqa filial — 403 `hq_scan_receive_hq_only`).
  - «Bekor · filialda» (pochtasiz, istalgan viloyat) — HQ darhol qabul qiladi: holat `cancelled` qoladi, holder → HQ,
    tarixda `cancelled_hq_scan_received` («HQ … filialidan skaner bilan qabul qildi»).
  - HQ ga ketayotgan bekor pochtadagi («Bekor · yo'lda») — `POST /post/cancel/receive/:id` bilan aynan bir xil
    (pochta soni kamayadi, oxirgisida pochta yopiladi).
  - 200: `data.result` = `received` | `already_received` (ikkinchi skan, xato emas), `source` (`branch` | `post` | null),
    `from_branch` ({id, name} | null), `post_id`, `post_closed`, `remaining_count`, `order` (yengil ko'rinish, ixtiyoriy).
  - Rad (hech narsa o'zgarmaydi): `data.reason` — 400 `order_not_cancelled`, `cancelled_with_courier`,
    `cancelled_before_pickup`, `cancelled_in_transit_to_branch`, `order_handed_to_market`, `order_closed`;
    409 `cancelled_post_missing` / `hq_cancelled_receive_conflict` / `canceled_post_conflict` (qayta skanerlang); 404.
- 🔧 Frontend: «Pochta → Rad etilgan» ichida HQ uchun ikkinchi ichki tab «Tezkor qabul» (skaner + qo'lda raqam,
  natijalar ro'yxati, dialog yopilmaydi).

### 2026-12-02 — Bitta operator — bir nechta market, 3b-1: ro'yxatlar hamma faol marketlar bo'yicha (ega D5)

Deploy: **order-service** + **search-service** + **catalog-service** + **api-gateway** (birga). Migratsiya, env,
backfill yo'q. Hozir har operatorda bitta market — javoblar o'zgarmaydi.

- ✏️ [gateway] Ikkinchi market qo'shilganda (keyingi bosqich, hali yopiq) market operatori `market_id` filtrisiz
  so'rasa — ilgari 400 «marketni tanlang» edi, endi **hamma faol marketlari birga** qaytadi:
  - `GET /orders`, `GET /orders/status-counts`, `GET /orders/export/excel`;
  - `GET /orders/extra-costs` (va isbotlari), `GET /orders/extra-cost-approvals`;
  - `GET /search`;
  - `GET /product/my-products` (har mahsulotda `market`).

  `market_id` bilan — o'sha bitta market (o'z marketlaridan biri, aks holda avvalgi 400/403).
- ✏️ [gateway] `PUT /orders/:id/special-categories` — operatorning istalgan faol marketidagi buyurtma.
- 🟢 Frontend: hozir o'zgarish shart emas. Ro'yxatlarda «Market» ustuni va filtri — FE bosqichida.

### 2026-12-02 — Skan-qabul: muddat, «qabul qilinmoqda» va yengil QR qidiruvi

Deploy: **order-service, api-gateway** (+ libs/common: barcha servislar — RPC xatosi navbatga qaytmaydi). Migratsiya yo'q.

- ✏️ [order] `POST /orders/receive` — yangi javoblar:
  - **409 `code: RECEIVE_IN_PROGRESS`** — shu buyurtmaning boshqa qabul so'rovi hali tugamagan (takroriy skan).
  - **504 `code: RECEIVE_DEADLINE`** — qabul muddat ichida tugamadi, buyurtma YOZILMADI (qayta yuborish xavfsiz).
  → **Frontendda:** 🔧 504/502/503/500/tarmoq va `RECEIVE_IN_PROGRESS` — yakuniy xato emas: holatni yengil qidiruv
  bilan tekshiring (`received` — muvaffaqiyat), aks holda bir marta qayta yuboring (qabul idempotent).
- 🟢 [order] `GET orders/qr-code/:token?view=light` — endi haqiqatan yengil (faqat nomlar, 1,5 s); maydonlar o'zgarmadi.
- 🟢 [common] javob kutilayotgan RPC xatoda qayta navbatga qo'yilmaydi (ilgari bir marta qayta bajarilardi).

### 2026-12-02 — Dashboard summalari: market 3 ta, menejer 2 ta (8Bn5CEjh)

Deploy: **order-service** + **branch-service** (+ api-gateway faqat swagger izohi). Migratsiya, env, qo'lda qadam yo'q.
Summalar HAMMA VAQT bo'yicha (ega aniqlashtirishi 2026-12-02): dashboard davri (`start_day`/`end_day`/`all`)
ularni o'zgartirmaydi. Tarif — sotuvda buyurtmaga qotirilgan ustunlar.

- ✏️ [analytics] `GET /analytics/dashboard` (MARKET): `myStat.amounts = { in_process, in_process_count, sold_net,
  sold_count, confirmed, confirm_hours: 48 }`:
  - `in_process` — «Jarayondagi buyurtmalar»: pochta qabul qilgan (holati `new`/`created` emas), puli marketga to'liq
    berilmagan (`paid` emas; `sold`, `partly_paid` qoladi) va «Marketga topshirildi» (`cancel_stage=market`) bo'lmagan
    buyurtmalar NARXI (`total_price`, tarif ayirilmaydi); `in_process_count` — ularning soni;
  - `sold_net` — «Sotuvdan sof tushum»: sotilganlar (`sold`/`paid`/`partly_paid`) `total_price − market_tariff`
    (Elchi tarifi); `sold_count` — ularning soni;
  - `confirmed` — «Tasdiqlangan summa»: shundan `sold_at` ≤ hozir − 48 soat. Rollback qilingan sotuv kirmaydi.
  - Market OPERATORI javobida `amounts` yo'q.
- ✏️ [branch] `branchDashboard.cards.amounts = { sold_net, sold_count, confirmed, confirm_hours: 24 }` va
  `visibility.amounts` — filial doirasidagi sotilganlar: `total_price − (courier_share ?? courier_tariff) − branch_share`
  (filial tarifi: kuryer/menejer ulushi + hamkor filial ulushi), `confirmed` — `sold_at` ≤ hozir − 24 soat.
  Faqat menejer va filialni ko'rayotgan SA/admin («Market kesimi» kabi); registrator/filial roli, `stats_unavailable`
  yoki eski order-service — `cards.amounts: null`, `visibility.amounts: false`.
- 🔧 Frontend: market bosh sahifasida «Jarayondagi buyurtmalar», «Sotuvdan sof tushum», «Tasdiqlangan summa»; filial
  panelida «Sotuvdan sof tushum», «Tasdiqlangan summa». Maydon yo'q bo'lsa kartalar chizilmaydi (yolg'on 0 yo'q).

### 2026-12-01 — «Qabul va yaratish»: bugun nechta buyurtma bor va nechtasi qabul qilingan (wTu14ux7)

Deploy: **order-service** + **api-gateway**. **Migratsiya 258** (faqat `order_tracking` qism indeksi
`IDX_order_tracking_new_received_at` — ma'lumot o'zgarmaydi). Env, qo'lda qadam yo'q.

- 🆕 [gateway] `GET /orders/intake-progress?market_id=` → `data: { business_day, day_start, day_end,
  totals: { total, received, waiting }, markets: [{ market_id, total, received, waiting, market }] }`.
  `waiting` — hozirgi `GET /orders/markets/new` ro'yxati (sanasiz); `received` — joriy ISH KUNIDA (`day_change_time`)
  `new` → `received` bo'lganlar (keyin sotilgan/bekor qilingani ham; o'chirilgani va yana «Yangi» bo'lgani
  sanalmaydi; filial paketi qabuli kirmaydi); `total` = `waiting` + `received`. Doira `markets/new` bilan AYNI
  (SA/admin — boshqa filialda yaratilganlarsiz, filial xodimi — o'z filiali, market — faqat o'zi, `market_id`
  e'tiborsiz). `markets[]` — bugun qabul qilingan, kutayotgani qolmagan marketlar ham (`waiting: 0`), market
  profili bilan (menejerga telefonsiz). Pul maydoni yo'q. Noto'g'ri `market_id` — 400.
- 🔧 Frontend: «Marketlar» xulosasi va jadvalida «N / M qabul qilindi», market sahifasi sarlavhasida shu market
  soni; qabuldan keyin so'rovni yangilash.

### 2026-11-28 — Bitta operator — bir nechta market, 3a: operator moliyasi market bo'yicha (ega D3)

Deploy: **finance-service** + **identity-service** + **api-gateway**. **Migratsiya 257** (eski `market_id` NULL
operator daromad/to'lov qatorlarini marketga biriktiradi — summa o'zgarmaydi). Env, qo'lda qadam yo'q.
Hozir har operatorda bitta market — raqamlar o'zgarmaydi.

- ✏️ [finance] Market «Operatorlar → To'lovlar»: `GET /finance/operator-payments/balances`, `…/earnings` va
  to'lovlar tarixi endi FAQAT shu market daromad va to'lovlari bo'yicha (ilgari operatorning barcha marketlari —
  bir nechta marketli operatorda boshqa market puli ko'rinardi). Eski Elchi (Asosiy kassadan) to'lovlari tarixda
  avvalgidek, endi `market_id` bilan. O'chirilgan operatorga to'lov chegarasi — shu market qoldig'i.
- 🆕 [gateway] `GET /finance/operators/me/balance` — `by_market: [{ market_id, earned, paid, balance }]` (har market
  o'z ulushini alohida to'laydi; `market_id: null` — biriktirib bo'lmagan eski qatorlar). `me/balance`,
  `me/earnings`, `me/payments` — ixtiyoriy `?market_id=` (o'z yozuvlari ichida filtr; noto'g'ri shakl — 400).
- 🟢 [finance] Operator komissiyasi buyurtma marketidagi a'zolik stavkasidan olinadi (hozir operator stavkasi bilan
  bir xil).
- 🟢 Frontend: hozir o'zgarish shart emas. «Daromadim» sahifasida market bo'yicha bo'lish — FE bosqichida.

### 2026-11-28 — Bitta operator — bir nechta market, 2-bosqich: gateway operator doirasi (ega D1–D8)

Deploy: **api-gateway** + **identity-service**. Migratsiya, env, backfill yo'q (jadval — #810, migratsiya 255).
Hozir har operatorda bitta market — foydalanuvchi uchun hech narsa o'zgarmaydi.

- 🟢 [gateway] Market operatorining marketi endi bitta joyda — uning **faol a'zoliklari**dan aniqlanadi (ilgari
  7 joyda `user.market_id`). Bitta faol marketli operator uchun javoblar va xatolar AYNAN avvalgidek.
- ✏️ [gateway] Ikkinchi market qo'shilganda (keyingi bosqich, hali yopiq) — operator uchun qoidalar:
  - so'rovdagi `market_id` faqat uning faol marketlaridan biri bo'lishi mumkin (aks holda avvalgi 400/403 yoki
    yangi 403 «Siz bu marketda operator emassiz»);
  - bitta marketda bajariladigan amal (buyurtma yaratish, AI parse/confirm, «Almashtirish» ro'yxati, mijoz
    takliflari, katalog, ombor) `market_id` siz — 400 «Siz bir nechta marketda ishlaysiz — marketni tanlang
    (market_id)»;
  - bitta buyurtmani ko'rish — operatorning istalgan faol marketidagi buyurtma.
- 🆕 [gateway] `GET /product/my-products?market_id=` — faqat market operatori uchun ixtiyoriy tanlov (o'z
  marketlaridan biri; bitta marketda shart emas). Market uchun e'tiborsiz.
- ✏️ [identity] `GET /users/:id` — market operatori qatorida `operator_markets: [{ market_id, status,
  is_primary, can_view_warehouse_stock }]` (ochiq a'zoliklar, asosiy birinchi). Eski `market` / `market_id`
  saqlanadi.
- 🟢 Frontend: hozir o'zgarish shart emas. Market almashtirgich va ro'yxatlardagi market ustuni — FE bosqichida.

### 2026-11-28 — To'lovni qaytarish / summani tuzatish smenaga bog'liq emas (T6, ega)

Deploy: **finance-service** (+ **api-gateway** — faqat Swagger matni). Migratsiya, env, backfill yo'q.

- ✏️ [finance] `POST /finance/history/:id/reverse` va `POST /finance/history/:id/correct-amount` (superadmin) endi
  filial yoki asosiy kassa smenasi YOPIQ bo'lsa ham o'tadi — 400 `BRANCH_SHIFT_REQUIRED` / `SHIFT_REQUIRED` bu
  yo'lda QAYTMAYDI (kechasi filial menejeriga «smenani och» deb qo'ng'iroq qilish shart emas). Smena ochiq bo'lsa
  teskari qatorlar shu smena jamisiga kiradi (yopilayotgan smena tuzatish commit'ini kutadi); yopiq bo'lsa —
  yopilgan smena hisoboti o'zgarmaydi, harakat keyingi smenaning ochilish qoldig'ida va hisobotida «Smenalar
  orasida (smenasiz)» bo'lib ko'rinadi. Oddiy to'lovlar (kuryerdan qabul, HQ'ga topshiriq, marketga to'lov,
  qo'lda kirim/chiqim) darvozasi O'ZGARMAGAN.
- 🟢 Frontend: o'zgarish shart emas. Tasdiq oynasidagi «Filial smenasi ochilmagan» / «Smenani ochish» qutisi
  endi bu yo'lda chiqmaydi (xato xaritasi eski BE bilan moslik uchun qolishi mumkin).

### 2026-11-28 — Tizim bo'yicha oylik daromad, xarajat, sof foyda (`GET /finance/pnl`) (ega)

Deploy: **api-gateway** (+ **libs/common**). Migratsiya va env yo'q. `finance.pnl.series` (#811) allaqachon
finance-service'da — qoidalar o'sha yerda, gateway qayta hisoblamaydi.

- 🆕 [gateway] `GET /finance/pnl[?from_day&to_day&granularity=month|day]` — faqat superadmin/admin (boshqa rol 403).
  Javob: `{from_day, to_day, granularity, items: [{period, gross, opex, net, other_income}], totals}`. `period` —
  `YYYY-MM` (sukut) yoki `YYYY-MM-DD`. `items` — oraliqdagi HAR oy, qatori yo'q oy 0 bilan (grafikda bo'shliq yo'q).
  Sukut: joriy oy bilan 12 oy (`from_day` = 11 oy oldingi oyning 1-kuni, `to_day` = bugungi ish kuni). Chetdagi
  oylar chala bo'lishi mumkin (joriy oy — bugungacha).
  - `gross` (Daromad) — sotuv foydasi + uning qaytarilishi + pickup haqi;
  - `opex` (Xarajat, musbat) — qo'lda chiqim, ish haqi, hisoblar (buyurtma qo'shimcha xarajati KIRMAYDI — marketdan
    ayriladi; BE #812);
  - `net` (Sof foyda) = `gross` − `opex` (manfiy bo'lishi mumkin);
  - `other_income` (qo'lda kirim) — alohida, sof foydaga KIRMAYDI; investorga foyda to'lovi umuman kirmaydi.
  Noto'g'ri sana, `from_day` > `to_day`, oraliq > 3700 kun — 400.
→ Frontend: superadmin/admin uchun oylik daromad / xarajat / sof foyda grafigi.

### 2026-11-27 — Rollback: superadmin HQ (Toshkent) sotuvini ham qaytaradi; kuryer/menejer xabarida market yo'q

Deploy: **order-service**. Migratsiya / env / backfill yo'q. FE o'zgarishi shart emas.

- 🟢 [order] `POST /orders/rollback/:id` va ro'yxat/tafsilotdagi `rollback` maydoni: HQ sotuvi (HQ kuryeri
  yoki HQ menejeri; hisob-kitob qatorida filial yo'q) pul HQ'ga topshirilgan / market to'langan bo'lsa ham
  superadmin uchun endi `allowed: true` (ilgari `CORRECTION_REQUIRED` «Kuryer to'lovi filialsiz qatorda…»).
  Naqd ko'chmaydi: kuryerga HQ krediti (keyingi HQ topshirig'ida), market oldindan olgan (keyingi to'lovidan).
  HQ kuryeri boshqa filialga o'tkazilgan bo'lsa — `CORRECTION_REQUIRED` («…bosh ofis (HQ) kuryeri emas…»).
- ✏️ [order] Kuryer / menejer uchun `PAID` / `PARTLY_PAID` rad xabari (`SUPERADMIN_ONLY`) endi bitta neytral matn:
  «Bu buyurtmani faqat superadmin qaytara oladi — superadminga murojaat qiling» (ilgari «Market to'langan…» /
  «Qisman to'langan…»). Kuryerga filial→market to'lovi va 246 izi ham aytilmaydi. Kod o'zgarmagan — FE matnni
  `rollback.message` dan oladi.

### 2026-11-27 — Kuryerdagi buyurtmalar: 72 soatdan oshgan, 48 soatga yaqin, kuryerlar bo'yicha + ogohlantirish (onXzDc5n)

Deploy: **order-service** (migratsiya **1716000000254**: `orders.courier_hold_warned_at` + qism indeks
`IDX_orders_courier_hold`), **api-gateway**, **libs/common** (notification-service katalogi —
`order.courier_hold_warning`). Yangi env (ixtiyoriy): `COURIER_HOLD_WARN_ENABLED` (sukut `true`),
`COURIER_HOLD_WARN_QUIET_HOURS` (sukut `22:00-08:00` Toshkent). BE FE'dan OLDIN chiqadi.

Soat — buyurtma kuryer qo'liga o'tgan paytdan (`last_handover_at`, holder COURIER: pochta kuryerga jo'natildi /
kuryer skan bilan oldi / kuryerdan kuryerga). Kuryer pochtani qabul qilganda soat qayta boshlanmaydi. Faqat holat
`on the road` / `waiting` / `waiting_customer`. Kalendar soat (ish kuni sozlamasi ta'sir qilmaydi).

- 🆕 [gateway] `GET /orders?courier_hold=any|near_48|over_48|over_72` (ham `GET /orders/status-counts`,
  `GET /orders/export/excel`): `near_48` — 36 ≤ soat < 48, `over_48` — 48–72, `over_72` — ≥ 72, `any` — kuryerdagi
  hammasi. Berilsa va `sort_by` yo'q bo'lsa — eng uzoq turgani birinchi (`last_handover_at ASC`). Rol doirasi
  o'zgarmaydi; faqat superadmin/admin, menejer, kuryer, market — registrator, operator, market operatori, logist
  **403**. Noto'g'ri qiymat — 400.
- 🆕 [gateway] `GET /orders/courier-hold/summary[?market_id&branch_id&region_id&courier_id]` → `{couriers: [{courier_id,
  courier: {id, name, phone_number}, total, under_36, near_48, over_48, over_72, oldest_since, oldest_hours,
  cancelled_held}], totals, now, thresholds: {near_from: 36, deadline: 48, over: 72}}`. Doira tokendan: SA/admin —
  hammasi (filtrlar bilan), menejer — o'z filiali, kuryer — o'zi, market — o'zi (`phone_number: null`). Boshqa rol
  403. `cancelled_held` — kuryerda turgan, hali qaytarish pochtasiga qo'yilmagan bekorlar.
- 🆕 [notification] `order.courier_hold_warning` — 36 soatda BIR MARTA (har kuryer topshirishida): kuryerga ilova +
  Telegram shaxsiy chat, marketga ilova + asosiy («create») Telegram guruhi; `link: /courier-hold?tab=near_48`,
  `data.audience: courier|market`, `data.order_ids`.
→ Frontend: `/courier-hold` sahifasi (tablar «72 soatdan oshgan» · «48 soatga yaqin» · «Kuryerlar bo'yicha») va
«Buyurtmalar» filtr panelida «Kuryerda turgan vaqti».

### 2026-11-27 — Carrier API: Olcha uslubidagi kirish (`/carrier/auth/token`, `/carrier/qrorder/find`) (ega)

Deploy: **api-gateway** + **integration-service** (migratsiya va yangi env yo'q). Eski `/carrier/*` yo'llari va
javoblari o'zgarmagan.

Ega: «Carrier integratsiyasi endpointlarini https://api.olchamarket.uz/swagger dagi endpointlar bilan bir xil qilish
kerak, faqat Elchinikini». Olcha'ning yetkazuvchiga tegishli ikki endpointi Elchi'da `/carrier/` ostida — baza manzili
`BASE_URL/carrier` bo'lsa yo'l, metod, maydonlar va javob/xato shakli Olcha'niki bilan bir xil:

- 🆕 [gateway] `POST /carrier/auth/token` `{username, password}` (JSON yoki form) → `{access_token, token_type:
  "Bearer", expires_in: 3600}`. `username` — **carrier akkaunt ID**, `password` — o'sha akkauntning `elc_` API kaliti
  (yangi sir yo'q). Kalit rotate qilinsa yoki akkaunt to'xtatilsa token darhol bekor bo'ladi.
- 🆕 [gateway] `POST /carrier/qrorder/find` `{qr_code}` (Bearer yoki `X-Api-Key`) → `{success, msg, data: {id,
  full_name, phone, additional_phone, region, district, address, comment, delivery_price, total_price, total_count,
  created_at, items, status, paid_online_amount}}`; posilkani `/carrier/scan` kabi qabul qiladi.
- ✏️ [gateway] barcha `/carrier/*` endi `Authorization: Bearer <access_token>` ni ham qabul qiladi (`X-Api-Key` ustun).
- 🔧 **Frontendda** (Integratsiyalar → Tashqi yetkazuvchi): akkaunt kartasida va kalit yaratilgan/almashtirilgan
  oynada **«Login (username): <akkaunt ID>»** ni ko'rsatish kerak — hozir ID ekranda yo'q, operator uni kompaniyaga
  aytolmaydi. «Carrier API imkoniyatlari» ro'yxatiga ikki yangi endpoint qo'shilsin.

Kontrakt: `docs/public/CARRIER_API.md` §10.


### 2026-11-26 — Kassa tarixi: «Marketga o'tkazma» izi kirim / chiqimga kirmaydi (ega)

Deploy: **finance-service** (migratsiya, env yo'q). ⚠️ Frontend jufti bilan birga chiqsin (aks holda eski ekranda juft
qatorlar avvalgidek ikkita, lekin jamilar endi to'g'ri).

«Marketga o'tkazma» (kuryer → market, HQ yoki menejer yozgan) va «Filialdan marketga o'tkazma» da pul kassaga KIRMAYDI,
lekin asosiy / filial kassasida bitta to'lov ichida ikki qator bor: «Kirim +X» va «Chiqim −X». Qoida (umumiy): bitta
`transfer_id` ichida AYNI kassada teskari amalli, teng summali oyoq — «o'tkazma izi». Shunday to'lovning T6 teskari
yozuvlari ham iz.

- ✏️ [finance] Kirim / chiqim jamilari izni hisobga OLMAYDI: `GET /finance/cashbox/main` (`income`, `outcome`),
  `GET /finance/cashbox/user/:id` va my-cashbox (`income`, `outcome`), `GET /finance/history/daily` (`totals`, kunlar,
  `*_count`), moliyaviy hisobot `periodTotals` / `periodMonthly`, kunlik snapshot. Qoldiq o'zgarmaydi.
- ✏️ [finance] `GET /finance/history?operation_type=income|expense` — iz qatorlari yo'q; `counts`: `income`, `expense`
  izsiz, `all = income + expense + iz juftlari soni` («Barchasi» da juft bitta qator).
- 🆕 [finance] Tarix qatorlarida (ro'yxat, asosiy kassa, kassa sahifasi, `/history/:id`): iz qatori
  `pass_through: true` va `pass_through_pair_id` (o'sha kassadagi juft qator id si). Boshqa qatorlarda kalit yo'q.
  → **Frontendda:** 🔧 juftni bitta kulrang qator qilish («Marketga o'tkazma · kuryer → market · kassaga kirmadi»),
  qatorlardan hisoblanadigan jamilarda `pass_through` ni o'tkazib yuborish.
- ✏️ [finance] `GET /finance/history` (operation_type siz, «Barchasi»): juftdan FAQAT kirim oyog'i qaytadi, chiqim oyog'i
  unga `pass_through_partner` (`id`, `operation_type`, `source_type`, `amount`, `balance_after`, `payment_method`,
  `source_user`, `pass_through: true` …) bo'lib biriktiriladi — sahifada juft bo'linmaydi, `pagination.total` =
  `counts.all`. Excel eksportlari va boshqa ichki o'quvchilar — avvalgidek ikkala qator. ⚠️ Frontend PR bilan BIRGA
  chiqsin: eski frontend kirim oyog'ini oddiy kirim deb ko'rsatadi.


### 2026-11-26 — Kassa Excel'lari: «Yo'nalish», «Holat», «Filiallar orqali marketlarga» (ega)

Deploy: **finance-service, api-gateway** (migratsiya, env yo'q). Frontend o'zgarishi shart emas.

- ✏️ [export] `GET /export/cashbox-history.xlsx` («Kassa tarixi», kuryer / market / asosiy kassa sahifasi) — oxirida ikki
  ustun: «Yo'nalish (kimdan → kimga)» (masalan «Kuryer Ali → Baraka Shop (o'tkazma, Urgut filiali menejeri yozgan)»,
  «Urgut filiali kassasi → Baraka Shop») va «Holat» («Qaytarilgan», «Qaytarish (#id)», «Tahrirlangan», «Tuzatilgan»).
- ✏️ [export] `GET /export/cashbox-report.xlsx` (asosiy kassa) — yangi bo'lim «Filiallar orqali marketlarga»: davrda
  menejerlar filial kassasi orqali marketlarga bergan pul (filial kassasidan to'lov, kuryer «Marketga o'tkazma»si);
  asosiy kassa balansiga KIRMAYDI. Kirim / chiqim izohida qaytarilgan to'lov belgisi. Filial hisoboti — o'zgarmagan.
- 🟢 [finance] ichki: `finance.history.find_all` → `include_route` (faqat gateway Excel'i; ommaviy API'da yo'q).


### 2026-11-26 — To'lovni qaytarish: filial ishtirokidagi to'lovlar ham (ega)

Deploy: **order-service** (avval yoki birga), **finance-service**, api-gateway (faqat hujjat). Migratsiya, env yo'q.
⚠️ Frontend shu PR bilan birga yoki OLDIN chiqsin: eski frontend B uchun «Asosiy kassa → Market» deb noto'g'ri yozadi
va «Summani tahrirlash» tugmasini ko'rsatadi (bossa 409 `reverse_only`).

- ✏️ [finance] `POST /finance/cashbox/history/:id/reverse` endi uch yangi yo'lni ham QAYTARADI (oldin 409
  `unsupported_type`):
  - **A** `courier_click_branch` — «Marketga o'tkazma», menejer yozgan (kuryer → filial → market): kuryer +X, market
    +X, filial sof 0;
  - **B** `market_branch` — filial kassasidan marketga to'lov: filial +X, market +X;
  - **C** `branch_click_market` — «Filialdan marketga o'tkazma» (HQ yozgan): filial +X, MAIN sof 0, market +X.
  Har birida buyurtmalar daftari ham orqaga (A: market → filial → kuryer; B: filial → market; C: market → filial → HQ).
- ⚠️ [finance] A / B / C da `POST …/correct-amount` — 409 `NOT_CORRECTABLE` + `reason: 'reverse_only'` (yangi sabab;
  «faqat qaytarish mumkin»).
- 🆕 [finance] `GET /finance/cashbox/history/:id` → `correctable.edit_allowed: boolean` va `correctable.transfer.variant`
  (`courier` | `courier_click` | `courier_click_branch` | `market` | `market_branch` | `branch_click_market`).
  `transfer.receiver` — pul QAYTADIGAN kassa (B va C da filial).
- 🟢 [finance] Oddiy filial → HQ topshirig'i (`branch_to_main`, naqd / o'tkazma) — avvalgidek `correctable: null`.
  → **Frontendda:** 🔧 «Qayerdan → Qayerga» `variant` bo'yicha (filial kassasi → market va h.k.); `edit_allowed: false`
  — «Summani tahrirlash» yo'q, izoh; `reverse_only` xato matni; «yozuvlari to'liq emas» o'rniga tushunarli matn.


### 2026-11-25 — GET /orders/:id: filial kontakti va kuryer kontakti (0Rn5U6AD)

Deploy: **branch-service, api-gateway** (migratsiya, env yo'q; tartib muhim emas — branch-service eski bo'lsa maydonlar
shunchaki kelmaydi).

- 🆕 [orders] `GET /orders/:id` → `branch` ga `phone_number: string | null` va
  `manager: {id, name, phone_number} | null` (filialning faol menejeri) qo'shildi. Filial — **buyurtma filiali**
  (`branch_id`), posilka hozir turgan joy emas. Kimga: SUPERADMIN, ADMIN, REGISTRATOR; MANAGER/BRANCH — faqat o'z
  filiali. MARKET, COURIER, LOGIST va boshqalarda kalit yo'q. Kesh 60 s. Ro'yxat, QR va skan javoblari — o'zgarmagan.
- 🟢 [orders] `courier: {id, name, phone_number} | null` shu javobda oldindan bor — registratorga alohida `GET users/:id`
  kerak emas.
  → **Frontendda:** 🔧 «Filial» qatori: nom, telefon (`tel:`), menejer; «Kuryer» — `courier` dan.

### 2026-11-25 — Menejer, filial va registrator market tarifini ko'rmaydi (D5NxxpJW)

Deploy: **api-gateway, order-service** (migratsiya, env yo'q). ⚠️ Frontend shu PR bilan birga yoki OLDIN chiqsin:
eski frontend menejer va registratorga «To'lanishi kerak / To'langan» ni «0 so'm» deb chizadi.

- ⚠️ [orders] MANAGER, BRANCH, REGISTRATOR javoblaridan olib tashlandi (null emas, kalit yo'q): `market_tariff`,
  `quoted_market_tariff`, `to_be_paid`, `paid_amount`, `sale_market_paid_amount`, `sale_market_paid_max`;
  `order.market` profilida `tariff_home`, `tariff_center`, `commission_*` va boshqa pul maydonlari. Qoladi:
  `branch_share`, `branch_cashbox_amount`, `courier_tariff`, `courier_share`, `total_price`. SUPERADMIN/ADMIN, MARKET,
  COURIER, LOGIST — o'zgarmagan.
  Yo'llar: GET /orders, /orders/:id, /orders/qr-code/:token, /scan/:token, kuryer ro'yxatlari, /orders/branch/cancelled,
  /orders/markets/new|cancelled, /orders/external/sources, PATCH /orders/:id, POST /orders/sell/:id (javob: `id`,
  `status`, …), initiate-return, mark-returned-to-market, /transfer-batches/:id(/remaining), /post/…,
  /post/return-requests/list, /finance/history/:id (`data.order`).
- ⚠️ [orders] `GET /orders/:id/settlement` — `market_amount` va `market_paid_by_branch_amount` (`extra_rows` ichida ham)
  faqat SUPERADMIN/ADMIN ga.
- ⚠️ [markets] `GET /markets` — MANAGER/BRANCH: `tariff_home`, `tariff_center` yo'q (`default_tariff` — tur — qoladi).
  REGISTRATOR — o'zgarmagan (yaratish formasidagi narx).
- ⚠️ [export] `GET /export/orders.xlsx` — MANAGER/BRANCH/REGISTRATOR faylida «To'langan», «To'lanishi kerak» ustunlari
  va «Xulosa»dagi market hisobi yo'q.
- ✏️ [orders] `POST /orders/sell/:id` 400 matni — `paidAmount` chegarasi summasi aytilmaydi.
  → **Frontendda:** 🔧 menejer / registratorda «To'lanishi kerak», «To'langan», «Market tarifi» chizilmasin; menejer
  yaratish formasida narx yo'q.

### 2026-11-25 — Barcha Excel / PDF hisobotlar yangi dizaynda (ega tasdiqladi)

Deploy: **notification-service** (migratsiya 1716000000250), **finance-service**, **file-service**, **api-gateway**. Env yo'q.
Yorliq / chek stikerlari o'zgarmadi.

- 🆕 [gateway] `GET /export/cashbox-report.xlsx` — SUPERADMIN / ADMIN: asosiy kassa; MANAGER: faqat o'z filiali. `shift_id`
  (davr — shu smena; boshqa kassaniki — 404) YOKI `from_date` / `to_date` (YYYY-MM-DD, Toshkent); hech biri — BUGUN.
  → **Frontendda:** 🔧 brauzerdagi `.xls` (`exportMainCashboxReport`) o'rniga; smena yopilganda `?shift_id=`.
- 🆕 [gateway] `POST /export/old-mails.xlsx` — sof render: `{ title, subtitle?, capped?, hide_courier?, labels?, rows[≤10 000] }`.
  → **Frontendda:** 🔧 `exportOldMailsToExcel` o'rniga.
- ✏️ [gateway] `GET /export/shifts.xlsx` — «Kassa», «Ochgan», «Yopgan» ustunlari; sanalmagan smenada soxta kamomad yo'q.
- ✏️ [gateway] `export/*.xlsx`, `orders/export/excel`, `post/:id/orders.xlsx`, `warehouses/:id/export`, karta ko'chirmasi —
  yo'l, parametr va ruxsatlar o'zgarmagan; 50 000 dan oshsa faylda DIQQAT (ilgari jim qirqilardi).
- ✏️ [notification] kampaniya «Yetkazilmaganlar» eksporti — `.xlsx` (200 content-type va fayl nomi); eski tugagan fon
  fayllari 7 kungacha `.csv`. → **Frontendda:** 🔧 «CSV» matnlari, zaxira fayl nomi.
- ✏️ [finance] smena hisoboti Excel / PDF; filial smenasida «HQ'ga topshirilgan» alohida qator (Telegram matnida ham).
- ✏️ [file] `POST /files/pdf` — rasmiy blank, shrift hujjat ichida (o'zbek belgilari buzilmaydi).

### 2026-11-25 — Sayt buyurtmasi noto'g'ri tumanga jimgina tushmaydi (himoya)

Deploy: **order-service** (migratsiya yo'q).

- ⚠️ [order] `POST /orders/external/receive` — tuman aniqlanmasa buyurtma YARATILMAYDI:
  `skipped[].reason = 'district_unresolved'` (ilgari zaxira tuman qo'yilardi, faqat CRM rad etardi).
- 🆕 `skipped[].reason = 'region_mismatch'` — saytning SOATO viloyati (`region`, masalan 1703) tumanning SOATO
  kodiga zid. `region` yuborilmasa yoki SOATO bo'lmasa tekshirilmaydi.
  → **Frontendda:** 🔧 matn va «Tuzatish»: tuman qo'lda tanlansa `region` maydoni bo'shatilsin (aks holda zid qoladi).

### 2026-11-25 — Asosiy kassa smenasi yopilganda har ulangan filialga O'Z hisoboti

Deploy: **notification-service**, **finance-service** (migratsiya / env yo'q; yangi ichki RMQ
`notification.telegram.branch_routes`, HTTP kontrakt o'zgarmadi).

- ✏️ [finance] ASOSIY kassa smenasi yopilganda (qo'lda / avtomatik / qayta yuborish) hisobot manzili sozlangan HAR
  filialga (HQ'dan tashqari) faqat o'z bo'lagi ketadi: shu smenada HQ'ga topshirgan puli (to'lovlar, jami, o'z Excel'i)
  va kassasidagi qoldiq. Manzil — filial sozlamasi (guruh yoki menejerlar). Boshqa filial / kuryer / market / asosiy
  kassa summasi yo'q. `report.recipients.branches.telegram` o'chirilsa — ketmaydi.
- ✏️ [finance] HQ (asosiy kassa) xabari, superadmin xabari, XLSX «Filiallar» varag'i va PDF — filiallardan qabul.
- ✏️ [finance] `GET /finance/shift/:id/report` → `deliveries[]`: `recipient_kind: 'branch'` qatorlari endi bir nechta
  (HQ + filiallar; `recipient_name` — filial nomi).
  → **Frontendda:** 🔧 qayta yuborish tasdig'ida «barcha ulangan filial guruhlari»; filial kartasi izohi.

### 2026-11-25 — Smena hisoboti: «Filial guruhi ulanmagan» sababi ko'rinadi, bot ulanmagan guruhda ogohlantiradi

Deploy: **finance-service**, **notification-service** (migratsiya / env yo'q).

- ✏️ [finance] `GET /finance/shift/:id/report` → `data.deliveries[]`: filial kassasi (asosiy kassa — HQ filiali)
  hisoboti Telegram guruhga sozlangan, guruh esa ULANMAGAN bo'lsa — `recipient_kind: 'branch'`,
  `channel: 'telegram_group'`, `status: 'failed'`, `failed_reason: 'Filial guruhi ulanmagan — …'`. Boshqa qabul
  qiluvchi bo'lmasa `data.report.status` avvalgidek `skipped` (qayta urinilmaydi). Ilgari `deliveries` bo'sh edi.
- ✏️ [finance] `POST /finance/shift/:id/report/resend` — shu holatda `data.status: 'skipped'` + sababli `deliveries`.
  → **Frontendda:** 🔧 `status: 'skipped'` javobida «Hisobot qayta yuborildi» deyilmasin; `skipped` bo'sh holat matni.
- 🟢 [notification] Bot guruhga qo'shilib 20 soniyada hech narsaga ulanmasa — guruhga ulash yo'li yoziladi (bir marta).

### 2026-11-25 — «Tashqi saytlar»: bitta nosoz mijoz yoki narx importni to'xtatmaydi

Deploy: **order-service** (migratsiya yo'q). Kontrakt shakli o'zgarmadi, yangi sabab yo'q.

- ✏️ [order] `POST /orders/external/receive` — telefon xodim / marketniki bo'lsa (identity 409) butun so'rov yiqilmaydi:
  faqat shu qator `skipped[].reason = 'customer_create_failed'`. Identity nosozligi (timeout, 5xx) avvalgidek xato.
- ✏️ [order] Jami narx (yetkazish bilan) 999 999 999 999.99 dan katta bo'lsa — `price_invalid` (ilgari 500).
- 🟢 [order] Narx va QR mijozdan OLDIN tekshiriladi: rad etilgan buyurtma mijoz yaratmaydi, mavjudini yangilamaydi.
- 🟢 [order] Mijoz kartasida uzun ism (100) va manzil (255) kesiladi, buyurtmada manzil to'liq qoladi. 20 belgidan uzun
  qo'shimcha raqam kesilmaydi: bitta raqam bo'lsa kanonik shakli, aks holda yozilmaydi.
  → **Frontendda:** shart emas (`customer_create_failed` va `price_invalid` matnlari bor).

### 2026-11-25 — «Tashqi saytlar»: minglik bo'shlig'i bilan yozilgan narx («150 000») o'qiladi

Deploy: **order-service** (migratsiya yo'q). Ega qarori 2026-11-25.

- ✏️ [order] `POST /orders/external/receive` — `total_price` / `delivery_price` satri minglik bo'shlig'i bilan yozilgan
  bo'lsa (`"150 000"`, `"1 500 000"`; oddiy, NBSP, tor va ingichka bo'shliq) son deb o'qiladi. Ilgari `price_invalid`
  bilan tashlanardi. CRM (qat'iy) importida ham shunday.
- 🟢 [order] Vergul, nuqta, valyuta va noto'g'ri guruh (`"99,000"`, `"150,5"`, `"150 000 so'm"`, `"15 0"`) avvalgidek
  `price_invalid`. Onlayn to'lov summasi (webhook) avvalgidek qat'iy — bo'shliqli matn rad etiladi.
  → **Frontendda:** 🔧 `pages/new_orders/sites/model/siteOrder.ts` `readAmount` — aynan shu qoida
  (`apps/order-service/src/lifecycle/external-price.ts`). Hozir u `"99,000"` ni 99, `"15 0"` ni 150 deb ko'rsatadi,
  backend esa rad etadi.

### 2026-11-25 — «Tashqi saytlar»: massiv `items` dagi kasr son va uzun nom importni to'xtatmaydi

Deploy: **order-service** (migratsiya yo'q). Kontrakt shakli o'zgarmadi.

- ✏️ [order] `POST /orders/external/receive` — `items` massiv bo'lganda qator ustunga sig'diriladi: son musbat butun
  bo'lmasa (`1.5`) yoki int4 ga sig'masa — 1; nom 255 belgiga kesiladi; buyurtma bo'yicha sonlar yig'indisini int4 dan
  oshiradigan qator — 1. Ilgari bunday qator 400/500 berib, bo'lakni yarim yo'lda uzardi (oldingilari yaratilgan,
  keyingilari yo'q), mijoz esa buyurtmasiz yaratilib qolardi. Matn yo'lidagi chegara bilan bir xil
  (`apps/order-service/src/lifecycle/external-item-limits.ts`).
  → **Frontendda:** 🔧 `pages/new_orders/sites/model/siteOrder.ts` `readItems` massiv shoxi — shu chegaralar, aks holda
  ro'yxatda `1.5 dona` ko'rinib, buyurtmaga 1 yoziladi.

### 2026-11-25 — «Tashqi saytlar»: `items` matn bo'lib kelganda ham mahsulot qatori yoziladi

Deploy: **order-service** (migratsiya yo'q). Eski buyurtmalar orqaga to'ldirilmaydi.

- ✏️ [order] `POST /orders/external/receive` — `items_field` qiymati MATN bo'lsa (Lidershop, Alion:
  `"Diskali soat x 1 = 99 000 so'm"`) undan mahsulot nomi va soni olinadi; qatorlar vergul / `;` / yangi qator
  bilan ajraladi. Ilgari matn tashlanardi: `items = []`, `product_quantity = 0`.
- ✏️ [order] Matn TO'LIQ ajralmasa — butun matn (255 belgigacha) bitta qator nomi, soni `total_count_field`
  (sukut `total_count`, musbat butun son) yoki 1. Harf ham raqam ham yo'q matn — bo'sh ro'yxat.
- 🟢 Summa matndan OLINMAYDI (avvalgidek `total_price` / `delivery_price`); `product_id` — `null`; massiv yo'li o'zgarmadi.
  → **Frontendda:** 🔧 `pages/new_orders/sites/model/siteOrder.ts` `readItems` — aynan shu qoida
  (`apps/order-service/src/lifecycle/external-items-text.ts`), aks holda ro'yxatda mahsulot ko'rinmaydi.

### 2026-11-25 — «Aloqani sinash» va saytdan olingan buyurtmalar soni

Deploy: **integration-service, order-service** (migratsiya yo'q).

- ✏️ [integration] `POST /integrations/:id/healthcheck` (va `/test`) — `endpoint` berilmasa bosh manzildagi
  404 / 405 / 403 (login o'tgan bo'lsa) xato EMAS: server javob berdi va login o'tdi. Yiqilish: login o'tmadi,
  401, 5xx, javob yo'q. `endpoint` berilsa avvalgidek faqat 2xx.
- ✏️ Javob `data`: `ok`, yangi `reason` (`auth_failed` · `auth_rejected` · `timeout` · `unreachable` ·
  `server_error` · `endpoint_failed` yoki `null`), yangi `auth_verified`, `status` (javob bo'lmasa `null`).
  Yiqilganda `message` — o'zbekcha sabab; «integration healthcheck completed» endi hech qachon kelmaydi.
  → **Frontendda:** 🔧 `reason` bo'yicha matn (uz/ru/en); `ctlDone` o'rniga «Aloqa bor».
- 🆕 [integration] `GET /integrations` va `GET /integrations/:id` — har qatorda `imported_orders`:
  `{ total, today, last_at }` (shu saytdan olingan buyurtmalar, buyurtmalarning o'zidan sanaladi; `today` —
  Toshkent kuni). `null` — noma'lum (order-service javob bermadi), 0 EMAS. `total_synced_orders` / `last_sync_at`
  bu emas — ular chiquvchi holat sinxroni.
  → **Frontendda:** 🔧 «Tashqi saytlar» va konsolda shu maydon ko'rsatilsin.

### 2026-11-25 — «Tashqi saytlar»: buyurtma saytdagi tuman va viloyat pochtasiga tushadi (prod hodisasi)

Deploy: **order-service, logistics-service** (migratsiya yo'q).

- ✏️ [order] `POST /orders/external/receive` — tuman SOATO kodi bo'yicha HAQIQATAN topiladi (ilgari kod
  logistics'ga yetmasdi va har buyurtma jadvaldagi birinchi tumanga, ya'ni bitta pochtaga tushardi).
- ✏️ [order] Buyurtma viloyati FAQAT tumandan olinadi; saytning `region` i (SOATO kodi) `region_id` ga
  yozilmaydi. Tuman viloyatga biriktirilmagan bo'lsa — `skipped[].reason = 'region_unresolved'` (avvalgidek).
- 🟢 Ulanish sozlamasidagi «Viloyat» maydoni (`region_code_field`) endi o'qilmaydi — kontrakt o'zgarmadi.

### 2026-11-23 — Bekorlarni marketga topshirish: market QR sukut bo'yicha majburiy, admin o'chira oladi (skan auditi #43)

Deploy: **order-service, api-gateway** (migratsiya yo'q). Ega qarori 2026-11-23.

- ✏️ [order] `POST /orders/markets/:id/cancelled/handover` va `POST /orders/:id/mark-returned-to-market` —
  market `cancelled_handover_qr_required !== false` (sukut) bo'lsa avvalgidek `authorization_token` (MHA-…)
  majburiy. `false` bo'lsa token SO'RALMAYDI: topshirish QR'siz, usul `market_handover_method = 'no_qr'`
  (qo'lda — `manual`). 2026-10-02 dan beri bayroqqa qaramay QR talab qilinardi — bayroq `false` marketga
  topshirish to'xtab qolardi.
- 🟢 [order] QR'siz ommaviy topshirishlar ham «Topshirilgan» partiyasiga yig'iladi (xodim + market uchun 5
  daqiqalik ichki sessiya, `authorized_via = 'no_qr'`, tokensiz).
- ⚠️ [gateway] `PATCH markets/:id/cancelled-handover-qr` — endi FAQAT SUPERADMIN/ADMIN (market roli — 403).
  `POST markets` da menejer `cancelled_handover_qr_required` yubora olmaydi (e'tiborsiz — sukut `true`).
  → **Frontendda:** 🔧 «Marketga qaytarish» oynasi (`MarkReturnedModal`) bayroq `false` bo'lsa QR so'ramasin.

### 2026-11-23 — Operator hisobi faqat superadmin va admin uchun (B1te60bD)

Deploy: **api-gateway** (migratsiya yo'q).

- ⚠️ [finance] `GET /finance/operators/:operator_id/{balance,earnings,payments}` — rollardan
  `manager` olib tashlandi, endi faqat `superadmin`, `admin`. Menejer filial cheklovisiz
  istalgan market operatorining hisobini o'qiy olardi. Menejer va boshqa rollar → **403**.
  `x-roles` `openapi.json` da yangilangan.
  → Frontend: o'zgarish shart emas — «Hisob» bo'limi (`OperatorAccountSection`) faqat
  superadmin/admin uchun chiziladi. `useOperatorPayments.ts` dagi «SUPERADMIN, ADMIN, MANAGER»
  izohi eskirgan (🟢).

### 2026-11-23 — Skan auditi: idempotent topshirish/QR, filial paketi sabablari, skan limiti

Deploy: **order-service, logistics-service, branch-service, api-gateway** (migratsiya yo'q).

- ✏️ [order] `POST /orders/markets/:id/cancelled/handover` — allaqachon shu marketga topshirilgan
  (`returned_to_market`) buyurtma qayta yuborilsa **200**, `data.already_handed_order_ids` da (ilgari umumiy 400).
  Hech narsa topshirilmasa `closed_count: 0`, `message: "Buyurtmalar allaqachon marketga topshirilgan"`.
  → **Frontendda:** 🔧 `already_handed_order_ids` — «Allaqachon topshirilgan», qator topshirilganlarga o'tadi.
- ✏️ [order] `POST /scan/market-cancelled` (QR va kod) — ruxsat hali amal qilsa va skanerlagan AYNAN shu xodim
  bo'lsa, qayta skan/kod **200** (yangi `authorization_token`, `expires_at` o'zgarmaydi, `reissued: true`).
  Ilgari «QR allaqachon ishlatilgan». Boshqa xodim — avvalgidek 400.
- ✏️ [order] `POST /branches/transfer-batches` xatosi endi sababi bilan: `code` =
  `ORDER_NOT_FOUND` | `ORDER_OTHER_BRANCH` | `ORDER_ALREADY_IN_BATCH` (`details.batch_id`) | `ORDER_NOT_NEW`
  (`details.status`) | `ORDER_NOT_ASSIGNABLE`. «allaqachon» so'zi faqat `ORDER_ALREADY_IN_BATCH` matnida.
  → **Frontendda:** 🔧 «allaqachon» substringi o'rniga `code` ga tayaning.
- ✏️ [order] transfer batch tafsiloti va qolganlari (`GET transfer-batches/:id`, `/remaining`) — har `items[]` da
  `qr_code_token` (boyitish yiqilsa ham bor). `order.transfer_batch.create` javobida `created_batch_ids`.
- ✏️ [order] `POST /orders/external/receive-by-scan` — allaqachon `received` posilka `unmatched` emas,
  `data.already_received: [{ token, order_id }]` da; hammasi qabul qilingan bo'lsa `ok: true, received: 0`.
  → **Frontendda:** 🔧 `already_received` — qabul qilingan deb ko'rsating («0 qabul qilindi» emas).
- 🟢 [gateway] skan route'lari global 60/daq emas, `SCAN_THROTTLE` (sukut 300/daq): `GET orders/qr-code/:token`,
  receive-by-scan, `PATCH post/receive/:id`, `post/receive/scan/:id`, `post/receive/order/:id`,
  `POST branches/transfer-batches`, `transfer-batches/:id/receive-orders`, `POST scan/market-cancelled`,
  `POST integrations/:slug/scan-intake`.
- 🟢 [logistics] pochta hisoblagichi parallel qabulda yo'qolmaydi (atomik); skan-biriktirish xulosasi 1,5 s.

### 2026-11-23 — Operator komissiyasi va to'lovlari (audit 2026-11-22 #8, #9, #10, #23)

Deploy: **api-gateway**, **finance-service**, **order-service** (migratsiya yo'q).

- ✏️ [finance] — `GET/POST /finance/operator-payments/missing-earnings`: endi operatorning
  BARCHA sotuvlari ko'riladi (5000 talik sahifalar, ichkarida). Avval faqat eng yangi 5000 ta
  olinardi va eskilari hech qachon hisoblanmasdi. `truncated: true` endi faqat 100 000 dan
  ortiq sotuvda (yoki deploy oynasida eski order-service bilan) — «qolgani keyingi bosishda»
  degan va'da noto'g'ri bo'lardi.
  → **Frontendda:** 🔧 `MissingEarningsDialog`: `truncated: true` bo'lsa «barcha sotuvlarga
  komissiya yozilgan» / «Hisoblanadigan buyurtma yo'q» matnini ko'rsatmang — «Sotuvlar juda
  ko'p, hammasi ko'rilmadi» deng.
- 🆕 [finance] — `POST …/missing-earnings` javobida `revoked` — yozish paytida sotuvdan
  chiqqan (rollback) buyurtmalar soni; ularning ulushi darhol olib tashlanadi. Odatda 0.
  → 🟢 ko'rsatish shart emas.
- ✏️ [finance] — `POST /finance/operator-payments`: **o'chirilgan** o'z operatoriga ham to'lov
  yoziladi (avval 404 «Operator topilmadi» — qoldig'i «Qoldiq»da abadiy qolardi), lekin faqat
  to'lanmagan qoldiqni yopish uchun: summa qoldiqdan oshsa yoki qoldiq yo'q bo'lsa — **409**
  (`message` da ko'pi bilan qancha yozish mumkinligi). O'chirilmagan operatorga avvalgidek
  avans ham yoziladi.
  → **Frontendda:** 🔧 «Operatorlar → To'lovlar» da `status: 'deleted'` va `balance > 0`
  operatorga «To'lov yozish» tugmasini yoqing (summa sukut — qoldiq), 409 xabarini ko'rsating.
- 🟢 [finance] — `GET /finance/operator-payments/earnings` va `/finance/operators/me/earnings`
  sahifalari barqaror (`createdAt`, keyin `id`): backfill qatorlari endi sahifalarda
  takrorlanmaydi va yo'qolmaydi.

### 2026-11-23 — `POST /orders/receive` qayta qabulda idempotent (skan auditi)

Deploy: **order-service** (migratsiya yo'q).

- ✏️ [order] — `POST /orders/receive` javobi `data: {}` o'rniga
  `data: { received_ids: string[], already_received_ids: string[] }`.
- ✏️ [order] — allaqachon `received` holatidagi buyurtma qayta yuborilsa **200**
  (`already_received_ids` da, `message: "Buyurtmalar allaqachon qabul qilingan"`). Ilgari
  404 «Buyurtmalar topilmadi» edi — skaner real posilka uchun «Topilmadi» ko'rsatardi.
  Bunday buyurtma qayta yozilmaydi (pochta, javobgarlik, webhook yo'q). Aralash so'rovda
  (`new` + `received`) faqat `new` lari yoziladi. Boshqa holatlar (`on_the_road`, `sold` …)
  avvalgidek 404/400; begona filialning qabul qilingan buyurtmasi — 403.
- 🟢 [order] — bir buyurtma bir vaqtda ikki so'rovda kelsa (timeout'dan keyin qayta skan),
  ikkinchisi birinchisini kutadi va `already_received_ids` bilan qaytadi — pochta
  hisoblagichi ikki marta oshmaydi.
  → **Frontendda:** 🔧 skan-qabulda `already_received_ids` ichidagi id — «Allaqachon qabul
  qilingan» (shu sahifadan avval yuborilgan bo'lsa — o'zimizning qabul, «Qabul qilindi»).

### 2026-11-22 — Kargo to'lovi takrorida `cashbox_posted: null` bo'lishi mumkin (ZE5zqXxu)

Deploy: **integration-service** (migratsiya yo'q).

- ✏️ [integration] — `POST /integrations/:id/remittances` ayni `Idempotency-Key` bilan
  takrorlanganda (`data.idempotent_replay: true`) `data.cashbox_posted` endi
  `true | false | null`. Ilgari NULL → `false` qaytardi. NULL — kassa holati **noma'lum**:
  birinchi so'rov hali kassaga yozayotgan bo'lishi mumkin (kassa yozuvi tranzaksiyadan
  keyin), yoki bayroq saqlanmagan.
  → **Frontendda:** 🔧 `null` ni «Kassaga yozilmadi — qo'lda kiriting» deb ko'rsatmang
  (pul ikki marta kirim bo'ladi). Alohida holat: «Kassa holati aniqlanmoqda — Asosiy
  kassa tarixini tekshiring, qo'lda kiritmang».

### 2026-11-19 — Buyurtma rollback: menejer, superadmin va kuryer qoidalari (ega qarorlari D1–D4)

Deploy: **order-service, api-gateway** (migratsiya yo'q). Joriy prod relizidan KEYIN.

**Qoidalar** — `POST /orders/rollback/:id` va ro'yxatdagi `rollback` maydoni AYNI funksiyadan (`evaluateRollbackEligibility`):

| Aktor | Holat | Natija |
|---|---|---|
| Menejer (faqat o'z filiali; `can_sell_cancel` shart) | pul kuryerda (PENDING) | ✅ |
| Menejer | **D1:** kuryer pulni filialga topshirgan (COURIER_SETTLED) | ✅ — topshirilgan summa kuryerning keyingi topshirig'iga kredit (superadmin M6 yo'li bilan bir xil) |
| Menejer | pul HQ'ga o'tgan / market to'langan / filial marketga to'lagan (PR-C) | ❌ 400 `SUPERADMIN_ONLY` |
| Menejer | **D4:** bekor buyurtma — posilka o'z filialida yoki o'z filiali kuryerida | ✅ |
| Menejer, kuryer | **D4:** bekor posilka jo'natilgan (bekorlar paketi / pochta — `cancelled (sent)` yoki `canceled_post_id`), HQ'da, marketda, `closed` | ❌ 400 `PARCEL_NOT_IN_BRANCH` |
| Superadmin | **D2:** hammasi — HQ'ga o'tgan, market to'langan, PR-C qatorlari ham | ✅ — naqd ko'chmaydi, daftar teskari (pastda) |
| Kuryer | o'ziga biriktirilgan, pul o'zida (PENDING) | ✅ |
| Kuryer | pulni filialga topshirgan (COURIER_SETTLED) | ❌ 400 `COURIER_REMITTED` |
| Kuryer | pul HQ'ga o'tgan / market to'langan / filial marketga to'lagan | ❌ 400 `SUPERADMIN_ONLY` |

M6 xavfsizlik sabablari (manfiy / kredit qator, filialsiz yoki HQ qatori, kuryer boshqa filialga o'tgan, snapshot mos emas) menejerga ham amal qiladi → 400 `SUPERADMIN_ONLY` (aniq sabab `message` da), superadminga → 400 `CORRECTION_REQUIRED`. Masalan: kuryer qo'shimcha xarajat bilan bekor qilib, o'sha kreditni topshiriqda ishlatgan buyurtma (S6) — avtomatik qaytarilmaydi; xabar yo'l ko'rsatadi: «… Superadmin: Moliya → kuryer to'lovlari tarixida shu topshiriqni qaytaring yoki tahrirlang (T6); shundan keyin buyurtmani qaytarish mumkin bo'ladi».

**Xato kodlari** (400 / 403 tanasida `code` + `message`; ro'yxatda `rollback.code` + `rollback.message` — matn AYNAN bir xil):

| `code` | HTTP | Matn (sukut; aniq sabab bo'lsa `message` uni almashtiradi) |
|---|---|---|
| `NOT_ALLOWED_ROLE` | — | Buyurtmani qaytarish faqat superadmin, menejer va kuryer uchun. **Faqat ro'yxatdagi `rollback` maydonida**: endpointning o'zi bunday rolga RolesGuard'ning umumiy 403 ini (kodsiz) qaytaradi |
| `NO_PERMISSION` | 403 | Sizda buyurtmani sotish / bekor qilish huquqi yo'q — qaytarish ham mumkin emas |
| `STATUS_NOT_ROLLBACKABLE` | 400 | Rollback mumkin emas (status: …) |
| `NO_SALE_RECORD` | 400 | Bu buyurtma sotish amali orqali sotilmagan (sotuv vaqti yo'q) — … Superadminga murojaat qiling |
| `NOT_OWN_BRANCH` | 400 | Buyurtma sizning filialingizga tegishli emas |
| `NOT_OWN_ORDER` | 400 | Buyurtma sizga biriktirilmagan |
| `PARCEL_NOT_IN_BRANCH` | 400 | Posilka filialdan jo'natilgan (bekorlar paketi, pochta, HQ yoki market) — qaytarib bo'lmaydi |
| `SUPERADMIN_ONLY` | 400 | Faqat superadmin qaytara oladi (yoki aniq sabab: «Buyurtma puli bosh ofisga o'tgan — …», «Market to'langan buyurtmani …», M6 sababi) |
| `COURIER_REMITTED` | 400 | Pul filialga topshirilgan — buyurtmani menejer yoki superadmin qaytaradi |
| `CORRECTION_REQUIRED` | 400 | Hisob-kitob holati avtomatik qaytarishga yaramaydi — buxgalteriya tuzatishi kerak (yoki aniq M6 sababi). Migratsiya 246 orqaga qaytarilganda konvertatsiya qilingan qator ham shu (superadmin; boshqa rol — `SUPERADMIN_ONLY`) |
| `STATE_CHANGED` | 400 | Rollback holati o'zgargan — qayta urinib ko'ring (qaror va tranzaksiya orasida to'lov / status o'zgardi; faqat endpoint) |
| `INVALID_TARGET` | 400 | Noto'g'ri qaytarish maqsadi (`target_status`; `cancelled_sent` faqat kuryerga). Ruxsatdan KEYIN tekshiriladi — ruxsat yo'q bo'lsa avval o'sha kod (faqat endpoint) |

**Superadmin (D2) — daftar teskarisi** (naqd ko'chmaydi; HQ neti 0, har tomon Σ saqlanadi — PG testda isbotlangan):
- kuryerga kredit (`courier_to_branch` qoldig'i += `courier_amount`) — kuryer filialga topshirgan bo'lsa;
- filialga kredit (`branch_to_hq` qoldig'i +=) — filial shu buyurtma bo'yicha AMALDA bergan pul: HQ'ga o'tgan / market to'langan qatorda `branch_amount` (HQ'ga to'lagani + marketga to'lagan P); kuryer topshirgan + filial marketga qisman P to'lagan qatorda faqat P;
- market oldindan olgan (`hq_to_market` qoldig'i **+=**, musbat qoldiq — HQ marketga oldindan bergan; keyingi HQ → market FIFO uni avval ishlatadi, ya'ni keyingi to'lovidan ayiriladi) — market AMALDA olgan pul: HQ to'lagan qatorda `market_amount`; filial to'lagan qatorda P;
- (X, M) filial → market qoldig'i tegilmaydi.

**Kassa tarixi (`cashbox_history`)** — har bosqichda bir xil, sotuv oyoqlarining ko'zgusi, `source_type: correction`, izoh «[ROLLBACK] …»:
- market kassasi — chiqim (yig'ilgan − market tarifi). Market to'langan bo'lsa kassa **manfiyga** tushadi (market bizga qarzdor) — «Kassa qarzga ishlaydi» sozlamasidan qat'i nazar (tuzatish yozuvi). Shu market uchun menejerning «Marketga to'lov» chegarasi (`payable = min(ulush, max(qarz, 0))`) qarz yopilguncha 0 bo'ladi;
- kuryer kassasi — chiqim (yig'ilgan − kuryer ulushi), agar sotuv kuryer kassasiga yozgan bo'lsa (topshirilgan bo'lsa kassa manfiy = kredit);
- filial kassasi — chiqim, agar sotuv filial kassasiga yozgan bo'lsa (menejer / filial sotuvi);
- HQ (MAIN) kassasiga yozuv YO'Q; qoldiqlar (kredit / debet) faqat daftarda — kassa tarixida ko'rinmaydi. Natija xabarida: «Kuryer filialga topshirgan N so'm …», «Filialga N so'm keyingi HQ topshirig'iga hisoblanadi», «Market N so'm oldindan olgan — keyingi to'lovidan ayiriladi».

**Endpointlar**
- ✏️ [gateway] `GET /orders` (hamma tablar va rollar), `GET /orders/:id`, kuryer ro'yxatlari (`GET /orders/courier/orders`, `GET /orders/courier-orders`): har buyurtmada **`rollback: { allowed, code, message }`** — joriy foydalanuvchi uchun. Sahifaga bitta qo'shimcha so'rov (N+1 yo'q). Order-service javob bermasa yoki 1.5 s da ulgurmasa — `rollback: null` (noma'lum; ro'yxat kechikmaydi). Ko'p rolli foydalanuvchi: ustunlik superadmin > kuryer > menejer (endpoint bilan bir xil). Rollback qila olmaydigan rol — `allowed: false, code: 'NOT_ALLOWED_ROLE'`. (`GET /scan/:token` javobida buyurtma amallari yo'q — maydon qo'shilmagan.)
- ✏️ [gateway] `POST /orders/rollback/:id`: rad etilganda tanada `code` (yuqoridagi jadval); 403 — `NO_PERMISSION` (rollback roli yo'q — RolesGuard 403, kodsiz). Tashqi xizmat (identity / branch / logistics) javob bermasa — 503 (ruxsat taxmin qilinmaydi). Qaror va bajarish orasida to'lov hisob-kitob qatorini o'zgartirsa — 400 `STATE_CHANGED` (qayta urinish yangi qaror bilan). Kuryer shu orada boshqa filialga o'tkazilsa (D1 / M6 kredit yo'li) — 400 `SUPERADMIN_ONLY` (superadmin — `CORRECTION_REQUIRED`), qayta urinish ham shu javobni beradi; tekshiruv tranzaksiyadan oldin qat'iy qayta o'qiladi — undan keyingi millisekundlik oyna qoladi (filial o'zgarishi branch-service'da, qulfsiz). Market / kassa (identity, finance) javob bermasa — 503: ro'yxat maydoni identity uchun sahifaga bitta tekshiruv qiladi (javob yo'q — `rollback: null`), finance uchun tekshirmaydi — maydon `allowed: true` bo'lsa ham endpoint 503 berishi mumkin (qayta urinish). Timeout **60 s** (sotish / bekor qilishdagidek; avval 8 s). `Idempotency-Key` (mavjud): takror — avvalgi natija (200), ayni kalit boshqa tana bilan — 422, bajarilayotgan — 409.

**Frontend action items:**
- 🔧 «Qaytarish» (rollback) tugmasi — faqat **`rollback.allowed`** dan (`OrdersTable` / `pages/orders`, kuryer ro'yxati `RollbackOrderDialog`, buyurtma tafsiloti / tahriri `new_orders`). Status / rolga qarab o'zingiz hisoblamang. `rollback === null` — tugmani ko'rsatmang (yoki bosilganda server qaror qiladi).
- 🔧 Ruxsat yo'q bo'lsa sabab — **`rollback.message`** (tooltip yoki o'chirilgan tugma ostida); 400/403 bo'lsa oynada javobdagi `message` ni ko'rsating (`code` bo'yicha alohida matn shart emas).
- 🔧 Har rollback so'roviga **`Idempotency-Key`** (bitta bosish = bitta kalit; qayta urinishda o'sha kalit).
- 🟢 Ma'lum cheklov (keyingi kartaga): rollback + qayta sotishdan keyin hisob-kitob qatori keyingi kuryer / filial to'lovigacha `COURIER_SETTLED` / `PENDING` ko'rinishida qolishi mumkin (summa to'g'ri, kredit qoldiqda) — keyingi to'lov FIFO'si uni yopadi.
- 🔧 Superadmin tasdiq oynasida: «Pul HQ'ga o'tgan / market to'langan buyurtma — naqd ko'chmaydi, kuryer/filial krediti va market qarzi daftarga yoziladi» ogohlantirishi.
### 2026-11-19 — Menejer faqat o'z filiali marketlariga, filial ulushi doirasida to'laydi — 63HO6cBU (PR-C)

Deploy: **order-service, finance-service, api-gateway** + **migratsiya 1716000000246** (`order_settlement.market_paid_by_branch_at/_by` — nullable, `market_paid_by_branch_amount` — `NOT NULL DEFAULT 0`; yangi `order_settlement_branch_market_carry` jadvali; qisman indeks; faqat qo'shimcha, backfill yo'q). Kam yuklamali vaqtda. PR-A (#726) va PR-B (#728) dan keyin chiqadi. order-service finance bilan birga yoki undan oldin chiqsin. ⚠️ **Orqaga qaytarish** (birinchi menejer to'lovidan keyin PR-C kodini qaytarish yoki migratsiya 246 `down()`) — faqat shu tartibda, aks holda pul ikki marta to'lanadi:
  1. menejerning market to'lovlarini o'chirish;
  2. finance outbox'da yetkazilmagan `branch_to_market` advance = 0 ni kutish (`status` — `pending` yoki `failed`);
  3. order-service va finance-service'ni to'xtatish;
  4. konvertatsiya: `psql -v ON_ERROR_STOP=1 -f scripts/order/convert-246-before-down.sql` (filial to'lagan qism → `order_settlement_carry` branch_to_hq / hq_to_market; yetkazilmagan advance bo'lsa o'zi ABORT qiladi; ko'chirilganlar izi — `order_schema.order_settlement_246_conversion`);
  5. migratsiya 246 `down()`: `npm run db:revert -- --expect=SettlementMarketPaidByBranch1716000000246` (oxirgi migratsiya boshqa bo'lsa hech narsa qilmaydi; `npm run migration:revert` bu yerda yaramaydi). Konvertatsiyasiz rad etadi (chetlab o'tish yo'q);
  6. tekshirish: `SELECT max("timestamp") FROM order_schema.migrations` = `1716000000245`, `order_settlement` da `market_paid_by_branch_*` ustunlari yo'q;
  7. eski kodni ishga tushirish.

  Konvertatsiyadan keyin (iz jadvalida qator bor) PR-C kodi filial → market yo'lini yopadi: `manager/markets`, `cashbox/user/:marketId` (menejer) va menejer to'lovi — **503** (rollback yarim yo'lda qolsa ham ikki marta to'lanmaydi). 246 `up()` qayta yurgizilsa ham rad etadi (ulushlar qayta tirilmasin). **Fix-forward** (PR-C ni qayta yoqish): xizmatlar to'xtatilgan holda `psql -v ON_ERROR_STOP=1 -f scripts/order/reconcile-246-after-reup.sql` — izdan filial to'lagan holatni, (X, M) qoldiqlarini tiklaydi, ko'chirilgan summalarni `order_settlement_carry` dan ayiradi, 246 ustunlarini o'zi qo'shadi va izni o'chiradi; so'ng `migration:run`. Konvertatsiyadan keyin daftar o'zgargan bo'lsa (qator holati boshqa / o'chirilgan, qoldiq ishlatilgan) — ABORT, qo'lda solishtirish kerak.

  Qulflar va himoyalar: konvertatsiya skripti avval finance kassalarini `EXCLUSIVE` qulflaydi (ochiq menejer to'lovi tugashini kutadi — u kassa qatorini share tekshiruvidan oldin `FOR UPDATE` qiladi, outbox'ga esa oxirida yozadi), so'ng outbox'ni tekshiradi; 246 `down()` ham finance outbox'da yetkazilmagan (`pending`/`failed`) `branch_to_market` advance bo'lsa rad etadi. Skript qulfni 5 s dan ortiq kutmaydi (`lock_timeout`), lekin jonli yozuvchilar (to'lovlar, FIFO) qulf olinguncha va konvertatsiya davomida to'xtab turadi — shuning uchun 3-qadam (xizmatlarni to'xtatish) baribir shart. `db:revert` oxirgi BAJARILGAN migratsiyani (`id`, TypeORM qaytaradigani) va eng yangi `timestamp` li migratsiyani tekshiradi — ikkalasi `--expect` ga teng bo'lmasa hech narsa qaytarmaydi.

**Ta'riflar**
- **Filial marketi** — o'chirilmagan buyurtmasida `orders.home_branch_id` = menejer filiali bo'lgan market.
- **Filial ulushi** (`branch_share`) — pul hali filialda (kuryerdan qabul qilingan, HQ'ga berilmagan) va filial hali to'lamagan qism: Σ (`market_amount` − filial allaqachon to'lagan qism). Har (shu jumladan qisman) to'lovdan keyin ulush **darhol** to'langan summaga kamayadi. Hisobga faqat quyidagi daftar qatorlari kiradi:
  - buyurtmaning `home_branch_id` = filial;
  - daftar qatorining `branch_id` = filial;
  - holati `COURIER_SETTLED`.
- Manfiy qo'shimcha xarajat qatorlari ulushni kamaytiradi.
- X filialda yaratilgan, lekin uni boshqa filial yoki HQ yetkazgan buyurtma X ulushiga kirmaydi — u HQ orqali to'lanadi.

**Endpointlar**
- 🆕 [gateway] `GET /finance/cashbox/manager/markets` (faqat MANAGER).
  - Query: `search` (market nomi yoki id), `page`, `limit` (≤ 100).
  - Javob: `data: { branch_id, items: [{ market_id, name, status, branch_share, payable }], total_share, total_payable, pagination: { total, page, limit, totalPages } }`.
  - **`payable` — «To'lash mumkin»** = min(`branch_share`, max(marketga qarz, 0)). To'lov chegarasi aynan shu (marketga qarzdan ortiq hech qachon to'lanmaydi — HQ oldindan to'lagan bo'lsa ulush hali ko'rinishi mumkin).
  - ⚠️ `payable` daftarga hali tushmagan (bir necha soniya oldingi) to'lovlarni hisobga olmaydi — qisqa vaqt haqiqiy chegaradan katta ko'rinishi mumkin. Ustun — 400 javobidagi «To'lash mumkin: N so'm»: FE 400 matnini foydalanuvchiga ko'rsatsin.
  - Identity'da yo'q (o'chirilgan) market ro'yxatda ham, to'lovda ham (403), ko'rishda ham (403) yo'q.
  - Order-service yoki finance javob bermasa (shu jumladan timeout yoki buzuq javob) — **503** «Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring» (bo'sh ro'yxat emas). Filialda 500 dan ortiq market bo'lsa ham ishlaydi.
  - Tartib — ulush bo'yicha kamayib boradi. Ulushi 0 bo'lgan market ham ro'yxatda turadi, lekin unga to'lab bo'lmaydi.
- ✏️ [gateway] `GET /finance/cashbox/user/:marketId` — menejer o'z filiali marketini ochsa, avvalgi 403 o'rniga 200 qaytadi:
  - javob: `data: { cashbox: { id: null, user_id, cashbox_type: 'markets', balance: <filial ulushi>, balance_cash: <ulush>, balance_card: 0 }, branch_id, branch_share, payable, user: { id, name, status }, history: [], cashboxHistory: [] }`;
  - marketning umumiy qarzi va tarixi menejerga ko'rsatilmaydi;
  - filialga aloqasi yo'q market → avvalgidek 403;
  - ulushni yoki market qarzini tekshirib bo'lmasa (order-service / finance xatosi, buzuq javob) → **503** «Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring».
- ⚠️ [gateway] `POST /finance/cashbox/payment/market` — **MENEJER** uchun:
  - so'rov: `{ market_id, amount, comment?, payment_date? }`;
  - `payment_method` yuborilmaydi. Eski FE yuborgan `cash`/`click`, `card_id`, `source_user_id` e'tiborsiz qoladi, server `cash` yozadi;
  - `click_to_market` → **400**;
  - filialga aloqasi yo'q market → **403** «Bu market sizning filialingizga buyurtma topshirmaydi — to'lov HQ orqali»;
  - summa «To'lash mumkin» dan (= min(filial ulushi − daftarga hali tushmagan to'lovlar, max(marketga qarz, 0))) oshsa → **400** «Summa to'lash mumkin bo'lgan summadan oshib ketdi (To'lash mumkin: N so'm)» — N aynan shu min (marketning butun HQ qarzi ko'rsatilmaydi). Market «Kassa qarzga ishlaydi» yoqilgan bo'lsa ham shu chegara amal qiladi. Tekshiruv finance'da (idempotentlikdan keyin) — takroriy Idempotency-Key bilan muvaffaqiyatli to'lov avvalgi natijani (200) oladi;
  - `market_id` — boshida nolsiz musbat ID (`'0201'` → **400**);
  - ulushni tekshirib bo'lmasa (order-service javob bermasa) → **503** «Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring», pul ko'chmaydi.
  - **Superadmin/admin** uchun `payment_method` endi DTO'da ixtiyoriy, lekin ular uchun **majburiy** (yo'q → 400 «payment_method bo'lishi shart» — ilgari class-validator matni «payment_method must be one of …» edi). Ularning yo'li boshqa jihatdan o'zgarmagan.
- 🟢 [ledger] Menejer to'lovi faqat shu filial va shu market qatorlariga yoziladi (eskisidan boshlab). Qator to'liq to'lansa — «market filial tomonidan to'langan»; qisman to'lov qatorning o'zida saqlanadi va boshqa market yoki filialga hech qachon o'tmaydi. Avval ikki mustaqil FIFO boshqa market va filial qatorlarini ham yopardi.
- 🟢 [finance] Ulush chegarasi pul tranzaksiyasi ichida, (filial, market) qulfi ostida qayta tekshiriladi: daftarga hali tushmagan oldingi to'lovlar ayiriladi — parallel yoki tez ketma-ket ikki to'lov ulushdan oshmaydi (ortig'i **400** «Summa to'lash mumkin bo'lgan summadan oshib ketdi (To'lash mumkin: N so'm)»). Ulushni tekshirib bo'lmasa (order-service javob bermasa) — **503** «Filial ulushini tekshirib bo'lmadi — birozdan so'ng qayta urinib ko'ring», pul ko'chmaydi.
- 🟢 [ledger] (Himoya) Har ehtimolga ulushdan oshgan qism shu (filial, market) juftiga saqlanadi va keyingi shu market sotuvi uni qoplaydi.
- 🟢 [ledger] Menejer to'lovidan keyin «HQ ga berilishi kerak» (`branch_summary.branch_payable`, `all-info`) aynan to'langan summaga kamayadi:
  - qolgan qarz = `branch_amount` − filial to'lagan qism (to'liq to'langanda faqat HQ ulushi `branch_amount − market_amount`);
  - admin filialdan pul olganda to'liq to'langan qatorlar darhol «market to'landi» holatiga o'tadi va HQ ularni marketga qayta to'lamaydi; qisman to'langan qatorni HQ marketga faqat qolgan qismini to'laydi;
  - market ulushi 0 bo'lgan qator (masalan, market ulushi 0 sotuv yoki kechiktirilgan E zanjiri) ham filial HQ'ga topshirganda darhol «market to'landi» — HQ → market da 0 so'm bilan osilib qolmaydi; `hq_to_market_at/_by` ham o'sha lahzada yoziladi (filial marketga to'lagan qatorda — yozilmaydi);
  - ⚠️ Ma'lum, eskidan qolgan: HQ yo'lidagi market ulushi 0 qatorlar (HQ kuryeri / HQ to'g'ridan sotuvi — kuryerdan to'g'ri HQ'ga) hali `BRANCH_SETTLED` da keyingi HQ → market to'lovini kutadi (bu reliz o'zgartirmaydi);
  - HQ'ning market qarzi (moliyaviy balans) ham shunga kamayadi.
- 🟢 Market ulushi filial tomonidan (qisman yoki to'liq) to'langan buyurtmani rollback qilib bo'lmaydi (400). Filialdan marketga to'lovni T6 bilan tuzatish yoki qaytarish ham avvalgidek yopiq.
- 🟢 Olib ketish (pickup-visit) haqlari filial to'lovida ushlanmaydi (global, HQ to'lovida).

**Frontend action items:**
- 🔧 `SettlementPickerDialog` (`give`, menejer): ro'yxatni `GET /finance/cashbox/manager/markets` dan oling va «To'lash mumkin» sifatida **`payable`** ni ko'rsating (`branch_share` emas — aks holda ekrandagi summa 400 beradi). Ro'yxat bo'sh bo'lsa — `EmptyState` «Bu filialga buyurtma topshiradigan market yo'q». `GET /markets` dan foydalanmang.
- 🔧 `cashDetail.tsx?type=market` (menejer): summa chegarasi — **`payable`**. Usul va karta tanlovi yo'q. So'rov: `{ market_id, amount, comment?, payment_date? }`.
- 🔧 e2e mock'larini shu javob shakllariga moslang; 403 holatini yashirmang.

### 2026-11-19 — Filialda «Kassadan xarajat» va «Kassani to'ldirish» yo'q — 63HO6cBU (PR-B)

Deploy: **finance-service va api-gateway**, migratsiyasiz.

- ⚠️ [gateway] `PATCH /finance/cashbox/spend` va `PATCH /finance/cashbox/fill` — endi faqat **SUPERADMIN / ADMIN** (asosiy kassa). **Menejer → 403.**
- ⚠️ [finance] Filial kassasiga (`cashbox_type: branch`) qo'lda chiqim → 400 «Filial kassasidan xarajat qilinmaydi — filial puli HQ'ga topshiriladi», kirim → 400 «Filial kassasini qo'lda to'ldirib bo'lmaydi».
- ⚠️ [gateway] `GET /finance/cashbox/expense-categories` — menejer → 403 (SA/admin avvalgidek).
- ⚠️ [gateway] `POST /finance/receipts` (chek yuklash) va `GET /finance/receipt-settings` — faqat SA/admin; menejer → 403 (`manual_expense` cheki menejerda yo'q).
- 🟢 «Filial daromadini yechish» (o'z foydasi doirasida chiqim) — alohida karta (t7ewOeOP), hali yo'q.

**Frontend action items:**
- 🔧 Menejer interfeysidan «Kassadan xarajat», «Kassani to'ldirish», xarajat kategoriyalari va chek yuklashni olib tashlang.

### 2026-11-19 — P0: filial kassasi naqd/kartaga AJRALMAYDI (bitta jami) — 63HO6cBU

Deploy: **finance-service va api-gateway** + **migratsiya 1716000000245** (`BranchCashboxSingleBucket`). Relizda 240–245 bitta tranzaksiyada (scripts/db-prepare.ts), kam yuklamali vaqtda. ⚠️ 241/243/244 indekslari CONCURRENTLY'siz — eski finance-service ishlab turgan paytda filial pul tranzaksiyasi bilan **deadlock** bo'lishi mumkin: shunda deploy'ni (db-prepare) qayta yurgizing (bitta tranzaksiya — yarim holat qolmaydi). Runbook: `npm run db:check-cashbox -- --snapshot=/tmp/cb-pre.json` migratsiyadan OLDIN, `-- --compare=/tmp/cb-pre.json` KEYIN (jami o'zgarmasligi kerak). **Orqaga qaytarish (revert):** kodni qaytargach `migration:revert` (245 `down()` — faqat jami o'zgarmagan kassalarda bo'linish tiklanadi); so'ng OCHIQ filial smenalarini yopib-qayta oching va arxiv filial karta ko'chirmalariga (ledger) qaramang — eski kod yangi kodning filial `click` qatorlarini karta harakati deb o'qiydi. Orqaga mos: eski FE so'rovlari 500 bermaydi — eskirgan maydonlar e'tiborsiz; FAQAT noto'g'ri formatdagi `card_id` / `branch_card_id` (raqamli ID emas) yoki bo'sh satr `payment_method` (SA/A) — DTO validatsiyasi **400** (avvalgidek).

Muammo: admin filialdan «O'tkazma» bilan pul olmoqchi bo'lganda filialning KARTA bo'lagi bo'sh bo'lsa 400 «Karta hisobida yetarli mablag' yo'q» qaytardi (menejer kuryer pulini odatda «naqd» deb qabul qiladi). Endi filial kassasi bitta jami: `balance_cash` = jami, `balance_card` doim 0 (FOR_COURIER / FOR_MARKET dagidek).

- ⚠️ [gateway] `POST /finance/cashbox/payment/courier` — **MENEJER** uchun `payment_method` endi **YUBORILMAYDI** (DTO'da ixtiyoriy). Server o'zi `cash` yozadi. Menejer yuborsa ham: `cash` / `click` — e'tiborsiz (→ `cash`), `card_id`, `branch_card_id` — e'tiborsiz; `click_to_market` → **400** («Marketga o'tkazma» filialda yo'q); `receipt_id` → 400 (avvalgidek). **SUPERADMIN/ADMIN** (HQ kuryeridan MAIN'ga) uchun `payment_method` avvalgidek **MAJBURIY** (yo'q → 400), `card_id` (HQ kartasi) avvalgidek.
- ✏️ [gateway] `POST /finance/cashbox/payment/branch-to-main` — filial oyog'i **JAMIdan** yechiladi (usuldan qat'i nazar). `payment_method` (`cash` | `click` | `click_to_market`) va `card_id` (HQ nomli kartasi) — avvalgidek, faqat MAIN oyog'iga ta'sir qiladi; tarixda SA/A uchun usul saqlanadi. `branch_card_id` — **eskirgan**, yuborilsa e'tiborsiz (ilgari `click_to_market` da 400 edi). Yetmasa (qarz o'chiq): 400 **«Filial kassasida yetarli mablag' yo'q»** (ilgari «Naqd kassada…» / «Karta hisobida…»). «Kassa qarzga ishlaydi» yoqilgan filialda — jamidan ortig'i ham o'tadi (filial manfiy).
- ✏️ [finance] Filial kassasi javoblarida (`cashbox/my-cashbox`, `cashbox/main` (menejer), `cashbox/user/:id/main`, `all-info`, tarix `balance_*_after`) **`balance_card` doim 0**, `balance_cash` = `balance` (jami). Eski tarix qatorlari o'zgarmaydi.
- ✏️ [gateway] Tarix (`GET /finance/history`, `history/:id`, `cashbox/my-cashbox`, `cashbox/main`, `cashbox/user/:id/main`, `cashbox/user/:user_id`, `cashbox/all-info` → `allCashboxHistories`) — har qatorda yangi ixtiyoriy **`branch_leg: true`** (filial kassasi qatori yoki kuryer → filial to'lovining kuryer qatori). **Kuryer** ko'rinishida bu qatorlarda `payment_method`, `card_id`, `card`, `transfer_source_user_id`, `transfer_source_user` — `null` (eski qatorlarda ham). **Ega qarori (Q2): menejer va registrator usulni ko'radi** (SA/admin kabi) — filial kassasi baribir bitta jami. `branch_leg` belgisi qoladi: FE filial qatorida karta tanlovi/bloki ko'rsatmasin.
- ✏️ [finance] `GET /finance/history/:id` — filial kassasi qatorida `card` bloki endi doim `null` (hamma rol uchun: filialda karta yo'q; «Asosiy karta» sintezi ham, eski nomli karta ham qaytmaydi). MAIN — o'zgarmagan.
- ✏️ [finance] `GET /finance/shift/:id/report` — filial smenasida `card: null`; `operations[]` — tur × usul (menejer ham usulni ko'radi, ega qarori Q2), jami bitta. Telegram xabari va XLSX/PDF fayli: filialda bitta «Jami», «Karta» bo'limi va «Kartalar» varag'i yo'q.
- ⚠️ [gateway] `GET /finance/cashbox/cards?branch_id=` (va menejer) — filial uchun `cards: []` (Asosiy karta yaratilmaydi), `balance_card: 0`, `total_card: 0`, `default_balance: 0`, `in_sync: true`, yangi **`cards_disabled: true`**. `include_inactive=true` — eski (nofaol) filial kartalari, `balance: 0`. Filial kartasida **yaratish, Asosiy qilish, faollashtirish, kartalararo o'tkazma, karta↔naqd konvertatsiyasi → 400** «Filial kassasi naqd va kartaga ajratilmaydi — filialda karta amallari yo'q». Eski kartaning ko'chirmasi (`cards/:id/ledger`) va o'chirish (qoldiq 0) — ishlaydi. MAIN kartalari — o'zgarmagan.
- ✏️ [finance] **Filial smenasi** — bitta «Sanalgan summa»: ochishda `opening_balance_cash` = jami, `opening_balance_card` = 0; yopishda `closing_balance_cash` = sanalgan jami (eski FE `closing_balance_card` ham yuborsa — jamiga qo'shiladi), `expected_balance_card` = 0, `discrepancy_card` = **null**, `total_*_card` = 0 (barcha kirim/chiqim `total_*_cash` da). Filial smenasida `accounts[]` (karta qoldig'i / skrinshot) **so'ralmaydi va e'tiborsiz** (filial `branch_account_check_enabled` yoqilgan bo'lsa ham). MAIN smenasi — o'zgarmagan.
- 🟢 [migratsiya 245] Har filial kassasi: `balance_cash += balance_card`, `balance_card = 0` (`balance` o'zgarmaydi); filial kartalari nofaol, nomli qoldig'i 0 (o'chirilmaydi, tarix saqlanadi); ochiq filial smenasining ochilishdagi karta surati jamiga qo'shiladi. Idempotent, `down()` bilan.
- 🟢 T6 tuzatish / qaytarish filial qabulida — jami bo'yicha (karta tekshirilmaydi). «Kassa qarzga ishlaydi» yoqilgan filialda qabulni qaytarish jami manfiyga tushirsa ham o'tadi (dev'dagi xulq); qarz o'chiq — 409 `INSUFFICIENT_BALANCE`. Eski «O'tkazma» (click) qabulini summa bo'yicha tahrirlashda yangi qatorlar `cash` bilan yoziladi (teskari qatorlar — asl usulda).
- 🟢 [migratsiya 245] Har filial kartasining jamiga o'tgan qoldig'i karta ko'chirmasiga (`cards/:id/ledger`) bitta qator bo'lib yoziladi: «Migratsiya 245: karta qoldig'i jamiga» (`card_to_cash`). Eski filial kartasi ko'chirmasi migratsiya vaqtigacha (`deactivated_at`) — deploy'dan keyingi filial qatorlari arxiv «Asosiy karta»ga yig'ilmaydi.
- ✏️ [finance] `GET /finance/shift/settings?cashbox_user_id=<filial>` — `account_check_enabled: false`, `cards: []` (filialda karta tasdiqlash rejimi yo'q). `branch_account_check_enabled` **eskirgan**: javobda doim `false`, PATCH'da qabul qilinadi (boolean bo'lmasa 400), lekin saqlanmaydi.
- ✏️ [finance] Avtomatik ochilgan filial smenasi ham bitta jami bilan (`opening_balance_card: 0`).
- ✏️ [finance] `DELETE /finance/cashbox/cards/:id` — arxiv filial «Asosiy karta»si qoldig'i 0 bo'lsa endi o'chadi (soft; ilgari doim 400). MAIN Asosiy kartasi — avvalgidek 400.
- ✏️ [finance] `POST /finance/cashbox` (SA/A) — filial / kuryer / market kassasi `balance_card` bilan yaratilsa, u naqdga qo'shiladi (`balance` = `balance_cash`, `balance_card` = 0).
- 🟢 Kuryer tarixida bog'lanmagan eski «kuryer → qabul qiluvchi» to'lov qatorlari (`transfer_id` yo'q, manba — kuryerning o'zi; filialga bo'lishi mumkin) ham `branch_leg: true` — kuryerga usul ko'rsatilmaydi (xavfsiz tomon). «Market sotuvda to'langan» kuryer qatorlari (manba — market) — usul ko'rinadi.

**Frontend action items:**
- 🔧 Menejer «Kuryerdan pul qabul qilish» oynasi: to'lov usuli (Naqd / O'tkazma / Marketga o'tkazma) va karta tanlovini **olib tashlang** — faqat summa (+ izoh, sana). So'rov: `{ courier_id, amount, comment?, payment_date? }`.
- 🔧 Admin «Filialdan pul qabul qilish»: filial kartasi tanlovini (`branch_card_id`) **olib tashlang**; usul (Naqd / O'tkazma / Marketga o'tkazma) va HQ kartasi (`card_id`) — qoladi. Filialning mavjud summasini `balance` (jami) dan ko'rsating — naqd/karta bo'linmasi YO'Q.
- 🔧 Filial kassasi sahifalari (menejer va admin): naqd/karta bo'linmasi va «Kartalar» bo'limini yashiring (`cards_disabled: true` bo'lsa). Filialda karta↔naqd va kartalararo tugmalari ko'rsatilmasin.
- 🔧 Filial smenasini ochish/yopish: bitta «Sanalgan summa» maydoni (`closing_balance_cash`), karta maydoni va karta skrinshotlari yo'q.
- 🔧 Kuryer tarixida `payment_method === null` qatorlarida usul ustunini bo'sh qoldiring (yoki «—»). Menejer usulni ko'radi (Naqd / O'tkazma / Marketga o'tkazma) — lekin filial kassasida karta tanlovi va «Kartalar» bo'limi yo'q.


### 2026-11-19 — Pul summalari: ko'pi bilan 2 kasr xonasi va yuqori chegara (PR-D, A-5)

Deploy: **api-gateway, finance-service**, migratsiyasiz. Real summalarga ta'sir yo'q (so'm, tiyingacha).

Muammo: pul DTO'lari `@Min(0.0000001)` va kasr/maksimum cheklovsiz edi — 0,005 so'm olish filialda 100,00 qoldirib MAIN ga +0,01 «yaratardi» (har chaqiruvda), `1e19` → 500 (numeric overflow), `9e17` → JS double siljishi.

- ⚠️ [gateway] Quyidagi summalar endi **ko'pi bilan 2 kasr xonali** va **≤ 10 000 000 000 000** (1e13 so'm; JS double tiyingacha aniq oraliq — 1e15 da tiyin siljiydi) bo'lishi shart, aks holda **400** (validatsiya):
  - musbat (≥ 0,01): `payment/courier`, `payment/market`, `payment/branch-to-main`, `cashbox/spend`, `cashbox/fill`, `cashbox/balance`, kartalararo o'tkazma va konvertatsiya, T6 `new_amount`, integratsiya remittance `amount` (ilgari ≥ 1, kasr cheksiz);
  - ≥ 0: smena yopish `closing_balance_cash`, `closing_balance_card`, karta qoldig'i `entered_balance`;
  - ishorali (±1e13): kassa yaratish `balance`, `balance_cash`, `balance_card`; smena ochish `opening_balance_*`; moliyaviy balans yozuvi `amount` (ilgari ±1e15);
  - `numeric(14,2)` ustunlar — chegara **999 999 999 999,99** (ilgari 1e12 dan kattasi DB'da 500): maosh `salary_amount` (≥ 0,01), `have_to_pay`, `increase_have_to_pay_by` (ishorali), investitsiya `amount` (≥ 0,01), foyda ulushi `amount` (≥ 0).
  - Son bo'lmagan qiymat — bitta xabar «<maydon> son bo'lishi kerak»; `1e-7` kabi qiymatlar endi 400 (ilgari ba'zi maydonlarda 500). openapi.json da `minimum` / `maximum` / `multipleOf: 0.01`.
- ⚠️ [finance] RPC orqali to'g'ridan-to'g'ri kelgan summalar ham (to'lov, sotuv, maosh — `assertPositiveAmount`) 2 kasrdan ko'p yoki 1e13 dan katta bo'lsa 400. Ichki HISOBLANGAN oyoqlarning float xatosi (masalan sotuv oyog'i `collectible − tariff − share`) uchun 0,01 tiyin tolerans — soxta rad yo'q.

**Frontend action items:**
- 🟢 FE butun so'm yuboradi — o'zgarish shart emas. Kasrli kiritish qo'shilsa: 2 xonadan ortig'iga yo'l qo'ymang, 400 matnini ko'rsating.
### 2026-11-19 — AI tasdiq: takror tuman/mahsulot tekshiruvidan ham oldin; takror xarajatga bog'lanadi

Deploy: api-gateway (+ order-service — faqat ichki chegara). Migratsiyasiz. Javob shakli o'zgarmagan.

- 🔧 [gateway] `POST /orders/ai-confirm` takrori (ayni `draft_id` + `ai_item_index` bilan buyurtma avval yaratilgan) endi market/filial ruxsatidan KEYIN, lekin tuman/mahsulot tekshiruvi, partiya dublikati, operator, operator raqami va mijoz tekshiruvlaridan OLDIN aniqlanadi: urinishlar orasida mahsulot yoki tuman o'chirilgan bo'lsa ham (yoki tuman/mahsulot xizmati javob bermasa ham) mavjud buyurtma `{ ok: true, order_id, idempotent_replay: true }`. Ilgari bunday takror `product_not_found` / `district_not_found` / `validation_unavailable` olardi. Yangi bandlar tekshiruvi o'zgarmagan; takror bandlarning imzosi partiyada oldindan band qilinadi — ayni mazmunli yangi band `orders[]` da takrordan OLDIN yoki KEYIN kelishidan qat'i nazar `duplicate_in_batch` (ikkinchi bir xil buyurtma yaratilmaydi). Takror so'rovi va tuman/mahsulot tekshiruvi parallel. AI ack darvozalari (400 `AI_DRAFT_*`, 409, 503) takrorda ham avvalgidek.
- ⚠️ Cheklov (ataylab): market nofaol yoki `add_order` o'chiq bo'lsa — butun so'rov 400, takror ham (bu ruxsat tekshiruvi; takror ham o'tkazilmaydi).
- 🟢 **Bugungi qabul yopiq** bo'lganda takror endi `ok: true, idempotent_replay: true` (ilgari — `ok: false, code: 'intake_closed'`): yangi buyurtma yaratilmaydi, faqat avval yaratilganining id'si qaytadi. #722 dan beri shunday; bu yerda hujjatlandi.
- 🟢 Takror natija ham AI draft'iga va AI xarajatiga bog'lanadi (`ai.usage.link_orders`): 1-urinish `timeout_unknown` bo'lsa buyurtma ilgari HECH QACHON bog'lanmasdi (buyurtma bo'yicha AI xarajati yozilmasdi). Takror bog'lash idempotent — narx bir marta; hamma id bog'langan `ai_usage_log` qatori qayta yozilmaydi. ⚠️ 1-urinish `timeout_unknown` bo'lsa `ai_order_draft_item` qatori TAKROR paytida yoziladi: `created_at` (AI trace'dagi `confirmed_at`), muzlatilgan narx (o'sha paytdagi market narxi), `confirmed_by` va `edited_fields` / tuzatishlar — takror so'rovidan (1-urinishnikidan emas).
- 🟢 `reason_code` faqat hujjatlangan uchta koddan biri (`OPERATOR_PHONE_REQUIRED`, `CHOSEN_OPERATOR_NOT_SELECTABLE`, `CHOSEN_OPERATOR_SELF_ONLY`) bo'lishi mumkin — boshqa ichki kodlar natijaga chiqmaydi.

**Frontend / bot action items:** yo'q (takror natijasi avvalgidek `ok: true` — kartani muvaffaqiyat deb qulflang).

### 2026-11-18 — AI tasdiq: natijada `reason_code`; takror tekshiruvlardan oldin

Deploy: **order-service va api-gateway** (yangi RMQ `order.ai_confirm.completed`; gateway eski order-service bilan ham ishlaydi — so'rov javob bermasa avvalgi yo'l). Migratsiyasiz. Orqaga mos — yangi maydon qo'shimcha.

- ✏️ [gateway] `POST /orders/ai-confirm` — `results[]` da yangi ixtiyoriy **`reason_code`** (UPPER_CASE, #658 kontrakti; faqat `ok: false` da, bo'lsa). `code` va `reason` O'ZGARMAGAN (`code: 'create_failed'`), `reason_code` — aniqroq sabab:
  - `OPERATOR_PHONE_REQUIRED` — market operator raqamini majburiy qilgan, doimiy raqam yo'q, `operator_phone` yuborilmagan;
  - `CHOSEN_OPERATOR_NOT_SELECTABLE` — `operator_id` buyurtma marketining faol operatori emas;
  - `CHOSEN_OPERATOR_SELF_ONLY` — market operatori boshqa operatorni tanlagan.
  Mijozlar (FE, Telegram bot) o'zbekcha `reason` matnini TAHLIL QILMASIN — `reason_code` ni tekshirsin (`reason` faqat ko'rsatish uchun). Kelajakda boshqa kodlar qo'shilishi mumkin — noma'lum `reason_code` ni `code` bo'yicha umumiy xato deb ko'rsating.
- ✏️ [gateway] `POST /orders` (va `PUT /orders/:id/operator` dagi operator tekshiruvi) 400 tanasida endi `code`: yuqoridagi uchta kod (matn o'zgarmagan).
- 🔧 [gateway] **Takror tartibi:** ayni `draft_id` + `ai_item_index` bilan buyurtma avval yaratilgan bo'lsa (masalan natijasi noma'lum 1-urinish, keyin «✅» qayta), endi operator, operator raqami va mijoz QAYTA TEKSHIRILMAYDI — darhol `{ ok: true, order_id, idempotent_replay: true }`. Ilgari operator orada o'chirilsa yoki market raqamni majburiy qilsa, mavjud buyurtma `create_failed` bo'lib ko'rinardi. Yangi bandlar uchun tekshiruvlar o'zgarmagan; takror faqat shu market (server aniqlagan) kalitlari bo'yicha. AI ack darvozalari (400/409/503) takrorda ham avvalgidek.

**Frontend / bot action items:**
- 🔧 Telegram bot (#721): operator raqami / operator xatosini `reason` matni bilan emas, `results[i].reason_code === 'OPERATOR_PHONE_REQUIRED'` va `reason_code === 'CHOSEN_OPERATOR_NOT_SELECTABLE' || reason_code === 'CHOSEN_OPERATOR_SELF_ONLY'` bilan aniqlasin (`ok === false`). `reason_code` yo'q eski gateway uchun — matn bo'yicha fallback vaqtincha qolishi mumkin.

### 2026-11-18 — AI tasdiq: mavjud mijozni tanlash (`orders[].customer_id`)

Deploy: api-gateway, migratsiyasiz. Orqaga mos — maydon ixtiyoriy.

- ✏️ [gateway] `POST /orders/ai-confirm` — har buyurtmada ixtiyoriy `customer_id` (string — musbat int8: boshida nolsiz, ≤ `9223372036854775807`; JSON son faqat xavfsiz butun bo'lsa; bo'sh satr — berilmagan; boshqa qiymat — butun so'rov 400). Egalik `POST /orders` `customer_id` bilan **AYNI** (`resolveScopedCustomerId`, `GET /customers/suggest` qoidasi): superadmin/admin — istalgan mijoz; boshqa rollar — shu marketda buyurtmasi bor mijoz, yoki boshqa market mijozi faqat `customer.phone_number` kartadagi asosiy telefonga TO'LIQ mos kelsa.
  - ⚠️ Farq: `POST /orders` da tasdiqlanmagan id `customer` obyekti bo'lsa jimgina e'tiborsiz qoladi (telefon yo'li). ai-confirm'da `customer` doim bor, shu sabab tasdiqlanmagan id (boshqa rollar uchun: begona yoki mavjud bo'lmagan mijoz) **shu buyurtmani rad etadi**: `{ index, ok: false, code: 'create_failed', reason: 'customer_id qabul qilinmadi: …' }` (POST /orders 403 matni). Superadmin/admin — id tekshirilmaydi, POST /orders kabi (mavjudligi ham). Tekshiruv xizmati (order yoki identity) javob bermasa — `{ code: 'validation_unavailable', reason: "Mijozni tekshirib bo'lmadi — …" }` (fail-closed; buyurtma ANIQ yaratilmagan, qayta yuborish mumkin). Mijoz ham, buyurtma ham yaratilmaydi; partiyaning qolgani yaratiladi.
  - Qabul qilinsa buyurtma o'sha kartaga yoziladi, yangi karta ochilmaydi; `customer.name`/`phone_number` kartaga yozilmaydi — **AI o'qigan telefon saqlanmaydi**, buyurtmada kartadagi telefon bo'ladi; `customer.address`, `customer.extra_number` va `address` — buyurtmaning o'z ustunlariga; kartani yangilash faqat `update_customer_card: true` bilan (POST /orders kabi, market tomoni faqat o'z marketidagi mijozni). `customer` obyekti baribir majburiy.
  - Berilmasa — avvalgi xulq (telefon bo'yicha).
- ⚠️ [gateway] **`POST /orders` va `POST /orders/external` `customer_id` formati qat'iylashdi** (external DTO uni `OmitType` orqali meros oladi; ilgari faqat «satr» edi). Endi **400**: raqam bo'lmagan qiymatlar (`'abc'`, `'EXT-77'`, UUID, `'-1'`, `'1.5'`, `'1e3'`, `'+120'`), boshida nolli `'0120'`, `'0'`, int8 maksimumidan (`9223372036854775807`) kattasi, xavfsiz bo'lmagan JSON son (> 2^53). Ruxsat: musbat int8 satr, JSON xavfsiz butun son (`120` → `'120'`), chetida bo'shliqli `' 120 '` (trim qilinadi), bo'sh satr — berilmagan. Market roli JWT bilan `POST /orders/external` ga o'z (raqam bo'lmagan) mijoz identifikatorini `customer_id` da yuborayotgan tashqi mijoz endi 400 oladi — `customer` obyektini yuborsin.
- 🟢 ai-confirm natijasida gateway'ning o'z 403 xatolari (shu jumladan «Mijoz kartasini yangilab bo'lmaydi…») endi `reason` da asl matni bilan (ilgari umumiy «Buyurtma yaratilmadi»); gateway'ning o'z 503 xatosi (yaratishdan oldingi tekshiruv) — `validation_unavailable` + matn.
- 🟢 Telegram bot AI yo'li o'zgarmagan (`customer_id` yubormaydi).

**Frontend action items:**
- 🔧 AI panelida mijoz telefoni bo'yicha `GET /customers/suggest` taklifini tanlash → `orders[i].customer_id` (va `customer.phone_number` — taklifdagi to'liq telefon).
- 🔧 `customer_id` tanlangan kartada AI o'qigan telefonni emas, **kartadagi telefonni** ko'rsating (buyurtmaga o'sha yoziladi); AI telefoni boshqacha bo'lsa operator buni ko'rsin (kerak bo'lsa tanlovni bekor qilib, yangi mijoz sifatida yuborsin).
- 🔧 `customer_id` tanlanganda `orders[i].customer.phone_number` ga **kartadagi telefonni** (va ismni) qo'ying: buyurtma kartaning ism/telefonini oladi, AI auditi (`edited_fields`, `field_corrections`) esa so'rovdagi `customer` ni AI taklifi bilan solishtiradi — so'rovda kartadan boshqa qiymat qolsa audit buyurtmaga yozilmagan qiymatni ko'rsatadi (soxta tuzatish yoki yashirin farq). Kartadagisi qo'yilsa audit buyurtmadagi haqiqiy qiymatni aks ettiradi. (Boshqa market mijozi uchun bu baribir shart — telefon kartaga TO'LIQ mos kelishi kerak.)

### 2026-11-18 — AI tasdiq: operator raqami (`orders[].operator_phone`)

Deploy: api-gateway, migratsiyasiz. Orqaga mos — maydon ixtiyoriy.

- 🔧 [gateway] **Xato tuzatildi:** market profilida `require_operator_phone=true` va `default_operator_phone` bo'sh bo'lsa, `POST /orders/ai-confirm` dagi HAR buyurtma `{ ok: false, code: 'create_failed', reason: 'Operator telefon raqami majburiy…' }` bo'lardi — AI DTO'sida raqam maydoni yo'q edi (yuborilsa 400 «should not exist»).
- ✏️ [gateway] `POST /orders/ai-confirm` — har buyurtmada ixtiyoriy `operator_phone` (string). Qoida `POST /orders` `operator_phone` bilan **AYNI** (umumiy DTO tekshiruvi va `resolveOrderOperatorPhones`): `"90 123 45 67"`, `"0901234567"` → `+998XXXXXXXXX`; noto'g'ri shakl — butun so'rov 400; bo'sh satr — yuborilmagan. Market doimiy raqami bo'lsa u 1-raqam, bu — 2-raqam (bir xil bo'lsa takrorlanmaydi); majburiy va doimiy raqam yo'q bo'lsa bu raqam MAJBURIY va 1-raqam — yuborilmasa shu buyurtma `create_failed` (yuqoridagi matn), qolganlari yaratiladi. `secondary_operator_phone` AI'da yo'q.
- ⚠️ Telegram bot AI yo'li ham `ai-confirm` orqali yaratadi va `operator_phone` yubormaydi — bunday marketlarda bot AI buyurtmalari hozircha ham `create_failed` (alohida ish; bot `POST /orders/telegram/bot/create` yo'li 400 bermaydi).
- 🟢 openapi.json: `operator_phone` (`AiConfirmOrderDto`, `CreateOrderRequestDto`) va `secondary_operator_phone` endi `"type": "string", "nullable": true` (ilgari xato `"object"` — TS `string | null` metadata'si). Kontrakt o'zgarmagan; kod generatori ishlatilsa tiplarni qayta yarating.

**Frontend action items:**
- 🔧 AI panelida operator raqami maydoni (qo'lda forma kabi; market `require_operator_phone && !default_operator_phone` bo'lsa majburiy) → `orders[i].operator_phone`.

### 2026-11-18 — AI tasdiq: «Operator» tanlovi (`orders[].operator_id`)

Deploy: api-gateway, migratsiyasiz. Orqaga mos — maydon ixtiyoriy.

- ✏️ [gateway] `POST /orders/ai-confirm` — har buyurtmada ixtiyoriy `operator_id` (string — musbat int8: boshida nolsiz, ≤ `9223372036854775807`; JSON son faqat xavfsiz butun bo'lsa; bo'sh satr — tanlanmagan; boshqa qiymat — butun so'rov 400). ⚠️ Shu format `POST /orders` `operator_id` ga ham qo'llanadi: ilgari `'0120'` muvaffaqiyatli o'tardi (120 ga normallashtirilib) — endi **400** (avval ishlagan va endi rad etiladigan yagona sinf); `'0'` avvaldan 400; int8 dan katta qiymat ilgari DB'gacha yetib 22003 xato berardi — endi DTO'da 400; `' 31 '` (chetida bo'shliq) endi qabul qilinadi (trim). Qoida `POST /orders` `operator_id` bilan **AYNI** (umumiy DTO tekshiruvi va `resolveChosenOrderOperator`): buyurtma marketining faol, o'chirilmagan operatori (`GET /market-operators/selectable` ro'yxati); market operatori faqat o'zini; superadmin/admin ham tekshiriladi. To'g'ri bo'lsa buyurtmaga `operator_id` va `operator` = operator ismi yoziladi (yuborilgan `operator` matni e'tiborsiz) — komissiya shu operatorga.
  - Xato: `POST /orders` dagi 400 matni ai-confirm'da **shu buyurtma natijasi** bo'ladi — `{ index, ok: false, code: 'create_failed', reason: 'Tanlangan operator bu marketga tegishli emas yoki faol emas' }` (market operatori boshqasini tanlasa — `reason: "Market operatori faqat o'zini operator qilib tanlay oladi"`). Mijoz ham, buyurtma ham yaratilmaydi; partiyaning qolgani yaratiladi.
  - Operatorni tekshirib bo'lmasa (identity xatosi/timeout) — `{ ok: false, code: 'validation_unavailable', reason: 'Tanlangan operatorni tekshirib bo‘lmadi — …' }`: buyurtma ANIQ yaratilmagan (operatorsiz ham saqlanmaydi), qayta yuborish mumkin.
  - Tekshiruv partiya boshida, bir xil `operator_id` uchun bir marta. AI auditida (`edited_fields`, `field_corrections`) `operator` — buyurtmaga yozilgan tanlangan operator ismi.
  - Berilmasa — avvalgi xulq o'zgarmagan (`operator` matni; market operatori — o'zi; qolganlar — operatorsiz).
- 🟢 Telegram bot AI yo'li o'zgarmagan (`operator_id`, `customer_id`, `operator_phone` yubormaydi — kalitlar oq ro'yxati testi bilan qotirilgan).

**Frontend action items:**
- 🔧 AI panelida har buyurtma kartasiga «Operator» select (`GET /market-operators/selectable`, qo'lda forma bilan bir xil) → `orders[i].operator_id`.
- ⚠️ `operator_id` ni AI `operator` matnidan HECH QACHON avtomatik tanlamang (matn model chiqishi — ishonchsiz); faqat odam select'da tanlasin. Market operatori rolida select ko'rsatmang va `operator_id` yubormang (u baribir o'zi bo'ladi; boshqasi — `create_failed`).

### 2026-11-18 — AI maslahatchi (BE-5): R2/R4/R5 epizod so'rovi tezlashtirildi

Deploy: finance-service + **migratsiya 1716000000244** (`cashbox_history (cashbox_id, createdAt, id) WHERE balance_after <= 0 AND is_deleted = false` — qisman indeks). Relizda 240–244 bitta tranzaksiyada, 244 eng oxirida (qurilish vaqtida yozish kutadi, o'qish kutmaydi; kam yuklamali vaqtda).

- 🟢 Natijalar o'zgarmaydi, faqat tezlik.

**Frontend action items:** yo'q.

### 2026-11-18 — AI maslahatchi (BE-5): bildirishnoma urinishlari va SMS eskalatsiyasi (review round-4)

Deploy: ai-service + notification-service, migratsiyasiz.

- 🔧 Jiddiy ogohlantirish bildirishnomasi notification-service tomonidan RAD ETILSA (4xx javobi) — qayta urinish oralig'i o'sadi (30 daqiqa, 1 soat, 2 soat, 4 soat); 5 urinishdan keyin to'xtatiladi (log'da `ai_advisor_notify_gave_up`). Xizmat vaqtincha YETIB BO'LMASA yoki nosoz bo'lsa (timeout / RabbitMQ uzilishi / 5xx) — urinish sanalmaydi, har 30 daqiqada qayta uriniladi (24 soatgacha): uzilishdan keyin xabar baribir yetadi. Bitta ogohlantirishga xos 5xx boshqalarini to'smaydi (navbat oxiriga, partiya davom etadi). R6 Telegram'i tunda (Toshkent 22:00–09:00) yuborilmaydi — qayta urinishlar ham: 09:00 gacha — o'sha kuni 09:00 da, 22:00 dan keyin — ertasi kuni 09:00 da; 09:00–22:00 — darhol. 09:00 Telegram'i ko'pi bilan bir marta yuboriladi; yetkazilmasa, qayta urinishlar due + 35 soatgacha (ertasi kuni 20:00 gacha) davom etadi, keyin tashlanadi. Ogohlantirishning o'zi ro'yxatda qoladi. Xatoli ogohlantirishlar yangi jiddiy ogohlantirishlar bildirishnomasini kechiktirmaydi. R6 09:00 Telegram'i uchun ham xuddi shu qoida.
- 🔧 Tunda ochilgan R6 ning birinchi yuborishi yiqilib, 09:00 dan keyin qayta urinilsa — Telegram ham yetadi (ilgari yo'qolishi mumkin edi).
- 🔒 `ai.advisor_alert` turi uchun SMS eskalatsiyasi navbatda qolib ketgan eski hodisalarda ham ishlamaydi (`delivery.escalation: "skipped"`, `escalation_reason: "type_opt_out"`).
- 🟢 `GET /notifications/types` javobida `ai.advisor_alert` uchun `escalation: false` maydoni bor (qo'shimcha, ixtiyoriy): «bu tur SMS eskalatsiyasiz». FE turlarini generatsiya qilishda `escalation?: boolean` deb qo'shing.

**Frontend action items:** yo'q (ixtiyoriy: `escalation?: boolean` turga).

### 2026-11-18 — AI maslahatchi (BE-5): review round-4 tuzatishlari

Deploy: api-gateway + ai-service + finance-service, migratsiyasiz.

- 🔧 **R1:** yopilgandan keyin ochilgan yangi «smena kamomadi» ogohlantirishi endi faqat YANGI smenalarni hisoblaydi (`facts.shifts_count`, `total_difference`, `evidence.rows`, `closed_by`). Ilgari yopilgan ogohlantirishdagi smena yangisida qayta sanalardi (masalan `occurrences: 1`, lekin `shifts_count: 2`). Ketma-ketlik konteksti — `facts.streak_length` / `streak_total`; `consecutive_negative` da `headline_amount = streak_total` (sarlavha bilan bir xil, yopilgan smenalar ham kiradi), `total_difference`/`shifts_count`/`evidence` esa faqat yangi smenalar.
- 🔧 Qoidalar tekshiruvi: butun tekshiruvning umumiy vaqt byudjeti bor (SQL ≤ 22 s, nomlar bilan ≤ 28 s; har SQL ifoda qolgan byudjet bilan cheklanadi, qulf kutish ≤ 2 s; istisno — kunlik R6 hisoboti hali byudjetdan tashqarida, faqat byudjet tugagan bo'lsa boshlanmaydi). Sekin/qulflangan jadval yoki osilgan xizmat (filial/foydalanuvchi nomlari) faqat ta'sirlangan qoidalarni `error` qiladi — byudjet tugasa keyingi qoidalar shu tick o'tkaziladi; muvaffaqiyatli qoidalar (masalan R1) kursori saqlanadi. Nomlar null bo'lib qolishi mumkin (FE allaqachon `#id` ko'rsatadi).
- 🔒 **`/activity-logs`:** `ai` xizmati yozuvlari (`ai.advisor.*`, `ai.cap.raise`) endi FAQAT SUPERADMIN ga. ADMIN so'rovida bu yozuvlar yo'q, `?service=ai` — bo'sh ro'yxat (403 emas). Ega qarori 2026-11-18.
- 🔧 R6 (kunlik): bitta o'tkazib yuborilgan tungi tekshiruv (xizmat vaqtincha javob bermasa) o'sha kunning R6 bildirishnomasini endi yo'qotmaydi — keyingi kunda ikkala kun ham xabar qilinadi (7 kunlik oynada).
- 🟢 openapi: `/ai/advisor/*` javob sxemalari (`200` endi bo'sh emas), `from`/`to` — `format: date`.

**Frontend action items:** yo'q (ADMIN faoliyat jurnalida `ai` xizmati filtrini yashirish mumkin).

### 2026-11-18 — AI maslahatchi (BE-5): R2/R4/R5 epizodlari — shartnoma v0.4

Ega qarori 2026-11-18. Deploy: ai-service + finance-service + **migratsiya 1716000000243** (`cashbox_history (cashbox_id, createdAt, id)` indeksi). Relizda 240–244 BITTA tranzaksiyada yuradi — SHARE qulflar partiya commit bo'lguncha turadi (`cashbox_history` ga yozish kutadi, o'qish kutmaydi): kam yuklamali vaqtda, 243/244 eng oxirida.

- ✏️ **Topshirish chegarasi (R2, R5):** «topshirilmagan kunlar» faqat o'sha kun boshidagi qoldiqning kamida **80%** i topshirilganda (bir kundagi topshirishlar yig'indisi) nolga tushadi; kichikroq topshirishlar epizodni yangilamaydi, kunlar sanalishda davom etadi. Yangi sozlamalar: `rules.R2.min_handover_pct`, `rules.R5.min_transfer_pct` (sukut 80, 1–100, `limits` da `unit: "percent"` — **yangi birlik**). UI'da hozircha KO'RSATILMAYDI (FE sozlamalar dialogida yashiring). `rule.thresholds` va `evidence.min_handover_pct` / `evidence.min_transfer_pct` da snapshot. R4 (market to'lovi) o'zgarmaydi — har qanday to'lov.
- ✏️ **R2 o'sish:** faqat o'sish triggeri — epizod o'sish qatorining boshlangan kuni; kuniga qisman topshirish «N marta» ni ko'paytirmaydi va yopilgandan keyin har kuni yangi ogohlantirish ochmaydi. Sarlavha: «{kuryer}: {qoldiq} so'm — qarz N kun ketma-ket o'sgan»; o'sish bo'lmasa `facts.growth_days = 0`.
- ✏️ **Bekor turgan kassa (R2/R4/R5):** hammasi topshirilib (qoldiq 0) keyin yangi pul tushsa — kunlar o'sha paytdan sanaladi (darhol «12 kundan beri» emas). R5 epizodi `balance_uzs` chegarasiga bog'liq emas (chegara o'zgarsa yopilgan qayta ochilmaydi).
- ✏️ **T6 qaytarish:** qaytarilgan to'lov kuni endi 80% ga yetmay qolsa (kun yig'indisi bo'yicha) — epizod qaytarish lahzasidan boshlanadi (ogohlantirish abadiy jim qolmaydi). Qaytarishdan keyin ham kun ≥ 80% bo'lsa — kunlar sanog'i o'zgarmaydi. `evidence.last_handover` — oxirgi amal qiluvchi (qaytarilmagan) topshirish, avvalgidek.
- ✏️ **T6 tahriri 80% chegarasidan o'tsa** (masalan 900k → 700k): o'sha kun endi hisoblanmaydi, kunlar oldingi chegaradan sanaladi — admin tahriridan keyin darhol jiddiy R2 ochilishi mumkin (kutilgan xulq). Teskari tahrir (700k → 900k) chegarani qaytaradi.
- ✏️ **R4:** 80% qoidasi yo'q (har qanday to'lov), lekin «bekor turgan kassa» qoidasi R4 ga ham tegishli: qarz to'liq to'langandan keyingi birinchi sotuvdan sanaladi (v0.3 da oxirgi to'lovdan edi — 1 kun farq qilishi mumkin).
- 🟢 «Hisoblanadigan topshirish» oxirgi **90 kun** ichida qidiriladi (chegaralar ≤ 60 kun); 90 kun ichida bo'lmasa — kunlar musbat qoldiq qatori boshidan.
- 🟢 Yangilanishdan keyin (kalit formati o'zgargani uchun) ochiq R2/R4/R5 da «N marta» bir marta +1 bo'lishi mumkin; yopilgan (hal qilingan / ahamiyatsiz) ogohlantirish shu sabab bilan QAYTA OCHILMAYDI.
- ✏️ **T6 tahriri (summa tuzatish):** almashtiruvchi to'lov «oxirgi topshirish» sanasini oldinga surmaydi — `evidence.last_handover.at` va epizod asl (birinchi) to'lov vaqtida qoladi (summa — yangi), kunlar nolga tushmaydi, «N marta» oshmaydi.
- 🟢 Ism/filial qidiruvi vaqtincha yiqilsa — ochiq ogohlantirishdagi nom va filial (`branch_id` filtri, `facts.branch`) saqlanadi (`#90` ga almashmaydi); sarlavha shu nomlar bilan, yangi raqamlar bilan qayta yoziladi.
- 🟢 `finance_cashbox_daily` da yo'q kun — o'sish tekshiruvida o'tkazib yuboriladi (uzluksiz kunlar talab qilinadi), avvalgidek.

### 2026-11-18 — Bildirishnomalar: o'chirish / o'qildi belgisi yetkazish holatini bosib ketmaydi (#699 follow-up)

Deploy: notification-service, migratsiyasiz.

- 🔧 `DELETE /notifications/inbox/:id` va o'qildi belgisi endi faqat o'z ustunini yozadi: ayni paytda yuborilayotgan Telegram/push holati (`delivery`) yo'qolmaydi (ilgari kam hollarda DM jim tushib qolardi). Javoblar o'zgarmagan.
- 🟢 Ichki `delivery_only` (faqat mavjud qatorga yetkazish): faqat tashqi shaxsiy kanallar (Telegram DM, push) — realtime toast, SMS va eskalatsiya yo'q; qatori yo'q qabul qiluvchilar javobda `skipped_no_row`.

### 2026-11-18 — AI maslahatchi (BE-5): migratsiya 241 — holat ustunlari va qoida indekslari

Deploy: **migratsiya 1716000000241** (finance-service/ai-service kodi o'zgarmaydi) — relizda OXIRGI migratsiya bo'lsin, kam yuklamali vaqtda. Idempotent; indeks qurilishi davomida `cashbox_history` / `shifts` ga yozish kutadi (db-prepare bitta tranzaksiyasida — butun partiya commit'igacha). O'lchov: 10M tarix / 1M smena — R3 indeksi ~1–2 s, R1 ~1 s. `lock_timeout` 5 s: ochiq pul yozuvi tranzaksiyasi bo'lsa migratsiya uzoq kutmay yiqiladi — qayta yurgiziladi.

- 🔧 `ai_advisor_rule_state.last_failed` / `failures` — eski 226 ni yurgizgan bazalarda yetishmasdi (qoidalar holati saqlanmasdi).
- ⚡ R3 (g'ayrioddiy xarajat) va R1 (smena kamomadi) tekshiruvlari indeks bilan (o'lchov: R3 8.7 s → 0.6 s, R1 0.29 s → 0.4 ms).

**Frontend action items:** yo'q.

### 2026-11-18 — Operatorga to'lov: market o'zi yozadi, Elchi kassasiga ta'sir qilmaydi (F2qp6FtE)

Ega qarori (2026-11-16): har market o'z operatoriga O'ZI, istagan vaqtida to'laydi. Bu Elchi Asosiy kassasiga ta'sir qilmaydi — kassa faqat market bilan Elchi o'rtasidagi oldi-berdi. Tizim faqat ma'lumot saqlaydi: operator qancha ishlab topgani va qanchasi to'lab berilgani.
Deploy tartibi: migration-runner (**migratsiya 1716000000242**) → finance-service → api-gateway → frontend.

- ⚠️ [gateway] `POST /finance/operator-payments` endi **faqat MARKET** (ilgari SUPERADMIN/ADMIN, pul Asosiy kassadan naqd chiqib «Maosh» xarajati bo'lib yozilardi). Superadmin/admin — 403; operator ID yozib to'lash yo'li yo'q. Eski RMQ `finance.operator.payment.create` — **410**, hech narsa yozmaydi (deploy oynasidagi eski gateway uchun).
  - Tana: `{ operator_id, amount, paid_at?, note? }` — `amount` > 0, ko'pi bilan 2 kasr; `paid_at` `YYYY-MM-DD` (Toshkent kuni, sukut — bugun, kelajak — 400); `note` ≤ 500. `market_id` YUBORILMAYDI (JWT `sub`; tanada — 400). Operator — shu marketning o'chirilmagan operatori (faol yoki nofaol), aks holda **404**.
  - `Idempotency-Key` sarlavhasi **majburiy** (1–255): ayni kalit bilan takror — **200**, o'sha yozuv, `data.idempotent: true`; ayni kalit boshqa summa yoki operator bilan (yoki takrorda `paid_at` berilib, boshqa sana bilan) — **409**; izoh solishtirilmaydi. Yangi yozuv — **201**.
  - Qoldiqdan oshsa ham yoziladi (avans) — «Qoldiq» manfiy bo'ladi.
  - Javob `data` (`OperatorPaymentViewDto`): `id, operator_id, operator_name, market_id, amount, paid_at, note, source ('market' | 'elchi'), affects_cashbox, recorded_by_role, created_at, status ('active' | 'cancelled'), cancelled_at, cancelled_by_role, cancel_reason, can_cancel, idempotent`.
  - Kassa, kassa tarixi, P&L daftari, xarajat va smenaga **tegmaydi** (DB CHECK: `source = 'market'` yozuvi `affects_cashbox = false`).
- 🆕 [gateway] `POST /finance/operator-payments/:id/cancel` `{ reason }` (MARKET, **200**) — xato yozuvni bekor qilish: qator qoladi (`status: cancelled`, `cancelled_at`, `cancel_reason`), «To'landi» ga kirmaydi. Sabab majburiy (3–500 belgi). Faqat shu market yozgan yozuv (begona yoki yo'q — 404); eski Elchi yozuvi (`source: elchi`) — **409**. Takror — 200, `idempotent: true`.
- 🆕 [gateway] `GET /finance/operator-payments/balances` (MARKET) → `{ items: [{ operator_id, operator_name, status, earned, paid, balance, payments_count, last_paid_at }], totals: { earned, paid, balance } }` — marketning barcha o'chirilmagan operatorlari. `earned` — «Ishlab topdi» (`/me/balance` bilan AYNI qoida), `paid` — «To'landi» (bekor qilinmagan, eski Elchi to'lovlari ham), `balance` = earned − paid (manfiy — ortiqcha to'langan, xato emas).
- 🆕 [gateway] `GET /finance/operator-payments?operator_id&page&limit` (MARKET; limit 1–100, sukut 20) → `{ items: OperatorPaymentViewDto[], pagination: { total, page, limit, totalPages } }` — to'lov sanasi bo'yicha yangisi tepada; shu market yozganlari + uning operatorlariga Elchi eski yo'lda yozganlari (`source: elchi`, `affects_cashbox` — Asosiy kassadan chiqqanmi). Bekor qilinganlar ham chiqadi. Begona `operator_id` — 404.
- ✏️ [finance] `GET /finance/operators/me/balance` va `/operators/:id/balance`: `paid` bekor qilingan yozuvlarni chiqarib tashlaydi; summalar tiyin aniqligida. `/me/payments` va `/operators/:id/payments` qatorlari: tartib `paid_at DESC, id DESC`; eski maydonlar saqlangan + `paid_at`, `source`, `affects_cashbox`, `recorded_by_role`, `status`, `cancelled_at`, `cancelled_by_role`, `cancel_reason` (`idempotency_key`, `cancelled_by_id` qaytmaydi).
- 🟢 [activity-log] Yangi fe'llar: `finance.operator_payment_recorded` «Operatorga to'lov yozildi», `finance.operator_payment_cancelled` «Operatorga to'lov bekor qilindi» (`entity_type: OperatorPayment`).
- 🟢 Migratsiya 242: mavjud to'lovlar `source = 'elchi'`, `affects_cashbox` — ma'lumotdan (kassa tarixi yoki P&L qatori bor — true), `paid_at` — yozilgan kunning Toshkent sanasi. Eski to'lovlar, ularning kassa harakati va «Maosh» xarajatlari o'zgarmaydi.

**Frontend action items:**
- 🔧 Market «Operatorlar» (`/market-operators`): har operatorda «Ishlab topdi / To'landi / Qoldiq», «To'lov yozish» (tasdiq oynasi — Elchi kassasiga ta'sir qilmaydi), to'lovlar tarixi va «Bekor qilish» (sabab bilan). `Idempotency-Key` — bitta mantiqiy to'lov uchun bitta kalit.
- 🔧 Operator «Daromadim»: `GET /finance/operators/me/balance` + `/me/payments` (faqat o'qish; bekor qilinganlar belgisi bilan).
- 🔧 Ops «Moliya operatorlari» tabi va `/finance-operators` olib tashlanadi (yo'naltiriladi) — superadmin endi operatorga to'lamaydi.

### 2026-11-18 — AI maslahatchi (BE-5): R6 09:00 Telegram inbox qatorini qayta ko'tarmaydi

- 🔧 (#655 N1 tuzatish) Tunda ochilgan R6 ning 09:00 dagi Telegram xabari ilova ichidagi `ai.advisor_alert` qatorini endi QAYTA KO'TARMAYDI: o'qilgan holati, inbox tartibi (`createdAt`), `data.count` va matn o'zgarmaydi — qatorga faqat `telegram` kanali qo'shiladi. Ilgari 09:00 da qator «o'qilmagan» bo'lib tepaga chiqardi (`count: 2`). Foydalanuvchi o'chirgan qator QAYTA PAYDO BO'LMAYDI (Telegram baribir yuboriladi).
- 🟢 notification-service: ichki `notification.dispatch` ga ixtiyoriy `delivery_only: true` (gateway HTTP'da yo'q). FE'dan ish talab qilinmaydi.

### 2026-11-17 — Kuryer skani = qabul: yo'ldagi pochtadan olish, «Yo'lda» va «Qabul qilish» qadami yo'q (COURIER-SCAN)

Ega (2026-11-17): HQ pochtani filialga jo'natdi — menejer hali qabul qilmagan bo'lsa ham filial kuryeri buyurtmani skanerlab oladi; skan = qabul; olgandan keyin holat «Yo'lda» ga qaytmaydi, «Qabul qilish» chiqmaydi, darhol «Sotish» / «Bekor qilish».
Deploy: order-service, logistics-service, notification-service, api-gateway + migration-runner (**migratsiya 1716000000240**). Eski FE bu backend bilan ishlayveradi (skan bilan olingan qator endi `waiting` — eski FE ham «Sotish / Bekor» ko'rsatadi).

- ✏️ [logistics] `POST /orders/scan-assign` — muvaffaqiyatli skandan keyin buyurtma DOIM `waiting` + kuryerda (`courier_id`, `holder_type: COURIER`, `holder_courier_id`), ilgari `on the road` edi (6qypMFeT, bekor qilindi). Javob `data`: avvalgi maydonlar + `status: "waiting"`.
  - Filial kuryeri o'z filialiga kelgan HQ → filial o'tkazma pochtasidagi (`courier_id` '0', `sent`) yo'ldagi buyurtmani menejer qabul qilmasdan oladi: skan shu bitta buyurtmani filialga qabul qiladi va kuryerga beradi. Pochtani butunlay qabul qilish menejerda qoladi; oxirgi yo'ldagi buyurtma olinsa pochta o'zi `received` bo'ladi va filialga «Pochta filialga yetib keldi» xabari bir marta ketadi (son — pochtaning `order_quantity`).
  - Kuryerning o'zidagi yo'ldagi buyurtmani (menejer biriktirgan, «Pochta → HQ kuryeri») qayta skanlash — **qabul**: `waiting`, javobda `data.accepted: true`, `idempotent: false`. O'z `waiting` buyurtmasi — avvalgidek `idempotent: true`.
  - Kuryer pochtasi: bugungi `sent` → bugungi `received` → yangi pochta darhol `received`; `sent` pochtada yo'ldagi qolmasa u yopiladi (bo'sh «yo'ldagi» kuryer pochtasi qolmaydi).
  - 🆕 409 `data.reason = order_marked_not_arrived` «Bu buyurtma «kelmagan» deb belgilangan — menejer belgini olib tashlasin» (`details`: `order_id`, `post_id`) — o'tkazma pochtasidagi `return_requested` buyurtma.
  - 🆕 409 `courier_scan_receive_failed` «Buyurtmani filialga qabul qilib bo'lmadi — qayta skanerlang» (`details`: `order_id`, `post_id`) — kamdan-kam (qabul yozuvi o'tmadi).
  - Ikki kuryer bir vaqtda skanlasa — biri 200, ikkinchisi 400 «Buyurtma allaqachon boshqa kuryerga biriktirilgan». Boshqa filial kuryeri — 403, boshqa viloyat — 403 `district_not_served_by_branch` (filialga ham qabul qilinmaydi), HQ kuryeri yo'ldagi buyurtmani avvalgidek olmaydi.
- 🆕 [logistics] `PATCH /post/receive/:id` `{ order_ids, scan: true }` (menejerning «Pochtadan qabul»i): kuryer skan bilan olib ketgan buyurtma skanlansa — 400 `data.reason = order_taken_by_courier` «Bu buyurtmani kuryer <ism> skan bilan olgan» (`details`: `order_id`, `post_id`, `courier_id`, `courier_name`), ilgari `order_not_in_post`. Bulk qabul kuryer olganlarga tegmaydi (ular pochtada yo'q), qisman qabulda «kelmagan» belgisi ham faqat pochtada qolganlarga.
- ✏️ [order] Tarix (`GET /orders/:id/tracking`): yangi amallar —
  - `courier_scan_received` «Kuryer <ism> skan bilan oldi» (`metadata`: `post_id`, `courier_name`) — har kuryer skani; filial qabul qilgan `waiting` buyurtma uchun `from_status = to_status = waiting` qatori (`old_value.courier_id` / `new_value.courier_id`);
  - `branch_post_received_by_courier_scan` «Kuryer <ism> skani bilan filialga qabul qilindi» (`metadata`: `post_id`, `branch_name`, `courier_name`) — o'tkazma pochtasidan olishda birinchi qator;
  - kuryer skani endi «Kuryer pochtani qabul qildi» (`post_received`) deb yozilmaydi; «Kutilmoqda → Yo'lda → Kutilmoqda» izi yo'q.
- ✏️ [order/gateway] Kuryer ro'yxati (`GET /orders/courier/orders`), tab sonlari va `/region/my/district-stats`: skan bilan olingan posilka endi oddiy `waiting` qator. 6qypMFeT istisnosi (`isCourierScanTakenOrder`, `scan_taken_courier_id`) faqat deploy oynasi uchun (migratsiya yurgandan servislar qayta ishga tushguncha eski kod yozgan `on the road` skan qatorlari ro'yxatdan yo'qolmasin) **bir reliz saqlanadi**, keyingi relizda olib tashlanadi; FE uchun farq yo'q. Migratsiya 240 hamon `on the road` turgan shunday qatorlarni `waiting` ga o'tkazadi (tarixga `courier_scan_received`, tizim nomidan) va yo'ldagisi qolmagan `sent` kuryer pochtalarini yopadi.
- 🟢 [notification] Mini App «✅ Tayyor» xulosasi kuryerdagi `waiting` (va eski `on the road`) buyurtmalarni sanaydi; e'tiborsizlar matni «… tasi sizda emas …».
- 🟢 [gateway] `POST /orders/sell|partly-sell|cancel/:id` — skan bilan olingan buyurtma `waiting`, avtomatik qabul chaqirilmaydi (bir bosishda). Avtomatik qabul (2026-11-12) skansiz biriktirilgan `on the road` buyurtmalar uchun qoladi; uning xato matni: «… buyurtma QR kodini skanerlang yoki qayta urinib ko'ring» (`auto_receive_failed`).
- 🟢 Hamkor webhook'lari qisqaradi: skan bilan olingan buyurtmada `on_the_road` → `waiting` almashinuvi endi yo'q (o'tkazma pochtasidan olinganda bitta `waiting`, keyin natija). Marketga `order.on_way` faqat jo'natishda; skanda `order.assigned_to_courier`.

**Frontend action items:**
- 🔧 Kuryer ro'yxati: «Qabul qilish» tugmasi (`PATCH /post/receive/:id` `scan:true`) olib tashlanadi — faol qatorda faqat «Sotish» + «Bekor qilish».
- 🔧 `/scan/:token`: o'z buyurtmasi (`waiting` / `on the road` / `waiting_customer`) — «Sotish / Bekor qilish»; «O'zimga olish»dan keyin shu sahifada qoladi. `/scan` dagi kuryer «Qabul qilish» rejimi olib tashlanadi; «O'zimga olish» rejimida o'z yo'ldagi buyurtmasi — `accepted: true` («sizga biriktirildi»).
- 🔧 `/courier-bulk`: «Pochta hali qabul qilinmagan» to'sig'i olib tashlanadi.
- 🔧 Yorliq: `waiting` + kuryer — «Kuryerda»; yangi tarix amallari (uz/ru/en). `order_taken_by_courier` / `order_marked_not_arrived` — boshqa skan xatolari kabi backend `message` matni ko'rsatiladi.

### 2026-11-17 — Yetkazish tariflari: rejalashtirilgan tarif versiyasini bekor qilish (B0ILd7YI)

Maqsad: «Hududlar → Yetkazish tariflari» (`/delivery-tariffs`)da kelajak sanaga rejalashtirilgan tarif xato kiritilsa, uni kuchga kirishidan oldin bekor qilish (hozir faqat ustidan yangi versiya yozish mumkin edi).
Deploy: migration-runner (migratsiya **235**), logistics-service, keyin api-gateway.

- 🆕 [gateway → logistics] `POST /delivery/tariffs/:id/cancel` (SUPERADMIN, ADMIN — tarif tahrirlash bilan bir xil; tanasiz, **200**). Faqat hali kuchga kirmagan versiya (`is_scheduled: true` — `valid_from` kelajakda, faol) bekor qilinadi; shart DB soati bilan bitta `UPDATE` ichida — kuchga kirgan versiya hech qachon bekor qilinmaydi. Qator **o'chirilmaydi**: `is_active: false`, `cancelled_at`, `cancelled_by`; hozirgi tarif va narx hisobi o'zgarmaydi.
  - Javob `data` — versiya qatori + `is_current: false`, `is_scheduled: false`, `is_cancelled: true`, `already_cancelled`, `created_by_name`, `cancelled_by_name`.
  - **Takror so'rov** (vaqt tugagach qayta bosish, ikki admin bir vaqtda) — xato emas: 200, o'sha qator, `already_cancelled: true`, jurnal ikkinchi marta yozilmaydi.
  - Xatolar: 400 (`id` musbat butun son emas), 404 (versiya yo'q), **409** — versiya allaqachon kuchga kirgan (`message`: «… bekor qilib bo'lmaydi. Narxni o'zgartirish uchun yangi versiya yarating») yoki boshqa sabab bilan nofaol.
  - Jurnal: `logistics.delivery_tariff_cancelled` («Rejalashtirilgan yetkazish tarifi bekor qilindi»), eski/yangi qiymat bilan.
- ✏️ `GET /delivery/tariffs` — `data.versions[]` ga `is_cancelled` (bool), har qatorda `cancelled_at` / `cancelled_by` (bekor qilinmagan — `null`) va `cancelled_by_name` (gateway, identity'dan; topilmasa `null`). Bekor qilingan versiya ro'yxatda qoladi (`is_current: false`, `is_scheduled: false`).
- 🟢 `PATCH /delivery/pricing-settings` («Qoidalarni saqlash») takror so'rovga allaqachon chidamli — o'zgartirilmadi: qiymatlar mutlaq (delta emas), so'rovlar advisory qulf bilan ketma-ket, hech narsa o'zgarmasa versiya ham, jurnal ham yo'q (`message`: «Sozlamalar o'zgarmadi»). Ya'ni vaqt tugagach o'sha qiymatlar bilan qayta yuborish ikkinchi bir xil versiya yaratmaydi — `Idempotency-Key` kerak emas. `min_delivery_price` va `extra_cost_limit_amount` (migratsiya 183) shu PATCH / GET'da allaqachon bor.

**Frontend action items** (`/delivery-tariffs`, superadmin va admin):
- 🔧 «Rejalashtirilgan: …» qatori (va tarixdagi «Rejalashtirilgan» belgili versiya) yonida «Bekor qilish» — `useConfirm` (`tone: "danger"`) → `POST /delivery/tariffs/:id/cancel`; muvaffaqiyatda tariflar keshini yangilash. `already_cancelled: true` ham muvaffaqiyat. 409 — `message` ni `notify.error` bilan (ro'yxatni qayta o'qish — versiya kuchga kirgan).
- 🔧 Tarixda `is_cancelled: true` versiyasi — «Bekor qilingan» belgisi (+ `cancelled_by_name`, `cancelled_at`).

### 2026-11-17 — Menejer o'z filiali xodimlarini boshqaradi: huquq hozirgi filial bo'yicha, `created_by` emas (KQINMdeQ)

Ega (2026-11-17): menejer **o'z filialidagi barcha** xodimlarni tahrirlay olishi kerak (boshqa menejerlardan tashqari), kim yaratganidan qat'i nazar; boshqa filialga o'tkazilgan xodim bilan esa hech narsa qila olmaydi.
Deploy: api-gateway va identity-service. Migratsiya **yo'q**.

- ✏️ [gateway + identity] `PATCH /users/:id`, `POST /users/:id/password/resend-sms`, `GET /users/:id/password/sms-status` — MANAGER: o'zi yoki **hozir** o'z filialining faol a'zosi (`branch_users`, har so'rovda bazadan, JWT'dan emas) bo'lgan **kuryer yoki ro'yxatchi**. `created_by` ruxsat ham bermaydi, cheklamaydi ham:
  - admin yaratgan kuryer va `created_by = NULL` eski xodim o'z filialida — endi **200** (ilgari identity 403 «Manager faqat o'zi yaratgan userlarni yangilay oladi»);
  - parol SMS — kuryer **va ro'yxatchi** (ilgari faqat o'zi yaratgan kuryer, «Menejer faqat o'z kuryeriga parol yubora oladi»);
  - shu filialdagi boshqa menejer, admin, superadmin, market (o'zi yaratgani ham), operator, investor, logist — **403**;
  - boshqa filialga o'tkazilgan xodim (o'zi yaratgan bo'lsa ham), boshqa filial foydalanuvchisi (IDOR), filialga biriktirilmagan menejer, branch-service xatosi — **403** (500 emas, fail-closed). Tekshiruv gateway'da (identity'ga so'rov ketmaydi) va identity'da (ikkinchi qavat).
  - Tahrir oynasidagi maydonlar to'plami o'zgarmagan (maosh, to'lov kuni, tarif, `add_order`, holat — avvalgidek). Alohida amallar menejerga avvalgidek yopiq: `DELETE /users/:id`, `PATCH /users/:id/status`, `PATCH /users/:id/role`, `couriers/:id/regions`, `couriers/:id/branch`, `branches/:id/users`.
- ✏️ `GET /users/:id` — MANAGER: filial turi cheklovi (faqat REGIONAL/HYBRID) **olib tashlandi** — har filial turida o'z filiali a'zosi ochiladi (filialdagi boshqa menejerlar ham, faqat ko'rish). O'zi yaratgan market — avvalgidek ochiladi (faqat ko'rish). Boshqa filial foydalanuvchisi / branch-service xatosi — 403.
- 🆕 `can_manage: boolean` — `GET /users/:id` javobida va `GET /users` ning har qatorida: so'rovchi shu foydalanuvchini `PATCH /users/:id` orqali boshqara oladimi. Superadmin — hammasi `true`; admin — o'zi va admin/superadmin bo'lmaganlar; menejer — o'zi va hozir o'z filialidagi kuryer/ro'yxatchi (boshqa menejer va o'zi yaratgan market — `false`). Faqat ko'rsatish uchun: haqiqiy ruxsat har so'rovda qayta tekshiriladi.
- 🟢 `GET /users` ro'yxat ko'lami **o'zgarmagan** (filial a'zolari + o'zi yaratgan marketlar). Bola filiallar «o'z filiali»ga kirmaydi.

**Frontend action items:**
- 🔧 `User` turiga `can_manage?: boolean`. Foydalanuvchi tafsilotida «Tahrirlash» va «Parolni tiklash va SMS yuborish» — `can_manage` bo'yicha (maydon kelmasa — zaxira: menejer ko'ruvchiga market va boshqa menejerda yashirin).
- 🔧 Parol SMS menejerda: kuryer **va ro'yxatchi**.
- 🔧 Saqlashda 403 (oyna ochiq turganda xodim boshqa filialga o'tkazilgan) — xabar + tafsilot so'rovini yangilash (sahifa 403 xato holatini ko'rsatadi).

### 2026-11-17 — Baza tozalanishidan keyin yo'qolgan seed'lar tiklandi (migratsiyalar 232–234)

Muammo: prod bazasi 2026-11-11..14 da tozalanganda migratsiyalar «bajarilgan» bo'lib qolgan, ular yozgan yoki foydalanuvchi yaratishda bir marta yoziladigan qatorlar esa qaytmagan (230 — xarajat kategoriyalari, 231 — «Hisob qoidalari» davomi). Uchta joy:
- Toshkent shahri «shahar zonasi» belgisi (`logistics_schema.regions.is_city_zone`) — viloyatlarni seed qayta yaratadi, belgini emas: Toshkent ichidagi yetkazish jimgina «center» / «address» bilan hisoblanadi (`city` 35 000 o'rniga 40 000 / 60 000), `city_route: false`, `GET /public/delivery-tariffs` da hamma viloyat `is_city_zone: false`.
- HQ filiali viloyati (`branch_schema.branches.region_id`) — qayta yaratilgan HQ viloyatsiz yoki eski (o'chgan) viloyat id'siga ishora qiladi: HQ kuryeriga biriktirish / skan 400 «HQ filialiga viloyat biriktirilmagan …» (`branch_region_missing`) yoki 403 `hq_courier_region_only`.
- Kuryer, market va menejerli filial kassalari (`finance_schema.cashboxes`) — sotuv, qisman sotuv, rollback 404 «Market kassasi topilmadi» / «Kuryer kassasi topilmadi», kuryerdan pul qabul qilish, marketga to'lov, admin kassa tafsiloti 404.

Deploy: migration-runner (servis kodi o'zgarmagan). API va javob shakli **o'zgarmadi**.

- 🟢 [logistics] Migratsiya 232: birorta viloyatda shahar zonasi bo'lmasa (o'chirilgani ham hisob) — belgi faqat o'chirilmagan Toshkent SHAHRI (SOATO 1726) qatoriga qo'yiladi; Toshkent viloyati (`Toshkent`, 1727) — yo'q. Zona bor bazada hech narsa o'zgarmaydi.
- 🟢 [branch] Migratsiya 233: o'chirilmagan HQ viloyati bo'sh yoki mavjud bo'lmagan viloyatga ishora qilsa — Toshkent shahri yoziladi. Qo'lda qo'yilgan tirik viloyatga, o'chirilgan HQ qatoriga va boshqa filiallarga tegilmaydi.
- 🟢 [finance] Migratsiya 234: o'chirilmagan har kuryer / market uchun va menejeri bor har HQ bo'lmagan filial uchun shu turdagi kassa umuman bo'lmasa — **0 balans** bilan kassa qo'shiladi. Qo'lda o'chirilgan kassa tiriltirilmaydi, mavjud kassa va balanslarga tegilmaydi, tarix qatori yozilmaydi; MAIN kassani finance-service o'zi yaratadi.
- 🟢 Deploy'dan keyin (qo'lda, superadmin): «Yetkazish tariflari» kalkulyatorida Toshkent → Toshkent `city` bo'lishini, `/dispatch` / `/scan` da HQ kuryeriga biriktirish ishlashini tekshiring. Tiklangan kassalar 0 dan boshlanadi — haqiqiy qarz / naqd pul qo'lda solishtiriladi. Logist biriktiruvi (`/regions/logist-assignment`) va tuman qayta biriktiruvlari tiklanmaydi (admin qarori) — kerak bo'lsa ekrandan qayta qiling.

### 2026-11-17 — «Tizim holati»: Telegram bot nosozligi sababi va «Qayta tekshirish» (BOT-DIAG-BE)

Ega (2026-11-17): «Tizim holati»da NOTIFICATION «Ishlamayapti — Xizmat o'zini nosoz deb bildirdi» — sababini ko'rmoqchi; faqat superadminga.
Deploy: notification-service, keyin api-gateway. Migratsiya **yo'q**. Ochiq `GET /health/readiness` **o'zgarmagan** (NOTIFICATION qatori avvalgidek faqat `error: "reported degraded"`, `error_kind: "reported"` — oFfOWGuo).

- 🆕 [gateway → notification] `GET /health/notification-bot` (faqat SUPERADMIN; tokensiz 401, boshqa rollar 403). Javob:
  `{ status: "ok" | "degraded", bot: { enabled, mode, healthy, username, reason, checked_at, error_kind, error_status, error_text, restart_required }, timestamp }`.
  - `status` — readiness bilan bir xil (`degraded` = token sozlangan, lekin Telegram `getMe` o'tmagan).
  - `checked_at` — oxirgi token tekshiruvi (ISO; davriy tekshiruv har 5 daqiqada); `null` — hali tekshirilmagan / token yo'q.
  - `error_kind` — `token_rejected` (Telegram 401/404) · `timeout` · `network` (DNS, ulanish rad etildi/uzildi) · `telegram_error` (boshqa HTTP xato — `error_status`: 429, 5xx …) · `unknown` (kutilmagan); sog' — `null`.
  - `error_status` — Telegram HTTP statusi yoki `null` (javob kelmagan / sog').
  - `error_text` — qisqa texnik matn (inglizcha, ≤ 200 belgi, token yashirilgan), masalan `Telegram getMe failed (0): fetch failed (ENOTFOUND)`; sog' — `null`.
  - `restart_required: true` — token rad etilgan: qayta tekshirish befoyda, yangi token bilan notification-service restart kerak.
- 🆕 `POST /health/notification-bot/recheck` (faqat SUPERADMIN, tanasiz, **200**) — token rad etilmagan bo'lsa `getMe` HOZIR yurgiziladi (ko'pi bilan 3,5 s), javob — yuqoridagi shakl + `rechecked: true`. Token rad etilgan bo'lsa tekshirilmaydi: `rechecked: false`, `bot.restart_required: true`. Global per-IP limit amal qiladi (429 bo'lishi mumkin).
- 🟢 Xatolar: bildirishnoma xizmati javob bermasa (GET 3 s, POST 5 s) yoki bog'lanib bo'lmasa — **503**, `message` o'zbekcha («Bildirishnoma xizmati javob bermadi — bot holatini hozir bilib bo'lmaydi …» / «… bilan bog'lanib bo'lmadi …»). Eski notification-service bilan (deploy oralig'ida) GET yangi maydonlarda `null`/`false` qaytaradi, POST — 503.
- 🟢 `GET /notifications/health` (ochiq) — `bot` endi faqat eski maydonlar bilan (`enabled, mode, healthy, username, reason`); yangi diagnostika maydonlari unga chiqmaydi. Frontend bu yo'ldan foydalanmaydi.

**Frontend action items** (`/ops?tab=system` — «Tizim holati», faqat superadmin; boshqa rollarda so'ralmaydi):
- 🔧 NOTIFICATION qatori `down` / `error_kind: "reported"` bo'lganda «Bot holati» bloki: `GET /health/notification-bot`. Matn tavsiyasi (`error_kind` bo'yicha; `error_text` — faqat yig'iladigan «Texnik tafsilot» ichida, `formatDateTimeLocalized(checked_at)` — «Oxirgi tekshiruv»):
  - `token_rejected` — «Bot tokeni rad etildi» · «Telegram tokenni qabul qilmadi (HTTP {error_status}). BotFather'dan yangi token olib, serverga yozing va bildirishnoma xizmatini qayta ishga tushiring.»
  - `timeout` — «Telegram javob bermadi» · «Telegram belgilangan vaqtda javob bermadi. Odatda vaqtinchalik — birozdan keyin qayta tekshiring.»
  - `network` — «Telegram'ga ulanib bo'lmadi» · «Serverdan Telegram'ga ulanish yo'q (tarmoq yoki DNS). Server internetini tekshiring.»
  - `telegram_error` — «Telegram xato qaytardi» · «Telegram HTTP {error_status} qaytardi. 429 — so'rovlar ko'p, biroz kuting; 5xx — Telegram tomonidagi nosozlik.»
  - `unknown` — «Kutilmagan xato» · «Texnik tafsilotni dasturchiga yuboring.»
  - `healthy: null`, `enabled: true` — «Hali tekshirilmagan»; `enabled: false` — «Bot o'chiq» (`reason`).
- 🔧 «Qayta tekshirish» tugmasi → `POST /health/notification-bot/recheck`, javobdagi holat bilan blok yangilanadi (readiness ham qayta so'raladi). `restart_required: true` bo'lsa tugma o'rniga izoh: «Qayta tekshirish yordam bermaydi — yangi token bilan xizmatni qayta ishga tushiring.» 503 — `message` ni `notify.error` bilan.

### 2026-11-17 — «Hisob qoidalari» faol qatori tiklandi (migratsiya 231)

Muammo (prod, 2026-11-17): «Hududlar → Yetkazish tariflari»da «Hisob qoidalarini yuklab bo'lmadi — Yetkazish narxi sozlamalari topilmadi (migratsiya 1716000000142 yurgizilmagan?)». Shu bo'lim yuklanmagani uchun «necha kg dan keyin qo'shimcha haq» (`first_kg_included`) va boshqa qoidalarni kiritib ham, o'zgartirib ham bo'lmaydi. Sabab — migratsiya 230 dagi holat: baza tozalanganda `logistics_schema.delivery_pricing_settings` qatorlari ketgan, 142 esa «bajarilgan» bo'lib qolgan. Faol sozlamasiz `GET` / `PATCH /delivery/pricing-settings` va narx hisobi (`quote`, `quote/by-tariff`, sotuvdagi `sale_quote`) 409 qaytaradi.
Deploy: migration-runner (logistics-service kodi o'zgarmagan). API va javob shakli **o'zgarmadi**.

- 🟢 [logistics] Migratsiya 231 faqat faol qator UMUMAN bo'lmagan bazada ishlaydi: nofaol versiyalar bo'lsa — eng so'nggisi qiymatlari bilan yangi faol qator; umuman qator bo'lmasa — 142 seed'i (birinchi **1 kg** bazada, hajm bo'luvchisi 5000, 0.1 kg qadam, 500 ga yaxlitlash, PICKUP 20 000 / 10+ tekin, express × 1.4; `volumetric_from_kg` 0, `min_delivery_price` / `extra_cost_limit_amount` bo'sh). `created_by` bo'sh — «O'zgarishlar tarixi»da muallifsiz versiya. Faol qator bor bazada hech narsa o'zgarmaydi; tariflarga tegilmaydi.
- 🟢 Deploy'dan keyin superadmin «Hisob qoidalari»ni tekshirib, kerakli qiymatlarni (masalan, «necha kg dan keyin qo'shimcha haq») ekrandan qo'yadi — har o'zgarish yangi versiya.

### 2026-11-17 — Yo'ldagi paketni bekor qilish taqiqlandi (oP02jE2P)

Maqsad: jo'natilgan paket bekor qilinib, posilkalar tizimda manba filialda «yangi» bo'lib qolmasin (aslida ular yo'lda yoki manzil filialda).
Deploy: order-service + branch-service (gateway — Swagger matni). Migratsiya **yo'q**. So'rov va muvaffaqiyat javobi o'zgarmadi.

- ⚠️ [branch, order] `POST /transfer-batches/:id/cancel` — endi faqat hali jo'natilmagan (`PENDING`) paket bekor qilinadi. Jo'natilgan (`SENT`: yo'lda yoki qisman qabul qilingan) paket — **409** «Paket yo'lda — jo'natilgan paketni bekor qilib bo'lmaydi …», `data: { reason: "batch_in_transit", details: { batch_id, status } }`. Hech kimga ruxsat yo'q, superadmin va adminga ham (avval `SENT` ham bekor qilinardi).
- ✏️ Qolgan holat xatolariga `data.reason` qo'shildi, status kodi avvalgidek 400: `batch_received` (qabul qilingan), `batch_already_cancelled` (allaqachon bekor), `batch_not_cancellable` (boshqa holat). Matnlar o'zbekcha («Qabul qilingan paketni bekor qilib bo'lmaydi», «Paket allaqachon bekor qilingan»).
- 🟢 Kim bekor qila oladi — o'zgarmagan: superadmin, admin va paketni yig'gan (manba) filialning registratori yoki menejeri (yoki menejer daraxti); boshqasi — 403. Boshqa filial xodimiga holat oshkor qilinmaydi (403 holat tekshiruvidan oldin).
- 🟢 order-service holatni paket qatorini qulflab qayta tekshiradi: tekshiruv bilan bekor qilish orasida jo'natilgan paket ham bekor bo'lmaydi (bunday kamyob holatda 409 `data.reason` siz kelishi mumkin).

**Frontend action items:**
- 🔧 «Paketni bekor qilish» paket sahifasiga (`/batches/:id`) ko'chadi: tugma faqat `PENDING` paketda, tasdiq oynasida paket raqami, yo'nalishi, holati, buyurtmalar soni va sabab (≥ 10 belgi). 409 / `batch_in_transit` — «Paket yo'lda» matni; `/batches` pastidagi qo'lda raqam formasi olib tashlanadi.

### 2026-11-16 — Operatori yo'q buyurtmaga keyin operator biriktirish

Egasi (2026-11-16): «buyurtma yaratayorganda operatorni o'zi yaratsa operator tomonidan yaratilsin, operator tanlanmasa shu buyurtmaga operator biriktirib qo'yish imkoni bo'lishi kerak». Yaratishdagi tanlov (`POST /orders` `operator_id`) va market operatorining o'zi yozilishi avvaldan bor; yangisi — keyin biriktirish.
Deploy: order-service + api-gateway, keyin frontend. Migratsiya **yo'q**.

- 🆕 `PUT /orders/:id/operator` `{ operator_id }` (SUPERADMIN, ADMIN, REGISTRATOR, MANAGER, BRANCH, MARKET; market operatori va kuryer — 403): faqat `operator_id` bo'sh buyurtmaga. Ro'yxat — `GET /market-operators/selectable?market_id=<buyurtma marketi>` (market — `market_id` siz, o'zi). Doira: market — o'z buyurtmasi, filial xodimi — o'z filiali, SA/admin — istalgan. Javob `data: { id, operator_id, operator, earning_recorded }`. Buyurtma sotilgan bo'lsa (`sold`, `paid`, `partly_paid`) operator ulushi sotuvdagidek yoziladi (`earning_recorded: true`). Holat o'zgarmaydi; tarixda `operator_assigned` yozuvi, faoliyat jurnalida «Operator biriktirildi».
- 🟢 Xatolar: 400 «Tanlangan operator bu marketga tegishli emas yoki faol emas»; 403 begona buyurtma; 404; 409 `ORDER_OPERATOR_ALREADY_ASSIGNED` «Bu buyurtmaga operator allaqachon biriktirilgan», `ORDER_OPERATOR_EXTERNAL` «Integratsiya buyurtmasiga operator biriktirib bo'lmaydi», `ORDER_OPERATOR_MARKET_CHANGED` (qayta urinish).

**Frontend action items:**
- 🔧 Buyurtma tafsiloti «Buyurtma ma'lumotlari»: «Operator» qatori (ism yoki «Tanlanmagan»); operatori yo'q va integratsiyadan kelmagan buyurtmada yuqoridagi rollarga «Biriktirish» → operator tanlash oynasi → `PUT`. Muvaffaqiyatdan keyin buyurtma qayta o'qiladi.

### 2026-11-16 — Integratsiya metrikasi: posilka, webhook va COD bloklari (6qfzLBcR)

Deploy: faqat integration-service (gateway — Swagger matni). Migratsiya **yo'q**, mavjud jadvallardan o'qiladi. Kontrakt `src/entities/integrations/metrics.ts` dagi `ShipmentMetrics` / `WebhookMetrics` / `CodMetrics` bilan bir xil. O'lchanmagan qiymat `null`, hech qachon `0` emas.

- ✏️ [integration] `GET /integrations/metrics` — har `connections[]` qatorida yangi bloklar:
  - `shipments { total, delivered, failed, mismatch }` — OYNA (`window_hours`) ichida yaratilgan yoki holati o'zgargan posilkalar. Integratsiyada `provider_shipments`, Posilkalar tabi pillari bilan ayni filtrlar (`delivered` — sotilgan / to'langan / yopilgan, `failed` — xato matni bor, `mismatch` — tashuvchi statusi xaritadagi ichki statusdan farq qiladi). `mismatch: null` — ulanishda kiruvchi status xaritasi yo'q. To'lov / ko'zgu (`payment` / `mirror`) integratsiyasida blok `null`. Hamkorda faqat `total` (`partner_shipment_refs`), `delivered` / `failed` / `mismatch` — `null` (holat buyurtmaning o'zida).
  - `webhooks { success, failed, invalid_signature }` — OYNA ichida. Integratsiyada kiruvchi webhook jurnali (Hodisalar tabi): `success` — `processed`, `failed` — `rejected` + `failed`, `invalid_signature` — `signature_valid = false`. Hamkorda — bizning outbox yetkazishlarimiz (`delivered` / `failed` bilan bir xil), `invalid_signature: null`.
  - `cod { dispatched, collected, remitted, debt }` — BUTUN VAQT, manba faqat `provider_receivables` / `provider_remittances`: `collected` — kutilayotgan + yopilgan qarz qatorlari (bekor qilingani kirmaydi), `remitted` — faol to'lovlar summasi, `debt` — kutilayotgan qarz (`GET /integrations/:id/receivable-balance` → `outstanding_amount` bilan ayni so'rov). `dispatched` — **har doim `null`**: daftar qarzni faqat sotuvda ochadi, jo'natilgan COD unda yozilmaydi. COD faqat tashuvchi (`carrier`) integratsiyada (yoki daftarda qatori bo'lsa); boshqa rollarda va hamkorda — `null`.
- ✏️ [integration] `connections[]` endi hodisasi yo'q, lekin posilkasi, oynadagi webhooki, COD yozuvi yoki navbati bor ulanishni ham qaytaradi (`events: 0`, `success_rate: null`, `last_event_at: null`). Hech bir manbada qatori yo'q ulanish avvalgidek ro'yxatda yo'q. Navbatdagi, lekin sinxron tarixi yo'q integratsiya ham `totals.queued` ga kiradi.

**Frontend action items:**
- 🟢 `ConnectionOverview` va `normalizeIntegrationMetrics` tayyor — bloklarda raqamlar chiqadi. «Jo'natilgan COD» `dispatched: null` sababli «—» bo'lib qoladi (ataylab). «Yopilmagan qarz» avvalgidek `receivable-balance` dan.

### 2026-11-16 — Skan bilan olish: xato matnlari to'liq o'zbekcha (MWYaqprw)

Status kodlari va `details.reason` o'zgarmadi — faqat `message` matni. Migratsiya **yo'q**.

- ✏️ [logistics] `POST /orders/scan-assign` (filial va HQ kuryeri) va `POST /orders/assign-to-courier`: boshqa kuryerdagi buyurtma — 400 «Buyurtma allaqachon boshqa kuryerga biriktirilgan» (assign-to-courier: «Buyurtma #N allaqachon boshqa kuryerga biriktirilgan»; avval «Order … boshqa courierga …»).
- ✏️ [logistics] `POST /orders/scan-assign`: 403 «Boshqa filial buyurtmasi — qabul qila olmaysiz» (avval «Boshqa filial orderi …»), 400 «Buyurtma filialga biriktirilmagan» (avval «Order filialga …»).

**Frontend action items:**
- 🟢 `/scan` va `/tg/scan` boshqa kuryer xatosini `/boshqa\s+(courier|kuryer)/i` bilan taniydi — ikkala matn ham mos, o'zgarish shart emas. Testlardagi soxta javoblarda eski matnni («Order allaqachon boshqa courierga biriktirilgan», «Boshqa filial orderi …») yangisiga almashtirish mumkin.

### 2026-11-15 — Pochta → HQ kuryeri; tashqi yetkazuvchi faqat HQ kuryeriga

Egasi (2026-11-15): «Pochta jo'natishda ham agar HQ ning shu viloyatda o'z kurieri bo'lsa u ham ro'yxatda chiqib kelishi kerak»; «faqat integratsiya qilingan tashqi yetkazib beruvchiga faqat HQ ga ochilgan o'z kurieri bo'lsagina biriktirish mumkin bo'lishi kerak»; «jo'natuvchilar adashmasligi uchun nimadur qilish kerak, yani filial bilan kurerni almashtirib yuborishmasin».
Deploy tartibi: 1) integration-service + logistics-service, 2) api-gateway, 3) frontend. Migratsiya **yo'q**. Deploydan oldin: integration-service muhitida `RABBITMQ_BRANCH_QUEUE` bo'lsin (bootda tekshirilmaydi; yo'q bo'lsa carrier yaratish 503).

- 🆕 `GET /branches/posts/:postId/courier-destinations` (SUPERADMIN, ADMIN, REGISTRATOR; logistics «Yangi pochtalar» qoidasi — boshqa filial registratori 403 `new_posts_hq_only`): NEW HQ pochtasi viloyatiga xizmat qiladigan FAOL HQ kuryerlari, nom bo'yicha. Javob `data: { post_id, region_id, is_hq_region, couriers: [{ courier_user_id, name, phone, region_match, carrier_name, carrier_active }], carrier_lookup_failed }`. `region_match`: `hq_region` (pochta viloyati = HQ viloyati — har bir HQ kuryeri), `home` (kuryerning o'z viloyati), `listed` («Xizmat viloyatlari»), `all_regions` (`serves_all_regions`). `carrier_*` — bog'lanmagan kuryerda yoki integratsiya javob bermaganda `null` (`carrier_lookup_failed: true`, ro'yxat baribir 200). Xatolar: 404 «Pochta topilmadi»; 400 `post_not_sendable` (`details: { post_id, post_status, post_courier_id }`); 400 `branch_region_missing` (`details: { post_id, missing: 'post' }`); 503.
- 🆕 `POST /branches/posts/:postId/dispatch-to-courier` `{ courier_id, order_ids }` (rollar — yuqoridagidek): tanlangan buyurtmalar filialga EMAS, HQ kuryerining bugungi pochtasiga («Yo'lda»). `order_ids` — 1..1000 ta bigint satr, `courier_id` — bigint satr; aks holda 400 «order_ids majburiy — kamida bitta buyurtma tanlang» / «courier_id noto'g'ri …». Javob `data: { post_id, courier_id, courier_post_id, courier_post_created, moved_order_ids, moved_orders_count, skipped_order_ids, post_deleted }` (bekor / yopilgan — jimgina `skipped_order_ids` ga). Xatolar tekshiruv tartibida (hech biri yozuvdan keyin emas — rad bo'lsa hech narsa berilmaydi): 403 `new_posts_hq_only`; 404; 400 `post_not_sendable`; 400 `branch_region_missing`; 400 `courier_not_hq`; 400 `courier_inactive`; 403 `courier_region_not_served` (`details: { courier_id, post_region_id }`); 409 `order_not_in_post` (`details.order_ids`); 400 `no_dispatchable_orders`; 400 `order_not_dispatchable` (`details.order_ids` — faqat HQ qabul qilgan `received`, kuryersiz); 409 `order_in_outgoing_batch`; 409 `order_region_mismatch`; 403 `hq_courier_region_only` (faqat pochta viloyati = HQ viloyati bo'lganda); 503. Filialga jo'natishdan farqli — orqaga qaytarib (`reassign`) bo'lmaydi.
- ✏️ `POST /admin/carriers`: kuryer faqat HQ kuryeri — aks holda 400 `data.reason = courier_not_hq` (`details: { courier_id, branch_id | null }`), xabar «Tashqi yetkazuvchiga faqat HQ'da ochilgan kuryer bog'lanadi — bu kuryer HQ'da emas»; filial xizmati javob bermasa — 503. Mavjud akkauntlar (rotate-key / status) o'zgarmaydi.
- ⚠️ `PATCH /couriers/:id/branch`: tashqi yetkazuvchiga bog'langan kuryerni HQ'dan boshqa filialga o'tkazish — 409 `data.reason = courier_carrier_linked` (`details.courier_id`), xabar «Kuryer «X» tashqi yetkazuvchisiga bog'langan — u faqat HQ'da bo'ladi»; bog'lanishni tekshirib bo'lmasa — 503 (o'tkazish bajarilmaydi).
- 🟢 HQ kuryeri boshqa viloyat pochtasida faqat admin uni «Xizmat viloyatlari»da (`PUT /couriers/:id/regions`) belgilaganda chiqadi. Bu ISTISNO faqat Pochta yo'lida: `POST /orders/assign-to-courier` va skan qoidasi o'zgarmadi (HQ kuryeri — faqat HQ viloyati, 403 `hq_courier_region_only`).

**Frontend action items:**
- 🔧 Pochta tafsiloti «Jo'natish»: bosilganda (sahifa yuklanganda EMAS) filiallar (`GET /branches/dispatch-destinations`) va HQ kuryerlari (`GET …/courier-destinations`) birga olinadi; oyna ikki turli — «Filialga» / «HQ kuryeriga» (alohida yorliq, ikonka, tugma matni), hech narsa oldindan tanlanmaydi, kuryerga berishda tasdiq bosqichi (carrier bo'lsa nomi bilan). `carrier_active === false` kuryer — tanlab bo'lmaydi.
- 🔧 Carrier yaratish: kuryer ro'yxati — faqat HQ kuryerlari (`GET /branches/:hqId/users`, rol COURIER); `courier_not_hq` — alohida xato xabari.
- 🔧 Foydalanuvchi (kuryer) tafsiloti: «Xizmat viloyatlari» kartasi — `GET` / `PUT /couriers/:id/regions` (SA/ADMIN).
- 🔧 Kuryerni filialga o'tkazish: 409 `courier_carrier_linked` — `message` ni ko'rsating.

### 2026-11-15 — AI maslahatchi (BE-5): shartnoma v0.4 eslatmasi — R7 Telegram

- 🟢 Ega qarori (2026-11-15): `rules.R7.telegram` **qulflanmaydi** — sukut `false` (R7 jiddiy ogohlantirishi Telegram'ga ketmaydi: ilova ichi + kunlik hisobot), lekin superadmin Sozlamalarda R7 uchun Telegram'ni o'zi yoqishi mumkin (`PATCH /ai/advisor/settings` → `rules.R7.telegram: true` ruxsat). Kod o'zgarmadi — joriy xatti-harakat aynan shu. Shartnoma v0.4: «R7: telegram sukut false, opt-in».

### 2026-11-14 — AI maslahatchi (BE-5, 5-qism): AI izohi

Shartnoma v0.3 §6, §7.4. Deploy: api-gateway + ai-service, migratsiyasiz. Env: `AI_ADVISOR_EXPLAIN` (sukut on), `AI_ADVISOR_MODEL` (bo'sh — joriy sukut model).

- 🆕 `POST /ai/advisor/alerts/:id/explain` (FAQAT superadmin, tana yo'q) — doim **202**: `data = {alert_id, explanation_status: pending|ready, explanation_md, explained_at, cached, poll_after_ms}`. `ready` — keshdan (`cached: true`, `poll_after_ms: null`); `pending` — `GET /ai/advisor/alerts/:id` ni `poll_after_ms` (2000) da poll qiling yoki realtime `ai.advisor.alert_changed {change: "explanation"}` ni kuting. 3 daqiqadan yangi `pending` — qayta navbat yo'q.
- 🟢 Xatolar: 404 `AI_ADVISOR_ALERT_NOT_FOUND`; 409 `AI_ADVISOR_ALERT_CLOSED {alert_status}`; 429 `AI_ADVISOR_BUDGET_EXCEEDED {scope: "global", period: "day", reset_at, retry_after_seconds}` (maslahatchi budjeti — BE-1); 503 `AI_ADVISOR_AI_DISABLED {reason: ai_disabled|feature_disabled|budget_unreadable}`. 429/503 `explanation_status` ni o'zgartirmaydi.
- 🟢 Fonda xato bo'lsa tafsilotda `explanation_status: "failed"` + `explanation_error: budget_exceeded|ai_disabled|error` (budjetda `explanation_error_scope`, `explanation_retry_at`) — «Qayta urinish» = yana `POST explain`.
- 🟢 `critical` ogohlantirishlarga izoh avtomatik (har tick'dan keyin ≤ 5 ta, backfill'siz); `warning` — faqat so'rov bilan. Matn — o'zbekcha cheklangan markdown (≤ 2000, HTML yo'q), pul amali taklif qilinmaydi; promptda chek oluvchi/to'lovchi ismi va tranzaksiya raqami yo'q.

- ✏️ (round-3) Avtomatik izoh faqat SHU tekshiruvda ochilgan `critical` ga (≤ 5, eng yangilari) — eski izohsiz jiddiylar `none` bo'lib qoladi, so'ralganda. Javob `message: "Explanation queued"`. So'rov paytida ogohlantirish yopilsa — 202 emas, 409; generatsiya paytida yopilsa — natija yozilmaydi.
- 🟢 Izoh matnida havola/rasm/URL va HTML teglari yo'q (solishtirish belgilari «<», «>» saqlanadi).
**Frontend action items:**
- 🔧 «AI izohi» tugmasi → `POST explain`; 202 `pending` — skeleton + poll/realtime; 429 — `reset_at` gacha tugma o'chiq; 503 — «AI vaqtincha o'chiq».

### 2026-11-14 — AI maslahatchi (BE-5, 4-qism): bildirishnoma, faoliyat jurnali, realtime

Shartnoma v0.3 §9, §11, §12. Deploy: api-gateway + ai-service (+ notification-service — faqat reyestr), migratsiyasiz.

- 🆕 Bildirishnoma turi `ai.advisor_alert` (`category: finance`, `priority: critical`, «Muhim»): FAQAT `critical` ogohlantirish OCHILGANDA bir marta; aniq `recipient_ids` (faol superadminlar) — ochiq ilovaga `notification:new` to'liq qator bilan keladi (`id, title, body, link, data`). `link` = `/ai-assistant?tab=alerts&alert=:id`; `data = {alert_id, rule_key, severity, variant (R7: receipt|card_balance, aks holda null), subject_name, telegram_buttons}`. Sarlavha «Jiddiy ogohlantirish · {qisqa nom}», matnda AI matni va PII yo'q.
- 🟢 Kanallar: `in_app` + `realtime` doim; `telegram` faqat `settings.telegram.enabled` (BE-1 bo'lguncha yoqiq) VA `rules.<R>.telegram` — **R7 sukuti false** (ilova ichi + kunlik hisobot, Telegram'ga yo'q). Telegram tugmasi «Ogohlantirishni ochish».
- 🆕 Realtime `ai.advisor.alert_changed` (superadminlarga, summasiz): `{alert_id, rule_key, severity, status, change: opened|occurred|status|explanation, explanation_status, at}` — ochilish/takror (tick), «Ko'rildi» va PATCH'dan keyin. FE `overview`, ro'yxat va ochiq tafsilotni qayta o'qiydi.
- 🆕 `/activity-logs`: `ai` xizmati oyog'i qo'shildi (`_service: "ai"`) — `ai.advisor.alert.resolve|dismiss`, `ai.advisor.settings.update`, `ai.cap.raise` endi ko'rinadi.

- ✏️ (review round-2) `ai.advisor_alert` — `priority: critical` bo'lsa ham **SMS eskalatsiyasi YO'Q** (reyestr `escalation: false`): faqat `in_app` + `realtime` (+ Telegram sozlamaga ko'ra, R7 — yo'q).
- 🟢 `/activity-logs` `ai` oyog'i 3 s timeout bilan (AI band bo'lsa — `failed_services: ["ai"]`, qolgan jurnal kutmaydi); swagger `service` enum'iga `ai` qo'shildi.
- 🟢 Faqat **faol** superadminlarga yuboriladi; 24 soatdan eski (birinchi aniqlangan) ogohlantirish bildirishnomasiz qoladi (ro'yxatda ko'rinadi).
- ✏️ (ega, 2026-11-15) R6 zarar ogohlantirishi tunda (02:30) ochilsa — ilova ichida (`notification:new`, realtime) darhol, **Telegram esa Toshkent 09:00 da** (o'sha kun; 09:00 dan keyin ochilgan — darhol). 09:00 gacha hal qilingan / ahamiyatsiz — Telegram ketmaydi. Migratsiya 229 (`telegram_due_at`, REST'da yo'q).
**Frontend action items:**
- 🔧 `ACTIVITY_SERVICES` ga `"ai"` + filtr yorlig'i (uz/ru/en).
- 🔧 `notification:new` `type === "ai.advisor_alert"` — doimiy toast (`duration: 0`) + `overview`/ro'yxat bekor qilish; `ai.advisor.alert_changed` — invalidatsiya.

### 2026-11-14 — AI maslahatchi (BE-5, 3-qism): ogohlantirishlar endpointlari

Shartnoma v0.3 §5, §7.1–7.3, §7.5. Deploy: api-gateway + ai-service, migratsiyasiz. Hammasi FAQAT SUPERADMIN (ADMIN — 403).

- 🆕 `GET /ai/advisor/overview` — `{alerts{new, open, critical, critical_open, critical_rule_keys[], critical_open_rule_keys[]}, recommendations: null, budget: null, usd_uzs_rate: null, generated_at}`. Banner (Q8) — `critical` + `critical_rule_keys` (faqat `new` jiddiylar), tartib `MAX(last_at) DESC`.
- 🆕 `GET /ai/advisor/alerts?status&severity&rule_key&from&to&q&sort_by&sort_dir&page&limit` — `{items, meta{page, limit, total, totalPages}, counts{by_status}}`. Holatni o'zgartirmaydi. `counts.by_status` — `status` filtrisiz. Saralash oxirida doim `id DESC`. Noto'g'ri query — kodsiz 400.
- 🆕 `GET /ai/advisor/alerts/:id[?include=history]` — tafsilot; `new` bo'lsa atomik `new → seen` (`seen_at`, `seen_by`), audit yo'q. ⚠️ prefetch/hover'da yubormang. 3 daqiqadan eski `pending` izoh — `failed` + `explanation_error: "error"`; `pending` da `explanation_poll_after_ms: 2000`. 404 `AI_ADVISOR_ALERT_NOT_FOUND`.
- 🆕 `PATCH /ai/advisor/alerts/:id {status: resolved|dismissed, note?}` — `resolved` uchun izoh 3–500 (trim) majburiy → 400 `AI_ADVISOR_NOTE_INVALID {reason, min_length, max_length}`; `dismissed` — ixtiyoriy ≤ 500. Ayni foydalanuvchi ayni holatni qayta yuborsa — 200 (idempotent). Boshqa holat / boshqa superadmin yopgan — 409 `AI_ADVISOR_ALERT_CLOSED {alert_status}`. Javob — yangilangan tafsilot. Audit `ai.advisor.alert.resolve|dismiss` (`/activity-logs` da `ai` xizmati — 4-qism).
- ✏️ (review round-2) `from`/`to` — aniq kalendar kuni (2026-02-30, 0000-… → 400, ilgari 500); `from–to` ≤ 366 kun ikkala chet bilan; `q` va `note` da boshqaruv belgilari (`\t`, `\n`, `\r` dan tashqari) → 400; `page` ≤ 1 000 000.
- ✏️ PATCH: ayni foydalanuvchi ayni holatni qayta yuborsa — izoh qanday bo'lmasin 200 (o'zgarishsiz); boshqa SA yopilgan ogohlantirishga — 409 (izoh xatosidan oldin). Javob `message: "AI advisor alert"`.
- 🟢 `meta.total` endi `counts.by_status` dan (bir-biriga doim mos); jamidan tashqari sahifa — `items: []`.
- 🟢 `explain` (AI izohi) — 5-qism; hozircha `explanation_status` doim `none`.

### 2026-11-14 — AI maslahatchi (BE-5, 2c review tuzatishlari): R7/R8 semantikasi — shartnoma v0.4 uchun

#653 mustaqil review (FE sessiya) va ega qarori asosida. Deploy: ai-service + finance-service, migratsiyasiz.

- ✏️ **R7 karta** (`facts.source = card_balance`) — ega qarori 2026-11-14: faqat HAQIQIY farqda. `mismatch` hisoblanadi — `amount` (|AI o'qigan − tizimdagi| > 1; tizim qoldig'i noma'lum eski qatorda — AI o'qigan vs kiritilgan), `card` (rasmdagi karta oxirgi 4 raqami ≠ kassa kartasi). Kassir faqat noto'g'ri raqam kiritgan (AI = tizim) — R7 YO'Q (smena hisobotida). Yangi maydonlar: `facts.expected_balance`, `facts.system_difference` (= AI o'qigan − tizimdagi), `facts.entered_ok`; dalilda ham. `headline_amount` = `system_difference` (`amount` bo'lsa), aks holda null. Kursor — `GREATEST(ai_checked_at, confirmed_at)` (smena yopilgandan keyin ham ko'rinadi).
- ✏️ **R7 chek**: so'mda bo'lmagan chek — `mismatch` ga `currency` (⊂ {amount, card, currency}), `difference`/`headline_amount`/`read_amount` = null, yangi `facts.read_currency`, `facts.read_amount_original`; `evidence.receipt.{amount, currency, error_reason, kind}`. `facts.receipt_kind` (`manual_expense|courier_to_hq|branch_to_hq`) — o'tkazmada `card` = «Pul HQ kartasiga tushmagan»; filial — jo'natuvchi. T6 bilan qaytarilgan operatsiya cheklari — R7 yo'q. Kursor — `GREATEST(ai_checked_at, updatedAt)`.
- ✏️ `evidence.receipt.date_at` — faqat sana+vaqt bo'lsa (aniq mintaqa hurmat qilinadi), faqat sana — `date_at: null` + yangi `date_day: 'YYYY-MM-DD'`; noto'g'ri sana (31.02) — ikkalasi null. Valyutali chekda — faqat xom `date`.
- ⚠️ **PII**: `evidence.receipt.recipient` va `payer` endi doim `null` (faqat `*_last4`).
- ✏️ **R8**: ega qarori — `count ≥ max(min_count, ratio × weekly_avg)`; yangi sozlama `rules.R8.min_count` (sukut 3, 1–50, UI'da ko'rsatilmaydi — Q12), `limits.rules.R8.min_count`, `rule.thresholds.min_count`, `evidence.baseline.{min_count, ratio}`. Baza 0 bo'lsa `facts.ratio: null` (nullable). Oxirgi yopilgan hafta (R6/R8) har kuni 02:30 da so'raladi (dushanba yiqilsa ham yo'qolmaydi).
- 🟢 R7 ochiq ogohlantirishda ayni chek/tekshiruv qayta tahlil qilinsa — faktlar va sarlavha yangilanadi (`occurrences` o'zgarmaydi). (round-3) Faktlar o'zgarmagan qayta skan — hech narsa; o'zgarganda ham **`last_at` o'zgarmaydi** (ro'yxat tepasiga chiqmaydi).
- ✏️ (round-3) R7 `facts.mismatch` **hech qachon bo'sh emas**: AI karta raqamini o'qiy olmagan, summa teng bo'lsa — R7 yo'q; #643 dan oldingi sinonim valyutali (SUM, …) 0 farqli chek — yo'q. `amount` — faqat |farq| > 1 so'm.
- ✏️ (round-3) R7 `facts.operation.kind` — chek turi (`manual_expense|courier_to_hq|branch_to_hq`), `source_type` emas. O'tkazma chekida `operation.history_id` — jo'natuvchining chiqim oyog'i (`facts.cashbox` tarixida ochiladi).
- ⚠️ Deploy tartibi: `scripts/finance/fix-receipt-foreign-currency.sql` `updatedAt` ni yangilaydi — R7 yoqilishidan ≥ 7 kun OLDIN yurgizing, aks holda har tarixiy chet valyuta cheki R7 (backfill, bildirishnomasiz) bo'lib ochiladi.

### 2026-11-14 — AI maslahatchi (BE-5, 2c): R7 chek/karta farqi, R8 tuzatishlar

Deploy: ai-service + finance-service, migratsiyasiz. Yangi endpoint YO'Q. Endi R1–R8 hammasi tekshiriladi.

- 🟢 R7 (har 30 daqiqada; kursor — pastdagi review tuzatishiga qarang): `facts.source = card_balance` — faqat tasdiqlangan (smena yopilgan) karta tekshiruvi `mismatch`, `difference = AI o'qigan − kiritilgan`; `receipt` — bog'langan chek AI `mismatch` yoki `card_mismatch` bayrog'i, `facts.mismatch ⊂ {amount, card}`. `evidence.receipt.date` — xom OCR matni, `date_at` — tahlil qilingan ISO (aks holda null); `week_summary` — joriy hafta (du–ya). Sukut darajasi `critical`, Telegram'ga yuborilmaydi (Q2 c).
- 🟢 R8 (dushanba 02:30, o'tgan hafta): sanaladi — qo'lda tuzatish + T6 qaytarish/tahrir; buyurtma qaytarilishi (`order_rollback`) faqat `by_kind` da ko'rinadi (Q4). [TAKLIF] haftada kamida 3 ta tuzatish bo'lmasa ogohlantirilmaydi (baza 0 bo'lgan haftada 1–2 ta tuzatish shovqin bo'lmasin). Havola — `/payments/main-cashbox` (Q12).

### 2026-11-14 — AI maslahatchi (BE-5, 2b): R2, R4, R5 — epizod qoidalari

Deploy: ai-service + finance-service, migratsiyasiz. Yangi endpoint YO'Q.

- 🟢 R2 kuryer qarzi (o'sish VA > 2 mln) YOKI (> 3 kun topshirilmagan) — `facts.trigger: growth|no_handover|both`; `branch` — kuryer filiali. R4 market to'lovi (> 0 VA > 7 kun), R5 filial → HQ o'tkazma (> 5 mln VA > 3 kun). Har 30 daqiqada.
- 🟢 Takror = **epizod** (oxirgi topshirish/to'lov/o'tkazma): epizod ichida ochiq ogohlantirish faqat yangilanadi (`occurrences` o'zgarmaydi); yopilgan bo'lsa davom etayotgan holat qayta ochilmaydi (Q23); yangi epizod — yangi ogohlantirish (`reopened_from_id`). T6 bilan qaytarilgan topshirish sanalmaydi.

### 2026-11-14 — AI maslahatchi (BE-5, 2a): qoidalar dvigateli — R1, R3, R6

Deploy: ai-service + finance-service, migratsiya **226** (`ai_schema.ai_advisor_rule_state`). Yangi endpoint YO'Q — ogohlantirishlar `ai_advisor_alerts` ga yoziladi; ro'yxat/tafsilot endpointlari keyingi PR'da.

- 🟢 Qoidalar har 30 daqiqada (R1 smena kamomadi, R3 g'ayrioddiy xarajat) va har kuni 02:30 Toshkent (R6 zarar — kecha; dushanba — o'tgan hafta ham) tekshiriladi. `AI_ADVISOR_RULES` sukut **o'chiq** — faqat aniq `on` yoqadi (muhitda qo'lda). Kursor bo'shlig'i ≤ 7 kun; qoida > 24 soat to'xtab qolgan bo'lsa (o'chirib-yoqish, uzilish) — 24 soatdan eski faktlardan ochilganlar bildirishnomasiz (backfill).
- 🟢 Birinchi ishga tushish: 7 kunlik orqa oyna; 24 soatdan eski faktlardan ochilganlar bildirishnomasiz (`notify_skipped='backfill'`, §4.3).
- 🟢 R3: namuna < 5 — qoida jim; filial+kategoriya namunasi < 5 bo'lsa butun tizim (`facts.scope`); minimal MAD = mediana × 5% (BQ9).
- 🟢 Hozircha `explanation_status: none` (avtomatik izoh — 5-qism), bildirishnoma — 4-qism. R2/R4/R5 va R7/R8 — keyingi PR'lar.
- ✏️ (review round-2) R1: ochiq ogohlantirishga yangi kamomad qo'shilsa `facts.shifts_count`/`total_difference`/`closed_by` va `evidence.rows` (≤ 15, `shift_id` bo'yicha) **birlashtiriladi** — «N marta» bilan «Jami kamomad» mos. Yangi maydonlar: `facts.streak_length`, `facts.streak_total` (faqat `consecutive_negative`, aks holda null) — «N smena ketma-ket» uchun (birlashgan yakka kamomadlarsiz).
- ✏️ Sarlavhalar §4.2 shaklida: «Samarqand filiali kassasida 3 smena ketma-ket kamomad: −445 000 so'm», «… kassasida smena kamomadi: −120 000 so'm»; R3 `scope: category` — «tizim bo'yicha odatdagidan».
- ✏️ R3 `scope: category` dalilida har qatorning `cashbox_name` va `href` — o'sha qator kassasidan (ilgari trigger kassasi). R6: `subject.name = "Butun tizim"`, `first_fact_at` = davr boshi.
- 🟢 R6: 02:30 ishi o'tkazib yuborilsa keyingi ishda o'tgan kunlar (≤ 7) va hafta ham tekshiriladi.

### 2026-11-14 — «Hududlar»: yetishmagan 25 tuman qo'shildi, avtomatik biriktirish ogohlantirishi (D1)

Ega qarori (2026-11-14): rasmiy SOATO'dagi yetishmagan 25 tuman/shahar («Farg'ona shahri», «Zomin tumani», «Xiva shahri» …) prod'ga qo'shiladi va viloyat filialiga AVTOMATIK biriktiriladi; ops tasdiqlaguncha superadmin/admin ogohlantirish ko'radi.
Biriktirish — VILOYAT qoidasi (district-coverage.ts, anKpzwxk): tuman buyurtmasini xizmat viloyati (`assigned_region ?? region_id`) dagi HAR QANDAY faol REGIONAL/HYBRID filial ko'radi. Eski `districts.serving_branch_id` qamrovga ta'sir qilmaydi — ogohlantirishdagi filial undan EMAS, viloyat qoidasidan CHAQIRUV paytida hisoblanadi.
Deploy: logistics-service + api-gateway, migratsiya **227** (`logistics_schema.districts`: `assignment_review_required` sukut `false`, `assignment_review_reason`, `assignment_flagged_at`, `assignment_confirmed_by`, `assignment_confirmed_at`). ⚠️ Migratsiya logistics-service qayta ishga tushishidan OLDIN — qatorlar servis ishga tushganda seed bilan qo'shiladi.

- 🆕 `GET /region/district-coverage` (SUPERADMIN, ADMIN) → `data`:
  `{ missing_official: [{ sato_code, name, region: { id, name, sato_code } }], review_required: [{ district_id, name, region: { id, name, sato_code }, service_region: { id, name, sato_code }, sato_code, kind: 'city' | 'tuman' | null, serving_branch: { id, name } | null, region_branches: [{ id, name }], reason: 'auto_assigned_D1' | 'no_branch_found', flagged_at }], checked_at }`.
  `missing_official` — rasmiy ro'yxatda bor, bazada yo'q birliklar (deploy'dan keyin odatda bo'sh); `region.id` — bazada viloyat bo'lmasa `null`.
  `region` — geografik viloyat; `service_region` — buyurtmani yo'naltiradigan xizmat viloyati (tuman boshqa viloyatga o'tkazilgan bo'lsa farq qiladi).
  `region_branches` — xizmat viloyatidagi faol REGIONAL/HYBRID filiallar (id o'sish tartibida) — ularning HAR BIRI tuman buyurtmalarini ko'radi; `serving_branch` — ulardan biri (ko'rsatish uchun). `serving_branch: null` + `reason: 'no_branch_found'` — FAQAT xizmat viloyatida faol filial yo'q bo'lsa (buyurtmani faqat HQ ko'radi).
  Filial xizmati javob bermasa — **503** (boshqa qamrov tekshiruvlari bilan bir xil): «filial yo'q» deb ko'rsatmang, «qayta urinish» bering.
- 🆕 `POST /region/district/:id/confirm-assignment` (SUPERADMIN, ADMIN) — idempotent 200: `{ district_id, assignment_review_required: false, confirmed_by, confirmed_at }`; audit yoziladi. Ikki admin bir vaqtda bossa — ikkalasi 200, audit bitta, ikkalasi yutgan tasdiqning `confirmed_by/at` ni oladi. Tuman yo'q — 404.
- ✏️ `PATCH /district/:id` (`assigned_region`) — «O'zgartirish» shu yerga: viloyat o'zgarsa belgi SHU saqlashda tushadi (`assignment_confirmed_by/at` — so'rovchi; audit `cleared_by_region_move`).
- ✏️ `PUT /branches/:id/districts` (eskirgan) — tanlangan (yoki filialdan olingan) tumanlarning belgisi ham tushadi (audit: `cleared_by_reassign`). Filial o'chirilishi / nofaol qilinishi (`clear_serving_branch`) belgini TUSHIRMAYDI — tekshiruv baribir kerak; ogohlantirishdagi filial viloyat qoidasidan qayta hisoblanadi.
- ✏️ `GET /district`, `GET /district/:id`, `GET /district/sato/:code`, `GET /region`, `GET /region/:id` (tumanlar) — har tumanda yangi maydonlar `assignment_review_required: boolean`, `assignment_review_reason`, `assignment_flagged_at`, `assignment_confirmed_by`, `assignment_confirmed_at` — **faqat SUPERADMIN/ADMIN** javobida; MARKET, COURIER, MARKET_OPERATOR, MANAGER, REGISTRATOR javobida bu maydonlar YO'Q.

**Frontend action items:**
- 🔧 «Hududlar»: `review_required` bo'sh bo'lmasa banner + ro'yxat (tuman, xizmat viloyati, filial(lar) — `region_branches`, sabab); «Tasdiqlash» → confirm-assignment; «O'zgartirish» → `PATCH /district/:id` (viloyat). `no_branch_found` — «Filial yo'q · Faqat Toshkent HQ ko'radi», qizil. 503 — xato holati, «filial yo'q» EMAS.
- 🔧 Tuman ro'yxatida `assignment_review_required` — sariq belgi (faqat admin; boshqa rollarda maydon yo'q — `undefined` ni `false` deb oling).

### 2026-11-15 — AI kalit va modellar (BE-1c): UI kaliti haqiqatan ishlatiladi; `ai.status` qo'shimchalari

Deploy: ai-service. Migratsiya yo'q (228 ustunlari endi yoziladi). `AI_CONFIG_UI_ENABLED=false` (prod sukuti) — xulq bayt-aniq o'zgarmagan (golden test).

- ✏️ UI'dan qo'shilgan kalit qayta ishga tushirishsiz keyingi AI so'rovida ishlatiladi (15 s yangilanish, yozuvdan keyin darhol). Ustuvorlik: UI kaliti > server kaliti > yo'q. UI kaliti rad etilsa / pul tugasa / ruxsat bo'lmasa / ochilmasa — AI **to'xtaydi** (server kalitiga avtomatik o'tmaydi), ops xabari va inbox; «Kalitni o'chirish» → server kaliti darhol.
- ✏️ `GET /ai/config` `runtime`: `config_stale`, `config_loaded_at`, `disabled_reason` endi ishlayotgan (xotiradagi) holatdan; `key.effective_source` ham. Haqiqiy so'rovdagi xato: `verify.origin: "runtime"`.
- 🟢 `ai.status` / gateway AI holati (qo'shimcha, eski maydonlar o'zgarmagan): `key_source`, `key_verify_state`, `disabled_reason`, `unavailable_slots`, `models_all`. Buyurtma/rasm modeli mavjud bo'lmasa (`model_unavailable`) AI buyurtma uchun o'chiq.

**Frontend action items:** yo'q (fragment v0.2 dagi shakllar).

### 2026-11-15 — AI kalit va modellar (BE-1e): inbox xabarlari, ops alert, deploy

Deploy: ai-service. Migratsiya yo'q. Ops: `scripts/ai-config-alert.sh` (host cron), `docs/ops/ai-config.md`.

- 🆕 Bildirishnoma turlari (superadmin + admin, `category: system`, o'chirib bo'lmaydi): `ai.key_alert` (kalit qo'shildi / almashtirildi / qaytarildi / o'chirildi / ishlamay qoldi / ochilmadi — runtime nosozligi `critical`, qolgani `high`) va `ai.model_alert` (BE-2/BE-4 dan). `data`: `{action, audit_id, hint}` — kalit qiymati yo'q. Matn (title/body) o'zbekcha, ai-service'dan.
- 🟢 Kalitni tekshirish (`verify`) va rad etilgan urinish inbox'ga KETMAYDI (rad etilgan urinishlar faqat ops chatga, soatiga yig'ma).

**Frontend action items:**
- 🔧 Inbox: `ai.key_alert` / `ai.model_alert` qatoridan «Ops → AI kalit va modellar» sahifasiga havola (`data.audit_id` — tarixdagi qator id'si).

### 2026-11-15 — AI kalit va modellar (BE-1d): `/ai/config*` endpointlari (gateway)

Deploy: **ai-service OLDIN** (BE-1b), keyin api-gateway. Yangi navbat `ai_config_queue` (env `RABBITMQ_AI_CONFIG_QUEUE`, sukut). Shakllar — openapi-fragment v0.2 (`openapi.json` yangilandi). Hammasi **faqat SUPERADMIN** (ADMIN — 403 kodsiz).

- 🆕 `GET /ai/config` → `{statusCode, message, data: AiConfigView}`. Flag o'chiq bo'lsa ham ishlaydi (faqat ko'rish).
- 🆕 `PUT /ai/config/key` `{key_envelope, label?, version}` — kalit FAQAT muhrlangan konvertda (`AiKeyEnvelope`: `v:1, kid, alg:"RSA-OAEP-256+A256GCM", ek (400–700), iv (16), ct (40–1024)`, base64url). Tanada `api_key` bo'lsa — 400 (noma'lum maydon).
- 🆕 `POST /ai/config/key/verify` (tanasiz), `POST /ai/config/key/restore-previous` `{version}`, `POST /ai/config/key/deactivate` `{version, reason?}`, `DELETE /ai/config/key/previous?version=N`, `GET /ai/config/history?limit=&cursor=`.
- ✏️ Muvaffaqiyatli yozuv javobi — yangilangan `AiConfigView` (`data`), qayta GET shart emas.
- ✏️ Xatolar: `{statusCode, message, code, …}` — maydonlar faqat oq ro'yxatdan (`version`, `field`, `retry_after_seconds`, `slot`, `model`, `reason`). **Hech biri 401 emas.** 504 — kodsiz: hech narsa o'zgarmagan (ai-service 6,5 s dan keyin COMMIT qilmaydi) → `GET /ai/config` ni qayta o'qing (va kerak bo'lsa izni solishtiring).
- 🟢 Gateway cheklovi: `/ai/config/key*` — bitta foydalanuvchiga daqiqasiga 10, bitta IP'ga 30 (umumiy hisob) → 429 (kodsiz, `Retry-After`). ai-service cheklovi (`AI_KEY_ATTEMPTS_EXCEEDED`, 5/daqiqa) alohida.
- 🟢 CORS: `X-Step-Up-Token` ruxsat etildi (step-up BE-5 da; hozircha gateway `step_up: false` yuboradi — `AI_CONFIG_STEP_UP_REQUIRED=true` muhitda kalit amallari `403 AI_STEP_UP_REQUIRED` oladi).
- 🟢 Yozuvdan keyin gateway AI holatini darhol yangilaydi (`/orders/ai-availability`, `/health`).

**Frontend action items:**
- 🔧 Mock'larni real endpointga ulash (shakllar fragment bilan bir xil). Swagger DTO nomlari: `AiKeySetDto`, `AiKeyEnvelopeDto`, `AiVersionedDto`, `AiDeactivateDto`.

### 2026-11-15 — AI kalit va modellar (BE-1b): ai-service kalit saqlash va `ai.config.*` RMQ handler'lari

Deploy: ai-service (gateway'dan OLDIN), migratsiya **228** (`ai_schema.ai_provider_keys`, `ai_runtime_settings`, `ai_config_attempts`; `ai_usage_log` + `key_id`, `key_source`, `key_fingerprint`, `config_version`). HTTP endpointlar hali YO'Q — BE-1d (gateway) da. `AI_CONFIG_UI_ENABLED` sukut `false`: prod'da xulq o'zgarmaydi.

- 🟢 Javob shakllari fragment v0.2 bo'yicha: har yozuv (`PUT /ai/config/key`, `POST …/verify`, `…/restore-previous`, `…/deactivate`, `DELETE …/previous`) muvaffaqiyatda yangilangan `AiConfigView` qaytaradi; `GET /ai/config/history` — `{items, next_cursor}` (limit 1–50, sukut 10).
- 🟢 `POST /ai/config/key/verify`: aniq rad (401/402/403/400) ham **200** — natija `key.active.verify.state` (yoki UI kaliti yo'q bo'lsa `key.env.verify`) da; Anthropic javob bermasa/429 — `state: "unavailable"` + `error_code`. Versiya (`version.key`) oshmaydi.
- 🟢 Kalit nomi berilmasa view'da `label: "Anthropic kaliti"`.
- 🟢 BE-1 da `models.slots` faqat o'qish uchun (env/sukut; `ui_model: null`, `health` nol); `permissions.models: false`. Sonnet 5 qatorida `warnings: ["price_unconfirmed"]` (narx o'zgarmagan). To'liq katalog/PATCH/taxmin — BE-2.
- 🟢 Kutilmagan ichki xato — 500, `code` yo'q (qolgan hamma xatoda `code` bor).

**Frontend action items:** yo'q (endpointlar BE-1d bilan keladi; mock'lar fragment bo'yicha).

### 2026-11-15 — AI kalit va modellar (BE-1a): umumiy asos, API o'zgarishi YO'Q

Spec «AI kalit va modellar» v0.2 (`openapi-fragment.json` v0.2). Bu PR faqat `libs/common` (endpoint, migratsiya, deploy o'zgarishi yo'q); endpointlar BE-1b/BE-1d da.

- 🟢 Xato kodlari (`AI_CONFIG_*`, `AI_KEY_*`, `AI_MODEL_*`, `AI_STEP_UP_REQUIRED`) gateway oq ro'yxatiga qo'shildi: `version` (409 `AI_CONFIG_CONFLICT`), `field` (400 `AI_CONFIG_INVALID`), `retry_after_seconds` (429), `slot/model/reason` (400 `AI_MODEL_NOT_ALLOWED`). Hech biri 401 emas.
- 🟢 Kalit formati va erkin matn qoidalari (`libs/common/src/ai/ai-key-format.ts`) — FE `src/entities/ai-config/validation.ts` bilan bir xil bo'lishi kerak: trim, `^sk-ant-[A-Za-z0-9_-]+$`, 40–256; `sk-ant-admin…` → `AI_KEY_ADMIN_KEY`; `sk-ant-oat…`/`sk-ant-ort…` → `AI_KEY_OAUTH_TOKEN`; iz = SHA-256 ning 12 hex belgisi, 4 tadan bo'sh joy bilan (`fingerprintOf('abc') === 'ba78 16bf 8f01'`); `label`/`reason` da `sk-ant-` yoki 40+ belgilik `[A-Za-z0-9_-]` ketma-ketlik → `AI_CONFIG_INVALID {field}`. Jadvalli test: `ai-key-format.spec.ts` (`AI_KEY_FORMAT_TABLE`) — FE testiga shu qatorlarni ko'chiring.

**Frontend action items:** yo'q (FE mock'lar fragment v0.2 bo'yicha qoladi).

### 2026-11-14 — Chek AI: so'mda bo'lmagan chekda farq yo'q; smena skrinshoti: ishonchsiz o'qish = «o'qib bo'lmadi»

Deploy: finance-service + ai-service. Migratsiya YO'Q; eski qatorlar uchun bir martalik skript: `scripts/finance/fix-receipt-foreign-currency.sql`.

- ✏️ Kassa cheki (`ai` obyekti, chek tekshiruvi): chek valyutasi UZS bo'lmasa (USD, RUB, …) — `ai_status: "mismatch"` (avvalgidek), lekin **`ai.difference: null`** va **`ai.error_reason: "currency_not_uzs"`** (yangi qiymat). Ilgari chet valyuta summasidan so'm ayirib katta «farq» chiqarardi.
- 🟢 Chek tekshiruvi xulosasi (`GET /finance/receipts/summary` → `mismatch_total`, `top`): bunday cheklar summaga va top-15 ga kirmaydi; `counts.mismatch` da qoladi. AI yordamchining `get_receipt_checks` vositasi ham xuddi shunday.
- 🟢 Smena karta skrinshoti: AI ishonch qaytarmasa (`confidence` yo'q) — `ai_status: "unreadable"` (ilgari `match`/`mismatch` bo'lib o'tib ketardi). Yangi status yo'q.

**Frontend action items:**
- 🔧 `ai_status === "mismatch"` va `ai.difference === null` bo'lishi mumkin — farq ustunida «—», `error_reason === "currency_not_uzs"` uchun matn tavsiya: «Chek so'mda emas ({currency}) — summani qo'lda tekshiring».

### 2026-11-14 — AI maslahatchi (BE-5, 1-qism): qoidalar sozlamasi `GET/PATCH /ai/advisor/settings`

API shartnomasi «AI maslahatchi — ogohlantirishlar (R1–R8)» v0.3 §7.6–7.7, §8. Deploy: api-gateway + ai-service, migratsiya **224** (`ai_schema.ai_advisor_alerts`, `ai_advisor_alert_occurrences`, `ai_advisor_settings` — yangi jadvallar). Ogohlantirishlar endpointlari (`overview`, `alerts*`) — keyingi PR'larda.

- 🆕 `GET /ai/advisor/settings` (FAQAT SUPERADMIN; ADMIN — 403): `{version, rules{R1..R8}, limits{rules{<R>{<maydon>{min,max,step,unit,default}}}}, telegram, budget, schedule, updated_at, updated_by}`. Saqlangan qator bo'lmasa — `version: 1`, sukutlar, `updated_at/by: null`.
- 🆕 `PATCH /ai/advisor/settings` — qisman, hammasi yoki hech narsa, `version` MAJBURIY. Javob — to'liq sozlamalar. O'zgarishsiz PATCH `version` ni oshirmaydi. Audit `ai.advisor.settings.update` (eski → yangi).
- 🟢 Audit yozuvi `ai_schema.activity_logs` ga tushadi, lekin `/activity-logs` da `ai` xizmati hali YO'Q — BE-5 ning 4-qismida (audit-gateway `ai` oyog'i) ko'rinadi.
- 🟢 Noma'lum TOP-level kalit (masalan `foo`) — gateway `forbidNonWhitelisted` bilan **kodsiz** 400; `version`/`rules` ichidagi xatolar — kodli (`AI_ADVISOR_*`).
- 🟢 Ega javoblari (Q1/Q2): `severity` qotirilgan — R2, R6, **R7** `critical`, qolgani `warning`; `rules.R7.telegram` sukuti **`false`** (openapi misolidagi R7 `warning`/`telegram:true` eskirgan). `rules.<R>.telegram` o'zgartiriladi.
- 🟢 `telegram`, `budget`, `schedule` — hozircha `null` (BE-1); PATCH'da yuborilsa 400 `AI_ADVISOR_INVALID_SETTING {field}`.
- 🟢 Kodli xatolar (`code` javobga chiqadi): 400 `AI_ADVISOR_INVALID_RULE {field, min, max}` (chegara/qadam/tur), 400 `AI_ADVISOR_INVALID_SETTING {field}` (noma'lum kalit, `version` yo'q, `rules.<R>.severity`), 409 `AI_ADVISOR_SETTINGS_CONFLICT {version}` (joriy versiya). Qolgan `AI_ADVISOR_*` kodlari ham `PUBLIC_ERROR_CODES` ga qo'shildi.

**Frontend action items:**
- 🔧 Qoidalar oynasi: forma chegaralari `limits.rules` dan; 400 `field` bo'yicha xato maydon ostida; 409 → sozlamalarni qayta o'qish. `severity` PATCH'da yuborilmasin.

### 2026-11-14 — AI buyurtma: `district_low_confidence` va `price_check` endi tasdiq talab qiladi (`ack_checks`, 409 `CHECKS_NOT_ACKNOWLEDGED`)

Ega qarori (2026-11-14): AI ogohlantirishlaridan FAQAT ikkitasi BLOKLOVCHI — tuman aniq emas (`district_low_confidence`) va summa matndagidan farq qiladi / juda katta (`price_check`). Qolganlari (`qty_check`, `duplicate_items`, `phone_is_market`, `same_phone_multi`) — avvalgidek yumshoq ogohlantirish, tasdiq so'ralmaydi.
Migratsiya YO'Q. `openapi.json` yangilandi.

**Deploy tartibi (MUHIM):**
1. **ai-service** (yangi TEZ navbat iste'molchisi `ai_fast_queue` ni ochadi; `confirm_context` endi `created_at` / `snapshot_state` ham qaytaradi) + **order-service** (#649).
2. **notification-service** (bot: ko'rsatilgan ogohlantirishgagina ack, 409/503/400 ishlovi).
3. **api-gateway** — `AI_ACK_CHECKS_ENFORCE=off` (sukut) bilan: darvozalar faqat WARN `ai_ack would_409/would_400/would_503` + `ai_confirm_ack_total` hisoblagichi, buyurtmalar avvalgidek yaratiladi.
4. FE (quyidagi action item'lar) prod'da bo'lgach — `AI_ACK_CHECKS_ENFORCE=on` (faqat api-gateway qayta yaratiladi).

Yangi env: `RABBITMQ_AI_FAST_QUEUE` (sukut `ai_fast_queue`; gateway + ai-service), `AI_FAST_PREFETCH` (ai-service, sukut 32), `AI_ACK_CHECKS_ENFORCE` (gateway, `on`/`off`, sukut `off`).
⚠️ Gateway ai-service'dan OLDIN chiqsa: ai-confirm'ning `confirm_context` so'rovi tez navbatda javobsiz qoladi → `off` rejimda faqat WARN `would_503` (yaratish davom etadi), `on` rejimda 503. Shuning uchun avval ai-service.

- ✏️ `POST /orders/ai-confirm` → `orders[]` ga ixtiyoriy `ack_checks: string[]` (≤10 ta, kod satrlari): operator ko'rib «Baribir yaratish»ni tasdiqlagan bloklovchi kodlar. Ortiqcha / yumshoq kodlar e'tiborsiz.
- ⚠️ Qaysi kod kerakligini server O'ZI biladi — ai-parse paytida saqlangan preview snapshot'idan (`check_codes`); FE yuborgan `checks` ga ishonilmaydi. Snapshot'da bloklovchi kod bo'lsa va u `ack_checks` da yo'q bo'lsa — **butun so'rov 409**, HECH QAYSI buyurtma yaratilmaydi:
  ```json
  { "statusCode": 409, "code": "CHECKS_NOT_ACKNOWLEDGED",
    "message": "AI ogohlantirishlari tasdiqlanmagan: tuman yoki summani tekshirib, «Baribir yaratish»ni bosing",
    "missing": ["district_low_confidence", "price_check"],
    "orders": [{ "index": 0, "missing": ["district_low_confidence"] },
               { "index": 2, "missing": ["price_check"] }] }
  ```
  `missing` — barcha tasdiqlanmagan kodlar (takrorsiz); `orders[].index` — so'rovdagi `orders[]` o'rni (preview `index` emas).
- ⚠️ Idempotent takror (ayni `draft_id` + `ai_item_index` qayta yuborilsa) ham ack darvozasidan O'TADI — `ack_checks` siz takror ham 409 oladi (avval yaratilgan buyurtma natijasi faqat darvozadan keyin qaytadi).
- 🟢 Tahrir istisnosi: operator tegishli maydonni O'ZI o'zgartirgan bo'lsa (server hisoblagan `edited_fields`), tasdiq shart emas — tuman (`district_id`) almashtirilsa `district_low_confidence`, summa (`total_price`) o'zgartirilsa `price_check` talab qilinmaydi. Viloyat / manzil tahriri tuman tekshiruvini olib tashlamaydi.
- ⚠️ `draft_id` va `ai_item_index` endi MAJBURIY (Swagger'da `required`) — bo'lmasa **400** `{ code: "AI_DRAFT_REQUIRED", indexes: number[] }` (so'rovdagi `orders[]` o'rinlari), hech narsa yaratilmaydi.
- ⚠️ `draft_id` shu market uchun ai-service'da topilmasa (soxta yoki saqlanmagan) — **400** `{ code: "AI_DRAFT_NOT_FOUND", indexes: number[] }`.
- ⚠️ YANGI: draft topildi, lekin saqlangan preview'da bunday `ai_item_index` yo'q (masalan 29) — **400** `{ code: "AI_DRAFT_ITEM_NOT_FOUND", indexes: number[] }`. Uchala 400 da ham hech narsa yaratilmaydi; FE matni: «AI natijasi topilmadi — matnni AI bilan qayta tahlil qiling yoki buyurtmani qo'lda yarating».
- ⚠️ Maydon nomi o'zgardi (round-3): 400 xatolarida ro'yxat — `indexes` (avval `orders`). `orders` faqat 409 `CHECKS_NOT_ACKNOWLEDGED` da (`[{ index, missing }]`).
- ⚠️ ai-confirm ai-service ishlab turishini talab qiladi: saqlangan tekshiruvlarni o'qib bo'lmasa (timeout / xato) yoki draft YOSH (< 2 daqiqa) bo'lib, preview snapshot'i hali saqlanmagan bo'lsa — **FAIL-CLOSED 503** `{ code: "AI_CHECKS_UNAVAILABLE", retryable: true, retry_after_seconds: 5 }` + sarlavha `Retry-After: 5`, hech narsa yaratilmaydi; FE `retry_after_seconds` dan keyin qayta yuboradi.
- 🟢 Orqaga moslik (fail-open, audit'da `checks_unverified: true`, WARN log + `ai_confirm_ack_total{outcome="fail_open_*"}`): feature'dan oldingi snapshot (`check_codes` yo'q), retention tozalagan snapshot, yoki snapshot yo'q va draft 2 daqiqadan eski.
- 🟢 Telegram bot: preview'da tekshiruvlar oddiy tilda «⚠️» qatorlari. Bloklovchi bo'lsa «✅ Yaratish» avval «Baribir yaratamanmi?» oynasini ko'rsatadi — unda tasdiqlanadigan HAR buyurtma aniq ro'yxatda («12) ⚠️ ism, telefon» + «⚠️ …» qatorlari, ≤10 ta); ack FAQAT shu ro'yxatdagilarga yuboriladi. Ro'yxat sig'masa «Ha» yo'q — kabinetga yo'naltiradi. 409 da server `missing` bilan oyna qayta; 503 — «birozdan so'ng qayta urinib ko'ring»; 400 `AI_DRAFT_*` — «AI natijasi topilmadi — matnni qayta yuboring yoki kabinetda yarating».

**Frontend action items:**
- 🔧 Kartada `district_low_confidence` yoki `price_check` bo'lsa (va operator tuman / summani o'zgartirmagan bo'lsa) «Yaratish»dan oldin tasdiq oynasi (yoki kartadagi «Tekshirdim» belgisi) ko'rsating va shu buyurtmaning `ack_checks` ga AYNAN o'sha kodlarni yuboring. Faqat operatorga KO'RSATILGAN ogohlantirishni tasdiqlang.
- 🔧 409 `CHECKS_NOT_ACKNOWLEDGED` ni ishlang: `orders[].index` bo'yicha kartalarni belgilang, `missing` kodlari uchun tasdiq so'rang va so'rovni (`ack_checks` bilan) qayta yuboring — so'rovdagi boshqa buyurtmalar ham yaratilmagan.
- 🔧 503 `AI_CHECKS_UNAVAILABLE` — «Qayta urinish» (`retry_after_seconds` / `Retry-After`); 400 `AI_DRAFT_REQUIRED` — FE xatosi (har buyurtmaga `draft_id` + `ai_item_index` yuboring); 400 `AI_DRAFT_NOT_FOUND` / `AI_DRAFT_ITEM_NOT_FOUND` — yuqoridagi matn, `indexes[]` bo'yicha kartalarni belgilang.
- 🔧 400 xatolarida `orders` emas, `indexes` o'qing.

### 2026-11-14 — AI preview: tuman qanday aniqlangani, viloyat taxmini, yumshoq tekshiruvlar (`checks[]`)

Deploy: ai-service + order-service + logistics-service + api-gateway. Migratsiya YO'Q. Yangi maydonlar QO'SHIMCHA; `ready`/`issues` qoidasi o'zgarmadi. ⚠️ Lekin `region_inferred` yo'li ilgari tumansiz (`district_missing`) qoladigan ayrim buyurtmalarni endi tuman bilan qaytaradi (`ready=true`) — bunday buyurtmada `district_low_confidence` bor. Telegram bot `checks[]` ni bu yozuvda o'qimaydi — bot ogohlantirishi va qayta tasdiq alohida PR'da (#658). Prompt versiyasi `2026-11-14.1` (dostavka qoidasi).

- ✏️ `POST /orders/ai-parse` → `data.orders[]` ga:
  - `district_match: { method, ai_text, score } | null` — tuman avto-tanlanganda: `method` = `exact` | `alias` | `address` | `fuzzy` | `llm` (`partial` turida ham bor, lekin hozir chiqmaydi — unga tayanmang); `ai_text` — AI o'qigan tuman matni (≤ 80 belgi, `exact` da ham); `score` 0..1 faqat `fuzzy`/`address`, aks holda `null`. Tuman tanlanmagan bo'lsa `null`.
  - `region_inferred: boolean` — viloyat matnda aytilmagan, AI uni tumandan chiqargan (qisqartmalar — «Sam. vil.», «Sam. Xonobod», «Nam.», «QR», «РК», «Т.обл», «T.sh», «Qashqa», «Qoraqalpoq» — aytilgan hisoblanadi). Faqat shunda logistics qulflangan viloyatdan tashqaridagi ANIQ moslikka o'ta oladi (boshqa holatda «Toshkent shahri Xonobod» — avvalgidek tuman yo'q); boshqa viloyatlarda o'xshash nom bo'lsa («Mirobod»/«Mirzaobod») — avto-tanlov YO'Q, nomzodlar. Viloyat almashtirilganda (tuman topilmay nomzodlar qaytsa ham) `region_given: false`.
  - `checks: AiCheck[]` — YUMSHOQ tekshiruvlar (tasdiqni bloklamaydi):
    - `{ code: 'district_low_confidence' }` — tuman `address`/`fuzzy`/`llm` bilan yoki `region_inferred` sababli viloyat almashtirilib tanlangan (Toshkent shahri ↔ viloyati umumiy hovuzidagi tanlov bu belgini BERMAYDI);
    - `{ code: 'price_check', kind: 'mismatch' | 'too_high', mentions: number[] }` — matndagi summa eslatmalari (so'm, takrorsiz) `total_price` bilan mos emas (faqat bitta buyurtmali matn) yoki summa > 100 mln va matndan kelib chiqmaydi. Qoida: summa = mahsulot + dostavka, oldindan to'lov/zaklad/«click orqali o'tkazdi»/«оплачено» ayirilmaydi; «donasi X» faqat miqdorga ko'paytirilgan holda, «jami X» faqat o'zi; dostavka jami ichida bo'lsa («Jami 170 000 (dostavka 20 000 bilan)», «shundan dostavka», «включая доставку») — jamiga qo'shilmaydi; dostavka tarifi ro'yxati («Toshkent 20 000, viloyatlarga 35 000») — har tarif alohida (yig'indisi emas); ko'p mahsulotda har biri o'z miqdori bilan; «X emas» — X hisobga olinmaydi; telefon raqami summa emas. Narx noaniq bo'lsa (oraliq, «...dan ...gacha», «yoki», summaga yaqin chegirma/aksiya so'zi yoki ikki xil summa bilan, eski/yangi narx) `mismatch` chiqmaydi — shablon pastidagi alohida «Aksiya!» qatori noaniq qilmaydi;
    - `{ code: 'qty_check', item_index }` — miqdor > 10 yoki narxning ming/mln qismiga teng («150 ming» → miqdor 150; dona narxi — «2 ta televizor 2 mln dan» — va matnda aniq aytilgan miqdor — «2 ta» — belgilanmaydi);
    - `{ code: 'duplicate_items', item_indexes }` — bir xil mahsulot qatorlari (birlashtirilmaydi);
    - `{ code: 'phone_is_market' }` — mijoz telefoni market akkauntining raqamlari (asosiy, qo'shimcha, `default_operator_phone`, «muammo» raqami) bilan bir xil; market operatorlarining shaxsiy raqamlari tekshirilmaydi;
    - `{ code: 'same_phone_multi', other_index }` — shu parse'da shu telefon boshqa buyurtmada ham.
- ⚠️ **Noma'lum `code` e'tiborsiz qoldirilsin** — ro'yxat kengayadi.

**Frontend action items:**
- 🔧 Tuman maydoni yonida «AI o'qigan: {ai_text}»; `district_low_confidence` — sariq belgi.
- 🔧 «Viloyat matnda yo'q — AI taxmin qildi» ishorasi: `region_inferred || !region_given` (faqat `!region_given` emas).
- 🔧 `price_check` — summa yonida sariq ogohlantirish (`mentions` bilan: «Matnda: 150 000»); `too_high` — «Summa juda katta».
- 🔧 Qolgan kodlar — tegishli maydon yonida ogohlantirish matni.

### 2026-11-14 — Carrier akkaunt: «Rollback» toggle (sukut o'chiq, kompaniyadan yashirin)

Egasi (2026-11-14): rollback'ni admin akkaunt bo'yicha bitta toggle bilan yoqib/o'chira olsin, sukut — o'chiq (kompaniya bilan endi ishlay boshladik, ishonch paydo bo'lguncha); Swagger va hujjatdan yashirilsin — kompaniyaga hozircha aytilmaydi.
Deploy: api-gateway + integration-service, migratsiya **223** (`integration_schema.carrier_accounts.rollback_enabled`, sukut `false` — mavjud akkauntlar ham).

- ✏️ `PATCH /admin/carriers/:id` (SUPERADMIN, ADMIN): yangi ixtiyoriy maydon `rollback_enabled` (boolean) — yolg'iz yoki `name` / `ip_allowlist` bilan birga. Boolean bo'lmasa — 400. Javob — yangilangan akkaunt (`rollback_enabled` bilan).
- ✏️ Javoblarga `rollback_enabled: boolean` qo'shildi: `GET /admin/carriers` (har element), `POST /admin/carriers` (doim `false`), `PATCH /admin/carriers/:id`, `POST /admin/carriers/:id/rotate-key` (`{ id, api_key, rollback_enabled }`), `POST /admin/carriers/:id/status` (`{ id, is_active, rollback_enabled }`).
- ⚠️ `POST /admin/carriers` `rollback_enabled` ni QABUL QILMAYDI — yuborilsa 400 «rollback_enabled: bunday maydon qabul qilinmaydi». Yangi akkaunt doim o'chiq; yoqish — faqat PATCH.
- 🟢 O'chiq akkaunt `POST /carrier/orders/:id/status {status:"rollback"}` yuborsa — noma'lum status kabi 400 (kompaniyaga rollback borligi aytilmaydi). Yoqiq — avvalgidek ishlaydi. O'zgarish keyingi so'rovdan kuchga kiradi. Har o'zgarish activity-log'da (`CarrierAccount`, eski → yangi qiymat).
- 🟢 Kompaniyaga ko'rinadigan Swagger (`/carrier-docs`) va hujjatlarda rollback endi YO'Q. Ichki qo'llanma: `docs/ops/carrier-rollback.md`.

**Frontend action items:**
- 🔧 Carrier akkauntlar (admin/superadmin): har akkaunt qatori/tafsilotida «Rollback» toggle → `PATCH /admin/carriers/:id { rollback_enabled }`; holat `GET /admin/carriers` dagi `rollback_enabled` dan. Yaratish formasiga maydon QO'SHILMASIN.
- 🔧 Yoqishdan oldin tasdiq oynasi tavsiya etiladi: «Kompaniya o'zi yuborgan sotildi/bekor natijasini qaytara oladi».

### 2026-11-12 — Market «Qo'shimcha raqam»: yoqilsa chekdagi «Muammo bo'lsa» joyida shu raqam

Dilshod: «marketlarning detailida toggle bo'lishi kerak "qo'shimcha raqam" degan; o'chiq bo'lsa default hozirgi telefon raqam ketsin, yoqilsa input chiqib telefon raqam to'ldirilsin va shu raqam chekda "Muammo bo'lsa" degan joyda ketsin».
Deploy: api-gateway + identity-service + order-service + logistics-service, migratsiya **220** (`identity_schema.admins.problem_phone_enabled`, `problem_phone`).

- ✏️ `PATCH /admin/markets/:id` (SUPERADMIN, ADMIN): yangi maydonlar `problem_phone_enabled` (boolean) va `problem_phone` (`+998XXXXXXXXX`; `null` / `''` — o'chirish). Yoqishda raqam majburiy (shu so'rovda yoki avval saqlangan) — aks holda 400; noto'g'ri raqam — 400; market o'zi — 403. O'chirilganda raqam saqlanib qoladi.
- ✏️ `GET /users/:id` (market) va `PATCH` javobi: `problem_phone_enabled`, `problem_phone`.
- ✏️ Buyurtma javoblaridagi `problem_contacts` (chekdagi «Muammo bo'lsa»): market sozlamasi yoqiq bo'lsa — `[{ name: <market nomi>, phone: <problem_phone>, source: 'market' }]` (viloyat logisti / umumiy raqam O'RNIGA). O'chiq — avvalgidek. Barcha yo'llar: `GET /orders`, `/orders/:id`, pochta tafsiloti va skani, filial jo'natmalari, printer (`/printer/*`). Sozlama o'zgarsa yangi chek darhol yangi raqamni oladi.
- 🟢 `ProblemContact.source` ga `market` qo'shildi.

**Frontend action items:**
- 🔧 Market tafsiloti (admin/superadmin): «Qo'shimcha raqam» toggle; yoqilganda telefon input + saqlash; o'chirilsa `problem_phone_enabled: false`.

### 2026-11-12 — «Yo'lda» buyurtmani ham sotish / qisman sotish / bekor qilish mumkin: avval avtomatik qabul, tracking'da «Kutilmoqda» → «Sotildi / Bekor qilindi»

Dilshod: «buyurtmaning statusi yo'lda bo'lsa ham sotishni yoki bekor qilishni bossa sotilib yoki bekor qilinib tracking da auto kutilmoqda bo'lsin va srazi sotildi yoki bekor qilindi ham yozilsin».
Deploy: faqat api-gateway, migratsiya yo'q.

- ✏️ `POST /orders/sell/:id`, `/orders/partly-sell/:id`, `/orders/cancel/:id` (COURIER, MANAGER): buyurtma `on the road` yoki `waiting_customer` bo'lsa gateway avval skan-qabul qiladi (`PATCH /post/receive/:postId {order_ids:[id], scan:true}` bilan AYNI: ruxsat, pochta holati, jurnal), keyin amalni bajaradi. Tracking'da ikki yozuv: «Yo'lda → Kutilmoqda» (pochtani qabul qildi) va «Kutilmoqda → Sotildi / Bekor qilindi».
- Kuryer — faqat o'z pochtasidagi buyurtma; menejer — faqat filial o'tkazma pochtasidagi buyurtma («Pochtadan qabul»). Boshqa holatda qabul qilinmaydi, javob avvalgidek (400 «kutilmoqda holatida emas»).
- Qabul xatosi (403 boshqa filial, 409 `post_receive_busy`, 400) — amal bajarilmaydi, o'sha xato qaytadi; buyurtma qabul ro'yxatiga tushmasa — 400 `reason: auto_receive_failed`.
- 🟢 Qabul o'tib amal rad etilsa (masalan isbot yo'q) — buyurtma «Kutilmoqda»da qoladi; qayta bosish amalni bajaradi. Takroriy so'rov (`Idempotency-Key`) — buyurtma endi «yo'lda» emas, qabul qayta so'ralmaydi.

**Frontend action items:**
- 🔧 «Yo'lda» buyurtma qatorida (kuryer ro'yxati, skaner natijasi) «Qabul qilish» bilan birga «Sotish» va «Bekor qilish» ham ko'rinsin.

### 2026-11-12 — «Qabul punkti» va «Aralash» filial menejeri market yaratadi va o'zi yaratgan marketlarni «Foydalanuvchilar»da ko'radi

Dilshod: «Qabul va aralash managerlar market yarata olsin va o'zi yaratgan marketlarni foydalanuvchilar ro'yxatida ko'rib tursin».
Deploy: api-gateway + identity-service, migratsiya yo'q.

- ✏️ `POST /markets` (MANAGER): filial turi `PICKUP` yoki `HYBRID` bo'lsa ruxsat (ilgari faqat `HYBRID`); boshqa tur / biriktirilmagan — 403 «Faqat «Qabul punkti» yoki «Aralash» filial menejeri market yarata oladi».
- ✏️ `GET /users` (MANAGER): ro'yxatga menejer O'ZI yaratgan marketlar ham qo'shildi (`role=market` tabida ham, `countsByRole.market` / `totalMarket` shu doirada). Boshqalar yaratgan marketlar chiqmaydi.
- ✏️ `GET /users/:id` (MANAGER): o'zi yaratgan market ochiladi (filial turi va a'zoligi tekshirilmaydi). Tahrirlash (`PATCH /users/:id`) o'zgarmagan — menejerga 403.
- 🔧 FE: «Market qo'shish» tugmasi `PICKUP` filial menejeriga ham; «Foydalanuvchilar» → «Market» tabi menejerga ko'rinadi.

### 2026-11-12 — «Marketga o'tkazma»da ham chek: «chek talab qilish» sozlamasi «O'tkazma» va «Marketga o'tkazma»ga bir xil ta'sir qiladi

Deploy: api-gateway + finance-service (migratsiya yo'q). Superadmin/admin'ning HQ'ga qabuli — kuryer sahifasi (`POST /finance/cashbox/payment/courier`) va filial sahifasi (`POST /finance/cashbox/payment/branch-to-main`).

- ✏️ `payment_method: click_to_market` («Marketga o'tkazma») endi `click` («O'tkazma») bilan bir xil chek qoidasida: `GET /finance/receipt-settings` → `hq_transfer.photo_required` **yoqiq** — `receipt_id` MAJBURIY (yo'q → 400 `RECEIPT_REQUIRED`, pul ko'chmaydi); **o'chiq** — so'ralmaydi. Chek turi — kuryer sahifasida `courier_to_hq`, filial sahifasida `branch_to_hq` (avvalgidek). Ilgari `click_to_market` + `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE` edi — endi chek bog'lanadi, javobda `data.receipt: { id, ai_status }` (takroriy so'rovda — asl chek).
- 🟢 Naqd — o'zgarmagan (chek yo'q, `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE`). Menejerning kuryerdan qabuli — chek yo'q (avvalgidek). Qo'lda chiqim (`manual_expense`) — faqat `click` (o'zgarmagan).
- 🟢 «Chek yo'q» filtri (`receipt_status=none`) va xulosa: cheksiz «Marketga o'tkazma» (MAIN INCOME oyog'i) ham sanaladi — eski cheksiz yozuvlar ham. AI `card_mismatch` «Marketga o'tkazma»da tekshirilmaydi (pul market kartasiga ketgan).

**Frontend action items:**
- 🔧 Kuryer va filial sahifasidagi qabul formasida chek maydoni «O'tkazma» va «Marketga o'tkazma» ikkalasida ham ko'rinsin (sozlama yoqiq bo'lsa majburiy), `receipt_id` yuborilsin. Sozlamalar sahifasidagi `hq_transfer` izohi ikkala usulni aytsin.

### 2026-11-12 — Qo'shimcha xarajat alohida tranzaksiya: buyurtma darhol sotiladi / bekor qilinadi, xarajat market tasdig'ini kutadi (SPEC v2)

Deploy: order-service + finance-service (gateway DTO o'zgarmagan — `openapi.json` qayta yaratilmadi). **Migratsiya `1716000000219`** (`order_extra_cost_approval`: `mode` (`'replay'` sukut), `items` jsonb, `deferred_snapshot` jsonb; `order_settlement`: `kind` (`'sale'` sukut), `extra_cost_approval_id`; buyurtmaga bitta `order_settlement` cheklovi endi faqat `kind='sale'` uchun). Eski qatorlar o'zgarmaydi.

Qachon: kuryer yoki menejer (HQ menejeri ham) sotadi / qisman sotadi / bekor qiladi, qo'shimcha xarajat > 0, market «tasdiq talab qilinadi» yoqilgan. Hamkor (partner) buyurtmasi, admin/superadmin so'rovi — avvalgidek 202 / `approval_required` (replay).

- ⚠️ `POST /orders/sell/:id`, `/orders/partly-sell/:id`, `/orders/cancel/:id` (yuqoridagi holatda) — **202 emas**: amal darhol bajariladi (200), holat SOLD / PAID / PARTLY_PAID / CANCELLED; xarajat hozircha 0 (kassa, `extra_cost`, `to_be_paid` xarajatsiz). Javob `data` ga `extra_cost_request` qo'shiladi: `{ id, status: 'pending', mode: 'deferred', action, amount, items: [{ order_item_id, product_id, product_name, quantity, sold_quantity?, returned_quantity? }], auto_approve_at, created_at, decided_at, reject_reason, reject_reason_label, immediate, auto_approved }`. «To'langan summa» (X) chegarasi baribir so'ralgan xarajat bilan: X ≤ narx − tarif − xarajat (oshsa 400).
- 🆕 Har buyurtma javobida (ro'yxatlar, `GET /orders/:id`, QR, skaner — `enrichOrders` ishlatadigan hamma joy) `extra_cost_request` — buyurtmaning OXIRGI so'rovi (har qanday holat / rejim, yuqoridagi shakl) yoki `null`. Holatlar: `pending` · `approved` · `rejected` · `void` · `reversed`. Logist ko'rinishida (narx maydonlari yashirin) bu maydon ham yo'q.
- ✏️ `pending_extra_cost_approval` endi **faqat eski (replay) so'rov** uchun, «kutilmoqda» buyurtmada — sotilgan buyurtmada «amal bajarilmagan» chiqmaydi.
- ✏️ `GET /orders/extra-cost-approvals` va `GET /orders/extra-costs` qatorlari, approve / reject javobidagi `approval` — `mode` (`'deferred'` | `'replay'`) va `items` (tovar nomlari bilan; eski qatorlarda buyurtma tovarlaridan, qisman sotuvda sotilgan tovarlar).
- ✏️ `POST /orders/extra-cost-approvals/:id/approve` — kechiktirilgan so'rovda `data.operation = { mode: 'deferred', order_id, extra_cost, status, overage }` (buyurtma qayta bajarilmaydi, xarajat alohida yoziladi: market kassasi −E, kuryer/filial kassasi −E). Ikkinchi marta — 409. Market allaqachon to'langan bo'lsa buyurtma PAID bo'ladi, ortig'i keyingi buyurtmalarga hisoblanadi. Reject — pul ko'chmaydi.
- ✏️ Orqaga qaytarish (rollback): kutilayotgan so'rov `void`; tasdiqlangani qaytariladi (`reversed`). Xarajat HQ → market to'lovida ishlatilgan bo'lsa ham rollback o'tadi (marketga E qarz qaytadi, keyingi to'lov yopadi). Kuryer C − E topshirgan bo'lsa superadmin qaytara oladi. **400** faqat shu hollarda: «Qo'shimcha xarajat krediti boshqa buyurtma hisob-kitobida ishlatilgan — hozir rollback mumkin emas (…). Kuryer bu buyurtma pulini ham topshirgach, uni superadmin qaytara oladi»; «… Buxgalteriya tuzatishi kerak»; «Rollback holati o'zgargan (…) — qayta urinib ko'ring». Xabarni o'zgartirmasdan ko'rsating.
- ✏️ Kuryerni o'tkazish / o'chirish tekshiruvi: kuryerning kutilayotgan kechiktirilgan so'rovlari buyurtma holatidan qat'i nazar `pending_extra_cost_approvals` da sanaladi.
- 🟢 Telegram / kabinet xabarlari: kechiktirilgan so'rovda «buyurtma allaqachon sotilgan / bekor qilingan», tovarlar ro'yxati; tasdiq / rad xabarlarida ham tovarlar. Eski (replay) matnlar o'zgarmagan.

**Frontend action items:**
- 🔧 Sell / partly-sell / cancel javobida `data.extra_cost_request.status === 'pending' && mode === 'deferred'` → amal BAJARILDI: dialog yopilsin, muvaffaqiyat + «X so'm qo'shimcha xarajat market tasdig'ini kutmoqda». 202 / `approval_required` ishlovi eski (replay) uchun qolsin.
- 🔧 Dialog ogohlantirishi (tasdiq talab qilinadi va xarajat > 0): «Buyurtma darhol sotiladi (bekor qilinadi). Qo'shimcha xarajat alohida — market tasdig'ini kutadi. Naqdni to'liq topshiring: tasdiqlansa, xarajat keyingi topshirishda hisobga olinadi.» (uz/ru/en).
- 🔧 `extra_cost_request` belgisi holat yonida (kuryer, menejer/admin, market ro'yxatlari, skaner, buyurtma tafsiloti): `pending` → «Xarajat kutilmoqda · 20 000», `approved` → «Xarajat tasdiqlangan · 20 000», `rejected` → «Xarajat rad etildi». Kechiktirilgan so'rov uchun 30 soniyalik polling kerak emas.
- 🔧 Buyurtma tafsiloti: «Qo'shimcha xarajat» qatori (summa, holat, qaysi tovarlar uchun, rad sababi).

### 2026-11-11 — Smenalar sana filtri Toshkent kuni bo'yicha + AI yordamchi raqamlari hisobotlar bilan bir xil (F7PWp6cK, BE-D)

Deploy: finance-service + api-gateway + ai-service. Migratsiya yo'q. `openapi.json` yangilandi (faqat `GET /finance/shift` va `GET /export/shifts.xlsx` tavsiflari).

- ✏️ `GET /finance/shift` (Smenalar sahifasi) — `from_date` / `to_date` = `YYYY-MM-DD` endi **Toshkent kalendar kuni, ikki chet ham kiradi** (smena **ochilgan** vaqti `opened_at` bo'yicha: `from` 00:00:00.000 … `to` 23:59:59.999, +05:00) — boshqa moliya ro'yxatlari (`GET /finance/history`, Balans) bilan bir xil qoida. Ilgari `YYYY-MM-DD` UTC yarim tuni (= Toshkent **05:00**) deb o'qilardi: oyna `[from 05:00, to 05:00)` bo'lib, `to` kuni amalda tushib qolar, `from_date=to_date` (bitta kun) **~0 smena** qaytarar, `from` kunining 00:00–05:00 smenalari ham ko'rinmasdi. To'liq ISO vaqt (`2026-03-01T00:00:00Z`) — avvalgidek **aniq lahza**, o'zgarishsiz; yaroqsiz qiymat — avvalgidek 400. `GET /export/shifts.xlsx` ham AYNI qoida.
- 🟢 [ai] — Yordamchi tool natijalari o'zgardi (faqat model ko'radi; SSE `tool_result` / `done.sources` va `GET /ai/assistant/conversations/:id` shakli **o'zgarmagan** — FE tool payloadini o'qimaydi): kassa tarixi va xarajatlar jami endi SQL agregatdan (1000 qator chegarasiz, aniq), xarajatlar kategoriyasi faqat qo'lda kiritilgan xarajatlar bo'yicha (market to'lovi, ish haqi va h.k. alohida — manba turi bo'yicha), kuryer/market/filial balanslari musbat va manfiy alohida ro'yxatlarda, marketlar uchun sof (imzoli) va «berilishi kerak» (faqat musbat) jami alohida, «Buyurtmalar oqimi» reytingida market/filial nomi, `get_shift_summaries` — yuqoridagi smena sana tuzatishi va `close_reason='auto'` bo'yicha avto-yopilganlar soni. Yordamchi davri ko'pi bilan 366 kalendar kun (ikki chet ham). Kunlik limit 100 savol — ega tasdiqlagan (T2 TZ).

**Frontend action items:**
- 🔧 Smenalar sahifasi: `from_date`/`to_date` ni `YYYY-MM-DD` ko'rinishida yuborish yetarli — tanlangan kunlar to'liq kiradi. Agar `to_date` ga +1 kun qo'shish, ISO chegaralarni qo'lda hisoblash (`T00:00:00+05:00` / `T23:59:59`) yoki shunga o'xshash aylanib o'tish yozilgan bo'lsa — **olib tashlang** (endi +1 kun qo'shilsa ortiqcha kun kiradi). ISO yuborayotgan bo'lsangiz — o'zgarish shart emas.
- 🟢 AI yordamchi oynasi — o'zgarish shart emas.

### 2026-11-11 — Avto-yopilgan ASOSIY kassa smenasiga 24 soat ichida karta rasmini keyin yuklash (BE-B)

Ega qarori (2026-11-10): «24 soat ichida keyin yuklash». ASOSIY kassa smenasi jadval bo'yicha AVTOMATIK yopilsa
(`close_reason: 'auto'`), kassir karta qoldig'i skrinshotlarini yuklay olmagan — superadmin / admin ularni `closed_at`
dan keyin 24 soat ichida yuklaydi. Deploy: finance-service + api-gateway. **Migratsiya YO'Q** (hammasi mavjud
ustunlar va smenaning `close_reason` belgisidan hisoblanadi). `openapi.json` yangilandi.

- [2026-11-10] 🆕 [gateway, finance] — **`POST /finance/shift/:shift_id/accounts/:card_id/late-photo`** (superadmin,
  admin; menejer / registrator va boshqalar — 403). Multipart — `POST /finance/shift/account-photo` bilan bir xil
  yuklash: `photo` (jpeg / png / webp, ≤ 5 MB, EXIF tozalanadi), `entered_balance` (MAJBURIY, son ≥ 0), `comment?`
  (≤ 1000). Tekshiruv tartibi va xatolar (`code` javob konvertida — matnni emas, kodni tekshiring):

  | Holat | HTTP | `code` | `message` |
  |---|---|---|---|
  | smena topilmadi | 404 | — | `Smena topilmadi` |
  | ASOSIY kassa smenasi emas (filial) | 400 | `SHIFT_LATE_PHOTO_MAIN_ONLY` | `Rasmni keyin yuklash faqat asosiy kassa smenasi uchun` |
  | smena ochiq yoki qo'lda yopilgan | 409 | `SHIFT_LATE_PHOTO_NOT_AUTO_CLOSED` | `Rasmni keyin yuklash faqat avtomatik yopilgan smena uchun` |
  | `closed_at` + 24 soat o'tgan | 409 | `SHIFT_LATE_PHOTO_EXPIRED` (+ `deadline`, ISO) | `Rasmni keyin yuklash muddati tugagan (smena yopilganidan 24 soat o'tdi)` |
  | smenada bu karta qatori yo'q | 404 | `SHIFT_LATE_PHOTO_CARD_NOT_IN_SHIFT` | `Bu karta shu smena hisobotida yo'q` |
  | farq bor, izoh yo'q | 400 | — | `«Humo»: farq bor yoki AI natijasi mos emas — izoh majburiy` |

  Validatsiya (`entered_balance` yo'q / bo'sh / manfiy / son emas, `comment` > 1000, ID raqam emas, rasm yo'q /
  turi noto'g'ri, ortiqcha maydon) — 400, fayl yuklanmaydi. Rad etilsa yuklangan fayl o'chiriladi. Natija (bitta
  tranzaksiya, qator qulfi; PUL HARAKATI YO'Q): rasm saqlanadi, `difference = entered_balance − expected_balance`
  (`expected_balance` — avto-yopish paytidagi SNAPSHOT, joriy balansdan qayta hisoblanmaydi; farq aniq 0 bo'lmasa izoh
  majburiy — yopishdagi qoida), qator tasdiqlanadi (`confirmed_at` = hozir, `confirmed_by` = yuklovchi), AI yoqilgan
  kartada (`shift.ai_check.enabled` + karta `ai_check_enabled`) `ai_status: 'pending'`, aks holda `'disabled'`. 24
  soat ichida qayta yuklash mumkin — oxirgisi yutadi (oldingi KEYIN yuklangan rasm o'chiriladi, uning kechikkan AI
  natijasi e'tiborsiz; izoh berilmasa faqat avvalgi KEYIN yuklash izohi qoladi). Kassirning yopishdan oldingi
  qoralama izohi farq ≠ 0 dagi izoh talabini qoplamaydi va almashtiriladi (activity-log `old_value.comment` da
  qoladi). Kassirning smena yopilishidan OLDINGI qoralama rasmi
  (`late_uploaded: false`, `photo_status: 'uploaded'`) almashtirilsa ham fayli **o'chirilmaydi** — dalil sifatida
  saqlanadi, eski kaliti va AI qiymatlari activity-log `old_value` da qoladi; qatorda yangi rasm ko'rinadi. Javob **201**:
  ```ts
  { statusCode: 201, message: 'Shift account late photo uploaded',
    data: AccountRow }  // `GET /finance/shift/:id/report` → `accounts[]` qatori bilan AYNAN bir xil shakl
  ```
- [2026-11-10] ✏️ [gateway, finance] — **`GET /finance/shift/:id/report` → `accounts[]`** (shuningdek
  `POST /finance/shift/account-photo` javobidagi `data.check`) har qatorga yangi HISOBLANGAN maydonlar (DB'da yo'q):
  ```ts
  photo_status: 'not_required' | 'uploaded' | 'pending' | 'missing';
  late_upload_deadline: string | null; // ISO: avto-yopilgan ASOSIY smenada closed_at + 24 soat, aks holda null
  late_uploaded: boolean;              // rasm smena yopilgandan KEYIN yuklangan
  can_upload_late: boolean;            // avto-yopilgan ASOSIY smena && hozir ≤ muddat && so'rovchi superadmin / admin
  ```
  `photo_status`: `uploaded` — rasm bor; `pending` — rasm talab qilingan (`photo_required_snap`), yo'q va hali
  yuklash mumkin (ochiq smena qoralamasi yoki avto-yopilgan ASOSIY smenaning 24 soatlik oynasi); `missing` — talab
  qilingan, yo'q, oyna yopiq yoki yo'q (qo'lda yopilgan / filial smenasi); `not_required` — talab qilinmagan.
  `can_upload_late` finance'da faqat qoida, rolni gateway qo'shadi (chek `can_reanalyze` kabi) — menejer /
  registratorga doim `false`. Keyin yuklangan qatorda `confirmed_by` — yuklagan superadmin / admin ID si. Smena
  davomida arxivlangan, lekin kassir qoralamasi bor karta ham hisobotda qoladi: avto-yopishda uning
  `expected_balance` i kartaning yopish paytidagi saqlangan qoldig'i (`balance`) bilan qayta yoziladi (0 faqat
  o'chirilgan karta uchun), `ai_status: 'not_required'`.
- [2026-11-10] ✏️ [finance] — **Realtime `finance.shift.account_checked`** keyin yuklashda va shu rasmning AI
  natijasida ham chiqadi, payload'da qo'shimcha **`late: true`** (summasiz): `{ shift_id, cashbox_user_id,
  cashbox_type, branch_id, card_id, ai_status, checked_at, late: true }`. Nishonlar avvalgidek: ASOSIY smena —
  superadmin / admin / registrator; smenani ochgan xodim faqat smenada `opened_by` bo'lsa qo'shiladi — «Kun
  tartibi» bo'yicha tizim avtomatik ochgan smenada (`opened_by: null`) faqat rollar. Oddiy (ochiq smena) yuklashda
  `late` maydoni yo'q.
- [2026-11-10] 🟢 [finance] — Activity-log: **`finance.shift_late_photo_uploaded`** («Karta qoldig'i rasmi keyin
  yuklandi (avto-yopilgan smena)»), metadata `{ shift_id, card_id, entered, expected, difference, closed_at, deadline,
  replaced_photo, replaced_photo_key, kept_pre_close_photo }`; `old_value` da almashtirilgan rasm kaliti, izoh va AI
  qiymatlari (`ai_read_balance`, `ai_last4_detected`, …; `ai_raw` emas). Smena hisoboti (Telegram / PDF) avtomatik qayta yuborilmaydi — kerak bo'lsa superadmin
  `POST /finance/shift/:id/report/resend`.

Frontend action items:
- 🔧 Smena hisoboti (avto-yopilgan ASOSIY smena, sariq banner): har karta qatorida `photo_status` belgisi —
  `pending` «Rasm kutilmoqda — HH:MM gacha» (`late_upload_deadline`), `missing` «Rasm yuklanmagan», `uploaded` (+
  `late_uploaded` — «Keyin yuklandi»). `can_upload_late: true` bo'lsa (faqat superadmin / admin) «Rasm yuklash»
  tugmasi → modal: rasm, qoldiq (majburiy), izoh (kiritilgan ≠ `expected_balance` bo'lsa majburiy) →
  `POST /finance/shift/:shift_id/accounts/:card_id/late-photo`. Xatoda `code` ga qarang: `SHIFT_LATE_PHOTO_EXPIRED` /
  `SHIFT_LATE_PHOTO_NOT_AUTO_CLOSED` — tugmani yashiring va hisobotni qayta o'qing; boshqa 400 matnini to'g'ridan-to'g'ri
  ko'rsating.
- 🔧 Realtime `finance.shift.account_checked` (`late: true` bilan ham) — ochiq hisobot sahifasi
  `GET /finance/shift/:id/report` ni qayta o'qisin (AI natijasi keyin, shu hodisa bilan keladi).
- 🟢 Menejer / registrator: tugma ko'rinmaydi (`can_upload_late: false`), holat va muddat ko'rinadi.

### 2026-11-11 — Filialdan «Marketga o'tkazma»: filial pulni HQ'ga bermay marketga o'tkazgan (superadmin/admin)

Deploy: api-gateway + finance-service (migratsiya yo'q). `openapi.json` yangilandi (`market_id`).

- ✏️ `POST /finance/cashbox/payment/branch-to-main` — `payment_method: 'click_to_market'` + `market_id` (raqamli satr). Market yo'q → 400; `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE`; `card_id` / `branch_card_id` → 400; `market_id` naqd / o'tkazma bilan → 400. Idempotency-Key — avvalgidek. Javob: `{ branch_cashbox, main_cashbox, market_cashbox, transfer_id }`, takroriy → `data.idempotent: true`.
- 🟢 Pul: filial kassasi (karta bo'lagi) −X, asosiy kassa +X/−X (sof 0, tarixda iz), market kassasi −X (HQ'ning marketga qarzi kamayadi). Filial «Kassa qarzga ishlaydi» o'chiq bo'lsa karta bo'lagi yetmasa 400 «Karta hisobida yetarli mablag' yo'q». Filial va asosiy kassada smena ochiq bo'lishi kerak (filial → HQ dagidek).
- 🟢 Tarix qatori: `source_type = 'branch_to_main'`, `payment_method = 'click_to_market'` (filial va asosiy kassada), market kassasida `market_payment`. T6 tuzatish bu o'tkazmani qaytarmaydi (409 `unsupported_type`).
- 🟢 Menejerning kuryer `click_to_market` backend yo'li o'zgarmagan.

**Frontend (bajarildi, Elchi-Frontend `dilshodbek`):**
- Filial (`type=branch`) kassa sahifasida superadmin/admin uchun «Marketga o'tkazma»: market majburiy, tasdiq oynasida market nomi, chek va karta maydoni yo'q.
- Kuryer kassasida «Marketga o'tkazma» faqat superadmin/admin uchun; menejer o'z kuryeridan qabul qilganda faqat «Naqd» va «O'tkazma».
- Tarixda `branch_to_main` + `click_to_market` → «Filialdan marketga o'tkazma» (uz/ru/en).

### 2026-11-11 — Filial kassasi qarzga ishlaydi: HQ filialdan qarzidan ortiq qabul qiladi

Deploy: branch-service + finance-service + api-gateway. **Migratsiya `1716000000217`** (`branch_schema.branches.cashbox_debt_enabled boolean NOT NULL DEFAULT false` — hamma filial o'chiq, backfill yo'q).

- 🆕 `PATCH /branches/:id` — `cashbox_debt_enabled: boolean` (faqat superadmin/admin; boshqa rol 403, boolean emas 400, HQ filialda `true` — 400). `GET /branches/:id` va `GET /branches` javobida ham bor (sukut `false`).
- ✏️ `POST /finance/cashbox/payment/branch-to-main` — filialda yoqilgan bo'lsa HQ filial kassasidagidan **ortiq** summani qabul qiladi (masalan qarz 4 500 000, qabul 5 000 000): filial kassasi (naqd yoki karta tanlanmagan/Asosiy karta) manfiyga tushadi, ortig'i daftarda `branch_to_hq` qoldig'i — HQ filialga qarzdor; keyingi sotuvlar uni o'zi yopadi. Nomli karta baribir qat'iy (kartadagidan ortiq — 400). O'chiq bo'lsa — avvalgidek **400** «Naqd kassada yetarli mablag' yo'q» / «Karta hisobida yetarli mablag' yo'q».
- ✏️ Kassa qoldig'i qoidasi: manfiy kassaga **kirim** endi rad etilmaydi (ilgari natija hali manfiy bo'lsa 400 «Naqd kassada yetarli mablag' yo'q» edi) — menejer manfiy filial kassasiga kuryer pulini qabul qila oladi. Chiqim avvalgidek qat'iy.
- 🆕 `hq_qarzi` (HQ'ning filialga qarzi, ≥ 0): `GET /branches` har filial qatorida, `GET /managers` (menejer qatorida), `GET /finance/cashbox/manager/settlement`, `GET /finance/cashbox/manager/payable-to-hq`, `GET /finance/cashbox/all-info` (menejer) va SA/admin filial kassasi ko'rinishi (`toBranchSettlementFields`). `berilishi_kerak` avvalgidek 0 dan pastga tushmaydi.

**Frontend action items:**
- 🔧 Filial tafsiloti (superadmin/admin): «Kassa qarzga ishlaydi» kaliti → `PATCH /branches/:id { cashbox_debt_enabled }`.
- 🔧 HQ «Pul qabul qilish» (filialdan): yoqilgan filialda summa kassadagi bilan cheklanmasin; `hq_qarzi > 0` bo'lsa «HQ qarzi: N» ko'rsatilsin.
- 🔧 Menejer kassasi: `hq_qarzi > 0` bo'lsa «HQ'dan olinishi kerak: N».

### 2026-11-11 — Menejer: «Marketga to'lov» o'z filial kassasidan va «Marketga o'tkazma» (audit M4)

Deploy: finance-service + api-gateway. **Migratsiya yo'q.** Frontend `712257b2` kutgan kontrakt.

- 🆕 `POST /finance/cashbox/payment/market` endi **menejerga ham** ochiq. Body o'zgarmagan: `{ market_id, amount, payment_method, card_id?, payment_date?, comment? }` + `Idempotency-Key`. Menejer — pul **o'z filial kassasidan** chiqadi (filial JWT / branch-service'dan aniqlanadi, so'rovda berilmaydi; filial topilmasa 403). Superadmin/admin — avvalgidek HQ asosiy kassasidan.
  - Filial kassasida yetarli naqd / karta bo'lishi shart: yetmasa **400** («Naqd kassada yetarli mablag' yo'q» / «Karta hisobida yetarli mablag' yo'q»), HQ kassasiga tegilmaydi. Marketga qarzdan oshsa — 400 (avvalgidek).
  - `card_id` — **filial kassasining** kartasi (boshqa kassa kartasi 403, faqat `click`).
  - Filial smenasi — `FINANCE_REQUIRE_OPEN_SHIFT=all` da shart (`BRANCH_SHIFT_REQUIRED`).
  - «HQ ga berilishi kerak» filial kassasidagi pul bilan birga X ga kamayadi.
- ✏️ `POST /finance/cashbox/payment/courier` `payment_method: "click_to_market"` + `market_id` — menejer uchun endi **403 emas**. Filial kassasiga +X va darhol −X (sof 0), kuryer qarzi −X, marketga qarz −X. «Kuryerlardan olinishi kerak» va «HQ ga berilishi kerak» ikkalasi X ga kamayadi — soxta filial qarzi qolmaydi.
- ⚠️ Bu ikki yangi shakl (filial orqali marketga o'tkazma, filialdan marketga to'lov) **tuzatib / qaytarib bo'lmaydi** (T6): tarix qatorida `correctable.allowed: false`, `reason: "unsupported_type"`.

**Frontend action items:**
- 🟢 Kontrakt FE kutganidek — o'zgarish shart emas.
- 🔧 Menejer sahifasida «Marketga to'lov» kartalari ro'yxati — filial kassasining kartalari (`GET /finance/cashbox/cards`, menejerga o'z filiali).

### 2026-11-11 — «Kun tartibi» backend: har kungi yaratish / qabul chegaralari, smenani avtomatik ochish, kechikish xabari

Frontend `bahodir` («Kun tartibi» tabi, `9f44a6b0` / `eae05d7d`) kutgan kontrakt. Deploy: order-service, finance-service, api-gateway, integration-service (`libs/common` o'zgargan — hammasi). **Migratsiya `1716000000216`** (finance `shifts`).

**Buyurtma chegaralari** (`GET|PATCH /orders/intake-settings`):
- ⚠️ `cutoff_time` (buyurtma YARATISH chegarasi) endi **DOIMIY — har ish kuni takrorlanadi**, superadmin boshqa vaqtga o'zgartirmaguncha yoki `null` bilan olib tashlamaguncha (ega 2026-11-11). Avval faqat joriy ish kuni uchun edi. Eski (2026-11-09) qiymat ham har kungi bo'lib o'qiladi.
- 🆕 `receive_cutoff_time` — yaratilgan buyurtmalarni QABUL QILISH chegarasi (doimiy). GET'da **har doim** `receive_cutoff_time` (`null` — cheklovsiz), `receive_is_open`, `receive_closes_at`, `receive_reopens_at` (`is_open` / `closes_at` / `reopens_at` bilan bir xil ma'noda) — FE `receiveSupported` shu kalit bo'yicha.
- 🆕 Qabul yopiq: `POST /orders/receive` va `POST /orders/external/receive-by-scan` → **409** `{ code: "ORDER_RECEIVE_CLOSED", message, reopens_at, receive_cutoff_time }`. `POST /orders/external/receive` — bu tashqi import (buyurtma YARATADI), unga faqat yaratish chegarasi (`ORDER_INTAKE_CLOSED`) amal qiladi.
- ✏️ `PATCH` bir nechta maydonni birga oladi: `{ cutoff_time?, receive_cutoff_time?, day_change_time? }`; bittasi noto'g'ri bo'lsa hech biri yozilmaydi (400); o'zgarmagan qiymat yozilmaydi va jurnalga tushmaydi. Activity log: `order.intake_cutoff_changed`, `order.receive_cutoff_changed`, `order.day_change_time_changed`.

**Smena jadvali** (`GET|PATCH /finance/shift/settings`):
- 🆕 `auto_open: { enabled, times[], scope }` (sukut `false`, `['09:00']`, `main`; qoidalar `auto_close` bilan bir xil — 1–12 vaqt, `main | main+branches`). Slot kelganda qamrovdagi kassada OCHIQ smena bo'lmasa tizim o'zi ochadi: `opened_by: null`, **`opened_by_system: true`** (smena qatorlarida yangi maydon), ochilish qoldig'i — kassaning jonli qoldig'i. Ochiq smena bor — hech narsa. Tizim smenasini kassir odatdagidek yopadi (`POST /finance/shift/close`).
- 🆕 `late_alert: { enabled, grace_min, channels: { telegram, in_app } }` (sukut `false`, `15`, faqat `in_app`): ochish vaqtidan (`auto_open.times`) `grace_min` o'tib kassada smena ochilmagan, yoki yopish vaqtidan (`auto_close.times`) keyin smena hali ochiq — **superadminlarga** «Smena vaqtida ochilmadi / yopilmadi» (bildirishnoma turi `finance.shift_late`). Vaqtlar jadvalnikidan olinadi — avtomatika o'chiq bo'lsa ham. Tizimning avtomatik ochishi / yopishi xato bilan tugasa — darhol, sababi bilan. Kassa / smena × slot uchun bir marta.
- 🆕 Tekshiruvlar (400): ochish va yopish ro'yxatida bir xil vaqt → `code: "SHIFT_SCHEDULE_CONFLICT"`, `times: "09:00, 23:00"`; `auto_open.enabled` + vaqtsiz; `late_alert.enabled` + kanalsiz; `grace_min` 0–180.
- 🆕 Realtime `finance.shift.auto_opened` — payload `{ shift_id, cashbox_user_id, cashbox_type, branch_id, status: 'open', open_reason: 'auto', opened_at }`; nishon — `finance.shift.auto_closed` bilan bir xil (MAIN: superadmin/admin/registrator; filial: o'sha filial menejerlari).
- Activity log: `finance.shift_auto_opened`.

**Frontend action items:**
- 🟢 Kontrakt FE kutganidek — o'zgarish shart emas.
- 🔧 Kechikish xabari ochish/yopish vaqtlarini avtomatika O'CHIQ bo'lsa ham ishlatadi — «Kechikish haqida xabar» kartasi izohida buni aytish mumkin.
- 🟢 Smena tarixida `opened_by_system: true` — «Avtomatik ochildi» belgisi uchun.

### 2026-11-11 — Operator dashboardi: o'z statistikasi + registrator operator emas

Deploy: analytics-service + order-service + api-gateway. **Migratsiya yo'q.** Kontrakt (maydonlar) o'zgarmagan.

- ✏️ `GET /analytics/dashboard` — **market_operator** uchun `myStat` (jami / sotilgan / bekor / jarayonda / sof
  foyda / foiz va oldingi davr solishtiruvi) endi FAQAT o'z buyurtmalari: `orders.operator_id` = operator (o'zi
  yaratgani va market/registrator uni tanlagani; «Top operatorlar» va komissiya bilan AYNI atribut), o'z marketi
  doirasida. Ilgari butun market raqamlari edi (ega 2026-11-11). `markets`, `topMarkets`, `topOperators` —
  o'zgarmagan (market bo'yicha; ega: ikkala reyting ham qolsin). Market roli dashboardi o'zgarmagan.
  🔧 FE: operator sahifasida «Top operatorlar» o'rtacha belgisi `myStat.successRate` emas — o'z marketi qatori
  (`markets[]`) foizi bo'lsin (endi `myStat` operatorniki).
- ✏️ `POST /orders` (va AI / bot yo'llari) — **registrator** «Operator» tanlamasa buyurtma OPERATORSIZ:
  `operator_id = null`, `operator` matni uning ismi bilan to'ldirilmaydi (ilgari registratorning o'zi operator
  bo'lib yozilardi). Tanlasa — tanlangan operator (o'zgarmagan). Market operatori — avvalgidek o'zi.
  🟢 FE o'zgarishi shart emas (forma allaqachon registratorga tanlov ko'rsatadi).

### 2026-11-10 — Smena yopish: ASOSIY kassada karta qoldig'i + skrinshot + AI sukut bo'yicha MAJBURIY (BE-A)

Ega qarori (2026-11-10): «majburiy, superadmin kartama-karta o'chira oladi», «filiallarga default o'chiq, faqat
asosiy kassaga», «darhol yoqilsin», AI ham «Ha, yoqilsin». Deploy: finance-service + api-gateway. **Migratsiya 215**
(`ShiftCheckMainDefaults`). `openapi.json` yangilandi.

- [2026-11-10] ⚠️ [finance] — **`POST /finance/shift/close` (ASOSIY kassa smenasi)**: endi sukut bo'yicha
  `accounts[]` kassaning **HAR faol kartasi** uchun majburiy («Asosiy karta» ham): `{ card_id, entered_balance,
  comment? }`. Rasm talab qilingan kartada (`GET /finance/shift/settings` → `cards[].photo_required: true`; MAIN
  kartalarida sukut — hammasi) skrinshot yopishdan OLDIN `POST /finance/shift/account-photo` (multipart: `card_id`,
  `photo`, ixtiyoriy `entered_balance`, `comment`) bilan yuklanadi. Xatolar (400, smena ochiq qoladi; matnlar
  o'zgarmagan):
  - karta tushib qolgan — `Har karta qoldig'ini tasdiqlang: Asosiy karta, Humo` (yetishmagan kartalar nomi, vergul
    bilan);
  - rasm yo'q — `«Humo»: qoldiq rasmi (skrinshot) majburiy — avval rasm yuklang`;
  - farq ≠ 0 / AI `mismatch` / kiritilgan ≠ rasmdagi — `«Humo»: farq bor yoki AI natijasi mos emas — izoh majburiy`;
  - begona / takror karta — `accounts[0]: karta bu smena kassasiga tegishli emas` / `accounts[1]: karta takrorlangan`.
  AI natijasi hali `pending` bo'lsa yopish ~15 s kutadi va baribir yopiladi (natija keyin realtime
  `finance.shift.account_checked` bilan keladi). Muvaffaqiyatli javobda avvalgidek `data.accounts_check`
  (`total`, `match`, `mismatch`, `pending`, …, `accounts[]`).
- [2026-11-10] 🟢 [finance] — **Filial smenasi o'zgarmaydi**: filial kaliti sukut o'chiq — `accounts[]` ixtiyoriy,
  filial kartalarida rasm / AI sukut o'chiq. ⚠️ Rasm / AI master kalitlari GLOBAL va migratsiya 215 ularni yoqadi:
  superadmin avval rasm / AI bayrog'ini yoqib qo'ygan filial kartalarida (`require_photo_on_shift_close` /
  `ai_check_enabled: true`) deploydan keyin AI ishlay boshlaydi (master avval o'chiq bo'lsa — rasm ham). Bunday karta
  `accounts[]` da yuborilsa rasm talab qilinadi, AI `pending` da yopish ~15 s kutadi, AI `mismatch` bo'lsa izoh
  majburiy (400). Kerak bo'lmasa superadmin kartama-karta o'chiradi: `PATCH /finance/shift/settings`
  `cards: [{ card_id, require_photo_on_shift_close: false }]`. Avto-yopishda: MAIN — har faol karta «tasdiqlanmagan»
  snapshot bilan yoziladi, filial — faqat rasm yuklangan kartalar (avvalgidek).
- [2026-11-10] ✏️ [gateway, finance] — **`GET /finance/shift/settings?cashbox_user_id=`** javobi endi so'ralgan
  KASSA uchun amaldagi qiymatni beradi va ikkala tasdiqlash kalitini alohida ko'rsatadi:
  ```ts
  {
    account_check_enabled: boolean;        // SHU kassa uchun (yopish oynasi shuni ishlatadi): MAIN sukut true, filial sukut false
    main_account_check_enabled: boolean;   // 🆕 `shift.account_check.enabled` (ASOSIY kassa), sukut true
    branch_account_check_enabled: boolean; // 🆕 `shift.account_check.branch_enabled` (filiallar), sukut false
    photo_required: boolean;               // global master kalit, sukut true
    ai_check_enabled: boolean;             // global master kalit, sukut endi TRUE (avval false)
    auto_close: {...}; report: {...};      // o'zgarmagan
    cashbox_user_id: string; cashbox_type: 'main' | 'branch';
    cards: Array<{ card_id, name, kind, bank_name, last4, is_default,
      require_photo_on_shift_close: boolean; ai_check_enabled: boolean;   // karta bayroqlari
      photo_required: boolean; ai_enabled: boolean }>;                    // hisoblangan (master && karta)
  }
  ```
- [2026-11-10] ✏️ [gateway, finance] — **`PATCH /finance/shift/settings`** (faqat SUPERADMIN, boshqa rol — 403) yangi
  ixtiyoriy maydon **`branch_account_check_enabled: boolean`** (filial kassalari kaliti). `account_check_enabled` —
  endi faqat **ASOSIY** kassa kaliti. Boolean bo'lmagan qiymat — 400. Karta bo'yicha o'chirish avvalgidek:
  `cards: [{ card_id, require_photo_on_shift_close: false }]` (rasm o'chsa AI ham o'chadi; AI rasmsiz yoqilsa — 400
  `AI tekshiruvi faqat smena yopishda qoldiq rasmi talab qilinganda yoqiladi`). Javob `data`: `account_check_enabled`
  (ASOSIY), `main_account_check_enabled`, `branch_account_check_enabled`, `photo_required`, `ai_check_enabled`,
  `auto_close`, `report`, `cashbox_type: 'main'`, `cards: [{ card_id, old, new }]` (o'zgargan kartalar).
- [2026-11-10] ✏️ [finance] — **Karta sukutlari**: `POST /finance/cashbox/cards` da `require_photo_on_shift_close` /
  `ai_check_enabled` berilmasa — ASOSIY kassa kartasi **true / true**, filial kartasi (`branch_id`) **false / false**
  (admin ham yarata oladi — bayroq yubormasa 403 yo'q). Berilgani shu sukut ustiga qo'llanadi (faqat superadmin):
  MAIN'da `ai_check_enabled: false` — rasm qoladi, AI o'chiq; `require_photo_on_shift_close: false` — ikkalasi o'chiq.
  MAIN «Asosiy karta» ham true / true. Uning qatori (yo'q bo'lsa) birinchi `GET /finance/cashbox/cards`,
  `GET /finance/shift/settings` (`cashbox_user_id='0'`), MAIN smenasini yopish yoki avto-yopishda yaratiladi —
  kartalari hali yaratilmagan yangi bazada ham MAIN yopishda «Asosiy karta» majburiy (`Har karta qoldig'ini
  tasdiqlang: Asosiy karta`). Balans 0 (hosila) — pul o'zgarmaydi. Filial kassasida bunday qator yaratilmaydi.
  `PATCH /finance/cashbox/cards/:id` o'zgarmagan — superadmin MAIN kartasini o'chiradi.
- [2026-11-10] 🟢 [ops] — **Migratsiya 215 deploy paytida**: `shift.account_check.enabled`, `shift.photo.required`,
  `shift.ai_check.enabled` = `true` (superadmin avval o'chirgan bo'lsa ham USTIGA yoziladi — «darhol yoqilsin»),
  `shift.account_check.branch_enabled` = `false` (faqat qator yo'q bo'lsa), ASOSIY kassaning barcha o'chirilmagan
  kartalarida (arxivlanganlar ham) rasm + AI yoqiladi. Filial kartalarining bayroqlari o'zgarmaydi, lekin rasm / AI
  master kalitlari global — superadmin avval rasm / AI yoqqan filial kartalarida ular deploydan keyin ishlay
  boshlaydi (AI chaqiruvi pullik; o'chirish — `PATCH /finance/shift/settings` `cards[]`); pul / balanslar o'zgarmaydi.
  ⚠️ Deploy paytida **ochiq turgan MAIN smenasi** ham yopishda har karta qoldig'i + rasmini talab qiladi. AI master
  yoqiq — har MAIN skrinshot AI'ga yuboriladi (`AI_DAILY_USD_CAP` ichida). Qaytarish: superadmin
  `PATCH /finance/shift/settings` bilan global yoki kartama-karta o'chiradi. down() — `account_check` / `ai_check`
  `false`, filial kaliti o'chadi; karta bayroqlari qaytarilmaydi (qaysini migratsiya yoqqani saqlanmaydi).
  ⚠️ **Eski kod + yangi DB**: BE-A gacha bo'lgan finance-service `shift.account_check.enabled` ni HAMMA kassaga
  (filiallarga ham) qo'llaydi. Migratsiya 215 dan keyin eski kod ishlasa — deploy oralig'ida (migration-runner
  tugagan, finance-service hali almashmagan) yoki kod qaytarilganda (deploy.yml `rollback()` DB'ni qaytarmaydi) —
  filial smenasi `accounts[]` siz yopilsa 400 `Har karta qoldig'ini tasdiqlang: …` oladi. Shuning uchun kodni
  qaytarish `npm run migration:revert` (215 down() — `account_check` / `ai_check` = `false`) bilan birga qilinsin
  yoki undan OLDIN superadmin `PATCH /finance/shift/settings { account_check_enabled: false }` yuborsin (bu MAIN
  talabini ham o'chiradi). Deploy oralig'idagi filial yopishlari shu 400 ni olishi mumkin — qayta urinish yetarli.

Frontend action items:
- 🔧 MAIN «Smenani yopish» oynasi: `GET /finance/shift/settings` (`cashbox_user_id='0'`) dan `account_check_enabled`
  va `cards[]` ni oling; `true` bo'lsa HAR karta uchun qoldiq maydoni majburiy, `cards[].photo_required: true` kartada
  skrinshot yuklash (`POST /finance/shift/account-photo`) majburiy — yuklanmaguncha «Yopish» tugmasi o'chiq. AI holati
  (`pending` → realtime `finance.shift.account_checked`) va izoh maydoni (`comment_required`) avvalgidek. 400 matnini
  foydalanuvchiga to'g'ridan-to'g'ri ko'rsating.
- 🔧 Superadmin «Smena sozlamalari»: «Asosiy kassa — qoldiq tasdiqlash» (`account_check_enabled` /
  `main_account_check_enabled`) va yangi «Filiallar — qoldiq tasdiqlash» (`branch_account_check_enabled`) — ikki
  alohida switch; karta ro'yxatida rasm / AI switch'lari (MAIN'da hammasi yoqiq bo'lib keladi).
- 🟢 Filial menejeri yopish oynasi o'zgarmaydi (`account_check_enabled: false`, kartalarda sukut
  `photo_required: false`; superadmin bayroq qo'ygan filial kartasida `cards[].photo_required` / `ai_enabled` true
  bo'lishi mumkin — oyna shu maydonlarga qarasin). Filial UI'si hozircha shart emas.

### 2026-11-10 — Kassa: qo'lda chiqim cheki faqat karta (`click`) chiqimida — naqd chiqimda chek yo'q

Deploy: finance-service + api-gateway (+ libs/common; ai-service — faqat AI yordamchi tool tavsifi, ixtiyoriy).
**Migratsiya yo'q.** `openapi.json` yangilandi. Ega qarori 2026-11-10 («faqat karta chiqimida») — qo'lda chiqim
uchun 2026-10-29 qarorining («har qanday kategoriyali chiqimda chek») o'rniga. HQ'ga o'tkazmalar (kuryer → HQ,
filial → HQ) qoidasi **o'zgarmadi** (avvalgidek faqat `click`).

> **Deploy tartibi: FE bilan BIRGA chiqarilsin.** Eski FE (T3, 2026-10-30) naqd chiqimga ham chek yuklab
> `receipt_id` yuboradi → yangi backend 400 `RECEIPT_NOT_APPLICABLE` (naqd chiqim o'tmaydi). Yangi FE naqdda
> `receipt_id` yubormaydi → eski backend 400 `RECEIPT_REQUIRED`. Birga chiqarib bo'lmasa: superadmin birinchi
> deploydan OLDIN `PATCH /finance/receipt-settings` `{ "manual_expense": { "photo_required": false } }` (AI ham
> o'chadi; `manual_expense` yuklash → 400 `RECEIPT_DISABLED`, yangi `receipt_id` olinmaydi), ikkala deploy
> chiqqach avvalgi qiymatlarni qayta yoqadi (sukut: `{ "manual_expense": { "photo_required": true,
> "ai_enabled": true } }`). O'chiq paytda karta chiqimida ham chek so'ralmaydi va AI tahlili bo'lmaydi. Xuddi shu
> eslatma PR / deploy ro'yxatida ham bo'lsin.

- [2026-11-10] ⚠️ [gateway, finance] — **`PATCH /finance/cashbox/spend`**: chek endi **faqat karta chiqimida**
  (`type: "click"`).
  - **Karta (`click`)** — avvalgidek: `GET /finance/receipt-settings` → `manual_expense.photo_required: true` bo'lsa
    `receipt_id` majburiy (yo'q → 400 `RECEIPT_REQUIRED` «Chek rasmini yuklang»), chek bog'lanadi, AI tahlili
    (`data.receipt: { id, ai_status }`). Boshqa xatolar o'zgarmagan (`RECEIPT_NOT_FOUND` 400,
    `RECEIPT_NOT_OWNER` 403, `RECEIPT_KIND_MISMATCH` 400, `RECEIPT_ALREADY_USED` 409).
  - **Naqd** (`type: "cash"` yoki `type` yo'q — sukut naqd) va `type: "click_to_market"` — chek **so'ralmaydi**,
    `photo_required` yoqiq bo'lsa ham: `receipt_id` siz → 200, `data.receipt: null` (`RECEIPT_REQUIRED` yo'q).
  - Naqd / `click_to_market` + `receipt_id` → **400** `{ code: "RECEIPT_NOT_APPLICABLE", message: "Bu operatsiyada
    chek qo'llanmaydi" }` (HQ'ga naqd o'tkazma bilan AYNI kod va matn). Pul, kassa tarixi, P&L yozuvi va jurnal
    yozilmaydi; chek qoralama (`draft`) holatida qoladi — 24 soat ichida karta chiqimiga biriktirish mumkin.
  - Menejer (filial kassasi) chiqimiga ham xuddi shu qoida. Takroriy `Idempotency-Key` — asl natija (naqdda
    `receipt: null`).
- [2026-11-10] ✏️ [finance] — **«Chek yo'q»** (`GET /finance/history?receipt_status=none`) va
  **`GET /finance/receipts/summary`** `counts.none` (shuningdek `by_branch[].counts.none`,
  `by_category[].counts.none`): qo'lda chiqim cheksiz qator sifatida **faqat karta (`click`) bilan to'langan
  bo'lsa** sanaladi. Naqd qo'lda chiqim (avvalgi naqd chiqimlar ham) endi `none` ga **kirmaydi** — `counts.none`
  kamayishi mumkin. HQ'ga o'tkazmalar qoidasi o'zgarmagan (MAIN'ga `click` kuryer / filial o'tkazmasi).
  Faqat **kutilish** o'zgardi: eski naqd chiqimga ilgari bog'langan chek o'z AI holati bo'yicha
  (`receipt_status=match|mismatch|…`, `counts.match` …) va tarix qatorining `receipt` blokida avvalgidek ko'rinadi.
  `counts.none` = `GET /finance/history?receipt_status=none` jami (shu davrda) — avvalgidek bir xil predikat.
- [2026-11-10] 🟢 [gateway] — `POST /finance/receipts` o'zgarmagan (`kind: "manual_expense"` yuklash sozlama
  bo'yicha), lekin bunday chek faqat karta chiqimiga biriktiriladi.

→ **Frontendda:**

- 🔧 «Chiqim» (qo'lda chiqim) formasida chek yuklash blokini **faqat `type === "click"` (karta)** tanlanganda
  ko'rsating. Naqd tanlanganda blokni yashiring / o'chiring, yuklangan qoralamani unuting va so'rovga **`receipt_id`
  yubormang** (aks holda 400 `RECEIPT_NOT_APPLICABLE`). To'lov usuli karta → naqdga o'zgartirilsa `receipt_id` ni
  tozalang.
- 🔧 «Chek majburiy» belgisi / tekshiruvi (`manual_expense.photo_required`) — faqat karta chiqimida; naqd chiqimni
  chek yo'qligi uchun bloklamang.
- 🟢 `RECEIPT_NOT_APPLICABLE` — `code` bo'yicha xabar (matn backenddan). «Chek yo'q» filtri / xulosa soni — o'zgarish
  shart emas (backend hisoblaydi), faqat yorliq yoki tooltip bo'lsa: «karta chiqimi va HQ'ga click o'tkazma».

### 2026-11-11 — Kassa kartasini o'chirish (qoldiq avval ko'chiriladi) — cards1111

Deploy: finance-service + api-gateway. Migratsiya YO'Q (soft delete — mavjud `is_deleted`). `openapi.json`
yangilandi.

- [2026-11-11] 🆕 [gateway, finance] — **`POST /finance/cashbox/cards/:id/delete`** (superadmin, admin; menejer —
  403). Tana ixtiyoriy: `move_to?: 'card' | 'cash'`, `to_card_id?` (`move_to: 'card'` da), `comment?` (1–1000).
  `Idempotency-Key` sarlavhasi (ixtiyoriy, ≤255). Javob **200**: `data.card` (`is_deleted: true`,
  `is_active: false`), `data.movement` (pul ko'chgan bo'lsa — `card_to_card` / `card_to_cash` harakat, aks holda
  `null`), `data.moved_amount`, `data.idempotent`; `message: "Karta o'chirildi"`.
  - Qoldiq 0 — shunchaki o'chiriladi (`move_to` e'tiborsiz, smena shart emas).
  - Qoldiq > 0 va `move_to` yo'q — 400 «Kartada N so'm bor — o'chirishdan oldin qoldiqni boshqa kartaga yoki naqd
    kassaga o'tkazing». `card` — shu kassaning faol kartasiga (Asosiy karta ham bo'ladi); arxivlangan maqsad — 400,
    o'zi — 400 «Manba va maqsad karta bir xil bo'lmasligi kerak», boshqa kassa kartasi — 404. `cash` — naqd kassaga
    (karta qoldig'i −, naqd +; umumiy balans o'zgarmaydi). Pul ko'chishi o'tkazma / konvertatsiya kabi smena
    darvozasi ostida (smenasiz — o'sha «Smena ochilmagan! …» 400).
  - Asosiy karta — 400 «Asosiy kartani o'chirib bo'lmaydi — avval boshqa kartani asosiy qiling».
  - O'chirilgan karta `GET /finance/cashbox/cards` da (`include_inactive=true` bilan ham) chiqmaydi, nomi qayta
    ishlatiladi; ko'chirmasi 404. Harakatlar ro'yxati va smena hisobotlari eski nomni ko'rsatadi.
  - Takror (o'sha `Idempotency-Key`) — 200, `idempotent: true`, o'sha harakat (faqat pul ko'chgan o'chirishda;
    qoldiqsiz o'chirish takrori — 404 «Karta topilmadi» — bu holda ro'yxatni qayta o'qing). Kalit boshqa amalda
    ishlatilgan — 409.
  - Realtime: `finance.cashbox.card_changed` `action: 'deleted'` (`card_ids` — o'chirilgan + maqsad karta,
    `movement_id`). Ochiq smenadagi shu kartaning tasdiqlanmagan qoldiq rasmi qoralamasi ham o'chiriladi.
- [2026-11-11] 🟢 [finance] — T6 tuzatish: CLICK to'lovi tushgan karta o'chirilgan bo'lsa qaytarish / tuzatish POST
  — 409 `NOT_CORRECTABLE` + `reason: 'cashbox_deleted'` (avvalgidek), `message`: «To'lov kartasi o'chirilgan — bu
  to'lovni qaytarib yoki tuzatib bo'lmaydi». Tafsilotdagi `correctable` bloki karta o'chirilgani uchun o'zgarmaydi
  (u yerda `cashbox_deleted` faqat kuryer / market / qabul qiluvchi kassasi o'chirilganini bildiradi). FE POST
  xatosida click uchun «To'lovdagi kassa yoki karta o'chirilgan» deydi — frontend o'zgarishi shart emas.

### 2026-11-11 — Kassa xarajati kategoriyalari: standart kategoriyalar qulflangan — `is_default`

Deploy: finance-service + api-gateway. **Migratsiya 214** (`cashbox_expense_categories.is_default`). `openapi.json`
yangilandi.

- [2026-11-11] ✏️ [gateway, finance] — **`GET /finance/cashbox/expense-categories`**: har elementda yangi maydon
  **`is_default: boolean`**. `true` — standart kategoriya (migratsiya 129 seed'idagi 17 ta: «Ovqatlanish»,
  «Yoqilg'i», …; seed'dan keyin qayta nomlangani ham standart qoladi). Superadmin qo'shganlari — `false`.
- [2026-11-11] ⚠️ [gateway, finance] — **`PATCH` / `DELETE /finance/cashbox/expense-categories/:id`** standart
  kategoriyada (`is_default: true`) **403**: «Standart xarajat kategoriyasini tahrirlab bo'lmaydi» /
  «Standart xarajat kategoriyasini o'chirib bo'lmaydi» (ega 2026-11-11). Qator o'zgarmaydi, jurnalga yozilmaydi.
  `is_default: false` kategoriyalar avvalgidek tahrirlanadi va o'chiriladi; standart kategoriyaga chiqim
  (`PATCH /finance/cashbox/spend`) avvalgidek ishlaydi.
  → 🔧 «Xarajat kategoriyalari» ro'yxatida `is_default: true` qatorda «Tahrirlash» / «O'chirish» tugmalarini
  ko'rsatmang (o'rniga «Standart» belgisi). Eski backend (maydon yo'q) — hammasi tahrirlanadigan deb hisoblanadi.

### 2026-11-10 — Qabul va yaratish: «Bekor qilinganlar → Topshirilgan» — `GET /orders/markets/cancelled/handovers`

Deploy: api-gateway + order-service. Migratsiya yo'q. `openapi.json` yangilandi.

- [2026-11-10] 🆕 [gateway, order] — **`GET /orders/markets/cancelled/handovers`** — HQ'da «Marketga jo'natish» bilan
  marketga berilgan bekorlar, **bitta bosish = bitta karta** (bir xil `market_id` + `market_handover_at` +
  `market_handover_by`), eng yangisi birinchi. Filialda bittalab «Marketga qaytarish»
  (`POST /orders/:id/mark-returned-to-market`) **kirmaydi** (ega qarori: faqat HQ'dagilar). Rollar: superadmin,
  admin, **HQ registratori** (filial registratori — 403). Query: `search` (market nomi / telefoni), `start_day`,
  `end_day` (topshirish vaqti, Toshkent kunlari), `page`, `limit` (12 / 24 / 48, sukut 24). Javob:
  `{ data: [{ id, market_id, market: { id, name, phone_number } | null, handed_at, day, handed_by: { id, name } | null,
  method, manual_count, orders_count, total_price_sum }], total, page, limit, totals: { batches, orders, amount },
  total_pages, has_next, … }`. `day` — Toshkent kuni (kun sarlavhasi uchun, qurilma soatidan emas). `method` —
  partiyaning qo'lda bo'lmagan usuli (`qr` / `pin` / `no_qr`; hammasi qo'lda — `manual`; eski partiyada `null`),
  `manual_count` — QR buzilgani uchun qo'lda tasdiqlanganlar. HQ filiali aniqlanmasa — 503.
- [2026-11-10] 🆕 [gateway, order] — **`GET /orders/markets/cancelled/handovers/:batchId`** (`batchId` — ro'yxat
  qatoridagi `id`) → `{ batch, data, total }`: `batch` — o'sha karta, `data` — buyurtmalar (`GET /orders` qatori kabi,
  `cancel_return` bilan). Buzuq id — 400, topilmasa yoki HQ partiyasi emas — 404.
- 🔧 FE: «Qabul va yaratish → Bekor qilinganlar» ichida ikki teng tab: «Kutilmoqda» (avvalgi `GET
  /orders/markets/cancelled` ro'yxati) va «Topshirilgan» (shu kartalar, kun bo'yicha guruhlangan, sukut — joriy oy).
  Karta → `/new-orders/cancelled/handovers/:batchId`. «Marketga jo'natish» dan keyin `["orders"]` kaliti yangilanadi
  — yangi karta o'zi chiqadi.

### 2026-11-10 — Buyurtmalar: «Marketga topshirildi» tabi soni — `GET /orders/status-counts` `data.returned_to_market`

Deploy: api-gateway + order-service. Migratsiya yo'q. `openapi.json` yangilandi.

- [2026-11-10] ✏️ [gateway, order] — `GET /orders/status-counts` javobiga **`returned_to_market`** qo'shildi —
  «Marketga topshirildi» tabining soni = `GET /orders?cancel_stage=market` (holatsiz) `total`i, filtrlar va rol
  doirasi boshqa tablar bilan bir xil. Ta'rif qatordagi `return_stage = market` bilan bir: `returned_to_market`
  (ombor buyurtmasi omborga qaytgani — kirmaydi) + F4 (2026-10-02) dan oldingi market qo'lidagi `closed` / bekor.
  Shuning uchun `by_status.returned_to_market` dan farq qilishi mumkin. Eski order-service javob bermasa —
  `by_status.returned_to_market`.
- ⚠️ Shu kuni ertaroq dev/test ga chiqqan `data.closed` kaliti («Yopildi» tabi) **olib tashlandi** — ega: «yopildi
  kerak emas, otkaz marketga topshiriladi». main ga chiqmagan edi. `by_status.closed` avvalgidek qoladi.
- 🔧 FE: `/orders` holat tablarida «Yopildi» o'rniga «Marketga topshirildi» («Bekor qilingan» dan keyin): URL
  `status=returned_to_market`, ro'yxat so'rovi `cancel_stage=market` (holatsiz), soni `data.returned_to_market` dan
  (eski backendda bu kalit yo'q — faqat shu tab sonsiz; xom `by_status` olinmaydi, ro'yxat bilan mos emas).

### 2026-11-09 — Bugungi qabul vaqti + kun almashish soati: `GET|PATCH /orders/intake-settings`, `409 ORDER_INTAKE_CLOSED`

**Vazifa (ega 2026-11-08/09):** superadmin bugun uchun qabul vaqtini qo'yadi (masalan `10:00`) — shu vaqtdan **kun almashguncha** hech qanday yangi buyurtma yaratilmaydi. Kun almashish soati ham qo'lda sozlanadi (Trello #756; sukut `00:00`). Backend FE taklif qilgan kontraktni (`Elchi-Frontend` `entities/order-intake/model.ts`) to'liq bajaradi — FE kodi o'zgarishsiz yoqiladi.

**Endpointlar:**
- 🆕 [order] `GET /orders/intake-settings` — har qanday kirgan rol. `data`:
  `{ cutoff_time: "10:00" | null, date: "YYYY-MM-DD", is_open, closes_at: ISO | null, reopens_at: ISO | null, day_change_time: "HH:MM", day_started_at: ISO, next_day_change_at: ISO }`.
  `reopens_at` — cheklov bo'lsa keyingi kun almashishi, bo'lmasa `null`; `next_day_change_at` — har doim.
- 🆕 [order] `PATCH /orders/intake-settings` — **faqat SUPERADMIN** (admin ham 403). Tana: `{ cutoff_time?: "HH:MM" | null, day_change_time?: "HH:MM" | null }`, kamida bittasi (aks holda 400). `cutoff_time: null` — cheklovni olib tashlash; `day_change_time: null` — `00:00`. Format qat'iy `HH:MM` (00:00–23:59), boshqasi 400. Javob — GET bilan bir xil.
- ⚠️ Yaratish yopiq paytda: `POST /orders`, `POST /orders/external`, `POST /orders/telegram/bot/create`, `POST /orders/external/receive` → **409** `{ statusCode, message, code: "ORDER_INTAKE_CLOSED", reopens_at, cutoff_time }`. `POST /orders/ai-confirm` — HTTP 200, har buyurtma natijasida `code: "intake_closed"` va `reason` (qachon ochilishi bilan). Hamkor API (`POST /partner/shipments`) — inglizcha 409, xuddi shu `code`.

**Qoidalar:**
- Cheklov faqat **joriy ish kuni** uchun — kun almashganda o'zi bekor bo'ladi (qayta qo'yish shart emas). O'tgan vaqt qo'yilsa qabul darhol yopiladi. Cheklov = kun almashish soati (`00:00`) — butun kun yopiq.
- Ish kuni = `day_change_time` dan keyingi kun shu soatgacha (Toshkent). `18:00` da: 9-noyabr 18:00 → 10-noyabr 18:00 bitta ish kuni (`date: 2026-11-10`), cheklov `10:00` — ertalabki 10:00 dan 18:00 gacha yopiq.
- ⚠️ Kun almashish soati hozircha **faqat qabul oynasini** belgilaydi; hisobotlar, kunlik pochta kartalari, smena va moliya kunlari avvalgidek 00:00 bo'yicha.
- Kun almashish soati o'zgarsa va ish kuni sanasi o'zgarmasa (masalan 08:00 da `00:00 → 06:00`), bugungi cheklov yangi oynaga ko'chadi; sana o'zgarsa (19:00 da `00:00 → 18:00` — yangi kun boshlangan) eski kunning cheklovi o'tmaydi.
- Activity log: `order.intake_cutoff_changed`, `order.day_change_time_changed` (`/activity-logs/actions` da yorliqlari bilan).
- Takroriy so'rov: hamkorning allaqachon yaratilgan shipment'i yopiq paytda ham o'sha natijani qaytaradi; yopiq paytda rad etilgan `Idempotency-Key` qabul ochilgach qayta ishlaydi (kalit «kuymaydi»).
- Gateway'da alohida oldindan tekshiruv yo'q: yopiq kunda `POST /orders` mijoz kartasini (telefon bo'yicha) yaratishi/yangilashi mumkin, buyurtma esa yaratilmaydi — FE yaratish tugmasini yopiq paytda o'chirib qo'yadi.

**Frontend action items:**
- 🔧 «Bugungi qabul» tugmasi/oynasi hozir **superadmin va admin** uchun ko'rinadi (`OrderIntakeControl`) — endi faqat **superadmin** (admin uchun faqat holat belgisi, aks holda saqlashda 403).
- 🟢 «Kun almashish soati» UI'si (Trello #756) hali yo'q — backend tayyor (`day_change_time` GET'da bor, PATCH qabul qiladi). Sozlamalar sahifasiga superadmin uchun `HH:MM` maydon qo'shish mumkin.
- 🟢 `409 ORDER_INTAKE_CLOSED` va ai-confirm `intake_closed` — FE allaqachon kutadi (`isOrderIntakeClosedError`).

### 2026-11-07 — anKpzwxk davomi (#621 tekshiruvi): qaytarish so'rovi rad javobida manzil filial yo'q, migratsiya 211 yo'riqnomasi

- ✏️ [logistics] `POST /post/:postId/orders/:orderId/return-request` — boshqa filial menejeriga 403 `return_request_not_allowed` da `details` endi faqat `{ post_id }` (manzil `branch_id` olib tashlandi; `PATCH /post/receive/:id` bilan bir xil — pochta qaysi filialga ketayotgani oshkor qilinmaydi). Kod va matn o'zgarmagan.
- 🟢 [ops] Migratsiya `1716000000211` deploy yo'riqnomasi tuzatildi: deploy oynasidan keyin qayta yurgiziladigani — **211** ning INSERT'i (`HQ_COURIER_COVERAGE_GRANDFATHER_UP_SQL`, 204 emas). SQL matnida endi shablon yo'q — manba qiymati yozma (`'hq_region_rule_deploy'`), matnni to'g'ridan-to'g'ri psql'ga qo'yish mumkin. 2026-11-03 (#620) yozuvidagi «Migratsiya yo'q» qaytarildi.

Migratsiya yo'q. Deploy: logistics-service.

### 2026-11-07 — mUhkJHmi / N2 «Qayerdan → Qayerga»: `GET /finance/history/:id` → `correctable.transfer`

**Muammo:** superadminning «Qaytarish» / «Summani tahrirlash» dialoglari (T6) to'lovning ikki tomonini aniq ko'rsata olmasdi. Dialog kuryer kassasi oyog'idan ochilsa, pulni qaysi kassa olgani (Asosiy kassa yoki qaysi filial) ham, click_to_market dagi market nomi ham javobda yo'q edi. Filial kassasining egasi tarixda boyitilmaydi, kuryer oyog'ining `source_user_id` si esa kuryerning o'zi. Ega qarori (2026-11-03): «Backend qo'shsin».

**Endpoint:**

- ✏️ [finance] `GET /finance/history/:id`, faqat superadmin: `correctable` blokiga yangi maydon `transfer` qo'shildi. Mavjud maydonlar (`allowed`, `code?`, `reason?`, `deadline`, `window_days`, `root_history_id`) o'zgarmadi:
  ```ts
  transfer: {
    kind: 'courier_payment' | 'market_payment';
    payment_method: 'cash' | 'click' | 'click_to_market';
    amount: number;
    receiver: { cashbox_type: 'main' | 'branch'; branch_id: string | null; name: string | null };
    courier: { id: string; name: string | null } | null;
    market: { id: string; name: string | null } | null;
  } | null
  ```
  - `receiver` — kuryer to'lovida pulni olgan kassa (MAIN yoki filial), marketga to'lovda MAIN. Filialda `branch_id` = filial id, `name` = filial nomi. MAIN da `branch_id: null`, `name: null` — FE «Asosiy kassa» deb yozadi;
  - `courier` — faqat kuryer to'lovida (kuryer kassasi egasi). Marketga to'lovda `null`;
  - `market` — marketga to'lovda va click_to_market kuryer to'lovida (pulni olgan market). Oddiy naqd/click kuryer to'lovida `null`;
  - `amount`, `payment_method` — to'lovning o'zi (barcha oyoqlarda bir xil).
- `transfer: null` — to'lov shakli aniqlanmaganda: `code: "LEGACY_UNLINKED"`, `reason: "unsupported_type"`, `reason: "reversal_row"`. Shakl aniqlansa maydon **har hukmda** bor: `allowed: true/false`, `ALREADY_CORRECTED`, `WINDOW_EXPIRED`, `reason: "cashbox_deleted"`, gateway'ning `COURIER_MOVED` i ham.
- `correctable: null` (qamrovdan tashqari tur) va boshqa rollar (`correctable` kaliti yo'q) — avvalgidek.
- 🟢 Nomlar **fail-open**: identity yoki branch-service javob bermasa, kechiksa (≈1,5 s) yoki yozuv topilmasa, `name: null` bo'ladi. Javob baribir 200, `id` / `branch_id` va boshqa maydonlar joyida. Ism so'rovi — bitta identity so'rovi (kuryer + market), filial nomi — faqat filial qabul qilganda bitta branch so'rovi.

→ **Frontendda:**

- N2 dialoglari (Qaytarish / Summani tahrirlash) «Qayerdan → Qayerga» qatorini `correctable.transfer` dan oladi:
  - kuryer to'lovi: `courier.name` → `receiver` (`cashbox_type === 'main'` — «Asosiy kassa», `'branch'` — `receiver.name`). click_to_market da qo'shimcha `market.name`;
  - marketga to'lov: «Asosiy kassa» → `market.name`.
- `name === null` bo'lsa fallback ko'rsating (masalan «Kuryer #301», «Filial #15»), dialog yopilmasin.
- `transfer === null` bo'lsa avvalgi ko'rinish qoladi (amal baribir `allowed` ga bog'liq).

Deploy: finance-service (yangi BRANCH RMQ client; `RABBITMQ_BRANCH_QUEUE`, sukut `branch_queue`), api-gateway (faqat swagger tavsifi). Migratsiya yo'q.

### 2026-11-07 — Skaner bilan qabul: `PATCH post/receive/:id` `scan: true` (skan = darhol qabul, BeePost kabi)

**Muammo:** pochtani qabul qilishda skan faqat qatorni belgilardi (ptichka), qabul esa «Pochtani qabul qilish» tugmasi bilan bo'lardi. Tanlanmagan yo'ldagilar esa qaytarishga o'tib ketardi. Ega talabi: skan qilingan buyurtma shu zahoti qabul bo'lib ro'yxatdan yo'qolsin.

**Endpoint:**
- ✏️ [logistics] `PATCH post/receive/:id` tanasiga ixtiyoriy `scan: boolean` qo'shildi (`ReceivePostScanRequestDto`). `scan: true` bo'lsa:
  - faqat `order_ids` dagi buyurtma(lar) qabul qilinadi (FE bitta skan = bitta id yuboradi). Pochtadagi qolgan yo'ldagilarga **tegilmaydi**: qaytarish so'rovi qo'yilmaydi, `return_reason` tozalanmaydi;
  - qabul qilinadigan holat — `on the road` yoki `waiting_customer`. Qaytarish so'ralgan (`return_requested`) yo'ldagi buyurtma skanlansa ham to'g'ridan qabul qilinadi (`return_requested = false`);
  - allaqachon `waiting` — **xato emas**: 200 va id `already_received_order_ids` da, yozuv yo'q. Pochta allaqachon `received` bo'lsa ham shunday (qayta skan);
  - pochtada yo'q buyurtma — 400 «Bu buyurtma shu pochtada emas», `data.reason = order_not_in_post`, `details: { order_id, post_id }`;
  - yo'lda emas (`sold`, `paid`, `partly_paid`, `cancelled`, `closed` …) — 400 «Buyurtma yo'lda emas — qabul qilib bo'lmaydi», `data.reason = order_not_receivable`, `details: { order_id, status }`;
  - ruxsat qoidalari `scan` siz qabul bilan **bir xil**: kuryer — faqat o'z pochtasi; HQ → filial o'tkazma pochtasi — faqat manzil filial menejeri (SA/ADMIN — override yozuvi bilan); begona filial — umumiy 403. Ruxsat 400 lardan **oldin** tekshiriladi;
  - bir pochtaning skanlari serverda **ketma-ket** bajariladi (pochta bo'yicha qulf). Ikki qurilma yoki tez skanlar pochta holatini buzmaydi.
- Javob (`scan: true`): `data` — qabul qilingan buyurtmalar qatorlari (shu so'rovda yoki avval qabul qilinganlar). Qo'shimcha maydonlar:
  - `received_order_ids` — shu so'rovda yo'ldan «kutilmoqda» ga o'tganlar;
  - `already_received_order_ids` — avval qabul qilinganlar (muvaffaqiyat deb hisoblang);
  - `not_received_order_ids` + `failures: [{ order_id, error }]` — qabul qilinmaganlar. HTTP baribir 200, `message` da sabab bor (masalan shu orada pochtadan chiqqan);
  - `remaining_count` — pochtada hamon yo'ldagilar soni (qaytarish so'ralganlar va `waiting_customer` ham). Qayta tekshiruv yiqilsa `null` (sahifa o'z ro'yxatidan sanasin);
  - `post_status` — pochtaning yangi holati: yo'ldagi qolsa `sent`, qolmasa `received`.
- ✏️ [logistics] `scan` siz (eski qoida) himoya: tanlangan buyurtma `sold` / `partly_paid` / `paid` / `cancelled` / `cancelled (sent)` / `closed` / `returned_to_market` bo'lsa, «kutilmoqda» ga **qaytarilmaydi** va `failures` da chiqadi. Qolgani avvalgidek: tanlanganlar qabul qilinadi, tanlanmagan yo'ldagilar qaytarishga o'tadi.
- ✏️ [logistics] `PATCH post/receive/order/:id` (kuryer, bitta buyurtma) endi faqat `on the road` / `waiting_customer` ni qabul qiladi. Boshqa holat, jumladan allaqachon `waiting`, 400 `order_not_receivable` beradi.
- 🟢 `POST post/cancel` va `POST post/cancel/receive/:id` o'zgarmadi: ularda `scan` maydoni 400 (ortiqcha maydon).
- 🟢 Faoliyat jurnali: har skan so'rovi — `logistics.post_scan_receive` («Pochtadan buyurtma skaner bilan qabul qilindi»). Pochta `status_change` yozuvi faqat holat haqiqatan o'zgarganda. `logistics.batch_arrived` bildirishnomasi (o'tkazma pochtasi) faqat shu skan pochtani `received` ga o'tkazganda bir marta keladi.

→ **Frontendda:**
- `/mails/:id` (kuryer o'z pochtasi, menejer o'z filialiga kelgan o'tkazma pochtasi; pochta `sent` yoki yo'lda qolgan buyurtma bor): skan → `PATCH post/receive/:id {order_ids:[id], scan:true}`, qator darhol yashirinadi. Id `received_order_ids` yoki `already_received_order_ids` da bo'lsa — muvaffaqiyat. `not_received_order_ids` da yoki xato bo'lsa — qator qaytadi. `post_status === 'received'` va navbat bo'sh bo'lsa — «Pochta to'liq qabul qilindi».
- Kuryer `/scan` «Qabul qilish» rejimi va `/orders` ro'yxatidagi «Qabul qilish» tugmasi ham shu so'rovni yuboradi (`post_id` — buyurtmaning pochtasi).
- Qo'lda belgilab «Pochtani qabul qilish» (`scan` siz) avvalgidek ishlaydi.

Deploy: logistics-service, api-gateway (common: faoliyat jurnali reyestri). Migratsiya yo'q.

### 2026-11-07 — Narx tushirib qisman sotish (BeePost'dagidek): mahsulot sonini kamaytirmasdan faqat summani tushirish, «Buyurtma arzonroq sotildi» xabari (migratsiya 1716000000212)

**Muammo:** mijoz 500 000 lik mahsulotni 350 000 ga olaman desa, kuryer market bilan telefonda kelishib ham uni sota olmasdi. «Qisman sotish» faqat mahsulot sonini kamaytirganda ishlardi. Bitta mahsulotli buyurtmada umuman yopiq edi (FE «Buyurtmada bitta mahsulot — qisman sotib bo'lmaydi», BE 400). BeePost'da esa bu mumkin.

**Ega qarorlari (2026-11-07):** izoh ixtiyoriy; market tasdig'i hozircha shart emas; 2+ mahsulotli buyurtmada ham sonini tushirmasdan narxni tushirish mumkin; marketga Telegram xabari yuboriladi. 0 so'm ham mumkin.

**Endpointlar:**
- ✏️ [order] `POST /orders/partly-sell/:id` (kuryer, menejer): `order_item_info` dagi soni buyurtmadagidek qolsa ham endi 400 emas, agar `totalPrice` buyurtma summasidan **kam** bo'lsa:
  - buyurtma `sold` bo'ladi, `total_price` = yangi summa;
  - bekor qilingan «bola» buyurtma **ochilmaydi** (qaytariladigan mahsulot yo'q);
  - asl summa yangi `partly_sell_original_total_price` maydonida saqlanadi.
  
  Kassa hisobi oddiy qisman sotuvdagidek (market: summa − market tarifi, kuryer: summa − kuryer tarifi).
  - Soni ham, summa ham o'zgarmasa — 400 «Mahsulot soni ham, summa ham o'zgarmagan — oddiy «Sotish» dan foydalaning».
  - Soni kamaygan qisman sotuv avvalgidek ishlaydi.
- ✏️ [order] Rollback: narx tushirilgan buyurtmada `total_price` asl summaga **aniq** qaytadi va `partly_sell_original_total_price` = `null` bo'ladi.
- 🟢 [order] Buyurtma javobida yangi maydon `partly_sell_original_total_price` (`number | null`). U faqat narx tushirib sotilgan buyurtmada to'ldiriladi. Logist ko'rmaydi (pul maydoni). API orqali o'zgartirib bo'lmaydi.
- 🆕 [notification] Yangi tur `order.sold_cheaper` («Buyurtma arzonroq sotildi»): shu sotuvda `order.sold` **o'rniga** keladi, ikkalasi birga kelmaydi.
  - Kanallar: in_app, realtime va market Telegram guruhi (create). Telegram'da asl narx, sotilgan narx va farq ko'rsatiladi.
  - in_app tanasi: `Buyurtma #EL-… arzonroq sotildi.` — summasiz, `data` ham boshqa buyurtma turlaridagidek. Bu xabar viloyat logistiga ham boradi, logist esa pulni ko'rmaydi (4BftLLnc). Eski va yangi narx faqat market Telegram guruhi matnida.
  - Telegram matnida «↩️ Sabab» qatori endi faqat bekor qilish, qaytarish va «yetkazilmadi» xabarlarida chiqadi.

→ **Frontendda:**
- SellModal «Qisman sotish»:
  - bitta mahsulotli buyurtmada ham ochiq bo'lsin;
  - soni o'zgarmasa, summa buyurtma summasidan kam bo'lishi shart;
  - izoh ixtiyoriy.
- Bildirishnoma ro'yxati `order.sold_cheaper` ni boshqa turlar kabi ko'rsatadi (yorliq katalogdan).

**Migratsiya `1716000000212-OrderPartlySellOriginalTotalPrice`** — `orders.partly_sell_original_total_price numeric(14,2) NULL`, default va backfill yo'q (faqat katalog o'zgarishi), `IF NOT EXISTS`. Deploy: order-service, logistics-service, notification-service (katalog), api-gateway.

### 2026-11-06 — anKpzwxk davomi (#620 tekshiruvi): HQ uchun ham «Eski filialda tugasin», o'tkazma pochtasi qabul rad javobi manzilni oshkor qilmaydi

#620 (merge qilingan) mustaqil tekshiruvidagi tuzatishlar.

**Muammo:** 6-qarorga ko'ra HQ kuryeri faqat HQ viloyati buyurtmasini oladi. Lekin HQ hech qachon «Eski filialda tugasin» imtiyozini olmasdi. Natijada HQ viloyatidan tashqaridagi HQ buyurtmasi qotib qolardi. Misol: deploydan oldin HQ kuryeriga berilgan Zangiota buyurtmasi mijoz javob bermay qaytarilsa (WAITING), uni boshqa HQ kuryeriga ham, filialga ham berib bo'lmasdi — yagona chiqish bekor qilish edi. Tuman HQ viloyatidan boshqasiga ko'chganda ham xuddi shunday bo'lardi.

**Endpointlar:**
- ✏️ [logistics] `POST /orders/assign-to-courier` (HQ) va `POST /orders/scan-assign` (HQ kuryeri): HQ viloyati buyurtmasidan tashqari **HQ imtiyozi bor** buyurtma ham beriladi:
  - tuman HQ viloyatidan ko'chgan paytda HQ yoki HQ kuryeri qo'lida bo'lgan ochiq buyurtma (bundan keyin, filiallardagi #619 qoidasi bilan bir xil). HQ hali qabul qilmagan NEW market buyurtmasi imtiyoz olmaydi;
  - deploy paytida HQ mas'ul bo'lgan, HQ viloyatidan tashqaridagi `on the road` / `waiting` / `waiting_customer` / `cancelled` / `sold` buyurtma (migratsiya 211).
  Qolganlari avvalgidek 403 `hq_courier_region_only`. Imtiyozni o'qib bo'lmasa — 503.
- 🟢 [logistics] `PATCH /district/:id` javobidagi `coverage_exemptions.by_branch` da endi HQ filiali ham bo'lishi mumkin (tuman HQ viloyatidan ko'chganda).
- ✏️ [logistics] `PATCH /post/receive/:id` (HQ → filial o'tkazma pochtasi):
  - manzil filialning registratori, BRANCH akkaunti yoki kuryeri — 403 `post_receive_manager_only`, `details` da endi faqat `post_id` (`branch_id` olib tashlandi);
  - **boshqa filial** (HQ menejeri ham) — kodsiz, ma'lumotsiz umumiy 403 «Siz bu branch pochtasini qabul qila olmaysiz» (avval `post_receive_manager_only` va manzil `branch_id` qaytardi).
- 🟢 [gateway] `GET /orders/qr-code/:token` swagger'ida 403 `branch_not_assigned` qo'shildi (xatti-harakat o'zgarmagan).

→ **Frontendda:** `post_receive_manager_only` ni faqat manzil filial xodimi oladi; boshqa filial uchun `message` ni ko'rsating. HQ kuryeriga berishda qo'shimcha ish yo'q.

**Migratsiya `1716000000211-HqCourierCoverageGrandfather`** — faqat ma'lumot (imtiyoz qatorlari, `source: 'hq_region_rule_deploy'`), idempotent (`ON CONFLICT DO NOTHING`); down() faqat o'z qatorlarini o'chiradi. U 204 (HQ viloyati — Toshkent shahri) dan keyin yuradi. Migratsiya logistics-service almashishidan OLDIN yuradi: oraliqda eski kod HQ kuryeriga bergan buyurtma imtiyozsiz qoladi. Shuning uchun deploy'ni HQ kuryerlari buyurtma olmayotgan paytda qiling yoki servislar yangilangach 211 ning INSERT'ini (`HQ_COURIER_COVERAGE_GRANDFATHER_UP_SQL`) psql bilan bir marta qayta yurgizing. Deploy: logistics-service, api-gateway.

### 2026-11-05 — «Qo'shimcha xarajatli buyurtmalar» sahifasi (kuryer, filial menejeri, market) va kuryerga qaror xabari (GykuOz8f, migratsiya 1716000000210)

Ilgari qo'shimcha xarajat so'rovlarini faqat market dashboard'ida (oxirgi 100 ta) ko'rish mumkin edi: kuryer va menejer so'rovi tasdiqlangani, rad etilgani yoki yopilganini bilmasdi, «Tasdiq kutilmoqda» belgisi esa brauzer localStorage'ida edi (boshqa qurilmada yo'q). Tasdiqsiz yozilgan xarajat (market tasdig'i o'chiq) hech qayerda ko'rinmasdi. Endi bitta sahifa haqiqiy sahifalash bilan, belgi serverdan, qaror haqida kuryerga xabar.

✏️ **Kontrakt:**
- 🟢 [order] `GET /orders/extra-costs?tab=all|pending|approved|cancelled&page=&limit=` — rollar: courier, manager, market, market_operator (faqat o'qish). Admin / superadmin — **403**. Ko'rish doirasi faqat tokendan: kuryer — o'zi yozganlari; menejer — o'z filiali kuryerlarining so'rovlari (so'rov paytidagi filial) va o'zi yozganlari (filialsiz menejer — faqat o'zinikilari); market — o'z marketi; operator — biriktirilgan marketi (biriktirilmagan — 403). `tab` sukut `all`, noma'lum — **400 «Noto'g'ri tab»**; `limit` — 10 / 25 / 50 / 100. Javob: `data: { items, total, page, limit, total_pages, totalPages, from, to, has_next, hasNext, has_prev, hasPrev, counts: { all, pending, approved, cancelled } }` — `total` tanlangan tab soni, `counts` — har tab soni. Tartib: `createdAt` DESC, `id` DESC. Tablar: `pending` — market qaror qilmagan; `approved` — tasdiqlangan, avtomatik tasdiqlangan va tasdiqsiz yozilgan; `cancelled` — `rejected` + `void`; `reversed` faqat `all` da. O'chirilgan so'rov va o'chirilgan buyurtmaniki chiqmaydi.
- 🟢 [order] `items[]` — `GET /orders/extra-cost-approvals` qatori maydonlari (`order_number`, `requested_by {id, name}`, `status`, `auto_approved`, `auto_approve_at`, `decided_at`, `decision_comment`, `reject_reason`, `closed_reason`, `closed_at`, ...) + `immediate`, `order_status`, `customer: { name, phone } | null` (kartada telefon yo'q bo'lsa — buyurtmaning qo'shimcha raqami), `market: { id, name } | null` (telefonsiz), `proof_count`, `reject_reason_label`. Ism / mijoz o'qilmasa — `null`, sahifa baribir qaytadi.
- 🟢 [order] `GET /orders/extra-costs/:id/proofs/:index` — isbot fayli baytlari (`index` 0 dan `proof_count - 1` gacha), rollar yuqoridagidek. Ko'rish qoidasi ro'yxat bilan bir xil: ko'rinmaydigan so'rov — **404 «So'rov topilmadi»**, raqam oraliqdan tashqari — **404 «Isbot fayli topilmadi»**. Sarlavhalar `GET /files/:key/content` bilan bir xil (`Content-Type` fayl turi, `Cache-Control: private, max-age=300`, `X-Content-Type-Options: nosniff`). Kutilayotgan / rad etilgan / yopilgan so'rov isboti va market operatori uchun ham ishlaydi — blob sifatida oling.
- 🟢 [order] Buyurtma obyektida `pending_extra_cost_approval: { id, action, amount, created_at, auto_approve_at } | null` — `GET /orders`, `GET /orders/courier/orders`, `GET /orders/:id` va QR javoblarida. Faqat buyurtma `waiting` va ochiq (`pending`) so'rov bo'lsa to'ldiriladi, aks holda `null`.
- ✏️ [order] So'rov qatorida yangi `immediate: boolean` (`GET /orders/extra-cost-approvals` da ham). `true` — market tasdig'isiz darhol yozilgan xarajat: faqat market tasdig'i o'chiq (`extra_cost_requires_approval = false`) bo'lganda sotish / bekor qilish / qisman sotish `extraCost > 0` bilan bajarilsa (eski ma'lumotdan ko'chirilganlari ham — migratsiya 210): `status: 'approved'`, `decided_by_user_id: null`, `auto_approved: false`. ⚠️ `GET /orders/extra-cost-approvals?status=approved` endi bunday qatorlarni ham qaytaradi — «Tasdiqsiz yozildi» deb ko'rsating. Orqaga qaytarishda boshqa tasdiqlanganlar kabi `reversed` bo'ladi.
- 🟢 [notification] So'rov yozgan kuryer / menejerga yangi turlar (in-app + realtime + Telegram DM, «🌐 Kabinetda ochish» tugmasi bilan; `link` — sahifaning tegishli tabi; `data: { approval_id, order_id, order_number, action, amount, status, telegram_cabinet_link }`; guruh `extra_cost:<approval_id>`; foydalanuvchi sozlamada o'chira oladi). Xabar qaror (yoki yopilish) bilan bitta tranzaksiyada yoziladi. Har bir yopilishda yuboriladi: yangi so'rov eskisini almashtirgan, buyurtma boshqa yo'l bilan bajarilgan, orqaga qaytarilgan, qisman sotuv qoldig'i asosiy buyurtmaga qo'shilgan, tasdiqni bajarib bo'lmagan. `reversed` va tasdiqsiz (`immediate`) qator uchun xabar yo'q:
  - `order.extra_cost_approved` — «✅ EL-…: qo'shimcha xarajat tasdiqlandi» / «10 000 so'm qo'shimcha xarajat tasdiqlandi.» (avtomatik bo'lsa: «… Market 24 soat ichida javob bermadi — avtomatik tasdiqlandi.»), `link: /extra-costs?tab=approved`;
  - `order.extra_cost_rejected` — «❌ EL-…: qo'shimcha xarajat rad etildi» / «10 000 so'm qo'shimcha xarajat rad etildi — <sabab>[: <izoh>]. Buyurtma kutilmoqda holatida qoldi: qayta soting yoki bekor qiling.», `link: /extra-costs?tab=cancelled`;
  - `order.extra_cost_voided` — «⚪ EL-…: qo'shimcha xarajat so'rovi yopildi» / «10 000 so'm — <yopilish sababi>», `link: /extra-costs?tab=cancelled`.

**Migratsiya `1716000000210-ExtraCostImmediateRows`:** `order_extra_cost_approvals.immediate boolean NOT NULL DEFAULT false` va indekslar `IDX_EXTRA_COST_REQUESTER_CREATED`, `IDX_EXTRA_COST_BRANCH_CREATED`. Eski ma'lumot: o'chirilmagan, ijro bo'lgan holatdagi (sotilgan / to'langan / bekor / yopilgan / marketga qaytgan), `extra_cost > 0` va `approved` so'rovi yo'q har bir buyurtmaga bitta `immediate` qator — kim / qachon / qaysi amal `order_tracking` dagi oxirgi «kutilmoqda» → sotildi / to'landi / qisman / bekor o'tishidan (yozgan id raqam bo'lishi shart), filial — yozgan xodimning hozirgi filiali, isbot — `orders.proof_files`, `operation_payload: {"backfill": true}`. Mos o'tish topilmagan yoki undan keyin orqaga qaytarilgan (keyin «kutilmoqda» ga o'tgan yoki «Rollback to …») buyurtma o'tkazib yuboriladi; sonlar logga yoziladi (`[migration 210] …`). Qayta yurgizish hech narsani o'zgartirmaydi; `down()` — `immediate` qatorlar, indekslar va ustun olib tashlanadi.

→ **Frontendda:** `/extra-costs` sahifasi (kuryer, menejer, market; operator — tugmalarsiz), menyuda «Qo'shimcha xarajatli buyurtmalar», tab sonlari `data.counts` dan, isbot — yangi route orqali blob; «Tasdiq kutilmoqda» belgisi localStorage o'rniga `order.pending_extra_cost_approval` dan; dashboard tasdiqlanganlarida `immediate` qatorlar ajratiladi.

### 2026-11-05 — Investor: «Ulush (%)» (BeePost investor formasi, migratsiya 1716000000209)

BeePost «Investor yaratish» formasidagidek investor yozuvida kelishilgan ulush saqlanadi. Foyda hisobi o'zgarmadi (avtomatik foyda hisobi — alohida ish).

✏️ **Kontrakt:**
- 🟢 [investor] `POST /investor-users` — ixtiyoriy `share_percent` (0..100, ko'pi bilan 2 kasr). Login'ga emas, shu telefondagi investor yozuviga yoziladi; noto'g'ri qiymat (101, -1, 12.345) → **400, login yaratilmaydi**.
- 🟢 [investor] `POST /investors` — ixtiyoriy `share_percent`; `PATCH /investors/:id` — `share_percent` (`null` — tozalash).
- 🟢 [investor] `GET /investors`, `GET /investors/:id` — yozuvda `share_percent` (son yoki `null`).
- 🟢 [investor] `GET /investors/me`, `GET /investors/me/dashboard` — `data.investor.share_percent` (son yoki `null`). Investor o'z ulushini ko'radi.

**Migratsiya `1716000000209-InvestorSharePercent`:** `investor_schema.investors.share_percent NUMERIC(5,2) NULL`. Mavjud investorlarda `null`, qayta yurgizish hech narsani o'zgartirmaydi; `down()` ustunni olib tashlaydi.

→ **Frontendda:** «Foydalanuvchi qo'shish» → Investor formasida «Ulush (%)» maydoni, sana maydoni nomi «Boshlanish sanasi»; kabinetdagi «Ulush» kartasi kelishilgan ulushni ko'rsatadi (yo'q bo'lsa — oxirgi davr stavkasi); OPS → Investorlar ro'yxatida «Ulush» ustuni.

### 2026-11-05 — Qo'shimcha xarajat: market 24 soat javob bermasa avtomatik tasdiqlanadi (AFZaUUi5, migratsiya 1716000000208)

Ilgari avtomatik tasdiq faqat `EXTRA_COST_AUTO_APPROVE_MINUTES` to'ldirilganda ishlardi; bo'sh (test va prod) — o'chiq edi va javobsiz so'rov cheksiz «kutilmoqda» qolardi. Endi sukut 24 soat (Dilshod qarori 2026-11-05), env bilan o'zgartiriladi.

✏️ **Kontrakt:**
- ✏️ [order] `auto_approve_at` endi kutilayotgan (`pending`) so'rovda doim to'ldirilgan: so'rov vaqti + 24 soat. Avtomatik tasdiq yoqilgan paytda 24 soatdan eski bo'lib ochiq turgan so'rovlarda — yoqilgan paytdan + 24 soat. Avtomatik urinish texnik xato bilan kechiktirilgan bo'lsa — keyingi urinish vaqti. Yopilgan so'rovda `null` (avvalgidek).
- 🟢 [order] Muddatdan 10 daqiqa oldin eslatma (`order.extra_cost_reminder`) va tasdiqdan keyin `order.extra_cost_auto_approved` — avvalgidek; `auto_approved=true` bilan `GET /orders/extra-cost-approvals?auto_approved=true` da chiqadi.
- ✏️ [order] Avtomatik tasdiq eslatmadan kamida 10 daqiqa keyin bo'ladi: muddati o'tgan, lekin eslatma olmagan so'rov (masalan, servis uzoq to'xtab turgan) avval eslatma oladi, tasdiq — 10 daqiqadan keyin. Bunday holatda `auto_approve_at` ham eslatma + 10 daqiqani ko'rsatadi (oddiy holatda — so'rov vaqti + 24 soat).
- 🟢 [order] Avtomatik tasdiq qo'lda tasdiq bilan bir yo'l (darvoza, sotuv bilan bitta tranzaksiya): amalni bajarib bo'lmasa so'rov sababi bilan `void`, qayta urinilmaydi; texnik xatoda (timeout / 5xx) so'rov `pending` qoladi, keyingi urinish 15 → 30 → … ≤ 360 daqiqadan keyin.

**Migratsiya `1716000000208-ExtraCostAutoApproveFrom`:** ustunlar `auto_approve_from` (muddat boshi, sukutsiz NULL), `auto_attempts`, `auto_retry_at` va indeks; mavjud qatorlar o'zgarmaydi. Muddat boshini order-service skaneri so'rovni birinchi ko'rganda bir marta belgilaydi: 24 soatdan eski ochiq so'rov — o'sha payt (eslatma qaytadan yuboriladi), qolgani — `createdAt`. Nechta ochiq so'rov ekani logga yoziladi, qayta yurgizish hech narsani o'zgartirmaydi; `down()` indeks va ustunlarni olib tashlaydi.

→ **Frontendda:** 🟢 o'zgarish shart emas — market dashboard'idagi «… gacha javob berilmasa — avtomatik tasdiqlanadi» qatori (`ExtraCostApprovals`) endi har bir kutilayotgan so'rovda chiqadi.

### 2026-11-05 — Market kassasi qarzga ishlashi: market bo'yicha toggle (migratsiya 1716000000207)

Ilgari marketga qarzdan ortiq to'lab bo'lmasdi: «To'lov miqdori marketga qarzdan oshib ketdi» (400). Endi admin/superadmin market sozlamasida «Kassa qarzga ishlaydi» ni yoqsa, shu marketga qarzdan ortiq to'lash mumkin — market kassasi manfiyga tushadi (market bizga qarzdor), ortig'i keyingi buyurtmalarga hisoblanadi. Sukut — hamma market uchun o'chiq, avvalgi xulq.

✏️ **Kontrakt:**
- [identity] Market obyektida yangi maydon `cashbox_debt_enabled: boolean` (sukut `false`) — `GET /users/:id` va boshqa market javoblarida.
- [gateway] `PATCH /admin/markets/:id` endi `cashbox_debt_enabled` ni ham qabul qiladi (faqat admin/superadmin; market o'zi yoki menejer — 403). Tanada `extra_cost_enabled`, `extra_cost_requires_approval`, `cashbox_debt_enabled` dan kamida bittasi bo'lishi kerak.
- [finance] Marketga to'lov (`POST /finance/cashbox/payment/market`) va kuryerning «Marketga o'tkazma» (`click_to_market`) — yoqilgan market uchun qarzdan oshsa ham o'tadi; o'chiq bo'lsa xato avvalgidek.

🔧 **Frontend:** market tafsilotida admin/superadmin uchun «Kassa qarzga ishlaydi» toggle'i (`PATCH /admin/markets/:id { cashbox_debt_enabled }`).

### 2026-11-05 — Qo'shimcha xarajat so'rovi «kutilmoqda» bo'lib osilib qolmaydi, tasdiq bir martada yoziladi (hwTkXsGi, migratsiya 1716000000206)

Ilgari kuryer xarajat bilan sotib, keyin xarajatsiz qayta sotsa (yoki ommaviy sotuv / bot / tasdiq o'chiq market), eski so'rov «kutilmoqda» qolardi: market tasdiqlasa 400, kuryerni o'tkazish va filialdan chiqarish 409 bilan to'silardi. Orqaga qaytarishda ham ochiq so'rov qolib, keyin tasdiqlansa eski amal eski xarajat bilan qayta bajarilardi. Tasdiq esa ikki bo'lakda yozilardi (avval «tasdiqlandi», keyin sotuv): oraliqda jarayon to'xtasa, so'rov «tasdiqlandi», sotuv esa yo'q qolardi.

✏️ **Kontrakt:**
- [order] So'rov holatlariga ikkitasi qo'shildi: `void` — «Bekor bo'ldi» (market qaror qilmagan; amal boshqa yo'l bilan bajarilgan, buyurtma orqaga qaytarilgan, yangi so'rov eskisini almashtirgan yoki tasdiqni bajarib bo'lmagan) va `reversed` — «Teskari qaytarildi» (tasdiqlangan xarajatli buyurtma orqaga qaytarilgan; pul hozirgidek qaytariladi). Yangi maydonlar `closed_reason` (sabab matni) va `closed_at` (boshqa holatlarda `null`). `GET /orders/extra-cost-approvals?status=` endi `void` va `reversed` ni ham qabul qiladi.
- ⚠️ [order] `POST /orders/extra-cost-approvals/:id/approve` va `/reject`: yakunlangan so'rovga **409** «Bu so'rov allaqachon yakunlangan» (ilgari 400). Tasdiqlashda buyurtma endi «kutilmoqda» bo'lmasa yoki so'rov ochilgandan keyin holati o'zgargan bo'lsa (masalan sotilib, orqaga qaytarilgan) yoki amalni bajarib bo'lmasa (biznes xatosi 400/403/404/409), so'rov sababi bilan `void` bo'ladi va 409 «Bu so'rov allaqachon yakunlangan — <sabab>». Faqat infratuzilma xatosida (timeout, 5xx) javob o'zgarmaydi va so'rov `pending` qoladi — qayta tasdiqlash mumkin.
- ✏️ [order] Yangi so'rov eskisini almashtirganda eskisi `rejected` emas, `void` (market rad etmagan; `decided_*` bo'sh). Aynan shu so'rov qayta yuborilsa eski so'rov faqat u hali tasdiqlab bo'ladigan bo'lsa (ochilgandan keyin buyurtma holati o'zgarmagan) va o'sha foydalanuvchiniki bo'lsa qaytadi; aks holda eskisi `void`, yangisi ochiladi (202, yangi `approval.id`).
- ✏️ [order] `POST /orders/sell/:id`, `/cancel/:id`, `/partly-sell/:id` xarajat bilan: filial ma'lumoti, menejer ruxsati, pochta yoki yetkazish narxi dvigateli javob bermasa — endi **503** «… o'qib bo'lmadi / javob bermadi — birozdan so'ng qayta urinib ko'ring» (ilgari noto'g'ri 403 «ruxsat berilmagan» / 400 «biriktirilmagan» / 400 «maksimal …» / 400 «tarif ulushni qoplamaydi»). Faqat timeout / 5xx — aniq 4xx javob (pochta topilmadi, dvigatel 400) va o'chirilgan menejer avvalgidek 400 / 403. Tasdiqni qayta ijroda bunday xato so'rovni `void` qilmaydi — `pending` qoladi.
- ✏️ [order] Tasdiqlashda «Market / Kuryer / Menejer topilmadi» (404): market yoki so'rov yozgan xodim identity'da haqiqatan o'chirilgan bo'lsa — so'rov `void` + 409; bor bo'lsa (xizmat javob bermagan) — so'rov `pending` qoladi, xato avvalgidek. «… kassasi topilmadi» — doim `pending`.
- 🆕 [order] Bitta buyurtmada bir vaqtda faqat bitta ochiq so'rov. Parallel ikkinchi so'rov — 409 «Bu buyurtmaga shu payt boshqa qo'shimcha xarajat so'rovi ochildi — qaytadan urinib ko'ring».
- ✏️ [order] Kuryerni o'tkazish tekshiruvi (`pending_extra_cost_approvals`) faqat buyurtmasi hali «kutilmoqda» va shu kuryerda turgan so'rovlarni sanaydi.

**Migratsiya `1716000000206-ExtraCostApprovalVoidReversed`:** ustunlar `closed_reason`, `closed_at`, `closed_by_user_id`; buyurtmasi endi «kutilmoqda» bo'lmagan `pending` → `void`; «tasdiqlandi», lekin buyurtma hali «kutilmoqda» va amal yozilmagan so'rovlar → `pending` (market qayta tasdiqlaydi; shu buyurtmada boshqa ochiq so'rov bo'lsa yoki so'rovdan keyin buyurtma holati o'zgargan bo'lsa — `void`); takroriy ochiq so'rovlardan eng yangisi qoladi; so'ng partial unique indeks. Nechta qator o'zgargani logga yoziladi, qayta yurgizish hech narsani o'zgartirmaydi; `down()` indeks va ustunlarni olib tashlaydi.

→ **Frontendda:**
- 🔧 Holat yorliqlari: `void` — «Bekor bo'ldi», `reversed` — «Teskari qaytarildi»; `closed_reason` ni izoh sifatida ko'rsatish (GykuOz8f sahifasida qilinadi).
- 🟢 Tasdiqlash/rad etish tugmalari 409 yoki «allaqachon yakunlangan» matnini allaqachon «yakunlangan» deb taniydi — o'zgarish shart emas. Telegram ✅/❌ ham shu matnni tanib tugmalarni olib tashlaydi.

### 2026-11-05 — Qo'shimcha xarajat faqat butun so'm (iMNLvs06, migratsiya 1716000000205)

Ilgari `extraCost` ga faqat `@IsNumber` qo'yilgan edi: API orqali 1500.5 o'tib, so'rov `amount` ga kasr bo'lib yozilardi. Market tasdiqlaganda `orders.extra_cost` (int) ga yozilmay, so'rov abadiy «kutilmoqda» qolardi (tasdiq o'chiq marketda esa sotuvning o'zi yiqilardi).

✏️ **Kontrakt:** `POST /orders/sell/:id`, `POST /orders/cancel/:id`, `POST /orders/partly-sell/:id` — `extraCost` endi butun, manfiy bo'lmagan so'm (BeePost kabi). Kasr qismi tashlanadi (`1500.5` → `1500`, `"9999.5"` → `9999`); raqam bo'lmagan qiymat — 400 «Qo'shimcha xarajat butun son (so'm) bo'lishi kerak»; manfiy — 400 «Qo'shimcha xarajat manfiy bo'lishi mumkin emas» (ilgari jimgina 0 qilinardi). order-service ham kesadi (RMQ chaqiruvlari uchun).

**Migratsiya `1716000000205-TruncFractionalExtraCostApprovals`:** kutilayotgan (`pending`) so'rovlardagi kasr `amount` va `operation_payload.extraCost` butun songa keltiriladi; yakunlangan so'rovlarga tegilmaydi, qayta yurgizish xavfsiz, `down()` bo'sh.

→ **Frontendda:** 🟢 o'zgarish shart emas — pul maydoni (`TextInput mode="money"`) baribir faqat raqam yuboradi.

### 2026-11-04 — HQ filialiga viloyat: Toshkent shahri (migratsiya 1716000000204, anKpzwxk 4-qaror)

anKpzwxk 4-qarori: «HQ kuryerlari faqat HQ joylashgan viloyat buyurtmalarini oladi». Qoida HQ filialining `region_id` sini o'qiydi; u bo'sh bo'lsa HQ kuryeriga hech narsa berilmaydi (400 `branch_region_missing`). HQ esa viloyatsiz yaratiladi va admin UI uni belgilay olmaydi. Ega: HQ — Toshkent shahrida.

**Migratsiya `1716000000204-HqBranchRegion`:** viloyati BO'SH HQ filialiga Toshkent shahri (SOATO `1726`) yoziladi. Qo'lda qo'yilgan viloyat ustidan yozilmaydi, boshqa qatorlarga tegilmaydi, qayta yurgizish hech narsani o'zgartirmaydi; `down()` bo'sh.

→ **Frontendda:** 🟢 o'zgarish shart emas. Deploydan keyin HQ kuryeri faqat Toshkent shahri buyurtmalarini oladi (boshqa viloyat — 403 `hq_courier_region_only`, matn tayyor).
- 🟢 Bo'sh bazada (`db:prepare`) HQ migratsiyalardan keyin yaratiladi — u yerda HQ viloyati qo'lda beriladi.

### 2026-11-04 — Filial menejeri: «Bu buyurtma kelmagan — qaytarish so'rovi» (o'tkazma pochtasida, kuryerniki kabi)

Ega talabi: HQ filialga pochta jo'natganda, filial menejeri hali to'liq qabul qilinmagan (SENT) pochtadagi kelmagan buyurtmani belgilay olsin — kuryer o'z pochtasida qilgandek.

**Qoida:** endpoint o'sha — kuryer o'z SENT pochtasida (o'zgarmagan) VA manzil filial **menejeri** o'z filialiga jo'natilgan SENT o'tkazma pochtasida (`courier_id` bo'sh yoki `'0'`). Boshqa hamma (registrator, filial akkaunti, boshqa filial menejeri, market, admin) — 403. Buyurtma yo'lda qoladi, `return_requested: true` bo'ladi va **HQ** «Qaytarish so'rovlari» ro'yxatiga tushadi (filial menejerining o'z ro'yxatiga emas). HQ tasdiqlasa — buyurtma HQ omboriga **dispatch oldidagi holatida** qaytadi: `received`, holder HQ, o'tkazma pochtasi hududining HQ «Yangi» (NEW) pochtasida — HQ uni o'sha (yoki shu viloyatdagi boshqa) filialga oddiy jo'natish bilan qayta yubora oladi; rad etsa — o'tkazma pochtasida qoladi va filial uni qabul qiladi. Pochtani tasdiq yopadi (qolganini filial qabul qilgan bo'lsa — `received`). Pochta qisman qabul qilinganda qolgan buyurtmalar ham (avvaldan `return_requested`) endi shu HQ ro'yxatida chiqadi. Marketga qaytarish belgisi (initiate-return, `return_reason` bor) bu ro'yxatga kirmaydi.

**Endpointlar:**
- ✏️ [logistics] `POST /post/:postId/orders/:orderId/return-request` — rollar: `courier`, `manager` (body yo'q, javob shakli o'zgarmagan: `{ order_id, post_id, return_requested: true, already_requested, remaining_receivable }`). Menejer uchun: 403 `reason: 'return_request_not_allowed'` — pochta uning filialiga jo'natilmagan / kuryer pochtasi; 404 — pochta yo'q; 400 — pochta qabul qilingan yoki buyurtma yo'lda emas; 409 — buyurtma boshqa pochtada / filial pochtasi hisobida emas / shu orada o'zgargan; 409 `reason: 'market_return_requested'` — buyurtmada marketga qaytarish so'rovi turibdi. Qayta bosish — idempotent (`already_requested: true`).
- ✏️ [logistics] `GET /post/return-requests/list` — HQ doirasida (SA/admin/HQ registratori va menejeri) filial o'tkazmasi so'rovlari alohida guruhda: `{ courier: null, courier_id: null, source: 'branch_transfer', branch_id, orders }`. Kuryer guruhlari o'zgarmagan. `approve` / `reject` shu qatorlarni ham qabul qiladi (manzil filial menejeri o'zi tasdiqlay olmaydi — 403).
- ✏️ [logistics] `POST /post/return-requests/approve` / `reject` (kuryer va filial qatorlari) — shu orada qabul qilingan yoki boshqa xodim ko'rib chiqqan buyurtma yozilmaydi va `skipped_order_ids` da qaytadi (avval eskirgan surat bilan yozilardi); tanlanganlarning hammasi shunday bo'lsa — 409 «sahifani yangilang». Javob shakli o'zgarmagan.
- 🆕 [order] tracking action `branch_return_requested` (`from_status` = `to_status` = `on the road`), `metadata: { post_id, branch_id }`, `description`: «Filial menejeri buyurtma filialga kelmaganini bildirdi — qaytarish so'rovi yuborildi» (kuryer qatori `courier_return_requested` — o'zgarmagan). Faoliyat jurnalida (`logistics.return_request`) `metadata: { post_id, branch_id, source: 'branch_not_arrived' }` — `source` tracking metadata'sida yo'q.
- ✏️ [order] HQ tasdig'i (filial o'tkazmasi) tarixda oddiy holat qatori: `on the road → received`, izoh «Qaytarish so'rovi tasdiqlandi — filialga kelmagan buyurtma HQ omboriga qaytarildi (qayta jo'natish mumkin)».

**Frontendda:** menejer o'z filialiga kelgan SENT o'tkazma pochtasida har qabul qilinmagan buyurtma ostida kuryerdagi kabi tugma; so'rov yuborilganlar qabul ro'yxatidan chiqadi (`GET /post/orders/:id` qatorida `return_requested`). HQ «Qaytarish» sahifasida `source: 'branch_transfer'` guruhini kuryer o'rniga filial nomi bilan ko'rsatish mumkin (hozirgi sahifa ham ishlaydi — «noma'lum kuryer» guruhida chiqadi).

### 2026-11-04 — AI buyurtma: almashtirish (kafolat) eski buyurtmaga bog'lanadi (Telegram bot, BeePost kabi)

AI matnda almashtirish/kafolatni topsa (`is_replacement: true`), backend telefonning oxirgi 9 raqami bo'yicha shu marketning eski buyurtmasini topib, eng yangisini avtomatik tanlaydi. Telegram bot endi almashtirish buyurtmasini yaratadi (ilgari rad etardi).

- ✏️ [gateway] `POST /orders/ai-parse` — faqat `is_replacement: true` preview'da yangi kalitlar:
  - `replacement_lookup: 'found' | 'not_found' | 'taken' | 'unavailable'` — `found`: eski buyurtma bog'landi; `not_found`: mos eski buyurtma yo'q (yoki telefon 9 raqamdan kam) — oddiy buyurtma; `taken`: nomzodlar hammasi shu xabardagi oldingi almashtirishga bog'landi; `unavailable`: qidiruv ishlamadi (xato/timeout) — bu "topilmadi" EMAS;
  - `replaced_order_id: string | null` — eng yangi (yaratilgan vaqt) mos eski buyurtma, faqat `found` da. Bitta eski buyurtma bitta xabarda faqat bir preview'ga bog'lanadi;
  - `replacement_candidates: { id, order_number, created_at, items, total_price }[]` — ko'pi bilan 10 ta, yangisi birinchi. `order_number` — `EL-…`, `created_at` — ISO, `items` — «Atir 50 ml ×2, Krem ×1» matni. Mijoz ma'lumoti yo'q;
  - `replacement_candidates_total: number` — barcha mos eski buyurtmalar soni (10 dan ko'p bo'lishi mumkin).
  - Nomzodlar `GET /orders/replaceable` bilan ayni qoidada: shu market (market operatori — o'z marketi), sold/paid/partly_paid, hali almashtirilmagan. Faqat telefonining oxirgi 9 raqami AYNAN teng mijozlar olinadi (raqami ichida shu raqamlar bor begona mijoz emas). Qidiruv ishlamasa preview baribir qaytadi (`replacement_lookup: 'unavailable'`).
  - Eski buyurtma bog'lansa shu preview'ning `issues` idan `price_missing` / `price_confirm` olib tashlanadi va `ready` qayta hisoblanadi. `total_price` o'zgarmaydi (bo'sh bo'lishi mumkin). Oddiy (almashtirishsiz) preview o'zgarmagan.
- ✏️ [gateway] `POST /orders/ai-confirm` — `orders[i].replaced_order_id` (ixtiyoriy, raqamli id; `POST /orders` dagi qoida, aks holda 400). Shu maydon bo'lsa `total_price` ni yubormasa ham bo'ladi — buyurtma 0 narx bilan yaratiladi (bepul almashtirish). Eski buyurtma begona/yetkazilmagan/allaqachon almashtirilgan bo'lsa — o'sha buyurtma natijasi `ok: false, code: 'create_failed'` va sababi. Dublikat imzosiga ham kiradi: faqat eski buyurtmasi farq qiladigan ikki almashtirish ikkalasi yaratiladi. `openapi.json` qayta yaratildi (`total_price` sxemada endi ixtiyoriy, `replaced_order_id` qo'shildi).

→ **Frontendda:** 🟢 o'zgarish shart emas — veb AI sahifasi yangi kalitlarni o'qimaydi va almashtirishni avvalgidek oddiy buyurtma qilib yuboradi. Ixtiyoriy: AI kartasida «Almashtirish — eski EL-… o'rniga» ko'rsatib (`replacement_lookup === 'found'`), `replaced_order_id` ni ai-confirm'ga yuborish (nomzodni almashtirish — `replacement_candidates` dan).

Migratsiya yo'q. Deploy: api-gateway, notification-service (birga).

### 2026-11-04 — Odam ismida har so'zning bosh harfi katta (kichik kiritilsa ham)

Ega talabi: «Ism so'ragan har qanday joyda birinchi harf katta bo'lsin — biz kichik kiritsak ham katta bo'lsin».

**Qoida** (umumiy yordamchi `normalizePersonName`, `libs/common/src/text/person-name.ts`; Elchi-Frontend'da ham ayni qoida):
- Faqat **odam ismlari**: mijoz (qabul qiluvchi) va xodim rollari — superadmin, admin, menejer, registrator, logist, kuryer, investor (login va investor yozuvi), market operatori, buyurtmadagi yozilgan operator ismi. **Market (biznes) nomi, eski filial hisobi (`branch`) nomi, mahsulot, filial, viloyat nomlari, izoh va manzilga qo'llanmaydi.**
- Har so'zning birinchi **harfi** katta qilinadi, qolgan harflar aynan kiritilganidek qoladi: «ali valiyev» → «Ali Valiyev», «o'tkir» → «O'tkir», «ALI» → «ALI», «mcDonald» → «McDonald», «иван петров» → «Иван Петров». So'zlar probel va defis bo'yicha ajratiladi: «abdulla-ugli» → «Abdulla-Ugli». So'z boshidagi harf bo'lmagan belgilar (qo'shtirnoq, qavs) o'tkazib yuboriladi: «"ali"» → «"Ali"».
- Chetdagi bo'shliqlar olib tashlanadi, ketma-ket bo'shliqlar bitta probelga aylanadi.
- **Eski yozuvlar ko'chirilmaydi** — faqat yangi yoki tahrirlangan ism. O'zgarmagan ism (forma hamma maydonni qayta yuborganda) tegilmaydi.

**Endpointlar** (javobdagi `name` endi keltirilgan qiymat):
- ✏️ [identity] Mijoz: `POST /orders` (forma), Telegram bot (`POST /orders/telegram/bot/create`), AI tasdiqlash, `POST /orders/external`, hamkor va tashqi sayt importi — hammasi `identity.customer.create` orqali, yangi mijoz ismi keltirib yoziladi. Mavjud mijoz (bot / hamkor / import yangilashi) va «Kartani ham yangilash» (`update_customer_card: true`) — ism faqat haqiqatan o'zgargan bo'lsa yoziladi. Faqat harf katta-kichikligi farqi («ali» ↔ kartada «Ali») o'zgarish hisoblanmaydi: `customer_card_changed_fields` da `name` chiqmaydi.
- ✏️ [identity] Xodim yaratish: `POST /admins`, `POST /registrators`, `POST /logists`, `POST /couriers`, `POST /managers`, `POST /investor-users`, `POST /market-operators` — `name` keltirib saqlanadi.
- ✏️ [identity] `PATCH /users/:id` va `PATCH /auth/my-profile` — `name` o'zgarsa keltiriladi. Nishon **market** yoki eski filial hisobi (**branch** — «Filial (eski rol)», nomi filial nomi) bo'lsa nom kiritilganidek qoladi (`POST /markets`, `PATCH /admin/markets/:id` ham o'zgarmagan). Rollar ro'yxati — umumiy `isPersonNameRole` (frontenddagi bilan ayni).
- ✏️ [investor] `POST /investors` va `PATCH /investors/:id` — investor nomi («Investor ismi», «Ism va familiya») keltirib saqlanadi. PATCH'da o'zgarmagan ism tegilmaydi.
- ✏️ [gateway] Buyurtmaning yozilgan `operator` matni («Operator ismi») — `POST /orders`, `POST /orders/ai-confirm` (veb AI paneli va Telegram bot) va `POST /orders/telegram/bot/create` da har so'z bosh harfi katta qilib saqlanadi: «sevinch» → «Sevinch». Bo'sh matn va tashqi integratsiya belgisi (`external_*`) tegilmaydi. Tanlangan operator (`operator_id`) va avtomatik to'ldirilgan so'rovchi ismi — identity'dagi ism (o'zgarishsiz).
- 🟢 Telefon bo'yicha mijoz qidirish/takror tekshiruvi o'zgarmagan. Buyurtmada mijoz ismi nusxasi yo'q (`order.customer` — identity kartasi), shuning uchun order-service o'zgarmagan.

→ **Frontendda:** 🟢 o'zgarish shart emas — backend saqlashda keltiradi. Ixtiyoriy: forma maydonida ham ayni qoida bilan ko'rsatish (saqlangandan keyin javobdagi `name` ni ko'rsating).

Migratsiya yo'q. Deploy: identity-service, investor-service, api-gateway.

### 2026-11-04 — «Almashtirish» (lQjt6sKP) frontendi: market operatori ham eski buyurtmani tanlaydi

- ✏️ [gateway] `GET /orders/replaceable` — `MARKET_OPERATOR` ham chaqira oladi (ilgari 403): market — operatorning identity `user.market_id` si (tanadagi/so'rovdagi `market_id` e'tiborsiz), marketga biriktirilmagan operator — 400. `POST /orders` dagi market aniqlash bilan bir xil.

→ **Frontendda:** buyurtma formasida «Almashtirish (ixtiyoriy)» bloki (`replaced_order_id`), kuryer sotish oynasida «Eski mahsulotni oldim» (`oldItemCollected: true`), «Almashtirish qaytarmalari» sahifasi (`GET /orders/replacement/returns`).

Migratsiya yo'q. Deploy: api-gateway.

### 2026-11-04 — Yangi menejerda «Sotish / bekor qilish» sukut bo'yicha yoqiq

Ega qarori: viloyat va aralash filial menejerida sotish/bekor qilish sukut bo'yicha yoqiq bo'lsin.

- ✏️ [identity] `POST /managers` — yangi menejer `can_sell_cancel: true` bilan yaratiladi (ilgari `false`, admin qo'lda yoqardi). `PATCH /users/:id/role` bilan menejerga o'tkazilgan foydalanuvchida ham `true` bo'ladi. Admin xohlasa `PATCH /users/:id { can_sell_cancel: false }` bilan o'chiradi. Mavjud menejerlarga tegilmagan; ustun sukuti (boshqa rollar) o'zgarmagan.

→ **Frontendda:** o'zgarish shart emas — foydalanuvchi tafsilotidagi «Sotish / bekor qilish» kaliti yangi menejerda yoqiq ko'rinadi.

Migratsiya yo'q. Deploy: identity-service.

### 2026-11-04 — Filialda faqat o'z filialining foydalanuvchilari: menejer `GET /users`, kuryer reytingi, filial dashboardi, fail-closed

Ega shikoyati: menejer va kuryerda hamma foydalanuvchilar ko'rinyapti (test: menejer /all-users «Hammasi 70 · Marketlar 33» — adminlar, boshqa filial menejerlari, logist, marketlar). Qoida: filialda faqat shu filialga tegishli foydalanuvchilar. Filialga yagona bog'lanish — `branch_users` (MANAGER / REGISTRATOR / COURIER); marketlarning filiali yo'q, shuning uchun menejer ko'rinishidan marketlar olib tashlandi (menejer `GET /users/:id` bilan market ochganda allaqachon 403 olardi).

**Endpointlar:**
- ⚠️ [gateway/identity] `GET /users` (MANAGER) — faqat o'z filialining faol `branch_users` a'zolari (o'zi, boshqa menejerlar, registratorlar, kuryerlar). Admin, logist, investor, operatorlar, boshqa filial xodimlari va **marketlar chiqmaydi**; `?role=market` (va `market_operator`, `admin`, `logist`…) — bo'sh sahifa. `meta.total`, `totalPages`, `totalUsers`, `totalMarket` (endi 0), `totalEmployees`, `countsByRole` — shu doirada (bitta shart). Ilgari («fix #3») faqat kuryer/filial roli cheklanardi, qolgan rollar butun tizimdan chiqardi.
  - Filialga biriktirilmagan menejer: **bo'sh sahifa** (200, `items: []`, meta shakli o'zgarmaydi, hamma son 0). Ilgari HQ'ga fallback qilinardi va amalda 403 qaytardi. HQ'ga fallback olib tashlandi.
  - SUPERADMIN / ADMIN — o'zgarish yo'q (hamma foydalanuvchi).
  - Menejer chaqiradigan boshqa joylar (/payments «Kim yaratgan» filtri, asosiy kassa «Maosh» oynasi `GET /users?limit=…`) endi faqat filial xodimlarini oladi. Xato bermaydi, faqat qatorlar kamroq.
- ✏️ [analytics] `GET /analytics/dashboard` (COURIER) — `topCouriers`, `myRank`, `myRanking` endi **faqat kuryerning o'z filiali kuryerlari** orasida (ilgari butun kompaniya, FE sarlavhasida esa filial nomi turardi). Tartib va javob shakli o'zgarmagan, `myRank` filial ichidagi o'rin. Filialga biriktirilmagan kuryer: `topCouriers: []`, `myRank: null`, `myRanking: null` (degraded emas). Filial a'zolari olinmasa: `topCouriers: []`, `failed_parts: ['topCouriers']`.
- ✏️ [analytics] `GET /analytics/dashboard` (MANAGER / REGISTRATOR / BRANCH) — `couriers` jadvali faqat filialning faol kuryerlari. Ilgari filialga tegib o'tgan pochtalarning har bir kuryeri chiqardi, boshqa filial kuryerlari ham. Filial a'zolari olinmasa: `couriers: null`, `failed_parts: ['couriers']`.
- ⚠️ [analytics] `GET /analytics/dashboard` (MANAGER / REGISTRATOR / BRANCH, filialga **biriktirilmagan**) — ilgari kompaniya bo'yicha dashboard qaytardi. Endi neytral javob: oddiy filial javobi bilan bir xil kalitlar, `orders` raqamlari 0 (registratorda moliyaviy maydonlarsiz), `markets` / `couriers` / `topMarkets` / `topBranches` bo'sh, `*Meta: null`, `branchDashboard: null`, `previous: null`, `series: null`, `degraded: false` va qo'shimcha `branch_assigned: false`. Filialni aniqlab bo'lmasa (branch-service xatosi) — avvalgidek 503.
- ⚠️ [gateway] `GET /couriers` (MANAGER / REGISTRATOR / BRANCH) — klient `branch_id` qiymati endi **doim e'tiborsiz**, faqat o'z filiali. Filialga biriktirilmagan so'rovchi **bo'sh sahifa** oladi (`items: []`, `meta: { page, limit, total: 0, totalPages: 1 }`). Ilgari klient `branch_id` si bilan istalgan filial kuryerlarini, `branch_id` siz esa barcha kuryerlarni olardi (menejerga kassa balanslari bilan). `branch_id` filtri faqat SUPERADMIN/ADMIN uchun. LOGIST yo'li o'zgarmagan.
- ⚠️ [gateway] `PATCH /users/:id`, `POST /users/:id/password/resend-sms`, `GET /users/:id/password/sms-status` (MANAGER) — nishon endi menejer filialining **faol `branch_users` a'zosi** bo'lishi shart (`GET /users/:id` bilan bir xil), identity'dagi «o'zi yaratgan» (`created_by`) sharti qo'shimcha bo'lib qoladi. Ilgari faqat `created_by` tekshirilardi: boshqa filialga o'tkazilgan kuryerni yaratgan menejer uni ko'ra olmasa-da (403), PATCH bilan parolini, telefonini, maoshini o'zgartira olardi. Endi bunday holat va filialga biriktirilmagan menejer — **403**. Menejer o'zini tahrirlashi (`:id` = o'zi) o'zgarmagan. SUPERADMIN / ADMIN — o'zgarish yo'q.
- ✏️ [gateway] `GET /finance/cashbox/user/:id` (menejer, o'z id si) — javobdagi `meta.couriers` **olib tashlandi** (ko'lamsiz edi: menejer yaratgan, boshqa filialga o'tkazilgan kuryerlarning to'liq qatori chiqardi). Frontend uni o'qimaydi; menejer kuryerlari — `GET /couriers`.
- ✏️ [analytics] `GET /analytics/dashboard` (MANAGER / REGISTRATOR / BRANCH va COURIER reytingi) — filial endi **doim bazadan** (`branch_users`), tokendagi `branch_id` ga ishonilmaydi. Filialdan chiqarilgan yoki boshqa filialga o'tkazilgan xodim token muddati tugashini kutmasdan darhol neytral javobni (`branch_assigned: false`) yoki yangi filial raqamlarini ko'radi. Javob shakli o'zgarmagan.

→ **Frontendda:**
- 🔧 Menejer /all-users: «Marketlar» tabi va market sonini olib tashlang (backend menejerga marketlarni qaytarmaydi, `countsByRole.market = 0`). Ro'yxatda faqat filial xodimlari (menejer, registrator, kuryer).
- 🟢 Kuryer dashboardi «Top kuryerlar»: kod o'zgarishi shart emas, sarlavhadagi filial nomi endi to'g'ri. `topCouriers` bo'sh bo'lsa karta yashiringan holda qoladi.
- 🟢 Ixtiyoriy: dashboard javobida `branch_assigned === false` bo'lsa «Siz hali filialga biriktirilmagansiz» deb ko'rsatish mumkin.

Migratsiya yo'q. Deploy: identity-service, analytics-service, api-gateway (branch-service — faqat izoh).

### 2026-11-04 — Buyurtma formasida «Operator» tanlovi (BeePost kabi), chekda operator ismi

Ega talabi: «Chekda operator ismi chiqmayapti, loyihada operatorni tanlash imkoni yo'q». Avval formada operator faqat erkin matn edi: buyurtmaga `operator_id` yozilmasdi (market yaratgan buyurtmada operator komissiyasi hisoblanmasdi), market operatorini tanlab bo'lmasdi.

**Qoida (BeePost bilan bir xil):**
- Tanlov ro'yxati — buyurtma marketining **faol, o'chirilmagan** market operatorlari, ism bo'yicha (katta-kichik harf farqsiz).
- Tanlangan operator buyurtmaning yakuniy marketiga tegishli va faol bo'lishi shart. Market — o'zi (token), market operatori — biriktirilgan marketi, qolganlar — tanadagi `market_id`. Superadmin/admin ham tekshiriladi.
- To'g'ri bo'lsa buyurtmaga `operator_id` va `operator` = operator ismi yoziladi. Yozilgan `operator` matni e'tiborsiz qoladi. Sotuvda operator komissiyasi shu `operator_id` bo'yicha yoziladi.
- Market operatori faqat o'zini tanlay oladi. Tanlamasa — avvalgidek o'zi.
- `operator_id` yuborilmasa hammasi avvalgidek: erkin `operator` matni; registrator va market operatori — o'zi (bo'sh matnga ismi yoziladi).
- Telegram bot, AI tasdiqlash, `POST /orders/external` va hamkor yo'llari o'zgarmagan (`POST /orders/external` da `operator_id` avvalgidek 400).

**Endpointlar:**
- 🆕 [identity] `GET /market-operators/selectable?market_id=<id>` — rollar: superadmin, admin, registrator, manager, branch, market, market_operator. Javob: `{ statusCode: 200, message, data: { items: [{ id: string, name: string }] } }`.
  - market: `market_id` ixtiyoriy, faqat o'ziniki (boshqasi → 400);
  - market_operator: `market_id` ixtiyoriy, faqat o'z marketi (boshqasi → 400, marketga biriktirilmagan → 400);
  - qolgan rollar: `market_id` majburiy (yo'q yoki raqam emas → 400);
  - boshqa rollar → 403.
- ✏️ [order] `POST /orders` — ixtiyoriy `operator_id` (raqamli satr; son ham qabul qilinadi, bo'sh satr = tanlanmagan). Xatolar (400): «Tanlangan operator bu marketga tegishli emas yoki faol emas» (begona market, nofaol, o'chirilgan, mavjud emas); «Market operatori faqat o'zini operator qilib tanlay oladi»; raqam emas — validatsiya xatosi. Rad etilsa mijoz ham, buyurtma ham yaratilmaydi.

→ **Frontendda:**
- 🔧 Yaratish formasida (superadmin, admin, manager, registrator, market, market_operator) «Operator» — `select`: ro'yxat `GET /market-operators/selectable` dan (market/market operatori — `market_id` siz, qolganlar — formada tanlangan market bilan; market almashsa ro'yxat va tanlov yangilanadi). Tanlanganda `operator_id` va ko'rsatish uchun ism; tanlanmasa yoki ro'yxat bo'sh bo'lsa — avvalgi erkin `operator` matni.
- 🔧 Market operatorida maydon avvalgidek o'z ismi (o'zgartirib bo'lmaydi); `operator_id` yubormasa ham bo'ladi.
- 🔧 Chek: «Jo'natuvchi: **Market** / Operator» — `order.operator` da ism bo'lsa; bo'sh bo'lsa faqat market.

Migratsiya yo'q. Deploy: identity-service, order-service, api-gateway.

### 2026-11-03 — Filial qamrovi qayta viloyat bo'yicha: filial istagan kuryeriga beradi, qabul va ko'rish faqat manzil filialda, begona QR yopiq (anKpzwxk)

Ega qarori (Trello anKpzwxk): 2026-11-02 dagi «tuman ↔ filial» biriktiruvi (`serving_branch_id`) qamrovni endi **belgilamaydi**. Qamrov — viloyat qoidasi.

**Qoida** (hamma joyda bir xil, `@app/common` `isOrderServedByBranch`):
- Buyurtmaning xizmat viloyati: tumanning `assigned_region ?? region_id` (tuman qatori yo'q — `order.region_id`).
- Oddiy filial xizmat viloyati o'z viloyatiga (`branch.region_id`) teng bo'lgan **hamma** buyurtmaga xizmat qiladi. Bir viloyatda bir nechta filial bo'lsa, ularning hammasi.
- Viloyati yo'q filial hech narsaga xizmat qilmaydi.
- HQ jo'natishda cheklanmaydi, lekin HQ **kuryeri** faqat HQ viloyati buyurtmasini oladi. Bundan tashqari HQ imtiyozli («eski filialda tugasin» va deploy paytidagi grandfather) buyurtmalarni ham oladi (pastga qarang).
- «Eski filialda tugasin» imtiyozlari (#619) endi faqat tumanning **viloyati** o'zgarganda yoziladi (`PATCH /district/:id`, tumanlarni birlashtirish). HQ ham imtiyoz oladi (tuman HQ viloyatidan ko'chganda).

**Xato kodlari** (`data.reason`; id'lar `data.details` da):

| HTTP | `data.reason` | Qayerda | Qachon |
|---|---|---|---|
| 400 | `region_mismatch` (🆕 kod; avval kodsiz 400) | `POST /branches/posts/:postId/dispatch`, `POST /branches/posts/:postId/reassign` | Pochta viloyati manzil filial viloyatiga teng emas. `details: { post_id, destination_branch_id, post_region_id, destination_region_id }` |
| 400 | `branch_region_missing` 🆕 (avval tekshiruv o'tkazib yuborilardi) | dispatch, reassign | Manzil filial yoki pochtaning viloyati yo'q. `details.missing`: `destination_branch_region` va/yoki `post_region`. Hech narsa jo'natilmaydi |
| 409 | `district_not_served_by_branch` | dispatch, reassign | Buyurtma xizmat viloyati manzil filialniki emas. `details.{order_ids, district_ids}` |
| 409 | `order_in_outgoing_batch` 🆕 | `POST /orders/assign-to-courier`, `POST /orders/scan-assign` (filial va HQ kuryeri) | Buyurtma partiyada (`current_batch_id`). «Buyurtma chiquvchi partiyada — kuryerga berilmaydi (avval partiyadan chiqaring)». `details.order_ids`. HQ kuryeri skanida matn — «Buyurtma paketga joylangan — …» (avval kodsiz 400) |
| 403 | `district_not_served_by_branch` | assign-to-courier, scan-assign | Boshqa viloyat (tranzit) buyurtmasi: «Boshqa viloyat buyurtmasi — kuryerga berilmaydi: #12, #13». Kuryer skanida partiyadan qabul qilingan bo'lsa: «… — posilka filialingizga qabul qilindi, lekin kuryerga berilmaydi …». `details.order_ids` |
| 403 | `hq_courier_region_only` 🆕 | assign-to-courier (HQ), scan-assign (HQ kuryeri) | Buyurtma HQ viloyatidan emas va HQ imtiyozi yo'q. `details.order_ids` |
| 400 | `branch_region_missing` 🆕 | assign-to-courier (HQ), scan-assign (HQ kuryeri) | HQ filialining viloyati yo'q. `details.branch_id` |
| 403 | `post_receive_manager_only` 🆕 | `PATCH /post/receive/:id` (HQ → filial o'tkazma pochtasi, `courier_id: '0'`) | Manzil filialning registratori, BRANCH akkaunti yoki kuryeri qabul qilmoqchi (faqat MENEJER). SUPERADMIN/ADMIN qabul qila oladi — activity log `logistics.post_receive_override`. `details.post_id`. Boshqa filial (HQ menejeri ham) — kodsiz umumiy 403 «Siz bu branch pochtasini qabul qila olmaysiz», ma'lumotsiz |
| 403 | `post_not_visible_to_courier` 🆕 | `GET /post/:id`, `GET /post/orders/:id`, pochta QR (`GET /post/scan/:id`, `GET /scan/:token` — `POST-…`) | Sof kuryer hali qabul qilinmagan (SENT) filial o'tkazma pochtasini ochdi. `details.post_id` |
| 403 | `new_posts_hq_only` 🆕 | `GET /post/new` («Yangi pochtalar») | So'rovchi HQ xodimi emas (SUPERADMIN, ADMIN, HQ registratori/menejeri bo'lmasa). Filial xizmati javob bermasa — 503 (kodsiz, qayta urinish) |
| 403 | `order_not_in_your_branch` 🆕 | `GET /orders/qr-code/:token` (to'liq va `?view=light`), `GET /scan/:token` (buyurtma tokeni) | Filial xodimi (MANAGER, REGISTRATOR, BRANCH) yoki HQ bo'lmagan filial kuryeri o'z filialida bo'lmagan buyurtmani ochdi: «Bu buyurtma sizning filialingizda emas». **Buyurtma ma'lumoti yo'q** |
| 403 | `branch_not_assigned` 🆕 | o'sha QR yo'llari | So'rovchi hech qaysi filialga biriktirilmagan: «Siz hech qaysi filialga biriktirilmagansiz — administratorga murojaat qiling». Kuryerga o'zidagi buyurtma baribir ko'rinadi |
| 503 | `branch_scope_unavailable` 🆕 | o'sha QR yo'llari | Filial, HQ yoki paketni aniqlab bo'lmadi — qayta urinish |

«Sizning filialingizda» (QR): mas'ul filial (`holder_branch_id ?? branch_id`) sizniki, yoki buyurtma sizning filialingizga jo'natilgan (SENT) paketda, yoki (kuryer) buyurtma sizda. HQ xodimi, HQ kuryeri, SUPERADMIN va ADMIN cheklanmaydi. HQ → filial pochtasi jo'natilganda buyurtma darhol manzil filialniki bo'ladi, shuning uchun hali qabul qilinmagan kelayotgan pochta buyurtmasi ham QR orqali ochiladi (pochtaning o'zi kuryerga ko'rinmaydi).

**Endpointlar:**
- ⚠️ [branch] `POST /branches/posts/:postId/dispatch`: buyurtma viloyatdagi istalgan filialga jo'natiladi (masalan, Urgut buyurtmasi «Samarqand filiali»ga ham, «Urgut filiali»ga ham). Viloyatsiz manzil yoki pochta — 400 `branch_region_missing` (avval tekshiruv o'tkazib yuborilardi).
- ✏️ [branch] `GET /branches/dispatch-destinations` (HQ jo'natish oynasi): viloyati yo'q filiallar ro'yxatda yo'q. Pochta viloyati bo'yicha (`region_id`) olingan ro'yxatdagi har filial (`has_manager: true`) — to'g'ri manzil: bir viloyatdagi filiallarning hammasi.
- ⚠️ [logistics] `POST /orders/assign-to-courier`, `POST /orders/scan-assign`: filial o'z viloyati buyurtmasini **istagan** kuryeriga beradi (tuman biriktiruvi talab qilinmaydi). Boshqa viloyat (tranzit) va partiyadagi buyurtma — yuqoridagi kodlar. HQ kuryeri — faqat HQ viloyati va HQ imtiyozli buyurtmalar. O'z WAITING yoki ON_THE_ROAD buyurtmasini qayta skanlash — avvalgidek idempotent 200.
- ⚠️ [logistics] `PATCH /post/receive/:id`: HQ → filial o'tkazma pochtasini faqat manzil filial menejeri (yoki SUPERADMIN/ADMIN) qabul qiladi. Kuryer pochtalari va skaner bilan qabul o'zgarmagan.
- ⚠️ [logistics] `GET /post` (sof kuryer): hali qabul qilinmagan filial o'tkazma pochtalari (`courier_id: '0'`, SENT) ro'yxatda yo'q (status filtri bilan ham). Ularni to'g'ridan-to'g'ri ochish — 403 `post_not_visible_to_courier`.
- ⚠️ [logistics] `GET /post/new` faqat HQ uchun.
- ⚠️ [gateway] Begona QR (`GET /orders/qr-code/:token`, `GET /scan/:token`): 403 `order_not_in_your_branch`, ma'lumotsiz.
- ✏️ [logistics] `PUT /branches/:id/districts` — **eskirgan** (`deprecated`). U faqat `serving_branch_id` ustunini yozadi, qamrovni o'zgartirmaydi. `coverage_exemptions` doim `{ created: 0, by_branch: [] }`; tuman buyurtmalari o'qilmaydi, ya'ni order-service ishlamasa ham 503 bo'lmaydi. `GET /branches/:id/districts` ham faqat ma'lumot uchun.

→ **Frontendda:**
- 🔧 Yuqoridagi yangi `data.reason` kodlari uchun xabarni ko'rsating (`message` tayyor matn). `order_not_in_your_branch` da buyurtma kartasini **ochmang**, faqat xabar.
- 🔧 Admin ekrani «Filial tumanlari» (`PUT /branches/:id/districts`) — yashiring yoki «ma'lumot uchun» deb belgilang: qamrovni endi tuman viloyati belgilaydi (`PATCH /district/:id` → `assigned_region`).
- 🔧 Kuryer ilovasida kelayotgan filial pochtalari ko'rinmaydi. Menejerda «Yangi pochtalar» bo'limi faqat HQ xodimlarida.
- 🔧 Filial pochtasini qabul qilish tugmasi faqat manzil filial menejeriga (registratorga — yo'q).

**Deploydan oldin (ops):**
- HQ filialiga viloyat bering. Aks holda HQ kuryeriga hech narsa berilmaydi (400 `branch_region_missing`). Tekshiruv: `SELECT id, name, region_id FROM branch_schema.branches WHERE type = 'HQ' AND is_deleted = false`. (2026-11-04: migratsiya `1716000000204` bo'sh HQ viloyatiga Toshkent shahrini yozadi — yuqoridagi yozuv.)
- Viloyati yo'q oddiy filiallar hech narsaga xizmat qilmaydi (jo'natish ham, kuryerga berish ham yo'q). Ro'yxat: `SELECT id, name FROM branch_schema.branches WHERE region_id IS NULL AND type <> 'HQ' AND is_deleted = false`.
- `serving_branch_id` boshqa viloyat filialini ko'rsatgan tumanlar endi o'z viloyati filiallariga xizmat qiladi.

**«Eski filialda tugasin» HQ uchun ham:** tuman HQ viloyatidan boshqa viloyatga ko'chsa, shu paytda HQ da yoki HQ kuryerida turgan, yoki HQ ga ketayotgan ochiq buyurtmalarga HQ imtiyozi yoziladi (HQ ning eski viloyat YANGI pochtasidagi qabul qilingan buyurtma ham). Hali HQ qabul qilmagan (NEW) market buyurtmasi imtiyoz olmaydi: u ko'chishdan keyin keladi va yangi qoidaga bo'ysunadi. HQ ularni HQ kuryeriga berishda davom etadi (assign-to-courier va scan-assign). Viloyati yo'q HQ imtiyoz olmaydi. Imtiyoz faqat kuryerga berishga ta'sir qiladi, jo'natishga emas. Bunday buyurtmani yangi viloyat filialiga jo'natish kerak bo'lsa, avvalgidek admin (SUPERADMIN/ADMIN) uni tumanning yangi viloyati YANGI pochtasiga ko'chiradi (`POST /district/:id/rehome-open-orders` yoki `PATCH /district/:id` da `rehome_open_orders: true`).

**Deploy paytida HQ kuryerlarida bo'lgan buyurtmalar** (grandfather): eski qoidada HQ kuryeri istalgan viloyat buyurtmasini olardi. Deploy paytida HQ mas'ul bo'lgan, holati `on the road` / `waiting` / `waiting_customer` (shuningdek WAITING ga qaytarilishi mumkin bo'lgan `cancelled` / `sold`) va HQ viloyatidan tashqaridagi buyurtmalar migratsiya 1716000000211 bilan HQ imtiyozini oladi (`source: 'hq_region_rule_deploy'`). Masalan, mijoz javob bermay qaytarilgan Zangiota buyurtmasini boshqa HQ kuryeriga berish mumkin (aks holda yagona chiqish bekor qilish edi). HQ omboridagi `received` / `new` buyurtmalar imtiyoz olmaydi: yangi qoida bo'yicha o'z viloyati filialiga jo'natiladi. Deploy paytida HQ viloyati hali yo'q bo'lsa, HQ dagi barcha shunday buyurtmalar imtiyozli bo'ladi va ops HQ viloyatini belgilagach ishlaydi.

Migratsiya yo'q (#620). HQ grandfather migratsiyasi `1716000000211` va uning deploy yo'riqnomasi — yuqoridagi 2026-11-06 yozuvida. Deploy: branch-service, logistics-service, api-gateway.

### 2026-11-03 — HQ ro'yxatchisi yaratgan buyurtma HQ «Qabul va yaratish»da ko'rinadi

Xato: HQ ro'yxatchisi (yoki HQ menejeri) market uchun yaratgan buyurtma `source: 'branch'`, `branch_id: HQ` bo'ladi. Superadmin/admin «Qabul va yaratish → Marketlar» filial manbali buyurtmalarni yashirgani uchun ular faqat «Buyurtmalar»da ko'rinib, HQ qabul qila olmasdi.

**Qoida (egasi qarori):** HQ ro'yxatchisi yaratgan buyurtma HQ ning hamma xodimiga (superadmin, admin, HQ ro'yxatchilari) «Marketlar» tabida, o'z marketi ichida ko'rinadi. Faqat HQ dan boshqa filialda yaratilgan (filial paketi bilan keladigan) YANGI buyurtmalar yashiriladi. Eski buyurtmalar ham (YANGI, paketsiz) o'zi ko'rinadi — ma'lumot o'zgarmaydi.

**Endpointlar (javob shakli o'zgarmagan):** `GET /orders/markets/new`, `GET /orders/markets/:marketId/new` (qidiruv bilan ham), «Qabul va yaratish» soni (`new_incoming`). Bekor qilinganlar ro'yxatlari o'zgarmagan. Market va market operatori ham o'z marketiga HQ ro'yxatchisi yaratgan YANGI buyurtmalarni shu ro'yxat va sonda ko'radi (`GET /orders` da avvaldan ko'rinardi).

### 2026-11-03 — Kuryer: «Bu buyurtma kelmagan — qaytarish so'rovi» (BeePost kabi)

Ega talabi: kuryer yangi pochtasidagi jismonan kelmagan buyurtma uchun qaytarish so'rovini yubora olsin.

**Qoida:** buyurtma yo'lda qoladi va `return_requested: true` bo'ladi (qisman qabuldagi so'rov bilan bir xil). U «Qaytarish» ro'yxatiga tushadi; tasdiqlansa — kelgan omboriga (HQ kuryeri → HQ, filial kuryeri → filial) qaytadi, rad etilsa — kuryerda qoladi. Pochta shu so'rovda yopilmaydi — tasdiq yopadi. Kuryer o'zi skanerlab olgan yoki qabul qilgan buyurtmaga — rad.

**Endpointlar:**
- 🆕 [logistics] `POST /post/:postId/orders/:orderId/return-request` (faqat kuryer, body yo'q). Javob `data`: `{ order_id, post_id, return_requested: true, already_requested, remaining_receivable }` (`remaining_receivable` — pochtada hali qabul qilinadigan, so'rovsiz yo'ldagi buyurtmalar). 404 — pochta kuryerniki emas; 400 — pochta qabul qilingan, buyurtma yo'lda emas yoki o'zi skanerlab olgan; 409 — buyurtma boshqa pochtada / kuryer hisobida emas / shu orada o'zgargan. Qayta bosish — idempotent (`already_requested: true`).
- 🆕 [order] tracking action `courier_return_requested` (`from_status` = `to_status` = `on the road`), `metadata: { post_id }`.

**Frontendda:** kuryerning yangi pochtasida har qabul qilinmagan buyurtma ostida tugma; so'rov yuborilganlar qabul ro'yxatidan chiqadi (`GET /post/orders/:id` qatorida `return_requested`).

### 2026-11-03 — Filial va kuryer pochtalari: har kun — alohida pochta (sanali kartalar)

Ega talabi: filial va kuryerning «Pochta» sahifasida har kunning pochtasi alohida karta bo'lsin (BeePost kabi). Avval ochiq pochtaga keyingi kunlarning buyurtmalari ham qo'shilib borardi (filial to'liq qabul qilmaguncha yoki kuryer hammasini yetkazmaguncha).

**Qoida (Toshkent kuni, `createdAt`):**
- HQ → filial o'tkazmasi (`POST /branches/posts/:postId/dispatch`) faqat SHU kuni ochilgan kuryersiz SENT pochtaga qo'shiladi; kechagi qisman qabul qilingani o'zicha qoladi, bugungisi — yangi pochta.
- Kuryerga biriktirish (`POST /orders/assign-to-courier`, `POST /orders/scan-assign`) faqat kuryerning bugungi ochiq pochtasiga; skanda buyurtmaning avvalgi pochtasi faqat bugungi ochiq (SENT) bo'lsa qayta ishlatiladi.
- Kuryer qaytarishi (`POST /post/cancel`, kuryer) va qayta navbatga qo'yilgan qaytarishlar — bugungi ochiq bekor pochtaga; kechagi ochiq pochtadagi buyurtma o'sha pochtada qoladi.
- Bekor pochta guruhi (`GET /post/rejected`, `/post/courier/rejected` sonlari, pochtani ochish va qabul) faqat bir kunning pochtalarini birlashtiradi.
- HQ hudud (NEW) pochtalari va menejerning HQ ga bekor pochtasi o'zgarmagan.

**Frontendda:** filial menejeri (HQ emas) va kuryerda pochta ro'yxati — har pochta o'z sanasi bilan karta. Bir filial/kuryerda bir nechta ochiq pochta (har kunniki) bo'lishi mumkin — ro'yxatni to'liq oling (menejer «Bugungi»: limit 100).

### 2026-11-03 — HQ bekor pochtasi: qisman qabul qilinganda qolgani pochtada qoladi, «Filialga qaytarish» alohida

Ega talabi: HQ filialdan kelgan bekor pochtadan (masalan Samarqand, 20 ta) 15 tasini qabul qilsa, qolgan 5 tasi o'zi filialga qaytib ketmasin — HQ da tursin. Faqat admin shu 5 tasini tanlab «Filialga qaytarish»ni bossa, filialga qaytsin.

**Qoida (faqat HQ ga kelgan bekor pochta):**
- Qabul qilish faqat tanlangan buyurtmalarga ishlaydi. Tanlanmaganlari o'sha pochtada (`status: canceled`) qoladi, pochta «Bekor qilingan pochtalar»da qolgan sonlar bilan ko'rinadi.
- Pochtada kutayotgan buyurtma qolmaganda (hammasi qabul qilingan yoki qaytarilgan) pochta yopiladi: `canceled_received`. Hisobida faqat HQ qabul qilganlari bo'ladi.
- «Filialga qaytarish» tanlangan buyurtmalarni jo'natgan filialga yuboradi: filialda yangi bekor pochta (yoki filialning ochiq qaytarish pochtasi), filial uni «Rad etilgan pochtalar»dan qabul qiladi. Buyurtma tarixida `cancelled_post_returned` qatori yoziladi.
- HQ kuryeri olib kelgan pochtani (jo'natuvchi filiali = HQ) va jo'natuvchi aniqlanmagan pochtani qaytarib bo'lmaydi — 400.
- Filial menejeri kuryerdan bekor pochta qabul qilganda — o'zgarishsiz (qabul qilinmaganlari kuryerga qaytadi).

**Endpointlar:**
- 🆕 [logistics] `POST /post/cancel/return/:id` — body `{ order_ids: string[] }` (kamida 1, takrorsiz, musbat id). Rollar: superadmin, admin, registrator, manager (doira logistics'da: faqat HQ xodimi va HQ ga kelgan pochta). Javob `data`: `{ order_ids, remaining_order_ids, requeued_post_ids, return_branch_id, return_branch_name, post_status, post_closed }`. 400 — HQ kuryeri pochtasi, jo'natuvchi noma'lum, buyurtma pochtada emas, pochta yopilgan; 409 — buyurtmani shu orada boshqa xodim qabul qilgan yoki qaytargan.
- ✏️ [logistics] `POST /post/cancel/receive/:id` — HQ qabulida `order_ids: []` endi 400. Javobga `post_status` va `post_closed` qo'shildi; HQ da `requeued_post_ids` doim `[]`, `remaining_order_ids` — pochtada qolganlar. 409 — buyurtma shu orada pochtadan chiqib ketgan. Filial qabulida javob avvalgidek (+ `post_closed: true`).
- 🆕 [order] tracking action `cancelled_post_returned` (`from_status` = `to_status` = `cancelled (sent)`), `metadata: { post_id, return_post_id, from_branch: 'HQ', to_branch_id, to_branch_name }`.

**Frontendda:** HQ uchun rad etilgan pochta sahifasida ikkinchi tugma «Filialga qaytarish» (faqat jo'natuvchi filial HQ bo'lmasa: `GET /post/orders/:id` → `post.branch.id !== post.branch_id`). Qisman qabuldan keyin sahifada qolganlar ko'rinadi; `post_closed` bo'lsa ro'yxatga qaytiladi.

### 2026-11-02 — Tuman ko'chirilganda eski filialdagi buyurtmalar o'sha yerda tugaydi

Ega savoli: bugun tumanga buyurtma chiqib, ertaga tuman boshqa viloyatga o'tkazilsa, bugungi buyurtmalar nima bo'ladi? Avval eski filialda yoki kuryerda turgan buyurtmalar «qotib» qolardi: eski filial ularni kuryerga bera olmasdi, yangi filialga o'tkazish yo'li ham yo'q edi.

**Ega qarori:** ko'chirish paytida eski filialda, uning kuryerida yoki eski filialga yo'lda turgan buyurtmalar eski filialda tugaydi. Ko'chirishdan keyin kelganlari faqat yangi filialga boradi.

**Qoida:**
- Tumanni ko'chirish paytida tizim tumanning ochiq buyurtmalarini ko'rib chiqadi va tumanni yo'qotgan filial uchun «imtiyoz» yozadi. Bunga quyidagilar kiradi:
  - filialda turgan buyurtma;
  - shu filial kuryeridagi buyurtma;
  - shu filialga yo'lda turgan buyurtma (HQ pochtasi bilan jo'natilgan yoki partiyada);
  - bekor qilingan yoki sotilgan, lekin shu filial yoki kuryer qo'lidagi buyurtma (WAITING ga qaytarilsa kerak bo'ladi).
- Imtiyozli buyurtmani eski filial o'z kuryeriga beradi (`POST /orders/assign-to-courier`, `POST /orders/scan-assign`). Kuryer qaytarib bergandan keyin ham beradi.
- Imtiyoz faqat buyurtmaning hozirgi tumaniga amal qiladi. Buyurtma manzili boshqa tumanga o'zgartirilsa, imtiyoz ishlamaydi.
- HQ'dan filialga jo'natish (`POST /branches/posts/:postId/dispatch`) imtiyozni hisobga olmaydi: ko'chirishdan keyin faqat yangi filialga jo'natiladi.
- Yangi viloyat yoki filial bu buyurtmalarga ham xizmat qila oladi; imtiyoz faqat qo'shimcha ruxsat beradi.

**Endpointlar:**
- ✏️ [logistics] `PATCH /district/:id`: viloyat o'zgarsa, javobda `data.coverage_exemptions: { created, by_branch: [{ branch_id, count }] }` qaytadi. Tuman buyurtmalarini tekshirib bo'lmasa — 503 va tuman o'zgarmaydi. Gateway timeout 30 s (avval 8 s).
- ✏️ [logistics] `PUT /branches/:id/districts`: javobda `coverage_exemptions` (xuddi shu shakl), 503 qoidasi bir xil. Timeout 30 s (avval 15 s).
- ✏️ [logistics] `POST /district/:id/merge`: ko'chishdan oldin tekshiradi (yiqilsa 503, hech narsa ko'chmaydi). Javobda `coverage_exemptions` bo'lishi mumkin.
- 🟢 Filial o'chirilganda yoki nofaol qilinganda tumanlarni bo'shatish ham imtiyoz yozadi (best-effort).

**Frontendda:**
- 🔧 Tumanni ko'chirish va filial tumanlari ekranida `coverage_exemptions.created > 0` bo'lsa, xabar ko'rsating: «N ta buyurtma eski filialda tugaydi». Kerak bo'lsa `by_branch` bo'yicha ham.
- 🔧 503 da «Qayta urinish» tugmasini chiqaring (tuman o'zgarmagan bo'ladi).

**Ops:** migratsiya `1716000000203` (`logistics_schema.district_coverage_exemptions` jadvali; FK yo'q, unique `(order_id, branch_id)`).

### 2026-11-02 — Eski pochtalar: tarix, pochta cheki va Excel

Ega xabari: eski pochtalar bo'm-bo'sh ko'rinadi, yorlig'i va buyurtmalar Excel ro'yxatini olib bo'lmaydi. Sabab: buyurtma keyingi pochtaga o'tganda `post_id` ustiga yoziladi, shuning uchun eski pochtada hech narsa qolmasdi. Endi har bir pochtaga kirgan-chiqqan buyurtmalar tarixi saqlanadi.

**Endpointlar va o'zgarishlar:**
- ✏️ [logistics] `GET /post/orders/:id` — yangi ixtiyoriy `view=current|all` (boshqa qiymat yoki takroriy parametr — 400).
  - `all` — pochtaga HAR QACHON kirgan buyurtmalar. Har qatorda: `in_post_now: boolean`, `membership: { joined_at, left_at, next_post_id } | null`, `current_post_id`, `current_canceled_post_id`. Javobda `view: 'all'` va `history_incomplete: boolean` (true bo'lsa ro'yxat to'liq emas — ogohlantirish ko'rsating).
  - `current` — faqat hozir pochtadagilar (avvalgi xulq, javob shakli o'zgarmagan).
  - Sukut: qabul qilingan pochta (`received`, `canceled_received`) — `all`; qolganlari — `current`. QR skan doim `current`.
  - Sof kuryer `all` ni faqat o'z pochtasida oladi, boshqasida 403.
  - Bo'shab qolgan eski pochta o'z filiali xodimi yoki uni yuborgan foydalanuvchi uchun endi 403 bermaydi.
- 🆕 [logistics] `GET /post/:id/orders.xlsx` — pochtaga kirgan buyurtmalar Excel'i (ro'yxat va ruxsat doirasi `view=all` bilan bir xil). Ustunlar `GET /orders/export/excel` bilan bir xil, qo'shimcha «Pochtaga kirgan», «Pochtadan chiqqan», «Hozir pochtada», «Hozirgi holat»; oxirida «Jami». LOGIST — narx ustuni va jami summa yo'q. Fayl nomi `pochta-<id>-<YYYY-MM-DD>.xlsx`.
- 🆕 [logistics] `GET /post/:id/receipt?format=80mm|a4` — pochta cheki (HTML, chop etish uchun; sukut `80mm`, boshqa qiymat 400). Ega qarori: «yorliq» = pochta cheki: QR (`qr_code_token`), kuryer, viloyat, «Qayerdan» filial, sana, soni, jami summa va buyurtmalar ro'yxati. LOGIST — summasiz.
  - Ikkala route rollari: SUPERADMIN, ADMIN, REGISTRATOR, MANAGER, BRANCH (ochishi mumkin bo'lgan pochtalar), LOGIST (o'z viloyati, pulsiz), COURIER (faqat o'z pochtasi).
- ✏️ [logistics] Kuryer pochtasi QABUL QILINGANDA (`received`) kuryer filialiga bog'lanadi (`post.branch_id`). Natija: filial menejerining `GET /post` «eski» ro'yxatida o'z kuryerlarining qabul qilingan pochtalari ham ko'rinadi. SENT paytida `branch_id` bo'sh qoladi (HQ jo'natmasi va «Yangi» ro'yxati avvalgidek).
- ✏️ [logistics] `GET /post` (sof kuryer): faqat filial o'tkazmasi pochtalari (`courier_id = '0'`) va o'z pochtalari. Boshqa kuryer bo'yicha `courier_id` filtri — bo'sh sahifa.
- ✏️ [logistics] `GET /post/:id` (sof kuryer): boshqa kuryer pochtasi — 403; o'z pochtasi (bo'shab qolgan eski pochta ham) — 200.
- ✏️ [logistics] Sof kuryerning o'z eski pochtasida (`view=all`, Excel, chek) hozir boshqa kuryerdagi sobiq buyurtma qatoridan o'sha kuryerning shaxsi va puli olib tashlanadi (`courier_id`, `holder_courier_id`, `courier_tariff`, `courier_share`, `to_be_paid`, `paid_amount`, sotuv summalari va h.k.). Buyurtmaning o'zi, holati va «hozir qayerda» qoladi.
- ✏️ [logistics] Qisman qabul qilinib qayta `sent` ga qaytgan kuryer pochtasi filialsiz bo'ladi — menejerning «Yangi» ro'yxatida chiqmaydi.
- 🔧 [logistics] `GET /post/orders/:id` va eksport: pochtani ochish huquqi faqat tarix orqali bo'lsa-yu, tarix vaqtincha olinmasa — 403 emas, **503** («Pochta tarixi vaqtincha olinmadi, qayta urinib ko'ring»). FE: 503 da «Qayta urinish» tugmasini ko'rsating.
- ✏️ [logistics] Qabul qilingan qaytish pochtasi (`canceled_received`) hisoblagichlari (`order_quantity`, `post_total_price`) endi nolga tushmaydi — aynan qabul qilingan buyurtmalar soni va summasi qoladi.

**Frontendda:**
- 🔧 Eski pochta sahifasida `in_post_now` / `membership` asosida «hozir qayerda» va kirgan/chiqqan vaqtlarini ko'rsating; `history_incomplete: true` bo'lsa ogohlantirish chiqaring.
- 🔧 Pochta kartasiga «Chek» (`/post/:id/receipt`) va «Excel» (`/post/:id/orders.xlsx`) tugmalarini qo'shing (Bearer token bilan blob sifatida yuklab oling).

**Ops (deploydan keyin):** migratsiyalar `1716000000201` (`order_schema.post_order_memberships` jadvali, trigger va joriy pochtalar seed'i) va `1716000000202` (qabul qilingan kuryer pochtalariga `branch_id`; kuryer butun tarixida bitta filialda bo'lgan yoki pochta hozirgi faol biriktiruvdan keyin yaratilgan bo'lsa — aniq bo'lmaganlari bo'sh qoladi, ular tarix orqali ochiladi, faqat menejerning eski ro'yxatida chiqmaydi). Migratsiyadan oldingi tarix uchun bir martalik skript (sukut DRY-RUN, `--apply` bilan yozadi, qayta yurgizish xavfsiz):
`POSTGRES_URI=... node -r ts-node/register -r tsconfig-paths/register scripts/backfill-post-order-memberships.ts [--apply] [--batch=N]`

### 2026-11-02 — Tuman ↔ filial qamrovi: filial faqat o'z tumanlari buyurtmasini kuryerga beradi

Ega qarori: filial menejeri o'z filialiga biriktirilmagan tuman buyurtmasini o'z kuryeriga bera olmaydi. Filial boshqa tumanga buyurtma **yarata oladi**: buyurtma partiya yoki HQ orqali tumanining filialiga ketadi.

**Qoida** (hamma joyda bir xil):
- HQ cheklanmaydi.
- Tumanga filial biriktirilgan bo'lsa (`district.serving_branch_id`), faqat o'sha filial xizmat qiladi.
- Biriktirilmagan bo'lsa (o'tish davri), tumanning xizmat viloyati (`assigned_region ?? region_id`) filial viloyatiga (`branch.region_id`) teng bo'lishi kerak.
- Filial viloyati yo'q bo'lsa, filial faqat o'ziga biriktirilgan tumanlarga xizmat qiladi.

**Endpointlar va o'zgarishlar:**
- 🆕 [logistics] `GET /branches/:id/districts` (SUPERADMIN, ADMIN, MANAGER, REGISTRATOR) — filialga biriktirilgan tumanlar (`District[]`, `region`, `assignedToRegion` bilan).
- 🆕 [logistics] `PUT /branches/:id/districts` (SUPERADMIN, ADMIN), tana `{ district_ids: string[] }`. Bu almashtirish: ro'yxatda yo'q, lekin shu filialga biriktirilgan tumanlar bo'shatiladi; `[]` hammasini bo'shatadi.
  - Javob: `{ branch_id, district_ids, added[], removed[], moved[{district_id, from_branch_id}] }`.
  - Xatolar:
    - 400 `branch_is_hq`, `branch_inactive`, `branch_type_not_serving` (faqat REGIONAL/HYBRID);
    - 400 `district_region_mismatch` (`details.district_ids`), ya'ni tuman boshqa viloyatga xizmat qiladi;
    - 404 `district_not_found`.
  - Boshqa filialdan olingan tuman `moved` da qaytadi.
- ✏️ [logistics] `District` javoblarida yangi `serving_branch_id: string | null` maydoni bor.
- ⚠️ [logistics] `POST /orders/assign-to-courier` va `POST /orders/scan-assign`: buyurtma tumani filial qamrovida bo'lmasa 403, `data.reason = 'district_not_served_by_branch'`. Hech narsa yozilmaydi; HQ cheklanmaydi.
  - Skanerda buyurtma partiyadan qabul qilingan bo'lsa, xabar posilka filialda qolganini aytadi.
- ⚠️ [branch] `POST /branches/posts/:postId/dispatch` (HQ → filial): tanlangan buyurtmalardan birining tumani manzil filialga tegishli bo'lmasa, butun so'rov 409 qaytaradi.
  - `data.reason = 'district_not_served_by_branch'`, `data.details.{order_ids, district_ids}`.
- ✏️ [branch] Filial o'chirilsa, nofaol qilinsa, boshqa viloyatga o'tsa yoki turi REGIONAL/HYBRID'dan boshqa turga o'zgarsa, uning tumanlari biriktiruvdan bo'shatiladi.
- ✏️ [logistics] `PATCH /district/:id` (tuman boshqa viloyatga o'tkazilsa): `serving_branch_id` tozalanadi (eski filial eski viloyatniki). Javobda `serving_branch_cleared`.
- 🆕 [logistics] Tuman ko'chirilgach, HQ'da eski viloyat YANGI pochtasida qolgan buyurtmalar uchun yo'l:
  - `POST /district/:id/rehome-open-orders` (SUPERADMIN, ADMIN) yoki `PATCH /district/:id` da `rehome_open_orders: true` (natija `data.rehome`);
  - jo'natilmagan (RECEIVED, HQ'da turgan) buyurtmalar tumanning yangi xizmat viloyati YANGI pochtasiga ko'chadi; buyurtma viloyati o'zgarmaydi;
  - javob: `{ district_id, target_region_id, moved, order_ids[], from_post_ids[], to_post_id, to_post_ids[], deleted_post_ids[], skipped[{order_id, reason}] }`.
- ✏️ [logistics] `POST /post/cancel` (kuryer): boshqa kuryer yoki filialga tegishli, allaqachon jo'natilgan qaytish (CANCELLED_SENT) buyurtmasini o'z qaytish pochtasiga olib bo'lmaydi — 403.
- ✏️ [order] Qaytarish partiyasi (`POST /branches/:id/return-batches`) faqat haqiqatan shu filialda turgan buyurtmalarni oladi. Boshqacha holatda 400:
  - `order_not_held_by_source` — buyurtma boshqa filialda yoki kuryerda;
  - tashqi manbadan kelgan YANGI buyurtma;
  - `cancel_post_not_received` — qaytish pochtasi hali qabul qilinmagan.

→ **Frontendda:**
- 🔧 Admin ekrani «Filial tumanlari»: filial kartasida tumanlar ro'yxati (`GET`) va tanlash (`PUT`, filial viloyatining tumanlari — `GET /region/:id` → `assignedDistricts`).
- 🔧 403/409 `district_not_served_by_branch` xabarini ko'rsating.
- Tuman ko'chirish oynasida «ochiq buyurtmalarni ham ko'chirish» belgisi (`rehome_open_orders`).

**Deploydan oldin (ops):** viloyati yo'q oddiy filiallar hech qaysi tumanga xizmat qilmaydi va kuryerga biriktira olmay qoladi. Ro'yxat: `SELECT id, name FROM branch_schema.branches WHERE region_id IS NULL AND type <> 'HQ' AND is_deleted = false`. Bunday filialga viloyat bering yoki `PUT /branches/:id/districts` bilan tumanlarini biriktiring.

Migratsiya: `1716000000200-DistrictServingBranch` (ustun + indeks, faqat qo'shish). Deploy: logistics-service, branch-service, order-service, api-gateway.

### 2026-11-01 — Tumanni boshqa viloyatga biriktirish, tuman SOATO kodi

- ✏️ [logistics] — `GET /region` va `GET /region/:id`: har viloyatda yangi `assignedDistricts: District[]` maydoni bor. Bu shu viloyatga **biriktirilgan** tumanlar (`assigned_region ?? region_id`; har birida `region` — geografik viloyati). `districts` (geografik, `region_id`) o'zgarmagan. Avval faqat `districts` qaytgani uchun `PATCH /district/:id` dan keyin ko'chirilgan tuman eski viloyatda qolib ko'rinardi.
  → **Frontendda:** 🔧 SATO-management drag&drop ustunlarini `assignedDistricts` dan chizing (PCS bilan bir xil maydon). Geografik ro'yxat kerak bo'lsa `districts`.
- 🟢 [logistics] — `PATCH /district/:id`: `assigned_region` raqam (`7`) ham, satr (`'7'`) ham qabul qilinadi (avval raqamda 400 qaytardi).
- ⚠️ [logistics] — `POST /district`: `sato_code` endi **MAJBURIY** — aniq 7 raqam (masalan `1703206`).
  - Tanlangan viloyatning SOATO kodi bilan boshlanishi kerak (viloyatda kod bo'lsa). Aks holda 400, `data.reason = 'region_prefix_mismatch'`, `data.details.expected_prefix`.
  - Boshqa tuman yoki viloyatda bor kod — 409.
  - Bo'sh yoki formatga mos bo'lmagan kod gateway validatsiyasida 400 qaytaradi.
  - Rasmiy ro'yxatda bo'lishi shart emas (yangi tumanlar ham qo'shiladi).
  - `PATCH /district/sato/:id` — xuddi shu qoidalar (prefiks tumanning geografik viloyati bo'yicha).
  → **Frontendda:** 🔧 «Tuman qo'shish» formasiga majburiy «SOATO kodi» maydonini qo'shing (7 raqam, viloyat kodi bilan boshlanadi). Hozirgi forma kod yubormaydi va endi 400 oladi.
- ✏️ [logistics] — `DELETE /region/:id`: boshqa viloyatlardan shu viloyatga tuman biriktirilgan bo'lsa — 400, `data.reason = 'region_has_assigned_districts'`, `data.usage.assigned_districts`. Avval viloyat o'chirilar, ko'chirilgan tumanlar esa jimgina geografik viloyatiga qaytardi.
  → **Frontendda:** xabarni ko'rsating. Ixtiyoriy: `GET /region/:id` → `assignedDistricts` ga havola bering, admin tumanlarni `PATCH /district/:id` bilan boshqa viloyatga o'tkazsin.
- 🟢 [identity] — `PATCH /users/:id` va kuryer yaratishda `district_id`: tuman foydalanuvchi viloyatiga tegishli deb hisoblanadi, agar uning **geografik** viloyati YOKI **biriktirilgan** viloyati (`assigned_region`) foydalanuvchi viloyati bo'lsa. O'zgarmagan `district_id` qayta yuborilsa viloyat qayta tekshirilmaydi.
  → **Frontendda:** ixtiyoriy — kuryer tuman tanlovida `GET /district?region_id=` (geografik) bilan birga `GET /region/:id` → `assignedDistricts` ni ham taklif qiling.
- 🟢 [order] — HQ qabuli (`POST /orders/receive`, `/orders/external/receive-by-scan`): `assigned_region` bo'sh (eski) tuman buyurtmasi endi 404 «tuman yoki viloyat topilmadi» bermaydi, tumanning o'z viloyati pochtasiga tushadi.

Deploy: logistics-service, api-gateway, identity-service, order-service.

### 2026-10-31 — Telegram: market guruhidagi smena xabari havolasi (PIJN1lGp follow-up)

- 🟢 [finance] — market GURUHIGA ketadigan summasiz smena xabaridagi «🌐 Kabinetni ochish» endi `/` (bosh sahifa) ni ochadi (avval `/cash-box` — guruhdagi market operatori u yerda 403 olardi). Egasining shaxsiy xabari va in-app havolasi — avvalgidek `/cash-box`. Deploy: finance-service + notification-service.

→ Frontend: o'zgarish shart emas.

### 2026-10-31 — Telegram bot: uzun HTML xabar bo'laklari (BOT-3d, kichik)

- 🟢 [notification] — bo'lakka sig'maydigan uzun teg (masalan 1024+ belgili havola) olib tashlanadi (matni qoladi); qattiq kesishda ham teglar yopilib, keyingi bo'lakda qayta ochiladi. Deploy: notification-service.

→ Frontend: o'zgarish shart emas.

### 2026-10-31 — Telegram bot «Kabinetda …» havolalari (PIJN1lGp)

Bot tugmalari endi quyidagi yo'llarni ochadi (asos — `ELCHI_CABINET_URL`). Deploy: notification-service + finance-service.

| Tugma | Yo'l va query |
|---|---|
| AI buyurtma — «🌐 Kabinetda yaratish» | `/new-orders/create` (avval mavjud bo'lmagan `/orders/create`) |
| Guruh kartasi — «🌐 Kabinetda ochish» | `/orders/edit/<id>` (`id` — ichki buyurtma id; avval `/orders?search=<id>`) |
| Kuryer kartasi, «Video juda katta», «Faylni yuklab bo'lmadi» | `/orders?status=waiting&orderSearch=EL-<id+100000>` — query kalitlari **`status`** va **`orderSearch`** (avval `/orders?search=<id>`) |
| `/kun` hisoboti | `/` |
| To'lov xabarlari | `/cash-box` (o'zgarmagan) |
| Smena hisoboti (Telegram va in-app bildirishnoma havolasi) | `/payments/shifts/<id>` (avval `/payments/shift-report/<id>` — FE uni yo'naltiradi) |

- 🔧 [frontend] — eski chat xabarlaridagi havolalar ishlashi uchun: `/orders/create` → `/new-orders/create` ga yo'naltirish; buyurtmalar ro'yxati va kuryer ro'yxati `orderSearch ?? search` ni o'qisin (eski `search` kaliti). Yangi havolalarda faqat `orderSearch`.
- → Frontend: yuqoridagi ikki o'zgarish + `botLinks.test.ts` (shu jadvaldagi yo'llar `route-map.json` dagi sahifalarga mos).

### 2026-10-31 — Telegram bot kuzatuvi (zDUUxyH2)

- 🟢 [ops] — `scripts/bot-alert.sh` (cron): bot tokeni, webhook, `telegram_outbox` navbati va notification-service konteynerini tekshiradi, buzilsa ntfy / alohida bot / heartbeat orqali xabar beradi. Metrika `bot_outbox_dead_total`. API o'zgarmagan.

→ Frontend: o'zgarish shart emas.

### 2026-10-31 — Kuryer amallarida `Idempotency-Key` (BOT-3d)

- ✏️ [order] — `POST /orders/sell/:id`, `POST /orders/cancel/:id`, `POST /orders/:id/could-not-deliver`, `POST /orders/partly-sell/:id`, `POST /orders/rollback/:id` endi ixtiyoriy **`Idempotency-Key`** header'ini qabul qiladi (≤255 belgi, foydalanuvchi bo'yicha ajratiladi; uzunroq → **400**). Ayni kalit bilan takroriy so'rov (qayta urinish, ikki marta bosish) amalni ikkinchi marta bajarmaydi — birinchi muvaffaqiyatli natija qaytadi. Yiqilgan urinish saqlanmaydi: ayni kalit bilan qayta urinish amalni qayta bajaradi.
- ⚠️ [order] — kalit **amal + buyurtma + tana** ga bog'lanadi: ayni `Idempotency-Key` boshqa amal, boshqa buyurtma yoki boshqa tana (sabab, summa va h.k.; isbot fayl kalitlaridan tashqari) bilan yuborilsa → **422**, `code: "IDEMPOTENCY_KEY_MISMATCH"` (`Idempotency-Key boshqa amal, buyurtma yoki ma'lumot uchun ishlatilgan — yangi kalit yuboring`), eski natija qaytmaydi.
- ✏️ [order] — ayni kalitli so'rov hali bajarilayotgan bo'lsa → **409**, `code: "IDEMPOTENCY_IN_PROGRESS"` (`Takroriy so'rov: bu amal hozir bajarilmoqda…`) — bu yakuniy xato emas: biroz kutib ayni kalit bilan qayta yuboring yoki holatni yangilang.
- Header'siz so'rov avvalgidek ishlaydi. Deploy: api-gateway + order-service (+ notification-service bot).

→ Frontend: o'zgarish shart emas. Ishlatilsa — **har amal + buyurtma + tana uchun noyob kalit** (masalan har tasdiqlangan amalga yangi UUID); faqat ayni so'rovni qayta yuborishda kalit takrorlanadi. Xatoni `code` bo'yicha ajrating (matn emas): `IDEMPOTENCY_KEY_MISMATCH` → yangi kalit; `IDEMPOTENCY_IN_PROGRESS` → kutib holatni yangilang.

### 2026-10-31 — Kuryer skani: ro'yxatda darhol ko'rinadi, `waiting` ham olinadi (6qypMFeT)

Deploy: **api-gateway + order-service + logistics-service**. Migratsiya yo'q.

- [2026-10-31] ✏️ [order] — Kuryer skan bilan o'zi olgan posilka endi `GET /orders/courier/orders` da («Barchasi» va
  `status=waiting`), `GET /orders/courier/orders/counts` da (`waiting`, `all`) va `GET /region/my/district-stats` da
  darhol chiqadi. Qator holati `on the road` qoladi: sotish va bekor qilish avvalgidek pochta qabulidan keyin
  (`waiting`). Menejer biriktirgan, hali qabul qilinmagan pochta yashirin qoladi. Bosh sahifa va `status-counts`
  uni avvaldan sanaydi.
- [2026-10-31] ✏️ [logistics] — `POST /orders/scan-assign` endi `waiting` buyurtmani ham qabul qiladi
  (`assign-to-courier` bilan bir xil). O'z `waiting` buyurtmasini qayta skanlash — `idempotent: true`, holat o'zgarmaydi.
  Boshqa kuryer qo'lidagi posilka (`holder_courier_id`) — 400. Noto'g'ri holat xatosi o'zbekcha.
- [2026-10-31] 🔧 [frontend, ixtiyoriy] — «Kutilayotgan» tabida `on the road` qator keladi: «Sotish» / «Bekor qilish»
  (`ACTIVE_STATUSES`) bosilsa backend 400 qaytaradi. Bu qatorda tugma o'rniga «Pochtani qabul qiling» ko'rsatish mumkin.
### 2026-10-31 — Telegram bot: `/ishim` bitta xabar, chat tezligi, uzun xabar bo'laklari (BOT-3d)

- 🟢 [notification] — `/ishim` endi BITTA ro'yxat xabari (kartalar buyurtma tugmasi bilan ochiladi), shaxsiy chatga ~1 xabar/s, uzun HTML xabar teg ichida kesilmaydi. Migratsiya **`1716000000199`** (`telegram_outbox.parts_sent`) — servisdan OLDIN. Deploy: notification-service.

→ Frontend: o'zgarish shart emas.

### 2026-10-31 — BOT-3d A: Telegram bot javob kafolati

Deploy: **api-gateway + notification-service**. Migratsiya yo'q.

- [2026-10-31] 🟢 [notification] — Telegram webhook RMQ ishlamasa 503 (Telegram qayta yuboradi, takror update bir marta
  ishlanadi); botda ikki marta xato / identity ishlamasa aniq o'zbekcha matn. FE o'zgarishi shart emas.

### 2026-10-31 — Kuryer ro'yxati: `where_deliver` filtri (yKtzKXeM)

`GET /orders/courier/orders?where_deliver=center|address` endi qabul qilinadi (kuryer, menejer, filial, bekor qilinganlar tabi). Berilmasa hammasi; noma'lum qiymat 400. Deploy: api-gateway.

→ Frontend: «Yetkazish: barchasi» Select (v2, ≥768) shu parametrga ulansin.

### 2026-10-31 — Chiqimda «nima uchun?»: moliyaviy balansda kategoriya, xarajat hisoboti (ljVOuNz4)

Kassa qismi (`expense_category_id`, majburiy) oldin bajarilgan, o'zgarmagan. Qo'shilgani — daftar (moliyaviy balans), filtrlar va hisobot. Mavjud FE buzilmaydi: majburiylik kalit bilan, sukut o'chiq.

- 🆕 [finance] — yopiq ro'yxat `ExpenseCategory` (18): `food` Ovqat · `transport` Transport · `fuel` Yoqilg'i · `rent` Ijara · `utilities` Kommunal · `communication` Aloqa/Internet · `stationery` Kanstovar · `repair` Ta'mirlash · `marketing` Reklama/Marketing · `tax` Soliq · `bank_fee` Bank/komissiya · `gift` Sovg'a/mehmon · `cleaning` Tozalash · `packaging` Ombor/qadoqlash · `salary` Oylik/maosh · `courier_fee` Kuryer haqi · `vehicle_repair` Transport ta'miri · `other` Boshqa. Uchala tilda tarjima FE'da, qo'shimcha `expenseCategoryUncategorized` («Kategoriyasiz»).
- ✏️ [finance] — `POST /finance/financial-balance/entries`: ixtiyoriy `expense_category` (FE tayyor bo'lgach majburiy, pastga qarang):
  - `manual_expense` — 18 talik ro'yxat; `bills` — faqat `utilities`, `communication`, `rent`, `tax`, `bank_fee`, `other` (boshqasi → 400);
  - `salary` — select yashiriladi, server o'zi `salary` qo'yadi; `correction`, `manual_income` — select yashiriladi, ustun NULL (yuborilsa ham e'tiborsiz);
  - ayni `Idempotency-Key` boshqa kategoriya bilan → 409. `salary` manbasi avvalgidek 201 (T5).
- ✏️ [finance] — `GET /finance/financial-balance/history`, `top-impacts`, `analytics.topTransactions` qatorlarida `expense_category: string|null`; `?expense_category=<qiymat>|none` filtri (`none` — kategoriyasiz `manual_expense`/`bills`; boshqa qiymat → 400). `GET /export/financial-balance.xlsx` ham shu filtrni oladi, oxirida «Kategoriya» ustuni. Filtr ustun bo'yicha: eski `salary` qatorlari (NULL) `?expense_category=salary` ga tushmaydi, hisobotda esa «Oylik».
- ✏️ [finance] — `GET /finance/history?expense_category_id=<id>|none` (`none` — kategoriyasiz qo'lda chiqim; `counts` ham shu filtr bilan). `cashDetail` filtri uchun shu marshrut `cashbox_id` bilan: `GET /finance/cashbox/user/:id` filtr olmaydi.
- ✏️ [finance] — `PATCH /finance/cashbox/spend` javobidagi `data.financial_balance_entry.expense_category`: kassa kategoriyasining yopiq ro'yxatdagi mosi (mosi yo'q, masalan superadmin qo'shgan kategoriya — `other`). Kassa tarixida `expense_category_id` + `expense_category_name` o'zgarmagan.
- 🆕 [finance] — `GET /finance/financial-balance/expense-report?from_date&to_date` (superadmin, admin) — Balans → Tahlil: `{ total_amount, transaction_count, categories: [{ category, total_amount, transaction_count, percentage }], uncategorized: { total_amount, transaction_count, percentage } }`. `categories` kattasi tepada, summalar son. Kategoriya yig'indisi + `uncategorized` = `total_amount`. «Kategoriyasiz» alohida qator, «Boshqa» ga qo'shmang. Ko'chirishlar, kirim, foyda, tuzatish kirmaydi; kassa + daftar juftligi bir marta.
- 🔧 Frontendda qoladi: (1) `FinancialEntryModal` + `manualEntry.ts` — «Manba turi» ostida «Kategoriya *», ro'yxat manbaga qarab, `buildManualEntryPayload` `expense_category` ni qo'shadi, `salary`/`correction`/`manual_income` da yashirin; (2) Moliyaviy balans → Tarix: ustun, filtr; (3) Tahlil: `expense-report` jamlamasi; (4) kassa tarixi va `cashDetail`: kategoriya filtri (chip bor); (5) 18 nom uz/ru/en, mobil kenglikda ko'rib chiqish; (6) kassa formasida izoh majburiy bo'lsa — `requireComment`.
- 🔧 [ops] — FE (1) chiqqandan keyin `FINANCIAL_ENTRY_CATEGORY_REQUIRED=on` (api-gateway): `manual_expense`/`bills` kategoriyasiz → 400 «Xarajat kategoriyasini tanlang». Karta TC'si bo'yicha izoh ham majburiy bo'lsa, FE (6) dan keyin `CASHBOX_SPEND_COMMENT_REQUIRED=on`: bo'sh izoh → 400 «Izoh majburiy». Sukut — ega 2026-10-22 qarori (izoh ixtiyoriy).
### 2026-10-31 — Kuryer chaqiruvi (pickup) haqi (B824gOu5)

Backend tayyor, UI yo'q. Maketda pickup umuman yo'q: ekran joyi va ko'rinishi uchun ega qarori kerak (Shodiyor, v2). Migratsiya 198. Deploy: finance-service, api-gateway, analytics-service, ai-service.

- 🆕 [finance] — `POST /finance/pickup-visits` (SUPERADMIN, ADMIN, REGISTRATOR). Sarlavha `Idempotency-Key` **majburiy** (forma har ochilganda bitta kalit yaratsin). Tana: `{ market_id, courier_id, parcel_count, occurred_at? }`. Summa yuborilmaydi: `fee` ni server `pickup_fee` / `pickup_free_from_count` sozlamasidan hisoblaydi (`GET /delivery/pricing-settings`), tana ichida `fee` — 400. Javob `data`: `{ id, market_id, courier_id, parcel_count, fee, is_free, created_by, occurred_at, cashbox_history_id, idempotent }`. Yangi — 201, ayni kalit bilan takror — 200 va `idempotent: true`, ayni kalit boshqa tashrif bilan — 409. Market kassasi yo'q — 404, `courier_id` kuryer emas — 400.
- 🆕 [finance] — `GET /finance/pickup-visits?market_id&courier_id&is_free=true|false&from_date&to_date&page&limit` (+ MARKET, faqat o'zi; boshqa `market_id` — 403): `items[]` (+ `market_name`, `courier_name`, `created_by_name`), `summary: { income, visits, paid_visits, free_visits, parcels }`, `pagination`.
- ✏️ [finance] — yangi `source_type: "pickup_fee"` (kassa tarixi) va P&L `source_type: "pickup_fee"`. Yorliq: «Pickup haqi». Market kassasi tarixi (`/payments/cash-detail/:id`, `/cash-box`, `GET /finance/history`) qatorida qo'shimcha: `parcel_count`, `is_free`, `pickup_visit: { pickup_visit_id, parcel_count, is_free, courier_id, occurred_at }`. Qator `operation_type: "expense"`: market bizga qarzdor bo'ladi (market → Elchi). **Tekin holat alohida Badge bilan**: `is_free: true` qatorda `amount: 0` keladi, 0 so'm jimgina ko'rinmasin («10+ posilka — tekin»).
- ⚠️ [finance] — `PATCH /finance/cashbox/balance` `source_type: "pickup_fee"` → 400 (faqat ichki tur).
- ✏️ [analytics] — `GET /analytics/dashboard` (SA/ADMIN, filial kesimisiz): `orders.pickup: { income, visits, paid_visits, free_visits, parcels }`, `orders.pickupIncome`, `orders.profitWithPickup`. `orders.profit` o'zgarmagan. Finance javob bermasa maydonlar yo'q, `failed_parts` da `pickup` (0 ko'rsatilmasin). `GET /analytics/reports/finance`: `pickup` bloki. `GET /finance/financial-balance/analytics`: `pickup_fee` manba sifatida o'zi chiqadi.
- 🟢 [finance] — market balansi haq summasiga kamayadi va manfiy bo'lishi mumkin; to'lov chegarasi sof balans. Marketga sof qarz to'langanda buyurtmalar to'liq yopiladi: keyingi to'lov ochiq haqni FIFO'ga qo'shadi.

→ Frontend: 1) qayd qilish oynasi (kuryer, market, posilka soni; sozlamadan oldindan «20 000 so'm» yoki «tekin» ni ko'rsatish, yakuniy qiymat javobdan), eng yaqin maket `superadmin-neworders-receive-confirm-dialog`; 2) `superadmin-payments-cash-detail-market` va `market-cashbox-my` «Operatsiyalar tarixi»da «Pickup haqi» qatori + tekin Badge, `parcel_count` bilan; 3) filtr `source_types=pickup_fee`; 4) moliyaviy balans va dashboardda «Pickup daromadi». Kunduzgi/tungi va 390px skrinshotlar PR'da.

### 2026-10-31 — `problem_contacts` paket va pochta skanida (CqBD8V4p)

- ✏️ [order] — `GET /transfer-batches/:id` va `GET /transfer-batches/:id/remaining`: `items[].order.problem_contacts: [{ name, phone, source }]` (paket sahifasi ham chop etadi).
- ✏️ [order] — `GET /scan/POST-…` va `GET /post/scan/:id`: `orders[]` qisqa shaklda `problem_contacts`, `region_id`, `district_id` qo'shildi (additive). Mantiq `GET /orders/:id` bilan bir xil: viloyat logisti, u yo'q — zaxira raqam, hech biri — `[]`; identity javob bermasa maydon yo'q.

### 2026-10-31 — To'lov tuzatish xabari filial menejerlariga (CsEZD8EX)

- 🟢 [notification] — `finance.payment_corrected`: BRANCH qabul qilgan to'lovda endi `branch_users` dagi MANAGER lar xabar oladi (`POST /managers` bilan yaratilganlar ham); eski `branches.manager_id` qiymati bo'lsa u ham, takror yuborilmaydi. FE'da o'zgarish shart emas.

### 2026-10-31 — To'lov tuzatish: xato maydonlari, `correction.related`, `correctable` (iPlY5yop)

- ✏️ [finance] — `POST /finance/history/:id/reverse` va `/correct-amount` xatolari (additive): `INSUFFICIENT_BALANCE` + `required` (kassa usuli yoki kartasi qoldig'ida kerak bo'lgan summa; kuryer to'lovida X, tahrirda ham X — avval X chiqadi; marketga to'lov tahririda farq), `NOT_CORRECTABLE` + `reason` (`unsupported_type` | `reversal_row` | `cashbox_deleted`), `WINDOW_EXPIRED` + `window_days` (`deadline` bilan birga). Istisno: `correct-amount` da kuryer joylashuvi mos kelmasa (gateway, 409 `NOT_CORRECTABLE`) `reason` yo'q, matn tushuntiradi.
- ✏️ [finance] — tarix javoblaridagi `correction` ga `payment_kind` (`courier_payment` | `market_payment`) va `related: null | { id, source_type, role, operation_type, amount, created_at }` qo'shildi: o'sha kassadagi juft oyoq — asl → yangi (tahrir) yoki teskari (qaytarish), teskari / yangi → asl. `related_history_id` o'zgarmagan.
- ✏️ [finance] — `GET /finance/history/:id` superadminga `correctable: { allowed, code?, reason?, deadline, window_days, root_history_id }`: `root_history_id` — zanjir birinchi to'lovining shu kassadagi oyog'i (eski yozuvda `null`). ⚠️ Qamrovdan tashqari turda (sotuv, qo'lda kirim/chiqim...) endi `correctable: null` (avval `allowed: false, code: "NOT_CORRECTABLE"`); teskari qatorda blok qoladi (`reason: "reversal_row"`). Boshqa rollarda kalit yo'q.

### 2026-10-31 — To'lov tuzatish: `payment_reversal` faqat ichki, `window_days` qat'iy (AG1Mlikw)

- ⚠️ [finance] — `PATCH /finance/cashbox/balance` `source_type: "payment_reversal"` → **400** (avval 200 qaytib, kassaga bog'lanmagan qator yozardi). Tur faqat ichki: teskari qatorni `POST /finance/history/:id/reverse` va `/correct-amount` yozadi. Filtrlar (`source_types=…,payment_reversal`) o'zgarmagan.
- ⚠️ [finance] — `PATCH /finance/payment-corrections/settings`: `window_days` faqat JSON butun son. `true`, `"7"` → 400 (avval `true` 1 bo'lib yozilardi). Forma `number` yuborsin.

### 2026-10-30 — Kargo to'lovi: `Idempotency-Key` (N3yNa6rO)

`POST /integrations/:id/remittances` endi ixtiyoriy `Idempotency-Key` sarlavhasini qabul qiladi. Ayni kalit bilan takror so'rov yangi to'lov ochmaydi, kassaga ikkinchi marta yozmaydi va birinchi to'lovni `idempotent_replay: true` bilan qaytaradi (200). Migratsiya 196. Deploy: integration-service, api-gateway.

→ Frontend: to'lov oynasi har ochilganda bitta kalit yaratib yuborsin (tarmoq takrorida ham pul ikki marta yozilmaydi). Hozir UI kalit yubormaydi, ikki marta bosish esa bitta so'rov bilan himoyalangan.
### 2026-10-30 — 🟢 RMQ requester imzosi (gShYHHGj, P2·B)

Deploy: **barcha servislar** (`libs/common`). Migratsiya **yo'q**, `openapi.json` o'zgarmagan, frontend ishi **yo'q**.
Yangi env: `RMQ_REQUESTER_SIG_MODE` (`off` sukut, test serverda `log`), `RMQ_REQUESTER_SIG_SECRET`.

Ichki RMQ xabarlaridagi `requester` HMAC bilan imzolanadi. HTTP kontrakti o'zgarmaydi. Faqat `enforce` yoqilgandan keyin
imzosi yaroqsiz ichki xabar `403 So'rov imzosi yaroqsiz` qaytaradi — oddiy foydalanuvchi oqimida bu chiqmasligi kerak.
Runbook: [`docs/ops/rmq-service-users.md`](../ops/rmq-service-users.md).
### 2026-10-31 — Ops: image'lar CI'da (kalit bilan), tashqi uptime monitor, rotatsiyada gateway swap (ZfI9nERJ)

Deploy: `deploy.yml` o'zgargani uchun keyingi deploy BARCHA servislarni qayta build qiladi. Migratsiya **yo'q**, API kontrakti
o'zgarmagan. Yangi repo variable: `CI_IMAGES_ENABLED` (sukut o'chiq). → FE'da ish yo'q.

### 2026-10-31 — Ops: zaxira nusxalarni shifrlash (kalit bilan) va oylik tiklash mashqi (6RaEn5cN)

Deploy: faqat skriptlar va workflow. Migratsiya **yo'q**, API kontrakti o'zgarmagan. Yangi env: `OFFSITE_ENCRYPTION_KEY`
(sukut bo'sh, eski xulq), repo variable `RESTORE_DRILL_ENABLED` (sukut o'chiq).

- [2026-10-31] 🟢 [infra] — off-site DB va MinIO nusxalari kalit berilsa client-side shifrlanadi. → FE'da ish yo'q.

### 2026-10-31 — Ops: deploy env preflight va readiness darvozasi, POSTGRES_PASSWORD validatori (AFiXurLH)

Deploy: `deploy.yml` va `libs/common` o'zgargani uchun keyingi deploy BARCHA servislarni qayta build qiladi. Migratsiya
**yo'q**, yangi env **yo'q**, API kontrakti o'zgarmagan.

- [2026-10-31] 🟢 [infra] — `POSTGRES_PASSWORD` production'da ≥ 24 belgi (Joi). `SUPERADMIN_PASSWORD` ≥ 12 bilan birga deploy
  boshida, serverga tegilmasdan tekshiriladi. Deploy endi `/health/readiness` hamma servis uchun ok bo'lgandagina yashil,
  aks holda rollback. → FE'da ish yo'q.

### 2026-10-30 — Inglizcha xatolar o'zbekchaga: 4xx/5xx matnlari va class-validator (ZDweRm02)

Deploy: **api-gateway, identity, order, logistics, finance, branch, investor, notification, file, catalog, c2c** (faqat
matnlar, har biri alohida chiqishi mumkin). Migratsiya **yo'q**, yangi env **yo'q**, `openapi.json` o'zgarmagan.
HTTP status, `code` maydonlari va javob konverti **o'zgarmagan**.

- [2026-10-30] ✏️ [ko'p servis] — foydalanuvchiga chiqadigan xabarlar o'zbekcha: «Order not found» → «Buyurtma topilmadi»,
  «Transfer batch not found» / «Batch not found» → «Paket topilmadi», «Post not found» → «Pochta topilmadi», kuryer, menejer,
  market, viloyat, tuman, kassa, fayl, bildirishnoma, foydalanuvchi, investor; `X is required` → `X majburiy`; «Insufficient
  cash balance» → «Naqd kassada yetarli mablag' yo'q»; `… service response timeout` (504) → `… xizmati vaqtida javob bermadi
  (timeout)`; 401 «Invalid credentials» → «Telefon raqami yoki parol noto'g'ri», «Invalid refresh token» → «Refresh token
  yaroqsiz»; Nest'ning 403 «Forbidden resource» → «Bu amal uchun ruxsat yo'q».
- [2026-10-30] ✏️ [gateway] — class-validator xabarlari o'zbekcha (global `UzValidationPipe`, `apps/api-gateway/src/validation`):
  `name must be longer than or equal to 2 characters` → `name: kamida 2 belgi bo'lishi kerak`, `property x should not exist` →
  `x: bunday maydon qabul qilinmaydi`, `items.0.each value in tags must be a string` → `items.0.tags (har bir qiymat): matn
  bo'lishi kerak`. **Maydon nomi va yo'li saqlanadi** (`/scheduled_at/` kabi tekshiruvlar ishlaydi), DTO'dagi maxsus o'zbekcha
  xabarlar o'zgarmaydi, konvert avvalgidek (`message: string[]`, `. ` bilan qo'shiladi).
- ⚠️ **Inglizcha qoldi (ataylab):** 401 `Session revoked` — FE aynan shu matnni solishtiradi (`setupInterceptors.ts`,
  `sessionRevoked.ts`); `Idempotency in_progress` — gateway matndan taniydi; hamkor API (`/partner/*`) va webhook javoblari —
  tashqi shartnoma (`POST /partner/shipments/:id/cancel` ham eski matnni oladi: `partner-cancel-messages.ts`);
  `integration-service` va provayder/settlement ichki yo'llari; 5xx «Internal server error».
- 🔧 FE: majburiy o'zgarish yo'q. Matn bo'yicha taniladigan joylar tekshirildi va ishlaydi: `getPackageReceiveError`,
  `new_orderDetail` («allaqachon»), `backendBranchErrors`, `courierDistrict` («tuman topilmadi»). Eslatma: FE test mock'larida
  inglizcha matnlar qolgan (`Order not found` va h.k.) — ishga ta'sir qilmaydi.
### 2026-10-30 — BOT-3: Telegram karta tranzaksiyadan tashqarida, kechikkan karta tahrirlanadi

Deploy: **notification-service** (docker-compose.prod.yml: `DB_POOL_MAX=20`). Migratsiya **`1716000000191`**
(`telegram_order_cards.message_id` NULL bo'lishi mumkin, `telegram_outbox.card_order_id`).

- [2026-10-30] 🟢 [notification] — market guruhi kartasi Telegram 429 bilan kechiksa ham keyingi holatlarda yangilanadi,
  ikkinchi karta yuborilmaydi. API o'zgarmagan. → FE o'zgarishi shart emas.

### 2026-10-30 — Xavfsizlik B: SSRF DNS pinning va fayl egaligi reestri (dgvwZasd)

Deploy: **file-service + api-gateway + integration-service + finance-service** (+ libs/common). Migratsiya **191**
(`file_schema.file_objects`). Yangi env: `FILE_OWNERSHIP_ENFORCE` (api-gateway, sukut `off`). `openapi.json` qayta
yaratildi. Frontend'da kod o'zgarishi **shart emas**.

- [2026-10-30] 🟢 [file] — `GET /files/:key` va `GET /files/:key/content`: yangi yuklangan (reestrdagi) maxfiy fayl uchun
  `FILE_OWNERSHIP_ENFORCE=on` bo'lganda 403 ko'proq holatda keladi: boshqa filial xodimi (HQ'dan tashqari) o'z doirasidan
  tashqaridagi faylni ocha olmaydi. Yuklagan foydalanuvchi esa faylni buyurtmaga biriktirilishidan oldin ham oladi (kuryer
  uchun ilgari 403). Reestrni tekshirib bo'lmasa — **503** (keyinroq qayta urinish). Eski fayllar, `files/signed/:token`
  havolalari, `photo_url` / `file_url` va javob shakllari o'zgarmadi. → `ProofGallery` 403 ni allaqachon «ochib bo'lmadi»
  deb ko'rsatadi, o'zgarish shart emas.
- [2026-10-30] 🟢 [integration] — SSRF: chiquvchi integratsiya so'rovi endi tekshirilgan IP'ga ulanadi (DNS rebinding).
  Xato matni `Host … resolves to a non-public address` yoki `Could not resolve host` bo'lishi mumkin (`POST
  /admin/partners/:id/webhook-test` javobidagi `error`). Kontrakt o'zgarmadi.
### 2026-10-30 — Foydalanuvchi yaratishda tasodifiy parol + SMS, birinchi kirishda parolni almashtirish, eski parol tekshiruvi (aidsxJ2H)

Deploy: **identity-service + notification-service + api-gateway** (birga; avval notification — yangi RMQ buyruqlari
`notification.sms.send_temp_password`, `notification.sms.delivery_status`). **Migratsiya bor:** `1716000000194-UserTempPasswordSms`
(`identity_schema.admins.password_change_forced` sukut `false` — mavjud foydalanuvchilar o'zgarmaydi; yangi jadval
`identity_schema.user_password_sms` — parol YO'Q, faqat SMS jurnali) va `1716000000195-SmsTempPasswordTemplate`
(`notification_schema.sms_outbox.redacted_text`; `sms_templates` ga `user.temp_password` (uz, «security») — **provayderda
(Eskiz) tasdiqlatish kerak**, `needs_provider_approval: true`). Yangi env: `PASSWORD_CHANGE_REQUIRE_OLD` (identity, sukut
`off`). `openapi.json` qayta yaratildi.

- [2026-10-30] ✏️ [identity+gateway] — `POST /admins`, `/registrators`, `/logists`, `/couriers`, `/managers`, `/markets`:
  yangi `password_mode: 'generate_sms' | 'manual'` (sukut **`generate_sms`**) va `must_change_password?: boolean`.
  `generate_sms` — tizim 12 belgili tasodifiy parol yaratadi (chalkash belgilarsiz, siyosatga mos), foydalanuvchi telefoniga
  SMS (`sms_outbox`, «security» — tungi taqiqqa tushmaydi), `must_change_password` doim `true`; `password` **yuborilmaydi**
  (yuborilsa 400), `must_change_password: false` — 400. `manual` — `password` majburiy, SMS yo'q, `must_change_password`
  ixtiyoriy (sukut `false`). **Moslik:** `password_mode` yo'q, `password` bor — `manual` (hozirgi forma o'zgarishsiz ishlaydi).
  Javob `data`: foydalanuvchi + `password_mode` + `password_sms` (`manual` da `null`):
  `{ status: 'pending'|'sent'|'delivered'|'failed', failure_reason, failure_message, requested_at, sent_at, delivered_at,
  resend_available_at, resends_left_today }`. `pending` — navbatda (provayderga hali berilmagan), `sent` — provayder qabul
  qildi. **Parol javobda YO'Q.** SMS yuborilmasa ham foydalanuvchi yaratiladi: 201, `status: 'failed'` + `failure_reason`
  (`sms_disabled`, `daily_cap_exceeded`, `provider_not_configured`, `invalid_phone`, `template_error`,
  `notification_unavailable`, `provider_rejected`, `provider_unavailable`, `not_delivered`, `staging_blocked`),
  `failure_message` — o'zbekcha, top-level `message` ham «…yaratildi, lekin SMS yuborilmadi: …».
- [2026-10-30] 🆕 [gateway] — `POST /users/:id/password/resend-sms` (superadmin; admin — admin/superadmin'dan boshqasi;
  menejer — faqat o'zi yaratgan kuryer; o'ziga — 403; nishon roli admin/registrator/logist/courier/manager/market, boshqasi
  400): YANGI vaqtinchalik parol + SMS, eski parol darhol ishlamaydi, foydalanuvchining barcha sessiyalari yopiladi
  (`sessions_revoked`), `must_change_password: true`. 200 `data: { user_id, must_change_password, password_sms }`.
  **SMS navbatga tushmasa (`status: 'failed'`) parol va sessiyalar O'ZGARMAYDI** — foydalanuvchi qulflanmaydi, xabar
  «SMS yuborilmadi: … Parol o'zgarmadi». Navbatga tushib, keyin provayder rad etsa (`sms-status` → `failed`) — parol allaqachon
  yangi: qayta yuborish yoki `PATCH /users/:id { password }`.
  Chegara: **60 s da bir marta** — 429 `code: PASSWORD_SMS_COOLDOWN`, **kuniga 5 marta** (Toshkent kuni) — 429
  `PASSWORD_SMS_DAILY_LIMIT`; ikkalasida `retry_after_seconds` (+ `Retry-After`).
- [2026-10-30] 🆕 [gateway] — `GET /users/:id/password/sms-status` (huquq — resend bilan bir xil): oxirgi parol SMS'ining
  JONLI holati `data: { user_id, must_change_password, password_sms | null }` — natija oynasidagi «SMS yuborildi /
  Yetkazildi» qadamlari uchun (bir necha soniyada bir so'rash; `delivered` / `failed` — to'xtatish).
- [2026-10-30] ⚠️ [gateway] — **Birinchi kirish darvozasi:** admin / tizim bergan parol (`generate_sms`, `manual` +
  `must_change_password: true`, resend) bilan kirgan foydalanuvchi tokenida `pwd_change` + `pwd_forced`; parolni
  almashtirmaguncha **`PASSWORD_CHANGE_GATE` ga qaramay** faqat `GET/PATCH /auth/my-profile`, `GET /auth/validate`,
  `POST /auth/logout`, `POST /auth/refresh` ishlaydi, qolgani **403 `code: PASSWORD_CHANGE_REQUIRED`**. NDmZMzCP ning «zaif
  eski parol» bayrog'i (faqat `pwd_change`) — avvalgidek env bilan (sukut o'chiq) — mavjud foydalanuvchilar qulflanmaydi.
- [2026-10-30] ✏️ [identity+gateway] — `PATCH /auth/my-profile` (va o'zini `PATCH /users/:id`): ixtiyoriy **`old_password`**.
  Berilsa DOIM tekshiriladi — noto'g'ri: 400 `OLD_PASSWORD_INVALID` («Joriy parol noto'g'ri»; 401 EMAS — chiqarib
  yuborilmaydi). Berilmasa: `PASSWORD_CHANGE_REQUIRE_OLD=off` (sukut) — avvalgidek saqlanadi (hozirgi `{ password }` so'rovi
  buzilmaydi); `on` — 400 `OLD_PASSWORD_REQUIRED` («Joriy parolni kiriting»). Yangisi joriysi bilan bir xil — 400.
  Yangi parol — siyosat (kamida 8, xodim 10). Muvaffaqiyatda `must_change_password` va `pwd_forced` tushadi — keyin
  `POST /auth/refresh` (bayroqsiz token). Admin boshqa foydalanuvchi parolini o'rnatganda `old_password` kerak emas.
- 🔧 FE (`src/auth/**`, urozov04; tayyor ish: `fe-1026-userpw` branch, `dev` ga kirmagan): **Profil «Parolni o'zgartirish» oynasi va
  «Yangi parol o'rnating»** (`ChangePasswordDialog`) ga «Joriy parol» maydoni (`old_password`) — FE chiqqach prod'da
  `PASSWORD_CHANGE_REQUIRE_OLD=on`. Hozirgi oyna 403 `PASSWORD_CHANGE_REQUIRED` da ochiladi — darvozaga tayyor, lekin «Keyinroq»
  tugmasi `pwd_forced` da ma'nosiz. Yaratish formasi (`superadmin-users-create-password-sms`): «Parolni qanday berish» —
  `password_mode` (sukut `generate_sms`, parol maydoni yashirin), `manual` da parol + «Birinchi kirishda parolni almashtirishni
  talab qilish» (`must_change_password`); natija oynasi (`superadmin-users-create-password-result-dialog`) — `password_sms`
  holati, `sms-status` bilan yangilash, «SMS'ni qayta yuborish» (`resend_available_at` gacha sanoq, 429 da
  `retry_after_seconds`), `failure_message`.
- 🟢 Ops: prod Eskiz hozir TEST rejimda — haqiqiy matn rad etiladi (`status: failed`, `provider_rejected`) to `user.temp_password`
  shabloni moderatsiyadan o'tmaguncha; «security» SMS OTP kvotasini ishlatadi (`SMS_OTP_DAILY_CAP`, prod 5). Shungacha
  yaratishda `manual` ishlating. `sms_outbox.text` da parol faqat yuborilguncha turadi (OTP kabi); provayder qabul qilgach yoki
  terminal xatoda `redacted_text` bilan almashadi, provayder xatosi matnni aks ettirsa ham `last_error` / `last_response` / log
  tozalanadi.
### 2026-10-30 — Kiruvchi posilkalar: qop bo'yicha keldi soni (Sm3LZ6EN)

Deploy: **order-service + api-gateway**. Migratsiya **yo'q**. `openapi.json` qayta yaratildi.

- [2026-10-30] ✏️ [order] — `GET /orders/external` javobiga `meta.batches` qo'shildi (qolgan maydonlar o'zgarmagan):
  `{ meta: { batches: [{ external_batch_token, external_batch_ref, external_batch_size, received_count, pending_count }] } }`.
  Sahifada uchragan har qop uchun bitta yozuv (`external_batch_token` bo'sh qatorlar kirmaydi, qopsiz sahifada `[]`).
  Sonlar **butun qop** bo'yicha — sahifa, `status` va sana filtrlari kesmaydi, o'chirilganlar kirmaydi; bitta GROUP BY.
  - `received_count` — qabul qilingan a'zolar (`new` dan keyingi holat). Hamkor qabuldan **oldin** bekor qilgan posilka
    (`cancelled`, pochtasiz) Elchiga yetib kelmagan, u **kirmaydi**.
  - `pending_count` — hali `new` a'zolar.
  - **Keldi = `received_count + pending_count`**, `external_batch_size` — hamkor aytgan son (`null` bo'lishi mumkin).
    Misol: hamkor 3 dedi, 1 tasi avval qabul qilingan, 1 tasi ro'yxatda → `3 / 1 / 1`, ya'ni «2/3 keldi».
  - Doira ro'yxat bilan bir xil: market — o'zi, menejer/registrator — o'z filiali (filial sharti ro'yxatdagidek
    `branch_id` / `holder_branch_id` / `home_branch_id`), `market_id` filtri ham qo'llanadi. Begona filial yoki market
    a'zosi sanalmaydi — filial doirasida son `external_batch_size` dan kam chiqishi mumkin.
  - Bir necha sahifa olganda (`fetchAllIncomingOrders`) har sahifaning `meta.batches` i token bo'yicha birlashtiriladi —
    bir qop uchun sonlar sahifalarda bir xil.
  → Frontend: «N ta qop chala keldi» bloki va «2/3» belgisi shu sonlardan, har qop uchun `GET /scan/:token` so'ralmaydi
  (DamKku7C). Faqat `external_batch_ref` bor, token yo'q qop bu ro'yxatga **kirmaydi**.
- [2026-10-30] ✏️ [order] — `POST /orders/external/receive-by-scan`: qop QR'i skanerlanganda javobda
  `data.batch: { external_batch_token, size, received_count, pending_count, scanned_count }` va `data.batches` (shu shakl,
  har qop uchun). Sonlar **qabuldan keyingi** holat; `scanned_count` — shu so'rovda qabul qilinganlari (`received_count`
  ichida). Bir so'rovda bir necha qop bo'lsa `batch: null` — `batches` dan oling. Qop skanlanmagan yoki son olinmagan bo'lsa
  `batch: null`, `batches: []` (qabul baribir bajarilgan, `ok`/`received` o'zgarmaydi). `ok: false` javobida bu maydonlar yo'q.
- [2026-10-30] ✏️ [order] — `GET /scan/:token` (`type: batch`) javobida ham `data.batch` (shu shakl): hech narsa qabul
  qilinmagan, `received_count` — avval qabul qilinganlari, `scanned_count` = `pending_count` (shu QR ochadigan posilkalar).
  Doirada a'zo bo'lmasa `batch: null`. → Sariq «Qop BP-24817: 2/3 keldi» ikkala javobda ham
  `received_count + pending_count` / `size` formulasi bilan (`received_count / size` skan oldidan kam ko'rsatadi).
- [2026-10-30] ⚠️ [order] — `GET /scan/:token` (`type: batch`) market rolida endi faqat **o'z** a'zolarini qaytaradi
  (`count`, `members`), begona qop — 404 (buyurtma QR qoidasi bilan bir xil). Xodim rollari uchun `count`/`members` o'zgarmagan.
### 2026-10-30 — BOT-3 #6 tuzatishlari: supergroup va nofaol guruh

Deploy: **notification-service** (+ libs/common). Migratsiya yo'q.

- [2026-10-30] 🆕 [notification] — yangi bildirishnoma turi `telegram.market_channel_inactive` (market EGASIGA, in-app +
  shaxsiy Telegram): «Telegram guruhingiz nofaol» — bot guruhdan chiqarildi yoki xabar yuborish huquqi olindi.
  `data: { chat_id, reason: "kicked" | "left" | "blocked_on_send" | "chat_not_found" }`. → FE: tur nomi/ikon
  (sozlamalar ro'yxatida o'chirib bo'lmaydi — `user_can_mute: false`).
- [2026-10-30] 🔧 [notification] — nofaol market guruhini market o'zi qayta ulay oladi: `GET
  /notifications/me/telegram-groups` da `is_active: false` va `inactive_reason` ∈ `kicked` | `left` | `chat_not_found` |
  `blocked_on_send` bo'lgan qator uchun kabinetdagi «Telegram guruhini ulash» kodi (avval «allaqachon ulangan» xatosi
  berardi) o'sha qatorni qayta yoqadi. `manual` (admin o'chirgan) va sababsiz (eski) qatorlar — faqat admin PATCH orqali.
  `blocked_on_send` (huquq olingan) — huquq qaytsa odatda bir necha daqiqada o'zi yoqiladi.
  → FE: shu sabablardagi nofaol qatorga «Qayta ulash» tugmasi (hozir `canLink` faqat `kind === 'none'`), kuzatuvchi
  `is_active === true` ni kutadi; `manual` / sababsiz qatorda tugma yo'q («Admin o'chirgan»).

### 2026-10-30 — Narx: hamkor tarifi dvigatelga ulandi, «o'lchov kutilmoqda» (6tGZzupr)

Deploy: **api-gateway + catalog-service + integration-service + logistics-service + order-service** (+ libs/common).
Migratsiya **yo'q**, yangi env **yo'q** (gateway mavjud `SALE_PRICING_ENGINE` / `SALE_PRICING_ENGINE_MARKET_IDS` ni o'qiydi,
sukut `off` — prod narxlari o'zgarmaydi). `openapi.json` qayta yaratildi.

- [2026-10-30] ✏️ [catalog] — mahsulot qatorlariga `needs_measurement: boolean` qo'shildi (`GET /product`, `/product/:id`,
  `/product/market/:id`, `/product/my-products`). Saqlanmaydi — o'lchovdan kelib chiqadi: og'irlik yo'q yoki hajm yoqiq va
  L/W/H yo'q (narx dvigateli `estimated` qoidasi bilan AYNI). Registrator `PATCH /product/:id` bilan o'lchov kiritsa o'zi
  `false` bo'ladi. O'lchovsiz **eski** mahsulotlar ham `true`.
- [2026-10-30] 🆕 [catalog] — `GET /product?needs_measurement=true|false` (`1`/`0` ham) — «O'lchov kutilmoqda» filtri;
  boshqa qiymat 400. Soni uchun javobdagi `total` (`limit=1` yetarli). → **Registrator ro'yxati (frontend ishi):**
  `/products` hozir v1 (`src/pages/products/list/index.tsx`) — jadval v2 `DataTable` + `Pagination` ga o'tadi, nom yonida
  `Badge` «O'lchov kutilmoqda» va holat filtri (taklif; maketda joyi yo'q — ega qarori kerak), o'lchov tahrirlash oynasida
  `weight_kg`, `length_cm`, `width_cm`, `height_cm`, `volumetric_enabled` maydonlari. Kunduzgi/tungi va 390px skrinshot,
  `npm run design:guard -- --diff`.
- [2026-10-30] ✏️ [partner] — `GET /partner/tariff`: yangi ixtiyoriy query `weight_kg`, `length_cm`, `width_cm`, `height_cm`,
  `express`, `pickup`, `region_id`, `district_id`; javobga `estimated`, `tariff_source` (`profile`|`engine`), `quote`
  (dvigatel hisobi yoki `null`) qo'shildi. `market_tariff` — Elchi sotuvda oladigan summa (`SALE_PRICING_ENGINE` o'chiq —
  profil tarifi, avvalgidek). O'lchovsiz — `estimated: true` va baza tarif; profilda tarif `null` bo'lsa tarif jadvali bazasi
  (jimgina 0 emas), u ham bo'lmasa 503; profilda aniq 0 — 0 qoladi (sotuvda ham 0), yonida `quote`.
  Kontrakt: `docs/public/MARKETPLACE_API.md` §4. Hamkor kabineti ekrani ishlatmaydi — FE o'zgarishi shart emas.
- [2026-10-30] ✏️ [partner] — `POST /partner/shipments`, `PATCH /partner/shipments/:id`: `items[]` ga ixtiyoriy `weight_kg`,
  `length_cm`, `width_cm`, `height_cm` (L/W/H uchalasi birga). `external_product_id` bilan yuborilsa avtomatik mahsulotga
  yoziladi, mavjud mahsulotda faqat bo'sh maydon to'ldiriladi (xodim o'lchovi almashtirilmaydi). Eski so'rov o'zgarishsiz.
- [2026-10-30] 🟢 [catalog] — hamkor yo'lidan yaratilgan mahsulot jurnalda `user_role: "system"`, `metadata.source: "system"`,
  `metadata.via: "partner:<id>"`, `metadata.needs_measurement` bilan ko'rinadi.
- [2026-10-30] 🟢 [marketplace — alohida repo, alohida karta] — Elchi tomoni tayyor, marketplace hali o'lchov yubormaydi:
  `apps/elchi-integration/src/elchi-api.client.ts` `ElchiTariffInput` (`weight_kg`, `length_cm`, `width_cm`, `height_cm`,
  `region_id`, `district_id`) va `getTariff`; `apps/checkout-service/src/checkout.service.ts` `quote()` savat o'lchovini
  yuborishi kerak (hozir `regionId`/`districtId` klientda jimgina tashlab yuboriladi); `confirm-sales-order.service.ts`
  posilka `items` ga `external_product_id` va o'lchov qo'shishi kerak (hozir `{ name, quantity }`). Solishtirish
  (`marketplace` a01e861 o'qildi): hozir savatdagi `deliveryFee` = `market_tariff` = profil tarifi = Elchi sotuvda oladigan
  summa, farq yo'q. Dvigatel yoqilgach ham erkin matnli posilkada qo'shimcha 0 — farq faqat minimal narx qoidasida
  (`min_delivery_price`, kuryer + filial ulushi) va savat bilan sotuv orasida tarif o'zgarsa. Marketplace o'lchov yuborishni
  posilkada boshlab, tarif so'rovida boshlamasa — savat past chiqadi. To'liq jadval: `MARKETPLACE_API.md` §4.
### 2026-10-30 — BOT-3c: Telegram yetkazish holati jim yo'qolmaydi

Deploy: **notification-service** (+ libs/common enum). Migratsiya **`1716000000192`** (`telegram_outbox.notification_ids`,
yangi `telegram_blocked_chats` + eski sessiya blok belgilarini ko'chirish) — servisdan OLDIN.

- [2026-10-30] ✏️ [notification] — `delivery.telegram` da yangi qiymat **`retrying`**: shaxsiy Telegram xabari 429/5xx
  ga uchradi, outbox qayta yuboryapti (`sent` EMAS; ilgari `sent` deb ko'rsatilardi). Guruh relay'ida (bekor / market
  guruhi) `queued` — xabar navbatda. Ikkalasining yakuni (`sent` / `failed` + `telegram_error`) keyinroq yoziladi.
  → FE: `retrying` ni «⏳ qayta urinilmoqda» (`queued` bilan bir guruh, «yuborildi» EMAS) deb ko'rsating; noma'lum
  holat sifatida «yuborildi» ga tushmasin.
- [2026-10-30] 🟢 [notification] — bekor guruhi xabari dispatch tranzaksiyasi ichida navbatga yoziladi (servis restartida
  ham ketadi); botni bloklagan odamga 24 soatdan keyin ham urinilmaydi (`member` / `/start` da qayta ochiladi).
  → FE o'zgarishi shart emas.

### 2026-10-30 — T1: hamkor (marketpleys) integratsiyasini jonli sinash (RJcckQ6I)

Deploy: **integration-service + api-gateway** (+ libs/common). Migratsiya **yo'q**. `openapi.json` qayta yaratildi.

- [2026-10-30] 🆕 [integration] — `GET /admin/partners/:id/markets` (superadmin, admin; registrator / menejer → 403) —
  hamkorning faol sotuvchilari, yangi → eski, sahifalashsiz:
  `{ data: [{ ref_id, external_seller_id, elchi_market_id, market_name, phone_number, tariff_home, tariff_center,
  created_at }] }`. Market o'chirilgan / topilmasa — `market_name`, `phone_number`, tariflar `null` (qator qoladi).
  Hamkor yo'q → 404. → Hamkor kartasida «Sotuvchilar» jadvali.
- [2026-10-30] 🆕 [integration] — `POST /admin/partners/:id/markets` `{ "external_seller_id": "shop-9",
  "elchi_market_id": "1234" }` — hamkor sotuvchisini Elchi'dagi **mavjud** marketga bog'lash (superadmin, admin).
  `external_seller_id` trim, 1..100; `elchi_market_id` faqat raqam (son ham qabul qilinadi). Javob **201**
  `{ data: { ref_id, external_seller_id, elchi_market_id, tariff_home, tariff_center } }` — tariflar marketning
  hozirgi qiymati (bog'lash ularni **o'zgartirmaydi**). Xatolar: hamkor yo'q / market yo'q, o'chirilgan yoki market
  emas (masalan kuryer id) → 404; shu sotuvchi bu hamkorda allaqachon faol → 409 `code: "PARTNER_SELLER_TAKEN"`;
  market boshqa hamkorning faol sotuvchisida → 409 `code: "PARTNER_MARKET_TAKEN"`. Avval o'chirilgan o'sha
  (hamkor, sotuvchi) juftligi bo'lsa — yangi qator emas, o'sha **tiklanadi** (`ref_id` eski). Jurnalda
  `PartnerMarketRef` (yangi — `created`, tiklash — `updated`). Bog'lagandan keyin hamkorning `POST /partner/markets`
  (o'sha `external_seller_id`) → 200 `idempotent: true` (yangi market ochilmaydi), `POST /partner/shipments` shu
  marketga ruxsat beradi. → «Mavjud marketni bog'lash» formasi; 409 da `code` bo'yicha xabar.
- [2026-10-30] 🟢 [integration] — `settlement.payment` webhooki endi faqat **faol** bog'lanish bo'yicha yuboriladi
  (o'chirilgan bog'lanishdagi marketga to'lov hamkorga ketmaydi).

**Hodisalar (hamkor webhooki).** Deploy: **order-service** (K3).

- [2026-10-30] 🟢 [order] — hamkor posilkasi (`external_id` bor) uchun `shipment.status_changed` endi yana ikki
  holatda yuboriladi: `status: "received"` — Elchi HQ'da qabul qildi (`POST /orders/receive`, skan qabuli ham) va
  `status: "on the road"` — posilka pochta bilan yo'lga chiqdi (pochta kuryerga jo'natildi yoki filiallararo
  FORWARD paket jo'natildi). Bu hodisalarda `collected_from_customer`, `elchi_fee`, `market_amount` — `null`,
  `cod_collected` — 0. Webhook navbatga qo'yilmasa ham (integration ishlamasa) qabul javobi 200. Eski tashqi
  adapterlar (`integration.sync.enqueue`) bu holatlarni olmaydi; o'tgan buyurtmalar uchun backfill yo'q. Hamkor
  monitorida (`GET /admin/partners/webhooks`) yangi `new_status` qiymatlari ko'rinadi. → FE o'zgarishi shart emas.
- [2026-10-30] 🟢 [docs] — hamkor hujjati `docs/public/MARKETPLACE_API.md` kodga moslandi (§5.1 javoblari 201/200,
  §5.2 maydonlari — `label_token`, qop maydonlari, `comment`, `where_deliver` standarti `center`; §6.5 haqiqiy statuslar;
  §6.6 `settlement.payment`) va Postman to'plami qo'shildi: `docs/public/elchi-partner-api.postman_collection.json`.
### 2026-10-30 — BOT-2: Telegram bot maxfiyligi

Deploy: **identity-service + api-gateway + notification-service + order-service + finance-service** (+ libs/common).
Migratsiya **`1716000000189`** (`notification_schema.telegram_markets.linked_by`, eskilari audit jurnalidan; trigger
`telegram_chats.linked_by` ga ham). `openapi.json` qayta yaratildi.

- [2026-10-30] ⚠️ [identity/gateway] — `POST /auth/telegram` (Mini App) endi **faqat kuryerga**: boshqa rol → **403**
  `{ code: "TELEGRAM_COURIER_ONLY" }`. Mini App tokeni bilan faqat `POST /orders/scan-assign` va
  `POST /telegram/scan/done` ishlaydi, qolgan har qanday route (masalan `GET /orders`) → **403**. Nofaol qilingan yoki
  Telegram'ni uzgan xodimning Telegram tokeni ≤60 s ichida **401**. `must_change_password` bo'lsa va
  `PASSWORD_CHANGE_GATE=on` — skan 403 `PASSWORD_CHANGE_REQUIRED`. → `/tg/scan`: 403 `TELEGRAM_COURIER_ONLY` da
  «Mini App faqat kuryerlar uchun» xabari; 401 da Mini App'ni qayta ochishni so'rash.
- [2026-10-30] ⚠️ [notification] — market Telegram guruhini endi faqat **market egasi** yoki admin ulaydi:
  `POST /telegram/link-code {purpose:'market_group'}` market operatoriga → **403**. → Operator kabinetida «Guruhni
  ulash» tugmasini yashirish.
- [2026-10-30] 🆕 [notification] — `GET /notifications/me/telegram-groups` elementlarida `linked_by` (id | null) va
  `linked_by_owner` (true — egasi ulagan; **false — boshqa xodim, masalan avval operator ulagan**; null — ulanmagan yoki
  noma'lum). `GET /notifications` (telegram_markets) qatorlarida `linked_by`. → `linked_by_owner === false` bo'lsa
  egaga «Bu guruhni siz ulamagansiz — tekshirib, kerak bo'lsa qayta ulang» ogohlantirishi.
- [2026-10-30] 🟢 [order] — bekor guruhi xabari «Guruhda mijoz ismi va telefoni» sozlamasiga bo'ysunadi (o'chiq — ism
  yo'q, telefon `+998 90 *** ** 12`, manzil faqat tuman). Smena hisoboti marketga — egasining shaxsiy Telegram'iga;
  ulanmagan bo'lsa guruhga faqat summasiz «Smena yakunlandi — kabinetda ko'ring». FE o'zgarishi shart emas.
### 2026-10-30 — BOT-3a: Telegram bot uchun alohida RMQ navbati

Deploy: **notification-service + api-gateway** (+ libs/common). Migratsiya yo'q. Yangi env
`RABBITMQ_NOTIFICATION_BOT_QUEUE` (sukut `notification_bot_queue`); navbatni gateway ham e'lon qiladi, lekin navbat
60 s TTL bilan — update faqat consumer TTL ichida tursa yo'qolmaydi: **notification-service baribir birinchi**.

- [2026-10-30] 🟢 [notification] — bot update'lari alohida navbatda: bildirishnoma to'lqinida ham bot tugmalari
  kechikmaydi. `GET /health/readiness` → `NOTIFICATION` qatorida ixtiyoriy `bot_queue: {status, latency_ms?, error?, error_kind?}`
  (yangi xizmat qatori YO'Q; bot navbati ishlamasa `NOTIFICATION` qatori `down`). → FE o'zgarishi shart emas.
### 2026-10-30 — BOT-3 #6: Telegram guruhi supergroup'ga aylanganda xabarlar yo'qolmaydi

Deploy: **notification-service**. Migratsiya yo'q.

- [2026-10-30] 🟢 [notification] — market guruhi supergroup'ga aylansa ulanish yangi chat id'ga o'zi ko'chadi
  (`GET /notifications` da `group_id` yangilanadi), xabarlar qayta yuboriladi. Botdan yozish huquqi olinsa — guruh nofaol
  (`inactive_reason: "blocked_on_send"`) + adminga xabar. → FE o'zgarishi shart emas.
### 2026-10-30 — T3: kassa — qo'lda chiqim va HQ'ga o'tkazmalarda chek rasmi + AI tahlili (QlLf33Ma)

Deploy: **finance-service + api-gateway + ai-service** (+ libs/common). Migratsiya **`1716000000188`**
(`finance_schema.cashbox_receipts`). `openapi.json` qayta yaratildi. Faqat qo'shimcha maydonlar — chek talab
qilinadigan uch operatsiyadan tashqari ortga mos.

**Qayerda chek:** (a) qo'lda chiqim `PATCH /finance/cashbox/spend` (`manual_expense`); (b) kuryer → HQ
`POST /finance/cashbox/payment/courier` va (c) filial → HQ `POST /finance/cashbox/branch-to-main` — faqat
`payment_method: "click"` da (`courier_to_hq` / `branch_to_hq`). Naqd o'tkazma, `click_to_market` — chek yo'q.

**Saqlash:** operatsiyaga biriktirilgan chek va rasmi **o'chirilmaydi** — tarix qatori, tafsilot va
`GET /finance/receipts/:id` orqali istalgan vaqtda ko'riladi (havola har so'rovda yangidan, 300 s). Faqat
24 soat ichida biriktirilmagan qoralama tozalanadi.

- [2026-10-30] 🆕 [finance] — `GET /finance/receipt-settings` (superadmin/admin/menejer) →
  `{ manual_expense: { photo_required, ai_enabled }, hq_transfer: { photo_required, ai_enabled }, updated_at,
  updated_by }`; sukut — hammasi `true`. `PATCH /finance/receipt-settings` — **faqat superadmin**;
  `photo_required:false` yolg'iz kelsa AI ham o'chadi; AI yoqiq + rasm o'chiq → 400 `RECEIPT_AI_REQUIRES_PHOTO`.
  → Sozlamalar sahifasida ikki guruh uchun ikki kalit.
- [2026-10-30] 🆕 [finance] — `POST /finance/receipts` (multipart: `kind`, `photo` — jpeg/png/webp ≤ 5 MB) →
  201 `{ receipt_id, kind, state: "draft", photo_url, photo_url_expires_in: 300 }`. Superadmin/admin — har tur,
  menejer — faqat `manual_expense`, boshqalar 403. Rasm o'chiq turga → 400 `RECEIPT_DISABLED`; > 5 MB yoki
  boshqa tur → 400. → Operatsiya formasida avval rasm yuklanadi, keyin `receipt_id` yuboriladi.
- [2026-10-30] ✏️ [finance] — yuqoridagi uch operatsiya tanasida ixtiyoriy **`receipt_id`**. Rasm yoqiq turda
  cheksiz → 400 `RECEIPT_REQUIRED` («Chek rasmini yuklang», pul o'zgarmaydi). Xatolar (`code` bo'yicha xabar):
  `RECEIPT_NOT_FOUND` 400, `RECEIPT_NOT_OWNER` 403 (boshqa xodim yuklagan), `RECEIPT_KIND_MISMATCH` 400,
  `RECEIPT_ALREADY_USED` 409, `RECEIPT_NOT_APPLICABLE` 400 (naqd o'tkazma + chek; menejerning kuryerdan qabuli +
  chek). Javobda `data.receipt: { id, kind, ai_status } | null` (rasm o'chiq — `null`). Takroriy
  `Idempotency-Key` — asl chek qaytadi.
- [2026-10-30] ✏️ [finance] — kassa tarixi (`GET /finance/history`, kassa sahifalari): har qatorda
  `receipt: { id, ai_status } | null` (o'tkazmada MAIN va qarshi qatorda bitta chek). `GET /finance/history/:id` —
  to'liq: `{ id, kind, history_id, counter_history_id, entered_amount, payment_method, photo_url,
  photo_url_expires_in, uploaded_by: { id, name }, uploaded_at, ai_status, ai_stale, can_reanalyze, ai: { amount,
  difference, currency, date, recipient, recipient_last4, payer, payer_last4, bank, reference, confidence,
  flags[], checked_at, attempts, max_attempts, error_reason } | null }`. `receipt` faqat superadmin/admin/menejerga
  (menejer — o'z filiali; boshqasi `null`), kuryer/market/registrator javobida kalit yo'q.
  `GET /finance/receipts/:id` — xuddi shu to'liq ko'rinish (menejer boshqa filial → 403).
- [2026-10-30] 🆕 [finance] — «Chek holati» filtri: `GET /finance/history?receipt_status=` `match | mismatch |
  unreadable | pending | error | disabled | none` (`none` — chek so'raladigan, lekin cheksiz: kategoriyali qo'lda
  chiqim yoki MAIN'ga click kuryer/filial o'tkazmasi). `counts` ham filtrlanadi. Kuryer va boshqalar → 403.
- [2026-10-30] 🆕 [finance] — AI tahlili fonda: holat `pending` → `match` (|farq| ≤ 1 so'm) / `mismatch` /
  `unreadable` / `error`; AI o'chiq — `disabled`. Bayroqlar (`ai.flags`): `duplicate_photo`,
  `duplicate_reference`, `date_far`, `card_mismatch` — faqat ogohlantirish. Realtime **`finance.receipt.checked`**
  `{ receipt_id, history_id, kind, ai_status, at }` (summasiz) → superadmin, admin, filial menejeri, yuklagan
  xodim. → Tarix qatorida holat belgisi, tafsilotda AI bloki.
- [2026-10-30] 🆕 [finance] — `POST /finance/receipts/:id/reanalyze` (superadmin/admin) → **202**
  `{ receipt_id, ai_status: "pending" }`. Rad: `RECEIPT_ALREADY_MATCHED` 409, `RECEIPT_AI_DISABLED` 400,
  `RECEIPT_AI_PENDING` 409, `RECEIPT_AI_ATTEMPTS_EXHAUSTED` 429 (5 urinish). 3 daqiqadan oshgan `pending`
  (`ai_stale: true`) — qayta tahlil mumkin. → Tugma `can_reanalyze` bo'yicha.
- [2026-10-30] 🆕 [finance] — `GET /finance/receipts/summary?from&to&kind&ai_status` (superadmin/admin; menejer,
  kuryer → 403) → `{ period, counts: { match, mismatch, unreadable, pending, error, disabled, none }, total,
  mismatch_total, by_branch: [{ branch_id, counts }], by_category: [{ expense_category_id, name, counts }],
  top: [≤ 15 — { receipt_id, history_id, kind, entered_amount, difference, date }] }`. Davr — Toshkent sanalari,
  ≤ 366 kun, sukut — joriy oy. `counts.none` = `GET /finance/history?receipt_status=none` jami (shu davrda).
- [2026-10-30] 🟢 [ai] — AI moliyaviy yordamchida yangi tool `get_receipt_checks` (shu xulosa; ism, rasm,
  karta yo'q).
- [2026-10-30] 🟢 [finance] — T6 bilan **summasi tuzatilgan** kuryer to'lovining cheki yangi to'lov qatoriga
  ko'chadi (`history_id`, `entered_amount` — yangi summa; AI o'qigan summa bilan holat qayta hisoblanadi, AI qayta
  chaqirilmaydi). **Qaytarilgan** to'lov qatori «Chek yo'q» va xulosaga kirmaydi.
- [2026-10-30] 🟢 [finance] — chek `ai` blokida karta raqami hech qachon chiqmaydi: ism / bank / sanada
  (bo'sh joy, chiziqcha, `/`, `_`, vergul bilan guruhlangan bo'lsa ham) — `***`; karta raqamiga o'xshash
  `reference` — `null` (12 raqamli RRN saqlanadi). → FE o'zgarishi shart emas.
- [2026-10-30] 🟢 [finance] — AI'ga rasm 1568 px gacha kichraytirib yuboriladi. Buzilgan / juda katta fayl —
  `ai_status: "unreadable"`, `ai.error_reason`: `image_decode_failed` / `too_large`.
- [2026-10-30] 🟢 [finance] — `GET /finance/cashbox/my-cashbox` va `cashbox/user/:id/main` javobida `receipt`
  bo'lmaydi (chek — tarix sahifasi va tafsilotda).

### 2026-10-30 — BOT-3b: chat qulfi DB ulanishini ushlamaydi, AI bot orqali fonda

Deploy: **notification-service**. Migratsiya **`1716000000190`** (`notification_schema.telegram_chat_locks`,
`telegram_ai_drafts.worker_at`).

- [2026-10-30] 🟢 [notification] — botda AI orqali buyurtma: «⏳» xabari darhol, preview fonda keladi; AI xatosi
  qayta-qayta urinilmaydi («🔁 Qayta urinish» tugmasi), 2 daqiqadan ko'p qotgan qoralama o'zi tiklanadi. Kuryer
  tugmalari AI to'lqinida kutmaydi. API o'zgarmagan. → FE o'zgarishi shart emas.

### 2026-10-30 — T8: buyurtmaning maxsus belgilari (mo'rt, diniy kitob, suyuqlik …) (0OUcHZ7R)

Deploy: **order-service + api-gateway** (+ libs/common). Migratsiya **`1716000000187`**
(`orders.special_categories varchar(32)[]`, sukut `{}`, CHECK — faqat 7 kod). `openapi.json` qayta yaratildi.

Kodlar (kanonik tartib — API har doim shu tartibda qaytaradi): `fragile` (mo'rt), `religious_book` (diniy kitob),
`liquid` (suyuqlik), `perishable` (tez buziladi), `battery` (batareya), `heavy` (og'ir), `documents` (hujjat).

- [2026-10-30] ✏️ [order] — `POST /orders`, `POST /orders/external` va ai-confirm (`orders[]` ning HAR biri alohida)
  tanasida ixtiyoriy `special_categories: string[]`. Berilmasa — `[]`. Noma'lum kod → 400 «Noma'lum maxsus belgi:
  glass», takror kod → 400 «Maxsus belgi takrorlangan: fragile». Yuborilgan tartib muhim emas:
  `["liquid","fragile"]` → javobda `["fragile","liquid"]`. → Yaratish formasida va AI tasdiqlash kartasida
  belgilar tanlovi.
- [2026-10-30] 🆕 [order] — `PUT /orders/:id/special-categories` `{ "special_categories": ["fragile"] }` — yangi
  TO'LIQ to'plam (`[]` — hammasini olib tashlash; maydonsiz tana → 400). Rollar — `POST /orders` bilan bir xil
  (superadmin, admin, registrator, market, menejer, filial, market operatori); kuryer / investor → 403.
  Market / market operatori — faqat o'z buyurtmasi va faqat `created`, `new` holatida; xodimlar (o'z filiali
  doirasida) — yana `received`, `on the road`, `waiting`, `waiting_customer`, `cancelled`, `cancelled (sent)`.
  `sold`, `paid`, `partly_paid`, `closed`, `returned_to_market` — hech kim: **409**
  `{ code: "SPECIAL_CATEGORIES_LOCKED", message: "Bu holatda maxsus belgini o'zgartirib bo'lmaydi" }`.
  Begona buyurtma → 403, yo'q / o'chirilgan → 404. Javob 200:
  `{ statusCode: 200, message: "success", data: { id, special_categories, changed } }`; to'plam o'zgarmagan bo'lsa
  `changed: false` (tarixga yozilmaydi). → Buyurtma kartasida «Maxsus belgilar»ni tahrirlash; tugmani holat/rolga
  qarab yashirish, 409 da `code` bo'yicha xabar.
- [2026-10-30] ⚠️ [order] — `PATCH /orders/:id` va `/:id/full` `special_categories` ni **qabul qilmaydi** (400) —
  faqat yuqoridagi PUT orqali.
- [2026-10-30] 🟢 [order] — buyurtma javoblarida (`GET /orders`, `/orders/:id`, `/orders/markets/:id/new`,
  `/orders/qr-code/:token` va `?view=light` skaner javobi, `/post/orders/:id`) yangi maydon `special_categories`.
  Skanlarda ham: `POST /orders/scan-assign` → `data.order.special_categories`; pochta skani (`GET /scan/POST-…`,
  `GET /post/scan/:id`) → `orders[].special_categories`; paket skani (`GET /scan/BTB-…` / `BTR-…`) →
  `items[].order.special_categories` (yo'q — `[]`).
  O'zgarish tarixida (`/orders/:id/tracking`) `action: "special_categories_changed"`, `old_value` / `new_value` —
  `{ special_categories }`, holat o'zgarmaydi; jurnalda `order.special_categories_changed` («Maxsus belgilar
  o'zgardi»). Qisman sotuvda qolgan qism (bekor qilingan bola buyurtma) ota buyurtmaning belgilarini oladi;
  almashtirish buyurtmasi — yo'q (o'zi tanlanadi). → Kuryer/ombor skanida va ro'yxatda belgilarni ko'rsatish.

### 2026-10-30 — Chek: pochta buyurtmalarida «EL-…» raqam, mahsulot nomi va «Qayerdan» (T9, HJ5sLHiz BE-1/BE-2)

Deploy: **api-gateway + logistics-service** (`libs/common` o'zgardi — order-service ham bir xil helper'ni ishlatadi).
Migratsiya yo'q. `openapi.json` qayta yaratildi. Faqat qo'shimcha maydonlar (ortga mos).

- [2026-10-30] ✏️ [gateway] — `GET /post/orders/:id`, `GET /post/orders/rejected/:id`, `GET /post/return-requests/list`:
  har buyurtma qatorida **`order_number`** («EL-100081» — `GET /orders` ro'yxati va pochta skani bilan bir xil;
  noto'g'ri id — `null`) va **`items[].product: { id, name } | null`** (sahifadagi barcha mahsulot bitta katalog
  so'rovi bilan; katalog javob bermasa yoki mahsulot o'chirilgan — `null`, javob yiqilmaydi; narx, market, rasm yo'q).
  Rol va T7 kontakt proyeksiyalari o'zgarmadi.
- [2026-10-30] ✏️ [logistics] — `GET /post/orders/:id` → `data.post.branch: { id, name } | null` — «Qayerdan»:
  pochtani JO'NATGAN filial (`branch_id` emas — u ko'pincha manzil). Kuryerli pochta (bekorlarni HQ'ga yuborgan
  menejer pochtasi ham) — shu foydalanuvchining filiali; kuryersiz yig'ilayotgan (`new`) — `branch_id` filiali, bo'lmasa
  HQ; kuryersiz o'tkazma (`sent`/`received`, faqat HQ jo'natadi) — HQ; aniqlab bo'lmasa yoki filial xizmati javob
  bermasa (5 s) — `null`, javob 200. Nom har rolga (boshqa filial menejeriga ham) chiqadi. Faqat shu detal yo'lida —
  `GET /post/scan/:id`, `GET /scan/:token` javobida `branch` yo'q.
- 🔧 FE (Elchi-Frontend#359): chekda `№{order_number}`, mahsulot nomi (`items[].product.name`) va «Qayerdan:
  `post.branch.name`»; maydon yo'q bo'lsa — mavjud zaxiralar.

### 2026-10-30 — T6: kuryerdan olingan / marketga berilgan pulni qaytarish yoki summasini tuzatish (superadmin)

Deploy: **finance-service + order-service + api-gateway** (+ libs/common: notification-service bir xil katalog
bilan qayta yig'iladi). Migratsiya **`1716000000186`** (`cashbox_history.transfer_id` / `reverses_history_id`,
`payment_corrections`, enum `payment_reversal`, eski to'lovlarni bog'lash backfill'i — 365 kun). `openapi.json`
qayta yaratildi. Maket: frontend `design/T6-pul-qaytarish`.

- [2026-10-30] 🆕 [finance] — `POST /finance/history/:id/reverse` `{ "reason": "…" }` — **faqat superadmin**
  (admin / menejer / registrator → 403). `:id` — to'lovning ISTALGAN oyog'i (kuryer, qabul qiluvchi MAIN/BRANCH yoki
  market kassasidagi qator). `Idempotency-Key` **majburiy** (yo'q → 400 `IDEMPOTENCY_KEY_REQUIRED`). `reason` 5…500.
  Qamrov: kuryerdan qabul (`courier_payment`: MAIN/BRANCH; cash / click / click_to_market) va marketga to'lov
  (`market_payment`). Ta'sir: kuryer to'lovi — kuryer +X, qabul qiluvchi −X; click_to_market — + MAIN sof 0, market +X;
  marketga to'lov — MAIN +X, market +X. Asl qatorlar o'zgarmaydi, har oyoqqa teskari qator (`source_type:
  payment_reversal`, `comment` = sabab). Tuzatish **joriy smenaga** tushadi (yopilgan smena / o'tgan kun o'zgarmaydi).
  Javob 201: `{ data: { correction: { id, action, payment_kind, original_amount, new_amount, reason, created_by,
  created_at }, cashboxes: [{ id, user_id, cashbox_type, balance, balance_cash, balance_card }], idempotent: false } }`;
  o'sha kalit bilan qayta → **200** `idempotent: true` (pul bir marta); o'sha kalit boshqa so'rovda → 409
  `IDEMPOTENCY_KEY_REUSED`.
- [2026-10-30] 🆕 [finance] — `POST /finance/history/:id/correct-amount` `{ "new_amount": 450000, "reason": "…" }` —
  qaytarish + yangi summali to'lov (o'sha usul / karta / qabul qiluvchi) bitta tranzaksiyada; javob shakli yuqoridagi
  bilan bir xil (`action: "edit"`). Tahrirdan keyingi to'lovni yana tuzatish mumkin — muddat zanjirning BIRINCHI
  to'lovidan.
- [2026-10-30] 🆕 [finance] — xato kodlari (`code`, matnni emas kodni tekshiring): 404 `NOT_FOUND`; 409
  `NOT_CORRECTABLE` (tur qamrovda emas / teskari qator / kontragent kassasi o'chirilgan), `LEGACY_UNLINKED` (eski,
  bog'lanmagan yozuv), `ALREADY_CORRECTED` (ikki superadmin bir vaqtda ham — ikkinchisiga), `WINDOW_EXPIRED` +
  `deadline` (ISO), `INSUFFICIENT_BALANCE` (masalan filial pulni HQ'ga bergan), `CARD_ARCHIVED`, `SAME_AMOUNT`,
  `AMOUNT_EXCEEDS` + `max` (kuryer qoldig'i + X; market qarzi + X — kichigi), `COURIER_MOVED`; 400 `SHIFT_REQUIRED` /
  `BRANCH_SHIFT_REQUIRED`. Xatoda pul o'zgarmaydi.
- [2026-10-30] 🆕 [finance] — `GET /finance/payment-corrections/settings` → `{ data: { window_days, updated_by,
  updated_at } }` (qator yo'q — `window_days: 30`); `PATCH` `{ "window_days": 7 }` — butun son 1…365, aks holda 400.
  Ikkalasi faqat superadmin.
- [2026-10-30] ✏️ [finance] — barcha tarix javoblari (`/finance/history`, `/finance/history/:id`, `/finance/cashbox/main`,
  `/finance/cashbox/my-cashbox`, `/finance/cashbox/user/:id/main`, `/finance/cashbox/user/:user_id` tarixi) har
  qatorda: `transfer_id` (uuid | null), `reverses_history_id` (teskari qatorda asl qator id si) va `correction: null | {
  id, action: "reverse"|"edit", role: "original"|"reversal"|"replacement", reason, created_by_name, created_at,
  original_amount, new_amount, related_history_id }`. `role`: `original` — qaytarilgan asl oyoq (`related_history_id` —
  uning teskari qatori), `reversal` — teskari qator (`related_history_id` — asl), `replacement` — tahrirdagi yangi
  to'lov oyog'i (`related_history_id` — shu kassadagi asl oyoq). Sabab (`reason`) kuryer / market o'z kassasida ham
  ko'rinadi.
- [2026-10-30] ✏️ [finance] — `GET /finance/history/:id` **superadminga** qo'shimcha `correctable: { allowed, code?,
  deadline, window_days }` (`code` — yuqoridagi kodlardan; smena / balans / karta amal paytida tekshiriladi). Boshqa
  rollarda kalit yo'q.
- [2026-10-30] ✏️ [finance] — `POST /finance/cashbox/payment/courier` (201) va `/payment/market` (200) javobiga
  `data.transfer_id` qo'shildi (additive).
- [2026-10-30] 🆕 [finance] — `POST /finance/cashbox/payment/courier/:id/ack` — qaytarilgan / tuzatilgan to'lov
  kvitansiyasiga → 409 `PAYMENT_CORRECTED`.
- [2026-10-30] 🆕 [notification] — yangi tur **`finance.payment_corrected`** (FINANCE, HIGH, o'chirib bo'lmaydi,
  in_app + realtime + Telegram shaxsiy chat). Kimga: kuryer (+ BRANCH qabul qilgan bo'lsa filial boshlig'i);
  click_to_market — + market; marketga to'lov — market. Til — oluvchiniki (uz / ru / en), sabab matnda YO'Q. Havola
  `/cash-box`. `GET /telegram/dm-delivery?type=finance.payment_corrected` qo'llanadi.
- [2026-10-30] 🆕 [realtime] — `finance.payment.corrected` `{ correction_id, action, payment_kind, cashbox_type,
  branch_id?, cashbox_ids, at }` (summasiz): MAIN — superadmin/admin/registrator, BRANCH — shu filial menejerlari,
  kuryer / market — o'z xonasi. Kassa sahifasi REST'dan qayta o'qisin.
- [2026-10-30] 🟢 [finance] — jurnal fe'llari: `finance.payment_reversed`, `finance.payment_amount_corrected`
  (metadata: summalar, `correction_id`, `reason`, `partner_notified: false`), `finance.payment_correction_settings_updated`.
  Market buyurtmalari: oxirgi PAID / PARTLY_PAID buyurtmadan to'langan qism kamayadi (→ PARTLY_PAID / SOLD; CLOSED
  tegilmaydi), fonda. `branch_to_main` tuzatilmaydi (alohida karta); hamkor marketiga xabar yuborilmaydi
  (buyurtma holati sinxroni ham hamkorga ketmaydi).
- [2026-10-30] 🆕 [finance] — **kuryer ko'chgan**: kuryer to'lovini (click_to_market ning kuryer oyog'i ham)
  qaytarish / tuzatish faqat kuryerning HOZIRGI joylashuvi asl qabul qiluvchiga mos bo'lsa (MAIN ↔ kuryer HQ'da;
  filial X ↔ kuryer X da). Aks holda 409 **`COURIER_MOVED`** «Kuryer boshqa filialga o'tgan — bu to'lovni qaytarib
  yoki tuzatib bo'lmaydi» (TZ «Kuryer boshqa filialga o'tgan» qatori shu sukut qaror bilan almashadi, ega tasdig'i
  kutilmoqda). `GET /finance/history/:id` superadminga shu holatda `correctable: { allowed: false, code:
  "COURIER_MOVED" }`. Tekshiruv xizmati javob bermasa — 503.
- [2026-10-30] ✏️ [finance] — `correct-amount` kuryer to'lovida yangi to'lov oddiy qabul qoidasi bilan: HQ qabul
  qilgan bo'lsa kuryerda filialga tegishli topshirilmagan savdo bo'lmasligi kerak, filial qabul qilgan bo'lsa kuryer
  o'sha filialda; aks holda 409 `NOT_CORRECTABLE` (to'liq qaytarish mumkin). O'sha `Idempotency-Key` bilan takror —
  tekshiruvsiz 200 `idempotent: true`.
- [2026-10-30] 🟢 [finance] — smena hisoboti: kuryer bo'lagida `received` (yalpi), `reversed` (shu smenada
  qaytarilgan), `total` (sof), `count` — qaytarilmaganlar; matn «Topshirgan · Qaytarilgan · Sof». Qaytarilgan market
  to'lovi manfiy qator (`reversed: true`, «qaytarildi»; bildirishnoma `data.payments[].reversed`, XLSX/PDF ham). Teskari qatorlarda
  `source_user` (asl kontragent) to'ldiriladi.
- [2026-10-30] 🟢 [bot] — qaytarilgan to'lov kvitansiyasidagi tugma bosilsa: tugmalar olinadi, «Bu to'lov qaytarilgan
  yoki tuzatilgan — yangi holat bildirishnomada.»


### 2026-10-30 — Aloqa raqamlari: market mas'uli, «Muammo bo'lsa» = viloyat logisti, market telefoni menejer/kuryerdan yashirildi (T7, QPq2C1co)

Deploy: **identity-service + api-gateway + order-service** (birga; `libs/common` o'zgardi). Migratsiya
**1716000000185-MarketResponsibleContacts** (`admins.market_responsible_id`, yangi `identity_schema.app_settings`).
`openapi.json` qayta yaratildi. Deploy'dan keyin admin zaxira raqam va sukut mas'ulni kiritadi
(`PATCH /settings/contacts`; F4 sahifasi bo'lmasa — Swagger).

Maqsad: kuryer va filial menejeri marketga to'g'ridan-to'g'ri qo'ng'iroq qilmaydi — ular viloyat logistiga, market
o'z Elchi mas'uliga bog'lanadi. Mijoz telefoni qoladi.

- [2026-10-30] 🆕 [identity] — `GET /settings/contacts` (SA/admin) → `{ support_phones: string[], default_market_responsible:
  {id, name, phone_number, role, status} | null, updated_at, updated_by }`.
- [2026-10-30] 🆕 [identity] — `PATCH /settings/contacts` (SA/admin) `{ support_phones?, default_market_responsible_id? }` →
  GET shakli. Bo'sh tana — 400. Telefon `+998XXXXXXXXX` ga normallanadi, takrorsiz, 0–2 ta — aks holda
  **400 `code: 'SUPPORT_PHONES_INVALID'`**. Mas'ul: yo'q — 404, roli superadmin/admin/registrator/logist emas —
  **400 `RESPONSIBLE_ROLE_INVALID`**, nofaol — **400 `RESPONSIBLE_INACTIVE`**. Jurnal: `settings.contacts_updated`.
- [2026-10-30] 🆕 [identity] — `GET /markets/responsibles?search=` (SA/admin) → `{ candidates: [{id, name, phone_number,
  role, status, market_count}], default_responsible_id, default_market_count }` (≤ 200 nomzod; `market_count` —
  biriktirilganlar, nofaol mas'ulniki ham).
- [2026-10-30] 🆕 [identity] — `POST /markets/responsible/bulk` (SA/admin) `{ responsible_id: string | null, market_ids:
  string[] }` (1–500; `null` — sukutga) → `{ updated, moved_from: [{responsible_id, count}] }` (`updated` — mas'uli
  haqiqatan o'zgarganlar; `moved_from` — boshqa mas'uldan ko'chganlar, sukutdagilar kirmaydi). Market bo'lmagan id —
  **400 `NOT_A_MARKET`** (hech narsa o'zgarmaydi). Jurnal: har market — `market.responsible_assigned`.
- [2026-10-30] 🆕 [identity] — `PATCH /markets/:id/responsible` (SA/admin) `{ responsible_id: string | null }` →
  `{ id, responsible, responsible_source }`. Market yo'q — 404; xato kodlari yuqoridagidek.
- [2026-10-30] ✏️ [identity] — `GET /markets` (faqat SA/admin qatori) va `GET /users/:id` (market; faqat SA/admin)
  ga `responsible: {id, name, phone_number, role} | null` va `responsible_source: 'assigned' | 'default' | 'none'`.
  Yangi filtr `GET /markets?responsible_id=<id>|none` (SA/admin). Market mas'uli = faol biriktirilgan → faol sukut →
  yo'q (`none`); nofaol mas'ul biriktiruvi saqlanadi, lekin hisobda o'tkazib yuboriladi. Market qatorida yangi
  ustun `market_responsible_id` ham ko'rinadi (SA/admin).
- [2026-10-30] 🆕 [identity] — `GET /users/me/contacts` (har xodim roli) → `{ kind: 'market_responsible' |
  'region_logist' | 'none', source: 'assigned' | 'default' | 'support' | null, regions: [{id, name}], contacts:
  [{user_id, name, phone, role}] }`. Market / market operatori — Elchi mas'uli («Elchi mas'ulingiz»); kuryer — viloyati
  logisti (super kuryer — `courier_regions` logistlari, ≤ 5; `serves_all_regions` — zaxira); menejer / branch — filial
  viloyati logisti («Viloyatingiz logisti»). Logist / mas'ul yo'q yoki nofaol — zaxira raqamlar (`user_id`, `name`,
  `role` — null, `source: 'support'`); ular ham bo'sh — `contacts: []`, `source: null`. Boshqa rollar — `kind: 'none'`.
- [2026-10-30] ✏️ [gateway] — Swagger: buyurtma javobida `problem_contacts` (`ProblemContactDto`), `operator_phone`,
  `secondary_operator_phone`, `market.phone_number` endi ixtiyoriy (menejer/filial/kuryerga kelmaydi).
- [2026-10-30] ✏️ [gateway] — buyurtma javoblariga **`problem_contacts: [{ name: string | null, phone, source: 'logist' |
  'support' }]`** (≤ 2, takrorsiz; HAR rolga): `GET /orders`, `GET /orders/:id`, `GET /orders/qr-code/:token`,
  `GET /orders/courier-orders`, `GET /orders/courier/orders`, `GET /orders/market/:marketId`,
  `GET /orders/markets/:marketId/new|cancelled` (yorliq chop etish ro'yxati), `GET /post/orders/:id`,
  `GET /post/orders/rejected/:id`, `GET /scan/:token` (buyurtma va pochta). Hisob: buyurtma viloyati (`region_id`; yo'q — tuman viloyati) logisti
  (`regions.logist_id`, faol), aks holda zaxira raqamlar; ikkalasi ham yo'q — `[]`. Kesh 60 s (logist almashsa ≤ 60 s).
  identity javob bermasa maydon **yo'q** (FE «raqam yo'q» deb ko'rsatsin — market/operator raqamiga QAYTMAYDI).
- [2026-10-30] ⚠️ [gateway] — `POST /printer/thermal-pdf`, `POST /printer/receipt`: «Muammo bo'lsa» endi FAQAT
  `problem_contacts` (format `+998 90 111 22 33`); operator va market raqami chiqmaydi. Raqam yo'q — qator **umuman
  chizilmaydi** («-» ham emas).
- [2026-10-30] ⚠️ [gateway] — market telefoni menejer / filial / kuryerdan **yashirildi** (so'rovchida
  SA/admin/registrator/logist bo'lmasa): buyurtma javoblarining istalgan joyidan `operator_phone`,
  `secondary_operator_phone`; `market` obyektidan `phone_number`, `extra_number`, `default_operator_phone`, `username`, `telegram_username`
  **o'chiriladi** (null emas). `customer` va `courier` ga tegilmaydi. Joylar: buyurtma qaytaradigan barcha yo'llar
  (rol proyeksiyasi orqali), `GET /orders/markets/new|cancelled`, `GET /orders/markets/:marketId/new|cancelled`,
  `GET /orders/branch/orders|cancelled`, `GET /orders/courier/orders` (filial doirasi), `GET /orders/external/sources`,
  `PATCH /orders/:id` va `/:id/full` javobi, `POST /orders/:id/mark-returned-to-market` javobi,
  `GET /transfer-batches/:id` va `/remaining` (`items[].order`), `GET /post/return-requests/list`, mahsulotlar
  (`GET /product`, `/product/market/:marketId`, `/product/by-code/:code`, `/product/:id` — `market` obyekti),
  `GET /markets` (menejer/filial qatorida `phone_number` yo'q; registrator — bor), `GET /users` va `GET /users/:id`
  (market va market operatori qatorlari). `GET /orders/:id/tracking`: kuryer/menejer/filialga market va market operatori
  aktyori `{id, name, role}`, tavsifda ularning login/telefoni yo'q. Pul proyeksiyasi o'zgarmadi.
  Elchi mas'uli (`responsible`, `responsible_source`, `market_responsible_id`) — faqat SA/admin: market qatorlarida va
  buyurtmadagi `market` obyektida boshqa HAMMA rolga (registrator, logist, market ham) olib tashlanadi.
- 🔧 FE: F1 — chek/yorliq `problem_contacts` dan (bo'sh — qism yo'q); F2 — menejer/kuryerda market telefoni yo'q,
  «Muammo bo'lsa» qatori; F3 — `GET /users/me/contacts` kartasi; F4 — «Market mas'ullari» sahifasi (yuqoridagi
  endpointlar, xato kodlari `users.json → responsibles.*`).


### 2026-10-26 — Ombor jurnali: qisman sotuv bolasining qaytishi bola buyurtma raqami bilan (hfkhYrGk №1)

Deploy: **catalog-service + order-service**. Migratsiya yo'q.

- [2026-10-26] 🟢 [catalog] — `GET /warehouses/:id/movements`: qisman sotuvdan qolgan bekor qism (bola buyurtma)
  omborga qaytganda `RETURN` harakatining `order_id` endi **bola buyurtma** (avval ota buyurtma edi — sarlavha
  «Qaytdi · Buyurtma №<ota>» chiqardi). Eski yozuvlar o'zgarmaydi. Frontend o'zgarishi shart emas.

### 2026-10-26 — Markaziy ombor: buyurtma manbasining 2-pog'onasi (VkKDSNNn, Pa1KaXmj 2-bosqich)

Deploy: **catalog-service + order-service + api-gateway**. Migratsiya **yo'q**. `openapi.json` qayta yaratildi.
Yangi kalit **`WAREHOUSE_HQ_TIER_ENABLED`** (catalog-service, sukut `false`): o'chiq bo'lsa `resolve-source` /
`availability` javobi **avvalgidek** (yangi maydon yo'q) va Markaziy ombordan buyurtma yaratilmaydi. Kalit FE-2
(X7Fd1xXD) prod'da bo'lgach va TC sinovidan keyin yoqiladi (server `.env.production` → catalog-service qayta yaratiladi).

Manba tartibi (kalit yoqilganda, `fulfillment: 'auto'`): (1) tuman filialining **viloyat ombori** FAOL va hamma mahsulot
yetsa — avvalgidek; (2) aks holda **Markaziy ombor** FAOL va hamma mahsulot yetsa — Markaziy ombor (market olib
kelmaydi, HQ terib odatdagi yo'l bilan jo'natadi); (3) aks holda HQ — market olib keladi. `fulfillment: 'hq'` —
avvalgidek «market olib keladi» (ikkala ombor chetlab o'tiladi). Bitta market ruxsati («Ombordan buyurtma yaratish»)
ikkala omborni ochadi.

- [2026-10-26] ✏️ [catalog] — `POST /warehouses/resolve-source` (kalit yoqilganda): Markaziy ombor tanlansa
  `source: 'WAREHOUSE'`, `reason: 'OK'`, `warehouse.kind: 'HQ'` + ixtiyoriy `regional_reason` (viloyat nega
  tanlanmadi: `NO_WAREHOUSE` | `WAREHOUSE_PAUSED` | `INSUFFICIENT_STOCK`), `regional_warehouse`, `regional_shortages`.
  Markaziy ombor ham to'g'ri kelmasa — `source: 'HQ'`, `reason` = viloyat sababi (o'zgarmaydi) + `hq_reason`
  (`NO_HQ_WAREHOUSE` | `HQ_WAREHOUSE_PAUSED` | `HQ_INSUFFICIENT_STOCK`), `hq_warehouse`, `hq_shortages`. `reason`
  enum'i **o'zgarmadi**. `MARKET_NOT_ALLOWED` / `NO_ITEMS` / `NO_REGION` / `PRODUCT_INVALID` da Markaziy ombor
  ko'rilmaydi. `PRODUCT_INVALID` javobida `invalid_product_ids` (avval ham bor edi, endi hujjatda).
- [2026-10-26] ✏️ [catalog] — `GET /warehouses/availability` (kalit yoqilgan, hudud aniqlangan, Markaziy ombor FAOL):
  qo'shimcha `hq_warehouse` va `hq_items[]` (`product_id`, `on_hand`, `reserved`, `available` — viloyat bloki bilan
  bir xil filtrlar). Viloyat bloki o'zgarmadi.
- [2026-10-26] 🟢 [order] — Markaziy ombordan yaratilgan buyurtma: darhol **`received`**, `branch_id` =
  `home_branch_id` = HQ, ega HQ, `fulfillment_source: 'WAREHOUSE'`, `warehouse.kind: 'HQ'`; HQ hudud pochtasiga
  avtomatik qo'shiladi (`post_id`; logistika javob bermasa — «Yangi pochtalar» ochilganda o'zi qo'shiladi). Qoldiq:
  yaratilganda «band», HQ'dan chiqqanda (HQ kuryeriga yoki viloyatga pochta bilan) chiqim, bekor bo'lib HQ'ga
  qaytganda (bekor pochta HQ'da qabul qilinsa yoki RETURN partiyasi HQ'ga kelsa) — Markaziy omborga qaytadi:
  status `returned_to_market`, tracking `action: 'warehouse_returned'`, description «Markaziy omborga qaytarildi»,
  `metadata.warehouse_kind: 'HQ'`.
- [2026-10-26] ✏️ [order] — `warehouse` obyektiga (ro'yxat, tafsilot, export) `kind: 'REGIONAL' | 'HQ' | null` qo'shildi.
- [2026-10-26] 🆕 [order] — `GET /orders`, `GET /orders/export/excel`, `GET /orders/status-counts`: yangi filtrlar
  `warehouse_id` (musbat butun son) va `warehouse_kind` (`HQ` — Markaziy ombordan, `REGIONAL` — viloyat omboridan;
  katta-kichik harf farqsiz). Noto'g'ri qiymat → **400**; HQ filiali aniqlanmasa → **503** (qayta urinish). Kuryerning
  «Bekor» tabida ham ishlaydi (`fulfillment_source` ham endi u yerda hisobga olinadi).
- [2026-10-26] ⚠️ [order] — Markaziy ombor buyurtmasini **marketga topshirib bo'lmaydi**:
  `POST /orders/:id/mark-returned-to-market` va bekorlarni marketga topshirish (`completeMarketCancelledHandover`)
  → **409** `code: 'WAREHOUSE_ORDER_RETURNS_TO_STOCK'` («Markaziy ombor buyurtmasi markaziy omborga qaytadi —
  marketga topshirilmaydi»); HQ filiali aniqlanmasa (ombor buyurtmasi uchun) → **503**. Viloyat ombori buyurtmalari —
  avvalgidek. Marketga topshirishga tayyor bekorlar ro'yxati (`find_cancelled_by_market` / market xulosasi) Markaziy
  ombor buyurtmalarini **ko'rsatmaydi**.
- 🔧 FE (X7Fd1xXD): yaratish formasida 3 holat («Viloyat omboridan» / «Markaziy ombordan» — «Market olib kelmaydi» /
  «HQ — market olib keladi») va «Viloyat omborida yetmaydi — markaziy ombordan ketadi» izohi (`regional_reason`);
  «Markaziy omborda: N» (`hq_items`); «Markaziy ombordan» belgisi (`warehouse.kind === 'HQ'`) va filtr
  (`warehouse_kind=HQ`); «Markaziy omborga qaytdi» (kind HQ + `warehouse_returned`); pochta tafsilotida «Ombordan —
  terish kerak»; Markaziy ombor tafsilotida jo'natilmagan buyurtmalar (`fulfillment_source=WAREHOUSE&warehouse_id=<id>&status=received`);
  FE-1 dagi «buyurtmalarga keyingi bosqichda ulanadi» izohini olib tashlang. Viloyat filialida bekor bo'lgan Markaziy
  ombor buyurtmasida «Marketga topshirish» o'rniga «HQ'ga bekor pochta» yo'lini ko'rsating (aks holda 409).

### 2026-10-26 — Smena yopish: karta qoldig'i rasmi havolasi brauzerda ochiladi (kiZgTybn, prod bug 23:40)

Deploy: **api-gateway** (+ `libs/common` log maskasi). Migratsiya **yo'q**. `openapi.json` qayta yaratildi
(yangi `GET /files/signed/{token}`, `photo_url` tavsifi). Jonli frontend (f9f61f46) **o'zgarishsiz ishlaydi**.

- [2026-10-26] 🔧 [finance/files] — `photo_url` (`POST /finance/shift/account-photo` → `data.photo_url` va
  `data.check.photo_url`; `GET /finance/shift/:id/report` → `data.accounts[].photo_url`) va superadmin uchun
  `data.report.file_url` ilgari `http://minio:9000/elchi-files/…?X-Amz-…` (MinIO ICHKI manzili) edi — brauzer
  «Ochish» / «Rasmni ochish» ni ocha olmasdi. Endi: `https://api.elchipochta.uz/files/signed/<token>` —
  baytlar gateway orqali (buyurtma dalillari kabi), token 300 s (`photo_url_expires_in` = 300 o'zgarmagan),
  fayl kaliti URL'da yo'q. Oddiy `<a href target="_blank">` bilan ochiladi — **JWT sarlavhasi shart emas**.
  Muddati o'tgan / o'zgartirilgan havola → **403** — FE havolani saqlamasin, oyna/hisobotni qayta yuklab yangisini
  olsin (mavjud oqim shunday). → FE'da ish yo'q.
- [2026-10-26] 🆕 [files] — `GET /files/signed/:token` (`@Public`): faqat smena fayllari (`shift-check-…`,
  `shift-report-…`); rasm — `inline`, hisobot PDF/XLSX — `attachment`; `Cache-Control: private, max-age=300`,
  `nosniff`, `CSP sandbox`. FE bu URL'ni o'zi yasamaydi — faqat backend bergan `photo_url` / `file_url`.
- [2026-10-26] 🔒 [files] — umumiy `GET /files/:key` va `GET /files/:key/content` smena kalitlarini endi faqat
  superadmin/admin'ga beradi (menejer — faqat o'z filiali, registrator — asosiy kassa doirasi smena
  endpoint'larida tekshiriladi). FE bu kalitlarni olmaydi (gateway yashiradi) — ta'sir yo'q.

### 2026-10-27 — Hududlar: `/regions` raqamlari `/orders` «Barchasi» ro'yxati bilan aynan bir to'plam (aLx7Di99)

Deploy: logistics-service + api-gateway + order-service (gateway/order-service — xatti-harakat o'zgarmagan, faqat
kuryer ro'yxati doirasi umumiy yordamchiga ko'chdi; gateway — Swagger tavsifi). Migratsiya yo'q. `openapi.json` yangilandi.

- [2026-10-27] ✏️ [logistics] — `GET /region/my/district-stats` raqamlari so'rovchining /orders «Barchasi» ro'yxati
  yuboradigan AYNI `order.find_all` so'rovi bilan sanaladi (sana filtri ham o'sha):
  **kuryer** — `GET /orders/courier/orders` (holatsiz): o'z pochtalaridagi buyurtmalar (`courier_id` bo'sh, pochta
  orqali kelganlar ham), `created` / `new` / `received` / `on the road` sanalmaydi (ro'yxatda ham yo'q);
  **menejer** — `GET /orders` (holatsiz): filial (`branch_id` / `holder_branch_id` / `home_branch_id`), barcha holat.
  Avval kuryerda faqat `courier_id` / `holder_courier_id` sanalardi (prod: 39 ≠ 44).
- ✏️ `summary.*` — butun ro'yxat (`summary.totalOrders` = /orders «Barchasi» `total`i); `districts[]` — shu ro'yxatning
  viloyat tumanlariga tushgan qismi. 🆕 `summary.outsideDistrictsOrders` — ro'yxatdagi, lekin viloyat tumanlarining
  birortasiga tushmagan buyurtmalar (tumani/viloyati yo'q yoki boshqa viloyat):
  `Σ districts[].totalOrders + summary.outsideDistrictsOrders = summary.totalOrders`.
- 🟢 FE: o'zgarish shart emas (`summary.totalOrders` endi ro'yxat jami bilan teng). Ixtiyoriy: `outsideDistrictsOrders > 0`
  bo'lsa «Tumani ko'rsatilmagan: N» qatori.

### 2026-10-26 — Staging (test server) deploy yo'li: dev → test → main

Deploy: hech qaysi servis (faqat CI/CD + ops fayllari). Migratsiya yo'q. Kontrakt o'zgarmagan.
Server olinmaguncha O'CHIQ (`STAGING_ENABLED`). Runbook: `docs/ops/staging.md`.

- [2026-10-26] 🟢 [ops] — staging API `https://test-api.elchipochta.uz`, CORS faqat
  `https://test-admin.elchipochta.uz` (+ test-api). → Server tayyor bo'lganda FE: `test` branchi
  deploy'iga `test-admin.elchipochta.uz` domeni va API manzili `https://test-api.elchipochta.uz`.

### 2026-10-26 — Ops: deploy'da gateway uzilishsiz almashadi, cloudflared 2 replika (ZfI9nERJ, AFiXurLH, 6RaEn5cN)

Deploy: faqat `deploy.yml` / `docker-compose.prod.yml` / skriptlar — **API kontrakti o'zgarmagan, migratsiya yo'q**.
`deploy.yml` o'zgargani uchun keyingi deploy BARCHA servislarni qayta build qiladi (DEPLOY_ALL).

- [2026-10-26] 🟢 [infra] — api-gateway deploy'da endi qayta yaratilmaydi: yangi konteyner eski yonida
  ko'tariladi, `(healthy)` bo'lgach eskisi to'xtatiladi — deploy paytidagi «Tarmoq xatoligi» (Cloudflare
  502, CORS'siz) yo'qolishi kerak. Almashinuv soniyalarida realtime (socket.io) qayta ulanishi mumkin —
  FE'ning mavjud reconnect'i yetarli. → FE'da ish yo'q.
- [2026-10-26] 🟢 [infra] — Cloudflare Tunnel: 2 ta connector (`elchi-cloudflared`, `elchi-cloudflared-2`),
  versiya qotirilgan (2026.9.1), deploy'da qayta yaratilmaydi. → FE'da ish yo'q.

### 2026-10-26 — Xavfsizlik: fayl yuklash ruxsatlari (rol → papka, limit), integratsiya redirect'lari, CI ta'minot zanjiri (dgvwZasd, bVuDHPFR)

Deploy: **api-gateway + integration-service**. Migratsiya **yo'q**. `openapi.json` qayta yaratildi
(`POST /files/upload` tavsifi/`folder` enum'i, 403/413 javoblari; `files/upload|qr|pdf` uchun `x-roles`).
Jonli frontend oqimi (`uploadProofFile`: `folder=proof`, kuryer/menejer, ≤ 10 MB) va bot isboti
(`folder=proof`, kuryer, video ≤ 20 MB) **o'zgarishsiz ishlaydi** — frontendda ish yo'q.

- [2026-10-26] 🔒 [files] — `POST /files/upload`: endi rolli (`superadmin`, `admin`, `manager`, `courier`;
  boshqa rol — mijoz, investor, market, operator… → **403**, fayl xotiraga ham yuklanmaydi). `folder` — oq
  ro'yxat: `proof` (superadmin/admin/menejer/kuryer), `uploads` — `folder` berilmasa (superadmin/admin),
  `products` (superadmin/admin, faqat png/jpeg). Ro'yxatda yo'q papka yoki rolga ruxsat etilmagan papka → 403;
  ommaviy `products` ga rasm bo'lmagan fayl → 400. Papka kichik harfga keltiriladi (`Proof` → `proof`).
- [2026-10-26] 🔒 [files] — limit: rasm/PDF/XLSX **≤ 10 MB**, video (mp4/mov/webm) **≤ 20 MB** (ilgari 50 MB);
  oshsa **413**. Frontend isbot limiti (10 MB) shu chegara ichida.
- [2026-10-26] 🔒 [files] — `POST /files/qr`, `POST /files/pdf`: faqat `superadmin`, `admin`, `manager`
  (ilgari rolsiz — istalgan kirgan foydalanuvchi). Jonli frontend bu endpoint'larni chaqirmaydi.
- [2026-10-26] 🔒 [integration] — tashqi integratsiya / hamkor webhook so'rovlari endi **redirect'ga ergashmaydi**
  (SSRF: 3xx ichki xizmatga olib bormasin). Hamkor manzili 3xx qaytarsa «Sinov webhooki» natijasida
  `ok: false`, `error: "Redirect blocked: <origin> replied with a 3xx redirect…"` ko'rinadi — manzilni
  yakuniy (redirect'siz, odatda `https://…`) manzilga almashtirish kerak. Kontrakt o'zgarmagan.
- [2026-10-26] 🛠 [ci] — haftalik `Security (weekly)` workflow (`npm audit --omit=dev --audit-level=high` +
  gitleaks to'liq tarix), Dependabot (haftalik, guruhlangan), CI gitleaks PR/push diapazoni. Frontendga ta'siri yo'q.

### 2026-10-26 — Moliya: kunlik balans snapshot + kunlik kirim/chiqim (qzjTMWPb), /payments KPI meta (uzWcMR1C), logist moliya yopiqligi testlari (gShYHHGj)

Deploy: **finance-service + api-gateway birga** (yangi RMQ buyruqlari `finance.history.daily`,
`finance.financial_balance.daily`, `finance.cashbox.payments_meta`). **Migratsiya bor:**
`1716000000176-FinanceDailySnapshots` (yangi jadvallar `finance_cashbox_daily`, `finance_daily_snapshots` —
o'qish modeli; kassa balanslari / tarix / daftarga TEGMAYDI). identity-service — faqat rol tavsifi matni
(LOGIST). `openapi.json` qayta yaratildi. Hamma yangi endpointlar FAQAT o'qiydi.

Kunlik snapshot job'i finance-service ichida (har 10 daqiqada tekshiradi, advisory qulf — bitta replika
yozadi, idempotent). Deploydan ~1 daqiqa keyin u o'tgan kunlarni `cashbox_history` ning birinchi kunidan
kechagacha avtomatik quradi (backfill); shu vaqtgacha `balance_status: "pending"` (qoldiqlar `null`,
oqimlar bor). O'chirish: `FINANCE_DAILY_SNAPSHOT_DISABLED=true`.

- [2026-10-26] 🆕 [finance] — `GET /finance/history/daily?from_date&to_date&cashbox_id|user_id|cashbox_type&operation_type&source_type|source_types&source_user_id&created_by`
  (sanalar `YYYY-MM-DD`, Toshkent; sukut — oxirgi 14 kun; ≤ 366 kun). Rollar va doira **`GET /finance/history`
  bilan bir xil** (market/kuryer — o'z kassasi, menejer/registrator — o'z filiali; menejer
  `cashbox_type=couriers&user_id=` bilan o'z filiali kuryerini ham — `cashbox/user/:id` ruxsati bilan;
  superadmin/admin tanlovsiz → Asosiy kassa). Javob: `days[]` = `{date, income, expense, net, income_count,
  expense_count, opening_balance, closing_balance}`, `totals`, `opening_balance` (davr boshi — `from_date`
  dan oldingi kun oxiri), `closing_balance`, `balance_status` (`ok | pending | partial`), `filtered`.
  Qoldiqlar kassa doirasiga bog'liq, manba/tur filtriga emas. → «Pul oqimi», «Kassa oqimi», «Balans
  dinamikasi» (`closing_balance` 14 kun), «kechaga nisbatan» (bugungi − kechagi `closing_balance`), 7/14
  kunlik sparkline; kassa tafsilotidagi «Davr boshida» endi `opening_balance` dan (100 qatorlik sahifadan
  emas — M5).
- [2026-10-26] 🆕 [finance] — `GET /finance/financial-balance/daily?from_date&to_date` (superadmin/admin):
  `days[].snapshot` — kun oxiridagi Kassa (`main_balance`, naqd/karta), Yo'ldagi pul (`in_transit` =
  `chain_receivable + provider_receivable`), Marketlar qarzi (`markets_debt`), Umumiy balans
  (`current_situation`), `ledger_balance`; bugun uchun `null` (jonli qiymat — `/cashbox/financial-balanse`).
  `source: "backfill"` kunlarida (deploydan oldingi o'tgan kunlar) `in_transit`/`current_situation` = `null`
  (tarixdan tiklab bo'lmaydi) — delta/sparkline o'sha nuqtani tashlab chizilsin. `days[].ledger` + `ledger` —
  P&L daftari: kun boshi/oxiri qoldig'i, kunlik kirim/chiqim/soni, `ledger.opening_balance` (davr boshi —
  o'tgan davr uchun ham waterfall boshi), `ledger.peak` («Eng yuqori»). → Balans sahifasidagi «Daftar
  qoldig'i», «Kunlik kirim va chiqim», KPI kartalar delta va 14 kunlik chiziq.
- [2026-10-26] 🆕 [finance] — `GET /finance/cashbox/payments-meta?top=3` (superadmin/admin):
  `receivable.branches {count, amount}` (all-info `branch_managers_receivable` bilan bir manba),
  `receivable.hq_couriers {count, amount}` (`hq-couriers` oynasi bilan bir to'plam), `payable {markets_count,
  amount, top_markets[{market_id, name, amount, share}], others{count, amount, share}}` (`berilishi_kerak`
  bilan bir qoida — faqat musbat kassalar; 2026-12-15 dan imzoli, yuqoridagi yozuvga qarang). Manba javob bermasa blok `null`. → «5 ta filial · 2 ta HQ
  kuryeri», «6 ta marketga» va top-market segbar (10 000 lik ro'yxatsiz).
- [2026-10-26] 🟢 [gateway] — gShYHHGj: LOGIST uchun barcha moliya marshrutlari (finance/*, kassa,
  settlement, to'lovlar, investor, analytics, ai-usage) 403 — metadata'dan avtomatik olinadigan test bilan
  qotirildi; @Roles'siz marshrutlar aniq oq ro'yxatda (yangisi CI'ni yiqitadi). `GET /search` — LOGIST
  javobidan pul kalitlari gateway'da ham olib tashlanadi (search-service allaqachon qisqartirardi; kontrakt
  o'zgarmagan). LOGIST rol tavsifi (`GET /roles` katalogi): «…; moliya — yo'q».

### 2026-10-26 — Bekor holatlari BG7: 3 kunda marketga eslatma, 7 kunda admin eskalatsiyasi (vNKGbg5q) + vOczoOUE 2-bosqich backend kontrakti

Deploy: **order-service + notification-service birga** (yangi bildirishnoma turlari `@app/common` katalogida —
notification-service eski bo'lsa dispatch noma'lum turni rad etadi), api-gateway (faqat Swagger matni).
**Migratsiya bor:** `1716000000174-CancelReturnHandoverReminder` (2 ta NULL ustun + qism indeks; backfill yo'q,
jadval qayta yozilmaydi). `openapi.json` qayta yaratildi.

- [2026-10-26] ✏️ [order] — buyurtma qatorlarida (GET /orders, /orders/:id, `markets/:id/cancelled`, boshqa
  boyitilgan ro'yxatlar — o'z-o'zidan) yangi maydonlar: **`handover_notified_at`** (ISO | null — marketga
  «olib keting» eslatmasi ketgan payt) va **`handover_escalated_at`** (ISO | null — admin navbatiga chiqarilgan
  payt). Hamma rol ko'radi (pul maydoni emas).
  🔧 FE (vOczoOUE «eslatma kunlari»): «N kun» — `cancel_return.received_at` dan (BG1, `branch` / `hq` bosqichi);
  **≥ 3 kun — ogohlantirish rangi, ≥ 7 kun — xavf rangi** (ega qarori 3 / 7); `handover_escalated_at` bo'lsa
  admin/HQ ro'yxatida qizil «Eskalatsiya» belgisi, `handover_notified_at` — «Marketga eslatildi (sana)» izohi.
- [2026-10-26] 🆕 [order → notification] — jadval (order-service, kuniga bir marta, Toshkent 10:00 dan keyin, tungi
  taqiq `NOTIF_PROMO_QUIET_HOURS` (sukut 18:00–09:00) dan tashqarida). Nishon — BG1 bosqichi `hq` / `branch`
  (status `cancelled`, holder HQ/BRANCH, joyda qabul qilingan); ombor buyurtmasi, kuryerda, yo'lda, marketda — yo'q.
  Holat o'zgarmaydi, faqat belgi. Har buyurtmaga har bosqich **bir marta** (qayta ishga tushish / ko'p replika ham
  takrorlamaydi):
  - **D+3** → `order.cancel_return_reminder` — market useriga in-app + marketning **«bekor» Telegram guruhiga**
    (market bo'yicha BITTA xabar: «⏳ Qaytarishlaringiz markazda kutmoqda», joylar bo'yicha soni, buyurtma
    raqamlari, «… olib keting»). `link: /new-orders/cancelled/:marketId`, `group_key: cancel_return:reminder:<market>`
    (inboxda market bo'yicha bitta qator), `data: { market_id, count, oldest_days, order_ids, order_numbers }`.
  - **D+7** → `order.cancel_return_escalated` — **admin + superadmin** inbox'i (in-app + realtime, Telegram yo'q),
    buyurtma bo'yicha: «Buyurtma #EL-… markazda 7 kundan beri turibdi — market olib ketmadi» (filialda —
    «filialda (Nom)»). `link: /orders/edit/:id`, `group_key: cancel_return:escalated:<order>`,
    `data: { order_id, order_number, market_id, stage, place_id, place_name, received_at, days }`. HIGH, o'chirib
    bo'lmaydi.
  🟢 FE: ikkala tur `GET /notifications/types` da — inbox o'zi ko'rsatadi, alohida ish shart emas.
- [2026-10-26] 🟢 [ops] — env (order-service, `.env.example`): `CANCEL_RETURN_REMINDER_ENABLED` (sukut **yoqiq** —
  ega qarori 2026-10-19 «eslatma 3 kun / eskalatsiya 7 kun — ha»; `false` — o'chiq), `CANCEL_RETURN_REMIND_AFTER_DAYS`
  (3), `CANCEL_RETURN_ESCALATE_AFTER_DAYS` (7), `CANCEL_RETURN_REMINDER_HOUR` (10). Noto'g'ri qiymat — sukut.
  Yoqilgandan keyingi birinchi yugurishda eski (muddati o'tgan) bekorlarga bir martalik eslatma/eskalatsiya ketadi.
- [2026-10-26] 🟢 [order] — **vOczoOUE 2-bosqich uchun backend tayyor** (FE ishi): joy nomi hamma rolda —
  `cancel_return.place_name` / `place_type` (BG1); usul — `cancel_return.handover_method` / `market_handover_method`
  (`qr` | `manual` | `no_qr` | `pin`, BG2); market 3 tabi — `GET /orders/markets/:marketId/cancelled?stage=…`
  (+ `start_day`/`end_day` «Olganlarim», BG3); server filtri — `GET /orders?cancel_stage=…` (BG4); kod (PIN) —
  `POST /orders/markets/:marketId/cancelled/qr` javobida `pin`, `POST /scan/market-cancelled { market_id, pin }`
  (BG6); eslatma kunlari — yuqoridagi BG7. Batafsil: shu fayldagi 2026-10-25 / 2026-10-26 BG1–BG6 yozuvlari.

### 2026-10-26 — Smena: jadval bo'yicha avtomatik yopish (y8Tqm9Ap) va yopilganda hisobot yuborish (gWI4gYkw)

Deploy: **finance-service + api-gateway + notification-service + identity-service birga** (yangi RMQ:
`finance.shift.report.resend`, `notification.delivery.by_dispatch`, `identity.user.active_ids_by_role`).
**Migratsiya bor:** `1716000000167-ShiftAutoCloseAndReports` (`shifts` ga yangi ustunlar, yangi jadvallar
`shift_schedule_claims`, `shift_report_deliveries`; mavjud qatorlar o'zgarmaydi). `openapi.json` qayta yaratildi.
Avtomatik yopish sukut bo'yicha **o'chiq** (superadmin yoqadi). Hisobot yuborish ham sukut bo'yicha **o'chiq**
(reliz-9: `report.recipients` — superadmin / kuryerlar / marketlar × Telegram + tizim — hammasi `false`, format PDF):
superadmin «Qabul qiluvchilar»da yoqmaguncha hech kimga hech narsa ketmaydi, smena hisobot holati `skipped`.

- [2026-10-26] ✏️ [finance] — `GET /finance/shift/settings` javobiga `auto_close`
  (`{enabled, times: ['HH:MM'], scope: 'main' | 'main+branches', warn_before_min}`) va `report`
  (`{recipients: {superadmin, couriers, markets: {telegram, in_app}}, format: 'pdf' | 'xlsx'}`) qo'shildi.
  `PATCH /finance/shift/settings` (faqat SUPERADMIN) shu ikki obyektni qisman qabul qiladi: `times` — Toshkent
  vaqti, 1–12 ta (tartiblanadi, takror olib tashlanadi), `warn_before_min` 0–180 (0 — ogohlantirishsiz).
  Yaroqsiz qiymat → 400. Dizayn: `superadmin-payments-shift-settings` («Avtomatik yopish» va «Qabul qiluvchilar»).
- [2026-10-26] ✏️ [finance] — `GET /finance/shift/:id/report`: yangi maydonlar `close_reason`
  (`manual | auto`; ochiq smena — `null`), `closed_by_system`, `auto_close` (`{closed_at, label}` yoki `null`;
  `label` = «Avtomatik yopildi — HH:MM, kassir yopmagan» → sariq banner), `report` (`status`: pending | processing |
  sent | skipped | failed, `round`, `file_format`, `has_file`, `file_url` — faqat superadmin, 300 s) va
  `deliveries[]` — «Hisobot kimlarga yuborildi» (faqat superadmin; boshqa rollarga bo'sh massiv):
  `{round, recipient_id, recipient_name, recipient_kind: superadmin|courier|market, channel: in_app|telegram|
  telegram_group, status: queued|sent|failed|skipped, failed_reason (masalan «Telegram ulanmagan»), sent_at}`.
  Avtomatik yopilgan smenada `cash/card.discrepancy = null` («sanalmadi»), kartalarda `entered_balance = null`,
  `ai_status = 'not_required'` (tasdiqlanmagan), `closed_by = null`.
- [2026-10-26] 🆕 [finance] — `POST /finance/shift/:id/report/resend` (faqat SUPERADMIN) — yangi raund bilan
  qayta yuboradi; javob `data.round`, `data.status`, `data.deliveries[]`. Ochiq smena / hozir yuborilayotgan → 400.
- [2026-10-26] 🆕 [notification] — yangi turlar: `finance.shift_closed`, `finance.shift_auto_closed` (hisobot;
  `link` superadmin uchun `/payments/shift-report/:id` — 🔧 frontend shu route'ni qo'shishi kerak, kuryer/market
  uchun `/cash-box`), `finance.shift_auto_close_warning` (smenani ochgan xodimga, `link` `/payments/main-cashbox`,
  `data.auto_close_at`, `data.minutes_left`). Kuryer xabarida faqat o'z topshiruvlari, market xabarida faqat
  o'z to'lovlari.
- [2026-10-26] 🟢 [realtime] — avtomatik yopilganda `finance.shift.auto_closed` (payload'da `closed_at`,
  `close_reason: 'auto'`, `closed_by: null`) — rWdLuoP3 ro'yxatidagi nom bilan bir xil; qo'lda —
  `finance.shift.closed`. Keyingi smena avtomatik OCHILMAYDI.

### 2026-10-26 — Narx: yetkazish narxi dvigateli sotuv oqimiga ulandi — darvozalar, market tariflari legacy (KmWO9gTA)

Deploy: **order-service + logistics-service + identity-service + api-gateway birga** (yangi ichki RMQ
`logistics.delivery.sale_quote` — faqat order-service chaqiradi, HTTP yo'q). **Migratsiya bor (3 ta):**
`1716000000182-MarketWeightVolumePricing` (`identity_schema.admins.weight_volume_pricing` boolean NOT NULL
DEFAULT true), `1716000000183-DeliveryPricingSaleGates` (`delivery_pricing_settings.min_delivery_price`,
`extra_cost_limit_amount` — NULL), `1716000000184-OrderQuotedMarketTariff` (`orders.quoted_market_tariff` — NULL).
Hammasi qo'shimcha ustun, mavjud ma'lumot o'zgarmaydi. `openapi.json` qayta yaratildi.

⚠️ **Sukut bo'yicha prod xulqi O'ZGARMAYDI:** order-service `SALE_PRICING_ENGINE=off` (sukut) — market tarifi
avvalgidek profildan (`tariff_home` / `tariff_center`), pul oyoqlari baytma-bayt aynan. Ega rejasi
(2026-10-19): avval bayroq hamma marketda TRUE holda chiqariladi, kelishuvli marketlar FALSE qilinadi, so'ng
`SALE_PRICING_ENGINE=on` (ixtiyoriy canary: `SALE_PRICING_ENGINE_MARKET_IDS=37`).

Dvigatel yoqilgandan keyin (`on` + market `weight_volume_pricing = true`):
- **market_tariff = standart narx (profil; yo'q bo'lsa tarif jadvali bazasi) + vazn/hajm qo'shimchasi**
  ((hisob vazni − 1 kg) × tarif jadvalidagi kg narxi). Narx SOTUVDA qotiriladi (`sellOrder`,
  `partlySellOrder` — butun posilka bo'yicha, `markByProvider`). Snapshot (`market_tariff`) bor buyurtma
  o'zgarmaydi; rollback dvigatelni chaqirmaydi (snapshotdan teskari yozadi). Kuryer tarifi o'zgarmaydi.
- **DARVOZA 1 (floor):** hisoblangan narx kuryer + filial ulushidan yoki `min_delivery_price` dan past bo'lsa
  shu qiymatga ko'tariladi — kichik posilkada sotuv endi 400 bilan to'xtamaydi.
- **DARVOZA 2:** sotuvdagi qo'shimcha xarajat chegarasi — `extra_cost_limit_amount` (berilsa), aks holda tarif
  jadvalidagi `address.base − center.base`; xato xabari «(tarif jadvali: markaz X, uy Y)» yoki
  «(yetkazish narxi sozlamasidagi chegara)». Bekor qilish chegarasi o'zgarmagan.
- Dvigatel javob bermasa sotuv to'xtamaydi — standart narx olinadi, jurnalga sabab yoziladi.

Frontend uchun:
- [2026-10-26] ✏️ [identity] — market yaratishda (`POST /markets`) `tariff_home` / `tariff_center` **MAJBURIY
  EMAS** (LEGACY): berilmasa NULL (0 emas). UI'da «Standart uy/markaz narxi» — ixtiyoriy, izoh bilan.
  🎨 «eski (ishlatilmaydi)» belgisi / yashirish — **ega dizayn qarori kerak** (v2 maketda majburiy; ega
  2026-10-19 qarori bilan ular dvigatel BAZASI bo'lib qoladi).
- [2026-10-26] 🆕 [identity] — market `weight_volume_pricing` (boolean, sukut `true`) «Vazn va hajm bo'yicha
  narx» kaliti: `PATCH /users/:id` va `POST /markets` da qabul qilinadi (faqat SUPERADMIN/ADMIN; menejer /
  market o'zi → 403; market bo'lmagan → 400; boolean emas → 400), `GET /users/:id`, `GET /markets` (filial
  xodimlari ko'rinishida ham) javobida qaytadi. `false` — sotuvda faqat standart narx. Activity-log'da
  eski/yangi qiymat.
- [2026-10-26] ✏️ [logistics] — `GET/PATCH /delivery/pricing-settings`: yangi `min_delivery_price` va
  `extra_cost_limit_amount` (so'm, 2 kasr, ≥ 0 yoki `null` — o'chiq). PATCH yangi versiya + jurnal (avvalgidek).
- [2026-10-26] 🆕 [order] — buyurtma javobida `quoted_market_tariff` (number | null): buyurtma ochilganda
  dvigatel ko'rsatgan taxminiy tarif (faqat dvigatel yoqilgan marketda; pulga tegmaydi). Kuryer / logist /
  cheklangan rollarga chiqmaydi (`market_tariff` kabi). Sotuvdagi narx farq qilsa activity-log'da
  `order.delivery_price_changed` («Yetkazish narxi o'zgardi», eski → yangi, farq, sabab tafsiloti) yoziladi;
  `order.sell` / `order.partly_sell` jurnali `metadata.sale_pricing` (standart, qo'shimcha, hisob vazni,
  floor) ni oladi.
- [2026-10-26] 🟢 [order] — `sale_market_paid_max` (uguUEhin) dvigatel yoqilgan marketda sotuvdagi AYNI narxdan
  hisoblanadi; ro'yxatda bir sahifada ko'pi bilan 10 ta qator uchun, qolganida yoki dvigatel javob bermasa
  `null` (yakuniy chegarani sotuv 400 bilan beradi).
- [2026-10-26] 🟢 [order] — HQ qabul qilgan buyurtmaning `market_tariff` ini ichki `update` / `update_full`
  orqali o'zgartirish → 400 (HTTP PATCH'da allaqachon taqiqlangan edi).
- 🟢 Foyda hisoboti (`order-analytics` SQL) o'zgarmagan: `market_tariff` endi hisoblangan qiymat bo'lgani uchun
  dvigatel yoqilgandan keyingi sotuvlarda foyda ataylab qo'shimcha summasiga oshadi (eski sotuvlar o'zgarmaydi).

### 2026-10-26 — AI moliyaviy yordamchi: chat + faqat o'qiydigan tool'lar, ruxsat, limit, audit (F7PWp6cK)

Deploy: **ai-service + api-gateway birga** (yangi RMQ buyruqlari `ai.assistant.message` (oqim),
`ai.assistant.access.check|list|update`, `ai.assistant.conversations`; ai-service endi finance/analytics/branch
navbatlariga faqat O'QISH so'rovi yuboradi). **Migratsiya bor:** `1716000000172-AiAssistant` (yangi jadvallar
`ai_schema.ai_conversations`, `ai_messages`, `ai_assistant_access`; mavjud ma'lumotga tegmaydi). `openapi.json` qayta
yaratildi. Funksiya **sukut bo'yicha O'CHIQ** (`AI_ASSISTANT_ENABLED=false`) — yoqilmaguncha savol 503 qaytaradi.
Dizayn: `superadmin-ai-assistant`, `superadmin-ai-assistant-access-dialog`.

- [2026-10-26] 🆕 [ai] — `GET /ai/assistant/access/me` (superadmin, admin) → `data` = `{allowed, reason, feature_enabled,
  daily_limit, used_today, remaining_today, reset_at}`; `reason`: `null | role_forbidden | access_disabled |
  feature_disabled | ai_disabled`. **Menyu bandi** «AI yordamchi»ni shu bilan ko'rsating: superadmin — doim;
  admin — faqat `reason !== 'access_disabled'`. `allowed=false` + `feature_disabled` — sahifa ochiladi, kiritish
  bloklanadi («hozircha o'chirilgan»). Boshqa rollar — 403 (menyuda yo'q).
- [2026-10-26] 🆕 [ai] — `POST /ai/assistant/messages` (superadmin, ruxsatli admin) body `{message: string (1..2000),
  conversation_id?: string (raqam)}` → **SSE** (`text/event-stream`; `fetch` + `ReadableStream` bilan o'qing — `EventSource`
  POST/Authorization qo'llamaydi). Oqim ochilishidan OLDIN oddiy JSON xato: **403** (rol/ruxsat yo'q), **503**
  (`code: feature_disabled | ai_disabled`), **429** (`code: daily_limit`, `reset_at`). Hodisalar (`event:` nomi = `data.type`):
  `meta {conversation_id, message_id, model, max_steps}` → `step {step}` → `delta {step, text}` (oraliq matn — jonli ko'rsating,
  lekin YAKUNIY matn faqat `done.answer`) → `tool_call {step, id, tool, input}` («Kassa holati o'qilmoqda…» kabi holat
  chipi) → `tool_result {step, id, tool, ok, records, period, truncated}` → … → `done {conversation_id, message_id, answer
  (markdown), stop: end_turn|max_steps|truncated, steps, sources[{tool, period{from,to}|null, records, truncated, ok}],
  usage{input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd}, limits{daily_limit, used_today,
  remaining_today}}` **yoki** `error {code, message, conversation_id?, reset_at?}`. Har 15 s `: ping` izoh qatori (e'tiborsiz).
  `error.code`: `role_forbidden | access_disabled | feature_disabled | ai_disabled | daily_limit | assistant_usd_cap |
  cap_exceeded | busy (oldingi savol tugamagan) | conversation_not_found | conversation_full (yangi suhbat taklif qiling) |
  invalid_message | message_limit | refused | truncated | network | ai_error` — `message` o'zbekcha, to'g'ridan-to'g'ri
  ko'rsatsa bo'ladi. Birinchi savolda `conversation_id` yubormang — `meta.conversation_id` ni saqlab, keyingi savollarda
  yuboring. Javob 2 daqiqagacha cho'zilishi mumkin (6 qadam) — «Bekor qilish» faqat oqimni uzadi (javob baribir tarixga yoziladi).
- [2026-10-26] 🆕 [ai] — `GET /ai/assistant/conversations?limit=20&offset=0` → `{items[{id, title, turns, last_message_at,
  created_at, cost_usd}], total, limit, offset}` (faqat o'zimniki, yangisi tepada). `GET /ai/assistant/conversations/:id` →
  `{id, title, turns, created_at, last_message_at, cost_usd, messages[{id, role: user|assistant, text, created_at,
  sources?, stop?}]}` (begona/yo'q → 404). Ruxsati olib qo'yilgan admin — 403; funksiya o'chiq bo'lsa ham tarix ochiq.
- [2026-10-26] 🆕 [ai] — **faqat superadmin:** `GET /ai/assistant/access` → `{feature_enabled, default_daily_limit, model,
  items[{user_id, enabled, daily_limit, effective_daily_limit, updated_by, updated_at}]}`; `PATCH /ai/assistant/access`
  body `{user_id, enabled: boolean, daily_limit?: number(0..10000)|null}` (null — sukut 100). Faqat ADMIN rolli
  foydalanuvchiga (boshqa rol → 400, yo'q → 404). Dialog: adminlar ro'yxatini mavjud `GET /admins` (search, page,
  limit) dan oling va `items` bilan `user_id` bo'yicha birlashtiring; qatori yo'q admin = o'chiq.
- [2026-10-26] 🟢 [ai] — Javob manbasi: yordamchi har javob oxirida «Manba:» qatorini yozadi; `done.sources` ni
  javob ostida kichik chiplar sifatida ko'rsating (tool nomi → o'zbekcha: get_cash_position «Kassa holati»,
  get_cashbox_history «Kassa tarixi», get_courier_debts «Kuryerlar qarzi», get_market_payables «Marketlarga qarz»,
  get_branch_settlements «Filiallar hisobi», get_shift_summaries «Smenalar», get_expenses_by_category «Xarajatlar»,
  get_revenue_profit «Daromad/foyda», get_order_flow «Buyurtmalar oqimi»; davr, yozuvlar soni, `truncated` → «qisqartirilgan»).
- [2026-10-26] 🟢 [ai] — Limitlar: foydalanuvchi kuniga 100 savol (Toshkent kuni; ⚠️ ega tasdig'i kutilmoqda), yordamchining
  kunlik USD shifti (5 $), global AI shifti, bitta savolga 0.5 $ / 200k token, 6 qadam, bir vaqtda bitta savol.
  Hisoblagich: `done.limits` / `access/me`.

### 2026-10-26 — AI buyurtma: prompt sifati (warnings, eval) va tezlik / 20 tagacha rasm (J3hEDtFN, WHMAIqyo)

Deploy: **api-gateway + ai-service + order-service + notification-service birga** (RMQ payload'lariga
yangi ixtiyoriy maydonlar: preview `warnings`, `ai.draft.attach_preview.timings`,
`ai.usage.link_orders.items[].field_corrections`). **Migratsiya bor:** `1716000000170-AiOrderLatency`
(`ai_usage_log.latency_ms`, `ai_order_draft.extract_ms|preview_ms|total_ms`) va
`1716000000171-AiDraftFieldCorrections` (`ai_order_draft_item.field_corrections`) — faqat NULL'li ustunlar,
ma'lumotga tegmaydi. Yangi npm bog'liqlik: `sharp` (gateway, serverda rasm kichraytirish). `openapi.json`
qayta yaratildi. Prompt versiyasi `2026-10-26.1` (birinchi chaqiruvlarda prompt keshi qayta yoziladi).

- [2026-10-26] ✏️ [orders] — `POST /orders/ai-parse` rasm chegaralari: **20 tagacha** rasm (ilgari 3);
  yuklanadigan (xom) fayl **≤ 4 MB** (ilgari 2 MB — 1,5..2 MB li rasm avvalgidek o'tadi); server rasmni
  kichraytiradi (eng uzun tomon 1568 px, q80, EXIF olib tashlanadi) va **kichraytirilgan** rasmni tekshiradi:
  har biri **≤ 1,5 MB**, **jami ≤ 20 MB**; turlar **JPEG, PNG, WebP** (WebP yangi). 400 xabarlari:
  `Ko'pi bilan 20 ta rasm yuborish mumkin` (21-rasm), `Rasm 1,5 MB dan katta (kichraytirilgandan keyin ham)`,
  `Rasmlar jami 20 MB dan oshmasligi kerak`, `Faqat JPEG, PNG yoki WebP rasm`, `Rasm fayli buzilgan yoki
  o'qib bo'lmadi` (dekodlanmadi). > 4 MB bitta fayl — multer 413. Frontend kichraytirishi shart emas; hozirgi
  `downscaleImage` (1568 px, JPEG q0.92, bayt chegarasisiz) shu holicha ishlaydi.
  → 🔧 Frontend: `AiInputPanel` `AI_MAX_IMAGES = 20`, WebP'ga ruxsat, xabarlar matni; frontendda 1,5 MB
  bayt tekshiruvi QO'YILMASIN (xom fayl 4 MB gacha qabul qilinadi).
- [2026-10-26] ✏️ [orders] — ai-parse preview'ning har buyurtmasida yangi `warnings: {field, reason}[]`
  (bo'sh massiv — ogohlantirish yo'q). AI noaniq maydonni **taxmin qilmaydi**: qiymat `null` qoladi va shu
  ro'yxatga tushadi. `field` ∈ `customer_name | phone_number | extra_number | region_name | district_name |
  address | items | total_price | comment | where_deliver | is_replacement | operator`; `reason` ∈
  `unclear` (o'qib bo'lmadi) | `ambiguous` (bir necha talqin) | `conflict` (zid qiymatlar). Faqat enum —
  erkin matn yo'q, frontend o'z matnini ko'rsatadi (masalan "Narx noaniq — tekshiring").
  → 🔧 Frontend: preview kartasida tegishli maydon yonida ogohlantirish belgisi/izohi.
- [2026-10-26] 🟢 [orders] — ai-parse tezroq: ekstraksiya `effort: low` + dinamik `max_tokens`
  (1500 + 600 × kutilgan buyurtma, ≤ 16 000); 5 tadan ko'p rasm 5 tadan bo'laklab PARALLEL o'qiladi va
  dublikat buyurtmalar birlashtiriladi; audit yozuvi javobni kutmaydi; rasmlar RabbitMQ'da base64 bo'lib
  yurmaydi — MinIO'da vaqtinchalik (`ai-tmp/`, TTL 1 soat, o'qilgach darhol o'chiriladi). Javob shakli o'zgarmagan
  (`{ok, orders, draft_id}` / `{ok:false, reason, …}`); timeout'lar o'zgarmagan (frontend 90 s).
- [2026-10-26] 🟢 [orders] — ai-confirm'da operator o'zgartirgan maydonlarning AI va yakuniy qiymati
  (`field_corrections`, telefon maskalangan) server tomonda yoziladi — frontend hech narsa yubormaydi.
- [2026-10-26] 🟢 [bot] — Telegram bot AI rasmi: JPG/PNG/**WebP**, **2 MB** gacha (o'zgarmagan; gateway
  xom rasmni 4 MB gacha qabul qiladi va o'zi kichraytiradi).

### 2026-10-26 — Smena yopilishi: har karta / hisob qoldig'ini tasdiqlash, skrinshot, AI tekshiruvi, hisobot, sozlamalar (kiZgTybn)

Deploy: **finance-service + api-gateway + ai-service birga** (yangi RMQ buyruqlari
`finance.shift.account_check.attach_photo` / `.ai_result`, `finance.shift.settings.get|update`,
`finance.shift.report`, `ai.finance.balance_screenshot`). **Migratsiya bor:** `1716000000166-ShiftAccountChecks`
(yangi jadvallar `shift_account_checks`, `finance_settings`; mavjud ma'lumotga tegmaydi). `openapi.json` qayta yaratildi.
Sukut bo'yicha tasdiqlash **o'chiq** — superadmin yoqmaguncha yopish oqimi o'zgarmaydi.

- [2026-10-26] 🆕 [finance] — `POST /finance/shift/account-photo` (multipart: `photo` — jpeg/png/webp ≤ 5 MB,
  `card_id`, ixtiyoriy `shift_id`, `entered_balance`, `comment`). Rollar: superadmin/admin/registrator/menejer
  (menejer — o'z filiali kartasi, registrator — asosiy kassa; begona → 403). Faqat OCHIQ smena (yopilgan → 400,
  ochiq smena yo'q → 404). Rasm EXIF'dan tozalanib shaxsiy saqlanadi. Javob: `data.check` (qoralama qatori:
  `expected_balance`, `entered_balance`, `difference`, `ai_status`, `has_photo`, `photo_url`), `data.photo_url`
  (imzolangan, **300 s**), `data.ai_enabled`. Qayta yuklash eski rasmni almashtiradi. Noto'g'ri tur / soxta
  kontent → 400, > 5 MB → 413.
- [2026-10-26] 🆕 [realtime] — AI yoqilgan kartada rasmdan keyin `ai_status = pending`; natija
  `finance.shift.account_checked` (`shift_id`, `card_id`, `ai_status`, `checked_at`) bilan keladi → smena /
  hisobot so'rovini qayta o'qing. `ai_status`: `not_required | pending | match | mismatch | unreadable | disabled | error`.
  `ai_entered_ok = false` — kassir kiritgan qiymat rasmdagidan farqli (qizil belgi, izoh majburiy).
- [2026-10-26] ✏️ [finance] — `POST /finance/shift/close`: yangi `accounts[]` = `{card_id, entered_balance,
  photo_file_key?, comment?}`. `shift.account_check.enabled` yoqilgan bo'lsa kassaning HAR faol kartasi uchun
  majburiy (yo'q karta nomi bilan 400). Rasm majburiy kartada rasm yo'q → 400; farq ≠ 0, AI `mismatch` yoki
  `ai_entered_ok = false` → `comment` majburiy (400, karta nomi bilan). AI `pending` bo'lsa yopish **15 s gacha** (`SHIFT_CLOSE_AI_WAIT_MS`, ega chegarasi 30 s)
  kutadi, keyin baribir yopiladi (javob vaqti uzayishi mumkin — gateway timeout 45 s). Javobda
  `data.accounts_check` (holatlar soni + kartalar). `accounts` yubormasa va tasdiqlash o'chiq bo'lsa — avvalgidek.
- [2026-10-26] 🆕 [finance] — `GET /finance/shift/:id/report`: `cash` / `card` (ochilish, kirim, chiqim,
  kutilgan, sanalgan, farq), `accounts[]` (har karta: `card{name,kind,bank_name,last4,…}`, `expected_balance`,
  `entered_balance`, `difference`, `ai_status`, `ai_read_balance`, `ai_last4_detected`, `ai_entered_ok`,
  `comment`, `comment_required`, `photo_url` (300 s), `ai_raw` — faqat superadmin), `accounts_summary`,
  `operations[]` (tur × to'lov usuli: `count`, `total`). Menejer — faqat o'z filiali, registrator — asosiy
  kassa (boshqasi 404). 3- va 11-band kartalari shu endpointni ishlatadi.
- [2026-10-26] 🆕 [finance] — `GET /finance/shift/settings?cashbox_user_id=` (yopuvchi rollar o'qiydi; menejer —
  o'z filiali, boshqasi 403) → `account_check_enabled`, `photo_required`, `ai_check_enabled`, `cards[]`
  (`require_photo_on_shift_close`, `ai_check_enabled`, hisoblangan `photo_required` / `ai_enabled` — yopish
  oynasi shu bilan qaysi kartaga rasm so'rashni biladi). `PATCH /finance/shift/settings` — **faqat superadmin**
  (boshqa rol 403): global kalitlar + `cards[]` (AI faqat rasm talab qilinganda, aks holda 400).
- 🔧 Frontend: `superadmin-payments-main-cashbox-shift-dialog-accounts`, `superadmin-payments-shift-report`,
  `superadmin-payments-shift-settings` ekranlari (alohida FE karta).

### 2026-10-26 — Narx: yagona manba — ochiq `POST /public/delivery-quote` va `GET /public/delivery-tariffs` (mSkzzNBJ)

Deploy: **faqat api-gateway** (logistics-service o'zgarmagan — mavjud `logistics.delivery.quote`,
`logistics.delivery.tariffs.find_all`, `logistics.delivery.settings.get`, `logistics.region.find_all` RPC'lari).
Migratsiya **yo'q**. `openapi.json` qayta yaratildi. Tokenli `POST /delivery/quote` va admin route'lari **o'zgarmagan**.
**Prod ENV (server):** yangi `PUBLIC_CORS_ORIGINS=https://elchipochta.uz,https://www.elchipochta.uz` (+ kerakli preview
origin'lar — aniq moslik), api-gateway qayta yaratiladi. Bu ro'yxat FAQAT `/public/*` uchun va cookie'siz
(`credentials: false`, faqat `Content-Type`); landing domeni `CORS_ORIGINS` ga QO'SHILMAYDI (u butun API uchun
credentials bilan — `/auth/refresh` ham). Ixtiyoriy: `PUBLIC_PRICING_THROTTLE_LIMIT`
(sukut 30/daqiqa/IP, global `THROTTLE_LIMIT` dan yuqori emas), `PUBLIC_PRICING_THROTTLE_TTL_MS`,
`PUBLIC_PRICING_CACHE_TTL_MS` (sukut 30000; 0 — o'chiq).

- [2026-10-26] 🆕 [gateway] — `POST /public/delivery-quote` (**tokensiz**, `@Public`): elchipochta.uz kalkulyatori.
  Tana: `from_region_id`, `to_region_id` (raqamli id, majburiy), `where_deliver` (`center` | `address`), posilka —
  YO yuqori darajada `weight_kg` (+ ixtiyoriy `length_cm`/`width_cm`/`height_cm` — uchalasi birga, butun sm;
  `volumetric_enabled`), YO `items[]` (≤ 20; har biri o'sha maydonlar + `quantity`), `express?`, `pickup?` (boolean —
  bitta posilkali tashrif). `product_id`, `*_district_id` va boshqa noma'lum maydon → **400**; manfiy/nol o'lcham,
  yo'q viloyat → **400** (500 emas); faol tarif yo'q → 409; per-IP limit → **429**. Javob `data` — FAQAT hisob:
  `tariffId`, `cityRoute`, `base`, `perExtraKg`, `daysMin`, `daysMax`, `days: [min, max]`, `actualKg`,
  `volumetricKg`, `volumetricFromKg`, `volumetricApplied`, `billableKg`, `extraKg`, `extra`, `subtotal`, `expressFee`,
  `pickupFee`, `total` (buyurtma narxi, pickup'siz), `totalWithPickup` (kalkulyator jami — landing `quote().total`),
  `basis`, `missingDimensionItems`, `estimated`. Hisob tokenli `/delivery/quote` bilan AYNI dvigatel; javob ≤ 30 s
  keshlanadi.
- [2026-10-26] 🆕 [gateway] — `GET /public/delivery-tariffs` (**tokensiz**): `data.tariffs` —
  `{ city, center, address }` → `{ base_price, extra_per_kg, days_min, days_max }` (hozirgi versiya; yo'q — `null`);
  `data.settings` — `volumetric_divisor`, `volumetric_from_kg` (prod: 3), `first_kg_included`, `min_billable_kg`,
  `billable_step_kg`, `round_to`, `pickup_fee` (20 000), `pickup_free_from_count` (10), `express_multiplier` (1.4);
  `data.regions` — `[{ id, name, is_city_zone }]` (kalkulyator hudud tanlovi → `*_region_id`). Versiyalar, tarix,
  `created_by`, id'lar yo'q. ≤ 30 s keshlanadi.
- 🔧 Landing (elchi_landing_page_front, GiR4WoBl dan keyin): `Calculator.tsx` API'ni **brauzerdan** chaqiradi
  (~300 ms debounce; Worker serverdan chaqirsa barcha tashrifchilar bitta IP limitiga tushadi); `lib/pricing.ts` zaxira
  — API javob bermasa (tarmoq/429/5xx) lokal hisob + «taxminiy» belgisi; tariflar jadvali/pickup matni
  `GET /public/delivery-tariffs` dan; `config/site.ts` raqamlari olib tashlanadi; zaxira formula
  `volumetric_from_kg` ni ham hisobga olishi kerak (prod'da 3 — aks holda zaxira va API farq qiladi).

### 2026-10-26 — API gateway: preflight keshi, /metrics yopildi, Retry-After, HSTS, Swagger prodda o'chiq, realtime yuzasi (oFfOWGuo)

Deploy: **faqat api-gateway** (libs/common o'zgarishi — logger URL, Retry-After filtri, /metrics qoidasi — boshqa
servislar keyingi deploy'da oladi; notification-service ichki `/metrics` ham shu qoidaga o'tadi). **Migratsiya yo'q.**
`openapi.json` o'zgarmadi (qayta yaratildi — farq yo'q). Yangi ixtiyoriy env: `METRICS_TOKEN` (≥32 belgi).

- [2026-10-26] ✏️ [gateway] — CORS preflight: `Access-Control-Max-Age: 7200` — brauzer OPTIONS javobini 2 soat
  saqlaydi (har login / refresh / `Authorization` so'rovidan oldin qo'shimcha OPTIONS ketmaydi).
- [2026-10-26] ✏️ [gateway] — `Access-Control-Expose-Headers` ga **`Retry-After`** qo'shildi: FE `response.headers
  ['retry-after']` ni o'qiy oladi. 429 (throttle — ThrottlerGuard qiymati; `LOGIN_LOCKED` — `retry_after_seconds`;
  OTP — `retry_after`; boshqasi — 60) va 503 (`SESSION_CHECK_UNAVAILABLE` — **5**) javoblarida doim bor (soniya).
  Javob tanasi o'zgarmagan.
- [2026-10-26] 🔒 [gateway] — `GET /metrics`: ilgari autentifikatsiyasiz ochiq edi. Endi production'da `METRICS_TOKEN`
  bo'lmasa **404**; bo'lsa faqat `Authorization: Bearer <METRICS_TOKEN>` (aks holda 401). FE'ga ta'sir yo'q.
- [2026-10-26] 🔒 [gateway] — `GET /health/readiness` (@Public): `services[].error` endi faqat holat matni
  (`timeout` | `unavailable` | `reported degraded` / `reported down` | `client not registered`) — ichki xato matni (IP/port) chiqmaydi.
  `error_kind` o'zgarmagan; FE `classifyProblem` (system-ops) mos ishlayveradi.
- [2026-10-26] 🔒 [gateway] — `Strict-Transport-Security: max-age=15552000; includeSubDomains` (preload yo'q).
- [2026-10-26] ❌ [gateway] — Swagger UI (`/api`, `/api-json`) **production'da o'chiq** (parol bo'lsa ham); `/` endi
  `/api` ga yo'naltirilmaydi (404). Kontrakt — `docs/frontend/openapi.json`. Dev'da avvalgidek.
- [2026-10-26] ❌ [realtime] — socket `chat:send` va `presence:list` olib tashlandi (FE ishlatmasdi). Socket CORS /
  Origin endi HTTP bilan bir xil `CORS_ORIGINS` (ilgari istalgan origin). Token muddati (`exp`) tugaganda server
  `error` `{ message: 'Token expired', code: 'TOKEN_EXPIRED' }` yuborib uzadi (`io server disconnect`) — FE token
  yangilanganda yangi token bilan qayta ulanadi (mavjud `RealtimeSync` shunday ishlaydi; `TOKEN_EXPIRED` da chiqarish
  YO'Q — faqat `SESSION_REVOKED` da).
- [2026-10-26] 🔧 [gateway] — `keepAliveTimeout` 75 s / `headersTimeout` 76 s (cloudflared'dan uzun — kam uchraydigan
  502 yo'qoladi). Loglarda URL query'siz, `/sms/stop/:token`, `/scan/:token`, `/orders/qr-code/:token` tokeni `***`.
- 🔧 FE: majburiy o'zgarish yo'q. Ixtiyoriy: 429/503 xabarida `Retry-After` dan kutish vaqtini ko'rsatish
  (`LoginForm` allaqachon o'qiydi — endi CORS orqali ko'rinadi).

### 2026-10-26 — Tracking: pochta qabuli yozuvi, jo'natish yozuvida filial nomi; menejer sotish chegarasi (vbu7Wr3o)

Deploy: **order-service + logistics-service** (ikkalasi birga; tartib muhim emas — eski logistics bilan yangi
order-service avvalgidek tizim yozuvini yozadi). Migratsiya **yo'q**, `openapi.json` o'zgarmadi (tracking
`metadata` erkin obyekt).

- [2026-10-26] ✏️ [order/logistics] — `GET /orders/:id/tracking`: filial menejeri / kuryer pochtani **qabul
  qilganda** (`on the road → waiting`) yozuv endi qabul qilgan xodim nomidan: `changed_by` = xodim id,
  `changed_by_role` = `manager` / `courier` (ilgari `system`), **`action: "post_received"`** (ilgari `waiting`),
  `note`: `Post received by branch` | `Post received by courier`, `description`: «TEST Claude Surxondaryo filiali
  pochtani qabul qildi» / «Kuryer Ali Valiyev pochtani qabul qildi», `metadata`: `{ post_id, branch_name }`
  (filial) yoki `{ post_id, courier_name }` (kuryer). Uchala qabul yo'li: `PATCH /post/receive/:id`,
  `PATCH /post/receive/scan/:id`, `PATCH /post/receive/order/:id`. Eski yozuvlar o'zgarmaydi.
  🔧 **Frontend:** `describeTrackingEvent.getSentenceTemplate` `on_the_road->waiting` o'tishini shartsiz
  «{{actor}} buyurtmani kutilmoqda holatiga qaytardi» qiladi — `action === "post_received"` bo'lsa uni
  tekshirishdan OLDIN qabul jumlasi kerak (masalan «{{actor}} pochtani qabul qildi — {{branch}}»,
  `metadata.branch_name`), `actionLabelMap` ga `post_received` → «Qabul qilindi». Usiz jumla aktyor nomi bilan
  chiqadi, lekin matn hali «…kutilmoqda holatiga qaytardi».
- [2026-10-26] ✏️ [order] — HQ → filial **jo'natish** yozuvi (`received → on the road`, `action: "sent"`):
  `metadata: { post_id, branch_name }` — manzil filial nomi YOZUV paytida. Eski yozuvlarda (metadata yo'q)
  `GET /orders/:id/tracking` `metadata.branch_name` ni izohdagi filial id'sidan («… HQ'dan branch #12 ga
  dispatch qilindi») to'ldiradi — buyurtmaning joriy filialidan EMAS. Frontend `getTrackingName(event,
  "branch")` uni o'zi oladi — 🟢 o'zgarish shart emas (HQ'ga qaytgan buyurtmada endi «HQ Toshkent filialiga»
  emas, haqiqiy filial). `metadata` da `*_branch_id` kaliti ATAYIN yo'q (FE id kalitini joriy filial nomi
  bilan "tiklaydi").
- [2026-10-26] 🔧 [frontend] — menejer sotish oynasi «Marketga to'langan summa · 0 so'mdan oshmasin»:
  backend `sale_market_paid_max` ni menejerga ham beradi (ro'yxat va detal, rolga bog'liq emas; logistga
  yo'q). Sabab FE'da: `src/pages/orders/index.tsx` `selectedActionModalOrder` `ActionOrder` ga
  `sale_market_paid_max` ni ko'chirmaydi → `readMarketPaidBase` `to_be_paid` (sotuvgacha 0) ga tushadi.
  Tuzatish: o'sha obyektga `sale_market_paid_max: selectedActionOrder.sale_market_paid_max ?? null`
  (detal `buildActionOrder` dagidek).

### 2026-10-26 — Kassa: kartalar va hisob raqamlar — turi, bank, oxirgi 4 raqam, egasi; filial kassalari (Zv3MLn0a)

Deploy: **finance-service + api-gateway birga** (yangi RMQ buyruqlari `finance.cashbox.cards.update` /
`finance.cashbox.cards.make_default`). **Migratsiya bor:** `1716000000161-CashboxCardDetails` (faqat ADD COLUMN —
mavjud kartalar o'zgarmaydi). `openapi.json` qayta yaratildi.

- [2026-10-26] ✏️ [finance] — `GET /finance/cashbox/cards`: har kartada yangi maydonlar `kind`
  (`virtual_card` | `plastic_card` | `bank_account` | `null` — eski karta), `bank_name`, `card_network`
  (Uzcard/Humo/Visa…), `last4` (faqat oxirgi 4 raqam), `holder_name`, `note`, `require_photo_on_shift_close`,
  `ai_check_enabled`, `cashbox_id`; javob ildizida `cashbox_id`, `cashbox_type` (`main` | `branch`), `branch_id`.
  `?branch_id=<filial>` — filial kassasi kartalari (superadmin/admin). **Menejer** ham chaqira oladi — doim o'z
  filiali kassasi qaytadi (`branch_id` yubormasa ham); boshqa filial → **403**.
- [2026-10-26] ✏️ [finance] — `POST /finance/cashbox/cards`: yangi ixtiyoriy maydonlar `kind`, `bank_name`,
  `card_network`, `last4`, `holder_name`, `note`, `branch_id` (filial kassasiga), `make_default` («Asosiy karta
  qilish»), `require_photo_on_shift_close`, `ai_check_enabled`. `last4` 4 raqamdan uzun / raqam emas → **400**
  (to'liq karta / hisob raqami yubormang). Smena kalitlari — **faqat superadmin** (admin → 403); AI faqat rasm
  yoqilganda (aks holda 400).
- [2026-10-26] ✏️ [finance] — `PATCH /finance/cashbox/cards/:id`: endi hamma maydon ixtiyoriy (`name` + yuqoridagi
  tafsilotlar, `sort_order`). **Asosiy kartada ham ishlaydi** — faqat Asosiy kartaning **nomi** o'zgarmaydi (400).
  Bo'sh body → 400. Rasm o'chirilsa AI ham o'chadi.
- [2026-10-26] 🆕 [finance] — `POST /finance/cashbox/cards/:id/make-default` (superadmin/admin): kartani kassaning
  Asosiy kartasi qilish. Pul harakatlanmaydi, Σ kartalar = `balance_card` saqlanadi; eski Asosiy karta nomli bo'lib
  qoldig'ini saqlaydi; karta tanlanmagan to'lovlar endi yangi Asosiy kartaga. Javob: `card`, `previous_default`,
  `changed`. Arxivlangan karta yoki Asosiy karta balansi manfiy → 400.
- [2026-10-26] 🆕 [finance] — `GET /finance/cashbox/cards/:id/ledger/export?from_date&to_date` → `.xlsx` (karta
  ko'chirmasi, sahifasiz). `GET /cards/:id/ledger` va `GET /cards/movements` — menejer ham (faqat o'z filiali
  kartasi, boshqasi → 403); `movements` `?branch_id` bilan filial jurnali (yo'q — asosiy kassa).
- [2026-10-26] ✏️ [finance] — to'lovlarda karta: `PATCH /cashbox/spend|fill` — menejer `card_id` bilan **o'z filiali
  kassasi kartasini** tanlaydi; `POST /cashbox/payment/courier` — yangi `card_id` (qabul qiluvchi kassa: HQ yoki
  menejerning filiali); `POST /cashbox/payment/branch-to-main` — yangi `branch_card_id` (filial kartasidan),
  `card_id` (HQ kartasiga). Hammasi faqat `click` da; berilmasa — Asosiy karta (avvalgidek). Boshqa kassa kartasi →
  **403** (ilgari MAIN da 404 edi).
- [2026-10-26] 🟢 [realtime] — `finance.cashbox.card_changed`: yangi `action` qiymatlari `updated`, `made_default`;
  filial kassasi kartasida payload `cashbox_type: 'branch'` + `branch_id`, filial **menejeriga ham** keladi.
- 🔧 FE («Kassa: kartalar va hisob raqamlar UI» kartasi): kartalar ro'yxati / forma oynasi / to'ldirish oynasida karta
  tanlash — yuqoridagi maydonlar; `last4` ni `··1234` ko'rinishida chizing.

### 2026-10-26 — Autentifikatsiya xavfsizligi: parol siyosati, login qulfi, sessiyalar, refresh cookie (NDmZMzCP)

Deploy: **identity-service + api-gateway** (ikkalasi birga). Migratsiya **bor**: `1716000000163` (`admins.must_change_password`,
sukut `false`) va `1716000000164` (`auth_login_throttle` jadvali). `openapi.json` qayta yaratildi.

- [2026-10-26] ⚠️ [identity+gateway] — **Yangi parol siyosati** (faqat parol O'RNATISH / ALMASHTIRISHda; login'ga tegmaydi):
  kamida **8** belgi, xodimlar (superadmin, admin, manager, registrator, operator, logist, branch, **courier**) — kamida **10**;
  oddiy parollar (`12345678`, `password123`, `qwerty123`, `elchi123` …), bitta belgining takrori, ketma-ket raqam/harf
  va telefon raqamining o'zi taqiqlangan; ko'pi bilan 72 bayt; boshida/oxirida bo'shliq yo'q. Rad etilsa 400, xabar
  o'zbekcha (masalan «Parol kamida 10 belgidan iborat bo'lishi kerak», «Parol juda oddiy — boshqa parol tanlang»).
  Tegishli: `POST /admins`, `/registrators`, `/logists`, `/couriers`, `/managers`, `/markets`, `/market-operators`,
  `/investors`, `/users`, `PATCH /users/:id`, `PATCH /markets/:id`, `PATCH /auth/my-profile`.
  → 🔧 FE: yaratish/tahrirlash formalarida min-uzunlik ko'rsatmasi (8 / xodim 10) va 400 xabarini ko'rsatish.
- [2026-10-26] ✏️ [gateway] — `POST /auth/login`, `POST /auth/refresh`, `POST /auth/otp/verify` javobida yangi
  `must_change_password: boolean`. `true` — mavjud parol yangi siyosatga mos emas (login BARIBIR muvaffaqiyatli).
  Access token'da `pwd_change: true`. → 🔧 FE (`src/auth/**`): `true` bo'lsa «Yangi parol o'rnating» ekrani —
  `PATCH /auth/my-profile { password }`, keyin `POST /auth/refresh` (yangi token bayroqsiz).
  Gateway darvozasi `PASSWORD_CHANGE_GATE` (sukut **o'chiq**): yoqilganda bayroqli token bilan faqat
  `GET/PATCH /auth/my-profile`, `GET /auth/validate`, `POST /auth/logout` ishlaydi, qolgani 403
  `code: PASSWORD_CHANGE_REQUIRED`. FE ekrani chiqqandan keyin yoqiladi.
- [2026-10-26] 🆕 [identity] — **Login qulfi**: bir telefon + bir IP'dan 5 ta ketma-ket xato → 1 daqiqa, keyin har xato
  ikki barobar (2, 4, 8 …, ko'pi bilan **15 daqiqa**); bir telefonga barcha IP'lardan 20 ta xato → umumiy qulf (egasining
  tanish qurilmasi/IP'si uni chetlab o'tadi). Qulf davomida `POST /auth/login` → **429**
  `{ code: 'LOGIN_LOCKED', retry_after_seconds, message: "Juda ko'p noto'g'ri urinish — N daqiqadan keyin qayta urinib ko'ring" }`.
  Muvaffaqiyatli kirish hisobni nolga tushiradi. → 🔧 FE: 429 `LOGIN_LOCKED` xabarini ko'rsatish (ixtiyoriy taymer).
- [2026-10-26] 🟢 [identity] — bcrypt narxi 10 → 12 (kirish ~0,2–0,3 s sekinroq); eski xeshlar muvaffaqiyatli kirishda
  jimgina qayta xeshlanadi (boshqa qurilmalar chiqib ketmaydi). Noma'lum telefon / nofaol foydalanuvchida ham bcrypt
  (javob vaqti telefon mavjudligini oshkor qilmaydi). Javoblar o'zgarmagan (401 `Invalid credentials`).
- [2026-10-26] ✏️ [identity+gateway] — **Sessiyalar**: bloklash, rol / telefon almashishi, o'chirish — foydalanuvchining
  barcha qurilmalari darhol chiqariladi (socket `auth:session_revoked` `reason: 'security_reset'`, keyingi HTTP 401).
  Ilgari access token 1 soatgacha ishlardi.
- [2026-10-26] ⚠️ [gateway] — identity javob bermasa (sessiyani tekshirib bo'lmasa) endi **fail closed**: HTTP **503**
  `code: SESSION_CHECK_UNAVAILABLE` (401 EMAS — chiqarib yuborilmaydi, qayta urinish), socket ulanishi shu kod bilan rad.
  → 🔧 FE: 503 `SESSION_CHECK_UNAVAILABLE` da logout qilmaslik (hozirgi interceptor faqat 401 da chiqaradi — mos).
- [2026-10-26] ✏️ [gateway] — refresh cookie `SameSite=None` → **`Lax`** (env `REFRESH_COOKIE_SAMESITE=lax|strict|none`).
  `admin.elchipochta.uz` ↔ `api.elchipochta.uz` bitta sayt — kabinetga ta'sir yo'q; Telegram Mini App cookie ishlatmaydi.
  Boshqa saytdan (localhost, `*.pages.dev` preview) prod API'ga silent refresh endi ishlamaydi.

### 2026-10-26 — Bildirishnoma: tashqi kanal bir qismiga yetmasa `partial` (aNynHYU0, N2, NS-4)

Deploy: faqat notification-service. Migratsiya yo'q. `openapi.json` o'zgarmagan.

- [2026-10-26] ⚠️ [notification] — holat qoidasi o'zgardi (karta matnidagi variant — `partial`): tashqi kanal
  (realtime / push / sms / telegram DM / email) **har bir** qabul qiluvchiga ketgandagina «to'liq»
  (`by_channel[kanal] >= dispatched`); bir qismiga — «qisman»; hech kimga — «yo'q». Hamma kanal to'liq —
  `sent` («Notification dispatched»); kamida bittasi bir qismiga/hech kimga, lekin biror kanal ketgan —
  `partial` («Partially dispatched»); hech bir tashqi kanal ketmagan — `inbox_only`. Ilgari `> 0` yetardi
  (10 dan 1 kishiga SMS — `sent` edi). Istisno: Telegram GURUH relay'i (DM emas) — 1 ta xabar = to'liq.
  `no_provider` kanal to'liq hisoblanmaydi.
- [2026-10-26] ✏️ [notification] — `POST /notifications/dispatch` (va telegram broadcast) javobida yangi
  **`status`** (`sent | partial | inbox_only | skipped` — tarixdagi bilan AYNI) va **`channel_outcome`**
  (`{ kanal: 'full' | 'partial' | 'none' }`).
- [2026-10-26] ✏️ [notification] — `GET /notifications/sent` va `GET /notifications/sent/:dispatch_id`: holat
  JONLI kanal × holatdan qayta baholanadi — keyin SMS DLR rad etsa / push xato bersa `sent` → `partial` (hamma
  tashqi yetmasa → `inbox_only`); faqat pasayadi. Ro'yxatdagi `channel_status` ham endi jonli. O'zgargan holat
  DB'ga yoziladi (`status` filtri o'qilgandan keyin yetib oladi).
- 🔧 FE (NS-4, birga chiqishi kerak): `deriveDispatchStatus` o'rniga javobdagi `status` ni ishlating (yoki
  qoidani aynan ko'chiring: kanal to'liq ⇔ `by_channel[ch] >= dispatched`, telegram guruh relay'i — `> 0`).

### 2026-10-26 — `POST /notifications/campaigns` da SMS kanali + preview'da rozilik bo'yicha son (9D1Gl9MS, N7, KM-5)

Deploy: notification-service + api-gateway. Migratsiya yo'q.

- [2026-10-26] ✏️ [gateway/notification] — `POST /notifications/campaigns`: `channels` endi `sms` ni ham qabul
  qiladi. Kampaniya SMS'i **DOIM reklama (`promo`)** — kategoriyadan qat'i nazar: faqat roziligi borlarga (yo'q —
  qatorda `delivery.sms: skipped`, `sms_reason: no_consent`; telefon yo'q — `no_phone`), 18:00–09:00 da
  yuborilmaydi (sms_outbox 09:00 ga suradi), bekor qilish havolasi qo'shiladi, kunlik kvota (`SMS_DAILY_CAP`) —
  tugasa `sms: blocked`, `sms_reason: daily_cap_exceeded`. Xatolar: SMS o'chiq yoki opt-out sozlanmagan — 409;
  auditoriya `SMS_MAX_FANOUT` dan katta — 400 (kesilmaydi; partiya davomida ham shu chegara).
- [2026-10-26] ✏️ [gateway/notification] — `POST /notifications/audience/preview` yangi ixtiyoriy `channels`,
  `title`, `body`. `channels` da `sms` bo'lsa javobda **`sms`** bloki: `{ exact, message_class: 'promo',
  recipients (roziligi bor), blocked_no_consent, skipped_invalid_phone, with_valid_phone, encoding, parts,
  text_provided, tariff, estimated_cost, max_fanout, fanout_exceeded, sms_enabled, opt_out_configured,
  quiet_hours }` va `by_channel.sms` = roziligi borlar (SMS tanlanmasa — avvalgidek kanonik telefonlilar).
  Auditoriya `campaign_max` dan katta bo'lsa `exact: false`, sonlar `null`. Telefon javobga chiqmaydi.
- [2026-10-26] ✏️ [notification] — `GET /notifications/campaigns/:id/report`: SMS kanali bor kampaniyada `sms`
  bloki (`messages, sent, delivered (DLR yo'q — null), failed, pending, parts_total, dlr, tariff_per_part,
  estimated_cost, cost_of_sent`) va `cost.paid_channels: ['sms']`. `by_channel` / `undelivered` / CSV eksport —
  SMS qatorlari boshqa kanallar kabi (`delivery.sms` holati va sababi).
- 🟢 Ikki yo'l: `POST /notifications/campaigns` (+sms) — identity auditoriyasi (rollar/mijoz segmenti), SMS
  qatorlari `notification_id` bilan bog'lanadi (`campaign_id` NULL); `POST /notifications/sms/campaigns` — buyurtma
  bo'yicha mijoz segmenti / qo'lda raqamlar. Ikkalasi bitta `sms_outbox` darvozasidan (rozilik, taqiq, kvota,
  opt-out); hisobotlar bir-birining qatorlarini sanamaydi. FE bitta kampaniya uchun faqat bitta yo'lni chaqirsin
  (umumiy konstruktor — `POST /notifications/campaigns`).
- 🔧 FE (KM-5): umumiy konstruktorda SMS kanali; tasdiq oynasida `sms` blokidagi sonlar va narx.

### 2026-10-26 — SMS kampaniya: `max_orders` («gacha») va saqlangan segment `audience_segment_id` (sdNGqCBa)

Deploy: notification-service + api-gateway. Migratsiya yo'q.

- [2026-10-26] ✏️ [gateway/notification] — `POST /notifications/sms/campaigns(/preview)`: `segment.max_orders`
  (1–1000, kiradi) — push kampaniyasidagi bilan bir xil; `min_orders > max_orders` — 400
  «segment: min_orders max_orders dan katta bo'lmasligi kerak (teskari oraliq)» (identity resolver matni).
- [2026-10-26] ✏️ [gateway/notification] — yangi ixtiyoriy **`audience_segment_id`**: `GET
  /notifications/audience/segments` dagi saqlangan segment (bitta jadval, ikki kanal). Faqat MIJOZ segmenti
  (`include_customers` + filtrlar yoki `confirm_all_customers`); xodim rollari / `broadcast` / mijozsiz — 400
  `reason: segment_not_customer_only` (xodimlarga SMS — `POST /notifications/campaigns` SMS kanali orqali);
  `segment` bilan birga — 400; topilmasa — 404. Preview va yuborish soni bitta resolverdan; kampaniya qatorida
  `segment` = hal qilingan shart + `audience_segment_id`.
- 🔧 FE: umumiy konstruktorda SMS kanali uchun «gacha» maydoni va saqlangan segment tanlovi.

### 2026-10-26 — SMS kampaniyani rejalashtirish: `scheduled_at` (2aS7PFX0, N8, KM-6)

Deploy: notification-service + api-gateway. **Migratsiya bor:** `1716000000165-SmsCampaignSchedule`
(`notification_schema.sms_campaigns`: `scheduled_at`, `requested_at`, `quiet_hours_shifted`, `started_at`,
`cancelled_at`, `cancelled_by`, `last_error` — hammasi NULL/sukutli, backfill yo'q). Tartib: migratsiya →
notification-service → api-gateway.

- [2026-10-26] ✏️ [gateway/notification] — `POST /notifications/sms/campaigns` va `.../campaigns/preview` yangi
  ixtiyoriy **`scheduled_at`**: ISO 8601 + ANIQ zona (`2026-10-28T10:00:00+05:00` yoki `...Z`), ≤90 kun —
  bildirishnoma kampaniyasi bilan AYNI qoida (zonasiz — 400, uzoq — 400 `scheduled_at_too_far`; bo'sh yoki o'tgan
  vaqt — darhol). Reklama 18:00–09:00 oynasiga tushsa — oyna tugashiga (09:00) suriladi.
- [2026-10-26] ✏️ [notification] — kelajakdagi `scheduled_at` bilan `POST .../campaigns` javobi:
  `{ campaign_id, status: 'scheduled', queued: 0, recipients, blocked_no_consent, skipped_invalid_phone,
  estimated_cost, scheduled_for, scheduled_for_tashkent, requested_at, quiet_hours_shifted }` (sonlar — prognoz).
  SMS navbatga (sms_outbox) **vaqti kelganda** qo'yiladi: auditoriya, rozilik/opt-out va kunlik kvota O'SHA KUNI
  qayta tekshiriladi; rad etilsa kampaniya `status: 'failed'` + `last_error`. Darhol yuborishda javobga
  `status: 'queued'` qo'shildi (qolgani o'zgarmagan).
- [2026-10-26] 🆕 [gateway] — `POST /notifications/sms/campaigns/:id/cancel` (superadmin/admin): faqat
  `status: 'scheduled'` → `cancelled`; boshqasi — 409, noto'g'ri id — 400, topilmasa — 404.
- [2026-10-26] ✏️ [notification] — `GET /notifications/sms/campaigns` qatorlarida yangi: `status` endi
  `scheduled | queued | failed | cancelled`, `scheduled_at`, `scheduled_for`, `scheduled_for_tashkent`,
  `requested_at`, `quiet_hours_shifted`, `started_at`, `cancelled_at`, `cancelled_by`, `last_error`, `can_cancel`.
  Preview javobida: `requested_at`, `scheduled_for_tashkent`, `quiet_hours_shifted`. SMS hisoboti
  (`GET .../campaigns/:id/report`) `campaign` blokida: `scheduled_at(_tashkent)`, `requested_at`,
  `quiet_hours_shifted`, `cancelled_at`, `last_error`.
- 🔧 FE (KM-6): SMS kampaniya formasida sana/vaqt tanlagich (`scheduled_at`, `+05:00` bilan), ro'yxatda
  «Rejalashtirilgan» holati va `can_cancel` bo'lsa «Bekor qilish» tugmasi.

### 2026-10-26 — Moliya tarixi: «Barchasi / Kirim / Chiqim» tab sonlari — `GET /finance/history` `data.counts` (GaBIPi3Z, 2-band)

Deploy: finance-service (+ api-gateway — faqat Swagger). Migratsiya yo'q. `openapi.json` yangilandi.

- [2026-10-26] ✏️ [finance] — `GET /finance/history` javobiga `data.counts: { all, income, expense }` qo'shildi:
  AYNI filtrlar va rol doirasi (kassa / kassa turi / manba / sana / foydalanuvchi), faqat `operation_type` siz —
  qaysi tab tanlanganidan qat'i nazar bir xil. `all = income + expense`. `items` va `pagination` o'zgarmagan
  (`pagination.total` — joriy tabli ro'yxat jami). Bo'sh natijada `counts` — nol.
- 🔧 FE: /payments «Barchasi/Kirim/Chiqim» va cash-detail tab sonlari ← `data.counts`.

### 2026-10-26 — Chek uchun backend: operator/market telefonlari Swagger'da, paket va pochta cheki maydonlari (1mOjtOVC)

Deploy: api-gateway (faqat Swagger) + logistics-service (`GET /post/:id` ga `courier`). Migratsiya yo'q.
`openapi.json` yangilandi.

- [2026-10-26] 🟢 [gateway] — `GET /orders` qatorlari va `GET /orders/:id` da `operator_phone`,
  `secondary_operator_phone`, `market { id, name, phone_number }` ALLAQACHON qaytadi (buyurtmani ko'ra oladigan har
  rolga, rol proyeksiyasi ularni olib tashlamaydi) — endi Swagger'da: `OrderReceiptFieldsDto` /
  `OrderListReceiptPageDto` (qisman sxema — faqat chek maydonlari; boshqa maydonlar o'zgarmagan).
- 🟢 [gateway] — `GET /transfer-batches/:id` (`TransferBatchDetailDto`) paket cheki maydonlari hujjatlashtirildi:
  `qr_code_token` (`BTB-`/`BTR-`), `source_branch`/`destination_branch` `{id,name}`, `direction`, `status`,
  `order_count`, `total_price` (logistda yo'q), `driver_name`, `driver_phone`, `vehicle_plate` (jo'natishda yoziladi,
  undan oldin `null`), `createdAt`, `sent_at`, `received_at`. Javob o'zgarmagan.
- 🆕 [logistics] — `GET /post/:id`: javobga `courier: { id, name, phone_number } | null` qo'shildi (pochta chekidagi
  haydovchi = pochta kuryeri; kuryersiz/filial pochtasi yoki identity javob bermasa — `null`). Pochtada avtomobil
  raqami maydoni yo'q (ma'lumot manbai yo'q).
- 🟢 `POST /printer/thermal-pdf`, `POST /printer/receipt` — o'zgarmagan (o'chirish yoki yangi dizaynga moslash —
  ega qarori; FE ularni chaqirmaydi, faqat `miscCoverage.ts` da ishlatilmagan hook bor).
- 🔧 FE: `ApiOrder` turiga `operator_phone`, `secondary_operator_phone`, `market.phone_number`; paket/pochta cheki
  shu maydonlardan.

### 2026-10-26 — Hududlar: `GET /region/my/district-stats` filial / kuryer kesimida (aLx7Di99)

Deploy: faqat logistics-service (+ api-gateway — faqat Swagger tavsifi). Migratsiya yo'q. `openapi.json` yangilandi.

- [2026-10-26] ✏️ [logistics] — `GET /region/my/district-stats` raqamlari endi butun viloyat emas, so'rovchining o'z
  kesimi (GET /orders doirasi bilan bir xil): **kuryer** — `courier_id` yoki `holder_courier_id` = o'zi;
  **menejer** — o'z filiali (`branch_id` / `holder_branch_id` / `home_branch_id`). Viloyat — avvalgidek tokendan.
  `summary` va `districts[]` maydonlari o'zgarmagan (faqat qiymatlar kesimli).
- 🆕 `data.scope`: `{ type: "courier", courier_id }` yoki `{ type: "branch", branch_id, branch_name }` — sarlavhada
  filial nomi / «sizga tegishli» ni qaytarish uchun. Filiali aniqlanmagan menejer — 200 va bo'sh holat
  (`region: null, summary: null, districts: []`, xabar «Sizga filial biriktirilmagan»).
- 🔧 FE: /regions sarlavhasidagi filial / «sizga tegishli» da'vosini `data.scope` bo'yicha qaytarish.

### 2026-10-26 — Buyurtmalar: holat tablari sonlari + «Qabul va yaratish» badge'i — `GET /orders/status-counts` (GaBIPi3Z)

Deploy: api-gateway + order-service (yangi RMQ `order.status_counts`; ikkalasi birga). Migratsiya yo'q.
`openapi.json` yangilandi.

- [2026-10-26] 🆕 [gateway, order] — `GET /orders/status-counts` — bitta so'rov, javob `successRes` konvertida:
  `data: { all, new, received, on_the_road, waiting, sold, paid, cancelled, new_incoming, by_status, search_truncated }`.
  - Filtrlar va rol doirasi **GET /orders bilan aynan bir xil** (`market_id`, `customer_id`, `search`, `start_day`,
    `end_day`, `courier`, `region_id`, `district_id`, `branch_id`, `courier_id`, `where_deliver`, `source`,
    `fulfillment_source`, `cancelled_inventory`, `cancel_stage`). `status`/`page`/`limit`/`sort_*` e'tiborsiz — har
    tab o'z holati. Market/operator — o'z marketi (boshqa `market_id` — 400), filial xodimi — tokendagi filial,
    kuryer — o'zi, logist — faqat o'z viloyatlari (begona `region_id` — 400; viloyatsiz — hammasi 0), ruxsatsiz
    rol — 403. Pul maydonlari yo'q.
  - `all` — GET /orders `total` (holatsiz); `paid` = `paid` + `partly_paid`; `cancelled` = `cancelled` +
    `cancelled (sent)` (FE `ORDER_STATUS_TABS` bilan bir xil). Filial xodimi / HQ registratori / kuryerda
    `cancelled` — o'sha rolning «Bekor qilingan» tabi ro'yxatining `total`i (inventar / kuryer bekor tabi), ya'ni
    `GET /orders?status=cancelled,cancelled (sent)` bilan bir xil son.
  - `new_incoming` — «Qabul va yaratish» badge'i: qabul qilinmagan (partiyasiz) NEW buyurtmalar,
    `GET /orders/markets/new` doirasida (filial xodimi — o'z filiali; SA/admin — filial yaratganlaridan tashqari
    hammasi; market — o'ziniki). Ro'yxat filtrlariga bog'liq EMAS. `null` — bu bo'lim yo'q rollarda (operator,
    kuryer, logist, mijoz).
  - `by_status` — har holat bo'yicha xom son (masalan `waiting_customer`).
- 🔧 FE: `/orders` Tabs `items[].count` ← `data[tab.id]`; yon menyu / BottomNav «Qabul va yaratish» ←
  `data.new_incoming` (filtrsiz chaqiriladi).

### 2026-10-26 — Buyurtma yaratish: tumansiz inline mijoz — bitta o'zbekcha xabar (IR2OHIiN)

Deploy: faqat api-gateway (DTO validatsiyasi). Migratsiya yo'q. `openapi.json` o'zgarmagan.

- [2026-10-26] ✏️ [gateway] — `POST /orders` / `POST /orders/external`: inline `customer` obyektida
  `district_id` yo'q / bo'sh / `null` bo'lsa 400 xabari endi faqat **«Buyurtma uchun tuman tanlanmagan»** (ilgari:
  «customer.district_id must be a string. customer.district_id should not be empty. Buyurtma uchun tuman
  tanlanmagan»). Qoida o'zgarmagan — inline mijozga tuman baribir majburiy (buyurtmada `district_id` bo'lsa ham).
  Boshqa xabarlar (`customer.district_id must be a string` — son yuborilsa, `items.0.quantity kamida 1 bo‘lishi
  kerak`, `customer.name ...`) o'zgarmagan.

### 2026-10-26 — Buyurtmadagi `customer` — faqat mijoz ko'rinishi (vf4513Zn, ma'lumot sizishi)

Deploy: faqat api-gateway. Migratsiya yo'q.

- [2026-10-26] ⚠️ [gateway/order] — cheklangan rollarda (kuryer, market, market operatori, logist va ro'yxatda
  yo'q / fail-closed rollar) buyurtma javobidagi **`customer`** obyekti endi identity'ning to'liq foydalanuvchi
  yozuvi EMAS (ilgari `salary`, `payment_day`, `tariff_*`, `commission_*`, `compensation_mode`,
  `ai_price_per_order`, `username`, `telegram_username`, `settings`... kelardi), faqat: `id`, `name`,
  `phone_number`, `extra_number`, `address`, `district_id`, `region_id`, `district`, `region`, `status`.
  Qamrov — rol proyeksiyasi o'tadigan barcha javoblar: `GET /orders`, `GET /orders/:id`, kuryer ro'yxatlari, QR /
  skan, pochta/paket, **`GET /finance/history/:id` ning `data.order`** (u `GET /orders/:id` bilan AYNI proyeksiyadan
  o'tadi). FE faqat shu maydonlarni o'qiydi — o'zgarish shart emas.
- [2026-10-26] 🟢 [gateway/order] — `order.market` qoidalari o'zgarmagan (kuryerga market tarifi yo'q; market va
  menejer — mavjud qoida). Superadmin/admin/menejer/filial/registrator — to'liq ko'rinish, o'zgarmagan.

### 2026-10-25 (tun) — Buyurtma yaratish: mavjud mijoz kartasi jimgina yozilmaydi, `update_customer_card` (txmkXVBa)

Deploy: api-gateway (DTO + `createOrderInternal`), identity-service (`identity.customer.create` `update_existing`,
yangi `identity.customer.update`), order-service (`orders.extra_number`). **Migratsiya bor:**
`1716000000157-OrderExtraNumber` (`order_schema.orders.extra_number` varchar(32) NULL, backfill yo'q). Deploy tartibi:
migratsiya → identity-service + order-service → api-gateway. Ega qarori 2026-10-19 (create-step2 S5).

- [2026-10-25] ✏️ [gateway] — `POST /orders` va `POST /orders/ai-confirm` (har buyurtmada) yangi ixtiyoriy
  **`update_customer_card: boolean`** (sukut `false`):
  - `false` / berilmasa — «Faqat shu buyurtmada»: mijoz kartasi **o'zgarmaydi** (endi telefon yo'lida — `customer`
    obyekti bilan — ham identity mavjud kartani jimgina yozmaydi). Formadagi manzil, tuman va qo'shimcha raqam
    buyurtmaning o'z ustunlariga yoziladi: `address` (yuqori darajada bo'lmasa `customer.address`), `district_id`,
    yangi **`extra_number`** (`customer.extra_number`).
  - `true` — «Kartani ham yangilash»: buyurtma yaratilgach karta `customer` obyektidagi berilgan va farq qiladigan
    maydonlar (`name`, `district_id`, `address`, `extra_number`) bilan yangilanadi — `customer_id` yo'lida ham
    (shuning uchun `customer` obyektini ham yuboring). Bo'sh qiymat eski qiymatni o'chirmaydi.
- [2026-10-25] ⚠️ [gateway] — ruxsat: **market va market operatori** o'z marketida buyurtmasi **bo'lmagan** mijoz
  kartasini yangilay olmaydi → 403 «Mijoz kartasini yangilab bo'lmaydi: bu mijozning sizning marketingizda buyurtmasi
  yo'q (karta boshqa marketlar bilan umumiy). «Faqat shu buyurtmada» ni tanlang» — **buyurtma yaratilmaydi**.
  Admin, registrator, menejer, filial — cheklovsiz. Yangi mijoz (telefon bazada yo'q) — karta formadan yaratiladi,
  403 yo'q.
- [2026-10-25] ✏️ [gateway] — `POST /orders` javobida (envelope yuqori darajasida) **`customer_card_updated: boolean`**
  va **`customer_card_changed_fields: string[]`** (masalan `["address","extra_number"]`) — natija toast'i uchun.
  Karta yangilash buyurtmadan keyin bajariladi; u muvaffaqiyatsiz bo'lsa buyurtma baribir yaratilgan,
  `customer_card_updated: false`.
- [2026-10-25] 🟢 [identity] — karta yangilanishi activity log'ga yoziladi (`User`, `updated`): kim (aktyor), qaysi
  buyurtma orqali (`metadata.order_id`, `market_id`, `source: order_create`), maydon eski → yangi.
- [2026-10-25] 🟢 [order] — buyurtma javoblarida yangi `extra_number` (eski buyurtmalarda `null`).
- [2026-10-25] 🟢 — Telegram bot, `POST /orders/external`, hamkor (BeePost) va tashqi import **o'zgarmagan**: identity
  telefon bo'yicha topilgan kartani avvalgidek yangilaydi (j70YS4zJ); `update_customer_card` u yerda e'tiborsiz.
- 🔧 FE (hiqRNhkI): mavjud mijoz tanlanib maydonlari o'zgartirilsa «Mijoz kartasi ham yangilansinmi?» dialogi →
  «Kartani ham yangilash» = `update_customer_card: true`, «Faqat shu buyurtmada» = `false`; javobdagi
  `customer_card_changed_fields` bilan toast. ⚠️ Dialog chiqmaguncha formadagi o'zgarish kartaga yozilmaydi (faqat
  buyurtmaga) — avval telefon yo'lida jimgina yozilardi.

### 2026-10-25 (tun) — Mijoz taklifi: boshqa market mijozi barcha yaratuvchi rollarga, sonlar faqat shu market bo'yicha (WCuZzUCv)

Deploy: faqat api-gateway (`GET /customers/suggest`, `POST /orders` / `ai-confirm` `customer_id` doirasi). Migratsiya
yo'q. Ega qarori 2026-10-19 (create-step2 S3): mijoz kartasi marketlar orasida umumiy, buyurtmalar tarixi esa faqat
o'z marketiniki.

- [2026-10-25] ✏️ [gateway] — `GET /customers/suggest` (market, market operatori, registrator, menejer, filial):
  shu marketda buyurtmasi **bo'lmagan** mijoz ham qaytadi, lekin **faqat to'liq (9 raqamli) asosiy telefon aniq mos
  kelganda** (`+998 90 111 22 33`, `901112233`, `0901112233` — farqi yo'q). Qisman raqam (7–8 raqam) yoki faqat
  qo'shimcha raqam (`extra_number`) mos kelsa boshqa market mijozi **chiqmaydi** (RBAC-01: sanab chiqishga yo'l yo'q).
- [2026-10-25] ✏️ [gateway] — yangi maydon **`in_market: boolean | null`** — mijozning shu marketda buyurtmasi bormi
  (admin `market_id` siz — `null`). `in_market: false` qatorida: `orders_count: 0`, `new_orders_count: 0`,
  `has_new_orders: false`, `new_order_ids: []`, `last_order_at: null` — boshqa marketlar soni/ID/sanasi **hech
  qachon** qaytmaydi. Market va market operatori rolida bunday qatorda **`address` va `extra_number` = `null`**
  (ism, telefon, viloyat/tuman — bor); registrator/menejer/filial ko'radi.
- [2026-10-25] ✏️ [gateway] — `POST /orders` (va `ai-confirm`): admin bo'lmagan rol `customer_id` ni suggest bilan
  bir xil qoidada yuboradi — shu marketda buyurtmasi bor mijoz (avvalgidek), yoki boshqa market mijozi: **faqat
  `customer.phone_number` kartadagi telefonga to'liq mos kelsa** (FE allaqachon `customer` obyektini ham yuboradi).
  Mos kelmasa — `customer` obyekti bo'yicha avvalgi telefon yo'li; obyekt yo'q bo'lsa 403 «customer_id qabul
  qilinmadi: boshqa market mijozi uchun customer.phone_number mijoz telefoniga to'liq mos kelishi kerak …».
- [2026-10-25] 🟢 [gateway] — boshqa market mijozi ko'rsatilganda / qabul qilinganda gateway jurnaliga yoziladi
  (aktyor, market, mijoz id — telefonsiz). Global per-IP throttle (60/daqiqa) amal qiladi.
- 🔧 FE (hiqRNhkI): taklif ro'yxati sarlavhasi «Barcha mijozlar · buyurtmalar soni faqat sizda»; `in_market: false`
  (yoki `orders_count: 0`) qatorida «0 ta buyurtma · Sizda hali buyurtmasi yo'q»; `address`/`extra_number` `null`
  bo'lsa forma maydoni bo'sh qoladi (operator o'zi to'ldiradi).

### 2026-10-26 — Bekor holatlari BG5: bekor pochta qabulining manbasi va custody hodisasi (o10nrbkB)

Deploy: logistics-service (`receiveCanceledPost` jo'natuvchini uzatadi) va order-service (tracking + custody).
Tartib muhim emas: eski logistics bilan manba `null` bo'ladi (taxmin qilinmaydi), eski order-service yangi
maydonni e'tiborsiz qoldiradi. Migratsiya yo'q.

- [2026-10-26] ✏️ [order] — `cancelled_post_received` tracking: manba endi pochtaning HAQIQIY jo'natuvchisi
  (`post.courier_id` va uning filiali), jo'natishda maqsadga almashgan holder EMAS. `description`:
  «Andijon filiali … bekor qilingan pochtani kuryer Ali Valiyevdan qabul qildi» / «HQ bekor qilingan pochtani
  Andijon filiali …dan qabul qildi» (ilgari «HQ … HQdan», «Andijon … Andijondan»). `metadata` ga qo'shildi:
  `source_type` (`COURIER` | `BRANCH` | null), `source_user_id`, `source_user_role`, `source_courier_id`,
  `source_courier_name`, `received_by`; `source_branch_id` / `source_branch` — jo'natuvchining filiali
  (noma'lum bo'lsa `null`).
- [2026-10-26] ✏️ [order] — qabulda **custody hodisasi doim yoziladi** (vaqti = qabul vaqti, `changed_by` = qabul
  qilgan xodim, `from_*` = jo'natuvchi kuryer/filial, `to_*` = joriy holder). Ilgari holder o'zgarmagani uchun
  qabulda custody yozilmasdi. Holder, `last_handover_*` va pul hisobi o'zgarmagan.
- [2026-10-26] 🟢 — «Yo'lda» bosqichi avvalgidek `cancelled (sent)` holatidan (BG1 `return_stage=in_transit`);
  `CANCELLED_SENT` da holder maqsadda qolishi o'zgartirilmadi (filial kassasi/hisob-kitob shunga tayanadi).
- 🔧 FE: tarix jumlasida manba kerak bo'lsa `metadata.source_courier_name` / `metadata.source_branch` ni o'qing;
  custody tarixida qabul qatori («… kuryerdan … filialga o'tkazdi») endi bor.

### 2026-10-26 — Bekor holatlari BG4: `GET /orders?cancel_stage=` (LFNLeSpu)

Deploy: api-gateway (yangi query parametri + Swagger), order-service (faqat tip — filtr BG3 dan beri bor).
Migratsiya yo'q.

- [2026-10-26] ✏️ [gateway] — `GET /orders` va `GET /orders/export/excel`: ixtiyoriy **`cancel_stage`** —
  `courier,in_transit,branch,hq,market` dan bir yoki bir nechtasi (vergul bilan yoki parametr takrori, harf
  farqsiz, OR). Ta'rif qatordagi `return_stage` bilan AYNAN bir xil (filtr == badge): `courier` — bekor, kuryer
  qo'lida; `in_transit` — `cancelled (sent)`; `branch` — bekor, filial qo'lida (qabul qilingan); `hq` — bekor, HQ
  qo'lida; `market` — marketga topshirilgan (`returned_to_market`, ombor qaytishi emas). Boshqa filtrlar va rol
  doirasi bilan AND (market — o'z buyurtmalari, filial — o'z filiali, kuryer — o'zi, logist — o'z viloyatlari).
  Noma'lum qiymat → 400 `cancel_stage noto'g'ri: … (ruxsat: courier, in_transit, branch, hq, market)`.
- [2026-10-26] 🟢 [gateway] — `cancel_stage` berilsa `status=cancelled` dagi yashirin «bekor inventari» tab
  rejimi (filial: holder BRANCH + pochtasiz; kuryer: alohida bekor tab) **yoqilmaydi** — bosqich filtrining o'zi
  ishlaydi. `cancel_stage` siz xatti-harakat o'zgarmagan.
- 🔧 FE: bekor bosqichi tablari/filtri uchun `cancel_stage` ni yuboring (eksportga ham xuddi shu parametr).

### 2026-10-25 (tun) — Mahsulotlar: GET product* `sort_by`/`sort_dir`, rasmni o'chirish (`image: null`) (j4kTqiSQ)

Deploy: api-gateway, catalog-service. Migratsiya yo'q. Parametrsiz — eski xulq.

- [2026-10-25] ✏️ [gateway/catalog] — `GET /product`, `GET /product/market/:marketId`, `GET /product/my-products`:
  ixtiyoriy **`sort_by`** = `name` | `created_at` | `price` va **`sort_dir`** = `asc` | `desc` (sukut — `created_at
  desc`, ya'ni eski tartib). Boshqa qiymat — **400**. `price` bo'yicha narxsizlar oxirida; teng qiymatlarda `id` —
  sahifalar barqaror.
- [2026-10-25] ✏️ [gateway/catalog] — `PATCH /product/:id`: rasmni o'chirish — JSON **`image: null`** (yoki
  `image_url: null` / `''`); multipart'da (null yuborib bo'lmaydi) **`remove_image=true`** (yoki `image=null`,
  `image_url=''`). Natija: `image_url: null`. Yangi `image` fayl yuborilsa — fayl ustun. Fayl storage'dan
  o'chirilmaydi (faqat bog'lanish uziladi).
- 🟢 `PATCH /product/my/:id` mavjud emas (Pc4CAFdB — market mahsulotni tahrirlamaydi), shuning uchun faqat
  `PATCH /product/:id`.
- 🔧 FE: jadval saralashini serverga (`sort_by`/`sort_dir`), «×» — `image: null` / `remove_image=true` yuborish.

### 2026-10-25 (tun) — Market yangi/bekor ro'yxatlari: `search`, `start_day`/`end_day` (CU4zfcds)

Deploy: api-gateway, order-service. Migratsiya yo'q. Parametrlarsiz chaqiruv — eskisi bilan AYNI (rol doirasi
o'zgarmagan).

- [2026-10-25] ✏️ [gateway/order] — `GET /orders/markets/new` va `GET /orders/markets/cancelled`: ixtiyoriy
  **`search`** — market nomi (qism, katta-kichik harf farqsiz) yoki telefoni (kamida 3 raqam); **`start_day`** /
  **`end_day`** (`YYYY-MM-DD`) — buyurtma yaratilgan sanasi, Toshkent kuni (`GET /orders` bilan AYNI qoida;
  `end_day` kun oxirigacha). Sanalar guruhlashdan OLDIN qo'llanadi — `orders_count`/`total_price_sum` shu oraliq
  bo'yicha. Noto'g'ri sana — 400.
- [2026-10-25] ✏️ [gateway/order] — `GET /orders/markets/:marketId/new`: **`search`** — `GET /orders` bilan AYNI
  (mijoz ismi, asosiy/qo'shimcha telefoni, «EL-…» raqam; javobda `search_truncated`), **`start_day`/`end_day`** —
  yaratilgan sana.
- 🔧 FE: mijoz tomonidagi qidiruv / «bugun» filtrini olib tashlab, parametrlarni serverga yuborish.

### 2026-10-25 (tun) — Readiness `services[].error_kind`, AI `cap.warn_ratio` (Ifpimq2x)

Deploy: api-gateway, ai-service. Migratsiya yo'q. Faqat qo'shimcha maydonlar (breaking emas).

- [2026-10-25] ✏️ [gateway] — `GET /health/readiness`: `services[]` da yangi **`error_kind`** (faqat `status` ok
  bo'lmaganda): `timeout` (servis 1.5 s da javob bermadi) | `down` (RPC xatosi) | `reported` (servis o'zini
  `degraded`/`down` dedi) | `not_registered` (gateway'da mijoz yo'q). `error` matni o'zgarmagan.
- [2026-10-25] ✏️ [ai] — `GET /ai/status`: `cap.warn_ratio` (AI_CAP_WARN_RATIO, sukut 0.8) — `state = warn`
  aynan shu chegaradan; DB o'qilmasa (`state: unknown`) ham qaytadi.
- 🔧 FE (ixtiyoriy): OS sahifasida sababni `error_kind` bo'yicha, shift ogohlantirish chizig'ini `warn_ratio` dan.

### 2026-10-25 (tun) — SATO apply: boshqa viloyat/tumanning kodi berilmaydi, `districts.sato_code` qisman unique (SlMjauWC)

Deploy: logistics-service, api-gateway (faqat Swagger tavsifi). **Migratsiya bor: `1716000000160`** — qisman UNIQUE
indeks `UQ_DISTRICT_SATO_CODE_LIVE` (`sato_code` NOT NULL, bo'sh emas, `is_deleted = false`). Takroriy kod bo'lsa
migratsiya yiqilmaydi va ma'lumotga tegmaydi — indeks yaratilmaydi, WARNING loglanadi (2026-10-26 prod: 181 tuman,
takroriy 0).

- [2026-10-25] ✏️ [logistics] — `POST /logistics/district/sato-match/apply` (va `GET .../sato-match`): kod faqat
  tumanning **o'z viloyatidan** (viloyat SATO prefiksi bilan) olinadi — boshqa viloyatlar bo'yicha fallback olib
  tashlandi; boshqa (o'chirilmagan) tumanda bor kod berilmaydi; aniq nom substring'dan ustun, bitta kodga bir nechta
  tuman da'vo qilsa — hech biriga berilmaydi. O'chirilgan tumanlar o'qilmaydi.
- [2026-10-25] ✏️ [logistics] — apply javobida yangi **`skipped[]`**: `{id, name, sato_code, reason}`,
  `reason` = `code_taken` | `region_prefix_mismatch` | `not_found` (yozishdan oldingi qayta tekshiruv / unique
  poygasi). `unmatched[]` tumanlarda yangi **`reason`**: `region_not_found` | `not_found_in_region` | `code_taken`
  | `ambiguous`. Eski maydonlar o'zgarmagan.
- [2026-10-25] 🟢 [logistics] — tuman yaratish/kodini tahrirlashda takroriy kod poygasi (DB 23505) ham **409**
  «District sato_code already exists»; kodsiz yaratilgan tuman `sato_code: null` (ilgari `''`).
- 🔧 FE (ixtiyoriy): `SatoApplyDialog` natijasida `skipped` va `unmatched[].reason` ni ko'rsatish.

### 2026-10-25 — Buyurtma: mahsulotsiz va tumansiz buyurtma yaratilmaydi — barcha yo'llarda (IR2OHIiN)

Deploy: api-gateway (DTO/Swagger + `createOrderInternal`), order-service (yagona yaratish nuqtasi
`OrderLifecycleService.create` + `identity.customer.find_by_id` o'qishi). Migratsiya yo'q. Mavjud (eski)
mahsulotsiz/tumansiz buyurtmalarga tegilmaydi.

- [2026-10-25] ⚠️ [gateway] — `POST /orders` va `POST /orders/external`: **`items` majburiy** — kamida bitta qator,
  miqdori butun son ≥ 1 (berilmasa 1). Yo'q / `[]` / `null` → 400 **«Buyurtmada kamida bitta mahsulot bo‘lishi
  kerak»** (bitta xabar); miqdor 0 → 400 (`quantity kamida 1 bo‘lishi kerak`). `POST /orders/telegram/bot/create`
  — `order_item_info` bo'sh bo'lsa AYNI xabar.
- [2026-10-25] ⚠️ [gateway/order] — **tuman majburiy**: buyurtmaning `district_id` si, bo'lmasa inline mijozning
  `customer.district_id` si yoki mavjud mijozniki (`customer_id`) — u **buyurtmaga yoziladi** (ilgari bot va
  filial yo'lida buyurtmada `district_id` NULL qolardi), `region_id` berilmasa (yoki tuman mijozdan olinsa) —
  tumandan. Hech qayerda yo'q → 400 **«Buyurtma uchun tuman tanlanmagan»**. Mavjud mijozni identity o'qiy olmasa —
  503 «Mijoz tumanini aniqlab bo'lmadi — birozdan so'ng qayta urinib ko'ring».
- [2026-10-25] 🟢 [order] — AI `ai-confirm` (DTO allaqachon talab qilardi), Telegram bot, filial/registrator
  («Qabul va yaratish»), almashtirish (`replaced_order_id`), ombor manbasi — hammasi shu qoidadan o'tadi; 400
  matni ai-confirm natijasida `reason` (`code: create_failed`) bo'lib keladi.
- [2026-10-25] 🟢 [integration] — hamkor posilkasi (`POST /partner/shipments`, BeePost) va tashqi saytlar importi
  (`POST /orders/external/receive`) **o'zgarmagan** (alohida karta, Shodiyor).
- 🔧 FE (Elchi-Frontend `fe-1025-order-guard`): qo'lda yaratish formasi va AI kartalari mahsulotsiz/tumansiz
  yuborishni bloklaydi, sababini yonida yozadi va backend 400 matnini ko'rsatadi.

### 2026-10-25 (kech) — Logist: `sale_market_paid_max` va boshqa pul kalitlari chiqmaydi (4BftLLnc, ma'lumot sizishi)

Deploy: faqat api-gateway. Migratsiya yo'q.

- [2026-10-25] ⚠️ [gateway/order] — **LOGIST** (`GET /orders`, `GET /orders/:id`, `/tracking`, pochta/paket/qidiruv —
  logist proyeksiyasi o'tadigan barcha javoblar): prod testida WAITING buyurtmalarda **`sale_market_paid_max`**
  (sotish oynasi chegarasi = summa − market tarifi) chiqib qolgan edi — endi YO'Q. Pul naqshi kengaytirildi: nomida
  `paid`, `payment`, `cost`, `share`, `fee`, `debt`, `cashback`, `income`, `compensation`, `payable`/`receivable`,
  `leftover` va h.k. bo'lgan kalitlar ham olib tashlanadi (`payment_status`, `extra_cost_party`, kuzatuvdagi
  `already_paid_online`...). Naqsh endi `order.market` profili ICHIDA ham ishlaydi: `market.default_tariff`,
  `market.extra_cost_enabled`, `market.extra_cost_requires_approval`, `market.can_add_extra_cost` logistda yo'q.
  Ism, telefon, holat, viloyat/tuman, mahsulot nomi/soni, kuryer, `return_stage`/`cancel_return` — o'zgarmagan.
- [2026-10-25] ✏️ [gateway/order] — **`sale_market_paid_max` cheklangan rollarda ham yo'q** (mijoz, call-center
  operatori, investor, noma'lum rol) — u `to_be_paid` kabi market tarifini ochadi. 🟢 **Kuryer va market uchun
  o'zgarmagan**: kuryer sotish oynasi (SellModal, `readMarketPaidBase`) shu maydonga tayanadi; menejer/admin — to'liq.

### 2026-10-25 (kech) — Kassa tarixi: foydalanuvchi obyektlari faqat `{id, name, role, phone_number}` (vf4513Zn, ma'lumot sizishi)

Deploy: finance-service va api-gateway (ikkalasi ham — biri qolsa sizish shu yo'lda qoladi). Migratsiya yo'q.

- [2026-10-25] ⚠️ [finance/gateway] — **Kassa tarixidagi ichki foydalanuvchi obyektlari endi MINIMAL**: `source_user` /
  `sourceUser`, `created_by_user` / `createdByUser` va `cashbox.user` — faqat **`{ id, name, role, phone_number }`**
  (yoki `null`). Ilgari identity'ning TO'LIQ yozuvi edi: kuryer o'z kassasida («sotuvda marketga to'g'ridan-to'g'ri
  berildi» qatori) market'ning `tariff_home`/`tariff_center`, `default_tariff`, `salary`, `payment_day`,
  `commission_*`, `compensation_mode`, `ai_price_per_order` ini, market esa kuryerning tarifi/maoshini ko'rardi
  (prod tester topdi). Yo'llar: `GET /finance/cashbox/my-cashbox` (kuryer, market, menejer),
  `GET /finance/cashbox/main`, `GET /finance/cashbox/user/:id/main`, `GET /finance/cashbox/user/:user_id`,
  `GET /finance/history`, `GET /finance/history/:id`. `status`, `username`, `region`, tarif/maosh va h.k. KALITLARI
  YO'Q. 🟢 FE o'zgarishi shart emas: `getPaymentActorName` (`name`), tafsilot oynasidagi «Kimdan/Kimga» telefoni
  (`phone_number`), rol belgisi (`role`) va cashDetail (`cashbox.user.name` / `phone_number` / `role`) — hammasi bor.

### 2026-10-25 — Bekorlarni marketga topshirish: QR yonida 6 xonali kod (zkRab9M2, BG6; Trello vNcGDnNh 3-band)

Deploy: order-service (migratsiya `1716000000156`), api-gateway (DTO/Swagger). Eski QR oqimi o'zgarmagan — kod
qo'shimcha yo'l. Ega so'rovi: market ekranida QR yonida 6 xonali kod; xodim QR'ni skanerlaydi **yoki** kodni yozadi.

- [2026-10-25] ✏️ [gateway/order] — `POST /orders/markets/:marketId/cancelled/qr` (market) javobiga yangi maydonlar:
  **`pin`** (6 raqamli satr, masalan `"042917"` — boshidagi nol saqlanadi), **`pin_expires_at`** (= `qr_expires_at`,
  2 daqiqa), **`pin_max_attempts: 5`**. Bazada faqat xeshi. Yangi QR eski QR'ni ham, kodini ham yaroqsiz qiladi
  (bitta market — bitta faol sessiya). Qo'shimcha (additive) — eski FE buzilmaydi.
- [2026-10-25] ✏️ [gateway/order] — `POST /scan/market-cancelled` endi ikki shaklni qabul qiladi:
  `{ qr_token }` (avvalgidek) **yoki** `{ market_id, pin }` (`market_id` — raqam satri, `pin` — `^\d{6}$`). Ikkalasi
  birga — 400. Rollar avvalgidek (superadmin/admin — HQ, menejer/registrator — o'z filiali). Javob ikkalasida bir xil:
  `{ type: 'market_cancelled_handover', data: { market_id, authorized: true, authorization_token: 'MHA-…',
  authorized_at, expires_at, remaining_seconds: 300, method: 'qr' | 'pin' } }` — `method` yangi (QR yo'lida `qr`).
  Keyingi qadam o'zgarmagan: `authorization_token` bilan `POST /orders/markets/:id/cancelled/handover` yoki
  `mark-returned-to-market`.
- [2026-10-25] ✏️ [order] — kod xatolari: 400 + `data.reason` (gateway konverti `data`):
  - `market_cancelled_pin_invalid` — kod noto'g'ri; `data.details: { remaining_attempts, max_attempts: 5 }`
    (matn: «Kod noto‘g‘ri — yana N ta urinish qoldi»);
  - `market_cancelled_pin_blocked` — 5 marta xato: sessiya **QR bilan ham** ochilmaydi, market yangi QR chiqarsin
    (`remaining_attempts: 0`). Bloklangan sessiyaning QR skani ham shu sabab bilan 400;
  - `market_cancelled_pin_expired` — kod (QR) muddati tugagan; urinish sanalmaydi;
  - `market_cancelled_pin_not_found` — marketda faol (skanerlanmagan) QR yo'q yoki eski kodsiz QR.
- [2026-10-25] 🟢 [order] — kod bilan ochilgan ruxsatda topshirish usuli **`pin`**: `orders.market_handover_method`
  (`cancel_return.handover_method`) va tracking `metadata.method = 'pin'` (`action` — `returned_to_market`, QR bilan
  bir xil). Kod sessiyasida qo'lda tasdiqlangan posilka — avvalgidek `manual`. FE `cancelReturnStage.ts` dagi «Parol
  orqali» yorlig'i shu qiymatni o'qiydi.
- 🔧 FE (Elchi-Frontend `feat/handover-pin-ui`): market QR oynasida kod; xodim sahifasida «Market QR kerak» holatida
  «Kod bilan tasdiqlash» oynasi.

### 2026-10-25 — Yetkazish narxi: hajm qaysi kg dan boshlab hisobga olinadi (AQ9lkgVB)

Deploy: logistics-service (migratsiya `1716000000154`), api-gateway (DTO/Swagger). Migratsiyadan keyin chegara
**0** — narx hozirgidek; ega aytgan chegara (hozir 3 kg) ops vositalaridan yoziladi.

- [2026-10-25] ✏️ [gateway/logistics] — `GET /delivery/pricing-settings` (va `.../history` versiyalari, `PATCH`
  javobi) da yangi maydon **`volumetric_from_kg: number`** (kg, 3 kasr, sukut `0`). `PATCH /delivery/pricing-settings`
  tanasida ixtiyoriy `volumetric_from_kg` — `0..1000`, ko'pi bilan 3 kasr (xato matnlari: «volumetric_from_kg 0 dan
  kichik bo'lmasligi kerak», «… 1000 dan oshmasligi kerak», «… — ko'pi bilan 3 kasrli son (kg)»). O'zgartirish — yangi
  versiya + jurnal (`logistics.delivery_pricing_settings_updated`, eski/yangi qiymatda ham bor); rollar o'zgarmagan
  (superadmin, admin).
- [2026-10-25] ✏️ [logistics] — **Qoida:** hajmli vazn (Σ U×K×B ÷ 5000, faqat `volumetric_enabled` va o'lchamli
  elementlar, butun jo'natma yig'indisi) `volumetric_from_kg` dan **kichik** bo'lsa — hajm hisobga olinmaydi (hisob
  vazni = haqiqiy og'irlik, `basis: 'weight'`); **katta yoki teng** bo'lsa — hozirgidek katta(haqiqiy, hajmli).
  0,1 kg qadam, minimum, birinchi kg, kg narxi, express va pickup o'zgarmagan. Misol (chegara 3): 20×20×20 sm, 0,5 kg →
  hajmli 1,6 < 3 → hisob 0,5 kg; 50×35×20, 0,8 kg → hajmli 7,0 → hisob 7,0 kg; aynan 3,0 — hajm qo'llanadi.
- [2026-10-25] ✏️ [gateway/logistics] — `POST /delivery/quote` va `POST /delivery/quote/by-tariff` natijasida yangi
  maydonlar: **`volumetricFromKg`** (qo'llangan chegara, kg) va **`volumetricApplied: boolean`** (hajm hisobga
  olindimi). `volumetricKg` — doim hisoblangan hajmli vazn (chegaradan qat'i nazar), `basis` — hisob vazni qaysi
  biridan. Qo'shimcha (additive) — eski FE buzilmaydi.
- [2026-10-25] 🟢 [catalog] — ombor ro'yxatlaridagi «Hisob vazni» (`product.chargeable_weight_kg` /
  `chargeable_basis`) **o'zgarmagan** — chegarasiz, max(og'irlik, U×K×B/5000) bitta dona uchun. Chegara butun
  jo'natma yig'indisiga qo'llanadi (2 × 1,6 kg = 3,2 kg — chegara 3 da hajm bo'yicha), bitta dona ko'rinishi uni
  to'g'ri ko'rsata olmaydi. Hajm qo'llandimi — faqat quote'dagi `volumetricApplied` dan.
- 🟢 FE tayyor (Elchi-Frontend `feat/volumetric-from-kg-ops`): Ops vositalari → «Yetkazish narxi» (`/ops?tab=delivery-pricing`) va Hududlar → «Yetkazish tariflari» → «Hisob qoidalari» da «Hajm bo'yicha hisoblash
  chegarasi» (kg, 0 — har doim) + tarixda; kalkulyator, mahsulot formasi va ro'yxatdagi «Hisob vazni» chegarani
  hisobga oladi (`volumetricApplied: false` — «Chegara … kg dan kichik — narx og'irlik bo'yicha»).

### 2026-10-26 — Markaziy ombor: HQ'da ombor ochish (Pa1KaXmj, BE-1)

Deploy: catalog-service, api-gateway. Migratsiya yo'q (`warehouses` jadvalida filial turi saqlanmaydi). Buyurtma
oqimi o'zgarmaydi: `resolve-source` / `availability` / band / chiqim / qaytish — avvalgidek, Markaziy ombor buyurtma
manbasi nomzodi EMAS (keyingi bosqich). UI atamasi — «Markaziy ombor» (ru «Центральный склад», en «Central
warehouse»); «HQ ombori» iborasi ishlatilmaydi (u bekor posilka qaytishi uchun band).

- [2026-10-26] ✏️ [catalog] — **`POST /warehouses` HQ filialini qabul qiladi.** Ombor ochish mumkin: faol REGIONAL,
  HYBRID yoki HQ (tizimda HQ bitta — Markaziy ombor ham ko'pi bilan bitta, ikkinchisi — 409 «Bu filialda ombor
  allaqachon ochilgan»). PICKUP va nofaol filial — 400 «Ombor faqat faol filialda (HQ, REGIONAL yoki HYBRID) ochiladi
  — topshirish punktida ombor yo'q» (avvalgi matn «…viloyat filialida (REGIONAL yoki HYBRID)…» edi).
  - HQ'da `manager_user_id` berilsa — 400 «Markaziy omborga mas'ul menejer biriktirilmaydi»; berilmasa (yoki `null`)
    — `manager_user_id: null` (avtomatik «birinchi faol menejer» HQ'da ishlamaydi).
  - Nom berilmasa — «Markaziy ombor» (boshqalarda — «<filial> ombori», o'zgarmagan).
  - `PATCH /warehouses/:id` Markaziy omborda ham shu qoida: aniq `manager_user_id` — 400, `null` — `null` qoladi.
  - 🔧 FE: HQ tanlansa «Mas'ul xodim» maydonini yashiring va `manager_user_id` yubormang.
- [2026-10-26] 🆕 [gateway/branch] — **`GET /branches/hq`** (SUPERADMIN, ADMIN; boshqa rol — 403) → 200
  `{ statusCode, message, data: { id, name, code, type, status, address, region_id, region: { id, name } | null } }`
  — pul/maosh maydonlarisiz (`ownership`, `per_order_share`, menejer yo'q). HQ topilmasa — 404 «HQ filial
  topilmadi». `region` best-effort (hudud olinmasa `null`, javob baribir 200). 🟢 FE o'ramli va o'ramsiz (`data`
  siz) javobni ham o'qisin.
  - ⚠️ **Eski backend** (BE-1 hali deploy qilinmagan muhit — FE oldin chiqsa): bu route yo'q, so'rov
    `GET /branches/:id` ga tushadi va `ParseBigintIdPipe` **400** qaytaradi («id musbat butun son bo'lishi kerak,
    keldi: hq»), 404 emas.
  - 🔧 FE: `GET /branches/hq` ning **400 va 404** javobini «Markaziy ombor ochib bo'lmaydi» deb qabul qiling —
    xato ko'rsatmang, oyna faqat `dispatch-destinations` bilan ishlashda davom etsin. Boshqa xato (5xx, tarmoq) ham
    oynani to'smasin (HQ qatori shunchaki chiqmaydi).
- [2026-10-26] ✏️ [catalog] — **Yangi maydon `kind: "REGIONAL" | "HQ"`** (`HQ` — Markaziy ombor, filialdan
  hisoblanadi): `GET /warehouses` qatorlari, `GET /warehouses/:id`, `POST /warehouses`, `PATCH /warehouses/:id`,
  pause/resume javoblari, `GET /market/warehouse-stock` → `warehouses[]` (jadval ustunlari), `resolve-source` va
  `availability` javobidagi `warehouse` obyekti (u yerda hozircha doim `REGIONAL`), ichki
  `catalog.warehouse.find_by_ids`. Faqat qo'shimcha maydon — eski FE buzilmaydi. `branch.type` endi `HQ` ham bo'lishi
  mumkin. Markaziy omborda HQ'ning `region_id` si bo'lmasa `region: null` — ro'yxatning viloyat filtri uni chiqarib
  qo'yadi (kutilgan xulq).
- [2026-10-26] 🟢 [catalog] — Kirim (`stock-in`), inventarizatsiya, chegara, pauza/qayta yoqish, qoldiq va harakatlar —
  Markaziy omborda o'zgarishsiz ishlaydi (SUPERADMIN/ADMIN). Market qoldig'ida Markaziy ombor alohida ustun va
  `total_available` ga qo'shiladi (FAOL bo'lsa).
- [2026-10-26] 🔧 FE — «Ombor ochish» oynasidagi **filial ro'yxati**: `GET /branches/hq` (birinchi o'rinda, «Markaziy
  ombor») + `GET /branches/dispatch-destinations` (viloyat filiallari, o'zgarmagan — u pochta manzillari uchun, HQ'siz)
  minus `GET /warehouses` dagi `branch_id`lar. `GET /branches/hq` 400/404 (eski backend / HQ yo'q) yoki xato bersa —
  faqat `dispatch-destinations`. Ombor turi belgisi — `kind` (yoki `branch.type === "HQ"`).

### 2026-10-25 — Rollar: mahsulot faqat xodimda (Pc4CAFdB), market operatorini nofaol/faol qilish (mFkrqvMi), operator yaratishda komissiya (B3ZtzCCx), SA/admin kuryerni filialga (perqZ3oM)

Deploy: api-gateway, identity-service (catalog-service — faqat izoh, branch-service — faqat spec; qayta deploy
shart emas). Migratsiya yo'q.

- [2026-10-25] ✏️ [gateway/identity] — **`POST /couriers` — SA/admin HQ bo'lmagan filialga** (perqZ3oM, FY-6):
  superadmin/admin `branch_id` yuborsa — kuryer o'sha **FAOL HQ / REGIONAL / HYBRID** filialda yaratiladi (viloyat
  — filialdan, `branch_users` ga COURIER bo'lib biriktiriladi; pul zanjiri menejer yaratgan kuryer bilan bir xil:
  kuryer → filial → HQ). `branch_id` yuborilmasa — avvalgidek HQ. Noma'lum / o'chirilgan, nofaol, PICKUP, viloyatsiz
  (HQ bo'lmagan) filial yoki raqam bo'lmagan id — **400**, kuryer yaratilmaydi (ilgari SA/admin uchun har qanday
  HQ'dan boshqa filial 400 edi). Menejer o'zgarmagan — faqat o'z filiali (boshqasi 400). 🔧 FE (FY-6): SA/admin
  kuryer yaratish formasida filial tanlovi (`GET /branches` dan faol HQ/REGIONAL/HYBRID) → `branch_id`.

- [2026-10-25] 🆕 [gateway/identity] — **`PATCH /market-operators/:id/status`** (mFkrqvMi, ega qarori MO-S4):
  tana `{ "status": "inactive" | "active" }` (boshqa qiymat / ortiqcha maydon — 400). Faqat MARKET, faqat o'z
  operatori (begona / o'chirilgan — 404; boshqa rol — 403). `inactive` — operatorning barcha sessiyalari yopiladi
  (qurilma keyingi refresh'da chiqariladi), login va Telegram bot uni rad etadi; `active` — qayta faol (market o'zi
  bloklangan bo'lsa 403). Buyurtmalar, komissiya, daromad tarixi o'zgarmaydi. Holat o'zgarmasa ham 200. Javob —
  `{ statusCode, message, data: MarketOperator }` (`data.status`). Jurnal: `status_change`, muallif — market.
  `GET /market-operators` har qatorda `status` qaytaradi va `?status=active|inactive` filtrini qabul qiladi
  (avvaldan). 🔧 FE (i76gGjyq): `operators-deactivate-dialog` / `operators-activate-dialog` shu endpointni
  chaqiradi, ro'yxatdagi «Faol/Nofaol» belgisi `status` dan.
- [2026-10-25] ✏️ [gateway/identity] — **`POST /market-operators` — ixtiyoriy komissiya** (B3ZtzCCx, MO-S5):
  tanaga QO'SHIMCHA `commission_type` (`percent` | `fixed`) va `commission_value` (son) — ikkalasi BIRGA (faqat
  bittasi — 400); ikkalasi yo'q yoki `null` — avvalgidek komissiyasiz. Cheklovlar `PATCH :id/commission` bilan AYNI:
  percent 0..100, fixed 0..1 000 000 so'm, ko'pi bilan 2 kasr. Operator va komissiya BITTA yozuvda (atomik) —
  noto'g'ri komissiyada operator YARATILMAYDI (400). Javob (`data`) va `GET /market-operators` da
  `commission_type`/`commission_value`; jurnal (`created`) da ham komissiya. Eski tana (komissiyasiz) o'zgarishsiz
  ishlaydi. 🔧 FE (KUHGR1Iq / i76gGjyq): «Operator qo'shish» oynasidagi «Komissiya» maydonini POST tanasiga qo'shib,
  ikkinchi `PATCH :id/commission` so'rovini va «Operator qo'shildi, komissiya saqlanmadi» tarmog'ini olib tashlash
  mumkin.

- [2026-10-25] ⚠️ [gateway/catalog] — **Mahsulot yaratish/o'chirish faqat xodim** (Pc4CAFdB, ega qarori
  2026-10-15): `POST /product` va `DELETE /product/:id` — superadmin, admin, registrator, menejer. **Market va
  market operatori — 403** (ilgari POST market/operatorga, DELETE marketga ochiq edi). `POST /product` da
  `market_id` endi HAR DOIM majburiy (OpenAPI `required`); yuborilmasa yoki bo'sh bo'lsa — 400. `PATCH /product/:id`
  o'zgarmagan (xodim).
- [2026-10-25] ⚠️ [gateway/catalog] — **`PATCH /product/my/:id` olib tashlandi** (404). Market va operator
  mahsulotni tahrirlamaydi. Ro'yxat o'zgarmagan: market — `GET /product` (o'ziniki), `GET /product/my-products`,
  `GET /product/:id`; operator — `my-products`, `GET /product/:id`. Buyurtma yaratish rollari tegilmagan.
  🟢 FE: 1PtA5L1y allaqachon bajarilgan (`canCreateProducts` = superadmin/admin/registrator/manager,
  `UPDATE_MY` endpointi ishlatilmaydi) — o'zgarish shart emas.

### 2026-10-25 — Kassa: my-cashbox tarixida kontragent (`source_user`) va kassa egasi (`cashbox.user`) (vf4513Zn)

Deploy: faqat finance-service. Migratsiya yo'q. Endpoint/kontrakt kalitlari olib tashlanmagan — faqat QO'SHIMCHA maydonlar.

- [2026-10-25] ✏️ [finance/cashbox] — **`GET /finance/cashbox/my-cashbox`** (kuryer, market, menejer), menejer
  **`GET /finance/cashbox/main`** va **`GET /finance/cashbox/user/:id/main`** javobida (`finance.cashbox.user_by_id`):
  - `data.cashboxHistory[]` qatorlariga `source_user` / `sourceUser` (faqat `courier_payment` va `market_payment`
    qatorlarida — kuryer yoki market; boshqa turlarda `null`) va `created_by_user` / `createdByUser`
    (`{id, name, role, phone_number}` yoki `null` — yuqoridagi «kech» tuzatishga qarang). Kuryer kassasida
    `payment_ack` avvalgidek;
  - `data.cashbox.user` — kassa EGASI: kuryer/market kassasida `{id, name, role, phone_number}`, filial (`branch`) va asosiy
    (`main`) kassada har doim `null` (filial id si odam emas — CODE-08).
  🔧 FE (my-cashbox, M4): menejer filial kassasidagi «Kuryerdan filialga o'tkazma» qatorida kuryer ismi —
  `row.source_user?.name`; kassa egasi nomi profil o'rniga `data.cashbox.user?.name` (kuryer/market).

### 2026-10-25 — Moliya: market operatori o'z daromadini ko'radi — `finance/operators/me/*` (E6iEOAVs)

Deploy: faqat api-gateway (finance-service'dagi mavjud RMQ handler'lar qayta ishlatiladi). Migratsiya yo'q.

- [2026-10-25] 🆕 [finance/operators] — **`GET /finance/operators/me/balance`**, **`/me/earnings`**,
  **`/me/payments`** — faqat `market_operator` (boshqa rollar — 403). `operator_id` FAQAT JWT'dan; path/query'dagi id
  e'tiborsiz. Javob shakli admin variantlari (`operators/:operator_id/*`) bilan AYNAN bir xil:
  - `balance` → `data: { operator_id, earned, paid, balance }` (musbat balans — kompaniya operatorga qarzdor);
  - `earnings` → `data: { rows: [{ id, operator_id, order_id, market_id, amount, commission_type, commission_value,
    order_total_price, createdAt, … }], total, limit, offset }`;
  - `payments` → `data: { rows: [{ id, operator_id, market_id, paid_by_id, amount, note, createdAt, … }], total,
    limit, offset }`.
  `?limit=` (1–200, sukut 50) va `?offset=` (sukut 0); raqam bo'lmasa — sukut. Komissiyasi belgilanmagan operator —
  `0/0/0` va bo'sh `rows` (403 emas — maketdagi earnings-no-commission holati).
  🔧 FE (PrzQdHvm / KUHGR1Iq / 2DCQKd37 / i76gGjyq): market_operator «Daromadim» sahifasi shu uchta endpointdan
  (`endpoints.ts` da hozir faqat id'li URL'lar bor).
- [2026-10-25] 🟢 [finance/operators] — `operators/:operator_id/*` (superadmin/admin/menejer) o'zgarmagan; market
  operatori ularga 403 oladi.

### 2026-10-25 — Kassa smenasi: superadmin filial smenasini ko'radi, qulf matni, `all` rejimiga tayyorlik (32Sw3DfC)

Deploy: api-gateway, finance-service. Migratsiya yo'q. Prod ENV (`FINANCE_REQUIRE_OPEN_SHIFT=all`) — ALOHIDA ops
qadami, frontend smena oqimi (kfdfYDik) prod'ga chiqqandan va operatorlarga xabar berilgandan KEYIN.

- [2026-10-25] ✏️ [finance/shift] — **`GET /finance/shift/current?cashbox_user_id=`** (ixtiyoriy, faqat O'QISH):
  - superadmin/admin: `'0'` yoki yo'q — asosiy (MAIN) kassa (avvalgidek); filial ID si — shu filial smenasi,
    `required` (filial uchun faqat `all` rejimida `true`) va `last_closed`. Mavjud bo'lmagan filial — 404;
  - menejer: yo'q yoki o'z filiali — o'z filiali (avvalgidek); `'0'` — HQ asosiy kassa smenasining faqat HOLATI
    (`status_only: true`, `shift: { id, status, cashbox_user_id, opened_at, opened_by_name } | null`, pul
    maydonlari va `last_closed` YO'Q); boshqa filial — 403;
  - registrator: faqat `'0'` (boshqasi — 403). Raqam bo'lmagan qiymat — 400.
- [2026-10-25] ✏️ [finance/shift] — `shift/current` javobiga QO'SHIMCHA `data.can_open` (so'rovchi shu kassada smenani
  ocha oladimi) va `data.lock_message`. Superadmin/admin filial smenasini OCHMAYDI (`POST shift/open` doirasi har doim
  MAIN — o'zgarmagan): filial kassasida `can_open: false`, smena yo'q bo'lsa `lock_message` =
  «Filial menejeri smenani ochishi kerak»; boshqa hollarda `null`. 🔧 FE (kfdfYDik): `/payments/cash-detail/:id`
  (filial) sahifasi superadmin/admin uchun `shift/current?cashbox_user_id=<filial id>` so'rasin va smena yo'q bo'lsa
  «Smenani ochish» tugmasi o'rniga `lock_message` ni chizsin (hozir `useCashboxShift` faqat JWT doirasini o'qiydi).
  Filial → HQ o'tkazmasi IKKALA smenani talab qiladi (filial va MAIN) — sahifa ikkalasini ham ko'rsata oladi.
- [2026-10-25] 🟢 [finance/shift] — `FINANCE_REQUIRE_OPEN_SHIFT=all` yoqilganda (ega S4): MAIN va filial kassalarida
  smena ochilmaguncha qo'lda kirim/chiqim, kuryerdan qabul (HQ va filial), marketga to'lov, filial → HQ, karta
  o'tkazmasi/konvertatsiyasi 400 «Smena ochilmagan! … avval asosiy kassada / filial kassasida smenani oching».
  Sotuv/bekor qilish (order-service outbox) va kuryer/market kassalari darvozalanmaydi. Rad etilgan har amal
  finance-service logida `shift_gate_blocked code=SHIFT_REQUIRED|BRANCH_SHIFT_REQUIRED cashbox_type=…
  cashbox_user_id=… scope=…` (kuzatuv).

### 2026-10-25 — Kassa smenasi: `last_closed`, smena ro'yxati filtri/saralashi, xodim ismlari, sanalgan naqd majburiy (8OYPuz7J)

Deploy: api-gateway, finance-service. Migratsiya yo'q.

- [2026-10-25] ✏️ [finance/shift] — **`GET /finance/shift/current`** javobiga `data.last_closed` (QO'SHIMCHA kalit):
  shu kassaning (superadmin/admin — MAIN, menejer — o'z filiali) eng oxirgi YOPILGAN smenasi (`closed_at` DESC) —
  to'liq smena qatori (`id, opened_at, closed_at, opened_by, closed_by, opening_balance_*, total_income_*,
  total_expense_*, expected_balance_*, closing_balance_*, discrepancy_*, comment` …) yoki `null` (hali yopilmagan).
  🔧 FE (kfdfYDik): «Smena yopildi · Bugun, 18:00 · Yopgan xodim: … · Naqd ortiqchasi: … · Natija» bloki va
  ochish oynasidagi «Oxirgi smena … bilan yopilgan» endi sahifa qayta yuklangandan keyin ham `last_closed` dan
  chiziladi (`useCashboxShift.ts`, `ShiftResultDialog.tsx`, `OpenShiftDialog.tsx` izohlari).
- [2026-10-25] ✏️ [finance/shift] — smena qatorlarida (`shift/current` → `shift` va `last_closed`, `GET /finance/shift`
  → `items[]`) **`opened_by_name` / `closed_by_name`** (matn yoki `null` — identity'da topilmasa). Identity'ga bitta
  batch so'rov. 🔧 FE: har smena uchun `GET users/:id` endi shart emas.
- [2026-10-25] ✏️ [finance/shift] — **`GET /finance/shift`**: yangi query `cashbox_user_id` (`'0'` — asosiy MAIN kassa,
  aks holda filial ID si), `sort_by=opened_at|closed_at` (sukut `opened_at`), `sort_dir=asc|desc` (sukut `desc`).
  `closed_at` bo'yicha ochiq smenalar har doim oxirida. Noto'g'ri qiymat — 400. MAIN ning oxirgi yopilgan smenasi:
  `?cashbox_user_id=0&status=closed&sort_by=closed_at&limit=1`. 🔧 FE: MAIN smenasini 20 talik sahifadan klientda
  qidirish o'rniga shu filtrdan foydalaning.
- [2026-10-25] ✏️ [finance/shift] — **`GET /finance/shift` — MENEJER ham** (avval faqat superadmin/admin/registrator):
  doira JWT'dan majburlanadi (o'z filiali kassasi smenalari); boshqa `cashbox_user_id` (`0` yoki boshqa filial) —
  403 «Siz faqat o'z filialingiz kassasi smenalarini ko'ra olasiz»; filiali topilmagan menejer — 403.
- [2026-10-25] ⚠️ [finance/shift] — **`POST /finance/shift/close` — `closing_balance_cash` (sanalgan naqd) MAJBURIY**
  (ega S5). Yuborilmasa yoki `null` — 400 «Sanalgan naqd summani kiriting (closing_balance_cash majburiy)».
  `closing_balance_card` ixtiyoriy (yuborilmasa `discrepancy_card: null` — «Sanalmadi»). 🟢 FE yopish oynasi
  `closing_balance_cash` ni allaqachon yuboradi (`CloseShiftRequest`) — o'zgarish shart emas.

### 2026-10-25 — Logist kabineti: faqat o'z viloyatlari, faqat ko'rish, pulsiz (4BftLLnc, iOnGbEqi, Z3pUOxou, hGcR8kio, iFAkvaht)

Ega qarori 2026-10-19: LG-S1 — logist ko'radi, moliyaga aralashmaydi; LG-S3 — faqat o'ziga biriktirilgan viloyatlar
(`regions.logist_id`). Doira SERVERDA: logist so'rovdagi filtr bilan doirani kengaytira olmaydi.

Deploy: api-gateway, logistics-service, order-service (bir vaqtda; order-service gateway'dan OLDIN yoki birga —
eski order-service `region_ids` ni bilmaydi, gateway bu holatda ham begona qatorni olib tashlaydi). Migratsiya yo'q.

- [2026-10-25] ✏️ [gateway/order] — **`GET /orders` — LOGIST** (4BftLLnc): avval 403, endi o'z viloyatlaridagi
  buyurtmalar. `region_id` — faqat o'z viloyatlaridan biri (boshqasi — 400 «Bu viloyat sizga biriktirilmagan»);
  `market_id`, `status`, sana va boshqa filtrlar odatdagidek. Viloyat biriktirilmagan logist — 200 va bo'sh ro'yxat
  (`data: []`, maket: «Sizga hali viloyat biriktirilmagan»). Logistics javob bermasa — 503.
- [2026-10-25] ✏️ [gateway/order] — **`GET /orders/:id` va `GET /orders/:id/tracking` — LOGIST**: buyurtma o'z
  viloyatida bo'lsa 200, aks holda 403. Tracking `x-roles` ga `logist` qo'shildi.
- [2026-10-25] ⚠️ [gateway/order] — **Logist javobida pul YO'Q** (ro'yxat, detal, tracking): `total_price`,
  `sale_collectible_amount`, `paid_online_amount`, `extra_cost`, `to_be_paid`, `paid_amount`, barcha tarif/ulush
  maydonlari, `market.tariff_*`, `items[].price` va nomi narx/summa/tarif/tushum/maosh/balansga oid HAR QANDAY kalit
  olib tashlanadi (null emas — kalit yo'q). 🔧 FE (logist-orders-list / logist-orders-detail, bosh sahifa «So'nggi
  buyurtmalar»): «Summa» ustuni va «To'lov» kartasi logistda chizilmaydi; kalit yo'qligini «—» deb ko'rsating.
- [2026-10-25] 🟢 [order] — logist uchun yozish yo'li ochilmagan: sotish, bekor qilish, tahrir, Excel eksport,
  yaratish — avvalgidek 403.
- [2026-10-25] ⚠️ [logistics] — **`GET region/stats/all` va `GET region/stats/:id` — LOGIST** (iOnGbEqi; deploy:
  logistics-service + api-gateway): avval 14 viloyatning hammasi tushumi bilan qaytardi. Endi faqat logistga
  biriktirilgan viloyatlar (`logist_id = me`), `revenue` va `summary.totalRevenue` kalitlari YO'Q (stats/:id da
  `summary.totalRevenue`, `couriers[].totalRevenue`, `districts[].totalRevenue` ham yo'q). `activeCouriers`,
  `totalCouriers`, `totalOrders`, `deliveredOrders`, `cancelledOrders`, kuryer ismi/telefoni qoladi. Biriktirilmagan
  logist — `regions: []`; stats/:id da boshqa viloyat — 403. Admin/superadmin va filial xodimlari javobi o'zgarmagan.
  🟢 FE: `logistDashboard.ts` dagi `logist_id === me` klient filtri endi ortiqcha (zararsiz — qatorlarda
  `logist_id` = o'zi), olib tashlash ixtiyoriy; «Faol kuryerlar» KPI = `activeCouriers` yig'indisi.
- [2026-10-25] ✏️ [logistics] — **Pochtalar — LOGIST** (Z3pUOxou; deploy: logistics-service + api-gateway):
  `GET /post`, `GET /post/:id`, `GET /post/orders/:id` — `x-roles` ga `logist`. Faqat o'z viloyatlari pochtalari
  (`post.region_id`); `region_id` filtri — faqat o'z viloyati (boshqasi 400), boshqa viloyat pochtasi — 403,
  biriktirilmagan logist — bo'sh ro'yxat. Pulsiz: `post_total_price`, `amount_total` (ro'yxat yig'indisi; `orders_total`
  qoladi), `homeOrdersTotalPrice`/`centerOrdersTotalPrice`, buyurtma qatorlaridagi `total_price`/tariflar yo'q. GET
  hech narsa yozmaydi (filial o'tkazmasi pochtasining `branch_id` si logist ochganda ko'chirilmaydi).
- [2026-10-25] ✏️ [branch] — **Filial paketlari — LOGIST** (Z3pUOxou; deploy: api-gateway, branch-service,
  order-service): `GET /transfer-batches` va `GET /transfer-batches/:id` — `x-roles` ga `logist`. Faqat o'z viloyatlariga
  boruvchi paketlar (`target_region_id`); boshqa viloyat paketi — 403. `total_price`, `items[].snapshot_price` va
  `items[].order` dagi pul maydonlari yo'q. Manba/manzil filial filtrlari logistda ham toraytiradi.
- [2026-10-25] 🆕 [branch] — **`GET /transfer-batches?target_region_id=`** (N17, barcha rollar): maqsad viloyat
  filtri (toraytiradi; buzuq id — 400). Javob qatorida `target_region_id` va `region` avvaldan bor. Logist uchun —
  faqat o'z viloyatlaridan biri (boshqasi 400).
- [2026-10-25] ✏️ [identity] — **`GET /couriers` — LOGIST** (Z3pUOxou; deploy: api-gateway, identity-service):
  `x-roles` ga `logist`. Faqat `region_id` si o'z viloyatlaridan biri bo'lgan kuryerlar (qat'iy; super-kuryerning
  qo'shimcha viloyatlari hisobga olinmaydi); `region_id` filtri — faqat o'z viloyati (boshqasi 400); `branch_id`
  filtri logistda e'tiborsiz. Maosh va moliya maydonlari yo'q: `salary`, `payment_day`, `compensation_mode`,
  `commission_*`, `tariff_*`, kassa/balans. Ism, telefon, holat, `region` qoladi.
- [2026-10-25] ✏️ [search] — **`GET /search` — LOGIST** (hGcR8kio; deploy: api-gateway + search-service): avval
  logist faqat o'zi market/kuryer/mijoz bo'lgan buyurtmani topardi (amalda bo'sh). Endi: o'z viloyatlaridagi buyurtmalar,
  shu viloyatlarda buyurtmasi bor (yoki viloyati shu) mijozlar — ism va telefon bo'yicha (telefon formati
  normallashtiriladi, zfPNDCCr), o'z viloyatlari pochtalari va viloyat/tuman nomlari. Xodimlar (kuryer, menejer, market)
  va boshqa manbalar (katalog) chiqmaydi. Natija — `{id, source, type, sourceId, title}` (summa, telefon, metadata yo'q).
  Viloyat biriktirilmagan (yoki logistics javob bermagan) logist — faqat viloyat/tuman nomlari. 🔧 FE: header global
  qidiruvi natijasini logistda logist sahifalariga yo'naltirish (buyurtma → logist-orders-detail, LG-4).
- [2026-10-25] ✏️ [identity] — **`GET /markets` — LOGIST** (iFAkvaht, N16; deploy: faqat api-gateway): `x-roles` ga
  `logist`. Logist buyurtmalari «Market» filtri uchun — faqat `{id, name, status}` (kuryer bilan bir xil minimal
  ko'rinish; telefon, login, tariflar, kassa yo'q). 🔧 FE (LG-4): «Market» filtri `GET /markets?search=` dan,
  tanlangan market `GET /orders?market_id=` ga.
- [2026-10-25] 🟢 [logist] — yozish yo'llari (pochta jo'natish/qabul, skaner, paket yaratish/jo'natish/qabul/bekor,
  kuryer biriktirish/o'chirish) logistga ochilmagan — 403 (spec bilan qulflangan). 🔧 FE: logist-mails-list/detail,
  logist-batches-list, logist-couriers-list sahifalari (LG-5) — shu endpointlar.

### 2026-10-25 — AI idempotentlik qoldiqlari (Cp2v3ZJ7) va kampaniya yuklamasi (xHPdpj0W)

Deploy: faqat notification-service (bot matni). Migratsiya yo'q. API kontrakti o'zgarmagan.

- [2026-10-25] 🟢 [notification/bot] — Telegram'da tozalangan (>48 soat) yoki tanilmagan tugma bosilganda toast endi
  «⌛ Bu tugma eskirgan — endi ishlamaydi. Menyuni qayta oching: /start» (avval «Bu tugma endi ishlamaydi…»).
  AI preview kartasining eski tugmasi: 24–48 soatda «⏳ Bu ro'yxat eskirgan — matnni qayta yuboring.», yaratilgan /
  bekor qilingan karta — o'z holati matni; eski karta hech qachon boshqa kartaning mazmunini yaratmaydi (har tugma
  o'z qoralamasiga bog'langan). Frontend o'zgarishi shart emas.
- [2026-10-25] 🟢 [order/ai] — `POST /orders/ai-confirm` kontrakti o'zgarmagan. Ayni `draft_id` + `ai_item_index`
  ikki marta yuborilsa ikkinchisi `idempotent_replay: true` va narx (pul) qaydi bir marta. 🔧 FE (Cp2v3ZJ7 qolgan
  TC'lari, v2 AI paneli): har buyurtmaga `draft_id` + `ai_item_index` yuborish va `idempotent_replay: true` ni
  «Yaratildi (N)» ro'yxatida ko'rsatish (xato emas) — frontend ishi.
- [2026-10-25] 🟢 [notification/campaign] — kontrakt o'zgarmagan; kampaniya paytida bot polling va
  `GET /notifications/inbox` (p95 < 500 ms) uchun yuklama spec'i qo'shildi.

### 2026-10-25 — Skaner: paket QR qabul qiluvchi filialda, pochta QR `POST-…`, skan javoblarida mazmun (j8hdXE1o, X4RzXk1H, dwJX3NjT)

Deploy: api-gateway, branch-service, logistics-service (umumiy `libs/common` ga yangi helper qo'shildi — boshqa
servislarga ta'sir yo'q). Migratsiya yo'q. order-service o'zgarmagan (mavjud `order.summary_by_ids` ishlatiladi).

- [2026-10-25] ✏️ [gateway/branch] — **Paket QR (`BTB-…`/`BTR-…`) — `GET /scan/:token`** (j8hdXE1o): ruxsat endi
  `GET /transfer-batches/:id` bilan AYNI — jo'natuvchi **YOKI qabul qiluvchi** filialni o'qiy oladigan foydalanuvchi
  (menejer, registrator, kuryer). Ilgari faqat jo'natuvchi tekshirilardi: qabul qiluvchi filial xodimi o'ziga kelgan
  paketni skanerlasa 403 olardi va «Qabul qilish» tugmasigacha yetmasdi. Begona filial va market — 403 (avvalgidek).
- [2026-10-25] ✏️ [gateway/branch] — **Paket skani mazmuni** (dwJX3NjT S1, QO'SHIMCHA kalitlar; paket qatorining eski
  maydonlari va `{ type: "batch", data }` konverti o'zgarmagan):
  - `data.source_branch` / `data.destination_branch` — `{ id, name }`;
  - `data.region` — maqsad viloyat `{ id, name }` (topilmasa `null`);
  - `data.items[].order` — buyurtma XULOSASI `{ id, order_number, status, total_price, region, district,
    customer: { name, phone_number } | null }` (`region`/`district` — nom, matn). Xulosa xizmati javob bermasa
    `order: null` — skan baribir javob beradi. To'liq buyurtma (tariflar) EMAS — kuryer ham shu javobni oladi.
  🟢 FE: `buildScanPackageView` bu kalitlarni allaqachon o'qiydi (`source_branch.name`, `region.name`,
  `items[].order.customer.name/phone_number`, `.status`, `.total_price`) — kuryerda ham filial/viloyat nomi va
  buyurtmalar chiqadi. Xodim uchun qo'shimcha `GET transfer-batches/:id` endi ixtiyoriy (olib tashlash mumkin).
- [2026-10-25] ⚠️ [gateway/logistics] — **Pochta QR — `GET /scan/:token`** (X4RzXk1H): resolver haqiqiy pochta
  tokenini (`POST-<base36>-<rand>`, logistics `generateToken()`) taniydi — ilgari faqat `PST-` ni kutardi va `POST-…`
  buyurtma tarmog'iga tushib 404 berardi. `PST-` ham qoladi (moslik). Javob `{ type: "post", data }`, `data` —
  `GET /post/scan/:token` bilan bir xil (pastda).
- [2026-10-25] ⚠️ [gateway/logistics] — **Pochta skani ruxsati** (X4RzXk1H; `GET /scan/:token` `POST-…` va
  `GET /post/scan/:token`): rol — superadmin, admin, branch, manager, registrator, courier; **market, mijoz, operator,
  investor, logist — 403** (ilgari `/scan` da market ham pochta qatorini to'liq olardi). Doira — `GET /post/orders/:id`
  bilan AYNI: filial xodimi — o'z filiali pochtasi (yoki buyurtmalari to'liq o'z filialida turgan pochta), kuryer —
  o'z pochtasi; boshqasi 403 «Siz bu branch pochtasidagi orderlarni ko'ra olmaysiz». Skan pochtani o'zgartirmaydi
  (sahifa ochilganda bo'ladigan filial o'tkazmasi `branch_id` tuzatishi skanda yozilmaydi).
- [2026-10-25] ✏️ [logistics] — **Pochta skani mazmuni** (dwJX3NjT S2, `GET /post/scan/:token` va `/scan` `POST-…`;
  pochta qatorining eski maydonlari o'zgarmagan, QO'SHIMCHA kalitlar): `region` `{ id, name }`, `courier`
  `{ id, name, phone_number }` (kuryersiz — `null`), `orders[]` — `GET /post/orders/:id` dagi AYNI ro'yxat (kuryerga
  SENT pochtada faqat yo'ldagilar) xulosa shaklida: `{ id, order_number, status, total_price, where_deliver, region,
  district, customer: { name, phone_number } | null }`. 🟢 FE: `buildScanPostView` `orders`, `region.name`,
  `courier.name` ni allaqachon o'qiydi — ro'yxat, viloyat va kuryer karta/qatorda chiqadi. 🔧 FE (ixtiyoriy):
  `POST-` tokenini vaqtincha `GET post/scan/:token` ga yo'naltirish shart emas — `GET scan/:token` ham ishlaydi
  (ikkalasining `data` si bir xil).

### 2026-10-25 — Realtime: smena yopildi / avtomatik yopildi va kassa kartasi hodisalari (rWdLuoP3)

Deploy: **finance-service + api-gateway** (ikkalasi). Migratsiya yo'q (`outbox_events` jadvali finance'da bor).
Env: yangi kalit yo'q — `.env.production` dagi mavjud `RABBITMQ_GATEWAY_QUEUE` finance-service'ga ham kerak (bo'sh
bo'lsa finance hodisa yozmaydi).

- [2026-10-25] 🆕 [finance/realtime] — socket `/realtime` hodisalari (frontend `FINANCE_SHIFT_EVENTS` nomlari bilan
  bir xil). Smena yopilish tranzaksiyasi bilan BIRGA outbox'ga yoziladi → ~1 s ichida socketga (lokal o'lchov:
  0,9–1,0 s). Payload'da pul summasi yo'q — sahifa qiymatlarni REST'dan qayta o'qiydi.
  - `finance.shift.closed` — `POST /finance/shift/close` (qo'lda);
  - `finance.shift.auto_closed` — avtomatik yopish (y8Tqm9Ap rejalashtiruvchisi; nom va payload tayyor, jadval
    kartasi qilingach keladi);

  ```json
  { "shift_id": "31", "cashbox_user_id": "0", "cashbox_type": "main", "branch_id": null, "status": "closed",
    "close_reason": "manual", "closed_at": "2026-10-25T13:00:00.000Z", "closed_by": "2", "opened_by": "3" }
  ```
  (`close_reason`: `manual` | `auto`; avtomatikda `closed_by: null`; `closed_at` — ISO UTC, toast «HH:MM» shundan.)
  - `finance.shift.account_checked` — karta qoldig'i AI tekshiruvi tugadi (kiZgTybn; nom/payload tayyor, AI
    tekshiruvi qilingach keladi): `{ shift_id, cashbox_user_id, cashbox_type, branch_id, card_id, ai_status,
    checked_at }`.
  - `finance.cashbox.card_changed` — **YANGI nom**: asosiy kassa kartasi yaratildi / nomi / holati o'zgardi,
    kartalararo o'tkazma, karta↔naqd konvertatsiya: `{ action: "created" | "renamed" | "activated" | "archived" |
    "transfer" | "card_to_cash" | "cash_to_card", cashbox_type: "main", card_ids: ["3","4"], movement_id, at }`.

  **Kim oladi** (kassa doirasi — `GET finance/shift/current` bilan bir xil, boshqa filial ma'lumoti chiqmaydi):
  MAIN kassa smenasi — superadmin, admin, registrator; filial kassasi smenasi — FAQAT o'sha filial menejerlari
  (superadmin/admin olmaydi — ularning «Smena» holati MAIN); ikkalasida smenani ochgan/yopgan xodimning o'zi ham;
  `card_changed` — superadmin, admin. Bir nechta xonadagi socket hodisani BIR MARTA oladi.
  🔧 FE (`realtimeFinance.ts`): `FINANCE_SHIFT_EVENTS` ga `finance.cashbox.card_changed` ni qo'shing (handler
  o'zgarmaydi — smena va kassa/karta so'rovlari yangilanadi). Qolgan uchta nom — o'zgarishsiz.
- [2026-10-25] 🟢 [gateway/realtime] — socket JWT'da `branch_id` bo'lsa qo'shimcha `branch:<branch_id>:role:<rol>`
  xonasiga kiradi (filial doirasidagi hodisalar uchun). `realtime.notify` RMQ xabari `targets`
  (`[{ user_id } | { role } | { role, branch_id }]`) qabul qiladi. Gateway realtime iste'molchisi endi `noAck: false`
  — ilgari har realtime xabardan keyin RMQ kanali yopilib (~5 s), ketma-ket kelgan hodisa (masalan bildirishnomadan
  keyingi smena hodisasi) ~5 s kechikardi; endi ~1 s. Frontend o'zgarishi shart emas.

### 2026-10-25 — Buyurtmalar Excel eksporti: «Holati» = ekrandagi nom (9Bp7VtVj)

Deploy: faqat api-gateway. Migratsiya yo'q. Kontrakt (endpoint, query, sarlavhalar, ustunlar) o'zgarmagan.

- [2026-10-25] ✏️ [gateway] — `GET /orders/export/excel` faylidagi «Holati» ustuni endi FE dizayn v2 yorliqlari bilan
  AYNAN (`ORDER_STATUS_REGISTRY` + `src/locales/uz/status.json` → `order.*`; eski `orders.json` emas):
  created «Yaratilgan» (avval «Qabul qilingan»), waiting_customer «Mijoz kutilmoqda» («Kutilmoqda»), partly_paid
  «Qisman to'langan» («Qisman to'landi»), cancelled (sent) «Bekor — jo'natilgan» («Bekor qilingan»; ro'yxat qatoridagi
  `cancelled` + `transport_status: 'cancelled (sent)'` ham), returned_to_market «Marketga topshirildi» («Marketga
  qaytarildi»), closed «Yopilgan» («Yopildi»). Noma'lum holat — o'qiladigan xom qiymat, bo'sh — «Noma'lum». Eksport
  faqat o'zbekcha (til parametri yo'q). 🟢 FE o'zgarishi shart emas; `status.json` (uz) `order.*` yorlig'i
  o'zgarsa — backend'da `orders-xlsx.export.ts` `ORDER_EXPORT_STATUS_LABELS` ham yangilansin (spec uni qulflaydi).

### 2026-10-25 — Bekor holatlari: «qayerda turibdi», marketga topshirish, market tablari (BG1 5Yy6r6UI, BG2 fL79tFbs, BG3 M0EPcJVf)

Deploy: order-service + api-gateway. **Migratsiya bor:** `1716000000155-CancelReturnMarketHandover`
(faqat qo'shimcha NULL ustunlar + eski topshirishlar backfill'i; jadval qayta yozilmaydi).

- [2026-10-25] ✏️ [order] — **BG1:** `GET /orders`, `GET /orders/:id` (va boshqa boyitilgan buyurtma ro'yxatlari —
  `markets/:id/cancelled`, `branch/cancelled`, kuryer bekor tabi) har qatorda:
  `return_stage` — `courier` | `in_transit` | `branch` | `hq` | `market` | `null` va
  `cancel_return` — `null` yoki `{ stage, place_type: "COURIER"|"BRANCH"|"HQ"|null, place_id, place_name,
  received_at, sent_at, handed_over_at, handover_method }`. Qoida FE `resolveCancelReturnStage` bilan AYNAN bir xil
  (qabulgacha bekor — `null`). Joy: kuryerda — ushlab turgan kuryer ismi; filial/HQ — nomi; `in_transit` — MAQSAD
  (qayerga ketyapti); `market` — qayerda topshirilgan. `received_at` (filial/HQ) — shu joyda qachondan beri (oxirgi
  bekor pochta qabuli; bo'lmasa custody vaqti) — «N kun» shundan; `sent_at` — `in_transit`; `handed_over_at` +
  `handover_method` — `market`. Pul maydoni yo'q — hamma rol (market ham) bir xil ko'radi.
  🔧 FE (vOczoOUE 2-bosqich): `cancel_return` bo'lsa shuni o'qing (`cancelReturnStage.ts` hisobi — zaxira); joy nomi
  hamma rolda `place_name`, kunlar `received_at` dan, «Marketga topshirildi» vaqti/usuli — `handed_over_at` /
  `handover_method` (ro'yxatda ham).
- [2026-10-25] ✏️ [gateway/order] — **BG3:** `GET /orders/markets/:marketId/cancelled` — MARKET roli endi o'z
  bekorlarining HAMMA bosqichini ko'radi: `?stage=courier,in_transit,branch,hq,market` (vergul bilan, harf farqsiz;
  noma'lum qiymat — 400). `stage` bilan HQ qotirmasi olinadi (doira — faqat o'z marketi, begona market — 403 avvalgidek).
  `start_day` / `end_day` (YYYY-MM-DD, Toshkent kuni) — FAQAT `market` bosqichiga, topshirish vaqti bo'yicha
  (`market_handover_at`, eski yozuvda `last_handover_at`). Javob `{ data, total, truncated? }` (≤ 5000 qator), qatorlarda
  `return_stage` / `cancel_return`. `stage` siz — o'zgarishsiz (HQ'da turganlar); boshqa rollarda `stage` e'tiborsiz
  (topshirish ro'yxati o'zgarmaydi).
  🔧 FE (vOczoOUE 2-bosqich, market 3 tabi), tavsiya: «HQ'da» — `stage=hq`, «Yo'lda» (hali HQ'ga yetmagan) —
  `stage=courier,in_transit,branch`, «Olganlarim» — `stage=market&start_day=…&end_day=…`.

- [2026-10-25] ✏️ [order] — buyurtmada yangi maydonlar (GET /orders, /orders/:id va boshqa buyurtma javoblarida
  o'z-o'zidan chiqadi): `market_handover_at` (ISO | null), `market_handover_by` (xodim id | null),
  `market_handover_method` (`qr` | `manual` | `no_qr` | `pin` | null), `market_handover_branch_id` (topshirilgan joy —
  HQ ham filial | null). Ikkala topshirish yo'li yozadi: `POST /orders/markets/:id/cancelled/handover` va
  `POST /orders/:id/mark-returned-to-market` (endi `last_handover_at` ni ham yangilaydi). Eski topshirishlar
  tracking/custody tarixidan to'ldirildi; usul aniq bo'lmasa `null` (FE eski hisobiga — «QR orqali» — qaytadi).
  Ombor buyurtmasining omborga qaytishi (`warehouse_returned`) — marketga topshirish emas, maydonlar `null`.
- [2026-10-25] ✏️ [order] — `GET /orders/:id/tracking`: topshirish hodisasi endi doim `action` va `metadata` bilan —
  QR: `action: "returned_to_market"`, qo'lda: `"cancelled_market_handover_manual"`; `metadata = { method,
  market_id, branch_id, branch_name, from_holder_type, handover_session_id, manual_override?, manual_reason? }`.
  🔧 FE: `readCancelHandoverInfo` `metadata.method` ni o'qiydi (allaqachon tayyor); joy — `metadata.branch_name`.

### 2026-10-25 — Market operatori: viloyat tumanlari va tuman tafsiloti (MO-7, OfRSoRUX / N11)

Deploy: faqat api-gateway. Migratsiya yo'q.

- [2026-10-25] ✏️ [gateway/logistics] — `GET /region/:id` (viloyat + tumanlari) va `GET /district/:id` endi
  **market_operator** ga ham ochiq (faqat o'qish; MARKET rolida avvaldan ochiq). Sabab: operator buyurtmani qo'lda
  yaratganda tuman ro'yxati 403 qaytarardi, mijoz taklifidagi tuman nomi chiqmasdi. Yozish yo'llari
  (POST/PATCH/DELETE region/district) operatorga yopiq qoladi. Frontend o'zgarishi shart emas
  (FE `feat/operator-manual-create` shu yo'llarni ishlatadi).

### 2026-10-25 — Filial puli HQ'ga faqat HQ qabul qilganda (IjqTYQks, ega qarori #7)

Deploy: faqat api-gateway. Migratsiya yo'q.

- [2026-10-25] ⚠️ [gateway/finance] — `POST /finance/cashbox/payment/branch-to-main` endi faqat **superadmin va
  admin** (HQ «Pul qabul qilish» → filialni tanlash). MANAGER — 403 (avval o'z filiali bilan ruxsat edi). Xabar:
  «Filial pulini HQ (superadmin yoki admin) o'zi qabul qiladi — menejer HQ'ga pul o'tkazmaydi».
  🔧 FE: menejerda «HQ'ga o'tkazish» tugmasi va formasi yo'q (FE `fix/manager-no-hq-transfer`); menejer HQ kassasi
  sahifasini faqat ko'radi (`GET cashbox/manager/settlement`, `payable-to-hq`, `all-info` — o'zgarmagan).

### 2026-10-25 — Buyurtmalar qidiruvi: «EL-…» faqat ID, qo'shimcha telefon, mijoz doirasi (FoCaUF10, rwAy8Qyk)

Deploy: faqat order-service (+ api-gateway — faqat Swagger tavsifi). Migratsiya yo'q.

- [2026-10-25] ✏️ [order] — `GET /orders?search=` (ega qarori 2026-10-25):
  - **«EL-N»** (ko'rinadigan raqam; `#EL-N`, `№EL-N`, `el N`, harf farqsiz) — FAQAT buyurtma `id = N − 100000`,
    mijoz ismi/telefoni bo'yicha qidirilmaydi. Id chiqmaydigan «EL-» raqami (`EL-100000`, `EL-12`) — bo'sh ro'yxat.
  - **Boshqa matn** — mijoz ismi, asosiy VA qo'shimcha telefoni (`extra_number`, 9444UAa8 dagi normallashtirish bilan)
    va matn sof raqam bo'lsa buyurtma id'si: ichki id (N), 6–8 xonali raqam bo'lsa ko'rinadigan raqam ham (N − 100000)
    — OR. 9+ xonali raqam (telefon) faqat ichki id sifatida.
  - 🔧 FE: qidiruvga ko'rinadigan raqamni o'zgartirmay yuboring (`EL-100081`; oldidagi `#`/`№` va bo'shliqni olib
    tashlash ixtiyoriy). Avval FE «EL-100081» ni «81» ga aylantirardi — endi kerak emas (aks holda «81» telefon bo'yicha
    ham qidiriladi).
- [2026-10-25] 🟢 [order] — **Xavfsizlik:** `customer_id` filtri (mijoz roli doirasi) qidiruv bilan ham AND. Ilgari
  `search` berilsa tushib qolardi. Frontend o'zgarishi shart emas.

### 2026-10-25 — Frontend xatolari jurnali (QKCeGZ3N, 4-band)

Deploy: faqat api-gateway. Migratsiya yo'q.

- [2026-10-25] 🆕 [gateway] — `POST /client-errors` (har qanday kirgan foydalanuvchi; IP bo'yicha 10 / daqiqa) →
  `204`. Tana: `{ code: "ERR-XXXX", message (≤500), path (≤300), stack? (≤4000), component_stack? (≤4000),
  release? (≤64), scope?: "page" | "section" | "app" }`; boshqa maydon — 400. Bazaga yozilmaydi: gateway jurnaliga
  bitta `client_error` qatori (foydalanuvchi id va roli, user-agent bilan) — `docker logs api-gateway | grep client_error`.
  🔧 FE: ilova xato chegarasi sahifa yiqilganda xato kodini jim yuboradi (bir kod — sessiyada bir marta, xato
  bo'lsa e'tiborsiz).

### 2026-10-25 — Buyurtma bildirishnomasi havolasi `/orders/edit/{id}` (OA16fdSq)

Deploy: order-service (migratsiya yo'q).

- [2026-10-25] ✏️ [notification/order] — `order.created`, `order.accepted`, `order.on_way`, `order.sold`,
  `order.cancelled`, `order.returned`, `order.not_accepted` va `order.assigned_to_courier` bildirishnomalarining
  `link` i endi `/orders/edit/{id}` («Buyurtma tafsiloti» marshruti; avval `/orders/{id}` — bunday marshrut yo'q,
  bosilganda 404 edi). Qo'ng'iroqcha, «Bildirishnomalar qutisi» va push (`sw.js` `notificationclick`) shu
  qiymatni ochadi. 🟢 FE: o'zgarish shart emas — eski qatorlardagi `/orders/{id}` uchun `routes.tsx` dagi
  `/orders/:orderId` → `/orders/edit/:orderId` yo'naltirishi (uRkw6lk0) qoladi.
- [2026-10-25] 🟢 [notification/telegram] — `order.cancelled` market «cancel» guruhi matni `parse_mode: HTML`; mijoz
  ismi, manzil, izoh, mahsulot nomlari HTML-escape qilinadi (`<`, `&`, `*` xabarni buzmaydi), uzun qiymat emoji
  yarmida kesilmaydi. FE ta'siri yo'q.

### 2026-10-25 — CSP hisobot manzili `POST /csp-report` (KwodkKWY)

Deploy: faqat api-gateway (env/migratsiya yo'q).

- [2026-10-25] 🆕 [gateway] — `POST /csp-report` — brauzerning CSP buzilish hisobotlari (Report-Only kuzatuvi).
  Autentifikatsiyasiz (`@Public`), per-IP 30/daqiqa (ortig'i 429). Qabul qilinadi:
  `Content-Type: application/csp-report` (eski `report-uri`, `{ "csp-report": { … } }`) va
  `application/reports+json` (Reporting API, `[{ "type": "csp-violation", "body": { … } }]`; boshqa turlar
  e'tiborsiz). Tana ≤ 32 KB (413), boshqa Content-Type yoki gzip — 415, buzuq JSON — 400. Javob doim BO'SH 204 —
  kiritilgan ma'lumot qaytmaydi. Buzilishlar faqat gateway logiga yoziladi (`event: "csp_violation"`, URL'lar
  query'siz, `original-policy` yozilmaydi); RMQ/DB'ga hech narsa ketmaydi. 🔧 FE: `public/_headers` dagi
  `Content-Security-Policy-Report-Only` oxiriga `; report-uri https://api.elchipochta.uz/csp-report` qo'shing
  (ixtiyoriy: `Reporting-Endpoints: csp="https://api.elchipochta.uz/csp-report"` + `; report-to csp` — preflight
  `OPTIONS` uchun sahifa origin'i gateway `CORS_ORIGINS` da bo'lishi kerak, prod'da bor).

### 2026-10-25 — Tuman birlashtirish xatosida qaytarilgan sonlar (Z1c1sNPT, DM-2)

Deploy: logistics-service (gateway filtri o'zgarmagan — yangi maydonlar tekis, `publicErrorData` ularni o'tkazadi).

- [2026-10-25] ✏️ [logistics] — `POST /district/:id/merge` 409/503 javobida `data.details` ga TEKIS sonlar qo'shildi:
  `rolled_back_orders`, `rolled_back_users`, `rolled_back_branches` — A tumanga qaytarilgan buyurtma/foydalanuvchi/filial
  soni (uchala maydon doim bor; boshlanmagan qadam — `0`; jami, o'chirilganlar bilan). Ildizdagi `data.rolled_back`
  (ichma-ich obyekt) avvalgidek FE'ga yetmaydi. `manual_fix: true` da qo'shimcha `details.stranded_order_ids` —
  A ga QAYTMAGAN buyurtmalarning birinchi ≤10 ta ID'si (to'liq ro'yxat — activity log
  `district.merge_compensation_failed`; ID'lar noma'lum bo'lsa maydon yo'q). 🔧 FE (DM-2): maket
  `regions-districts-merge-error` / `-error-unavailable` dagi «… tumaniga qaytarildi: buyurtmalar N · foydalanuvchilar N ·
  filiallar N» ro'yxatini shu maydonlardan chizing; `-error-manual` dagi «№7001 …» — `stranded_order_ids`.

### 2026-10-25 — Ombor ↔ buyurtma oqimi (6kHnNH9j, kontrakt `warehouse_v2_contract.md` B)

Deploy: `migration:run` (1716000000153 — `order_schema.orders.fulfillment_source` sukut `HQ`, `warehouse_id`) →
catalog-service, order-service, api-gateway. Eski buyurtmalar — `HQ`. Tarif va pul hisobi o'zgarmagan.

- [2026-10-25] ✏️ [gateway/order] — **Yaratishda manba:** `POST /orders` tanasida ixtiyoriy
  `fulfillment: "auto" | "hq"` (sukut `auto`; boshqa qiymat — 400). `POST /orders/ai-confirm` — so'rov darajasida
  `fulfillment` (partiyaga) va/yoki `orders[i].fulfillment` (ustun), sukut `auto`.
  - `auto` — buyurtma tumani filialida FAOL ombor bo'lsa va HAMMA mahsulot yetarli bo'lsa → ombor (band bilan),
    aks holda butun buyurtma HQ'dan (bo'linmaydi). `hq` — har doim HQ.
  - Ombordan faqat SUPERADMIN, ADMIN, REGISTRATOR va «Ombordan buyurtma yaratish» kaliti yoqilgan MARKET (va uning
    operatori). Boshqa yaratuvchi (menejer, filial), katalogda yo'q mahsulot (`product_name`), tumansiz buyurtma,
    Telegram bot yo'li — doim HQ.
  - Band bo'lmasa (orada qoldiq tugadi, ombor to'xtatildi, catalog javob bermadi) — xato EMAS: buyurtma HQ bilan
    yaratiladi. 🔧 FE: natijani javobdagi `fulfillment_source` dan ko'rsating (preview — `POST /warehouses/resolve-source`).
- [2026-10-25] ✏️ [order] — **Ombor buyurtmasi yo'li:** `fulfillment_source: "WAREHOUSE"` buyurtma darhol
  `status: "received"`, `branch_id` = ombor filiali (holder BRANCH, pochtasiz, HQ qabulisiz) — filial uni odatdagidek
  kuryerga beradi (`POST /orders/assign-to-courier` yoki kuryer skani; skaner majburiy emas). Kuryerga berish →
  omborda chiqim; kuryer bekor qilib bekor pochta bilan filialga qaytarganda, filial qabul qilishi bilan mahsulot
  o'sha omborga qaytadi va buyurtma `status: "returned_to_market"`, `holder_type: "MARKET"` bilan yopiladi (HQ'ga
  qaytarish va marketga topshirish YO'Q; tracking `action: "warehouse_returned"`). 🔧 FE: WAREHOUSE buyurtmada
  `returned_to_market` ni «Omborga qaytdi» deb ko'rsating. Kuryerga berilmagan ombor buyurtmasini o'chirish
  (SUPERADMIN, `received`) — band bo'shaydi. Qisman sotuvda sotilmagan qism (bola buyurtma) ham qaytganda omborga.
- [2026-10-25] ✏️ [order] — **Javob (ro'yxat va detal):** har buyurtmada `fulfillment_source: "HQ" | "WAREHOUSE"` va
  `warehouse: { id, name, branch_id } | null` (`GET /orders`, `GET /orders/:id`; catalog javob bermasa nom/filial
  `null`). `POST /orders` javobida `fulfillment_source` va `warehouse_id`.
- [2026-10-25] 🆕 [gateway/order] — **Filtr:** `GET /orders?fulfillment_source=WAREHOUSE` (yoki `HQ`; katta-kichik harf
  farqsiz; boshqa qiymat — 400). `GET /orders/export/excel` ham shu filtrni qabul qiladi.

### 2026-10-24 — Ombor ruxsatlari (XtcEyQjb, kontrakt `warehouse_v2_contract.md` A)

Deploy: `migration:run` (1716000000152 — `identity_schema.admins.can_view_warehouse_stock`, sukut `false`) →
identity-service, catalog-service, api-gateway. Yozish ruxsatlari o'zgarmagan (kirim, inventarizatsiya, ombor
ochish/tahrir, chegara, pauza — faqat SUPERADMIN/ADMIN).

- [2026-10-24] ✏️ [gateway] — **O'qish rollari** (`GET /warehouses`, `/warehouses/:id`, `/:id/stock`, `/:id/movements`,
  `/:id/export`): SUPERADMIN, ADMIN, **REGISTRATOR** — hamma omborlar (filial doirasisiz); filial xodimlari —
  MANAGER, BRANCH va filialga biriktirilgan **OPERATOR**, **LOGIST** — faqat o'z filiali ombori (begona — 404,
  filialga biriktirilmagan — 403). COURIER, MARKET, MARKET_OPERATOR, CUSTOMER, INVESTOR — 403 (market o'z qoldig'ini
  `/market/warehouse-stock` da ko'radi). 🔧 FE: «Omborlar» menyusi — shu rollar.
- [2026-10-24] 🆕 [gateway/identity] — **Market operatoriga «Ombordagi qoldiq»**:
  - `PATCH /market-operators/:id/warehouse-access` `{ "can_view_warehouse_stock": boolean }` — faqat MARKET, faqat
    o'z operatori (begona/yo'q — 404; boolean emas yoki ortiqcha maydon — 400; boshqa rol — 403) → 200
    `{ statusCode, message, data: { id, name, phone_number, role, status, market_id, commission_type,
    commission_value, can_view_warehouse_stock, createdAt, updatedAt } }`. Jurnal:
    `identity.market_operator_warehouse_access_changed` (old/new qiymat; o'zgarmasa yozilmaydi).
  - ✏️ `GET /market-operators` — har qatorda `can_view_warehouse_stock: boolean` (sukut `false`).
  - ✏️ `GET /auth/my-profile` — MARKET_OPERATOR uchun `data.can_view_warehouse_stock: boolean` (menyu shu bilan).
  - ⚠️ `GET /market/warehouse-stock` — MARKET_OPERATOR faqat kalit yoqilgan bo'lsa (faqat o'z marketi); aks holda
    403 `{ statusCode: 403, message, code: "WAREHOUSE_STOCK_FORBIDDEN" }`. MARKET va SUPERADMIN/ADMIN — avvalgidek.
    Buyurtma formasidagi `resolve-source` / `availability` — kalitga bog'liq EMAS.
- [2026-10-24] ⚠️ [catalog] — **To'xtatilgan omborga kirim yo'q:** `POST /warehouses/:id/stock-in` PAUSED omborda →
  409 `{ statusCode: 409, message, code: "WAREHOUSE_PAUSED" }`, hech narsa yozilmaydi. Shu `Idempotency-Key` bilan
  pauzadan OLDIN yozilgan AYNI kirim — avvalgi natija (`replayed: true`). Inventarizatsiya va o'qish — ruxsat.
  🔧 FE: to'xtatilgan omborda «Kirim» tugmasini o'chiring / xabarni `code` bo'yicha ko'rsating.
- [2026-10-24] ✏️ [catalog] — **Mas'ul xodim avtomatik:** `POST /warehouses` da `manager_user_id` berilmasa (yoki
  `null`) va `PATCH /warehouses/:id { "manager_user_id": null }` da — filialning birinchi FAOL menejeri
  (foydalanuvchi id bo'yicha eng kichigi); menejer yo'q — `null`. Aniq id — avvalgidek (shu filial menejeri, aks holda
  400). 🟢 `null` endi «olib tashlash» emas, «avtomatik tanlash».
- [2026-10-24] 🟢 [gateway] — xato konvertida `code` endi `WAREHOUSE_PAUSED` va `WAREHOUSE_STOCK_FORBIDDEN` uchun ham
  chiqadi (`libs/common/src/filters/public-error-fields.ts`).

### 2026-10-24 — Ombor moduli (hY7uacJu, frontend kartasi yXC91RRx)

Hammasi YANGI (additive). Deploy: `migration:run` (1716000000143) → catalog-service, identity-service,
api-gateway. Qoldiq faqat dona; `available = on_hand − reserved`; `level`: `ok` Yetarli / `low` Kam qoldi /
`out` Tugagan. Buyurtma bilan bog'lanish (band/chiqim/qaytish) — keyingi order-service PR'i; hozircha
harakatlarda faqat Kirim/Tuzatish yoziladi.

- [2026-10-24] 🆕 [gateway/catalog] — **Omborlar** (`superadmin--warehouse-list`, `-detail`, `manager--warehouse-detail`):
  - `GET /warehouses?status=&region_id=&search=&page=&limit=` (SUPERADMIN, ADMIN; MANAGER/BRANCH — faqat o'z
    filiali) → `{ data: Warehouse[], total, page, limit, counts: {all, active, paused}, summary: {warehouses,
    active, paused, positions, on_hand, reserved, available, reserved_orders, low_count, out_count} }`.
    `Warehouse`: `id, name, status (ACTIVE|PAUSED), branch_id, branch {id,name,type,status,address}, region {id,name},
    manager {id,name,phone_number}, address, effective_address, low_stock_default, note, paused_at, created_at
    («Ochilgan»), summary {positions, markets, on_hand, reserved, available, reserved_orders, low_count, out_count},
    last_movement {type, qty, ref_type, ref_id, created_at}`. «Kam qolgan N ta · M tasi tugagan» = `low_count +
    out_count` / `out_count`. To'xtatilgan omborda «Oxirgi harakat» o'rniga `paused_at`.
  - `GET /warehouses/:id` → `Warehouse` + `movements_count` («Harakatlar» tab soni). Begona filial — 404.
  - `POST /warehouses` (SUPERADMIN, ADMIN) `{ branch_id, name?, manager_user_id?, address?, low_stock_default?, note? }`
    → 201 `Warehouse`. Faqat FAOL REGIONAL/HYBRID filial (aks holda 400); filialda ombor bor — 409; nom berilmasa
    «<filial> ombori»; `manager_user_id` — shu filial MANAGER'i (aks holda 400). 🔧 FE: «Filial» ro'yxati =
    `GET /branches/dispatch-destinations` (yoki filiallar) minus `GET /warehouses` dagi `branch_id`lar.
    ⚠️ 2026-10-26 dan (Pa1KaXmj): HQ ham qabul qilinadi — ro'yxat = `GET /branches/hq` + `dispatch-destinations`
    minus band filiallar (yuqoridagi «Markaziy ombor» yozuvi).
  - `PATCH /warehouses/:id` (SUPERADMIN, ADMIN) — name/manager_user_id/address/low_stock_default/note (`null` —
    tozalash); filial o'zgarmaydi.
  - `POST /warehouses/:id/pause` / `POST /warehouses/:id/resume` (SUPERADMIN, ADMIN) `{ note? }` → `Warehouse` +
    `changed`. To'xtatilganda qoldiq ko'rinadi, yangi buyurtma tushmaydi.
- [2026-10-24] 🆕 [gateway/catalog] — **Qoldiq va harakatlar**:
  - `GET /warehouses/:id/stock?market_id=&level=ok,low,out&search=&page=&limit=` (o'qish rollari) →
    `{ warehouse, data: [{ stock_id, product, market {id,name}, on_hand, reserved, available, low_stock_threshold,
    threshold, level, last_movement_at }], total, page, limit, facets: { levels {all,ok,low,out}, markets [{id,name,
    positions}] } }`. `product`: `id, name, market_id, sku_code, barcode, image_url, is_deleted, code {value, kind:
    barcode|sku, format: EAN-13|EAN-8|GTIN-14|TEXT|ELC}, weight_kg, length_cm, width_cm, height_cm,
    volumetric_enabled, chargeable_weight_kg («Hisob vazni»), volumetric_weight_kg, chargeable_basis
    (volumetric → «hajm bo'yicha»), measure_missing («O'lchov yo'q»)`. Saralash: qoldiq o'sishi bo'yicha.
  - `GET /warehouses/:id/movements?type=IN,ADJUST,RESERVE,RELEASE,OUT,RETURN&product_id=&market_id=&ref_type=&ref_id=&from=&to=&page=&limit=`
    → `{ warehouse, data: [{ id, type, qty (ishorali), on_hand_after, reserved_after, ref_type, ref_id, order_id
    («Buyurtma №»), note (izoh/sabab), created_at, product {id,name,sku_code,barcode}, market {id,name}, actor {id,name,
    role} }], total, page, limit }`. Yorliqlar: IN Kirim, RESERVE Band, OUT Chiqim, RELEASE/RETURN Qaytdi (bekor),
    ADJUST Tuzatish («Inventarizatsiya: on_hand_after − qty → on_hand_after»).
  - `GET /warehouses/:id/export?market_id=&level=&search=` (o'qish rollari) → `.xlsx` («Excelga yuklash»).
  - `PATCH /warehouses/:id/stock/:productId` (SUPERADMIN, ADMIN) `{ low_stock_threshold: number | null }` («Chegara»;
    `null` — ombor sukuti).
- [2026-10-24] 🆕 [gateway/catalog] — **Kirim va inventarizatsiya** (`superadmin--warehouse-stock-in-dialog`), faqat
  SUPERADMIN/ADMIN, sarlavha **`Idempotency-Key`** MAJBURIY (8–128 `[A-Za-z0-9._:-]`; dialog ochilganda bitta UUID,
  qayta yuborishda o'sha kalit):
  - `GET /warehouses/:id/lookup?code=&market_id=` → `{ warehouse, code, matched_by: sku_code|barcode|null, data:
    [{ product, market, stock: {on_hand, reserved, available, threshold, level} | null }] }`. `data: []` — topilmadi
    (zavod kodi bo'lsa «Mahsulotga bog'lash» = `PATCH /product/:id { barcode }`, keyin kirim); `stock: null` —
    «0 · yangi». Bir kod bir nechta marketda — «Market» tanlansin (`market_id`).
  - `POST /warehouses/:id/stock-in` `{ lines: [{ product_id | code, qty }], market_id?, note? }` → 201 `{ warehouse_id,
    warehouse_name, replayed, positions, total_qty, lines: [{ product_id, product_name, market_id, sku_code, barcode,
    qty, on_hand, reserved, available, movement_id }] }`. Bir mahsulot qatorlari qo'shiladi; biror qator hal
    qilinmasa — 400 (xabarda kodlar), hech narsa yozilmaydi. Takror (shu kalit, shu tarkib) — `replayed: true`;
    shu kalit boshqa tarkib — 409. 🔧 FE: «2 ta skan hal qilinmagan — qo'shilmaydi» qatorlarini yubormang.
  - `POST /warehouses/:id/inventory` `{ lines: [{ product_id | code, counted }], reason, market_id? }` → 201 `{ replayed,
    reason, changed, unchanged, lines: [{ product_id, product_name, counted, before, after, delta, reserved, available,
    movement_id }] }`. `counted` — haqiqiy son; band qilingandan kam — 409.
- [2026-10-24] 🆕 [gateway/catalog] — **Market «Ombordagi qoldiq»** (`market--products-warehouse-stock`):
  `GET /market/warehouse-stock?search=&low_only=true&page=&limit=` (MARKET — faqat o'zi, boshqa `market_id` 403;
  MARKET_OPERATOR — biriktirilgan marketi; SUPERADMIN/ADMIN — `market_id` majburiy) → `{ market_id, warehouses: [{id,
  name, status, branch, region}] (jadval ustunlari), data: [{ product, cells: [{warehouse_id, warehouse_status,
  on_hand, reserved, available, threshold, level}], total_available (faqat FAOL omborlar), total_on_hand, has_low }],
  total, page, limit, summary: { products_total, products_in_warehouses, total_available, warehouses_total,
  warehouses_active, warehouses_paused, active_warehouses_with_stock, low_positions, out_positions } }`. Katak yo'q — «—».
- [2026-10-24] 🆕 [gateway/catalog] — **Buyurtma formasi** (`superadmin--neworders-create-manual-source`), rollar
  SUPERADMIN, ADMIN, REGISTRATOR, MARKET, MARKET_OPERATOR (market — faqat o'z marketi):
  - `GET /warehouses/availability?district_id=|region_id=&market_id=|product_ids=1,2` → `{ region_id, warehouse:
    {id,name,status,branch_id,branch_name,region_id,region_name} | null, items: [{product_id, on_hand, reserved,
    available}] }` — «Omborda: N» (qatori yo'q — «Omborda yo'q»; PAUSED — `items: []`).
  - `POST /warehouses/resolve-source` `{ district_id | region_id, market_id?, items: [{product_id, quantity}] }` →
    200 `{ source: WAREHOUSE|HQ, reason, region_id, warehouse, items: [{product_id, name, required, available,
    enough}], shortages: [{product_id, name, required, available}] }`. `reason`: OK, NO_ITEMS, NO_REGION,
    NO_WAREHOUSE, WAREHOUSE_PAUSED («Tuman ombori to'xtatilgan»), INSUFFICIENT_STOCK («Omborda yetmaydi — butun
    buyurtma HQ'dan»: «kerak 2, bor 1»), MARKET_NOT_ALLOWED, PRODUCT_INVALID. Faqat hisoblaydi — band order-service
    PR'idan keyin buyurtma yaratishda bo'ladi. 🟢 «HQ'ga o'zgartirish» tanlovi va `fulfillment_source` buyurtma
    DTO'siga keyingi PR'da qo'shiladi.
- [2026-10-24] 🆕 [gateway/identity] — **Market «Ombordan buyurtma yaratish»** (`superadmin--users-edit-market-warehouse`):
  `can_order_from_warehouse` (sukut false) market javoblarida (`GET /markets/:id`, `/users/:id` …). O'zgartirish —
  faqat SUPERADMIN/ADMIN: `PATCH /markets/:id/warehouse-order { can_order_from_warehouse }` yoki tahrirlash
  formasidagi `PATCH /users/:id { can_order_from_warehouse }` (boshqa rol / market bo'lmagan — 403/400).

### [2026-10-24] 🆕 ✏️ [logistics / gateway] — Tariflar tarixida «kim o'zgartirdi» ismi + sozlamalar tarixi (47WFHzlx)

- ✏️ `GET /delivery/tariffs` — `data.versions[]` va `data.current.*` qatorlariga `created_by_name` (ism yoki `null`) qo'shildi. Identity javob bermasa ism `null`, javob baribir qaytadi.
- 🆕 `GET /delivery/pricing-settings/history?limit=` (superadmin, admin) — `data.versions[]`: formula sozlamalarining barcha versiyalari (faoli ham, `is_active`), yangisi tepada, har biri to'liq nusxa + `created_by_name`. Nima o'zgargani (masalan `first_kg_included` 1 → 2) qo'shni versiyalarni solishtirib topiladi.
- 🔧 Frontend: «O'zgarishlar tarixi» kartasida muallif ismini ko'rsating va hisob qoidalari o'zgarishlarini ham shu ro'yxatga qo'shing.

### 2026-10-24 — Dashboard paketi (batch D)

Hammasi qo'shimcha (additive) maydonlar — eski FE buzilmaydi.

- [2026-10-24] 🆕 [gateway/analytics] — **`GET /analytics/dashboard?branch_id=`** (6CYRjoZG). Faqat
  SUPERADMIN/ADMIN uchun; boshqa rollarda `branch_id` e'tiborsiz (filial xodimi — doim o'z filiali,
  kuryer/market — o'z kesimi). Noto'g'ri id (raqam emas) — 400. Berilganda `orders`, `markets`, `couriers`,
  `topMarkets`, `topBranches` tanlangan filial kesimida va javobga qo'shiladi:
  `branch_id`, `dailyRevenue: { data: [{ period, label, ordersCount, revenue, profit }], summary } | null`,
  `statusDistribution: { distribution: { <status>: n }, total } | null`,
  `topCouriers: [{ courier_id, courier_name, total_orders, successful_orders, success_rate }] | null` +
  `topCouriersMeta`, `branchDashboard` (filial paneli, `branch.dashboard`). Bo'lak olinmasa — `null` va
  `failed_parts` (`dailyRevenue` / `statusDistribution` / `topCouriers` / `branchDashboard`).
  🔧 FE: `/branches/:id` «Filial ko'rsatkichlari» (KPI 4, muvaffaqiyat, kunlik daromad, holat donut,
  kuryerlar reytingi) shu bitta so'rovdan chiziladi.
- [2026-10-24] ✏️ [gateway/analytics] — **`GET /analytics/kpi?all=true`** va **`GET /analytics/revenue?all=true`**
  («Barchasi», XdKajqLe). Oyna dashboard `all=true` bilan AYNI: butun tarix so'raladi, lekin order-service
  eng so'nggi 366 kunga qisqartiradi (audit C3) — javobda `clamped`, `effective_from`, `effective_to`,
  `max_span_days` (KPI xabari `KPI stats (oxirgi 366 kun)`). KPI ning barcha bo'laklari (kuryerlar, top
  marketlar, yetkazish) shu oynada. 🔧 FE: «Barchasi» da «Yetkazish sifati», «Moliyaviy tahlil», «Kassa»
  yashirilmasin — `all=true` bilan so'ralsin, `clamped=true` da «oxirgi 366 kun» izohi.
- [2026-10-24] ✏️ [analytics] — **KPI `deliveryCount`** (yrLt5oMi): davrda yetkazilgan buyurtmalar soni
  (`onTimeRate`/`averageFulfillmentHours` maxraji). Minimal variant: `onTimeRate` raqamligicha qoladi (0).
  🔧 FE: `deliveryCount === 0` bo'lsa SLA kartasida «0% · past» emas, «O'lchanmagan».
- [2026-10-24] ✏️ [analytics/order] — **«Yo'qotilgan daromad», «Sof foyda» trendi, maqsad** (l9NNdsCH):
  - dashboard `orders.lostRevenue` — davrda bekor qilingan buyurtmalar `total_price` yig'indisi (`cancelled`
    bilan AYNI to'plam, buyurtma bo'yicha bir marta). Registratorda yashirin (profit/tushum kabi).
  - `GET /analytics/revenue` — har bandda `profit`, `summary.totalProfit`, `chart.profitValues`
    (overview `profit` bilan AYNI formula: market tarifi − kuryer ulushi − filial ulushi).
  - dashboard `targets: { successRate: 80 }` — muvaffaqiyat ulushi maqsadi (%) (minimal variant: qotirilgan
    qiymat, sozlama yo'q). 🔧 FE: «Yo'qotilgan daromad» kartasi, «Moliyaviy tahlil» trendida «Sof foyda»,
    «Yaxshi chegarasi · 70%» o'rniga `targets.successRate`.
- [2026-10-24] ✏️ [analytics/order] — **oldingi davr va 14 kunlik seriya** (DwrMygfo), bitta qo'shimcha
  RPC (`order.analytics.trend`), ikkinchi og'ir so'rov kerak emas:
  - dashboard (admin/filial kesimi): `previous: { from, to, acceptedCount, soldAndPaid, cancelled,
    totalRevenue, profit, lostRevenue } | null` — joriy oynadan OLDINGI teng uzunlikdagi oyna («Bugun» →
    kecha, 7 kun → oldingi 7 kun); `series: [{ date: 'YYYY-MM-DD', …shu maydonlar }]` — joriy oyna oxiri
    bilan tugaydigan 14 Toshkent kuni (bo'sh kun 0). Registratorda moliyaviy maydonlarsiz. «Barchasi» da
    `previous: null`. Market/kuryer dashboardida yo'q.
  - `GET /analytics/kpi`: `previous: { from, to, averageOrderValue, averageFulfillmentHours, onTimeRate,
    deliveryCount, cancellationRate } | null` va `series: [{ date, …shu KPI }]` (14 kun). `courierEfficiency`
    uchun oldingi qiymat/seriya yo'q (minimal variant).
  - Bo'lak olinmasa — `previous: null`, `series: null`, `failed_parts: ['trend']`.
  🔧 FE: delta = joriy − `previous`, sparkline — `series`; ikkinchi `analytics/dashboard` so'rovi olib tashlansin.

### 2026-10-24 — Hududlar va pochta paketi (batch E) (tf324cXN, vsmpTweI, ILq3WNL1, tveJKICY, 3HKvAyhm)

- [2026-10-24] ✏️ [logistics] — **`POST /district/:id/merge` xatosida mashina
  o'qiydigan sabab** (tf324cXN). 409/503 javobiga `data` qo'shildi (gateway
  `publicErrorData` orqali; xabar matni o'zgarmadi):

  ```json
  {
    "statusCode": 409,
    "message": "Birlashtirish bekor qilindi: tekshiruv mos kelmadi — …",
    "data": {
      "reason": "count_mismatch",
      "details": {
        "reason": "count_mismatch",
        "kind": "orders",
        "mismatches": [
          { "kind": "orders", "district": "target", "expected": 1254, "actual": 1255 }
        ],
        "from_district_id": "173",
        "to_district_id": "28",
        "manual_fix": false
      }
    }
  }
  ```

  - `reason` (`data.reason` = `data.details.reason`): `count_mismatch` |
    `remote_refused` (servis rad etdi / ulanib bo'lmadi) | `timeout` |
    `invalid_response` | `delete_failed` (tumanni o'chirish/qayta sanash);
  - `details.kind` — qadam: `orders` | `users` | `branches` (`delete_failed`
    da `null`; `count_mismatch` da — birinchi nomuvofiqlik turi);
  - `details.mismatches[]` — faqat `count_mismatch`: `district: 'source'` —
    A tumanda qoldiq (`expected: 0`), `'target'` — B jami ≠ eski B +
    ko'chirilgan; sonlar JAMI (tirik + o'chirilgan);
  - `details.timeout_ms` — faqat `timeout` (15000);
  - `details.manual_fix` — `true` bo'lsa kompensatsiya chala (qo'lda
    tuzatish oynasi), `details.stranded: [{ kind, district_id, count }]`
    (`count: null` — ID'lar noma'lum). To'liq ID ro'yxati faqat activity
    log'da.

  Gateway filtri (`AF0fvJbw`) kengaydi: `details` obyekti ichida bir daraja
  tekis ro'yxat (`mismatches`, `stranded`) ham o'tadi; chuqurrog'i baribir
  tashlanadi. 🔧 FE: «Sabab» qatorini matndan emas, `data.reason` +
  `data.details` dan quring (masalan «Sonlar mos kelmadi — buyurtmalar
  1 255 ta, kutilgan 1 254 ta», «Foydalanuvchilar ko'chirilmadi — servis 15
  soniya ichida javob bermadi»). HTTP kodini ko'rsatmang.

- [2026-10-24] ✏️ [logistics] — **birlashtirish natijasida `moved_live`**
  (vsmpTweI). `200` javobi `data`: `moved` (jami, o'chirilganlar bilan —
  avvalgidek) + yangi `moved_live: { orders, users, branches }` — faqat
  TIRIK yozuvlar, ko'chirish qadamining o'zi sanaydi (B oldin/keyin farqidan
  emas). 🔧 FE: natija oynasidagi «Ko'chirildi» ro'yxati `moved_live` dan
  (izoh «O'chirilgan yozuvlar sanalmaydi»), `target_after − target_before`
  hisobi kerak emas.

- [2026-10-24] ✏️ [activity-log] — **jurnal: `district.merge`** (ILq3WNL1).
  Muvaffaqiyatli birlashtirish endi `action: 'district.merge'` (label
  «Tuman birlashtirildi», kategoriya `logistics`, ton `green`), tavsif
  «Tuman birlashtirildi: <A> (#173) → <B> (#28)»; `old_value` — A snapshot,
  `new_value: { merged_into }`, `metadata: { moved, moved_live,
  source_before, target_before, target_after }`. `district.merge_compensation_failed`
  label'i → «Tuman birlashtirish chala qoldi» (tavsif «Tuman birlashtirish
  chala qoldi: #A → #B», `metadata.reason_code` — yuqoridagi kod). Ikkalasi
  ham `GET /activity-logs/actions` reyestrida (jurnal filtri). Eski
  `deleted` + `merged_into` yozuvlari migratsiyasiz qoladi. 🔧 FE i18n:
  ru «Район объединён» / «Объединение района не завершено», en «District
  merged» / «District merge incomplete».

- [2026-10-24] ✏️ [logistics] — **`GET /post` va `GET
  /post/courier/old-posts`: `orders_total`, `amount_total`** (tveJKICY).
  Sahifa javobiga (`data`, `total`, `page`, … yonida) ikki son qo'shildi —
  JORIY FILTR bo'yicha, barcha sahifalar: `orders_total` — pochtalardagi
  buyurtmalar (`order_quantity`) jami, `amount_total` — pochta summalari
  (`post_total_price`) jami, so'm. Imkonsiz filtr — `0`. Boshqa ro'yxatlar
  (masalan kuryerning barcha pochtalari) o'zgarmadi. 🔧 FE: `/mails/old`
  xulosa qatori (`oldMails.tsx`) — «N ta pochta · M ta buyurtma · S so'm».

- [2026-10-24] ✏️ [branch] — **`GET /transfer-batches/:id`: filial nomlari**
  (3HKvAyhm). Javobga `source_branch` va `destination_branch` — `{ id, name }`
  (`null` — filial topilmadi) qo'shildi; barcha ruxsat etilgan rollar
  (MANAGER/REGISTRATOR/BRANCH ham) ko'radi. 🔧 FE: nom uchun `GET
  branches/:id` (faqat SA/admin) chaqirmang.
- [2026-10-24] 🆕 [branch] — **`GET /transfer-batches/:id/history`**
  (3HKvAyhm; rollar `GET /transfer-batches/:id` bilan bir xil, kirish ham:
  jo'natuvchi yoki qabul qiluvchi filial). Javob `data: [{ id, batch_id,
  user_id, action, action_label, notes, created_at, user: { id, name } |
  null }]`, xronologik (eng eskisi birinchi). `action`: `CREATED` |
  `SENT` | `RECEIVED` | `CANCELLED`, `action_label` — «Yaratildi» /
  «Jo'natildi» / «Qabul qilindi» / «Bekor qilindi». 🔧 FE: «Tarix» kartasi
  shu endpointdan.

### 2026-10-24 — Bildirishnoma paketi (batch F)

- [2026-10-24] ✏️ [notification] **G085w5Qr** — Telegram guruhi nofaol sababi.
  `GET /notifications` (`data.items[]`), `GET /notifications/:id` va `PATCH /notifications/:id`
  javobida yangi maydonlar: `inactive_reason` (`'kicked' | 'left' | 'blocked_on_send' |
  'chat_not_found' | 'manual' | null`) va `inactive_at` (ISO | null). Bot guruhdan chiqarilsa/
  topilmasa sababni bot yozadi; admin `PATCH { is_active: false }` → `'manual'`;
  `PATCH { is_active: true }` → ikkalasi `null`. Migratsiyadan oldingi nofaol qatorlarda `null`.
  🔧 FE: jadval satri va «Shu tur ulangan, lekin nofaol» oynasida sabab matni
  (`kicked`/`left` — «Bot guruhdan chiqarilgan — qayta qo'shing va faollashtiring»,
  `chat_not_found` — «Guruh topilmadi — ulanishni o'chirib, qayta ulang», `manual` — «Qo'lda
  nofaol qilingan», `null` + nofaol — «Sabab noma'lum»).
- [2026-10-24] 🆕 [notification] **KJNHAlGW** — `GET /notifications/me/telegram-groups`
  (rollar: `market`, `market_operator`; `market_id` faqat tokendan — query'dagisi e'tiborsiz,
  boshqa rollar 403, biriktirilmagan operator 403). Javob `data` — har doim 2 element:
  `[{ group_type: 'create'|'cancel', linked, is_active: boolean|null, linked_at: ISO|null,
  inactive_reason: string|null }]`. `group_id`/`bot_slug` qaytmaydi.
  🔧 FE: market kabineti «Telegram guruhi» kartasi («Ulangan · since» / «Ulanmagan») va ulash
  oynasining «Guruh ulanishi kutilmoqda…» holati shu endpointni 3–5 soniyada so'raydi.
- [2026-10-24] ⚠️ [notification] **qXlFQp8Q** — guruh ID'sini qo'lda kiritish yo'li yopildi.
  `POST /notifications` → **410 Gone** (frontend iste'molchisi yo'q edi). `PATCH /notifications/:id`
  endi FAQAT `{ is_active: boolean }` (majburiy) qabul qiladi; `group_id`, `market_id`,
  `group_type`, `id` yuborilsa — 400. Guruh faqat bot havolasi orqali ulanadi
  (`POST /telegram/link-code { purpose: 'market_group' }`). 🟢 FE: hozirgi `useToggleNotification`
  (`{ is_active }`) o'zgarishsiz ishlaydi; «Tahrirlash» (guruh ID) formasi bo'lsa — olib tashlang.
- [2026-10-24] ✏️ [notification] **NwlmrcMf** — `GET /notifications/sent` har qatorida `audience`
  (tafsilot bilan bir xil shakl): `{ recipient_ids?: <son>, roles?: string[], broadcast?: true,
  include_customers?: true, segment?: {...}, recipient?: { id, name, role } }` yoki `null`.
  `recipient` — faqat bitta odamga yuborilganda. 🔧 FE: «Kimga» ustuni (`roles` → «Rol: Kuryer,
  Market», `broadcast` → «Hamma», `recipient_ids` → «Tanlangan ro'yxat», `recipient` → «Ism · Rol»),
  ostida `recipients` soni.
- [2026-10-24] ✏️ [notification] **fb4qy6bd** — kampaniya: `GET /notifications/campaigns`
  (`data.items[]`) va `GET /notifications/campaigns/:id` da `requested_at` (admin so'ragan lahza:
  belgilangan vaqt yoki darhol bo'lsa yaratilgan lahza; eski kampaniyalarda `null`),
  `requested_at_tashkent` va `quiet_hours_shifted` (boolean, eski kampaniyalarda `false`).
  `POST /notifications/campaigns` javobiga ham `requested_at` qo'shildi.
  🔧 FE (KM-8): `quiet_hours_shifted` bo'lsa «So'ralgan: `requested_at_tashkent` → tungi taqiq
  sababli `scheduled_at_tashkent` ga surildi».
- [2026-10-24] ✏️ [notification] **lkQiuyQu** — `GET /notifications/campaigns/:id/undelivered`
  (va CSV eksport): bildirishnoma kampaniyasida ham `phone` endi MASKALANGAN (`***7434`; avval
  `null`). Har `failures[]` elementida yangi `reason_code` (push: `no_subscription`,
  `push_disabled`, `subscription_expired`, `payload_too_large`, `rate_limited`, `push_rejected`,
  `push_service_error`, `network_error`, `push_failed`, `online`, `quiet_hours`, `muted`;
  boshqa kanallar — `<kanal>_reason` kodi yoki `null`). `reason` (xom matn) o'zgarmadi.
  🔧 FE (KM-7): sabab matnini `reason_code` dan tanlang (`failureReasonKey` ga yangi push kodlari).

### 2026-10-24 — Uchala tarif bo'yicha taxminiy narx (6FLyjO6j uchun)

- [2026-10-24] 🟢 [logistics] — yangi `POST /delivery/quote/by-tariff` (rollar `POST /delivery/quote` bilan bir xil):
  body `{ items: [{ product_id } | { weight_kg, length_cm, width_cm, height_cm, volumetric_enabled }], express? }`,
  javob `{ quotes: { city, center, address }, unmeasured_product_ids }` — har biri `POST /delivery/quote` natijasi
  shaklida (`total`, `billableKg`, `volumetricKg`, `extraKg`, `tariff`…), faol versiyasi yo'q tarif — `null`.
  🔧 FE: mahsulot formasidagi «Taxminiy yetkazish narxi» bloki (hudud hali ma'lum emas) shu endpointdan oladi.

### 2026-10-24 — Yetkazish narxi dvigateli: `POST /delivery/quote` + admin tariflar/sozlamalar (DAqXPeSy)

- [2026-10-24] 🆕 [gateway/logistics] — yetkazish narxi endi FORMULA bilan
  hisoblanadi (elchipochta.uz kalkulyatori bilan AYNI: hajmli vazn
  U×K×B/5000, 0.1 kg qadam bilan yuqoriga, birinchi kg bazada, har qo'shimcha
  kg, express × 1.4, jami 500 ga karrali). ⚠️ Hali SOTUV oqimiga ulanmagan —
  buyurtmaning `market_tariff` i avvalgidek market profilidan (KmWO9gTA).

  **`POST /delivery/quote`** — FAQAT hisoblaydi, hech narsa yozmaydi.
  Rollar: superadmin, admin, manager, registrator, operator, logist, branch,
  market (market — faqat O'Z mahsulotlari; begonasi 404). HTTP 200.

  ```json
  {
    "items": [
      { "product_id": "42", "quantity": 2 },
      { "weight_kg": 1.2, "length_cm": 30, "width_cm": 22, "height_cm": 15 }
    ],
    "from_region_id": "1",
    "to_district_id": "77",
    "where_deliver": "center",
    "express": false,
    "pickup_count": 0
  }
  ```

  - `items[]` — BITTA jo'natma (og'irlik va hajmlar qo'shiladi, baza bir
    marta). Har element YO `product_id` (o'lchov catalog'dan; o'lchov
    maydonlari bilan birga — 400), YO `weight_kg` (majburiy) + ixtiyoriy
    L/W/H (uchalasi birga) + `volumetric_enabled`. `quantity` sukut 1. 1–200 element.
  - `from_*` / `to_*` — `region_id` yoki `district_id` (kamida bittasi har
    tomonda; ikkalasi berilsa mos bo'lishi shart). Ikkala uchi ham shahar
    zonasida (Toshkent SHAHRI; Toshkent viloyati — yo'q) → `city` tarifi,
    `where_deliver` e'tiborsiz; aks holda `center` / `address`.
  - Javob `data`: `tariffId`, `base`, `perExtraKg`, `daysMin`, `daysMax`,
    `actualKg`, `volumetricKg`, `billableKg`, `basis` (`weight`|`volume`|null),
    `extraKg`, `extra`, `subtotal`, `expressFee`, `pickupFee`, **`total`**
    (500 ga karrali — UI qayta YAXLITLAMAYDI; pickup KIRMAYDI),
    `totalWithPickup` (kalkulyator jami), `unmeasuredItems`,
    `missingDimensionItems`, `estimated`, `unmeasured_product_ids`,
    `missing_dimension_product_ids`, `route`, `tariff` (versiya), `settings_id`.
  - O'lchovsiz mahsulot narxni jimgina 0 qilmaydi: `estimated: true` va
    ro'yxatlar — formada «N ta mahsulotda o'lchov yo'q, narx taxminiy»
    ogohlantirishi shundan (6NYcXvGy). Narx buyurtma payload'iga
    YUBORILMAYDI (order DTO uni qabul qilmaydi).
  - Xatolar: 400 (validatsiya), 404 (viloyat/tuman/mahsulot), 409 (faol
    tarif/sozlama yo'q), 503 (catalog javob bermadi), 504.

  **Admin (faqat superadmin, admin; boshqa rol — 403):**
  - `GET /delivery/tariffs?tariff_id=&limit=` → `data.current`
    (`{ city, center, address }` — hozir amaldagi versiya) + `data.versions`
    (yangisi tepada; `is_current`, `is_scheduled`).
  - `POST /delivery/tariffs` `{ tariff_id, base_price, extra_per_kg,
    days_min, days_max, valid_from? }` → 201. Narx o'zgarishi — YANGI
    versiya (eski o'chirilmaydi); `valid_from` kelajakda — rejalashtirilgan,
    o'tmishda — 400. Jurnal: `logistics.delivery_tariff_created`.
  - `GET /delivery/pricing-settings` / `PATCH /delivery/pricing-settings`
    (qisman: `volumetric_divisor`, `first_kg_included`, `min_billable_kg`,
    `billable_step_kg`, `round_to`, `pickup_fee`, `pickup_free_from_count`
    (null — hech qachon tekin emas), `express_multiplier`). PATCH yangi
    versiya yozadi; hech narsa o'zgarmasa — versiya ham, jurnal ham yo'q.
    Jurnal: `logistics.delivery_pricing_settings_updated` (eski/yangi qiymat).
  - Boshlang'ich qiymatlar: city 35 000 + 4 000/kg (1 kun), center
    40 000 + 4 000/kg (1–2 kun), address 60 000 + 5 000/kg (2–3 kun);
    pickup 20 000, 10+ posilka tekin (saytdagi 8 000 — eski, GiR4WoBl).
  - Viloyat qatorida yangi maydon `is_city_zone` (`GET /region`, `GET /region/:id`).

  → Frontend: superadmin «Yetkazish tariflari» sahifasi (jadval + yangi
  versiya formasi + sozlamalar), buyurtma formasidagi «Yetkazish narxi
  (taxminiy)» bloki (6NYcXvGy) — `POST /delivery/quote`, debounce bilan.
### 2026-10-24 — Foydalanuvchilar paketi (batch A)

- [2026-10-24] ✏️ [gateway/identity] **kGIjOciz** — `GET /users` har
  qatorida va `GET /users/:id` javobida filial obyektidan tashqari
  `branch_id: string | null` ham (`branch: { id, name } | null` — 2026-10-23
  dan, YEThmZBn). Qiymat `branch.id` bilan bir xil; filialsiz rol,
  biriktirilmagan yoki filial xizmati javob bermasa — `null`.
  🔧 FE: /all-users «Filial» ustuni va SA/admin detal sarlavhasi
  `branch?.name` dan; filtr/solishtirish uchun `branch_id`.

- [2026-10-24] ✏️ [gateway/identity] **2CBnPAeg** — menejerning
  `GET /users` ro'yxati: filial ko'lami (kuryer va filial roli faqat menejer
  filialiga biriktirilganlar; boshqa rollar to'liq) endi identity
  so'rovida. `meta.total`, `meta.totalPages`, `meta.totalUsers` va
  `meta.countsByRole` butun ko'lam bo'yicha, sahifalashdan OLDIN (ilgari
  sahifadan keyin filtrlanib, `total` sahifada qolgan qatorlar soniga teng
  edi va `countsByRole` ko'lamsiz edi). `?role=courier` tabi soni
  `countsByRole.courier` bilan bir xil; `?role=branch` ham endi ko'lamda.
  Superadmin/admin uchun o'zgarish yo'q.
  🔧 FE: menejerda tab sonlarini yashirish shart emas — `countsByRole` dan
  chizing.

- [2026-10-24] 🆕 [gateway/identity] **yA31z7Rr** — `GET /users` yangi
  query `telegram_linked=true|false` (katta-kichik harf farqsiz): `true` —
  Telegram boti ulangan, `false` — ulanmagan (qatordagi `telegram_linked`
  bilan aynan bir xil qoida). Boshqa filtrlar (`role`, `status`, `search`,
  `region_id`, menejer ko'lami) bilan AND; `meta.total` / `countsByRole`
  filtrdan keyin, sahifalash server tomonda. Bo'sh qiymat — filtr yo'q;
  boshqa qiymat — **400** `"telegram_linked faqat true yoki false bo'lishi mumkin"`.
  Ixtiyoriy `meta.telegram_linked_counts` qo'shilmadi (chip sonlari kerak
  bo'lsa — alohida so'rov `?telegram_linked=…&limit=1` → `meta.total`).
  🔧 FE: «Barchasi · Ulangan · Ulanmagan» chiplari shu parametrni yuborsin
  (joriy sahifani frontendda filtrlamang).

- [2026-10-24] ✏️ [identity] **x6IO746K** — market operatori marketi:
  - `GET /users` qatorlari va `GET /users/:id`: `role = market_operator`
    bo'lsa `market: { id, name } | null` (market o'chirilgan / topilmagan /
    biriktirilmagan — `null`). Boshqa rollarda `market` kaliti YO'Q. Faqat
    `id` va `name` — token, tariflar yo'q (GvL6ZFAd). Sahifa uchun bitta
    so'rov (N+1 yo'q).
  - `GET /auth/my-profile` (N13): operatorga `market: { id, name,
    add_order } | null`.
  🔧 FE: /all-users operator qatorida «Filial» o'rnida `market.name`
  (telefon kartasida «· Baraka Shop»); operator kabinetida market nomi va
  `add_order` — `my-profile.market` dan.

- [2026-10-24] ✏️ [gateway/identity] **DtKKY0V8** — kuryer `district_id`:
  - `POST /couriers` (`CreateCourierRequestDto`) — yangi ixtiyoriy
    `district_id: string | null` (raqamli satr). Tuman mavjud va kuryer
    viloyatiga (filial viloyati) tegishli bo'lishi kerak; viloyati yo'q (HQ)
    kuryerda — faqat mavjudligi. Xatolar: **400** `"district_id raqamli ID
    bo'lishi kerak"`, **400** `"Tuman topilmadi"`, **400** `"Tuman
    foydalanuvchining viloyatiga tegishli emas"`, **503** logistika javob
    bermasa — kuryer yaratilmaydi. Berilmasa / `null` — tumansiz.
  - `PATCH /users/:id` (`UpdateAdminRequestDto` / identity `UpdateUserDto`)
    — `district_id` 2026-10-23 dan bor (YEThmZBn), qoida bir xil;
    o'zgarish yo'q.
  🔧 FE (FY-5): kuryer yaratish formasida tuman tanlovi `district_id` bilan
  yuborilsin.

- [2026-10-24] ✏️ [gateway/identity] **9444UAa8** — `GET /customers/suggest`
  endi qo'shimcha raqam (`extra_number`) bo'yicha ham topadi (asosiy
  telefondagi kabi normallashtirilgan raqamlar; eski formatdagi yozuvlar ham).
  Har taklifda yangi maydon `matched_by: "phone" | "extra_number" | "name"`
  (ustuvorlik: asosiy telefon). Qo'shimcha raqam bo'yicha topilgan mijoz ham
  market doirasidan o'tadi — shu marketda buyurtmasi bo'lmasa taklif
  qilinmaydi (admin — doirasiz). Ichki `identity.customer.search` RPC'ga
  ixtiyoriy `match_extra_number: true` qo'shildi; buyurtmalar ro'yxati
  qidiruvi uni yubormaydi — natijasi o'zgarmagan.
  🔧 FE (hiqRNhkI): `matched_by === "extra_number"` bo'lsa qatorda
  «Qo'shimcha raqam: {extra_number}» belgisi (desktop ro'yxati va telefon
  varaqasi); taxmin qilmang.

### 2026-10-24 — «Buyurtmalar paketi (batch B)»: extra-cost so'rovchi/raqam, market operatori ruxsatlari, SA/admin biriktirish, transfer-batches jami

- [2026-10-24] ✏️ [order] — `GET /orders/extra-cost-approvals` (va
  `POST /orders/extra-cost-approvals/:id/approve|reject` javobidagi
  `data.approval`) — har bir so'rovga YANGI maydonlar (0Ngp09FG):

  ```json
  {
    "order_id": "76",
    "order_number": "EL-100076",
    "requested_by_user_id": "301",
    "requested_by_role": "courier",
    "requested_by": { "id": "301", "name": "Ali Kuryer" }
  }
  ```

  `order_number` — mijozga ko'rinadigan raqam (ichki `order_id` emas).
  `requested_by.name` — identity'dan; javob bermasa yoki foydalanuvchi
  o'chirilgan bo'lsa `null` (ro'yxat baribir qaytadi). Kuryerning o'z 202
  javobida (`approval_required`) `requested_by.name` doim `null`. Eski
  maydonlar o'zgarmagan.
  🔧 FE (`ExtraCostApprovals.tsx`): `№{order_id}` → `order_number`,
  «rol · #user_id» → `requested_by.name ?? requested_by_role · #id`.

- [2026-10-24] ✏️ [order] — `GET /orders/extra-cost-approvals`
  MARKET_OPERATOR uchun ochildi, FAQAT o'qish (6QLF7nst): faqat o'zi
  biriktirilgan market (identity `user.market_id`) so'rovlari; marketga
  biriktirilmagan operator — 403 «Operator hech qaysi marketga
  biriktirilmagan». `approve` / `reject` operatorga avvalgidek 403.
  🔧 FE (MO-8): operator kabinetida ro'yxatni ko'rsating, «Tasdiqlash /
  Rad etish» tugmalarini yashiring.

- [2026-10-24] ✏️ [order] — `GET /orders/markets/:marketId/new`
  MARKET_OPERATOR ga ochildi (nCAFnqIe, tanlov: backend yo'li —
  `GET /orders?status=new` ga o'tish shart emas): `:marketId` operator
  marketi bo'lishi shart; boshqa market — 403 «market_operator role cannot
  query other market_id», biriktirilmagan — 403. Javob market roli bilan bir
  xil (filial `source='branch'` buyurtmalarisiz, kuryer tarifi/ulushi va
  filial ulushisiz).

- [2026-10-24] ✏️ [order] — `POST /orders` MARKET_OPERATOR ga ochildi
  (OfRSoRUX, ega qarori MO-S3 — qo'lda yaratish): market server tomonda
  (operator marketi); tanadagi `market_id` E'TIBORSIZ (400 emas — jimgina
  ustidan yoziladi, market roli bilan bir xil); marketga biriktirilmagan
  operator — 400. `operator` bo'sh bo'lsa server operator ismini yozadi,
  `operator_id` — operatorning o'zi (komissiya AI yo'li bilan bir xil).
  `Idempotency-Key` ishlaydi. Javob — market proyeksiyasi. Market
  `add_order: false` bo'lsa — 400. Qo'shimcha (N11): `GET /region`,
  `GET /district` ham MARKET_OPERATOR ga ochildi (forma uchun).
  🔧 FE (MO-7): operatorga «Qo'lda» tugmasini oching; `market_id`
  yubormang (yuborilsa e'tiborsiz).

- [2026-10-24] ✏️ [order/logistics] — `POST /orders/assign-to-courier`
  SUPERADMIN/ADMIN ga ochildi (1gxmqLj5, (a) yo'l). Body'ga ixtiyoriy
  `branch_id` (satr) qo'shildi:

  ```json
  { "order_ids": ["201", "202"], "courier_id": "55", "branch_id": "20" }
  ```

  SA/admin uchun qoidalar: barcha orderlar BITTA filialda (aks holda 400
  «aralash filialdan»); kuryer AYNAN shu filialning COURIER a'zosi (aks
  holda 400 «Courier ushbu filialga COURIER sifatida biriktirilmagan»);
  `branch_id` berilsa — orderlar filialiga mos bo'lishi kerak (400
  «Tanlangan filial …»). Holat/kuryer/tashqi posilka qoidalari menejerniki
  bilan bir xil. Menejer/registrator xulqi o'zgarmagan (`branch_id` ularga
  e'tiborsiz).
  🔧 FE (`/dispatch`): SA/admin uchun «Biriktirish» ni qayta oching; filial
  tanlansa `branch_id` ni yuboring, kuryerlar ro'yxatini shu filialdan oling.

- [2026-10-24] 🔧 [branch/order] — `GET /transfer-batches` statussiz yoki
  `status=PENDING`: `meta.total` / `meta.totalPages` endi HAQIQIY jami
  (15N7AHkp). Bir yo'nalishdagi (manba, manzil, yo'nalish, hudud) PENDING
  partiyalardan faqat eng yangisi qaytadi — yig'ish SQL'da, sahifalar
  orasida takror yo'q. Tartib: `createdAt DESC, id DESC`. Javob shakli
  o'zgarmagan.
  🔧 FE: /returns «jami N ta paket» va sahifalash, /batches «Yangi» /
  «Qaytarilgan» tab sonlari `total`/`totalPages` dan to'g'ri ishlaydi;
  `fetchAllTransferBatches` dagi «bo'sh sahifagacha yurish» aylanmasini
  `totalPages` ga qaytarsa bo'ladi.

### 2026-10-24 — Moliya va boshqalar paketi (batch C) (guzrGySp, su4IYGCN, Is1zvHN7, yiFTzkzH, AF0fvJbw, ISeuwhfr, R6R8BLGA)

- [2026-10-24] ✏️ [gateway] — **xato javobida ixtiyoriy `data`** (AF0fvJbw).
  Servis xatoni sabab/son bilan tashlasa, konvertga `data` qo'shiladi — FAQAT
  uch kalit, tozalangan holda:

  ```json
  {
    "statusCode": 400,
    "message": "Bu tumanda 5 ta buyurtma, 1 ta filial bor, shuning uchun uni o'chirib bo'lmaydi. …",
    "data": {
      "reason": "district_in_use",
      "usage": { "orders": 5, "users": 0, "branches": 1, "transfer_batches": 0 }
    },
    "trace_id": "…"
  }
  ```

  - `reason` — mashina kodi (`^[a-z][a-z0-9_]{0,63}$`; matnni emas, shuni
    tekshiring). Hozir yuboriladiganlari: `district_in_use`
    (`DELETE /district/:id`), `region_has_districts`, `region_in_use`
    (`DELETE /region/:id`; `usage` da `posts` ham bor);
  - `usage` — `{ kalit: son }` (bog'langan yozuvlar soni);
  - `details` — tekis obyekt yoki tekis obyektlar ro'yxati (≤ 50), qiymatlar
    faqat satr/son/boolean/null.

  Boshqa kalitlar (masalan `hint`, `post_id`, `blocked`), stack va ichki
  xabarlar CHIQMAYDI; hech biri qolmasa `data` umuman yo'q — konvert
  avvalgidek `{ statusCode, message, code?, trace_id? }`. 🔧 FE: `data`
  ixtiyoriy deb o'qing (`error.response.data.data?.reason`); o'chirish
  oynasida sonlarni matndan emas, `data.usage` dan oling.
- [2026-10-24] 🆕 [logistics] — `GET /district/:id/usage` (ADMIN, SUPERADMIN)
  → `data: { orders, users, branches }` (Is1zvHN7) — tumanga bog'langan
  O'CHIRILMAGAN buyurtma/foydalanuvchi (mijoz/kuryer/market)/filial soni;
  `DELETE /district/:id` 400 javobidagi `data.usage` bilan AYNI sanoq.
  Hammasi 0 → o'chirsa bo'ladi. 400 — `id` raqam emas; 404 — tuman yo'q;
  503 — order/identity/branch servislaridan biri javob bermadi (sonlar
  taxmin qilinmaydi, "0" ko'rsatmang). 🔧 FE: o'chirish/birlashtirish
  oynasini ochishda shu bilan oldindan ko'rsating.
- [2026-10-24] ✏️ [finance] — `GET /finance/financial-balance/top-impacts`
  `data.items[]` qatorlarida `created_by_user: { id, name, role } | null`
  (guzrGySp) — `financial-balance/history` bilan bir xil (avtomatik yozuvda
  `null`). 🔧 FE: Balans → Tahlil «Kiritgan» ustunida `#id` o'rniga
  `created_by_user.name`.
- [2026-10-24] ✏️ [investor] — `GET /investors/me/investments`
  `data.summary.range_amount: number` (su4IYGCN) — `from_date`/`to_date`
  oralig'idagi investitsiyalar yig'indisi (ro'yxat filtri bilan bir xil
  chegaralar, sahifadan qat'i nazar; oraliq berilmasa `total_amount` ga
  teng; oraliqda yozuv yo'q — `0`). `total_amount` avvalgidek butun davr.
  Xuddi shu maydon admin ro'yxatlarida ham bor (`GET /investments`,
  `GET /investors/:investor_id/investments`) — o'sha umumiy hisob.
- [2026-10-24] ✏️ [markets] — `GET /markets` MANAGER/REGISTRATOR/BRANCH
  ko'rinishi: `{ id, name, status, phone_number, tariff_home, tariff_center,
  default_tariff }` (yiFTzkzH; tarif yo'q bo'lsa `null`). Login, kassa,
  sozlamalar avvalgidek yo'q; COURIER — `{ id, name, status }` (o'zgarmagan).
  🔧 FE (CS-E): buyurtma yaratishda uyga/markazga narxni shu maydonlardan
  ko'rsating.
- [2026-10-24] ✏️ [search] — `GET /search` market operatori uchun (ISeuwhfr):
  buyurtma hujjatlari endi BIRIKTIRILGAN MARKETI bo'yicha (ilgari operator
  hech qaysi buyurtmani topmasdi). Market identity `user.market_id` dan
  olinadi (so'rov parametri yo'q); biriktirilmagan bo'lsa buyurtma chiqmaydi,
  boshqa natijalar (mahsulot, pochta, hudud) avvalgidek. Javob shakli
  o'zgarmagan.
- [2026-10-24] 🟢 [gateway] — skaner route'lari rate limiti (R6R8BLGA):
  `GET /scan/:token`, `POST /orders/receive`, `POST /orders/scan-assign` —
  per-IP limit 60 → **300/daqiqa** (`SCAN_THROTTLE_LIMIT`, global
  `THROTTLE_LIMIT` dan past emas). Hisoblagich avvalgidek IP + route bo'yicha
  (filial bitta IP ortida bir nechta telefon skanerlasa 429 olmasin). Boshqa
  route'lar o'zgarmagan. FE o'zgarishi shart emas.

### 2026-10-24 — «Sessiyalar»: chiqarilgan qurilma SHU ZAHOTI login sahifasiga (socket `auth:session_revoked`) (Notion «Elchi Pochta» #3)

- [2026-10-24] 🆕 [gateway/realtime] — sessiya yopilganda o'sha qurilmaning
  ochiq socketlari darhol xabar oladi va server tomonidan uziladi. Ilgari
  qurilma faqat keyingi HTTP so'rovida (401 → refresh 401 → login) bilardi;
  socket ulangan bo'sh tab bir necha daqiqa ekranda qolardi.

  **Hodisa** (namespace `/realtime`, faqat `sid` li token bilan ulangan
  socketlarga — login/refresh tokenlari; Telegram Mini App / bot tokenida
  `sid` yo'q):

  ```json
  // event: "auth:session_revoked"
  { "session_id": "3f2b8c1e-6a4d-4e7b-9c10-2d5f7a8b9c0d", "reason": "revoked_by_owner" }
  ```

  `reason`:
  - `revoked_by_owner` — egasi boshqa qurilmadan «Chiqarish» yoki «Boshqa
    barcha qurilmalardan chiqish» (`DELETE /auth/sessions/:id`,
    `POST /auth/sessions/revoke-others`);
  - `password_changed` — parol almashtirildi: o'zi (`PATCH /auth/my-profile`
    — joriy qurilmadan BOSHQA hammasi) yoki admin tikladi (`PATCH /users/:id`
    — o'sha foydalanuvchining HAMMA qurilmasi);
  - `logout` — shu sessiya «Chiqish» qildi (`POST /auth/logout`): AYNI
    sessiyaning boshqa tablari ham chiqadi; «Chiqish» bosgan tabning o'ziga
    ham keladi — u allaqachon chiqyapti, e'tiborsiz qoldirsa bo'ladi;
  - `security_reset` — server yopdi (parol / telefon / rol almashgan,
    bloklangan yoki o'chirilgan akkaunt — soatlik tozalashda yoki shu
    qurilma refresh qilganda).

  **Uzish:** hodisadan ~250 ms keyin server socketni uzadi —
  socket.io-client `disconnect` hodisasi `reason = "io server disconnect"`
  bilan keladi va mijoz O'ZI QAYTA ULANMAYDI (qo'lda `socket.connect()`
  chaqirmang). Hodisa har doim uzishdan OLDIN keladi. Boshqa qurilmalar va
  boshqa sessiyalar socketlariga tegilmaydi.

  **Ulanishni rad etish:** yopilgan sessiya tokeni bilan ulanish (masalan,
  kick paytida tarmoq uzilgan bo'lsa va keyin qayta ulansa) HTTP bilan bir
  xil qoida bo'yicha tekshiriladi va rad etiladi — avval `error` hodisasi,
  keyin server uzadi:

  ```json
  // event: "error"
  { "message": "Session revoked", "code": "SESSION_REVOKED" }
  ```

  Soxta / muddati o'tgan token — avvalgidek `error`, endi `code` bilan:
  `{ "message": "Unauthorized", "code": "UNAUTHORIZED" }` (`message`
  o'zgarmagan). `connected` hodisasiga yangi maydon: `{ user_id, roles,
  session_id }` (`sid` siz tokenda `session_id: null`).

  🔧 FE (`shared/lib/realtime.ts`):
  1. `socket.on('auth:session_revoked', ({ session_id, reason }) => …)` —
     `session_id` joriy tokenning `sid` i bo'lsa (yoki tekshirmasdan — server
     faqat shu sessiyaga yuboradi): access tokenni va auth holatini tozalang,
     refresh QILMANG, login sahifasiga o'ting va
     «Sessiyangiz boshqa qurilmadan yopildi» deb ko'rsating
     (`reason: 'logout'` — xabarsiz chiqish; `password_changed` — «Parol
     o'zgartirildi, qayta kiring» deyish mumkin);
  2. `socket.on('error', e => e?.code === 'SESSION_REVOKED' && …)` — xuddi
     shu chiqish oqimi; `UNAUTHORIZED` — avvalgidek (token yangilab qayta
     ulanish);
  3. `disconnect` `reason === 'io server disconnect'` dan keyin avtomatik
     qayta ulanishni yoqmang (1-banddagi chiqish allaqachon ishlagan).

  HTTP xulqi o'zgarmagan: yopilgan sessiya tokeni keyingi so'rovda 401
  «Session revoked», refresh ham 401 — socket ulanmagan tab avvalgidek shu
  yo'l bilan chiqadi.


### 2026-10-24 — Mahsulot o'lchovi (MH-3, 9fHyFp3y) + shtrix kod / Elchi kodi (hY7uacJu)

- [2026-10-24] ⚠️ [catalog] — `POST /product` (multipart) endi o'lchovni
  MAJBURIY qiladi (MH-S1): `weight_kg` (kg, ko'pi bilan 3 kasr, `1,5` ham
  qabul qilinadi), `length_cm`, `width_cm`, `height_cm` (sm, butun son).
  Chegaralar: 0.001..1000 kg, 1..1000 sm (ega tasdiqlaguncha). Bittasi
  yo'q, bo'sh, `null` yoki noto'g'ri (`ikki`, `-5`, `30.5`, `1e2`) — 400.
  Ixtiyoriy: `volumetric_enabled` (`true`/`false`, `1/0`, `on/off`;
  berilmasa — `true`), `barcode`. **Lockstep deploy:** hozirgi forma faqat
  `name` + `image` yuboradi — backend 6FLyjO6j (forma) bilan BIRGA chiqmasa,
  UI'dan mahsulot yaratish 400 bilan sinadi; teskarisi ham (eski backend
  yangi maydonlarni `forbidNonWhitelisted` bilan 400 qiladi). 🔧 FE: 6FLyjO6j
  formasi — to'rtta maydon majburiy, raqamlar satr bo'lib ketishi mumkin.
- [2026-10-24] ✏️ [catalog] — `PATCH /product/:id` va `PATCH /product/my/:id`
  shu maydonlarni ixtiyoriy qabul qiladi (market / operator ham o'z
  mahsulotining o'lchovi va kodini tuzata oladi). O'lchov FAQAT yangi qiymat
  bilan almashtiriladi: `weight_kg` / `length_cm` / ... uchun `null` yoki
  `''` — 400. 🔧 FE: o'zgarmagan yoki bo'sh o'lchov maydonini PATCH'da
  UMUMAN yubormang. Uzunlik/kenglik/balandlik — uchalasi yoki hech biri
  (o'lchovsiz eski mahsulotga faqat bittasini yuborish — 400).
- [2026-10-24] ✏️ [catalog] — mahsulot javoblarida (`GET /product`,
  `/product/:id`, `/product/my-products`, `/product/market/:id`, create /
  update) yangi maydonlar: `weight_kg` (son | null), `length_cm`,
  `width_cm`, `height_cm` (butun | null), `volumetric_enabled` (bool),
  `barcode` (satr | null), `sku_code` (`ELC-P-000123`, avtomatik,
  o'zgarmas; body'da yuborilsa — 400). Eski va hamkor yaratgan mahsulotlarda
  o'lchov `null` («o'lchov kutilmoqda»).
- [2026-10-24] 🟢 [catalog] — `barcode`: EAN/UPC/GTIN nazorat raqami
  tekshiriladi (noto'g'ri — 400), market ichida yagona (409, xabarda band
  qilgan mahsulot nomi), `''` / `null` — kodsiz (PATCH'da tozalash). GTIN
  **kanonik** shaklda saqlanadi va javobda shunday qaytadi: UPC-A (12 xona)
  va GTIN-14 → 13 xonali EAN shakli (`036000291452` → `0036000291452`),
  UPC-E (8 xona, 0/1 bilan) → kengaytirilgan UPC-A ning shu shakli
  (`04963406` → `0049000006346`; skaner UPC-E ni 8 xona yoki UPC-A qilib
  yuborsa ham bitta mahsulot topiladi), GTIN-8 → 8 xona; GS1 DataMatrix
  («Asl belgisi») / GS1 QR'dan GTIN
  ajratiladi; zavod QR matni aynan saqlanadi; `ELC-P-…` bu maydonga
  yozilmaydi. Raqamni SATR sifatida yuboring (JSON raqami — 400).
- [2026-10-24] 🆕 [catalog] — `GET /product/by-code/:code` (skaner): `ELC-P-…`
  (registrga befarq, nolsiz ham) — `sku_code`; boshqasi — `barcode`
  (8/12/13/14 xonali skan, jumladan UPC-E, va DataMatrix ham kanonik
  qiymatni topadi). Javob
  `{ data: Product[], total, matched_by: 'sku_code' | 'barcode' | null }`;
  topilmasa 200 + `data: []` (404 emas). Rollar — `GET /product/:id` bilan
  bir xil; market — faqat o'zi (boshqa `market_id` — 403), market operatori —
  biriktirilgan marketi (biriktirilmagan — 400), xodim — ixtiyoriy
  `?market_id=`. Kod 1..512 belgi; `encodeURIComponent` bilan yuboring (QR
  matnida `/` bo'lishi mumkin). Kartada `/products/by-code` deb yozilgan —
  haqiqiy yo'l `/product/by-code/:code`. 🔧 FE: openapi qayta generatsiya
  (`CatalogGatewayController_findByCode`, x-roles).
- [2026-10-24] 🟢 [catalog] — `GET /product?search=` endi aniq `ELC-P-…` va
  shtrix kod (kanonik) bo'yicha ham topadi; global qidiruv (`/search`)
  kodlarni teg sifatida OLMAYDI (faqat nom).
### 2026-10-23 — «Sessiyalar»: yangi qurilma 48 soat boshqalarni chiqara olmaydi; parol almashtirish boshqa qurilmalarni darhol chiqaradi (Notion «Elchi Pochta» #3)

- [2026-10-23] ⚠️ [auth] — "Telegram'dagidek" 48 soatlik qulf: joriy
  sessiya shu qurilmadan BIRINCHI kirilganiga (`first_logged_in_at`; shu
  qurilma qayta kirsa o'zgarmaydi) 48 soat to'lmagan bo'lsa u BOSHQA
  sessiyalarni yopa olmaydi — eskisini ham, yangisini ham. Barcha rollar
  uchun. `DELETE /auth/sessions/:id` va `POST /auth/sessions/revoke-others`
  → **403**, hech narsa yopilmaydi:

  ```json
  {
    "statusCode": 403,
    "message": "Xavfsizlik uchun yangi qurilmadan boshqa sessiyalarni chiqarib bo'lmaydi — 25.10.2026 12:00 (Toshkent) dan keyin mumkin",
    "code": "SESSION_TOO_NEW",
    "available_at": "2026-10-25T07:00:00.000Z",
    "trace_id": "7d0c2a4e-1b2f-4c3d-9e8f-0a1b2c3d4e5f"
  }
  ```

  `code` — mashina o'qiydigan kod (matnni emas, shuni tekshiring);
  `available_at` — qachondan mumkin (ISO, UTC; = `first_logged_in_at` + 48
  soat; matndagi vaqt Toshkent bo'yicha, daqiqa yuqoriga yaxlitlangan).
  Boshqa xatolarning konverti o'zgarmagan (`{ statusCode, message,
  trace_id? }`). ESKI sessiya (≥ 48 soat) yangisini chiqara oladi — o'g'ri
  yangi qurilmadan egani chiqara olmaydi, ega esa uni chiqaradi. «Chiqish»
  (`POST /auth/logout`, o'z sessiyasi) qulfsiz. Yangi: qulf yoqilganda `sid`
  siz token (Telegram Mini App) bilan `DELETE /auth/sessions/:id` → 400
  «Joriy sessiya aniqlanmadi — qayta kiring» (revoke-others avvaldan shunday).
  Muddat serverda sozlanadi (`SESSION_REVOKE_LOCK_HOURS`, sukut 48; `0` —
  o'chiq) — FE raqamni qattiq yozmasin, `available_at` dan foydalansin.
- [2026-10-23] ✏️ [auth] — `GET /auth/sessions` `data` ga ikki yangi
  maydon (eskilari joyida):
  - `can_revoke_others: boolean` — joriy sessiya hozir boshqalarni yopa
    oladimi;
  - `revoke_available_at: string | null` — qachondan (ISO); hozir mumkin
    bo'lsa yoki joriy sessiya aniqlanmasa (`sid` siz token) — `null`.

  ```json
  {
    "statusCode": 200,
    "message": "success",
    "data": {
      "active_count": 2,
      "can_revoke_others": false,
      "revoke_available_at": "2026-10-25T07:00:00.000Z",
      "sessions": [
        { "id": "3f2b8c1e-…", "status": "active", "first_logged_in_at": "2026-10-23T07:00:00.000Z", "current": true, "…": "…" },
        { "id": "9a1c2b3d-…", "status": "active", "first_logged_in_at": "2026-09-01T05:00:00.000Z", "current": false, "…": "…" }
      ]
    }
  }
  ```

  🔧 «Sessiyalar» bo'limi: `can_revoke_others === false` bo'lsa
  «Chiqarish» va «Boshqa sessiyalardan chiqish» tugmalarini o'chirib (disabled)
  izoh ko'rsating: «Xavfsizlik uchun yangi qurilmadan boshqa sessiyalarni
  {revoke_available_at → Toshkent vaqti} dan keyin chiqarish mumkin. Shoshilinch
  bo'lsa — parolni almashtiring». Baribir 403 `SESSION_TOO_NEW` kelsa (masalan,
  sahifa eskirgan) — `available_at` bilan xuddi shu izoh, ro'yxatni yangilang.
- [2026-10-23] ⚠️ [auth/identity] — parol almashtirish boshqa qurilmalarni
  DARHOL chiqaradi (yangi qurilma egasi uchun «qochish yo'li» — 48 soatlik
  qulfga bog'liq emas):
  - `PATCH /auth/my-profile` `{ password }` (o'zi): joriy sessiyadan BOSHQA
    barcha sessiyalar shu zahoti yopiladi — ularning access tokeni keyingi
    so'rovdayoq 401 «Session revoked», refresh ham 401. JORIY qurilma
    ishlashda davom etadi, refresh ham ishlaydi (ilgari o'z parolini
    almashtirgan qurilma ham ~1 soatdan keyin login sahifasiga chiqardi).
    `sid` siz token (Telegram Mini App) bilan — hammasi yopiladi;
  - `PATCH /users/:id` `{ password }` (superadmin / admin / menejer boshqa
    foydalanuvchi parolini tiklaydi): o'sha foydalanuvchining BARCHA
    sessiyalari darhol yopiladi (ilgari ular ~1 soatgacha ishlab turardi).
    `:id` — o'zi bo'lsa, `my-profile` dagidek joriy sessiya qoladi;
  - parol bilan birga login telefoni ham almashsa — avvalgidek hammasi,
    joriy ham.

  Javob shakli avvalgidek (`{ statusCode: 200, message: 'User yangilandi',
  data: <user> }`), parol almashganda qo'shimcha `sessions_revoked: <n>` —
  nechta sessiya yopildi. Parol almashtirish uchun eski parol so'ralmaydi
  (avvalgidek). 🔧 FE: o'z parolini almashtirgandan keyin qayta login
  talab qilmang (sessiya saqlanadi); muvaffaqiyat xabarida «Boshqa
  qurilmalardan chiqildi: {sessions_revoked} ta» deyish mumkin, keyin
  «Sessiyalar» ro'yxatini yangilang. OTP / «parolni unutdim» oqimi yo'q
  (OTP faqat `login` va `phone_verify`).

### 2026-10-23 — Rollback «Bekor qilish» sotilgan buyurtmadan (y2RarzlT); kuryer filiali va tumani (YEThmZBn)

- [2026-10-23] ✏️ [identity] — `GET /users/:id` javobida yangi maydon
  `branch: { id, name } | null` — kuryer / menejer / registrator / filial
  xodimi biriktirilgan filial (`branch_users`). Biriktirilmagan, filial
  o'chirilgan yoki filial xizmati javob bermasa — `null` (javob baribir 200);
  boshqa rollarda doim `null`. `region` avvalgidek. 🔧 FE: kuryer tafsilotida
  sarlavha «Kuryer · {branch.name}» va «Profil ma'lumotlari → Filial» shu
  maydondan (hozir menejer ko'rinishida ko'ruvchining O'Z filiali
  ko'rsatiladi).
- [2026-10-23] ✏️ [identity] — `GET /users` ro'yxatining HAR qatorida ham
  `branch: { id, name } | null` (`/users/:id` dagi bilan bir xil qoida:
  kuryer / menejer / registrator / filial xodimining eng so'nggi faol
  biriktiruvi; filial o'chirilgan yoki biriktirilmagan — `null`; boshqa
  rollar — `null`). Filial sahifadagi qatorlar uchun BITTA so'rov bilan
  olinadi. Filial xizmati javob bermasa (≈3 s) yoki xato bersa ro'yxat
  baribir 200 — hamma qatorda `branch: null` (ro'yxat yiqilmaydi). `meta`,
  filtrlar va sahifalash o'zgarmagan. 🔧 FE: superadmin ro'yxatidagi
  «Filial» ustuni va telefonda «telefon · filial» — `row.branch?.name`
  (`null` → «—»).
- [2026-10-23] ✏️ [identity] — `PATCH /users/:id` endi `district_id` qabul
  qiladi (raqamli satr, masalan `"41"`, yoki `null` — tozalash); ilgari 400
  (forbidNonWhitelisted). Tuman mavjud va foydalanuvchining viloyatiga
  (`region_id`) tegishli bo'lishi kerak: yo'q tuman — 400 «Tuman topilmadi»;
  boshqa viloyat tumani — 400 «Tuman foydalanuvchining viloyatiga tegishli
  emas»; raqamli satr emas — 400; logistika javob bermasa — 503 (saqlanmaydi).
  Viloyati yo'q foydalanuvchida (mijoz) — faqat mavjudligi tekshiriladi.
  Viloyat bu maydon bilan O'ZGARMAYDI (kuryer hududi — faqat «Boshqa filialga
  o'tkazish»; o'tkazishda tuman tozalanadi). Javobda `data.district_id`.
  `PATCH /auth/my-profile` (o'zini tahrirlash) da oddiy foydalanuvchi uchun
  `district_id` e'tiborsiz (tarif kabi). 🔧 FE: tuman tanlovi —
  `GET /district?region_id=<user.region_id>`; joriy qiymat `user.district_id`.

- [2026-10-23] ✏️ [order] — `POST /orders/rollback/:id` + `{ target_status:
  'cancelled' }` (va kuryerning `'cancelled_sent'`) endi sotilgan / to'langan
  / qisman to'langan / yopilgan (`sold` / `paid` / `partly_paid` / `closed`)
  buyurtmada ham ishlaydi → 200 `message: 'Order CANCELLED holatiga
  qaytarildi'` (`cancelled_sent`: avvalgidek pochta javobi). Ilgari 400
  «Invalid status transition: sold -> cancelled» edi. Pul `'waiting'` ga
  qaytarishdagi bilan AYNAN bir xil qaytariladi: sotuv kassa oyoqlari
  (market / kuryer / filial), qo'shimcha xarajat, sotuvda marketga berilgan
  summa va sotuv foydasi (P&L CORRECTION); settlement qatori tozalanadi.
  Buyurtma: `status: 'cancelled'`, `sold_at: null`, `to_be_paid: 0`,
  `sale_collectible_amount: null`; `paid` / `partly_paid` dan —
  `paid_amount: 0`. Kim va qaysi holatdan qaytara olishi O'ZGARMAGAN
  (kuryer/menejer — sold/cancelled; superadmin — yana closed/paid/partly_paid;
  HQ'ga yetgan pul — hamma uchun 400). 🔧 FE: o'zgarish shart emas —
  `RollbackOrderDialog` allaqachon `target_status` yuboradi va
  muvaffaqiyatdan keyin pul keshlarini yangilaydi.
- [2026-10-23] 🟢 [order] — noto'g'ri status o'tishi xabari endi o'zbekcha:
  400 «Buyurtma holatini o'zgartirib bo'lmaydi: <eski> -> <yangi>» (ilgari
  «Invalid status transition: <eski> -> <yangi>»). Xatoni matndan emas,
  `statusCode` dan aniqlang; toast'da `message` ni o'zgarishsiz ko'rsatish
  mumkin.
### 2026-10-23 — Kvitansiya yetkazish metrikasi: `GET /telegram/dm-delivery` (2crjWf7v)

- [2026-10-23] 🆕 [notification] — `GET /telegram/dm-delivery` (Bearer,
  FAQAT superadmin; boshqa rol — 403; faqat o'qish) — «Yetkazish metrikasi:
  kvitansiya yuborilgan/yetgan nisbati». Ma'lumot saqlangan
  `notifications.delivery.telegram` dan (restart'da yo'qolmaydi).
  - Query (hammasi ixtiyoriy): `from`, `to` — ISO 8601; faqat sana bo'lsa
    Toshkent kuni (`to` — shu kun oxirigacha). Sukut — oxirgi 30 kun.
    `type` — `finance.payment_received` (sukut; to'lov kvitansiyasi: kuryer
    — «Pul qabul qilindi» 👍/❗️, market — «To'lov qabul qilindi») |
    `finance.payment_disputed` (kuryer e'tirozi, menejerga) |
    `finance.cash_reminder` (kassa eslatmasi, kuryerga). Boshqa tur, buzuq
    sana, `from >= to` yoki ortiqcha parametr → 400.
  - 200: `{ statusCode: 200, message: 'success', data: { type, from, to,
    totals, skipped_reasons, by_role, days } }`. `from`/`to` — ISO (UTC)
    haqiqiy chegara (`to` kirmaydi). `totals`, `by_role[]` (`role`:
    `courier` | `market` | `manager` | … | `unknown`, alifbo bo'yicha) va
    `days[]` (`day`: `YYYY-MM-DD` Toshkent, o'sish tartibida, bo'sh kunlar
    yo'q) — bir xil maydonlar: `total` (DM so'ralgan qabul qiluvchilar),
    `sent` (Telegram qabul qildi — yetdi), `failed` (urinildi, xato:
    bloklagan / chat yo'q), `pending` (navbatda), `skipped` (ataylab
    yuborilmadi: Telegram ulanmagan, botni bloklagan, o'chirib qo'ygan),
    `no_provider` (bot sozlanmagan), `other`, `delivery_ratio` =
    `sent / (sent + failed + pending)` (yuborilganlardan yetgani) va
    `reach_ratio` = `sent / total` (hamma qabul qiluvchidan yetgani —
    «yozildi ≠ yetadi»). Nisbatlar 0..1 (3 xona), maxraj 0 bo'lsa `null`
    (0% emas — «ma'lumot yo'q» deb ko'rsating). `skipped_reasons` —
    `{ no_telegram_id: 20, bot_blocked: 3, … }` (kalitlar ochiq ro'yxat).
  - Misol: `GET /telegram/dm-delivery?from=2026-10-01&to=2026-10-23` →
    `data.totals = { total: 120, sent: 90, failed: 4, pending: 1, skipped:
    25, no_provider: 0, other: 0, delivery_ratio: 0.947, reach_ratio: 0.75 }`.
  - ⚠️ O'qilgan bildirishnomalar retention bilan (sukut 60 kun) o'chadi —
    uzoqroq davrda eski qatorlar sanoqqa kirmaydi.
  - 🔧 Frontend (alohida vazifa; maket bo'yicha ega qarori kutilmoqda —
    eng yaqin naqsh `superadmin-notifications-sms-report` «Yetkazilish»
    o'lchagichi): superadmin dashboardida kvitansiya `delivery_ratio` /
    `reach_ratio` (kerak bo'lsa `by_role` dan `courier` qatori va `days`
    trendi). OpenAPI: `TelegramGatewayController_dmDelivery`,
    `TelegramDmDeliveryResponseDto`.

### 2026-10-23 — «Tizim holati» marshrut to'qnashuvi (7s1bqOT6)

- [2026-10-23] 🟢 [gateway] — `GET /health` endi HAQIQATAN gateway liveness
  (`HealthController`): `{ status: 'ok', timestamp, service: 'api-gateway',
  ai: 'enabled'|'disabled'|'cap_exceeded'|'unknown' }` — tez, hech bir
  servisni kutmaydi. Ilgari bu yo'lni prefikssiz `LogisticsGatewayController`
  `@Get('health')` egallab olgan edi va javob `{ statusCode, message, data:
  { service: 'logistics-service', … } }` bo'lardi. logistics-service holati
  endi `GET /logistics/health` da (Public; javob shakli avvalgi `/health`
  javobi bilan bir xil). `GET /health/readiness` o'zgarmagan (14 servis,
  200 | 503). Frontend `/health` ni ishlatmaydi («Tizim holati» —
  readiness), o'zgarish shart emas.

### 2026-10-23 — «Sessiyalar»: bitta qurilma — bitta sessiya (Notion «Elchi Pochta» #3)

- [2026-10-23] ⚠️ [auth] — sessiya endi QURILMAGA bog'langan
  ("Telegram'dagidek"): bitta qurilma (`X-Device-Id`) — bitta sessiya, u
  ANIQ yopilmaguncha. Shu qurilmadan qayta login (masalan, 1 kunlik refresh
  tugab login sahifasiga chiqqanda) YANGI sessiya ochmaydi: mavjud
  sessiyaning `id` si (access token `sid`) va `first_logged_in_at` saqlanadi,
  refresh token, `expires_at` (= shu login + 1 kun), `logged_in_at`,
  `last_seen_at`, qurilma nomi, User-Agent va IP yangilanadi. Eski refresh
  token shu zahoti 401. YANGI sessiya faqat: (a) shu qurilma sessiyasi
  yopilgan bo'lsa — «Chiqish» (`POST /auth/logout`), boshqa qurilmadan
  «Chiqarish» / «Boshqa sessiyalardan chiqish» yoki xavfsizlik hodisasi
  (parol/telefon/rol almashishi, bloklash); (b) `X-Device-Id` yuborilmagan
  yoki yaroqsiz bo'lsa — avvalgidek har login alohida sessiya. Yaroqli ID:
  16–128 belgi `[A-Za-z0-9._:-]` (`crypto.randomUUID()` yoki 32 xonali hex —
  hozirgi FE shakli mos); `"undefined"`, `"null"`, qisqa qiymat — yaroqsiz
  (sessiyada `device_id: null`). Boshqa foydalanuvchi AYNI `X-Device-Id`
  bilan kirsa — uning alohida sessiyasi. Login / refresh javobi shakli
  o'zgarmagan; refresh avvalgidek rotatsiya qilinmaydi va uzaymaydi. 🔧
  `X-Device-Id` ni parol va OTP login so'rovlarida yuborishda davom eting;
  ID chiqishda o'chirilmasin (u foydalanuvchi emas, qurilma belgisi).
- [2026-10-23] ✏️ [auth] — `GET /auth/sessions` kontrakti (qo'shimcha
  maydonlar, eski maydonlar joyida):
  - ro'yxatda endi barcha OCHIQ (yopilmagan) sessiyalar — muddati
    o'tganlari ham; har qatorda yangi `status: 'active' | 'expired'` va
    `first_logged_in_at`. `active` — ishlayapti (refresh muddati o'tmagan,
    parol o'sha). `expired` — refresh muddati o'tgan yoki parol almashgan,
    lekin qurilma chiqmagan → UI «Qayta kirish kerak» (shu qurilmadan login
    AYNI sessiyani tiklaydi, boshqa qurilmadan «Chiqarish» uni butunlay
    yopadi);
  - `logged_in_at` endi OXIRGI login vaqti (avval — sessiya ochilgan vaqt),
    `first_logged_in_at` — shu qurilmadan birinchi login;
  - `active_count` — FAQAT `status: 'active'` lar soni (`expired` sanalmaydi);
  - tartib: joriy (`current: true`) birinchi → `active` → `expired` (har
    guruh `last_seen_at` bo'yicha yangisi tepada), ko'pi bilan 50 ta;
  - muddati 90 kundan ko'p oldin o'tgan sessiyalar avtomatik o'chiriladi
    (avval 30 kun) — ro'yxatdan ham yo'qoladi.

  ```json
  {
    "statusCode": 200,
    "message": "success",
    "data": {
      "active_count": 1,
      "sessions": [
        {
          "id": "3f2b8c1e-6a4d-4e7b-9c10-2d5f7a8b9c0d",
          "status": "active",
          "device_name": "Windows 11 · Chrome 154",
          "device_id": "0b6f3c52-8d0e-4f4a-9a3b-6c1d2e3f4a5b",
          "user_agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) … Chrome/154.0",
          "ip": "203.0.113.7",
          "first_logged_in_at": "2026-10-01T06:40:00.000Z",
          "logged_in_at": "2026-10-23T05:10:00.000Z",
          "last_seen_at": "2026-10-23T07:55:12.000Z",
          "expires_at": "2026-10-24T05:10:00.000Z",
          "current": true
        },
        {
          "id": "9a1c2b3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
          "status": "expired",
          "device_name": "Samsung SM-A515F · Android 13 · Chrome 155",
          "device_id": "f3a9c2d1-0b7e-4c55-9e21-7d4c3b2a1f00",
          "user_agent": "Mozilla/5.0 (Linux; Android 13; SM-A515F) … Mobile",
          "ip": "198.51.100.20",
          "first_logged_in_at": "2026-10-05T12:00:00.000Z",
          "logged_in_at": "2026-10-20T09:30:00.000Z",
          "last_seen_at": "2026-10-21T08:45:00.000Z",
          "expires_at": "2026-10-21T09:30:00.000Z",
          "current": false
        }
      ]
    }
  }
  ```

  🔧 «Sessiyalar» bo'limi: `status === 'expired'` qatorga «Qayta kirish
  kerak» belgisi (vaqt sifatida `last_seen_at`; «Birinchi kirgan» —
  `first_logged_in_at`, «Oxirgi kirgan» — `logged_in_at`); sarlavhadagi faol
  sessiyalar soni — `active_count`. «Boshqa sessiyalardan chiqish» tugmasi
  sharti endi `sessions.some((s) => !s.current)` (avval `active_count > 1`),
  chunki u `expired` sessiyalarni ham yopadi.
- [2026-10-23] ✏️ [auth] — `DELETE /auth/sessions/:id` va
  `POST /auth/sessions/revoke-others` `expired` sessiyalarni ham yopadi (ular
  ham foydalanuvchi qurilmalari); javob shakli o'zgarmagan, `revoked` /
  `session_ids` ularni ham o'z ichiga oladi. Yopilgan qurilma keyingi
  login'da YANGI sessiya oladi.
- [2026-10-23] 🟢 [gateway] — `X-Device-Name`: boyroq nom yuborish mumkin,
  masalan `Samsung SM-A515F · Android 13 · Chrome 155`, `Windows 11 · Chrome
  154`, `iPhone 15 · iOS 18 · Safari` (tavsiya ≤80 belgi; `encodeURIComponent`
  bilan — kirill / maxsus belgilar uchun). Server ko'rinmas va yo'nalish
  (bidi) belgilarini olib tashlaydi, boshqaruv belgilarini bo'shliqqa
  almashtiradi, bo'shliqlarni qisqartiradi va 128 belgigacha kesadi; bo'sh
  qolsa yoki yuborilmasa — User-Agent'dan («Telefon · Android · Chrome»).
  Sessiyada OXIRGI login paytidagi nom ko'rinadi. 🔧 Login (parol / OTP) va
  refresh so'rovlarida `X-Device-Id` bilan birga yuborish.


### 2026-10-22 — Boshqa sessiyalardan chiqish; kassa xarajatida kategoriya majburiy (Notion «Elchi Pochta» #3, #1)

- [2026-10-22] 🆕 [auth] — `DELETE /auth/sessions/:id` (Bearer, istalgan rol) —
  «Sessiyalar» ro'yxatidagi BOSHQA qurilma sessiyasini yopish (`:id` —
  `GET /auth/sessions` dagi `id`). Tana yo'q; kim va joriy sessiya faqat
  JWT'dan. 200: `{ statusCode: 200, message: 'Sessiya yopildi', data:
  { revoked: 1, session_ids: ['<id>'] } }`. Xatolar (`{ statusCode, message,
  trace_id? }`): 400 «Sessiya identifikatori noto'g'ri» (UUID emas); 400
  «Joriy sessiyani bu yerdan yopib bo'lmaydi — «Chiqish» tugmasidan
  foydalaning» (`current: true` qator — uning uchun `POST /auth/logout`); 404
  «Sessiya topilmadi yoki allaqachon yopilgan» (begona / yo'q / avval
  yopilgan); 401 «Session revoked» — so'rov yuborgan sessiyaning o'zi yopilgan.
- [2026-10-22] 🆕 [auth] — `POST /auth/sessions/revoke-others` (Bearer,
  istalgan rol, tana yo'q) — «Boshqa sessiyalardan chiqish»: joriy
  sessiyadan boshqa HAMMASI yopiladi, joriy qurilma ishlashda davom etadi.
  200 (201 emas): `{ statusCode: 200, message: 'Boshqa sessiyalardan
  chiqildi', data: { revoked: <n>, session_ids: [...] } }`; boshqa sessiya
  bo'lmasa ham 200 — `message: "Boshqa faol sessiya yo'q"`, `revoked: 0`.
  400 «Joriy sessiya aniqlanmadi — qayta kiring» — token'da `sid` yo'q
  (Telegram Mini App yoki deploy'dan oldingi token); 401 «Session revoked».
- [2026-10-22] ✏️ [auth] — chiqarilgan qurilma DARHOL chiqib ketadi (access
  token muddati tugashini kutmaydi): uning keyingi so'rovi 401 `{ statusCode:
  401, message: 'Session revoked' }` (odatda darhol; bir nechta gateway
  instansi bo'lsa ko'pi bilan ~30 soniya), keyin `POST /auth/refresh` ham 401 «Invalid refresh
  token». `POST /auth/logout` dan keyin shu sessiyaning boshqa tablaridagi
  token ham darhol 401; logout javobida qo'shimcha `data.session_ids`
  (qo'shimcha maydon, eski shakl buzilmagan). 🔧 Mavjud 401 → refresh →
  muvaffaqiyatsiz bo'lsa login sahifasi oqimi yetarli (refresh qayta-qayta
  urinmasin). «Sessiyalar» bo'limida: har `current: false` qator yonida
  «Chiqarish» (`DELETE /auth/sessions/:id`), umumiy «Boshqa sessiyalardan
  chiqish» tugmasi (`POST /auth/sessions/revoke-others`, faqat `active_count
  > 1` bo'lsa); muvaffaqiyatdan keyin `GET /auth/sessions` qayta yuklansin.
  `current: true` qatorga «Chiqarish» ko'rsatilmasin (400).
- [2026-10-22] ⚠️ [finance] — `PATCH /finance/cashbox/spend` da
  `expense_category_id` endi MAJBURIY (raqamli satr, `GET
  /finance/cashbox/expense-categories` dan). Yo'q / bo'sh / raqam emas → 400
  `{ statusCode: 400, message: 'Xarajat kategoriyasini tanlang' }`;
  o'chirilgan / mavjud bo'lmagan → 400 «Xarajat kategoriyasi topilmadi yoki
  o'chirilgan — ro'yxatdan faol kategoriya tanlang» (avvalgidek). `comment`
  IXTIYORIY (backendda avvaldan ham shunday edi). `PATCH /cashbox/fill`
  o'zgarmagan (kategoriya qabul qilmaydi). 🔧 Kassa → xarajat oynasida
  kategoriya tanlash majburiy, izoh maydoni ixtiyoriy.

### 2026-10-21 (kechki) — Kassa xarajati kategoriyalari, akkaunt sessiyalari (Notion «Elchi Pochta» #1, #3)

- [2026-10-21] 🆕 [finance] — kassa xarajati kategoriyalari
  (`/finance/cashbox/expense-categories`):
  - `GET` — SUPERADMIN, ADMIN, MANAGER; `data.items[]` = `{ id, name,
    description, sort_order, is_deleted, created_by, updated_by, created_at,
    updated_at }`, `sort_order` bo'yicha. `?include_deleted=true` faqat
    superadmin uchun (o'chirilganlar oxirida). Boshlang'ich 17 ta kategoriya
    bazaga yozilgan (Ovqatlanish … Qaytarilgan pullar).
  - `POST` / `PATCH :id` / `DELETE :id` — faqat SUPERADMIN. `POST { name
    (1–100), description? (≤500), sort_order? }`, `PATCH` — shu maydonlardan
    istalgani (`description: null|''` tozalaydi). `DELETE` — yumshoq o'chirish
    (`is_deleted: true`), tarixdagi nom saqlanadi. Takror nom → 409, topilmadi
    → 404.
- [2026-10-21] ✏️ [finance] — `PATCH /finance/cashbox/spend` da ixtiyoriy
  `expense_category_id` (raqamli satr). Faol bo'lmagan / yo'q kategoriya → 400
  «Xarajat kategoriyasi topilmadi yoki o'chirilgan — ro'yxatdan faol kategoriya
  tanlang». Berilmasa xarajat avvalgidek yoziladi. `PATCH /cashbox/fill`
  bu maydonni rad etadi (400). Kassa tarixi qatorlarida (`GET
  /finance/history`, `/finance/history/:id`, `/finance/cashbox/main` →
  `cashboxHistory`, spend javobi) yangi `expense_category_id: string|null` va
  `expense_category_name: string|null` (nom yozilgan paytdagi nusxa —
  kategoriya keyin o'zgarsa ham tarix o'zgarmaydi). 🔧 Kassa → xarajat
  oynasiga kategoriya tanlash (ro'yxat GET dan), superadmin uchun kategoriyalarni
  boshqarish ekrani, tarixda kategoriya nomi.
- [2026-10-21] 🆕 [auth] — `GET /auth/sessions` (Bearer, istalgan rol) —
  FAQAT so'rovchining o'z faol sessiyalari: `data = { active_count,
  sessions: [ { id, device_name, device_id, user_agent, ip, logged_in_at,
  last_seen_at, expires_at, current } ] }`, `last_seen_at` bo'yicha
  yangisi tepada, ko'pi bilan 50 ta. `last_seen_at` refresh'da yangilanadi
  (ilova ochiq bo'lsa ~soatiga bir). 🔧 Profil/Sozlamalarda «Sessiyalar» bo'limi
  (faol sessiyalar soni, qurilma, kirgan va oxirgi faollik vaqti, «Shu qurilma»
  belgisi). Qurilma nomi hozir User-Agent'dan — aniqroq nom uchun so'rovlarda
  `X-Device-Name` / `X-Device-Id` yuborish mumkin.
- [2026-10-21] ⚠️ [auth] — har login endi ALOHIDA sessiya: bitta akkauntga bir
  nechta qurilmadan bir vaqtda kirish mumkin, yangi login boshqa qurilmalarni
  chiqarib yubormaydi. `POST /auth/logout` faqat JORIY sessiyani yopadi
  (javob shakli o'zgarmagan). Parol/telefon/rol almashsa, akkaunt bloklansa
  yoki o'chirilsa — barcha sessiyalar yopiladi. Access token'da yangi `sid`
  claim'i. Token muddatlari: access 1 soat, refresh 1 kun (prod'da avvaldan
  shunday). Deploy paytida kirib turgan foydalanuvchilar chiqib ketmaydi.

### 2026-10-21 — Sotish oynasida «Marketga to'langan summa» chegarasi (uguUEhin)

- [2026-10-21] 🔧 [order] — buyurtma javoblarida (`GET /orders`,
  `GET /orders/:id`, `GET /orders/courier/orders`, enrich qilingan barcha
  ro'yxatlar) yangi `sale_market_paid_max: number | null`. Faqat `waiting`
  buyurtmada to'ladi: hozir TO'LIQ sotilsa sotuvchi `sell {paidAmount}` ga
  kirita oladigan buyurtma bo'yicha chegara, QO'SHIMCHA XARAJATDAN OLDIN —
  sotuvdagi formula bilan aynan bir xil: `max(total_price − paid_online_amount
  − market_tarif, 0) − paid_amount`. Boshqa holatlarda va tarifni aniqlab
  bo'lmasa — `null`. Sabab: sotuvgacha `to_be_paid` 0 turadi, shuning uchun
  oyna doim «0 so'mdan oshmasin» deb to'g'ri summani ham xato ko'rsatardi.
  🔧 `SellModal.tsx:215`: `getMarketPaidMax(order.sale_market_paid_max ??
  order.to_be_paid, effectiveExtraCost)`. Market kassasi qarzi bo'yicha yakuniy
  chegara avvalgidek sotuvning 400 xabarida.

### 2026-10-19 — Dalil fayllari baytlari, market buyurtma tarixi, bot jurnali (YEVhU6XK, Ho5qcDn4, f2Ud5tju)

- [2026-10-19] ✏️ [logistics] — `GET /post/return-requests/list`: guruhdagi
  `courier` endi faqat `{ id, name, phone_number }` (VfgcnxDa oq ro'yxati bilan
  bir xil). Ilgari identity'ning to'liq qatori (`username`, `salary`,
  `tariff_*`, `commission_*`, `settings`, `created_by`…) menejer brauzeriga
  chiqardi. 🟢 `returnMails.tsx` faqat shu uch maydonni ishlatadi.

- [2026-10-19] 🆕 [file] — `GET /files/:key/content` (JWT): fayl BAYTLARI
  gateway orqali, `Content-Type` fayl turidan. Ruxsat `GET /files/:key` bilan
  AYNAN bir xil: maxfiy kalit (`proof-`, `expense-`, …) — xodim rollari yoki
  faqat o'z buyurtmasining dalili (market/kuryer), aks holda 403; fayl
  topilmasa 404. `entities/order/api/proofFiles.ts` shu yo'lni allaqachon
  chaqiradi (`responseType: "blob"`) — prod'da imzolangan URL MinIO'ning ichki
  manzilini berib, dalil rasm/videosi ochilmasdi. 🟢 frontendda o'zgarish shart
  emas.
- [2026-10-19] ✏️ [order] — `GET /orders/:id/tracking`: `market` roli endi faqat
  O'Z buyurtmasining tarixini oladi (`market_id === sub`, boshqa market → 403).
  Market javobida har hodisaning `actor` i `{ id, name, role }` ga
  qisqartiriladi (`username`, `phone_number` yo'q); xodim rollari javobni
  avvalgidek oladi. 🟢 `OrderTracking` (`canRoleViewTracking` da `market` bor)
  o'zgarishsiz ishlaydi.
- [2026-10-19] 🟢 [audit] — Telegram bot webhook'i (`POST
  /telegram/webhook/:botSlug`) mashina yo'li: bot amallari qatorlarida
  (`tg_callback`, `tg_linked`) endi `ip` / `user_agent` / `device_*` YO'Q —
  ilgari Telegram/ichki IP va "Python-urllib" qurilma bo'lib yozilardi.

### 2026-10-17 (kechki) — Menejer kassasida kvitansiya javobi, extra-cost muddati (2crjWf7v, 1tnpaIqd)

- [2026-10-17] 🔧 [finance] — `payment_ack` endi menejerning kuryer kassasi
  sahifasi chaqiradigan sahifalangan tarixda ham bor (`GET
  /finance/cashbox/user/:id?with_history=true&page&limit&cashbox_type=couriers`
  → `data.history[]`; `cashbox_type`siz chaqiruvda faqat kuryer kassasining
  `courier_payment` qatorlarida). Ilgari bu yo'lda maydon kelmasdi —
  `/payments/cash-detail/:id?type=courier` da belgi chiqmasdi.
- [2026-10-17] ✏️ [order] — qo'shimcha xarajat so'rovida yangi
  `auto_approve_at: string | null` — kutilayotgan (`pending`) so'rov shu
  vaqtgacha javobsiz qolsa avtomatik tasdiqlanadi
  (`EXTRA_COST_AUTO_APPROVE_MINUTES`). Avtomatik tasdiq o'chiq yoki so'rov
  yopilgan — `null`. 🔧 Market kabinetida muddatni ko'rsatish.
- [2026-10-18] 🔧 [finance] — `GET /finance/history/:id`: menejer endi o'z filiali
  KURYERINING kassa yozuvini ham ochadi (ro'yxat bilan bir xil qoida). Ilgari
  `/payments/cash-detail/:id?type=courier` da yozuv tafsiloti 403 edi.

### 2026-10-17 — Kuryer kvitansiyasi javobi kassa tarixida (2crjWf7v)

- [2026-10-17] ✏️ [finance] — Kuryer kassasi tarixi (`GET
  /finance/cashbox/user/:id?cashbox_type=couriers`, `GET
  /finance/cashbox/my-cashbox` kuryer uchun) — `source_type:
  "courier_payment"` qatorlarida endi `payment_ack`: `"confirmed"` (kuryer
  botda «👍 Tasdiqlayman» bosgan), `"disputed"` («❗️ Noto'g'ri»), `null`
  (javob yo'q). Boshqa qatorlarda maydon yo'q. 🔧 To'lovlar tarixida
  `disputed` → «Noto'g'ri» (danger), `confirmed` → «Tasdiqlangan» (success)
  belgisi.

### 2026-10-17 — Skan Mini App (MWYaqprw) va ommaviy yopish isboti (j9KFyqlS)

- [2026-10-17] 🆕 [telegram] — Skan Mini App'i uchun backend tayyor. 🔧 Yangi
  ekran `/tg/scan` (v2, maket `courier-scan-active`):
  1. Ochilganda `window.Telegram.WebApp.initData` → `POST /auth/telegram
     { init_data }` → `{ accessToken }` (30 daqiqa, refresh yo'q). initData
     bo'lmasa yoki 401 — kamera ekrani ochilmaydi.
  2. Har skan → `POST /orders/scan-assign { qr_token }` (shu JWT bilan).
     ✏️ Muvaffaqiyatli javobda endi `data.order`: `{ id, order_number, status,
     total_price, address, district, region, market, customer: { name,
     phone_number } }` — tuman va mijozni darhol ko'rsating (alohida `GET
     /orders/:id` shart emas). Qidiruv yiqilsa `data.order` bo'lmaydi, skan
     baribir o'tgan. Xato (boshqa filial / boshqa kuryerniki / noto'g'ri holat)
     — `message` ni ko'rsating va oqimni to'xtatmang.
  3. «✅ Tayyor» → `POST /telegram/scan/done { order_ids: [...] }` (1..200,
     faqat kuryer) → `{ accepted, ignored }`; botga "N ta buyurtma qabul
     qilindi" + «📋 Topshiriqlarim» xabari tushadi. So'ng
     `Telegram.WebApp.close()`.
  4. iOS: `getUserMedia` ishlamasa `Telegram.WebApp.showScanQrPopup` zaxira yo'li.
  Ekran chiqqach prod `.env` ga `TELEGRAM_SCAN_WEBAPP_URL=https://admin.elchipochta.uz/tg/scan`
  yoziladi — shunda bot `/ishim` da «📷 Skaner» tugmasini ko'rsatadi (hozir bo'sh).
- [2026-10-17] 🟢 [order] — `/courier-bulk` isbot (j9KFyqlS): `POST
  /orders/sell/:id` va `POST /orders/cancel/:id` allaqachon `multipart/form-data`
  da `proof` faylini qabul qiladi (`withUploadedProof`). 🔧 `handleFinalize` da
  isbot talab qiladigan market buyurtmalari uchun `proof` uzatilsin (market
  `expense_proof_conditions`), isbotli buyurtmalarda parallellik 2.
- [2026-10-17] 🆕 [audit] — `X-Request-Source` sarlavhasi (CORS ruxsat
  berilgan): slug (`[a-z][a-z0-9-]{1,31}`) `activity_logs.metadata.request_source`
  ga tushadi. 🔧 `/courier-bulk` ommaviy sotish/bekor so'rovlarida
  `X-Request-Source: courier-bulk` yuborilsin — jurnalda ommaviy amal oddiy
  bittalikdan ajraladi. Bot so'rovlari o'zi `telegram-bot` bilan belgilanadi.

### 2026-10-17 — Prod e2e (superadmin UI) topilmalari

- [2026-10-17] 🔧 [notification] — "Xabar yuborish" sahifasi Telegram kanali
  belgilansa "Telegram uchun marketni tanlang" deb to'xtatadi. Backend endi
  (TgYRqaTk) market/guruh tanlanmasa Telegram'ni qabul qiluvchining SHAXSIY
  chatiga yuboradi (ulanmagan — `skipped`). 🔧 Bu validatsiyani olib
  tashlang: market tanlansa — guruhga, tanlanmasa — shaxsiy DM.
- [2026-10-17] 🔧 [identity] — Profil sahifasida "Telegram'ni ulash" yo'q:
  `POST /users/me/telegram/link-code` (deep-link) va `DELETE /users/me/telegram`
  ishlatilsin; market/operator/kuryer botdan foydalanishi shunga bog'liq.
- [2026-10-17] 🟢 [notification] — "Bildirishnoma qo'shish" oynasi FE
  `.env` dagi `VITE_TELEGRAM_NOTIFICATION_BOT_USERNAME` ni so'raydi — prod
  frontend build'iga bot username qo'shilsin.

### 2026-10-17 — Market Telegram guruhi kartalari (ysBqD9Nx, h9newLsd)

- [2026-10-17] 🆕 [identity] — `PATCH /markets/:id/telegram-group-pii`
  `{ tg_group_show_customer_pii: boolean }` (SUPERADMIN, ADMIN, MARKET —
  market faqat o'zinikini, boshqasi 403). Market obyektida yangi maydon
  `tg_group_show_customer_pii` (sukut `true` — ega qarori). 🔧 Market
  sozlamalari sahifasida "Telegram guruhida mijoz ismi va telefoni
  ko'rinsin" kaliti (o'chirilsa — ism yo'q, telefon niqoblangan).
- [2026-10-17] 🟢 [notification] — yangi tur `telegram.group_member_joined`
  (marketga: guruhga yangi a'zo qo'shildi; o'chirib bo'lmaydi). Activity
  log'da yangi amallar: `notification.tg_group_card`,
  `notification.tg_group_member_joined` (registry'da yorliq bor).

### 2026-10-17 — Bot bildirishnoma yadrosi va moliya xabarlari (rzGKtE9N, TgYRqaTk, VICfJuoi, 2crjWf7v)

- [2026-10-17] 🆕 [finance] — `POST /finance/cashbox/payment/courier/:id/ack`
  `{ ack: 'confirmed' | 'disputed', comment?: string (≤500) }` — faqat
  COURIER, `:id` — kuryer kassasidagi to'lov (cashbox_history) qatori. FAQAT
  audit yozuvi: kassa qoldig'i o'zgarmaydi. Javob `{ payment_id, ack,
  already }` (takror → 200 `already: true`; boshqa kuryerniki → 404). Bot
  tugmalari shuni chaqiradi; 🟢 kuryer kabinetida ixtiyoriy "Tasdiqlayman /
  Noto'g'ri" tugmalari ham shu endpoint bilan qilinishi mumkin.
- [2026-10-17] ✏️ [finance] — kassa tarixi qatorlarida (kuryer kassasidagi
  `courier_payment` chiqim qatorlari) yangi maydon `courier_ack: 'confirmed' |
  'disputed' | null`. 🔧 Kuryer kassasi / to'lovlar hisobotida `disputed` —
  qizil "❗️ E'tiroz" belgisi, `confirmed` — "👍".
- [2026-10-17] 🟢 [notification] — yangi turlar: `finance.payment_disputed`
  (menejer / filial boshlig'iga, HIGH), `finance.cash_reminder` (kuryerga,
  kuniga bir marta). `finance.payment_received` endi Telegram kanalida ham;
  matni boyidi (market: sana + hisob qoldig'i oldin → keyin; kuryer: "Qabul
  qildi: <xodim>. Qoldiq: …"). `GET /notifications/types` avtomatik ko'rsatadi.
- [2026-10-17] 🟢 [notification] — `notification.dispatch` ayni `request_id`
  bilan takrorlansa javob `{ dispatched: 0, duplicate: true }` (ikkinchi
  xabar yo'q). Frontend `client_request_id` naqshi o'zgarmaydi.
- [2026-10-17] ⚠️ [notification] — `POST /notifications/send` (qo'lda guruh
  relay'i) — ESKIRGAN (`deprecated`): yangi ekranlar `POST /notifications`
  (dispatch) dan foydalansin.

### 2026-10-17 — Qo'shimcha xarajat: atomik qaror, avtomatik tasdiq, Telegram DM (DuST9k8j, 1tnpaIqd)

- [2026-10-17] ✏️ [order] — `POST /orders/extra-cost-approvals/:id/reject` —
  yangi ixtiyoriy `reason`: `TOO_EXPENSIVE | NOT_AGREED | NO_PROOF | DUPLICATE`
  (boshqa qiymat → 400). 🔧 Rad etish modalida erkin matn o'rniga shu ro'yxat
  (izoh ixtiyoriy qoladi).
- [2026-10-17] ✏️ [order] — approval obyektida yangi maydonlar:
  `auto_approved: boolean`, `reject_reason: string | null`.
  `GET /orders/extra-cost-approvals?auto_approved=true` — avtomatik
  tasdiqlanganlar filtri. 🔧 Ro'yxat va buyurtma tarixida "⏱ avtomatik
  tasdiqlangan" belgisi + alohida filtr.
- [2026-10-17] ⚠️ [order] — qaror endi atomik: parallel/takroriy qaror —
  400 "Bu so'rov allaqachon yakunlangan" (avval ikkinchi qaror ham yozilardi).
  🔧 Bu xabarni xato emas, "allaqachon hal qilingan" deb ko'rsatib ro'yxatni
  yangilang.
- [2026-10-17] 🆕 [notification] — yangi turlar: `order.extra_cost_requested`,
  `order.extra_cost_reminder`, `order.extra_cost_auto_approved` (marketga,
  in-app + realtime + Telegram). 🔧 Ikonka/yorliq; bosilganda tasdiq
  sahifasiga (`data.approval_id`).

### 2026-10-17 — Telegram bot: kuryer oqimi (h9newLsd, MO2MLPGo, z2FRwu2c, 4BirMSVp, VICfJuoi)

- [2026-10-17] 🟢 [bot] — kuryer botda: `/ishim` (bugungi topshiriqlar
  kartalari: Sotildi / Bekor / Yetkazib bo'lmadi / Ortga, tasdiq qadami,
  yopiq sabablar ro'yxati, isbot rasm/video), `/kun` (kunlik hisobot),
  `/kassa`; market: `/balans`. Bot yangi endpoint ishlatmaydi — panel
  endpointlari kuryer/market JWT'si bilan. Frontend o'zgarishi shart emas.
- [2026-10-17] 🆕 [notification] — yangi tur `courier.daily_report` (in-app +
  Telegram). 🔧 Bildirishnomalar ro'yxatida shu tur uchun ikonka/yorliq
  ("Kunlik hisobot"); `data.telegram_buttons` — faqat Telegram uchun, panelda
  e'tiborsiz qoldiring.
- [2026-10-17] 🟢 [bot] — "🌐 Kabinetda ochish" tugmasi
  `${ELCHI_CABINET_URL}/orders?search=<id>` ga olib keladi. 🔧 Buyurtmalar
  sahifasi `?search=` query parametrini qidiruv maydoniga qo'yib ochsin.

### 2026-10-17 — Telegram bog'lash, RBAC va Mini App kirishi (6jXw0DDr, 4TfLyTrL, 9uNhwTZp, td89SKXQ, 3ZfiXuaW, 5i3UZjiF, Pq2dFj8A, xC88d8kH, BreQwksC)

- [2026-10-17] 🆕 [telegram] — `POST /users/me/telegram/link-code` (har qanday
  xodim, JWT) → `{ token, purpose: 'user', expires_at, deep_link, command }`.
  Havola BIR MARTALIK, 10 daqiqa. 🔧 Profil sahifasida «Telegram'ni ulash»:
  `deep_link` ni tugma + QR qilib ko'rsating (QR — `deep_link` dan), muddat
  tugasa qayta so'rang; holat — `GET /auth/my-profile` dagi `telegram_linked`.
- [2026-10-17] 🆕 [telegram] — `DELETE /users/me/telegram` → `{ unlinked }`.
  🔧 Profilda «Uzish» tugmasi.
- [2026-10-17] 🆕 [telegram] — `POST /telegram/link-code { purpose:
  'market_group', group_type: 'create'|'cancel', market_id? }` → `deep_link`
  (`t.me/<bot>?startgroup=…`). Market — o'z marketi; market operatori — o'z
  marketi (boshqa `market_id` → 403); admin/superadmin — `market_id`
  MAJBURIY. 🔧 `NotificationFormModal` dagi qo'lda "Telegram group ID" (logdan
  chat id olish) o'rniga «Telegram guruhini ulash» havolasi/QR; ulangach
  marketga `telegram.group_connected` bildirishnomasi keladi.
- [2026-10-17] 🆕 [telegram] — `GET /telegram/stats` (admin/superadmin) →
  `[{ role, total, linked, ratio }]`. 🔧 Dashboardda "Telegram'ga ulangan
  kuryerlar / jami" ko'rsatkichi.
- [2026-10-17] 🆕 [auth] — `POST /auth/telegram { init_data }` (Mini App,
  `window.Telegram.WebApp.initData` xom satri) → `{ accessToken,
  access_token_expires_at, user }`, 30 daqiqa, refresh token va cookie YO'Q
  (muddat tugasa qayta initData bilan). 401 — imzo noto'g'ri / eskirgan /
  akkaunt bog'lanmagan ("avval kabinetdan ulang").
- [2026-10-17] ⚠️ [identity] — td89SKXQ: GET /users, GET /users/:id,
  GET /markets, profil va buyurtmadagi `market` obyektida `telegram_id` YO'Q;
  o'rniga `telegram_linked: boolean`. 🔧 `telegram_id` ga tayangan joylar
  `telegram_linked` ga o'tsin; admin ro'yxatida "Telegram ulangan" ustuni.
- [2026-10-17] ⚠️ [notification] — 6jXw0DDr: `POST /notifications/connect-by-token`
  — `text` endi BIR MARTALIK guruh kodi (`market_group` javobidagi `token`);
  `group_token-…` matni 400. REGISTRATOR → 403. `POST /notifications/telegram/link`
  ham bir martalik kod beradi (10 daqiqa, avval 15 daqiqa qayta ishlatiluvchi).
- [2026-10-17] 🟢 [bot] — guruhda matnli `group_token-…` endi ulamaydi;
  shaxsiy chatda buyruqlar rol bo'yicha: kuryer `/ishim`, `/kun`, `/kassa`;
  market `/status`, `/balans`; bog'lanmagan chatga faqat `/start` javob beradi.

### 2026-10-16 — Telegram bot yadrosi (ZlpXb4Wh, Mvx0h1Fv, uCrzrElu, UQlmQiGT, GL2GgtEc, 9HIaV80X, bOMYoOtV)

- [2026-10-16] ⚠️ [notification] — bOMYoOtV: `POST /notifications/send` endi
  faqat `superadmin`/`admin` (REGISTRATOR → 403). 🔧 Registrator menyusidan
  "Telegram'ga yuborish" tugmasini yashiring.
- [2026-10-16] ✏️ [notification] — 9HIaV80X: `POST /notifications/send`
  natijasi: 200 — hammasi ketdi; **202 — navbatda** (Telegram 429/5xx, server
  o'zi qayta yuboradi — xabar yo'qolmaydi); 207 — aralash; 502 — hech biri
  (bot bloklangan/chiqarilgan, chat topilmadi). `data` ga `queued` (son) va
  har `results[]` elementiga `queued: true` qo'shildi. 🔧 202 ni xato emas,
  "navbatga qo'yildi" deb ko'rsating.
- [2026-10-16] ⚠️ [notification] — bOMYoOtV: `POST /notifications` va
  `PATCH /notifications/:id` da `token` maydoni olib tashlandi (yuborilsa
  400). Javoblarda `has_token` YO'Q — o'rniga `bot_slug` (`string | null`,
  sir emas). Bot tokeni faqat server env'ida. 🔧 Formada bot tokeni maydoni
  bo'lsa — olib tashlang; `has_token` ga tayangan joylarni o'chiring.
- [2026-10-16] 🟢 [notification] — 9HIaV80X: bot guruhdan chiqarilsa/bloklansa
  ulanish avtomatik `is_active: false` bo'ladi va adminlarga
  `telegram.channel_inactive` (SYSTEM, HIGH) bildirishnomasi keladi. Qayta
  faollashtirish — `PATCH /notifications/:id { is_active: true }`.
- [2026-10-16] 🟢 [notification] — Shaxsiy chatdagi buyruqlar: `/start`,
  `/help`, `/status <raqam>` (market), `/uzish` (`/stop` ham ishlaydi).
  Market tokenini shaxsiy chatga yuborib "kirish" olib tashlandi — bog'lanish
  profildagi «Telegram'ni ulash» havolasi (`POST /notifications/telegram/link`)
  orqali. WebApp tugmasi URL'iga token QO'SHILMAYDI.
- [2026-10-16] 🟢 [gateway] — `POST /telegram/webhook/:botSlug` (Telegram uchun,
  frontend ishlatmaydi; Swagger'da yashirin).

### 2026-10-16 — P: mahsulot narxi, nom dublikati, rasm turi, ro'yxat (zRqDRLAZ, Aws1oApe, ugoDD9TT, qNwXfqLL)

- [2026-10-16] ✏️ [catalog] — zRqDRLAZ: mahsulotda yangi ixtiyoriy
  `price` (so'm, `number | null`, ko'pi bilan 2 kasr). `POST /product`,
  `PATCH /product/:id`, `PATCH /product/my/:id` qabul qiladi (multipart'da
  satr: `"125000"`, `"125 000"`; bo'sh satr yoki `null` — narxni tozalaydi;
  manfiy / 3 kasr / matn → 400). `GET /product*` javoblarida har mahsulotda
  `price` (narxsiz — `null`). 🔧 Buyurtma yaratish formasi (Step2Combined):
  rasm uchun `product.image` emas `product.image_url` (fallback ikonka bilan);
  narx satrini faqat `product.price != null` bo'lsa chizing (bo'sh "so'm"
  chiqmasin); tanlangan mahsulotlardan UMUMIY SUMMA ni
  `Σ price × quantity` bo'yicha TAKLIF qiling — operator ustiga yoza olsin
  (backend summani o'zi yozmaydi). Mahsulot formasiga "Narx" maydoni.
- [2026-10-16] ⚠️ [catalog] — Aws1oApe: bir marketda mahsulot nomi endi
  registr va bo'shliqlarga befarq noyob: "Telefon" bor bo'lsa "telefon",
  "  TELEFON  " → **409** ("... nomli mahsulot allaqachon mavjud ...").
  Nom chetdagi bo'shliqlarsiz, ichki ketma-ket bo'shliqlar bittaga
  qisqartirilib, ASL registrda saqlanadi. PATCH bilan boshqa mahsulot nomiga
  o'zgartirish ham 409. `POST /product` tanasi endi DTO orqali tekshiriladi:
  noma'lum maydon (masalan `sku`) → **400** "property sku should not exist" —
  forma faqat `name`, `image`, `image_url`, `market_id`, `price` yuborsin.
  🔧 409 xabarini `getBackendErrorMessage` bilan ko'rsating.
- [2026-10-16] ⚠️ [catalog] — ugoDD9TT: mahsulot rasmi faqat PNG / JPEG /
  WebP. PDF, XLSX va boshqa turlar → **400** "Faqat PNG/JPEG/WebP rasm
  yuklash mumkin" (ilgari 201 bilan saqlanib, jim buzilgan rasm bo'lardi).
  Kengaytmasi rasm, mazmuni boshqa fayl → 400. `image_url` kengaytmasi
  haqiqiy turga mos (`.png`, `.jpg`/`.jpeg`, `.webp`). 🔧 Fayl tanlagichida
  `accept="image/png,image/jpeg,image/webp"`, 400 xabarini ko'rsating.
- [2026-10-16] 🟢 [catalog] — qNwXfqLL: backend qismi 3qDsJpfW da qilingan
  (2026-10-14 yozuvi): `GET /product/market/:marketId` va
  `GET /product/my-products` `search`, `page`, `limit` (≤500) ni qabul qiladi.
  🔧 Buyurtma formasidagi mahsulot tanlagichi `?search=` ni debounce (300ms)
  bilan serverga yuborsin va yetarli `limit` bersin (klient filtri o'rniga);
  0 mahsulotda "Topilmadi".
### 2026-10-16 — N3: SMS shablon muharriri hisoblagichi va PII minimumi (nkhURiKX)

- [2026-10-16] 🆕 [notification] — `POST /notifications/sms/templates/preview`
  (admin/superadmin) — muharrir hisoblagichi; HECH NARSA saqlanmaydi va
  yuborilmaydi. Body:
  `{ text: string (≤1000, bo'sh satr ham mumkin), message_class?: 'transactional' | 'promo' | 'security' (sukut transactional), required_vars?: string[], vars?: Record<string, string> }`.
  `vars` — namuna qiymatlar: berilsa to'ldirilgan matn sanaladi (aniq narx).
  Javob (200):
  `{ message_class, encoding: 'GSM-7' | 'UCS-2', units, parts, per_part, non_gsm_chars: string[], opt_out_included: boolean, vars: string[], pii_vars: string[], missing_vars: string[], rendered: string | null, currency: 'UZS', tariff: number | null, estimated_cost: number | null }`.
  Bo'lak qoidasi — hisob-kitobdagi AYNI `countSmsSegments` (GSM-7 160/153,
  UCS-2 70/67, kengaytma jadvali belgilari, masalan `{ } [ ] €` — 2 septet).
  `non_gsm_chars` — matnni UCS-2 ga o'tkazgan belgilar (masalan `ё`, `‘`,
  emoji). `promo` da bekor qilish havolasi ham sanaladi
  (`opt_out_included: true`, kampaniya prognozi bilan bir xil).
  `estimated_cost` = `parts × tariff` (BITTA xabar uchun, so'm); tarif
  sozlanmagan bo'lsa `null` (0 emas). 400 — noma'lum `message_class` yoki
  1000 dan uzun matn.
  → 🔧 Frontend (`SmsTemplatesTab` muharriri, kartaning 6-bandi): har bosishda
  mahalliy `smsSegments.ts` / `SmsMeter` (D5sxjGBY) qoladi; yozish to'xtaganda
  (debounce ~300 ms) va "Saqlash" oldidan shu endpointni chaqirib
  "UCS-2 · 2 bo'lak · ~190 so'm" (`encoding · parts · estimated_cost`),
  `non_gsm_chars` ro'yxati ("Bu belgilar narxni oshirdi: ё ‘"), `pii_vars`
  ogohlantirishi (saqlash 400 bo'ladi) va `missing_vars` ko'rsatilsin.
  Kirillga o'tganda raqam darhol o'zgarsin (TC11). Vitest vektorlari backend
  bilan bir xil: 160 lotin → 1, 161 → 2, 70 kirill → 1 (UCS-2), lotin + `ё` → UCS-2.
- [2026-10-16] ✏️ [notification] — PII minimumi kengaydi (TC13):
  `POST /notifications/sms/templates` va `PUT /notifications/templates`
  (`channel` = null yoki `sms`) endi naqsh bo'yicha ham rad etadi:
  `customer_`/`client_`/`receiver_`/`recipient_`/`buyer_`/`mijoz_` +
  `name`/`fio`/`ism`/`familiya`/`address`/`manzil`; `fio`, `ism`,
  `familiya`, `manzil`; mahsulot ro'yxati — `products`, `product_list`,
  `product_names`, `items`, `order_items`, `goods`, `mahsulotlar`,
  `tovarlar` (+ `_list`/`_names`/`_text`/`_nomlari`/`_royxati`).
  `market_name`, `branch_name`, `order_number`, `amount`, `status` —
  ruxsat. 400 xabarida taqiqlangan o'zgaruvchilar ro'yxati bor.
  → 🔧 Frontend: preview `pii_vars` ni saqlashdan OLDIN ko'rsating; 400
  matnini toast'da chiqaring.
- [2026-10-16] ✏️ [notification] — `POST /notifications/sms/campaigns` va
  `/campaigns/preview`: xom matnda yoki (eski) shablonda PII o'zgaruvchi
  bo'lsa → 400 `{ reason: 'pii_forbidden', pii_vars: [...] }` (navbatga hech
  narsa tushmaydi).
  → 🔧 Frontend (`CampaignPage`): `reason === 'pii_forbidden'` bo'lsa
  `pii_vars` ni ko'rsating.
- [2026-10-16] 🟢 [notification] — `GET /notifications/sms/templates`
  (o'zgarmagan): shablon matni o'zgartirilsa `provider_template_id` `null`
  bo'ladi va `needs_provider_approval: true` keladi.
  → 🔧 Frontend: ro'yxatda "Operator tasdig'i kerak" belgisi (TC12); tasdiq
  id si `PATCH /notifications/sms/templates/:id/approve` bilan yoziladi.
### 2026-10-16 — N1: kampaniyani rejalashtirish + tungi taqiq (WIsb9Ytq) va kampaniya natijasi hisoboti (H7kpCman)

**WIsb9Ytq — rejalashtirish va reklama tungi taqiq darvozasi** (hammasi
SUPERADMIN/ADMIN, `/notifications/campaigns`):

- [2026-10-16] ⚠️ [notification] — `POST /notifications/campaigns` →
  `scheduled_at` endi **ISO + ANIQ zona** bilan bo'lishi shart
  (`2026-10-20T09:00:00+05:00` yoki `...Z`). Zonasiz (`2026-10-20T09:00`) →
  **400** (brauzer mahalliy vaqti serverda boshqa zona deb o'qilmasin).
  "Darhol" tanlansa `scheduled_at` umuman YUBORILMASIN.
- [2026-10-16] ✏️ [notification] — Reklama (kategoriya `marketing`:
  `marketing.manual`, `marketing.promo`) 18:00–09:00 (Toshkent,
  `NOTIF_PROMO_QUIET_HOURS`) oralig'iga tushsa **tashlanmaydi** — oyna
  tugashiga (ertangi 09:00) suriladi; katta kampaniyaning 18:00 dan keyingi
  partiyalari ham ertalab davom etadi. Tranzaksion turlar (masalan
  `system.manual`, rol e'loni) **tunda ham bloklanmaydi**. 202 javobiga
  yangi maydonlar: `display_status`, `requested_scheduled_at` (so'ralgan),
  `scheduled_at` (haqiqiy), `scheduled_at_tashkent`
  (`'YYYY-MM-DDTHH:mm:ss+05:00'`), `quiet_hours_shifted: boolean`,
  `timezone: 'Asia/Tashkent'`.
- [2026-10-16] 🆕 [notification] — `GET /notifications/campaigns/schedule-policy?scheduled_at=&type=&category=`
  → `{ timezone: 'Asia/Tashkent', utc_offset: '+05:00', promo_quiet_hours:
  { start: '18:00', end: '09:00', enabled, env }, promo_categories:
  ['marketing'], is_promo, max_schedule_days: 90, check }`. `scheduled_at`
  berilsa `check = { requested_at, requested_at_tashkent, immediate,
  effective_at, effective_at_tashkent, shifted, reason:
  'promo_quiet_hours' | null, message }` — `message` tayyor matn
  ("... ga suriladi"). Hech narsa yaratilmaydi.
- [2026-10-16] ✏️ [notification] — `GET /notifications/campaigns` va
  `GET /notifications/campaigns/:id` har qatorida: `display_status`
  (`scheduled` | `sending` | `sent` | `failed` | `cancelled`), `can_cancel`
  (faqat yuborilmaguncha `true`), `is_promo`, `paused_until` (reklama tungi
  taqiqda to'xtagan — shu vaqtda davom etadi), `timezone`,
  `scheduled_at_tashkent`. Ro'yxatga yangi filtr `?state=scheduled|sending|sent|failed|cancelled`
  (`status` bilan birga — 400). Yuborilgan kampaniyani bekor qilish — 409
  (avvalgidek).
  → **Frontendda (`/campaigns`, forma):** 🔧 "Yuborish vaqti": Darhol /
  Belgilangan vaqtda (antd `DatePicker showTime`), maydon yonida **"Toshkent
  vaqti"** yozuvi; qiymatni `dayjs.tz(..., 'Asia/Tashkent').format()` kabi
  **+05:00 bilan** yuboring. 🔧 Tur reklama (`is_promo` / `schedule-policy`
  dagi `promo_quiet_hours`) bo'lsa `disabledTime` bilan 18:00–09:00 soatlarini
  bloklang (soatlarni qotirmang — `schedule-policy` dan oling); kiritilgan
  vaqt taqiqda bo'lsa `check.message` ("ertangi 09:00 ga suriladi")
  taklifini ko'rsating. 🔧 Ro'yxat: vaqt (`scheduled_at_tashkent`),
  auditoriya soni (`total`), kanal (`channels`), holat (`display_status`:
  rejalashtirilgan / yuborilmoqda / yuborilgan / xato / bekor qilingan);
  "Bekor qilish" tugmasi FAQAT `can_cancel === true` da. Yuborish 202 —
  progress `GET /notifications/campaigns/:id` (2–3 s poll). 390px da
  gorizontal scroll yo'q (WIsb9Ytq TC1–TC9, TC12).

**H7kpCman — kampaniya natijasi hisoboti** (bildirishnoma va SMS
kampaniyasi uchun BIR xil javob shakli):

- [2026-10-16] 🆕 [notification] — `GET /notifications/campaigns/:id/report`
  (bildirishnoma kampaniyasi) va `GET /notifications/sms/campaigns/:id/report`
  (SMS kampaniyasi) → `data`:
  `{ kind: 'notification'|'sms', campaign: {...}, stats: { audience, sent,
  delivered, failed, skipped, pending, undelivered, unlisted_failed,
  skipped_breakdown? }, dlr: { supported, received, awaiting, note },
  by_channel: [{ channel, sent, failed, skipped, pending, other, statuses }],
  sms: null | { messages, parts_total, parts_per_message: { min, max },
  encoding: 'GSM-7'|'UCS-2'|'mixed', encoding_breakdown, source, dlr: {
  final, delivered, failed, awaiting }, tariff_per_part, cost_of_sent },
  cost: { currency: 'UZS', estimated, cost_of_sent, is_estimate: true,
  paid_channels, note }, permissions: { can_export }, export_sync_limit:
  10000 }`.
  - `stats.delivered` — **`null` = o'lchanmagan** (DLR hali kelmagan yoki
    kanalda DLR yo'q: in_app/realtime/push) → **"—"** ko'rsating
    (`fmtMetric(null)`), HECH QACHON 0. DLR kelgach — son (0 ham haqiqiy).
  - SMS kampaniyasida `stats.sent` — provayder qabul qilgan; `skipped` =
    noto'g'ri raqam + rozilik yo'q (`skipped_breakdown`).
  - `sms` — faqat SMS kampaniyasida; bildirishnoma kampaniyasida `null` →
    SMS bloki **umuman chiqmasin**.
  - `cost.estimated` / `cost.cost_of_sent` — `null` = tarif sozlanmagan
    ("—"); bildirishnoma kampaniyasida 0 (bepul kanallar). Narx yonida
    **"taxminiy"** izohi (`cost.note`) bo'lsin.
- [2026-10-16] 🆕 [notification] — "Yetkazilmaganlar":
  `GET /notifications/campaigns/:id/undelivered?page&limit` va
  `GET /notifications/sms/campaigns/:id/undelivered?page&limit` (limit ≤100)
  → `{ items: [{ ref_id, recipient_id, name, role, phone, failures: [{
  channel, status, reason }] }], meta, unlisted_failed }`. `phone` — faqat
  maskalangan (`***7434`, SMS), bildirishnomada `null`.
- [2026-10-16] 🆕 [notification] — CSV eksport (**FAQAT SUPERADMIN**,
  admin → 403): `GET /notifications/campaigns/:id/undelivered/export` va
  `GET /notifications/sms/campaigns/:id/undelivered/export`.
  ≤ 10 000 qator → **200 `text/csv`** fayl (`Content-Disposition`,
  `X-Export-Total`). Kattasi → **202 JSON** `{ mode: 'async', export_id,
  status: 'queued', rows, duplicate }` (sinxron emas, fon vazifasi);
  holat: `GET /notifications/campaigns/exports/:export_id` (`status:
  queued|running|done|failed`, `download_url`), fayl:
  `GET /notifications/campaigns/exports/:export_id/download` (7 kun; keyin
  410, tayyor bo'lmasa 409). Har eksport/yuklash faoliyat jurnaliga
  **`export`** amali bilan yoziladi.
  → **Frontendda (`/campaigns/:id`):** 🔧 4–6 Statistic (Auditoriya,
  Yuborildi, Yetkazildi, Xato, O'tkazib yuborildi, Taxminiy narx) — null →
  "—"; kanal jadvali `by_channel`; SMS bloki faqat `sms !== null`;
  "Yetkazilmaganlar" jadvali sabab bilan; "CSV" tugmasi faqat
  `permissions.can_export` (superadmin) — javob 202 bo'lsa holatni poll
  qilib `download_url` dan yuklang (axios blob). 390px: statistikalar 2
  ustun, jadval o'z ichida scroll; dark tema — dizayn tokenlari; kampaniya
  yo'q bo'lsa tushunarli bo'sh holat (H7kpCman TC1–TC12).
### 2026-10-16 — N2: bildirishnoma inbox (dedupe, data.count, retention) va API xato kodlari (A1HzKEby, 3SeRYFqx)

- [2026-10-16] ✏️ [notification] — `POST /notifications/connect-by-token`:
  xato endi **2xx emas**. Noto'g'ri format / topilmagan token yoki noto'g'ri
  `group_id` — **HTTP 400**, market topilmadi — **404**, kutilmagan xato —
  500 (umumiy matn). Tana — standart konvert `{ statusCode, message }`
  (avval HTTP 201 + konvertsiz `{ message }` edi). Muvaffaqiyat — HTTP 201
  `{ statusCode: 201, message, data: <telegram config> }`. Telegram bot
  ichidagi ulash oqimi o'zgarmagan.
  → 🔧 Frontend (3SeRYFqx #4): `NotificationFormModal` ga token orqali ulash
  oqimini chiqaring — market tanlanganda uning tokeni
  `GET /markets/:id/tg-token` (faqat SUPERADMIN) dan olinadi va
  `group_token-<token>` (bekor qilinganlar guruhi uchun `…-cancel`) ko'rinishida
  ko'rsatiladi; "Group ID ni backend yoki bot logidan oling" matni o'rniga
  guruhda `/id` buyrug'i yoki shu oqim. Xato holati — HTTP kod + `message`.
- [2026-10-16] ✏️ [notification] — `POST /notifications/send`: HTTP kod =
  tana `statusCode`: hammasi ketdi — **200**, qisman — **207**
  (Multi-Status), hech biri ketmadi — **502**. Tana o'zgarmagan:
  `data: { total, success, failed, results: [{ group_id, ok, error? }] }`
  (502 da ham `data.results` keladi — sababni shundan ko'rsating).
  → 🔧 Frontend: 207 ni "qisman yuborildi" ogohlantirishi, 502 ni xato
  sifatida ko'rsating (axios 502 da `catch` ga tushadi — `error.response.data`).
- [2026-10-16] ✏️ [notification] — `POST /notifications/dispatch`: aniq
  `recipient_id(s)` identity'da tekshiriladi (o'chirilgan / mavjud bo'lmagan
  foydalanuvchiga qator **yozilmaydi**). Javobda yangi maydon
  `data.unresolved: string[]` (topilmagan id'lar; hammasi topilsa `[]`).
  Hammasi topilmasa — **HTTP 400** ("Qabul qiluvchi topilmadi … — hech narsa
  yozilmadi"). Rol/broadcast nishoni o'zgarmagan. Takror `client_request_id`
  — HTTP 200 (`duplicate: true`), yangi dispatch — 201.
  → 🔧 Frontend: "Xabar yuborish" natijasida `unresolved` bo'sh bo'lmasa
  "N ta qabul qiluvchi topilmadi: …" deb ko'rsating.
- [2026-10-16] ✏️ [notification] — `group_key` endi majburiy (A1HzKEby):
  berilmasa katalogdagi `group_key_pattern` + `data` dan hosil bo'ladi
  (`GET /notifications/types`); shablonli turda `data` o'zgaruvchisi
  yetishmasa — **400** ("group_key aniqlanmadi: … data.order_id berilmagan").
  Shablonsiz turlar (`<category>.manual`, `system.announcement`, `account.*`,
  `x.*`) — har dispatch alohida qator (o'zgarishsiz). Admin "Xabar yuborish"
  formasi (`*.manual`) ta'sirlanmaydi.
- [2026-10-16] ✏️ [notification] — inbox qatori (`GET /notifications/inbox`,
  realtime `notification:new` payload'i): bitta obyekt bo'yicha qator
  birlashtirilganda (masalan bitta buyurtmaning 5 ta holati — inboxda 1 qator)
  `data.count` — shu qatorga yig'ilgan hodisalar soni (yo'q bo'lsa = 1).
  Bo'ron chegarasi: bir foydalanuvchiga bir turdagi xabar 1 soatda 30 tadan
  oshsa (`NOTIF_HOURLY_CAP_PER_TYPE`) yangi qator o'rniga oxirgisi yangilanadi
  va `data.count` oshadi (CRITICAL — chegarasiz).
  → 🔧 Frontend: `data.count > 1` bo'lsa qatorda "N ta yangilanish" belgisi.
- [2026-10-16] 🟢 [notification] — Inbox retention (kunlik, partiyalab):
  o'qilganlar `NOTIF_RETENTION_READ_DAYS` (60), o'qilmaganlar
  `NOTIF_RETENTION_UNREAD_DAYS` (180) kundan keyin o'chiriladi, `critical`
  hech qachon. **Sukut o'chiq** (`NOTIF_RETENTION_ENABLED=false`) — yoqilguncha
  hech narsa o'chmaydi. API o'zgarmagan.
- [2026-10-16] 🟢 [notification] — Telegram guruh konfiguratsiyasi
  (`GET /notifications`, `GET /notifications/:id`) javobida `is_active` bor,
  `PATCH /notifications/:id { is_active: boolean }` uni o'zgartiradi,
  `GET /notifications?is_active=true|false` filtri ishlaydi (backend tayyor).
  → 🔧 Frontend (3SeRYFqx TC4): `Notification` tipiga
  (`src/entities/notification/model/types.ts`) `is_active: boolean` qo'shing,
  jadvalda `is_active` ustuni va toggle (PATCH) render qiling.
### 2026-10-16 — O1: almashtirish (kafolat-swap) oqimi (lQjt6sKP)

Yangi buyurtmani market avval YETKAZILGAN eski buyurtma o'rniga yaratadi:
kuryer yangisini topshirib, eski mahsulotni mijozdan qaytarib oladi. Eski
buyurtma SOTILGAN holatda qoladi, uning puli o'zgarmaydi (reversal yo'q).

- [2026-10-16] 🆕 [order] — `GET /orders/replaceable` (admin, superadmin,
  registrator, market, menejer, filial). Buyurtma yaratish formasidagi
  "Almashtirish" tanlagichi (BeePost `ReplacementPicker` analogi) uchun.
  Query: `market_id` (market rolida e'tiborsiz — token'dan; boshqa rollar
  uchun majburiy, yo'q bo'lsa 400), `customer_id`, `q`, `page`, `limit`
  (≤100). `q`: 1–6 raqam — buyurtma ID; telefon (`+998 90 …`, `901234567`) —
  shu marketdagi mijoz buyurtmalari; boshqa matn — izoh yoki mahsulot nomi.
  Faqat `sold` / `paid` / `partly_paid` va hali almashtirilmagan buyurtmalar.
  Javob: `data: { items, total, page, limit }`, har qator:
  `{ id, status, market_id, customer_id, customer: { id, name, phone_number },
  total_price, where_deliver, comment, sold_at, createdAt,
  items: [{ product_id, product_name, quantity }] }` — bir xil mahsulot bir
  necha marta buyurtma qilinganini ajratish uchun sana, narx va izohni
  ko'rsating.
- [2026-10-16] ✏️ [order] — `POST /orders` → ixtiyoriy
  `replaced_order_id` (raqamli ID). 400 holatlari (xabar o'zbekcha, ekranda
  ko'rsating): boshqa marketniki yoki topilmadi ("shu marketda topilmadi"),
  yetkazilmagan ("Faqat yetkazib berilgan (sotilgan) buyurtmani almashtirish
  mumkin"), allaqachon almashtirilgan ("allaqachon almashtirishga
  belgilangan"). Yangi buyurtma qatorida `replacement_of_order_id` va
  `replacement_state: 'awaiting_old_pickup'`; eski buyurtmada
  `is_replacement_return: true`. `POST /orders/external` da maydon → 400.
- [2026-10-16] ⚠️ [order] — KURYER SOTUVI: `POST /orders/sell/:id` va
  `POST /orders/partly-sell/:id` ga `oldItemCollected` (boolean; multipart'da
  `"true"`/`"1"`). Buyurtmada `replacement_of_order_id` bo'lsa va
  `replacement_state` hali `awaiting_old_pickup` bo'lsa,
  `oldItemCollected: true` siz sotuv **400** ("Avval eski mahsulotni mijozdan
  olganingizni tasdiqlang"). 🔧 Kuryer sotuv modalida almashtirish
  buyurtmasi uchun "Eskisini oldim (#<replacement_of_order_id>)" belgisi;
  belgilanmaguncha "Sotildi" tugmasi o'chiq. Oddiy buyurtmada maydon
  e'tiborsiz. Sotilgach ikkala buyurtmada `replacement_state:
  'old_collected'` va `old_item_collected_at`.
- [2026-10-16] 🆕 [order] — `GET /orders/replacement/returns` (superadmin,
  admin, market — market faqat o'zinikini). Qaytariladigan eski buyurtmalar:
  query `market_id`, `state` (`awaiting_old_pickup` | `old_collected` |
  `old_returned`), `page`, `limit`. Qator: yuqoridagi maydonlar +
  `replacement_state`, `old_item_collected_at`, `replacement_order_id`,
  `replacement_order_status`. 🔧 "Almashtirish qaytarmalari" sahifasi.
- [2026-10-16] 🟢 [order] — buyurtma qatorlarida yangi maydonlar:
  `replacement_of_order_id`, `replacement_state`, `is_replacement_return`,
  `old_item_collected_at` (kuryer ro'yxatida almashtirish belgisini ko'rsatish
  uchun).
### 2026-10-16 — B: filiallar, hududlar, rollar, pochta, kuryer hisoboti (8jtzNlFt, cI5gqN90, o2j9uDtT, K3scaE0W, 4YZcTTDQ, juZFa64U)

- [2026-10-16] ✏️ [branch] — **Hamkor filial modeli (8jtzNlFt).**
  `POST /branches` va `PATCH /branches/:id` endi ikkita ixtiyoriy maydonni
  qabul qiladi (avval 400 "property ownership should not exist"):
  `ownership: 'owned' | 'partner'` va `per_order_share` (son yoki satr,
  so'm, `^\d{1,12}(\.\d{1,2})?$`). Qoidalar (backend 400 o'zbekcha xabar
  bilan): `partner` ⇒ `per_order_share > 0` majburiy; `owned` ⇒ ulush 0
  (musbat ulush yuborilsa 400; `owned` ga o'tkazilsa ulush avtomatik 0);
  HQ faqat `owned`; o'zgartirishni faqat admin/superadmin qila oladi (403).
  `GET /branches`, `GET /branches/:id` javobida `ownership`,
  `per_order_share` (son) allaqachon bor edi — endi haqiqiy qiymat. Sotuvda
  hamkor filial ulushi buyurtmaga snapshot qilinadi (keyingi o'zgarish eski
  sotuvlarga ta'sir qilmaydi).
  → 🔧 Frontend: `BranchFormModal` / `BranchEditModal` ga "Filial turi:
  O'zimizniki / Hamkor" tanlagichi va "Har buyurtmaga ulush (so'm)" maydoni
  (faqat Hamkor tanlanganda ko'rinadi va majburiy). HQ uchun tanlagich
  yashirin (doim O'zimizniki). Ro'yxat/detalda "Hamkor · 5 000 so'm" belgisi.
- [2026-10-16] ✏️ [branch] — **XODIMLAR soni va SANA (cI5gqN90).**
  `GET /branches` har qatorida va `GET /branches/:id` da yangi maydonlar:
  `employees_count` (filialga biriktirilgan o'chirilmagan xodimlar —
  menejer/ro'yxatchi/kuryer; `GET /branches/:id/users` qatorlari soniga
  AYNAN teng) va `created_at` (= `createdAt`, ISO satr; snake_case alias).
  → 🔧 Frontend (`branchApi.normalizeBranch`): `created_at: item.created_at
  ?? item.createdAt ?? ""` — hech qachon `new Date()` bilan to'ldirmang;
  `formatDate("")` → "—". `employees_count` endi keladi — `?? 0` zaxirasi
  faqat eski javob uchun. Detal sahifasida XODIMLAR kartasi = jadval
  qatorlari soni (cI5gqN90 TC1/TC2/TC4 — vitest/render).
- [2026-10-16] ✏️ [logistics/identity] — **Xarita tooltipi "Kuryerlar"
  (o2j9uDtT).** `GET /region/stats/all` → `data.regions[]` har elementida
  yangi `activeCouriers` (faqat `status = 'active'` kuryerlar) va
  `totalCouriers`. Viloyatga tegishlilik `GET /region/stats/:id` dagi
  `summary.activeCouriers` bilan bir xil (super-kuryer ham sanaladi).
  identity javob bermasa ikkalasi `null` (yolg'on 0 emas).
  → 🔧 Frontend (`UzbekistanRegionMap.tsx:438`, `entities/region`):
  `couriersCount = region.stats.activeCouriers`; qiymat `null`/`undefined`
  bo'lsa tooltipda "Kuryerlar" qatorini UMUMAN chizmang (o2j9uDtT TC5);
  `Number(p.couriersCount || 0)` zaxirasini olib tashlang.
- [2026-10-16] 🆕 [identity/gateway] — **Rolni o'zgartirish va rol katalogi
  (K3scaE0W).**
  - `PATCH /users/:id/role` `{ role }` — FAQAT superadmin (admin/menejer →
    403). Almashtiriladigan rollar (manba ham, nishon ham): `admin`,
    `registrator`, `manager`, `logist`. Kuryer, market, market_operator,
    mijoz, investor, operator, branch va superadmin almashtirilmaydi (400 —
    ularga kassa/buyurtma/komissiya bog'langan). Filialga biriktirilgan
    foydalanuvchi → 409 (xabarda filial va
    `DELETE /branches/:id/users/:userId` yo'li): avval filialdan chiqaring,
    rol o'zgargach yangi rol bilan qayta biriktiring. Logist'dan chiqishda
    viloyatlari bo'shatiladi. Menejerdan boshqa rolga o'tganda
    `can_sell_cancel`, `can_add_extra_cost`, `tariff_home/center` tozalanadi.
    Muvaffaqiyatda foydalanuvchining sessiyasi yopiladi (qayta kiradi).
    Jurnal: `activity_log` da `old_value.role` / `new_value.role`
    (`metadata.change = 'role'`). Javob — yangilangan user (parolsiz).
  - `GET /roles` (superadmin/admin/menejer) →
    `{ items: [{ role, label, description, staff, creatable,
    create_endpoint, changeable, filterable }], changeable_roles }` —
    `Roles` enum'ining TO'LIQ ro'yxati (branch, investor, market_operator,
    logist ham).
  → 🔧 Frontend: `RoleSelector` va `UserFilters.defaultRoles` ni `GET /roles`
  dan quring (qo'lda uchta ro'yxat o'rniga; filtrga branch / investor /
  market_operator qo'shiladi — K3scaE0W TC1/TC4 snapshot/e2e). Foydalanuvchi
  tahririda (faqat superadmin) "Rolni o'zgartirish" tanlagichi
  (`changeable_roles`), 409 xabarini ko'rsating. `/roles-permissions`
  ma'lumotnoma sahifasi — `access.ts` predikatlaridan jadval (TC5) +
  `GET /roles` yorliqlari.
- [2026-10-16] ✏️ [logistics] — **Pochtaning o'z ma'lumoti (4YZcTTDQ).**
  `GET /post` har qatorida yangi `courier: { id, name, phone_number } |
  null` (courier_id yo'q/'0' yoki kuryer o'chirilgan → `null`; maosh/tarif
  YO'Q). `GET /post/orders/:id` → `data.post` kengaydi (avval faqat
  `{ id, status }`): `{ id, status, courier_id, courier, qr_code_token,
  order_quantity, branch_id, region_id, region: { id, name } | null,
  createdAt }`.
  → 🔧 Frontend: `oldMails.tsx:218` va Excel eksporti (`:430`) `mail.courier
  ?.name` — endi to'ladi ("Kuryer: Buxaro Courier"). Detal sahifasi
  (`pages/mails/detail`, `useMailDetail`): sarlavha (viloyat) va holat
  rozetkasi birlamchi manbasi `data.post` (router state'dagi
  `fallbackRegionName` faqat zaxira) — deep-link `/mails/70` state'siz ham
  to'g'ri holat ko'rsatadi.
- [2026-10-16] 🟢 [analytics] — **Kuryerlar hisoboti N+1 (juZFa64U).**
  `GET /analytics/reports/couriers` javob shakli va raqamlari O'ZGARMAGAN;
  ichkarida har kuryer uchun alohida RPC o'rniga bitta so'rov (60 kuryerda
  sovuq hisob ~217 ms → ~6 ms, RMQ kechikishisiz). 30 s kesh saqlangan.
  Frontend o'zgarishi shart emas.
### 2026-10-16 — O2: buyurtma yaratish — Idempotency-Key, operator ismi/raqami, market qo'shimcha xarajat sozlamasi (gpCIsGjH, VRyloH62, w2bDrE3i)

- [2026-10-16] ✏️ [order] — gpCIsGjH: `POST /orders` endi `Idempotency-Key`
  sarlavhasini qabul qiladi (≤255 belgi; uzun → 400). 🔧 Buyurtma yaratish
  formasi ochilganda bitta kalit (masalan `crypto.randomUUID()`) yarating va
  shu forma sessiyasidagi har yuborishda (qayta urinish, ikki marta bosish)
  AYNAN shu kalitni yuboring; muvaffaqiyatdan keyin yangi kalit. Ayni kalit
  bilan takroriy so'rov ikkinchi buyurtma yaratmaydi — avvalgi javob
  `idempotent_replay: true` bilan qaytadi; birinchisi hali bajarilayotgan
  bo'lsa **409** ("Takroriy so'rov: bu buyurtma hozir yaratilmoqda …").
  Validatsiya xatosidan (400) keyin tuzatilgan so'rov AYNI kalit bilan qayta
  bajariladi. Kalitsiz — avvalgidek. Yaratish tugmasini so'rov tugaguncha
  o'chiq qiling.
- [2026-10-16] ✏️ [order] — VRyloH62: registrator yoki market operatori
  `operator` maydonini bo'sh qoldirsa, unga o'z ismi yoziladi (avtomatik).
  `POST /orders` ga ixtiyoriy `operator_phone` (formadagi raqam). Market
  sozlamasi: `require_operator_phone` va `default_operator_phone`.
  Qoida: doimiy raqam bor — chekda 1-raqam doimiy, formadagi — 2-raqam;
  majburiy va doimiy raqam yo'q — formadagi raqam MAJBURIY (yo'q bo'lsa
  **400** "Operator telefon raqami majburiy …"). Buyurtma qatorida
  `operator_phone`, `secondary_operator_phone`; chekdagi "Muammo bo'lsa"
  qatori shu raqamlarni (yo'q bo'lsa avvalgidek market raqamini) chiqaradi.
  🔧 Forma: "Operator raqami" maydoni (market sozlamasida majburiy bo'lsa
  majburiy belgi bilan).
- [2026-10-16] 🆕 [identity] — VRyloH62: `PATCH /markets/:id/operator-phone`
  (superadmin, admin; market — faqat o'zi, boshqaga 403):
  `{ require_operator_phone?: boolean, default_operator_phone?: string | null }`
  (raqam `+998XXXXXXXXX` ga keltiriladi; `null`/'' — o'chirish). Market
  javobida shu ikki maydon bor. 🔧 Market profili / sozlamalari.
- [2026-10-16] 🆕 [identity] — w2bDrE3i: `PATCH /admin/markets/:id`
  (faqat superadmin, admin):
  `{ extra_cost_enabled?: boolean, extra_cost_requires_approval?: boolean }`
  (kamida bittasi). Market javobida ikkala maydon. YANGI market sukuti —
  `extra_cost_enabled: false`, `extra_cost_requires_approval: true`;
  deploydan oldin mavjud bo'lgan marketlar ochiq qoldi (ortga-moslik).
  `POST /markets` ham shu maydonlarni qabul qiladi (faqat admin/superadmin).
- [2026-10-16] ⚠️ [order] — w2bDrE3i: market sozlamasida
  `extra_cost_enabled: false` bo'lsa sotuv / bekor qilish / qisman sotuvda
  `extraCost > 0` → **403** ("Bu market uchun qo'shimcha xarajat yopiq …").
  `extra_cost_requires_approval: false` bo'lsa qo'shimcha xarajat market
  tasdig'isiz darhol yoziladi (202 emas — oddiy javob). Isbot
  (`expense_proof_conditions`) bundan mustaqil — avvalgidek talab qilinadi.
  🔧 Kuryer modalida qo'shimcha xarajat maydonini market yopiq bo'lsa
  yashiring; admin market tahririda ikki almashtirgich.
### 2026-10-16 — F: AI buyurtma narxi va marja hisoboti (NFiXfmq6), P&L daftari zanjiri (zTYaGWui)

- [2026-10-16] 🆕 [ai] — NFiXfmq6: `GET /ai-usage/margin` (superadmin, admin,
  market). Query: `fromDate`, `toDate`, `marketId` (faqat admin; market rolida
  token'dan, so'rovdagisi e'tiborsiz). Admin javobi (`view: 'admin'`):
  `totals` (`chargedUzs` — olingan narx, `costUzs`/`costUsd` — real
  xarajat, `marginUzs`, `marginNegative`, `aiOrders`, `freeAiOrders`,
  `unpricedAiOrders`, o'rtachalar), `cache` (tejalgan summa, hit-rate),
  `internal` (charj qilinmaydigan ichki AI), `byMarket` (market kesimida
  olingan vs real), `byFeature` (`order_extract_image` alohida qator),
  `dailySeries` (Toshkent kuni), `alerts` (kesh buzildi, market sakrashi,
  manfiy marja). Market javobi (`view: 'market'`): faqat `totals.chargedUzs`,
  `aiOrders`, `freeAiOrders`, `avgChargedPerAiOrderUzs` va kunlik seriya.
  🔧 "Moliyaviy balans" → "AI xarajat va marja" tabi: manfiy marja qizil,
  narx yonida "taxminiy", bo'sh davrda 0, alertlar ro'yxati.
- [2026-10-16] ✏️ [identity] — NFiXfmq6: `PATCH /users/:id` (faqat superadmin,
  admin; faqat market yozuvida) → `ai_price_per_order` (so'm, `null` — global
  narx, sukut 300; `0` — AI bepul; 0..1 000 000). Market javobida shu maydon.
  Narx o'zgarishi faoliyat jurnalida (eski → yangi). Eski AI buyurtmalar
  qayta hisoblanmaydi — har buyurtmada amal qilgan narx saqlanadi.
  🔧 Admin market tahrirlash formasida "AI buyurtma narxi" maydoni.
- [2026-10-16] 🟢 [finance] — zTYaGWui: P&L (moliyaviy balans tarixi)
  zanjiri endi oxirgi TIRIK qatordan davom etadi (o'chirilgan qator
  e'tiborsiz). Kontrakt o'zgarmagan.

### 2026-10-15 — R1: dashboard reyting davri ("Bugun" → oxirgi 30 kun) va bot manbasi (9zbSDkUI, Celz3rKJ)

- [2026-10-15] ✏️ [analytics] — `GET /analytics/dashboard` (admin/superadmin
  va filial rollari): tanlangan davr **bitta Toshkent kuni** bo'lsa (standart
  "Bugun", sanasiz so'rov yoki `startDate = endDate`) `topMarkets` va
  `topBranches` endi shu kun bilan tugaydigan **oxirgi 30 kun** bo'yicha
  keladi (kunlik ko'rinishda kartalar bo'sh turmaydi). 2+ kunlik davrda
  (shu jumladan "Bu hafta"/"Bu oy"/`all=true`) — avvalgidek **aynan
  tanlangan davr**. Qolgan bo'laklar (`orders`, `markets`, `couriers`,
  `branchDashboard`) har doim tanlangan davrda. `topMarketsMeta` /
  `topBranchesMeta` ga yangi maydonlar:
  `{ min_orders, filtered_out, from, to, period_rule: 'last_30_days' | 'selected_range', period_days: 30 | null, selected_from, selected_to }`.
  `from`/`to` — reytingning HAQIQIY oynasi, `selected_from`/`selected_to` —
  foydalanuvchi tanlagan davr. Market/market operatori dashboardi
  o'zgarmagan (u yerda `period_rule` yo'q).
  → 🔧 Frontend: reyting kartasi sarlavhasida davr yozuvi —
  `period_rule === 'last_30_days'` bo'lsa **"Oxirgi 30 kun"**, aks holda
  `from`–`to` (Toshkent sanasi). Bo'sh holat matni "kamida 30 buyurtma
  kerak" eskirgan — `meta.min_orders` dan oling (hozir 1). Bo'sh kartaga
  `<TopPerformers … compact />` (≤120px) va 390px'da ustma-ust kartalar
  bo'sh joy qoldirmasin (9zbSDkUI TC3/TC4/TC6).
- [2026-10-15] ✏️ [ai-usage/order] — `GET /ai-usage/dashboard` →
  `orderSources` endi **bot** manbasini alohida beradi va ulushlarni
  hisoblaydi:
  `{ total, ai, manual, bot, external, branch, shares: { ai, manual, bot, external, branch }, applied_range } | null`.
  `shares` — foiz (0–100, 1 xona; `total = 0` bo'lsa hammasi 0).
  `ai + manual + bot + external + branch = total`. Bot = Telegram bot
  WebApp (`POST /orders/telegram/bot/create`) orqali yaratilgan buyurtmalar
  (yangi `orders.created_via = 'bot'` ustuni); ustun deploy qilinishidan
  OLDINGI bot buyurtmalari `manual` ichida qoladi (backfill yo'q).
  → 🔧 Frontend ("Moliyaviy balans → AI xarajat" tabi): "Buyurtma manbasi"
  blokida AI / Qo'lda / Bot (+ Tashqi / Filial) nisbatini `shares` dan
  ko'rsating (Celz3rKJ TC6). 14-oktabr yozuvidagi "Bot manbasi alohida
  belgilanmaydi" izohi endi eskirgan.
- [2026-10-15] 🟢 [order] — to'liq buyurtma obyekti qaytadigan javoblarda
  (masalan `GET /orders/:id`) yangi `created_via: 'bot' | null` maydoni
  paydo bo'ladi (faqat ma'lumot;
  `POST /orders` DTO'si uni QABUL QILMAYDI — yuborilsa 400).

### 2026-10-15 — SMS kampaniyasi FAQAT reklama: "Xizmat xabari" olib tashlanadi (sVByLMnt, R3)

- [2026-10-15] ⚠️ [notification/sms] — `POST /notifications/sms/campaigns/preview`
  va `POST /notifications/sms/campaigns` endi **faqat reklama (`promo`)**
  qabul qiladi. Sabab: `message_class: 'transactional'` ("Xabar turi: Xizmat
  xabari") rozilik darvozasini ham, 18:00–09:00 taqiqini ham chetlab o'tardi —
  admin reklama matnini tunda roziliksiz yuborishi mumkin edi. Xizmat
  (`transactional`) va OTP (`security`) SMS endi faqat **tizim hodisalaridan**
  ketadi (buyurtma holati dispatch'i, CRITICAL eskalatsiya, OTP) — ular tunda
  ham ishlaydi, o'zgarmagan.
  **Kontrakt:**
  - `message_class` — ixtiyoriy; berilmasa `promo`. Faqat `'promo'` ruxsat.
    `'transactional'` / `'security'` → **400** (gateway validatsiyasi:
    `"message_class: kampaniya faqat 'promo' — ..."`).
  - `template_code` bilan: shablonning `message_class` i `promo` bo'lmasa
    (masalan `order.delivered` — transactional) → **400**,
    `{ reason: 'campaign_promo_only', message_class: 'transactional' }`.
  - Preview javobida `message_class` doim `'promo'`; `blocked_no_consent`,
    `sample_text` (opt-out havolasi bilan), `scheduled_for` (taqiq oynasida —
    ertangi 09:00) har doim reklama qoidasi bo'yicha.
  - Kampaniyalar tarixi (`GET /notifications/sms/campaigns`) — eski
    `transactional` kampaniyalar tarixda shu qiymat bilan qoladi.
  **Frontendda (`src/pages/notifications/ui/CampaignPage.tsx`):**
  - 🔧 "Xabar turi" tanlagichini (Reklama / Xizmat xabari) olib tashlash —
    `message_class: 'promo'` yuborish yoki umuman yubormaslik
    (`useState<"promo" | "transactional">` → doim `promo`).
  - 🔧 Shablon ro'yxatida faqat `message_class === 'promo'` shablonlarni
    ko'rsatish (hozir faqat `security` filtrlanadi, transactional shablonlar
    ham chiqadi); `effectiveClass` doim `promo`.
  - 🔧 400 `campaign_promo_only` xabarini foydalanuvchiga ko'rsatish.
  - 🟢 Shablonlar tabida `transactional` shablonlar qoladi — ular tizim
    dispatch'i uchun, kampaniya uchun emas.

### 2026-10-15 — AI tuman fallback'i: tuman ro'yxati keshlangan system-promptda (R2, 5Z1ZvvzE)

`[2026-10-15] [ichki] [ai-service, order-service]` — `ai.district.pick` endi barcha
tumanlar ro'yxatini (`ORDER BY id`) Anthropic prompt keshi bilan system-promptda
yuboradi, model sukuti `AI_DISTRICT_MODEL=claude-sonnet-5`. **Frontendda hech narsa
qilinmaydi:** HTTP javoblari (`POST /orders/ai-parse` preview, `GET /ai/status`) va ularning
maydonlari o'zgarmagan; tuman tanlovi oldingidek `district_id` / `candidates` bilan keladi.
Faqat backend jurnali: `ai_usage_log` dagi `feature='order_district'` qatorlarida endi
`cache_read_tokens > 0` bo'lishi mumkin (yangi ustun/endpoint yo'q).

### 2026-10-15 — Faoliyat jurnali arxivi: `?archive=true` (i6Nyedea, Guruh R4)

- [2026-10-15] ✏️ [gateway] — `GET /activity-logs` (va `/activity-logs/user/:user_id`)
  YANGI ixtiyoriy query parametri `archive` (`true` / `false`; boshqa qiymat —
  400). `archive=true` — saqlash muddati o'tib **arxivga ko'chirilgan**
  qatorlar (har servisning `activity_logs_archive` jadvali). Filtrlar
  (`service`, `entity_type`, `entity_id`, `action`, `user_id`, `user_role`,
  `trace_id`, `from`, `to`, `search`), `page`/`limit` va `cursor`
  (`meta.next_cursor`) AYNAN joriy jurnaldagidek; kursor bilan davom etganda
  `archive=true` ni ham qayta yuboring. Rollar o'zgarmagan: `superadmin`,
  `admin`.
  **Javob farqi:** har qatorda qo'shimcha `archived_at` (ISO, arxivga
  ko'chirilgan vaqt) va `archive_rule` (`"auth"` — kirish hodisalari, 90 kun;
  `"default"` — qolgani, 3 yil); `meta.archive: true`. Arxiv qatorlarida
  `metadata` dan `ip`, `user_agent`, `device_id`, `device_name` olib
  tashlangan (shaxsiy ma'lumot muddati).
  ```http
  GET /activity-logs?archive=true&entity_type=Order&entity_id=100439
  ```
  ```json
  { "data": { "items": [{ "id": "41", "action": "order.sell", "created_at": "2023-01-01T00:00:00.000Z",
      "archived_at": "2026-10-15T03:15:00.000Z", "archive_rule": "default", "...": "..." }],
    "meta": { "page": 1, "limit": 20, "total": 1, "totalPages": 1, "next_cursor": null, "archive": true } } }
  ```
  ⚠️ Hozircha arxiv BO'SH: o'chirish/ko'chirish bayrog'i
  (`ACTIVITY_LOG_PRUNE_ENABLED`) prod'da o'chiq — muddatlar ega bilan
  kelishilgach yoqiladi. `/activity-logs/entity/:type/:id` (bitta obyekt
  tarixi) faqat joriy jurnaldan o'qiydi — arxiv uchun
  `GET /activity-logs?archive=true&entity_type=…&entity_id=…` ishlating.
  → **Frontendda:** 🔧 "Faoliyat jurnali" sahifasiga "Arxiv" almashtirgichi
  (tab yoki switch): yoqilganda barcha so'rovlarga `archive=true` qo'shilsin,
  jadvalda "Arxivlangan" ustuni (`archived_at`) ko'rsatilsin; qolgan
  ko'rinish/filtrlar o'zgarishsiz.

### 2026-10-15 — Guruh R5: buyurtma eksporti, tanlangan mijoz, investor logini, hudud doirasi (xWsCAA5N, hiqRNhkI, vpKijXce, uherIk8r)

- [2026-10-15] 🆕 [api-gateway] — `GET /orders/export/excel` (xWsCAA5N) —
  buyurtmalar ro'yxatining **haqiqiy .xlsx** eksporti, **bitta HTTP so'rov**.
  Query — `GET /orders` dagi filtrlar bilan AYNAN bir xil (`status`,
  `search`, `start_day`/`end_day`, `market_id`, `region_id`, `district_id`,
  `branch_id`, `courier_id`/`courier_ids`, `where_deliver`, `source`,
  `sort_by`/`sort_dir`, `cancelled_inventory`); `page`/`limit`/`fetch_all`
  YO'Q — filtrga mos HAMMA qator (50 000 gacha). Rol doirasi ham `GET /orders`
  bilan bir xil (market — o'ziniki, filial xodimi — o'z filiali, kuryer —
  o'ziniki). **Rollar:** superadmin, admin, manager, registrator, branch,
  market, market_operator, courier (customer/investor/logist/operator — 403).
  **Javob:** `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`,
  `Content-Disposition: attachment; filename="barcha_buyurtmalar_YYYY-MM-DD.xlsx"`.
  Sarlavhalar (CORS'da ochiq, JS o'qiy oladi): `X-Export-Total` (filtr bo'yicha
  jami), `X-Export-Limit` (50000), `X-Export-Truncated` (`true` — fayl
  chegarada kesilgan; faylning oxirida qizil «DIQQAT» qatori ham bor).
  Ustunlar: N, Buyurtma ID, Viloyat, Tuman, Firma, Mahsulot, Mijoz, Telefon
  raqam, Narxi, Kuryer (ism), Holati (uz), Sana (Toshkent); oxirida «Jami»
  qatori (soni + Narxi yig'indisi). Xato (403/400/504) — oddiy JSON xato,
  fayl emas.
  → 🔧 **frontend** (`src/pages/orders/index.tsx` `handleExportOrders`):
  sahifalash siklini (`EXPORT_PAGE_SIZE=100`, `exportPage >= 100`) va
  `exportOrdersToExcel.ts` HTML yasashni olib tashlab, joriy filtrlar bilan
  BITTA `GET orders/export/excel` (`responseType: 'blob'`,
  `LONG_REQUEST_TIMEOUT_MS`) chaqiring va blob'ni `Content-Disposition`
  dagi nom bilan saqlang (`xlsx` kutubxonasi shart emas). `X-Export-Truncated: true`
  bo'lsa `message.warning` bilan «faylda X ta, jami Y ta — filtrni toraytiring»
  ko'rsating (`X-Export-Total`). Xato javobi ham blob bo'lib keladi — JSON
  sifatida o'qib `message` ni chiqaring. Bu karta TC3 (bitta so'rov), TC4
  (Excel ogohlantirishsiz ochiladi), TC5 (jami qatori), TC2 (10 000+ to'liq /
  aniq ogohlantirish) ni yopadi.
- [2026-10-15] ✏️ [api-gateway] — eski `GET /export/orders.xlsx`: 100 dan
  ortiq buyurtma JIMGINA tushib qolardi (order-service sahifasi 100 bilan
  cheklangan edi) — tuzatildi (`max_limit`). Kontrakt o'zgarmadi. 🟢
- [2026-10-15] ✏️ [api-gateway] — `POST /orders` `customer_id` (hiqRNhkI TC3):
  endi market, market operatori va filial xodimi (registrator/manager/branch)
  ham `GET /customers/suggest` dan tanlangan mijozni `customer_id` bilan
  yubora oladi — **faqat** shu marketda (o'chirilmagan) buyurtmasi bor mijoz
  (suggest bilan AYNI doira; filial xodimi uchun `market_id` dagi market).
  Doiradan tashqari id: `customer` obyekti ham bo'lsa — avvalgidek telefon
  bo'yicha mijoz; obyektsiz — **403**. Superadmin/admin — o'zgarishsiz.
  `POST /orders/external` — o'zgarmagan (faqat admin).
  → 🔧 **frontend** (Step2Combined / `buildCreateOrderPayload`): taklif
  tanlanganda formaga `customer_id` yozing va `customer` o'rniga (yoki
  yonida) `customer_id` yuboring; foydalanuvchi telefon/ismni o'zgartirsa
  tanlovni bekor qilib, yana `customer` obyektiga qayting. 403 matni:
  «customer_id faqat shu marketda buyurtmasi bor mijoz uchun...».
- [2026-10-15] 🆕 [api-gateway/identity] — investor LOGINI (vpKijXce):
  `POST /investor-users` `{ name, phone_number (+998...), password (≥6) }` →
  rol = `investor` foydalanuvchi (maosh/filial/kassa yo'q; BeePost
  `POST /users/investor` naqshi). `GET /investor-users?search&status&page&limit`
  — investor loginlari ro'yxati (bog'lash uchun tanlov). **Rollar:**
  superadmin, admin. O'chirish — umumiy `DELETE /users/:id`.
  ✏️ `POST /investors` / `PATCH /investors/:id` `user_id` — endi faqat
  **investor rolli** login id si qabul qilinadi (boshqa rol — 400; uzish
  `user_id: null` — o'zgarishsiz).
  → 🔧 **frontend** (`src/pages/investors-ops/`): investor formasiga
  «Login» bloki — (1) yangi login: `POST /investor-users` → javobdagi `id` ni
  (2) `POST/PATCH /investors {user_id}` ga yozing; yoki mavjud loginni
  `GET /investor-users` dan tanlang. Shundan keyin investor o'z logini bilan
  kirib `/investors/me*` ni ko'radi (karta TC1/TC5/TC7 frontend qismi).
- [2026-10-15] 🆕 [api-gateway] — investor ichki marshrutlari ISHLAYDI
  (vpKijXce): ilgari ikki qavat dekorator tufayli ro'yxatdan o'tmagan edi
  (404): `POST /investors/:investor_id/investments`,
  `PATCH|DELETE /investors/:investor_id/investments/:id`,
  `POST /investors/:investor_id/profits`,
  `POST /investors/:investor_id/profits/calculate`. Body'da `investor_id`
  shart emas (berilsa yo'ldagi bilan bir xil bo'lishi kerak, aks holda 400);
  PATCH/DELETE da investitsiya shu investorniki bo'lmasa — 404. Tekis
  yo'llar (`/investments`, `/profits`, `/profits/calculate`) o'zgarmagan.
  **Rollar:** superadmin, admin. 🟢 (frontend hozir tekis yo'llarni ishlatadi)
- [2026-10-15] ⚠️ [logistics] — `GET /region/stats/all` va `GET /region/stats/:id`
  (uherIk8r, karta 3-band): **HQ filiali** menejeri/registratori endi ham
  faqat o'z (HQ filiali) viloyatini oladi; boshqa viloyat `stats/:id` — 403.
  Hamma viloyat — faqat superadmin, admin, logist.
  → 🔧 **frontend**: HQ registratori bosh sahifadagi hudud xaritasi
  (`widgets/dashboard-region/RegionStatsCard.tsx`) endi bitta viloyat oladi —
  manager/kuryer kabi `GET /region/my/district-stats` (tumanlar kesimi)
  yoki bitta viloyat ko'rinishiga o'ting; `pages/region` da menejer uchun
  `getProfileBranchId` `profile.branch.branch_id` ni olsin (oldingi yozuv).

### 2026-10-15 — R6: kargo avansi, filial smenasi, asosiy kassa nomli kartalari (utIffRFx, QTCUUgjA, kfdfYDik, 3PE0B03q)

- [2026-10-15] ✏️ [integration/api-gateway] — **Kargo to'lovining ortiqcha
  qismi endi hamkor AVANSI** (utIffRFx 4-band). Qarz qatorlariga sig'magan
  qoldiq (`unapplied_amount > 0`) yo'qolmaydi: KEYINGI `POST
  /integrations/:id/remittances` da avval avans + yangi summa bilan qarzlar
  FIFO (eng eskisidan, faqat to'liq qatorlar) yopiladi. Kassaga avvalgidek
  faqat haqiqiy kelgan summa yoziladi (avans allaqachon kassada).
  `POST /integrations/:id/remittances` javobida YANGI: `advance_applied`
  (shu to'lovda avvalgi avansdan ishlatilgani), `advance_balance`
  (to'lovdan keyingi hamkor avansi). `unapplied_amount = amount +
  advance_applied − settled_amount`. `warning` matni (qoldiq > 0): "…
  qoldiq hamkor AVANSIGA o'tdi va keyingi to'lovda avtomatik qarzlarga
  qo'llanadi". `GET /integrations/:id/receivable-balance` javobida YANGI:
  `advance_balance`, `payable_amount` (= max(0, `outstanding_amount` −
  `advance_balance`) — shu summa kelsa barcha qarz yopiladi).
  `GET /integrations/:id/remittances` qatorlarida YANGI `advance_applied`
  (`null` — eski yozuv). Misol: avans 800 000, qarz 2 000 000 →
  `payable_amount: 1200000`; 1 200 000 to'lansa `settled_amount: 2000000,
  advance_applied: 800000, advance_balance: 0`.
  → **Frontendda:** 🔧 `ConnectionSettlement.tsx`: overpay chegarasi
  (`<InputNumber max>` va "Qarzdan ortiq summa" Alert) uchun
  `outstanding_amount` o'rniga **`payable_amount`** ni ishlating; "Avans:
  N so'm" ko'rsatkichi (`advance_balance`); natija oynasida
  `advance_applied` / `advance_balance`. Eski "Kassaga yozilmaydi"
  ogohlantirishini olib tashlang (to'lov MAIN kassaga yoziladi).
- [2026-10-15] ⚠️ [integration/api-gateway] — **To'lovni bekor qilish
  (`POST /integrations/:id/remittances/:remittance_id/cancel`)**: to'lovdan
  qolgan avans KEYINGI to'lov(lar)da qarz yopishga ishlatilgan bo'lsa — **409**
  "Bu to'lovdan qolgan avansning N so'mi keyingi to'lov(lar)da qarz yopishga
  ishlatilgan (#78) — avval o'sha to'lovlarni (eng oxirgisidan boshlab) bekor
  qiling, keyin buni." — hech narsa o'zgarmaydi (kassa ham). Avansdan
  foydalangan to'lov bekor qilinsa avans hamkorga QAYTADI
  (`advance_balance` ortadi). Teskari kassa chiqimi endi tranzaksiya va
  hamkor qulfi ichida — kontrakt o'zgarmagan (javob, 400/409, idempotentlik).
  → **Frontendda:** 🔧 409 xabarini tasdiq oynasida ko'rsating (qaysi
  to'lovni avval bekor qilish kerakligi matnda).
- [2026-10-15] 🆕 [finance/api-gateway] — **Filial (menejer) smenasi**
  (QTCUUgjA "shu kassaga biriktirilgan ochiq smena"). `POST
  /finance/shift/open`, `POST /finance/shift/close`, `GET
  /finance/shift/current` endi **MANAGER** roli uchun ham: menejer faqat O'Z
  filiali kassasining smenasini ochadi/yopadi/ko'radi (filial JWT'dan; body'da
  `cashbox_user_id` yuborib bo'lmaydi — 400). Menejer boshqa kassa
  smenasini (masalan `shift_id` bilan MAIN) yopmoqchi bo'lsa — 404 "Ochiq
  smena topilmadi". Superadmin/admin/registrator — o'zgarishsiz (MAIN).
  `GET /finance/shift/current` → `data: { shift, required, cashbox_user_id }`
  (menejerda `cashbox_user_id` = filial ID; `required` — shu kassa uchun).
  Smena darvozasi `FINANCE_REQUIRE_OPEN_SHIFT` (sukut O'CHIQ): `true`/`main` —
  avvalgidek faqat MAIN; YANGI `all` — MAIN + filial: smenasiz menejer
  operatsiyalari (kuryerdan qabul, `PATCH /finance/cashbox/spend|fill`,
  `POST /finance/cashbox/payment/branch-to-main` — pul filialdan chiqadi)
  400 "Smena ochilmagan! Bu operatsiyani bajarish uchun avval filial
  kassasida smenani oching.". Sotuv/bekor qilish (outbox) darvozalanmaydi.
  → **Frontendda:** 🔧 menejer filial kassasi sahifasiga "Smenani ochish /
  Smenani yopish" tugmasi va banner (`GET /finance/shift/current` →
  `required && !shift` bo'lsa to'lov tugmalarini bloklang); yopish oynasida
  sanalgan naqd/karta (`closing_balance_cash/card`). Backend `all` faqat shu
  UI chiqqandan keyin yoqiladi.
- [2026-10-15] 🆕 [finance/api-gateway] — **Asosiy kassa NOMLI kartalari**
  (3PE0B03q UZOQ MUDDAT — BeePost `CardsManager` porti; SUPERADMIN, ADMIN):
  - `GET /finance/cashbox/cards?include_inactive=true` → `data: { cards[],
    balance_card, named_total, default_balance, total_card, in_sync }`.
    `cards[] = { id, name, balance, is_default, is_active, sort_order,
    created_at }`; birinchisi — himoyalangan **"Asosiy karta"** (balansi =
    `balance_card − Σ nomli kartalar`; kartasiz har qanday karta harakati shu
    yerga tushadi). `total_card == balance_card`; `in_sync: false` — nomli
    kartalar `balance_card` dan oshgan (Asosiy karta manfiy) — o'tkazma bilan
    tuzating.
  - `POST /finance/cashbox/cards` `{ name (1–100), sort_order? }` → 201;
    nom takrori (harf farqsiz) — 409.
  - `PATCH /finance/cashbox/cards/:id` `{ name }` — Asosiy karta — 400.
  - `PATCH /finance/cashbox/cards/:id/status` `{ is_active }` — arxivlash
    faqat balans 0 bo'lsa (aks holda 400); Asosiy kartani arxivlab bo'lmaydi.
  - `POST /finance/cashbox/cards/transfer` `{ from_card_id, to_card_id,
    amount, comment (majburiy) }` — `balance_card` o'zgarmaydi; manba kartada
    mablag' yetmasa 400. `Idempotency-Key` sarlavhasi bilan takroriy so'rov
    ikkinchi o'tkazma yozmaydi (`idempotent: true`).
  - `POST /finance/cashbox/cards/convert` `{ type: "card_to_cash" |
    "cash_to_card", card_id, amount, comment }` — kassa umumiy balansi
    o'zgarmaydi, naqd/karta ajratmasi o'zgaradi; `Idempotency-Key`.
  - `GET /finance/cashbox/cards/movements?card_id&page&limit` — ichki
    harakatlar jurnali (`from_card_name`, `to_card_name`, `balance_after_*`).
  - `GET /finance/cashbox/cards/:id/ledger?from_date&to_date&page&limit` —
    karta ko'chirmasi: `items[] = { kind (income|expense|transfer_in|
    transfer_out|card_to_cash|cash_to_card), amount, delta, balance_after,
    comment, created_by, created_at, ... }`, `summary { opening_balance,
    closing_balance, total_in, total_out, current_balance }`.
  - Ixtiyoriy **`card_id`** (raqamli satr) — `click` to'lovida qaysi nomli
    kartadan/kartaga: `PATCH /finance/cashbox/spend`, `PATCH
    /finance/cashbox/fill` (MAIN), `POST /finance/cashbox/payment/market`,
    `POST /finance/cashbox/payment/branch-to-main`. Naqdda yoki filial
    kassasida `card_id` — 400; nomli kartada mablag' yetmasa 400 (kassa
    ham o'zgarmaydi); arxivlangan karta — 400. Kassa tarixi qatorlarida
    YANGI `card_id` (`null` — Asosiy karta). `PATCH /finance/cashbox/balance`
    `card_id` qabul qilmaydi (400).
  - Smena darvozasi yoqilgan bo'lsa (`FINANCE_REQUIRE_OPEN_SHIFT`) o'tkazma va
    konvertatsiya ham MAIN smenasiz 400; smena yopishda karta↔naqd
    konvertatsiyasi `expected_balance_cash/card` ga qo'shiladi (soxta
    kamomad chiqmaydi).
  → **Frontendda:** 🔧 `/payments` da "Kartalar" bo'limi (BeePost
  `CardsManager.tsx`: ro'yxat, qo'shish, nomini o'zgartirish, arxivlash,
  kartalararo o'tkazma, karta↔naqd, `in_sync` ogohlantirishi) va
  `/payments/card-detail/:id` (ledger). "O'tkazma" (click) to'lov
  oynalarida xodim ("o'tkazma manbasi") o'rniga **karta tanlovi** →
  `card_id` (ro'yxatda "Ism — N so'm" soxta qoldiqlar o'rniga haqiqiy karta
  balansi). Har o'tkazma/konvertatsiya so'roviga `Idempotency-Key`.

### 2026-10-15 — Pochta detalidan buyurtmani o'chirish (superadmin savati, yokjwjXG)

- [2026-10-15] 🆕 [order/logistics] — `POST /post/delete` — superadmin
  pochta detalida (`/mails/:id`) buyurtmani **SHU POCHTADAN O'CHIRADI**:
  buyurtma tizimdan butunlay (soft-delete) o'chadi. Bu **bekor qilish
  EMAS** — `POST /post/cancel` (kuryer/menejerning "bekor qilinganlarni
  pochtaga yuborish" oqimi) o'zgarmagan va superadminga hamon 403.
  "Buyurtmani qoldirib faqat pochtadan chiqarish" yo'q: pochtasiz HQ
  buyurtmasi keyingi yuklashda avtomatik qayta pochtaga tushadi.
  **Rollar:** faqat `superadmin` (admin, manager, registrator, courier,
  market, branch — 403).
  **Payload:**
  ```json
  {
    "post_id": "88",
    "order_ids": ["700", "701"],
    "reason": "Market posilkani qaytarib oldi"
  }
  ```
  `post_id` — musbat butun son (satr; JSON son ham qabul qilinadi);
  `order_ids` — 1..100 ta, takrorsiz, har biri musbat butun son;
  `reason` — majburiy, chekka bo'sh joylar kesiladi, 3..500 belgi
  (jurnalga yoziladi). Boshqa maydon — 400.
  **Javob (200):**
  ```json
  {
    "statusCode": 200,
    "message": "2 ta buyurtma pochtadan o'chirildi",
    "data": {
      "post_id": "88",
      "deleted": ["700", "701"],
      "skipped": [],
      "post_deleted": false,
      "order_quantity": 3,
      "post_total_price": 450000
    }
  }
  ```
  `skipped` — allaqachon o'chirilgan id'lar (xato emas, takroriy so'rov
  xavfsiz; hammasi skipped bo'lsa ham 200, `deleted: []`).
  `post_deleted: true` — oxirgi buyurtma o'chdi va **bo'sh pochta ham
  o'chirildi** (`order_quantity: 0`) → detal sahifasidan chiqing.
  `order_quantity` / `post_total_price` — pochtaning jonli qatorlardan
  qayta hisoblangan yangi qiymati.
  **Hammasi-yoki-hech biri:** bitta buyurtma o'chirib bo'lmasa hech narsa
  o'zgarmaydi.
  **Xatolar:**
  | Kod | Qachon | `message` |
  |---|---|---|
  | 400 | payload noto'g'ri (id, 0/100+ ta, takror, sabab < 3 yoki > 500) | validatsiya matni |
  | 403 | superadmin emas | `Forbidden resource` |
  | 404 | pochta topilmadi | `Pochta #88 topilmadi` |
  | 409 | pochta jo'natilgan (`status ≠ new`) | `Pochta #88 jo'natilgan (holati: sent) — undan buyurtma o'chirib bo'lmaydi` |
  | 409 | buyurtma(lar) to'sildi — ro'yxat matnda | `2 ta buyurtmani pochtadan o'chirib bo'lmaydi: #701 — kuryer qo'lida; #702 — sotilgan. Hech narsa o'zgarmadi` |
  | 409 | pochta/buyurtma boshqa amal bilan band (5 s) | `Pochta yoki buyurtma hozir boshqa amal bilan band — birozdan keyin qayta urinib ko'ring` |
  | 504 | order-service 15 s da javob bermadi | qayta yuklab tekshiring (takror so'rov xavfsiz) |
  409 sabablari (matnda `#id — sabab`): `topilmadi`, `bu pochtaga tegishli
  emas`, `holati o'chirishga mos emas (…)`, `kuryer qo'lida`, `sotilgan`,
  `bekor qilingan pochtada`, `qaytarish so'ralgan`, `naqd pul yig'ilgan`,
  `filiallararo partiyada yo'lda`.
  **Yon ta'sirlar (backend o'zi bajaradi, frontend hech narsa qilmaydi):**
  hamkor (BeePost) buyurtmasi bo'lsa hamkorga `cancelled` webhooki ketadi
  va bog'lanish yopiladi (hamkor qayta yuborsa — yangi buyurtma); kutilayotgan
  (PENDING) filiallararo partiyadan chiqariladi va partiya soni tuzatiladi;
  onlayn oldindan to'langan summa jurnalga yoziladi (pul yo'qolmaydi,
  qaytarish moliya tomonidan); qidiruv indeksi va pochta qidiruv yozuvi
  yangilanadi; har buyurtmada kuzatuv (tracking) "pochtadan o'chirildi"
  qatori.
- [2026-10-15] ✏️ [logistics] — `GET /post/orders/:id` javobiga
  **qo'shimcha** `data.post: { id, status }` (pochtaning o'zi). Mavjud
  maydonlar (`allOrdersByPostId`, `homeOrders`, `centerOrders`)
  o'zgarmagan. Savatni shu `status` bo'yicha ko'rsating.
- [2026-10-15] 🟢 [order] — `DELETE /orders/:id` (bitta buyurtma, pochtadagi
  `received`) endi `deleted_at` ni ham yozadi va parallel o'zgarishda
  (UPDATE 0 qator) haqiqatan 409 qaytaradi (ilgari jimgina 200 bo'lardi).
  Kontrakt o'zgarmagan.
  → **Frontendda:** 🔧 `pages/mails/detail/index.tsx`:
  1. Har buyurtma qatorida **chop etish tugmasi yonida savat** — faqat
     `role === "superadmin"` **va** `data.post.status === "new"` bo'lsa
     (`canDelete={false}` olib tashlanadi; boshqa holatlarda yashirin).
     Ko'p tanlab o'chirish ham shu endpoint (`order_ids` massivi, ≤ 100).
  2. Bosilganda **tasdiq oynasi**: "Buyurtma(lar) tizimdan **butunlay
     o'chiriladi** — bu bekor qilish emas, qaytarib bo'lmaydi" + majburiy
     **sabab** maydoni (3–500 belgi, bo'sh bo'lsa tugma o'chiq).
  3. Eski `SendToPost` (`POST /post/cancel`) chaqiruvi bu sahifadan olib
     tashlansin — o'rniga yangi mutation `POST /post/delete`
     (`{ post_id, order_ids, reason }`).
  4. Muvaffaqiyatda: `mails` query'lari (`queryKey: ["mails", ...]` — detal,
     ro'yxatlar, bugungi/eski pochtalar), `orders` va pochta/sidebar
     raqamlari (soni, summa) yangilansin; `post_deleted: true` bo'lsa
     pochtalar ro'yxatiga (`getMailTabPath("today")`) qayting.
  5. 409 xabarini **o'zgartirmasdan** toast'da ko'rsating — unda qaysi
     `#id` nima sababdan o'chmagani yozilgan; hech narsa o'chmagan, tanlov
     saqlansin.

### 2026-10-15 — Sotuvda "To'langan summa", bekor qilishda to'lov yo'q, bekor sabablari statistikasi, ish rejimi UI (T0UGh8bL, smioRTUg, PUvKXWVw, DOZ6dtJn)

- [2026-10-15] ✏️ [order] — **`POST /orders/sell/:id` — `paidAmount` endi QABUL
  qilinadi** (T0UGh8bL TC3; ilgari ZsPLevZZ bo'yicha `> 0` → 400 edi).
  Ma'nosi: **sotuvchi (kuryer yoki menejer) mijozdan yig'ilgan naqddan
  marketga TO'G'RIDAN-TO'G'RI bergan summa** (so'm, butun son). Backend shu
  sotuv tranzaksiyasida pul oqimini to'liq yozadi: market kassasi −X
  (`market_payment`), sotuvchi kassasi −X (kuryer — `courier_payment`,
  menejer — filial kassasi), settlement'ning market/kuryer/filial oyoqlari −X
  — HQ keyin marketga to'laganda X ikkinchi marta to'lanmaydi.
  Misol: narx 250 000, market tarifi 45 000, kuryer ulushi 30 000,
  `paidAmount: 205 000` → market kassasi +205 000 −205 000 = 0, kuryer kassasi
  +220 000 −205 000 = 15 000 (filialga shuni topshiradi), holat **PAID**.
  `paidAmount: 100 000` → **PARTLY_PAID** (HQ qolgan 105 000 ni to'laydi).
  - Holat: buyurtma bo'yicha marketga to'lanadigan SOF summa
    (`to_be_paid − extraCost`) to'liq yopilsa `paid`, aks holda
    `partly_paid`; `paidAmount` 0 / yo'q — avvalgidek `sold`.
  - **400** (aniq xabar, hech narsa yozilmaydi): kasr / manfiy / son emas;
    `paidAmount` > marketga shu buyurtma bo'yicha to'lanadigan summa (market
    bizga qarzdor bo'lsa — avval qarz yopiladi, chegara kamayadi; xabarda
    chegara: `paidAmount (X) marketga shu buyurtma bo'yicha to'lanadigan
    summadan (Y) oshmasligi kerak`); hamkor (tashqi, `external_id` li)
    buyurtma; HQ menejeri sotuvi (filial kassasi yo'q).
  - Javob: `data: { id, status, to_be_paid, paid_amount, sale_market_paid_amount }`
    (ilgari `data: {}`).
  - `GET /orders/:id` — yangi maydon `sale_market_paid_amount` (sotuvda
    marketga berilgan summa; `null` — berilmagan). `paid_amount` = shu summa +
    market qarzidan avtomatik yopilgan qism + HQ keyingi to'lovlari.
  - X bilan sotilgan buyurtma `paid`/`partly_paid` bo'lgani uchun uni faqat
    **superadmin** rollback qila oladi (X ham kassalarga qaytariladi).
  → **Frontendda:** 🔧 `SellModal.tsx` (`SellPayload`) ga **"Marketga
  to'langan summa"** (`paidAmount`, sukut 0) maydoni; izoh: "mijozdan olingan
  puldan marketga o'zingiz bergan qism"; maksimum ko'rsatma
  `to_be_paid − extraCost` (yakuniy chegara — backend 400 xabari).
  Hamkor buyurtmasida (`external_id`) maydonni ko'rsatmang. Javobdagi
  `data.status` bo'yicha toast: `paid` — "Sotildi, marketga to'liq to'landi",
  `partly_paid` — "Sotildi, marketga qisman to'landi", `sold` — avvalgidek.
  `courier-bulk` (`paidAmount: 0`) — o'zgarish shart emas.
- [2026-10-15] 🔧 [order] — **Bekor qilish oynasidan "To'langan summa" olib
  tashlansin** (T0UGh8bL TC1, smioRTUg — B yo'li). Bekor qilingan buyurtmada
  to'lov bo'lmaydi: `POST /orders/cancel/:id` `paidAmount` ni qabul QILMAYDI.
  Eski kesh/klient `paidAmount: 0` (yoki `"0"`) yuborsa — 400 YO'Q;
  `> 0` → **400** `"paidAmount bekor qilishda qabul qilinmaydi — faqat 0
  bo'lishi mumkin"`. → **Frontendda:** 🔧 `CancelModal.tsx` — `paidAmount`
  state, input (`t("paidAmount")`) va `onCancel(...)` dagi maydon olib
  tashlansin; `entities/orders/index.ts` `CancelOrder` `data` tipidan ham.
  Oynada qoladi: sabab (select), qo'shimcha xarajat, izoh, dalil.
- [2026-10-15] 🔧✏️ [order] — **Bekor qilish sababi majburiy + statistika**
  (PUvKXWVw).
  - Bekor qilish: `reason` — yopiq ro'yxat `CUSTOMER_NO_ANSWER` (Mijoz javob
    bermadi), `CUSTOMER_REFUSED` (Mijoz rad etdi), `WRONG_ADDRESS` (Manzil
    noto'g'ri), `DEFECTIVE_PRODUCT` (Mahsulot nuqsonli), `PRICE_DISPUTE`
    (Narx bo'yicha kelishmovchilik), `OTHER` (Boshqa — izoh MAJBURIY).
    → **Frontendda:** 🔧 `CancelModal.tsx` ga sabab `select`i; **sabab
    tanlanmaguncha "Bekor qilish" tugmasi `disabled`**, `OTHER` da izoh
    bo'sh bo'lsa ham `disabled`; body'ga `reason` qo'shilsin (backend
    sababsiz so'rovni 400 bilan rad etadi).
  - ✏️ **`GET /orders/cancel-reasons/stats`** (superadmin, admin, menejer —
    o'z filiali, market — o'z buyurtmalari; doira tokendan) kontrakti
    to'g'rilandi:
    `?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD` — **Toshkent kuni**
    (`endDate` kunining o'zi KIRADI; ilgari UTC yarim tun bilan tushib
    qolardi); `market_id` / `branch_id` (faqat SA/admin); `group_by=market|region|courier`.
    Javob: `{ total, by_reason: [{ reason, label, count }], applied_range: { from, to, timezone }, group_by?, rows?: [{ reason, key, count }] }`.
    `by_reason` da yopiq ro'yxatning HAR sababi (0 bo'lsa ham) o'zbekcha
    `label` bilan; sababi qayd etilmagan eski bekorlar — `UNKNOWN`
    ("Sabab qayd etilmagan"). Sanaladi: haqiqatan bekor qilingan (rollback
    qilib sotilgani yo'q), marketga topshirilgan bekorlar ham
    (`returned_to_market` / `closed`); qaytarish so'rovi bilan marketga
    qaytgan (bekor qilinmagan) buyurtma sanalmaydi. Noto'g'ri sana /
    `startDate > endDate` / noma'lum `group_by` — 400.
    → **Frontendda:** 🆕 hisobotlar bo'limida "Bekor qilish sabablari"
    sahifasi: davr tanlagich (Toshkent kuni), sabablar jadvali/diagrammasi
    (`label`, `count`, ulush = `count / total`), `group_by` bo'yicha
    market/hudud/kuryer kesimi; menejer va market uchun filtrlar
    yashiriladi (backend baribir o'z doirasini qo'llaydi).
- [2026-10-15] 🔧 [integration] — **Ish rejimi paneli: backend tayyor**
  (DOZ6dtJn — qolgan TC'lar faqat UI). `PATCH /integrations/:id`
  `{ webhook_enabled?, reconcile_enabled? }` (ikkalasi sukut `true`);
  `GET /integrations/:id` → `webhook_enabled`, `reconcile_enabled`,
  `last_reconcile_at`; **`POST /integrations/:id/reconcile-now`** (SA/admin)
  → `{ checked, applied, unchanged, unmapped, failed, skipped,
  last_reconcile_at }`; master (`is_active`) o'chiq yoki boshqa solishtiruv
  ishlayotgan bo'lsa **409**, tashuvchi holat so'rovi
  (`status_sync_config.status_query`) sozlanmagan bo'lsa **400** (aniq
  xabar). → **Frontendda:** 🔧 `ConnectionControl.tsx` — BeePost
  `ElchiControlTab` dagidek QATOR-RO'YXAT: har jarayon (Master, Kiruvchi
  webhook, Solishtiruvchi (CRON)) uchun icon + nom + holat tegi
  (Faol/O'chiq) + oqibat izohi + o'ngda Switch; matn: "Master o'chiq bo'lsa
  quyi kalitlar ta'sir qilmaydi — hech qanday jarayon ishlamaydi".
  "Hoziroq tenglashtirish" tugmasi (natija toast'i:
  `checked/applied/failed`) va "Oxirgi solishtiruv: {last_reconcile_at}"
  (bosilgandan keyin yangilanadi). 1920px da qator-ro'yxat, 390px da har
  qator to'liq sig'sin (Switch kesilmasin).
- [2026-10-15] 🟢 [monitoring] — n9o0KYd5: `receive_by_scan_total{outcome="none"}`
  uchun Prometheus alert qoidalari (`libs/common/src/metrics/alerts/`).
  Frontendda o'zgarish yo'q.

### 2026-10-14 — Mahsulotlar katalogi va mijozni telefon bo'yicha qidirish (Guruh E, 4-tur)

- [2026-10-14] ✏️ [catalog] — `GET /product/my-products` va
  `GET /product/market/:marketId` endi `search`, `page`, `limit` query'larini
  qabul qiladi (ilgari e'tiborsiz edi: server sukuti `limit = 10` bilan
  11-mahsulot ko'rinmasdi, qidiruv ishlamasdi). Javob o'zgarmagan:
  `{ data: Product[], total, page, limit }`. `limit` ≤ 500 (kattasi 500 ga
  tushiriladi), noto'g'ri `page`/`limit` — sukut (1 / 10). `GET /product` ham
  shu qoidada (3qDsJpfW).
  Misol: `GET /product/my-products?search=olma&page=2&limit=20`.
  → **Frontendda:** 🔧 `entities/product/index.tsx` —
  `useGetMyProducts(params, enabled)` (params `queryKey` ga ham),
  `pages/products/list/index.tsx:318` da market uchun ham `apiParams`
  uzatilsin (qidiruv inputi va Pagination shundagina ishlaydi);
  `useGetByMarketId(id, enabled, params)` — create sahifasidagi "mavjud
  mahsulotlar" jadvali va `orders/create/ui/Step2Combined.tsx` mahsulot
  tanlovi `limit` (masalan 100) yoki sahifalagich bilan.
- [2026-10-14] ✏️ [catalog] — `market_operator` endi mahsulot katalogida
  (tsEevElW): `POST /product` (mahsulot DOIM operator biriktirilgan
  marketga yoziladi, tanadagi `market_id` e'tiborsiz),
  `GET /product/my-products` (biriktirilgan marketning mahsulotlari),
  `PATCH /product/my/:id` (faqat shu marketning mahsuloti, begonasi — 403),
  `GET /product/:id` (faqat shu marketniki, begonasi — 403). Marketga
  biriktirilmagan operator — 400 `"Operator hech qaysi marketga
  biriktirilmagan — mahsulot katalogi bilan ishlab bo'lmaydi"`.
  `DELETE /product/:id` va umumiy `GET /product` operatorga OCHILMAGAN
  (BeePost'da ham yo'q).
  → **Frontendda:** 🔧 `app/lib/routes.tsx` `canManageProducts` va
  `app/lib/access.ts` `canCreateProducts` ga `market_operator`;
  `pages/products/list/index.tsx:206` `isMarketRole` →
  `role === "market" || role === "market_operator"` (ro'yxat
  `my-products` dan, tahrirlash `PATCH /product/my/:id` bilan, market
  tanlash oynasi operatorga ko'rsatilmaydi); o'chirish tugmasi operatorga
  yashirilsin.
- [2026-10-14] 🟢 [catalog] — o'chirilgan mahsulot nomini qayta ishlatish
  mumkin (As75bkGo, migratsiya 1716000000087): `(name, user_id)` unique
  indeksi endi faqat faol qatorlar uchun. Faol bir xil nomli ikkinchi
  mahsulot — hamon 409 `"Bu marketda bu nomdagi product allaqachon mavjud"`.
  Frontendda o'zgarish shart emas.
- [2026-10-14] 🟢 [catalog] — registrator/menejer `POST /product` (market_id
  bilan) b64f0aa (2026-10-05) dan beri ishlaydi; frontend `canCreateProducts`
  mos (QjkMUMIR). Backend ruxsat matritsasi frontend ro'yxati bilan
  `catalog-gateway.products-e.spec.ts` da solishtiriladi — frontend
  `canManageProducts` o'zgarsa, spec'dagi `FRONTEND_CAN_MANAGE_PRODUCTS` ham
  yangilansin.
- [2026-10-14] 🆕 [customers] — `GET /customers/suggest?phone=...&market_id=...`
  — buyurtma yaratish formasida mijozni telefon bo'yicha taklif qilish
  (hiqRNhkI). Rollar: superadmin, admin, registrator, manager, branch,
  market, market_operator. `phone` — har qanday formatda, kamida 7 raqam
  (aks holda 400). Doira: market — faqat o'z marketida buyurtmasi bo'lgan
  mijozlar (`market_id` e'tiborsiz); market_operator — biriktirilgan
  marketi; registrator/manager/branch — `market_id` MAJBURIY (400), faqat
  shu marketdagi mijozlar; admin/superadmin — hammasi (`market_id` ixtiyoriy,
  faqat xulosa uchun). Ko'pi bilan 10 ta.
  Javob: `{ statusCode: 200, message: "Customer suggestions", data: [{ id,
  name, phone_number, extra_number, address, region_id, district_id,
  orders_count, new_orders_count, has_new_orders, new_order_ids, last_order_at
  }] }` — `orders_count`/`new_orders_count` shu marketda (`created`/`new`
  holatlar "yangi"); market konteksti bo'lmasa `null`.
  → **Frontendda:** 🔧 `entities/customer` hook (debounce 300 ms, ≥ 9 raqam),
  `orders/create/ui/Step2Combined.tsx` telefon maydoni ostida taklif
  ro'yxati (390px da ekrandan chiqmasin); tanlanganda ism, tuman
  (`district_id`; viloyat — tuman ro'yxatidan yoki `region_id`), manzil,
  qo'shimcha raqam to'ldirilsin, "Mavjud mijoz tanlangan" belgisi;
  `has_new_orders` bo'lsa "Diqqat! Bu mijozda yangi holatdagi buyurtma
  mavjud" (`new_order_ids` ga havola). ⚠️ `POST /orders` da `customer_id`
  faqat superadmin/admin dan qabul qilinadi (fix3 RBAC-01) — boshqa rollar
  `customer` obyektini (ayni telefon bilan) yuborishda davom etadi:
  `identity.customer.create` mijozni telefon bo'yicha topadi va o'zgargan
  ism/tuman/manzil/qo'shimcha raqamni YANGILAYDI (j70YS4zJ, allaqachon bor).

### 2026-10-14 — Kassa / smena (Guruh A: kfdfYDik, QTCUUgjA, i75GDixP, 3PE0B03q)

- [2026-10-14] ✏️ [finance] — smena ochish/yopish: odam JWT'dan olinadi (kfdfYDik).
  - `POST /finance/shift/open` — body ixtiyoriy (bo'sh `{}` → 201). `opened_by`
    endi IXTIYORIY va E'TIBORGA OLINMAYDI (JWT `sub` yoziladi). Ixtiyoriy:
    `opening_balance_cash`, `opening_balance_card`, `comment`; qoldiq
    yuborilmasa — MAIN kassaning JONLI qoldig'i yoziladi (ilgari 0).
  - Bitta kassada (MAIN) bir vaqtda faqat BITTA ochiq smena: boshqa odamning
    smenasi ochiq bo'lsa 400 `"Bu kassada allaqachon ochiq smena bor (smena #ID) — avval uni yoping"`.
  - `POST /finance/shift/close` — `closed_by` endi IXTIYORIY va e'tiborsiz
    (JWT). Faqat `{ comment }` bilan ham yopiladi (ilgari 400 `closed_by must match ...`):
    `shift_id`/`opened_by` berilmasa — o'zingizning ochiq smenangiz, u bo'lmasa
    MAIN kassaning ochiq smenasi yopiladi; topilmasa 404 `"Ochiq smena topilmadi"`.
    HTTP status — 201 (POST sukuti).
  - Yopishda sanalgan summalar: `closing_balance_cash`, `closing_balance_card`
    (≥ 0, manfiy → 400). Javob (`data`) va `GET /finance/shift` qatorlarida
    YANGI maydonlar (QTCUUgjA): `expected_balance_cash`, `expected_balance_card`
    (= opening + kirim − chiqim), `discrepancy_cash`, `discrepancy_card`
    (= sanalgan − kutilgan; manfiy — kamomad, musbat — ortiqcha). Sanalgan
    summa yuborilmasa `discrepancy_*` = `null` (ochiq/eski smenalarda ham
    `null`).
  Misol: `POST /finance/shift/close { "comment": "kun yakuni", "closing_balance_cash": 489000, "closing_balance_card": 102500 }`
  → `data: { status: "closed", closed_by: "<siz>", expected_balance_cash: 490000, discrepancy_cash: -1000, discrepancy_card: 0, ... }`.
  → **Frontendda:** 🔧 `mainCashbox.tsx`: "Smenani ochish" tugmasi (body
  `{}` yetarli, `opened_by` yubormasa ham bo'ladi) va "Smena ochiq" banneri;
  `CloseShiftPopup.tsx`: sanalgan naqd/karta inputlari →
  `closing_balance_cash/card`, yopilgandan keyin `discrepancy_*` ni
  (kamomad/ortiqcha) ko'rsating; `null` — "sanalmadi".
- [2026-10-14] 🆕 [finance] — `GET /finance/shift/current`
  (superadmin/admin/registrator) → `data: { shift: Shift | null, required: boolean, cashbox_user_id: "0" }`
  — MAIN kassaning joriy ochiq smenasi va smena darvozasi yoqilganmi.
  → **Frontendda:** 🔧 banner/tugma holatini shundan o'qing (`?status=open&opened_by=`
  o'rniga — smena endi KASSAGA tegishli, boshqa admin ochgan smena ham ko'rinadi).
- [2026-10-14] ⚠️ [finance] — smena darvozasi `FINANCE_REQUIRE_OPEN_SHIFT`
  (QTCUUgjA). SUKUT — O'CHIQ: hozirgi oqimlar o'zgarmaydi. Yoqilganda MAIN
  kassada ochiq smena bo'lmasa quyidagilar 400
  `"Smena ochilmagan! Bu operatsiyani bajarish uchun avval asosiy kassada smenani oching."`:
  `POST /finance/cashbox/payment/courier` (HQ qabul), `POST /finance/cashbox/payment/market`,
  `POST /finance/cashbox/payment/branch-to-main` (menejer topshirig'i ham — pul
  MAIN'ga tushadi), `PATCH /finance/cashbox/spend` va `/fill` (MAIN). Filial
  kassasidagi menejer operatsiyalari (kuryerdan qabul, spend/fill BRANCH) va
  sotuv/bekor qilish darvozalanmaydi.
  → **Frontendda:** 🔧 `GET /finance/shift/current` → `required && !shift`
  bo'lsa Kirim/Chiqim/To'lov tugmalarini bloklang va "Smenani oching" deb
  ko'rsating; 400 xabarini foydalanuvchiga chiqaring. Backend env faqat shu
  UI chiqqandan keyin yoqiladi.
- [2026-10-14] 🟢 [finance] — filial kassasi qo'lda chiqimda manfiyga
  tushmaydi (i75GDixP): `PATCH /finance/cashbox/spend` (menejer, BRANCH)
  balansdan katta bo'lsa 400 `"Insufficient cash balance"`, `type: "click"`
  da — `"Insufficient card balance"`. `PATCH /finance/cashbox/balance`
  (admin) ham filialni manfiyga tushira olmaydi (`source_type: correction`
  bilan ham). `allow_negative` — ichki tizim bayrog'i, gateway DTO'sida YO'Q
  (yuborilsa 400 `property allow_negative should not exist`).
  → **Frontendda:** o'zgarish shart emas; 400 xabarini ko'rsating.
- [2026-10-14] ✏️ [finance] — "O'tkazma manbasi" (3PE0B03q):
  `POST /finance/cashbox/payment/market` va `POST /finance/cashbox/payment/branch-to-main`
  endi ixtiyoriy `source_user_id` (raqamli satr, xodim ID si) qabul qiladi —
  ilgari 400 `property source_user_id should not exist`. Faqat audit: click
  to'lovda tarix qatorlarida `transfer_source_user_id` bo'lib saqlanadi (naqdda
  `null`); `source_user_id` (kontragent = market/filial) o'zgarmaydi. Pul baribir
  kassaning yagona `balance_card` idan yechiladi — shaxs bo'yicha karta qoldig'i
  YO'Q.
  Misol: `{ "market_id": "121", "amount": 1000, "payment_method": "click", "source_user_id": "7" }` → 201.
  → **Frontendda:** 🟢 hozirgi C14 holati (manba yuborilmaydi) to'g'ri ishlaydi.
  Manba tanlovini qaytarsangiz — `source_user_id` yuboring, lekin "Ism — N
  so'm" kabi shaxsiy karta qoldiqlarini ko'rsatmang (backendda yo'q).

### 2026-10-14 — Moliya B (4-tur): CLICK taqsimoti, P&L daftari, filial hisob-kitobi, kargo to'lovlari

- [2026-10-14] ✏️ [finance] — **kuryer va market kassalari (FOR_COURIER /
  FOR_MARKET) endi qarz hisobi**: naqd/karta ajratmasi yuritilmaydi, butun
  qarz `balance_cash` da, `balance_card` doim 0 (1bz6tOle). Ilgari sotuv
  naqdga yozilib, CLICK to'lov kartadan yechilardi va kuryer ilovasida
  `balance_cash: 5 000 000, balance_card: -5 000 000` ("naqd qarzingiz 5 mln",
  aslida qarz yo'q) ko'rinardi. Eski bo'lingan qoldiq kassaning keyingi
  harakatida o'zi yig'iladi (`balance` o'zgarmaydi). MAIN/BRANCH avvalgidek
  usul bo'yicha: `PATCH /finance/cashbox/payment/market` (CLICK) MAIN karta
  qoldig'idan oshsa 400 `Insufficient card balance`. Noma'lum `payment_method`
  → 400. → **Frontendda:** 🔧 kuryer/market kassasida qarz uchun `balance`
  ni ko'rsating (naqd/karta bo'linmasi bu kassalarda ma'nosiz);
  `Insufficient card balance` xabarini "Asosiy kassa kartasida mablag'
  yetarli emas" deb ko'rsating.
- [2026-10-14] ✏️ [finance/api-gateway] — `PATCH /finance/cashbox/spend` va
  `/fill` (admin → MAIN, menejer → BRANCH) endi P&L daftariga
  (`financial_balance_history`) **AYNI tranzaksiyada** yozadi: chiqim −summa
  `manual_expense`, kirim +summa `manual_income`, `dedup_key =
  cashbox-history:<id>` (IgR4FVsR). Javobda yangi kalit
  `data.financial_balance_entry` (`{ id, amount, balance_before,
  balance_after, source_type, ... }`); takroriy (`Idempotency-Key`) so'rov
  daftarga ham qayta yozmaydi. Investor foyda to'lovi va kargo
  remittance'i bu yo'ldan P&L ga yozmaydi (avvalgidek). → **Frontendda:** 🔧
  qo'lda kassa chiqimi/kirimidan keyin `POST /finance/financial-balance/entries`
  ni IKKINCHI marta BOSTIRMANG (endi foydani ikki marta kamaytiradi/oshiradi);
  agar UI'da "daftarga ham yozing" maslahati yoki avtomatik ikkinchi chaqiruv
  bo'lsa — olib tashlang. Kassa operatsiyasidan keyin "Moliyaviy balans"
  so'rovlarini (`financial-balance/history`, `analytics`) invalidatsiya qiling.
- [2026-10-14] ✏️ [api-gateway/finance] — `GET /finance/cashbox/user/:id`
  (admin/superadmin filial kassasini ochganda, `with_history` true ham, false
  ham): `olinishi_kerak` endi HAQIQIY "kuryerlardan olinishi kerak" summasi
  (ilgari xato bilan `berilishi_kerak` qiymati yozilardi — ekranda ikkala
  raqam bir xil edi); yangi `hq_ga_tollangan` (tanlangan davrda HQ'ga
  topshirilgan). Ikkala yo'lda maydonlar to'plami bir xil: `kassadagi_summa,
  berilishi_kerak, olinishi_kerak, hq_ga_tollangan, counterparty`. Menejer
  `GET /finance/cashbox/manager/settlement` va `GET /finance/cashbox/all-info`
  (menejer) javobiga ham `hq_ga_tollangan` qo'shildi (j8qCkJhV). Misol:
  `{ "kassadagi_summa": 900000, "berilishi_kerak": 500000, "olinishi_kerak":
  120000, "hq_ga_tollangan": 70000, "counterparty": "HQ" }`. →
  **Frontendda:** 🟢 `cashDetail.tsx` dagi `amountToReceive` endi to'g'ri
  qiymatni oladi; ixtiyoriy — `hq_ga_tollangan` ni ko'rsatish.
- [2026-10-14] ✏️ [integration/api-gateway] — `POST
  /integrations/:id/remittances` javobi (utIffRFx): `settled_amount`,
  `settled_count`, `unapplied_amount` (= `remitted_amount − settled_amount`)
  endi yozuvda ham saqlanadi; qarzga mos kelmasa yangi `warning` (satr):
  qoldiq > 0 — "To'lovning N so'mi hech bir qarz qatoriga sig'madi ...";
  qoldiq < 0 — aniq `order_ids` to'lovdan ko'p qarzni yopdi. Kassaga
  avvalgidek TO'LIQ summa yoziladi (`cashbox_posted`). → **Frontendda:** 🔧
  `ConnectionSettlement.tsx`: `const res = await createRemittance.mutateAsync(...)`
  — natija oynasida `settled_count / settled_amount / unapplied_amount` va
  `warning` ni ko'rsating; `<InputNumber max={outstanding} />` + "Qarzdan
  ortiq summa" ogohlantirishi va "To'lash" tugmasini bloklash (backend
  bloklamaydi — faqat ogohlantiradi).
- [2026-10-14] 🆕 [integration/api-gateway] — `GET /integrations/:id/remittances`
  (SUPERADMIN, ADMIN) — kargo to'lovlari ro'yxati (DxdZFdIk). Query:
  `status` (`active|cancelled`), `from_date`/`to_date` (yoki `fromDate`/`toDate`,
  `YYYY-MM-DD` — Toshkent kuni), `page`, `limit` (≤100, sukut 20), yangisi
  birinchi. Javob: `data.items[]` = `{ id, integration_id, created_at, amount,
  settled_count, settled_amount, unapplied_amount, reference, note,
  created_by, status, cashbox_posted, cancelled_at, cancelled_by,
  cancel_reason }` + `data.pagination { total, page, limit, totalPages }`.
  Eski (migratsiyadan oldingi) yozuvlarda `settled_amount`,
  `unapplied_amount`, `cashbox_posted` — `null` ("noma'lum", 0 emas). →
  **Frontendda:** 🔧 ConnectionSettlement'ga "Olingan to'lovlar" jadvali
  (sana, summa, yopilgan qatorlar soni, o'tkazma raqami/chek, izoh, kim
  kiritdi, holat); qarz qatorlari jadvaliga `remittance_id` ustuni (qaysi
  to'lov yopgan). To'lov qayd etilgach ro'yxatni invalidatsiya qiling.
- [2026-10-14] 🆕 [integration/api-gateway] — `POST
  /integrations/:id/remittances/:remittance_id/cancel` (SUPERADMIN, ADMIN),
  body `{ reason?: string (≤500), reverse_cashbox?: boolean }`, javob 200
  (DxdZFdIk). O'chirmaydi: `status=cancelled` + kim/qachon/sabab; shu to'lov
  yopgan qarz qatorlari PENDING ga qaytadi ("kargo bizga qarz" shuncha
  ORTADI); to'lov kassaga yozilgan bo'lsa MAIN kassadan teskari chiqim BIR
  MARTA yoziladi. Javob: `{ remittance_id, status: "cancelled", amount,
  cancelled_at, cancelled_by, cancel_reason, reopened_count,
  reopened_order_ids, cashbox_reversed, settlement_reverted }`; takroriy
  bosish — 200 `idempotent: true`. Xatolar: MAIN kassada mablag' yetmasa —
  400 "Kassadan teskari chiqim yozilmadi — to'lov bekor qilinmadi: …" (hech
  narsa o'zgarmaydi); ESKI yozuvda kassaga yozilgani noma'lum bo'lsa — 409
  (operator `reverse_cashbox: true|false` ni aniq yuborishi kerak). →
  **Frontendda:** 🔧 jadvaldagi har qatorga "Bekor qilish" tugmasi +
  tasdiq oynasi: "Bu to'lov bekor qilinadi, kargo qarzi N so'mga ORTADI va
  Asosiy kassadan N so'm chiqim yoziladi"; sabab maydoni; 409 da
  "Kassaga yozilganmi?" tanlovi bilan qayta yuborish; muvaffaqiyatdan keyin
  qarz qatorlari, `receivable-balance` va kassa so'rovlarini invalidatsiya
  qiling.

### 2026-10-14 — Guruh D: yuborish tarixi, shaxsiy Telegram, realtime, shablonlar, segmentlar, OTP kvotasi

- [2026-10-14] 🆕 [notification] — **Yuborilgan xabarlar tarixi** (7Vozou5x),
  SUPERADMIN/ADMIN:
  - `GET /notifications/sent?page&limit&status&type&created_by` →
    `{ items: [{ dispatch_id, status, type, category, priority, title,
    body_preview, channels, recipients, dispatched, skipped_by_preference,
    by_channel, channel_status, no_provider, message, created_by: { id, name,
    role }, created_at, finished_at }], meta }`. `status`:
    `running | sent | partial | inbox_only | skipped | failed`. Faqat qo'lda
    (admin) yuborilganlar; tizim hodisalari (buyurtma holati) bu yerda yo'q.
  - `GET /notifications/sent/:dispatch_id?page&limit` → yuqoridagi + `body`,
    `link`, `audience`, `error`, JONLI `channel_status` (masalan
    `{ in_app: { sent: 2 }, sms: { queued: 1, not_eligible: 1 }, telegram:
    { sent: 3, failed: 1 }, email: { no_provider: 2 } }`) va `undelivered:
    { items: [{ notification_id, recipient_id, name, role, failures: [{
    channel, status, reason }] }], meta }` — telefon raqami YO'Q.
  - `POST /notifications/dispatch` tanasida yangi ixtiyoriy
    `client_request_id` (UUID, har "Yuborish" bosilishiga bitta, qayta
    urinishda O'SHA qiymat) — u `dispatch_id` bo'ladi. Ayni id bilan takror
    → **qayta yuborilmaydi**, javob 200 `{ duplicate: true, status, ... }`.
    Javobda yangi `channel_status` (kanal × holat soni).
  → **Frontendda:** 🔧 (1) natija paneli: har kanal alohida qator — yashil
  `sent`/`queued`/`emitted`, qizil `failed`, SARIQ `skipped`/`no_provider`/
  `not_eligible` ("provayder ulanmagan" / "telefon yo'q") — `skipped` ni
  "yuborildi" DEMANG; (2) 504 bo'lsa: "Noma'lum — tarixdan tekshiring" +
  `/notifications/sent/<client_request_id>` havolasi (`status: running` →
  "jarayonda"); (3) yangi sahifa `/notifications/sent` (jadval: sana,
  sarlavha, kim yubordi, qabul qiluvchilar, kanal chiplari, natija), qator
  ochilganda to'liq matn + kanal kesimi + "Yetkazilmaganlar" (ism + rol +
  sabab); faqat superadmin/admin; 390px da gorizontal scrollsiz.
- [2026-10-14] 🆕 [notification] — **Shaxsiy Telegram** (rCFZAmOz):
  - `POST /notifications/telegram/link` (istalgan tizimga kirgan rol, tana
    yo'q) → `{ token, expires_at, deep_link, command }` — 15 daqiqalik havola
    `https://t.me/<bot>?start=<token>` (`TELEGRAM_BOT_USERNAME` sozlanmagan
    bo'lsa `deep_link: null`, `command: "/start <token>"`). Bot shaxsiy
    chatda `/start <token>` ni oladi va chatni akkauntga ulaydi; `/stop` —
    uzadi. Bot tokeni yo'q → 503.
  - `TELEGRAM` kanali guruh nishonisiz (`telegram.market_id/group_id`
    yo'q) dispatch'da endi **shaxsiy chatga** ketadi (outbox orqali):
    `delivery.telegram`: `queued` → `sent` | `failed` (+`telegram_error`,
    `blocked_by_user: ...`); chat ulanmagan — `skipped` +
    `telegram_reason: 'no_telegram_id'` (dispatch yiqilmaydi). Javobdagi
    `by_channel.telegram` = navbatga qo'yilganlar soni.
  - `POST /notifications/telegram/broadcast` (SUPERADMIN/ADMIN) — `{ title,
    body?, roles? | broadcast? | recipient_ids?, client_request_id? }` →
    dispatch javobi (`by_channel.telegram`, `channel_status.telegram`);
    yakuniy sent/failed — `GET /notifications/sent/:dispatch_id`.
  → **Frontendda:** 🔧 profil sahifasida "Telegram'ni ulash" tugmasi
  (`deep_link` ni yangi oynada ochish, bo'lmasa `command` ni ko'rsatish);
  admin "Xabar yuborish" kanallarida Telegram (shaxsiy) va natijada
  `skipped` = "Telegram ulanmagan".
- [2026-10-14] 🔧 [gateway/realtime] — **Realtime mijozi** (m9BOlEbE).
  Backend yo'li tayyor va spec bilan qulflangan: socket.io namespace
  `/realtime` (gateway hosti), ulanish `io(`${API}/realtime`, { auth: {
  token: <access_token> } })` (yoki `Authorization: Bearer`). Ulanishda
  `connected` `{ user_id, roles }`; token yo'q/soxta → `error` va uziladi.
  Hodisa `notification:new`: aniq qabul qiluvchiga — to'liq inbox qatori
  (`id`, `title`, `body`, `type`, `category`, `priority`, `is_read`,
  `created_at`, `delivery`, ...); rol/broadcast dispatch'da — BITTA signal
  `{ type, category, priority }` (`id` YO'Q).
  → **Frontendda:** 🔧 `socket.io-client` qo'shib `shared/lib/realtime.ts`:
  `notification:new` kelganda `queryKeys.notificationsInbox.all` va
  unread-count ni invalidate (payload'da `id` bo'lsa `setQueryData` bilan
  qo'shish mumkin); access token yangilanganda qayta ulanish; uzilganda
  60 s polling (hozirgi `refetchInterval`) fallback bo'lib qolsin.
- [2026-10-14] 🆕 [notification/identity] — **Shablonlar va uch til**
  (C4R3YyvH):
  - `users.language` (`uz | ru | en`, sukut `uz`, DB CHECK): `PATCH
    /auth/my-profile` va `PATCH /users/:id` tanasida yangi ixtiyoriy
    `language`. Mijoz yaratishda (`identity.customer.create`) ham `language`.
    ⚠️ Xodim uchun bildirishnoma tili hozircha `settings.appearance.language`
    (UI tili) ustun — profilda til tanlansa ikkalasini birga saqlang.
  - `GET /notifications/templates?code&lang` (SUPERADMIN/ADMIN) → `{ items:
    [{ id, code, lang, channel, title, body, required_vars, is_active,
    updated_by, updated_at, source: 'db', encoding, parts, units }], defaults:
    [{ code, lang: 'uz', channel: null, title, body: null, source: 'default',
    encoding, parts }], languages, channels, forbidden_vars }`. `defaults` —
    DB'da `uz` shabloni yo'q katalog turlari (faqat ko'rsatish uchun,
    yuborishda QO'LLANMAYDI).
  - `PUT /notifications/templates` (SUPERADMIN/ADMIN) `{ code (katalog turi),
    lang, channel?: null | realtime|telegram|sms|email|push, title, body?,
    required_vars?, is_active? }` → yaratadi (201) yoki yangilaydi (200).
    `{{var}}` lar `required_vars` ga qo'shiladi; umumiy (`channel: null`) va
    `sms` shablonlarida mijoz ismi/manzili/mahsulotlari (`forbidden_vars`) →
    400 (PII). Javobda `encoding` (`GSM-7` 160 / `UCS-2` 70 belgi) va `parts`.
  - Yuborishda: DB'da shu tur uchun shablon bo'lsa matn qabul qiluvchi
    TILIDA renderlanadi (til → `uz` → xom matn) va inbox qatoriga yoziladi;
    o'zgaruvchi yetishmasa — asl (chaqiruvchi) matni. Dispatch javobida
    `template: { code, applied, fallback_raw, errors, by_lang }`.
  → **Frontendda:** 🔧 profilda til tanlovi (`language`); admin "Shablonlar"
  sahifasi: tur × til jadvali (`defaults` asos matn sifatida), tahrirlashda
  SMS bo'lak hisobi (`parts`, kirill — qimmatroq ogohlantirishi) va 400
  matnini ko'rsatish. Inbox `title`/`body` ni avvalgidek ko'rsating
  (frontend `type`+`data` dan o'z tilida renderlashi — keyingi bosqich,
  `locales/*/notifications.json` kalitlari kerak).
- [2026-10-14] 🆕 [notification] — **Auditoriya konstruktori** (ebSV5oyP),
  hammasi SUPERADMIN/ADMIN. Asosiy endpoint — mavjud `POST
  /notifications/audience/preview` (alohida `/campaigns/audience/preview`
  QURILMAGAN):
  - yangi `with_sample: true` → javobda `sample: [{ id, role, phone:
    '***7434' }]` (≤20; to'liq raqam va ism tarmoq javobida YO'Q);
  - yangi `audience_segment_id` → saqlangan segment sharti bilan jonli son;
  - `segment.max_orders` (buyurtmalar soni "dan–gacha" — `min_orders` bilan);
    teskari oraliq (`min_orders > max_orders` yoki `last_order_from >
    last_order_to`) → 400;
  - 0 ta → 200, `warnings: ['empty_audience']`, `hint` matni (xom 400 emas);
    filtrsiz so'rov → 400 "Auditoriya bo'sh: ...".
  - `GET /notifications/audience/segments` → `{ items: [{ id, name,
    description, audience, last_total, last_counted_at, created_by,
    created_at }] }`; `POST /notifications/audience/segments` `{ name,
    description?, roles? | broadcast? | include_customers? +
    confirm_all_customers? + segment? }` → 201 (faqat SHART saqlanadi; takror
    nom → 409, filtrsiz → 400); `DELETE /notifications/audience/segments/:id`.
  → **Frontendda:** 🔧 `/campaigns/new` sahifasi: segment konstruktori
  (hudud → tuman, market, oxirgi buyurtma oralig'i, buyurtmalar soni
  min–max, auditoriya turi) — har o'zgarishda debounce bilan preview
  ("Auditoriya: N ta"), filtrsiz holatda "filtr tanlang" (so'rov
  yubormang); "Namunani ko'rish" — `with_sample: true`; `dispatch_allowed`/
  `campaign_allowed: false` bo'lsa QIZIL xato va "Yuborish" bloklangan;
  segmentni nom bilan saqlash/tanlash (`audience_segment_id` bilan preview,
  yuborishda `segment.audience` maydonlarini dispatch/kampaniyaga bering);
  390px da bir ustun, filtrlar Collapse ichida.
- [2026-10-14] 🟢 [notification/sms] — OTP (tasdiq kodi) endi **alohida
  kunlik kvota** (`SMS_OTP_DAILY_CAP`, sukut 500) va alohida navbat
  ustuvorligi bilan (rkz0yBxr): reklama/tranzaksion SMS kvotani tugatsa ham
  login kodi ketadi. `GET /notifications/sms/status` javobida yangi
  `otp_used_today`, `otp_daily_cap` (`used_today`/`daily_cap` — endi OTP'siz
  umumiy oqim). → **Frontendda:** 🟢 ixtiyoriy — SMS sozlamalarida OTP
  kvotasini alohida ko'rsatish.

### 2026-10-14 — Faoliyat jurnali: kim, nima, sahifalash, settlement (Guruh C)

- [2026-10-14] ✏️ [gateway] — `GET /activity-logs/actions` (y8CxCtcK) endi
  REYESTRDAN: `data` — avvalgidek fe'l satrlari (`string[]`, endi 16 emas,
  50+ ta: `order.sell`, `finance.manual_expense`, `investor.profit_calculated`
  ...), YANGI `registry` va `categories`:
  ```json
  { "data": ["order.sell", "..."],
    "registry": [{ "action": "finance.manual_expense", "label": "Qo'lda chiqim",
      "category": "finance", "category_label": "Moliya",
      "icon": "minus", "tone": "rose", "known": true }],
    "categories": [{ "key": "order", "label": "Buyurtma" }, { "key": "finance", "label": "Moliya" },
      { "key": "auth", "label": "Kirish" }, { "key": "branch", "label": "Filial" },
      { "key": "integration", "label": "Integratsiya" }, { "key": "logistics", "label": "Logistika" },
      { "key": "notification", "label": "Bildirishnoma" }, { "key": "general", "label": "Umumiy" }] }
  ```
  → **Frontendda:** 🔧 `getActivityActions` `registry`/`categories` ni o'qisin;
  "Amal" filtri — antd `Select` `options` = kategoriya bo'yicha optGroup
  (`categories` tartibida, ichida `registry[].label`, qiymat — `action`).
  Ikona nomlari umumiy so'z (`plus`, `minus`, `wallet`, `login`, `warning`,
  `swap` ...) — o'z ikonka kutubxonangizga moslang; `tone` — BeePost tonlari.
- [2026-10-14] ✏️ [gateway] — `GET /activity-logs` (va `/entity/...`,
  `/user/:id`) har qatorga YANGI maydonlar:
  - `action_meta` — `{ action, label, category, category_label, icon, tone, known }`
    (reyestrda yo'q eski fe'l: humanize yorliq `"Order batch sent"`,
    `icon: "dot"`, `tone: "slate"`, `known: false` — UI sinmaydi);
  - `actor_status` — `snapshot` (qatordagi yozilgan paytdagi ism) /
    `resolved` (identity'dan) / `unresolved` (id bor, ism topilmadi) /
    `system` (aktyorsiz: cron/outbox/webhook);
  - `actor.resolved: boolean`; `actor.name`/`actor.role` — avval QATORDAGI
    (amal paytidagi) qiymat, keyin identity (rol keyin o'zgarsa ham eski qator
    o'zgarmaydi). Superadmin va mijoz amallarida endi ism bor ("1" emas).
  - ⚠️ `actor.phone_number` endi doim `null` (jurnal "Kim" lookup'i telefon
    qaytarmaydi — y8CxCtcK).
  - `cursor_ts` — mikrosekundli vaqt (texnik, ko'rsatish shart emas).
  → **Frontendda:** 🔧 "Amal" ustunida `action_meta.label` + ikona/rang;
  "Kim" ustunida `actor.name` (bo'sh bo'lsa `actor_status === 'unresolved'` →
  "#<id> (topilmadi)", `system` → "Tizim"). Telefonni actor'dan ko'rsatmang.
- [2026-10-14] ✏️ [gateway] — `GET /activity-logs` sahifalash ANIQ (8eYmt4NV):
  har `page <= totalPages` qatorli (avval 90-sahifadan keyin bo'sh edi),
  `meta.total` = haqiqatan o'qiladigan qatorlar. YANGI `meta` maydonlari:
  - `next_cursor` (satr | null) — keyingi sahifa kursori;
  - `truncated: true`, `total_all`, `hint` — bir nechta servis bo'ylab
    10 000 qatordan chuqur (bunda `total`/`totalPages` 10 000 bilan
    cheklangan; `?service=` yoki sana oralig'i bilan cheklov yo'q);
  - `failed_services: string[]` — javob bermagan servislar (bo'lmasa kalit yo'q);
  - YANGI query `?cursor=<meta.next_cursor>` — istalgan chuqurlikda keyingi
    sahifa (`page` e'tiborsiz, javobda `meta.page: null`); buzilgan kursor → 400.
  → **Frontendda:** 🔧 `meta.truncated` bo'lsa jadval ustida `meta.hint` ni
  ogohlantirish sifatida ko'rsating; `failed_services` bo'lsa "ba'zi
  servislar javob bermadi" belgisi. Ixtiyoriy: "Yana yuklash" uchun
  `next_cursor`.
- [2026-10-14] 🆕 [order] — naqd hisob-kitob jurnalga yoziladi (jtB0i4y3):
  `entity_type=Settlement`, `entity_id` — kuryer/filial/market id,
  `action=created`, `metadata: { leg: 'courier_to_branch'|'branch_to_hq'|'hq_to_market',
  kind: 'advance'|'close_zero', amount, allocated, leftover, settled_count,
  settled_order_ids, request_id }`, `description`:
  "Hisob-kitob (kuryer → filial) #263: 150 000 so'm, 2 ta buyurtma yopildi".
  Filtr: `GET /activity-logs?entity_type=Settlement`.
  → **Frontendda:** 🔧 jurnal "Obyekt turi" filtriga `Settlement`
  ("Hisob-kitob") qo'shing; tafsilotda `metadata.leg`/`amount` ni ko'rsating.
- [2026-10-14] 🟢 [identity] — access token'da YANGI `name` claim (aktyor
  ismi jurnalga avtomatik yozilishi uchun). Mavjud maydonlar o'zgarmagan.
- [2026-10-14] 🟢 [identity] — takroriy login (AYNI qurilma/IP, 10 daqiqa
  ichida) yangi jurnal qatori yaratmaydi: mavjud `login` qatorida
  `metadata.count` oshadi, `metadata.last_at` yangilanadi (i6Nyedea).
  → **Frontendda:** ixtiyoriy — `metadata.count > 1` bo'lsa "×N" belgisi.
- [2026-10-14] 🟢 [all] — jurnal saqlash muddati (i6Nyedea): o'chirish
  `ACTIVITY_LOG_PRUNE_ENABLED` bayrog'i ortida, SUKUT BO'YICHA O'CHIQ
  (faqat dry-run sanash). Yoqilganda: login/logout/auth_failure + OTP — 90 kun,
  qolgan hamma fe'l (moliya, buyurtma, investor, settlement) — 1095 kun.
  API kontrakti o'zgarmaydi. → **Frontendda:** o'zgarish shart emas.

### 2026-10-14 — Investor dashboard API (vpKijXce)

- [2026-10-14] 🆕 [investor] — investorning O'ZI uchun marshrutlar
  (`@Roles(investor)`; doira faqat JWT `sub` → `investors.user_id`; query'dagi
  `investor_id` e'tiborsiz qoldiriladi va servisga yuborilmaydi):
  - `GET /investors/me` → `{ investor, summary }`.
    `investor`: `id, name, phone_number, status, created_at` (admin izohi
    `description`, `user_id` YO'Q).
    `summary`: `total_invested`, `investments_count`, `first_invested_at`,
    `last_invested_at`, `total_paid_profit`, `total_unpaid_profit`,
    `total_profit`, `profit_shares_count`, `current_percentage` (oxirgi foyda
    davrining foiz stavkasi, yozuv bo'lmasa `null`), `last_paid_at`.
  - `GET /investors/me/dashboard?months=12` (1..36, default 12) →
    `{ investor, summary, monthly: { months, items: [{ month: 'YYYY-MM',
    paid_amount, unpaid_amount, total_amount }] } }` — oy Toshkent bo'yicha,
    foyda davrining oxiri (`period_end`) ga ko'ra; bo'sh oylar 0 bilan.
  - `GET /investors/me/investments?page&limit&from_date&to_date` →
    `{ items: [{ id, amount, invested_at, branch_id, created_at }], meta,
    summary: { total_amount } }`.
  - `GET /investors/me/profits?page&limit&is_paid` → `{ items: [{ id, amount,
    percentage, period_start, period_end, is_paid, paid_at, created_at }],
    meta, summary: { total_paid_amount, total_unpaid_amount } }`.
  - Xatolar: login investorga bog'lanmagan → 404; bitta loginga 2+ investor →
    409; investor nofaol → 403; rol/sub yo'q → 403. Hech birida kompaniya
    ma'lumoti qaytmaydi (fail-closed).
  → **Frontendda:** 🔧 kartadagi 4–8-bandlar: `src/pages/investor-dashboard/`
  ("Mening investitsiyam" = `summary.total_invested`, "Ulush foizi" =
  `summary.current_percentage`, "To'langan foyda" = `summary.total_paid_profit`,
  "Kutilayotgan foyda" = `summary.total_unpaid_profit`; foyda tarixi jadvali —
  `/investors/me/profits`; oylik grafik — `/investors/me/dashboard`
  `monthly.items`). `DashboardEntry` da `role === "investor"` →
  `<Navigate replace to="/investor" />`; `/investor` marshruti
  investor/superadmin uchun; investor sidebar'ida operatsion menyular yo'q.
  404/409/403 da bo'sh holat + "administratorga murojaat qiling" ko'rsating —
  kompaniya dashboardiga QAYTARMANG.
- [2026-10-14] 🆕 [investor] — `GET /investors/:investor_id/dashboard?months=`
  (superadmin/admin) — investor ko'radigan AYNAN shu `{ investor, summary,
  monthly }` javobi (TC7 nazorat).
  → **Frontendda:** 🔧 superadmin `/investor` sahifasini ochganda investor
  tanlab shu endpointdan foydalaning (tarix uchun mavjud
  `/investors/:investor_id/investments` va `/investors/:investor_id/profits`).
- [2026-10-14] ✏️ [investor] — `POST /investors` va `PATCH /investors/:id`
  endi `user_id` qabul qiladi (investor login qiladigan `users.id`; satr yoki
  raqam, musbat butun son). `PATCH` da `user_id: null` — bog'lanishni uzadi.
  Bitta login ikkinchi investorga bog'lansa 400. Ilgari bu maydon gateway'da
  yo'q edi (400 `property user_id should not exist`) — natijada hech bir
  investor login bilan bog'lanmagan.
  → **Frontendda:** 🔧 investors-ops formasiga "Login (foydalanuvchi)"
  tanlovini qo'shing va `user_id` yuboring.
- [2026-10-14] 🟢 [investor] — `GET /analytics/dashboard` investorga allaqachon
  403 (DASHBOARD_ROLES, ukulko6O/EgizXSKW) — o'zgarish yo'q.

### 2026-10-14 — Moliya/kassa kartalari (Codex ishini tekshirish)

- [2026-10-14] ✏️ [branch] — `DELETE /branches/:id` endi filialning PULINI
  ham tekshiradi (T4eu8kxu): HQ'ga qarzi bo'lsa (sotilgan, lekin
  topshirilmagan savdo) 400 "… filialning HQ'ga N so'm qarzi bor …";
  BRANCH kassasida qoldiq bo'lsa (musbat/manfiy, naqd yoki karta) 400
  "… filial kassasida qoldiq bor …"; moliya/buyurtmalar xizmati javob
  bermasa 503 (o'chirish bo'lmaydi). → **Frontendda:** 🔧 o'chirish
  tasdig'idan keyin 400/503 javobidagi `message` ni to'liq ko'rsating
  (umumiy "Xatolik" emas); 503 da "qayta urinib ko'ring".
- [2026-10-14] 🟢 [api-gateway/finance] — `/finance/cashbox/payment/courier|market|branch-to-main`
  DTO'lari `amount` = 0, bo'sh, `null` (FE'dagi `Number('100 000')` → NaN →
  JSON `null`) va manfiyni 400 bilan rad etadi — regressiya spec qo'shildi
  (qGaxcaD4). → **Frontendda:** 🔧 summa `InputNumber` (probel-ajratgich
  parser) yoki yuborishdan oldin `amount > 0` tekshiruvi; xatoda backend
  `message`; har uch oyoqqa tasdiq.

- [2026-10-14] ✏️ [api-gateway/finance] — qo'lda kuryer/market/filial→HQ
  to'lovi va `PATCH /finance/cashbox/spend|fill`: `Idempotency-Key`
  bo'lmasa har HTTP so'rov ALOHIDA to'lov (soatga bog'liq emas — eski 30 s
  oynasi butunlay yo'q). Kalit bo'lsa — ayni kalitli takroriy so'rov 200 va
  `data.idempotent: true` (kassa kirim/chiqimida xabar "... allaqachon
  bajarilgan (takroriy so'rov)"). 255 belgidan uzun kalit — 400 (TMgL1zvq).
  → **Frontendda:** 🔧 kuryer/market/filial to'lovlarida kalit allaqachon bor
  (`paymentIdempotency.ts`). `cashboxSpend`/`cashboxFill` (`entities/payments/index.ts`)
  hali kalitsiz — har submit uchun `crypto.randomUUID()` yaratib, retry'da
  ayni kalitni yuboring; `data.idempotent: true` bo'lsa "avval qabul
  qilingan" deb ko'rsating (ikkinchi muvaffaqiyat toast'i emas).
- [2026-10-14] 🆕 [api-gateway/finance] — `POST /finance/operator-payments`
  ixtiyoriy `Idempotency-Key` sarlavhasini qabul qiladi: ayni kalitli
  takroriy so'rov pulni qayta yechmaydi, 200 va `data.idempotent: true`
  qaytaradi. To'lov qarzdan (`earned - paid`) oshsa 400 "To'lov miqdori
  operatorga qarzdan oshib ketdi"; MAIN kassada naqd yetmasa 400
  "Insufficient cash balance" — ikkala holatda HECH NARSA yozilmaydi
  (to'lov qatori, kassa chiqimi va P&L yozuvi bitta tranzaksiyada)
  (FJVqcUTv). → **Frontendda:** 🔧 `finance-operators` formasida `comment`
  o'rniga `note` (2DCQKd37), har submit uchun `Idempotency-Key`, 400
  javobidagi `message` ni ko'rsating.
- [2026-10-14] ✏️ [api-gateway/finance] — `POST /finance/financial-balance/entries`:
  takroriy `Idempotency-Key` endi HTTP **200** (ilgari HTTP 201, body 200) va
  `data.idempotent: true` bilan mavjud yozuvni qaytaradi; yangi yozuv — 201,
  nol summa — 200 `skipped`. Kalit aktor bo'yicha nom fazosida saqlanadi
  (cSNJN7GP). → **Frontendda:** `FinancialEntryModal` 200 ni ham muvaffaqiyat
  deb qabul qilsin; `idempotent: true` da "yozuv avval saqlangan" deb ko'rsating.
- [2026-10-14] 🔧 [finance] — `GET /finance/financial-balance` market qatori
  (`markets.allMarketCashboxes[].balance`) — kassaning IMZOLI balansi
  (musbat = marketga qarzmiz), Σ balance = `markets.marketPayable`, karta
  "jami"si esa `marketsTotalBalans = −marketPayable` (IaMK2tf2, 2026-10-12
  yozuviga aniqlik). → **Frontendda:** 🔧 `lib/financialBalance.ts:134`
  `-Math.abs(rawBalance)` ni `-rawBalance` ga almashtiring (xom `balance`
  EMAS — aks holda qatorlar yig'indisi "jami" ga teskari ishorali bo'ladi);
  shunda market bizga qarzdor bo'lsa musbat ko'rinadi va Σ qatorlar = jami.
  Sanoq — `nonZeroCount`, `truncated: true` bo'lsa "top-500" yozuvi.
- [2026-10-14] 🟢 [finance] — `financial-balance/history` `source_type`
  tekshiruvi finance-service ichida ham (RMQ chaqiruvchilari 500 emas 400
  oladi) (b1QxU3qa); `financial-balance/top-impacts` da son bo'lmagan
  `page`/`limit` sukut qiymatiga tushadi (vmLTsAok). Frontendda o'zgarish shart emas.

### 2026-10-14 — Guruh F (buyurtma va pochta) tekshiruvi

- [2026-10-14] ✏️ [order] — `GET /orders` (va `order.find_all_enriched` /
  `findByIdEnriched` ishlatadigan barcha boyitilgan javoblar) har buyurtmada
  `courier: { id, name, phone_number } | null` qaytaradi (xWsCAA5N). Manba:
  `courier_id`, u bo'sh bo'lsa (bekor qilish oqimi) — buyurtma pochtasining
  kuryeri; filial/hudud pochtasi (`courier_id = 0`) — `null`. Maosh, tarif,
  login chiqmaydi. `fetch_all=true` — bitta so'rovda eng ko'pi 5000 qator,
  `total` esa haqiqiy jami (`total_pages > 1` yoki `total > data.length` —
  ro'yxat kesilgan).
  → **Frontendda:** 🔧 `exportOrdersToExcel.ts` `getCourierName` endi
  `order.courier.name` ni oladi (o'zgarish shart emas). `orders/index.tsx`
  dagi 100 talik sahifalash siklini bitta `fetch_all=true` so'rovga
  almashtiring; `total > data.length` bo'lsa "eksport to'liq emas — filtrni
  toraytiring" ogohlantirishini ko'rsating (jimgina kesmang). Haqiqiy
  `.xlsx` (`xlsx-js-style`/`exceljs`) va "Umumiy" yig'indi qatori —
  frontend ishi. `printLabelPdf.ts` yorlig'ida kuryer ismi/telefoni endi
  to'ladi.

- [2026-10-14] ✏️ [order] — `PATCH /orders/:id` va `/orders/:id/full`
  dagi `items[]` endi `product_name` ni saqlaydi (tashqi, katalogsiz
  satr: `{ product_id: null, product_name, quantity }`). Satrlar buyurtma
  bilan bitta tranzaksiyada almashtiriladi. 400 holatlari (hech narsa
  o'chirilmaydi): `items: []`; satrda `product_id` ham, bo'sh bo'lmagan
  `product_name` ham yo'q; `product_id` raqam emas; `quantity` butun son
  emas yoki < 1 (52NJNGaH). Hamkor API (`order.update_full`) yuboradigan
  nomlar ham endi yo'qolmaydi; hamkor `items: []` yuborsa ham 400.
  → **Frontendda:** 🔧 `newOrderUpdateRules.ts` `normalizeItems` satrni
  `product_id ?? 'name:' + product_name` bo'yicha kalitlasin va
  `product_id` yo'q satrni tashlab yubormasin; payloadda tashqi satr
  `{ product_name, quantity }` (yoki `product_id: null` bilan) ketsin.
  `new_orderUpdate.tsx` da mahsulot ro'yxati o'zgargan-u payload bo'sh
  bo'lsa jimgina yopmasdan ogohlantirish chiqsin; barcha mahsulot
  o'chirilsa backend 400 qaytaradi — `message` ni ko'rsating.

- [2026-10-14] ✏️ [api-gateway/logistics] — `GET /post/orders/:id`,
  `/post/orders/rejected/:id` va `GET /post/return-requests/list` ichidagi
  boyitilgan obyektlarning oq ro'yxati aniqlashtirildi (VfgcnxDa). 12-oktabr
  versiyasi pochta detali ishlatadigan maxfiy bo'lmagan maydonlarni ham
  kesib qo'ygan edi — qaytarildi:
  `market` = `id/name/phone_number`;
  `customer` = `id/name/phone_number/extra_number/address/district_id/region_id`;
  `district` = `id/name/sato_code/region_id/assigned_region/region/assignedToRegion`
  (`region`/`assignedToRegion` ichida `id/name/sato_code`).
  `market_tg_token`, `username`, `salary`, `tariff_*`, `commission_*`,
  `settings`, `password`, `refresh_token` hech qachon chiqmaydi.
  → **Frontendda:** 🔧 `PostOrder.market/customer/district` tiplarini shu
  ro'yxatga toraytiring (`Market` tipidagi `username/salary/tariff_home`
  pochta detalida endi yo'q); `printMode.ts` (`extra_number`) va
  `dispatchRegion.ts` (`assigned_region`) avvalgidek ishlaydi.

### 2026-10-14 — SMS kartalari qayta tekshiruvi (3fRbyadQ, 8auPBa1O, sVByLMnt)

- [2026-10-14] ✏️ [notification/sms] — `GET /notifications/sms/report` javobiga
  qo'shimcha maydonlar: `months` (`[{ month: 'YYYY-MM', total, delivered, failed,
  parts, cost, untariffed }]`) va `by_class` (`[{ message_class, ... }]`); `days`
  va `totals` o'zgarmagan. `from`/`to` faqat sana (`YYYY-MM-DD`) bo'lsa endi
  Toshkent kuni sifatida o'qiladi (`to` kuni ham KIRADI); zona bilan ISO
  (`...T00:00:00+05:00`) avvalgidek. `days[].day` endi server vaqt zonasidan
  qat'i nazar to'g'ri Toshkent sanasi (8auPBa1O). → **Frontendda:** 🔧
  `SmsReportTab` da oylik yig'indi va sinf kesimini ko'rsatish (ixtiyoriy);
  hozirgi `+05:00` bilan yuborish ishlayveradi.
- [2026-10-14] 🟢 [notification] — yangi bildirishnoma turi `sms.balance_low`
  (CRITICAL, `system`, o'chirib bo'lmaydi): SMS provayder balansi
  `SMS_BALANCE_ALERT_THRESHOLD` dan tushsa adminlar inboxiga, Toshkent kuniga
  bir marta (`data: { day, provider, balance, threshold }`). Avval tur katalogda
  yo'qligi sabab dispatch 400 bilan yiqilib, ogohlantirish umuman kelmasdi.
  → **Frontendda:** `GET /notifications/types` dan yorliq avtomatik keladi;
  maxsus ikonka kerak bo'lsa — `sms.` prefiksi.
- [2026-10-14] 🟢 [notification/sms] — reklama SMS tungi taqiqi
  (`NOTIF_PROMO_QUIET_HOURS`, Toshkent) endi YUBORISH paytida ham tekshiriladi:
  navbatda turgan reklama taqiq oynasida ketmaydi, oyna tugashiga suriladi
  (sVByLMnt). Kampaniya tarixidagi `pending` shunday qatorlarni ham o'z ichiga
  oladi. → Frontendda o'zgarish shart emas.

### 2026-10-14 — Guruh E: analitika / dashboard

- [2026-10-14] ⚠️ [analytics] — `GET /analytics/dashboard?all=true` ("Barchasi")
  endi HAQIQIY butun davr EMAS: 12-oktabrdagi yozuvdagi `clamped: false`,
  `effective_from` = 1970 BEKOR. Oyna eng so'nggi **366 kun** (Toshkent kuni
  boshidan) bilan cheklanadi (audit C3; chegarasiz oyna tarix o'sgani sari
  2,5 s byudjetdan chiqib 503 berardi). Javob yuqori darajasida (admin, market
  va kuryer dashboardi): `clamped: true`, `effective_from`, `effective_to`
  (ISO, qo'llangan oyna), `max_span_days: 366`; `message` —
  `"Dashboard infos (oxirgi 366 kun)"`. Market/kuryer dashboardida `myStat`
  ichida ham `applied_range` bor. Oddiy sana oralig'ida bu maydonlar yo'q
  (uN1tjjGu).
  → **Frontendda:** 🔧 "Barchasi" yozuvi ostida `clamped` bo'lsa
  "Oxirgi 366 kun: {effective_from} – {effective_to}" ni ko'rsating
  (Toshkent sanasi, `DD.MM.YYYY`); "butun davr" deb yozmang.
- [2026-10-14] ✏️ [analytics] — reyting meta'lari (`topMarketsMeta`,
  `topBranchesMeta`, `marketRatingMeta`, `rankingMeta`, kuryer dashboardida
  `topCouriersMeta`) endi `min_orders`, `filtered_out` dan tashqari reyting
  HISOBLANGAN davrni ham beradi: `from`, `to` (ISO, Toshkent kuni
  chegaralari). Teng ulushda ko'proq buyurtmali qator oldinda (PQt3n1N0,
  9zbSDkUI).
  → **Frontendda:** 🔧 "Top marketlar / filiallar / kuryerlar" kartasi
  sarlavhasida davrni meta'dan yozing (masalan "01.09 – 18.09"); bo'sh
  bo'lsa "kamida 30 buyurtma kerak" EMAS — `filtered_out > 0` bo'lsa
  "{filtered_out} ta {min_orders} tadan kam buyurtmali", aks holda "Bu davrda
  buyurtma yo'q". Bo'sh kartaga `compact` uzating (`DashboardPage.tsx`
  `<TopPerformers … compact />`, ≤120–170px) — 9zbSDkUI TC4/TC6.
- [2026-10-14] ⚠️ [analytics] — `GET /analytics/dashboard`: filial xodimining
  filiali (JWT'da `branch_id` yo'q va branch-service javob bermadi) yoki
  market operatorining marketi (identity javob bermadi) aniqlanmasa endi
  **503** (ilgari 200 + kompaniya bo'yicha raqamlar / soxta nollar). Filial
  dashboard'i (`branchDashboard`) tushsa `failed_parts: ['branchDashboard']`.
  Filial dashboard'i endi order bo'laklari bilan parallel olinadi — filial
  roli uchun javob vaqti ~2 baravar qisqardi (VkwhHqvW).
  → **Frontendda:** 🔧 503 da "Ma'lumot olinmadi, qayta urinib ko'ring"
  holatini ko'rsating (0 lar emas); `failed_parts` dagi bo'limni "olinmadi"
  deb belgilang.
- [2026-10-14] ✏️ [analytics] — kuryer roli uchun `GET /analytics/dashboard`
  da `topCouriers` endi to'ldiriladi (ilgari doim `[]`): tanlangan davr
  bo'yicha top-10, har qator faqat `courier_id`, `courier_name`,
  `total_orders`, `successful_orders`, `success_rate` (pul maydonlari yo'q).
  Yangi: `topCouriersMeta` (`min_orders`, `filtered_out`, `from`, `to`),
  `myRank` (so'rovchining to'liq reytingdagi o'rni, yo'q bo'lsa `null`),
  `myRanking` (o'z qatori). Reyting olinmasa —
  `failed_parts: ['topCouriers']` (5tUEVG1B).
  → **Frontendda:** 🔧 kuryer dashboardida reyting kartasi; o'z qatorini
  `courier_id === user.id` (yoki `myRank`) bo'yicha ajrating, top-10 dan
  tashqarida bo'lsa pastida "Siz: {myRank}-o'rin" qatorini (`myRanking`)
  ko'rsating.
- [2026-10-14] 🔧 [analytics] — `GET /analytics/revenue` kontrakti
  (2026-10-08, faAfgvW1) qayta tekshirildi: `data[]` (`period`, `label`,
  `ordersCount`, `revenue`), `summary {totalRevenue, totalOrders,
  avgRevenue}`, `chart {labels, values}` to'ldirilgan, raqamli kalitlar yo'q
  (2Fj7iw1k). Backend o'zgarishi yo'q.
  → **Frontendda:** 🔧 `FinancialAnalysis.tsx`: `rawRevenuePoints` zaxira
  yo'lini olib tashlab `data` dan o'qing; chartData ga
  `orders: ordersCount` va `avgOrderValue = revenue / ordersCount` qo'shing;
  "Aralash" (Combo) — ikki o'q: `Bar dataKey="orders"` (o'ng o'q),
  `Line dataKey="revenue"` (chap o'q); tooltip'da daromad + buyurtma soni +
  o'rtacha qiymat; grafik tepasida davr yakuni chipi:
  "Jami: {summary.totalRevenue} so'm · {summary.totalOrders} ta · o'rtacha
  {totalRevenue/totalOrders} so'm". `RevenueResponse` tipiga `summary?`.
- [2026-10-14] 🟢 [analytics] — `GET /analytics/kpi`: `averageFulfillmentHours`
  va `onTimeRate` endi order-service'da bitta SQL agregatidan
  (`order.analytics.fulfillment_stats`) — qiymatlar o'sha formula, javob
  shakli o'zgarmagan; KPI endi bitta parallel bosqichda (≤ 5 RMQ chaqiruv)
  qaytadi. Bu bo'lak olinmasa `failed_parts: ['fulfillment']` (ilgari butun
  KPI 503) (mKS1mjNr).
  → **Frontendda:** o'zgarish shart emas; `failed_parts` da `fulfillment`
  bo'lsa yetkazish vaqti/SLA ni "olinmadi" deb ko'rsating.

### 2026-10-14 — Bildirishnoma auditoriyasi va kampaniya navbati (W8aerwL6, xHPdpj0W)

- [2026-10-14] ✏️ [notification] — `POST /notifications/dispatch` endi
  mijoz va superadminni ham nishonlaydi (W8aerwL6). Yangi ixtiyoriy
  maydonlar: `include_customers: boolean`, `confirm_all_customers: boolean`,
  `segment: { region_id?, district_id?, market_id?, last_order_from?,
  last_order_to?, min_orders? }` (segment — mijozning BUYURTMALARI bo'yicha,
  faqat mijozlarga qo'llanadi). Qoidalar: `roles:['customer']` bayroqsiz →
  400 (matn nima qilishni aytadi); `include_customers: true` segmentsiz va
  `confirm_all_customers: true` siz → 400; segment mijozsiz → 400.
  `roles:['superadmin']` endi ishlaydi; `broadcast: true` — barcha xodimlar
  (superadmin ham), mijozlar faqat `include_customers` bilan. Sinxron
  dispatch chegarasi 5000 (oshsa 400, jimgina kesilmaydi).
  → **Frontendda:** 🔧 "Xabar yuborish" formasiga "Mijozlar" bo'limi:
  `include_customers` + segment filtrlari (hudud/tuman/market/oxirgi buyurtma
  oralig'i/min buyurtmalar), segmentsiz "Barcha mijozlar" tanlansa alohida
  tasdiq (checkbox) → `confirm_all_customers: true`. 400 matnini foydalanuvchiga
  ko'rsating.
- [2026-10-14] 🆕 [notification] — `POST /notifications/audience/preview`
  (SUPERADMIN/ADMIN; hech narsa yubormaydi). Body — dispatch'dagi nishon
  maydonlari (`recipient_id(s)`, `roles`, `broadcast`, `include_customers`,
  `confirm_all_customers`, `segment`). Javob `data`: `{ exact, total,
  by_role: {rol: son}, by_channel: { in_app, realtime, push, sms, email: 0,
  telegram: null }, explicit, not_found, limits: { dispatch_max: 5000,
  campaign_max }, dispatch_allowed, campaign_allowed, warnings: [...] }`.
  Telefon/ism QAYTMAYDI. `warnings`: `includes_customers`, `all_customers`,
  `recipients_not_found`, `over_dispatch_cap_use_campaign`, `over_campaign_cap`.
  → **Frontendda:** 🔧 yuborishdan OLDIN tasdiqlash oynasi (BeePost
  send-message namunasi): matn, "N ta qabul qiluvchi", rollar kesimi, kanal
  bo'yicha yaroqlilar; `dispatch_allowed: false` bo'lsa kampaniya orqali
  yuborishni taklif qiling.
- [2026-10-14] 🆕 [notification] — Kampaniya navbati (xHPdpj0W), hammasi
  SUPERADMIN/ADMIN:
  - `POST /notifications/campaigns` → **HTTP 202** `{ campaign_id, status:
    'queued', total, scheduled_at, duplicate }`. **`Idempotency-Key` sarlavhasi
    majburiy** (yoki body `idempotency_key`): ayni kalit bilan takror → o'sha
    kampaniya (`duplicate: true`, yangi yaratilmaydi); ayni kalit + boshqa
    mazmun → 409. Body: `type` (katalog), `title`, `body?`, `data?`, `link?`,
    `category?`, `priority?`, `channels?` (faqat `in_app|realtime|push`;
    `sms/telegram/email` → 400), nishon (dispatch bilan bir xil yoki
    `recipient_ids` — boshqa nishon bilan birga emas), `scheduled_at?` (ISO,
    ≤90 kun). Chegara 20 000 (env `NOTIFICATION_CAMPAIGN_MAX_FANOUT`), oshsa 400.
  - `GET /notifications/campaigns?page&limit&status` — tarix (yangilari
    birinchi), `meta` bilan.
  - `GET /notifications/campaigns/:id` — progress: `status`
    (`queued|running|done|failed|cancelled`), `total/sent/failed/skipped`,
    `progress_pct`, `batches_done`, `created_by`, `audience`, `scheduled_at`,
    `started_at`, `finished_at`, `last_error`.
  - `POST /notifications/campaigns/:id/cancel` → 200; yakunlangan — 409.
  → **Frontendda:** 🔧 katta yuborish (5000+ yoki ommaviy e'lon) uchun
  `/notifications/dispatch` o'rniga kampaniya: har "Yuborish" bosilishi uchun
  bitta UUID (qayta urinishda o'sha kalit), 202 dan keyin
  `GET /campaigns/:id` ni 2–3 s da poll qilib progress-bar; tarix sahifasi
  va "Bekor qilish" tugmasi. Progress real vaqtda emas — partiya (200 ta)
  qadamlari bilan yangilanadi.

### 2026-10-14 — Bildirishnoma: push, sozlamalar, kanal tanlash, eskalatsiya (Guruh C)

- [2026-10-14] 🟢 [notification] — Web Push (kf0uVbyg): `GET /notifications/push/public-key`
  → `{ enabled, public_key }` (faqat PUBLIC kalit), `POST /notifications/push/subscribe`
  (endpoint bo'yicha idempotent — qayta chaqirish yangi qator yaratmaydi), `DELETE
  /notifications/push/subscribe` (faqat o'z obunasi; begona/yo'q endpoint — 404). Prod'da
  VAPID kalitlari hozircha yo'q → `enabled:false`, subscribe 503.
  → **Frontendda:** 🔧 `enabled:false` bo'lsa `PushManager.subscribe` CHAQIRILMASIN (503);
  logout'dan OLDIN `DELETE /notifications/push/subscribe`.
- [2026-10-14] ✏️ [notification] — `POST /notifications/dispatch`: `recipient_ids` har elementi
  faqat musbat butun son (bigint) — aks holda 400 va hech narsa yozilmaydi (BoMa1A1R). 500
  javoblarida endi xom DB matni yo'q — faqat `Internal server error`.
  → **Frontendda:** 🟢 o'zgarish shart emas (forma raqamli id yuboradi).
- [2026-10-14] ⚠️ [notification] — kanal tanlash (7Ec56EIw): dispatch `channels` bersa katalogdagi
  `allowed_channels` bilan KESISHMA olinadi. `GET /notifications/types` har turida yangi
  `allowed_channels` maydoni. `*.manual` (admin "Xabar yuborish") va `x.` turlarda — barcha kanal
  (o'zgarish yo'q); katalog turlarida (masalan `order.sold`) faqat ruxsat etilgan kanallar.
  → **Frontendda:** 🟢 admin forma `*.manual` yuboradi — ta'sir yo'q; kanal tanlovi UI'da
  `allowed_channels` dan foydalanish mumkin.
- [2026-10-14] ✏️ [notification] — dispatch javobida yangi `skipped_by_preference` (son).
  Hamma qabul qiluvchi sozlama bilan filtrlansa — 400 EMAS, `dispatched: 0`,
  `skipped_by_preference: N`, xabar `Skipped by recipient preferences — nothing dispatched`.
  ⚠️ `marketing` kategoriyasi (shu jumladan `marketing.manual`) — yozuv yo'q foydalanuvchiga
  ketmaydi (default O'CHIQ, rozilik `scope: marketing, enabled: true` bilan).
  → **Frontendda:** 🔧 "Xabar yuborish" natijasida `skipped_by_preference` ni ko'rsating
  (`dispatched: 0` muvaffaqiyatsizlik emas).
- [2026-10-14] 🆕 [notification] — foydalanuvchi sozlamalari (mP1WGG1W): RMQ
  `notification.preferences.get` / `notification.preferences.update`. Gateway marshrutlari
  `GET /notifications/preferences` va `PATCH /notifications/preferences` (`user_id` faqat
  JWT'dan, rol talab qilinmaydi) — gateway kartasida (hali deploy qilinmagan).
  GET javobi: `{ items: [{ scope, channel, enabled, updated_at }], channels: ['all','in_app',
  'realtime','push','sms','email'], defaults: { marketing: false, other: true }, locked_types }`.
  PATCH tanasi: `{ items: [{ scope: 'order' | 'order.sold' | …, channel, enabled: true|false|null }] }`
  (`null` — sukutga qaytarish). Critical (`locked_types`) turni o'chirish — 400. `in_app`
  (yoki `all`) o'chirilsa — tur butunlay o'chadi.
  → **Frontendda:** 🔧 sozlamalar sahifasida kategoriya × kanal jadvali; `locked_types` disabled.
- [2026-10-14] 🔧 [notification/identity] — tinch soatlar: `user.settings.notifications.quiet_hours
  = { from: 'HH:MM', to: 'HH:MM' }` (Toshkent vaqti; mavjud settings PATCH orqali, migratsiya
  yo'q). Critical bo'lmagan PUSH oyna oxiriga suriladi (tashlanmaydi). ⏳ identity
  `contacts_by_ids` javobiga `quiet_hours` qo'shilgach ishlaydi.
  → **Frontendda:** 🔧 sozlamalarda "Tinch soatlar" (from/to) maydoni — `mergeSettings` bilan.
- [2026-10-14] 🟢 [notification] — inbox `delivery` JSONB'da yangi holatlar: `push:
  'no_subscription' | 'no_provider' | 'skipped'` (+ `push_reason: 'muted'|'online'|'quiet_hours'`,
  `push_deferred_until`, `push_attempts`, `push_retry_at`), `<kanal>: 'skipped'` +
  `<kanal>_reason: 'muted'`, `sms: 'not_eligible'` + `sms_reason: 'no_phone'`, critical uchun
  `escalation: 'scheduled'|'skipped'|'blocked'|'sms'`, `escalation_due_at`, `escalated_at`.
  → **Frontendda:** 🟢 ixtiyoriy — admin diagnostikasida ko'rsatish mumkin.

### 2026-10-14 — Guruh G (pochtalar ro'yxati/filtrlar, qabul skani, kuryer tablari)

- [2026-10-14] ✏️ [logistics] — `GET /post` ("Eski pochtalar") filtrlari endi
  SERVERDA ishlaydi (YfrqN70i). Avval gateway faqat `page/limit/status/branch_id`
  ni o'qirdi — qolganlari jimgina tashlanardi (mavjud bo'lmagan viloyat ham
  59 ta qaytardi). Yangi ixtiyoriy query'lar:
  - `region_id`, `courier_id` — bigint id. Raqam bo'lmagan qiymat (UUID) →
    bo'sh sahifa (`total: 0`), 500 emas;
  - `startDate`, `endDate` — `YYYY-MM-DD`, **Toshkent kuni** bo'yicha
    (`createdAt`; `endDate=2026-08-31` → 31-avgust 23:59:59 Toshkent kiradi).
    Yaroqsiz sana yoki `startDate > endDate` → 400;
  - `has_orders=true` — faqat `order_quantity > 0` (frontenddagi `hasOrders`
    filtrining server varianti — sahifalash/`total` to'g'ri qolishi uchun).
  `GET /post/courier/old-posts` ham `region_id`, `status`
  (`received|canceled|canceled_received`), `startDate`, `endDate`,
  `has_orders` ni qabul qiladi (`courier_id` — doim JWT).
  Misol: `GET /post?page=1&limit=20&region_id=3&courier_id=119&startDate=2026-08-01&endDate=2026-08-31&has_orders=true`.
  → **Frontendda:** 🔧 `oldMails.tsx` dagi mijoz tomonidagi filtrlashni
  (`filteredMails` — region/courier/status/sana/`hasOrders`) olib tashlang;
  parametrlarni so'rovga qo'yish allaqachon bor (`entities/mails/index.ts`),
  `has_orders: true` ni qo'shing.

- [2026-10-14] ✏️ [logistics] — pochta ro'yxatlarida limit shifti
  (100) endi JIMGINA EMAS (kA70Rban): `GET /post`,
  `GET /post/courier/old-posts` va kuryerning barcha pochtalari javobiga
  `limit_capped: boolean` va `max_limit: 100` qo'shildi. Masalan
  `GET /post?page=1&limit=10000` →
  `{ data: [...100], total: 150, page: 1, totalPages: 2, limit: 100, limit_capped: true, max_limit: 100 }`.
  Hozir prod'da 59 pochta — muammo LATENT (100 dan oshgan kuni arxiv
  jimgina yo'qolardi).
  → **Frontendda:** 🔧 `OLD_MAILS_COLLECTION_LIMIT = 10000` va
  `filteredMails.slice(...)` (mijoz tomonida sahifalash) o'rniga haqiqiy
  `page`/`limit` (8/20/50) ni yuboring va `data.total`/`data.totalPages` ni
  Pagination'ga bering. Excel eksporti: `limit=100` bilan `totalPages`
  gacha sahifama-sahifa yig'ing (150 pochta → 150 qator). `limit_capped:
  true` kelsa ogohlantirish ko'rsating. "Barcha partiyalar" rejimi
  (`useBatches`, `limit=10000`) — alohida endpoint, bu yozuvga kirmaydi.

- [2026-10-14] 🟢 [order] — `GET /orders/external` (kiruvchi posilkalar
  skani) har elementida `customer: {id, name, phone_number, ..., district,
  region}`, `district: {id, name, ...}`, `region`, `order_number` bor
  (e5L3RMRu). Backend 9b1b951 (DL6FCdrh) da yopilgan — mijoz/tuman bitta
  `find_by_ids` partiya so'rovi bilan biriktiriladi (N+1 yo'q); endi spec
  bilan qotirildi.
  → **Frontendda:** 🔧 `entities/incoming-orders/index.ts` `IncomingOrder`
  turiga `customer?: {name, phone_number, district?: {name}}`,
  `district?: {name}`, `order_number?: string` qo'shing; ro'yxatda xom id
  o'rniga `order_number` ko'rsating. O'qish kodi (`customer?.name`,
  `customer?.district?.name ?? district?.name`) allaqachon to'g'ri.

- [2026-10-14] 🆕 [order] — `GET /orders/courier/orders/counts` (faqat
  COURIER, 0d11ewk7) — kuryer tablari badge'i bitta so'rovda:
  `{ statusCode: 200, message: 'Courier order counts', data: { waiting: 12, all: 340, cancelled: 3 } }`.
  Sonlar `GET /orders/courier/orders` tablari bilan AYNI so'rovlardan
  (`waiting` = `status=waiting`, `all` = statussiz, `cancelled` =
  `status=cancelled`) — badge va ro'yxat `total`i farq qilmaydi.
  → **Frontendda:** 🔧 `entities/orders/index.ts` ga
  `useGetCourierOrderCounts` (queryKey `[orders, "courier", "counts"]`,
  `staleTime` bilan — tab almashganda qayta so'ralmasin); `tabs.tsx` Tab
  turiga `count` qo'shib mobil (~131) va desktop (~172) render'da badge;
  0 bo'lsa badge ko'rsatilmasin; 1000+ → `1.2k` (BeePost `formatBadgeCount`);
  sotish/qisman sotish/bekor qilish/qaytarish mutatsiyalaridan keyin counts
  query'sini invalidate qiling.

### 2026-10-14 — Guruh G (AI buyurtma)

- [2026-10-14] 🟢 [order/ai] — `POST /orders/ai-parse` preview'ida yangi
  ixtiyoriy kalit `district_source: 'ai'` (5Z1ZvvzE): deterministik rezolver
  tumanni topolmaganda (imlo xatosi, viloyat aytilmagan) arzon model tumanni
  INDEKS bilan tanladi (viloyat qulfi + SOATO tekshiruvidan o'tgan). Kalit
  faqat shu holatda bor; shakl boshqacha o'zgarmagan.
  → **Frontendda:** (ixtiyoriy) 🔧 tuman maydoni yonida "AI taklifi —
  tekshiring" belgisi. O'zgarish shart emas.

- [2026-10-14] ✏️ [order/ai] — `POST /orders/ai-confirm` har buyurtmasida
  yangi ixtiyoriy `ai_item_index` (0..29) — ai-parse preview'idagi `index`
  (Cp2v3ZJ7, vncdmXOy). `draft_id` + `ai_item_index` berilsa backend BARQAROR
  dublikat kaliti (`ai:<market>:<draft>:<index>`) ishlatadi: ayni band ikkinchi
  marta HECH QACHON yaratilmaydi (sahifa yangilansa ham), va operator
  o'zgartirgan maydonlar server tomonda audit qilinadi. Berilmasa — eski
  imzo-dedupe (10 daqiqa) va audit'siz.
  Natija: `ok:true` elementlarida endi `idempotent_replay: boolean` —
  `true` = bu band avval yaratilgan, xuddi o'sha `order_id` qaytdi (yangi
  buyurtma YO'Q). Boshqa draft'dan ayni mazmun 10 daqiqa ichida kelsa —
  avvalgidek `ok:false, code:'duplicate_recent'` (+ `order_id`).
  → **Frontendda:** 🔧 `buildAiConfirmPayload` da har buyurtmaga
  `ai_item_index: preview.index` qo'shing (qayta yuborishda O'ZGARTIRMANG);
  `ok:true` (shu jumladan `idempotent_replay:true`) kartalarni qulflang va
  qayta yubormang — retry'da faqat `ok:false` bo'lganlarni yuboring
  (`createdSigs` faqat qulaylik, haqiqiy himoya backendda).
  `idempotent_replay:true` ni "allaqachon yaratilgan #<order_id>" deb
  ko'rsating (xato EMAS).
- [2026-10-14] 🆕 [order/ai] — `GET /orders/:id/ai-trace` (faqat
  SUPERADMIN/ADMIN; boshqalar 403) — AI buyurtma audit izi (vncdmXOy):
  `source_text` (maskalangan, telefonlar `[TEL_n]`; 30 kundan keyin `null`,
  `source_purged:true`), `model`, `prompt_version`, `ai_suggestion` (AI
  taklifi; telefon faqat `phone_masked`), `edited_fields` (operator
  o'zgartirgan maydonlar — server hisoblagan), `confirmed_by`,
  `cost.{draft_cost_uzs, order_cost_uzs, calls, linked_orders}`.
  Buyurtma AI'dan yaratilmagan bo'lsa 404.
  → **Frontendda:** 🔧 (ixtiyoriy) buyurtma tafsilotida admin uchun
  "AI izi" bo'limi; 404 = oddiy buyurtma, bo'limni yashiring.

- [2026-10-14] ✏️ [ai] — `GET /ai/status` javobiga `model_policy`
  qo'shildi: `{ ok: boolean, order, vision, classify }`, har biri
  `'ok' | 'weak' | 'unknown'` (LP3RKvXY). `weak` — ekstraksiya modeli
  kuchsiz modelga (masalan Haiku) pasaytirilgan; `unknown` — model nomi narx
  jadvalida yo'q (xato yozilgan). Servis baribir ishlaydi.
  → **Frontendda:** 🔧 AI admin dashboard'ida `model_policy.ok === false`
  bo'lsa QIZIL belgi ("Ekstraksiya modeli pasaytirilgan: <models.order>")
  ko'rsating. Qolgan maydonlar o'zgarmagan.

### 2026-10-14 — Guruh H: hisobotlar, AI xarajat paneli, investor (W20LoskP, Celz3rKJ, GADgsW5G)

- [2026-10-14] 🆕 [api-gateway/ai] — (Celz3rKJ) `GET /ai-usage/dashboard?fromDate&toDate`
  (YYYY-MM-DD, Toshkent, ikkala chet ham kiradi; berilmasa oxirgi 30 kun;
  `fromDate > toDate` / noto'g'ri format → 400). Faqat SUPERADMIN, ADMIN —
  boshqa rol 403. Javob (BeePost `ai-usage/dashboard` bilan bir xil nomlar):
  `{ from, to, usdUzsRate, summary: { totalCostUsd, totalCostUzs, totalCalls,
  cacheSavedUsd, cacheSavedUzs, metaIncompleteCalls, linkedCalls, aiOrderCount,
  orderCostUsd, orderCostUzs, avgCostPerAiOrderUsd, avgCostPerAiOrderUzs },
  byArea: [{ area, calls, inputTokens, outputTokens, costUsd, costUzs }],
  byFeature: [{ feature, area, calls, steps, inputTokens, outputTokens, costUsd,
  costUzs }], byModel: [{ model, calls, costUsd, costUzs }], dailySeries:
  [{ day: 'YYYY-MM-DD', costUsd, costUzs, calls, aiOrders }], orderSources:
  { total, ai, manual, external, branch, applied_range } | null, degraded,
  failed_parts }`. `dailySeries` kuni SQL'da `AT TIME ZONE 'Asia/Tashkent'`
  bilan bucket'langan, davr ≤ 366 kun bo'lsa bo'sh kunlar 0 bilan keladi.
  So'm qiymati — jurnal qatoridagi `cost_uzs` (yozish paytidagi kurs);
  `usdUzsRate` — hozirgi kurs, faqat ma'lumot uchun. `orderSources.manual` =
  market/operator buyurtmalari − AI buyurtmalar; `orderSources: null` +
  `degraded: true` — order-service javob bermadi (AI xarajati baribir keladi).
  Feature nomlari: `order_extract_multi`, `order_extract_image`,
  `order_district`, `order_item_match`.
  → **Frontendda:** 🔧 `src/pages/financial-balance/index.tsx` ga "AI xarajat"
  tabi (alohida sahifa EMAS): KPI kartalari (`summary.totalCostUzs` +
  `summary.totalCostUsd`, chaqiruvlar, AI buyurtmalar, o'rtacha narx), feature
  jadvali, model PieChart, kunlik ComposedChart (`costUzs` + `calls` +
  `aiOrders`), buyurtma manbasi ulushi (`orderSources`). ⚠️ Kunni frontendda
  "epoch + 5 soat" bilan QAYTA hisoblamang — `dailySeries[].day` tayyor
  Toshkent sanasi. 390px da gorizontal skrollsiz (jadval kartaga aylansin).
  "Bot" manbasi Elchida alohida belgilanmaydi (bot buyurtmasi `manual` ichida).
- [2026-10-14] 🆕 [api-gateway/ai] — (Celz3rKJ) `GET /ai-usage/ai-orders?fromDate&toDate&limit`
  (limit 1..100, sukut 100; SUPERADMIN, ADMIN) → `{ from, to, total, limit,
  items: [{ orderId, orderNumber, status, totalPrice, draftId, marketId,
  confirmedBy, editedFields, createdAt, model, sourceKind, draftCostUsd,
  draftCostUzs, draftOrders }], degraded }`. Xarajat DRAFT darajasida (bitta
  AI so'rovdan bir nechta buyurtma chiqishi mumkin — `draftOrders`). Mijoz
  ismi/telefoni javobda YO'Q.
  → **Frontendda:** 🔧 "AI xarajat" tabida "AI buyurtmalar" ro'yxati
  (buyurtma raqami → buyurtma sahifasiga havola).
- [2026-10-14] ✏️ [analytics] — (W20LoskP) `GET /analytics/reports/orders`:
  `statusDistribution` endi `Order_status` enumidagi BARCHA 13 kalitni
  qaytaradi (`created`, `waiting`, `waiting_customer`, `returned_to_market` ham;
  0 bo'lsa ham) va yig'indisi `overview.acceptedCount` ga teng. Yangi maydonlar:
  `statusDistributionTotal`, `applied_range` (order-service 366 kunlik oynasi,
  `clamped`), `degraded`, `failed_parts`. `byRegion` va `topProducts` endi
  SQL'da to'liq hisoblanadi (ilgari 10 000 buyurtmadan keyin jim kesilardi).
  Bo'lak olinmasa `statusDistribution: null` (nollar emas) va `degraded: true`.
  → **Frontendda:** 🔧 status diagrammasi qo'lda yozilgan ro'yxat emas,
  javobdagi kalitlar bo'yicha chizilsin; `degraded` da ogohlantirish.
- [2026-10-14] ✏️ [investor] — (GADgsW5G) `PATCH /profits/:id/mark-paid`
  aktor (JWT foydalanuvchisi) aniqlanmasa endi 403 qaytaradi — pul aktorsiz
  (`user_id '0'`) chiqmaydi; kassa `created_by` = JWT `sub`. Investor
  moduli O'QISH marshrutlari ham endi `requester` uzatadi (javob o'zgarmagan).
  → **Frontendda:** 🟢 o'zgarish shart emas (oddiy login bilan 200).

### 2026-10-14 — Guruh F (filiallar, hududlar, RBAC, foydalanuvchi statistikasi)

- [2026-10-14] 🔧 [branch] (EiZj47Gc) — `POST /branches`: qaror — PICKUP ham
  ota filialga ega bo'ladi (backend qoidasi o'zgarmadi: HQ'dan boshqa BARCHA
  turlar uchun `parent_id` majburiy). Gateway endi `parent_id: ''` / `null` ni
  "yo'q" deb qabul qiladi, shuning uchun tushunarsiz
  `"parent_id must be a number string"` o'rniga branch-service'ning aniq xabari
  qaytadi: `400 "HQ bo'lmagan filial uchun ota filial (parent_id) majburiy"`.
  → Frontend: `BranchFormModal.tsx:125` dagi
  `parent_id: normalizedType === "PICKUP" ? "" : values.parent_id` shartini olib
  tashlang; `schema.ts` dagi `when("type")` ni `type !== "HQ"` bo'lganda
  `parent_id` required qilib o'zgartiring (PICKUP ham). Misol:
  `POST /branches {"name":"Chilonzor PVZ","type":"PICKUP","code":"TSH-CHL","parent_id":"7"}` → 201.

- [2026-10-14] 🔧 [branch] (RlMb3F26) — filial sozlamalari endi YOZILADI:
  `POST /branches/:id/config` (`{config_key, config_value}` → yangi 201 /
  mavjud 200) va `PATCH /branches/:id/config/:key` (`{config_value}` → 200)
  avval har doim `400 "branch_id majburiy"` qaytarardi (RMQ payloadida
  `dto.branch_id` o'qilmasdi) — tuzatildi. `GET /branches/:id/config`,
  `GET|DELETE /branches/:id/config/:key` o'zgarmadi. Javob qatori:
  `{id, branch_id, config_key, config_value (jsonb obyekt | null), isDeleted, createdAt, updatedAt}`.
  → Frontend: (1) `BranchSettingsSection.tsx` ni `BranchDetailWidget` ga
  ikkinchi tab qilib ulang (`widgets/branch-detail/index.ts` eksporti +
  `BranchDetailWidget.tsx:133-139` tab paneli) yoki ishlatilmayotgan
  komponentni o'chiring; (2) `branchApi.normalizeSetting` (branchApi.ts:144-152)
  `{key,value}` emas, `config_key` / `config_value` ni o'qisin. Misol:
  `POST /branches/1/config {"config_key":"working_hours","config_value":{"start":"09:00","end":"18:00"}}` → 201.

- [2026-10-14] ⚠️ [logistics] (uherIk8r) — hudud statistikasi serverda
  cheklandi:
  - `GET /region/stats/all` — COURIER endi **403** (MARKET avvaldan 403).
    Rollar: admin, superadmin, manager, registrator, logist. Doira SERVERDA:
    admin/superadmin/logist va HQ filial xodimi — 14 viloyat; boshqa filial
    menejeri/registratori — `regions` da FAQAT filial viloyati (`summary` ham
    shu bo'yicha); filialga biriktirilmagan bo'lsa `regions: []`.
  - `GET /region/stats/:id` — HQ'dan tashqari filial menejeri/registratori
    boshqa viloyat id'si bilan → 403 `"Bu viloyat statistikasini ko'rishga ruxsat yo'q"`.
  - 🆕 `GET /region/my/district-stats?startDate=&endDate=` — `@Roles(courier, manager)`.
    Viloyat tokendagi foydalanuvchidan serverda aniqlanadi (kuryer —
    `users.region_id`, menejer — filial viloyati); query'dagi `region_id` /
    `courier_id` e'tiborsiz. Kuryer ism/telefoni qaytmaydi. Javob:
    `{ region: {id, name, satoCode}, summary: {totalOrders, deliveredOrders, cancelledOrders, pendingOrders, totalRevenue, successRate, districtsCount}, districts: [{id, name, satoCode, totalOrders, deliveredOrders, cancelledOrders, pendingOrders, totalRevenue, successRate, couriersCount}] }`.
    Viloyat biriktirilmagan: `200 { region: null, summary: null, districts: [] }`,
    message `"Sizga viloyat biriktirilmagan"`.
  - O'tish davri: gateway env `REGION_STATS_COURIER_COMPAT=true` bo'lsa kuryer
    `stats/all` da 403 emas, `regions` da FAQAT o'z viloyatini oladi (eski
    /regions sahifasi `regions.length === 1` bilan ishlaydi). Default — 403.
  → 🔧 Frontend: `pages/region/index.tsx:128` dagi `useRegionStats` ni kuryer
  uchun yangi `useMyDistrictStats` hooki (`GET /region/my/district-stats`)
  bilan almashtiring; brauzerdagi `scopedRegion` filtri kerak emas. Menejer
  uchun ham shu endpoint (yoki hozirgidek `stats/:id` o'z viloyati bilan)
  ishlatilsin. `canViewRegionStats` dagi kuryer → yangi endpoint. FE chiqqach
  backend flag va `@Roles` dagi COURIER olib tashlanadi.

- [2026-10-14] ✏️ [identity] (nFmup26a) — `GET /users` meta: `totalEmployees`
  endi market BO'LMAGAN barcha rollar (avval faqat admin+registrator+courier;
  menejer/operator/branch/investor/logist tushib qolardi). Invariant:
  `totalMarket + totalEmployees === totalUsers`. 🆕 `meta.countsByRole` —
  Roles enum'ining har bir qiymati uchun son (yo'q rol — 0; superadmin/customer
  bu ro'yxatda doim 0). Misol:
  `meta: {total, page, limit, totalPages, totalMarket: 11, totalEmployees: 24, totalUsers: 35, countsByRole: {market: 11, manager: 11, courier: 10, registrator: 2, admin: 1, logist: 0, ...}}`.
  → Frontend: `UserStats.tsx` o'zgarishsiz to'g'ri raqam ko'rsatadi; xohlasa
  kartalarni `countsByRole` dan qursin. ⚠️ Eslatma: menejer so'rovida gateway
  `meta.totalUsers` ni sahifadagi filtrlangan qatorlar soniga qayta yozadi
  (api-gateway.controller.ts `getUsers`) — bu alohida karta, bu yerda tegilmadi.

- [2026-10-14] 🔧 [api-gateway] (lQP3ojwq, wLNccBkX) — ops RBAC: backend
  ruxsatlari O'ZGARMADI (hech kim ruxsat yo'qotmaydi/olmaydi); UI backendga
  moslashtirilsin. 🆕 `npm run openapi:generate` endi har operatsiyaga
  `x-roles: string[] | null` qo'shadi (gateway `@Roles`; `null` — `@Roles`
  yo'q, istalgan autentifikatsiyadan o'tgan foydalanuvchi). Joriy qiymatlar:
  - `POST /orders/settlement/courier-to-branch` — x-roles
    `[manager, registrator, superadmin, admin]`, lekin HAMMA uchun **410 Gone**
    (lump-sum olib tashlangan, MlVMpsfr/uEPILERk); `branch-to-hq`
    `[manager, superadmin, admin]` → 410; `hq-to-market` `[superadmin, admin]` → 410;
    ro'yxatda yo'q rol → 403.
  - `POST /transfer-batches/:id/cancel` — `[superadmin, admin, branch, manager, registrator]`;
    servisda FAQAT manba filial menejeri/registratori (yaratish huquqi bilan
    bir xil), boshqa filial → 403.
  - `/activity-logs/*` — `[superadmin, admin]`.
  → Frontend: (1) `ROUTE_ROLES` ni `openapi.json` dagi `x-roles` dan
  generatsiya qiling, `canViewOpsPages` / menyu shundan o'qisin; CI'da farq
  bo'lsa build yiqilsin (drift darvozasi). (2) `/settlement` sahifasi o'lik
  endpointlarni chaqiradi (410) — olib tashlansin yoki moliya kassasi
  oqimiga (`/finance/cashbox/payment/*`) yo'naltirilsin. (3) `pages/ops/index.tsx:106`
  dagi "faqat superadmin" matni haqiqatga moslansin; partiyani bekor qilish
  tugmasi menejer/registratorning o'z filiali partiyalari ekranida ko'rsatilishi
  mumkin (backend ruxsat beradi). (4) `/activity-logs` va `/ops` bir xil
  qoidaga keltirilsin (backend: activity-logs — superadmin+admin).

- [2026-10-14] 🆕 [identity] (hEjjuJaT) — super-kuryer (ko'p viloyat) va
  viloyat bo'yicha kuryer tarifi (migratsiya 1716000000089):
  - `GET /couriers/:id/regions` (superadmin, admin) →
    `{ courier_id, home_region_id, is_super_courier, serves_all_regions, flat_tariff_home, flat_tariff_center, regions: [{region_id, tariff_home, tariff_center}] }`.
  - `PUT /couriers/:id/regions` (superadmin, admin) — ro'yxat TO'LIQ
    almashtiriladi: `{ is_super_courier?: boolean, serves_all_regions?: boolean, regions?: [{ region_id: "5", tariff_home?: 15000|null, tariff_center?: 12000|null }] }`.
    `tariff_* = null` — kuryerning umumiy (yassi) tarifiga fallback.
    `is_super_courier=false` → viloyatlar tozalanadi; ro'yxat yoki
    `serves_all_regions=true` oddiy kuryerga — 400; takror/noma'lum viloyat,
    manfiy yoki kasr tarif — 400; logistics javob bermasa — 503.
  - Kuryer ro'yxatlari (`GET /couriers?region_id=`, `/couriers/region/:id`,
    pochta uchun kuryerlar) super-kuryerni biriktirilgan har viloyatda,
    `serves_all_regions=true` bo'lsa HAMMA viloyatda qaytaradi.
  - Sotuv/qisman sotuv/bekor qilish/rollback'da super-kuryer tarifi buyurtma
    viloyati bo'yicha olinadi va `orders.courier_tariff` ga snapshot bo'ladi
    (Elchi'da snapshot SOTUVDA; keyingi tarif o'zgarishi eski buyurtmaga
    ta'sir qilmaydi).
  → 🔧 Frontend: kuryer kartasida "Super-kuryer" bo'limi (bayroqlar +
  viloyatlar/tarif jadvali) — GET/PUT `/couriers/:id/regions`.

### 2026-10-12 — 1-kun backend kartalari

- [2026-10-12] ✏️ [order/logistics] — superadminning mavjud
  `DELETE /orders/:id` amali `received` buyurtmani faqat jo'natilmagan,
  to'lovsiz pochtadan o'chiradi; buyurtma belgisi va pochta sanog'i/summasi
  bitta DB tranzaksiyasida yangilanadi. Jo'natilgan pochta, to'lov yoki
  qaytarish/partiya aloqasi bo'lsa 409 qaytadi (yokjwjXG).
  `POST /post/cancel` hanuz faqat kuryer/menejerning bekor pochta oqimi.
  → **Frontendda:** 🔧 savatni qayta yoqish qarori haqiqiy buyurtmani
  o'chirish bo'lsa `DELETE /orders/:id` ni ishlating; faqat pochtadan
  ajratish istalsa bu endpoint mos emas, savat yashirin qolsin.
- [2026-10-12] ✏️ [order] — `disable_pagination` ichki ro'yxatlari 5000 qator
  bilan chegaralanadi; `GET /orders/markets/:marketId/new` javobida
  `truncated` bayrog'i bor (9Rdi2gJF). Kuryerning bekor tabi bitta
  sahifalangan so'rovdan qaytadi, javob shakli saqlangan.
  → **Frontendda:** 🔧 `truncated: true` bo'lsa ro'yxat to'liq emasligini
  ko'rsating; kuryer tabida server bergan `total/page` ga tayaning.
- [2026-10-12] 🔧 [finance] — `GET /finance/financial-balance/top-impacts`
  backendda avvaldan server sahifalashi bor: `limit` eng ko'pi 100,
  `pagination.totalPages` haqiqiy jami qatorga asoslanadi (vmLTsAok).
  → **Frontendda:** 🔧 AnalysisTab'da `limit: PAGE_SIZE` va joriy `page`
  yuboring, `totalPages` ni javobdan o'qing; mahalliy `slice/sort` ni olib
  tashlang. `buildBuckets(rows)` fallbackini olib tashlang yoki “taxminiy”
  deb belgilang. AnalysisTab/HistoryTab sana parametrlarini Toshkent kuni
  chegaralari bilan yuboring (`YYYY-MM-DD`, backend shu kunni hisoblaydi).
- [2026-10-12] ⚠️ [finance] — `POST /finance/financial-balance/entries`
  endi `Idempotency-Key` sarlavhasini talab qiladi; yo'q bo'lsa 400,
  ayni kalit boshqa yozuvga ishlatilsa 409 qaytadi. `amount: 0` daftar
  yozmasdan HTTP 200 `skipped` qaytaradi; haqiqiy yangi yozuv HTTP 201
  bo'lib qoladi (cSNJN7GP).
  → **Frontendda:** `FinancialEntryModal` har yangi yozuv uchun UUID yaratib,
  takroriy yuborishda ayni kalitni saqlashi allaqachon bor. 400/409 va
  `200 skipped` holatlarini yangi backend bilan integratsiyada tekshiring.
- [2026-10-12] 🔧 [finance] — `GET /finance/financial-balance/history`
  `source_type` endi enumga kirmasa 400 qaytaradi (b1QxU3qa).
  → **Frontendda:** `HistoryTab` `sell_profit` yuborishi, xatoda
  `QueryErrorState` va qayta urinishni ko'rsatishi allaqachon bor.
  AnalysisTab/HistoryTab'dagi eski `sell` ko'rsatish aliaslarini tozalash mumkin.
- [2026-10-12] ⚠️ [analytics] — dashboard/KPI asosiy order ma'lumoti
  olinmasa 503; qisman nosozlikda dashboard/revenue/KPI javobida
  `degraded: true` va `failed_parts` bor (VkwhHqvW).
  → **Frontendda:** 🔧 503 yoki `degraded` holatini “ma'lumot olinmadi” deb
  ko'rsating; yetishmagan bo'limda 0 sonini chizmang, qayta urinish imkonini
  bering.
- [2026-10-12] ✏️ [analytics] — top-market/kuryer/filial reytinglari tanlangan
  davrga bog'landi va sukut `min_orders=1`; qatorlar massivi avvalgidek
  (`topMarkets`, `topBranches`, `ranking`, `marketRating`), yonida
  `topMarketsMeta`, `topBranchesMeta`, `rankingMeta`, `marketRatingMeta`
  (`min_orders`, `filtered_out`) paydo bo'ldi (PQt3n1N0).
  → **Frontendda:** 🔧 “kamida 30 buyurtma” qotirilgan bo'sh holat matnini
  olib tashlang; server metadata'siga qarab sababini ko'rsating.
- [2026-10-12] ✏️ [analytics] — `GET /analytics/dashboard?all=true`
  market va kuryer qatorlarini ham qaytaradi; `all=true` haqiqiy barcha tarixni
  qamraydi (`clamped: false`, `effective_from` 1970-01-01 Toshkent kuni,
  `effective_to` joriy vaqt). Oddiy sana oralig'i 366 kun bilan chegaralangan
  holda qoladi (uN1tjjGu).
  → **Frontendda:** 🔧 “Barchasi” uchun barcha tarixni ko'rsating; oddiy
  oralig'ida `clamped` bo'lsa qo'llangan sanalarni chiqaring.
- [2026-10-12] ✏️ [finance] — `GET /finance/financial-balance` javobida
  `markets.allMarketCashboxes` va `couriers.allCourierCashboxes` endi nol
  bo'lmagan kassalarni qaytaradi; ikkala bo'limda `nonZeroCount` va
  `truncated` bor (IaMK2tf2). → **Frontendda:** 🔧 ro'yxat sanog'ini
  `nonZeroCount` dan o'qing, `truncated` bo'lsa top-N ekanini ko'rsating va
  “Barchasini ko'rish” havolasini qo'shing. Market qatorining `balance`
  ishorasini saqlang: `-Math.abs(rawBalance)` ni olib tashlang. 390px
  kenglikda gorizontal overflow yo'qligini tekshiring.
- [2026-10-12] 🔧 [sms] — promo SMS navbatga qo'yish va yuborish oldidan
  rozilik qayta tekshiriladi; roziligi yo'q yoki keyin bekor qilingan raqamga
  xabar ketmaydi (sVByLMnt). → **Frontendda:** 🔧 kampaniya uchun
  `POST /notifications/sms/campaigns/preview` javobidagi `recipients`, `blocked_no_consent`,
  `estimated_cost`, `sample_text` va `fanout_exceeded` ni tasdiq oynasida
  ko'rsatish, `Idempotency-Key` bilan yuborish va kampaniya tarixini ko'rsatish
  `CampaignPage` da allaqachon bor. Opt-out matni preview'da ko'rinadi.
  Davlat reyestri va OTP istisnosi huquqiy tekshiruv/tashkiliy ish bo'lib qoladi.
- [2026-10-12] 🔧 [settlement] — eski `/orders/settlement/*` endpointlari 410
  qaytaradi; ularning DTO'si ham `amount: 0` ni rad etadi (qGaxcaD4).
  → **Frontendda:** 🔧 eski settlement formasini ishlatmang; amaldagi
  `/finance/cashbox/payment/*` formalarida bo'sh summani yubormang, probel
  bilan ajratilgan raqamni to'g'ri o'qing, xatoda backend `message` ni ko'rsating
  va pul o'tkazishdan oldin tasdiq so'rang.
- [2026-10-12] 🔧 [logistics] — `POST /post/cancel` savatdagi "o'chirish"
  emas, bekor qilingan pochtani yaratish oqimi; superadmin bu oqimda 403
  oladi (yokjwjXG). → **Frontendda:** `/mails/:id` dagi savat amali
  `canDelete={false}` bilan allaqachon yashirilgan. Uni qayta yoqishdan oldin
  "pochtadan ajratish" yoki "bekor qilingan pochtaga yuborish" maqsadi tanlansin.
- [2026-10-12] 🔧 [api-gateway/finance] — qo'lda kuryer/market/filial to'lovi
  va kassa kirim/chiqimida `Idempotency-Key` sarlavhasi bo'lmasa dedup
  qilinmaydi; takroriy kalitda `data.idempotent: true` qaytadi (TMgL1zvq).
  → **Frontendda:** 🔧 har submit uchun `crypto.randomUUID()` kalit yarating,
  retry paytida ayni kalitni yuboring; `idempotent: true` ni alohida ko'rsating.
- [2026-10-12] 🔧 [api-gateway/finance] — `POST /finance/operator-payments`
  tanasida `note` qabul qilinadi, `comment` 400 qaytaradi (2DCQKd37).
  → **Frontendda:** 🔧 `finance-operators` to'lov formasida `comment` o'rniga
  `note` yuboring (bo'sh bo'lsa yubormang), jadvalning Izoh ustunini `note` dan
  o'qing va 400 javobdagi `message` ni ko'rsating.
- [2026-10-12] 🔧 [api-gateway/logistics] — `GET /post/orders/:id` va
  `/post/orders/rejected/:id` javobidagi `market` faqat `id/name/phone_number`,
  `customer` faqat `id/name/phone_number/address/district_id`, `district` esa
  `id/name/region` (regionda `id/name`) qaytaradi (VfgcnxDa).
  → **Frontendda:** 🔧 `PostOrder` ichidagi boyitilgan obyekt tiplarini
  toraytiring; pochta detalida faqat shu maydonlardan foydalaning.

### 2026-10-10 — Qaytgan kartalar (backend)

- [2026-10-10] ✏️ [logistics] — Tuman/viloyat o'chirish himoyasi endi faqat
  o'chirilmagan buyurtma/foydalanuvchi/filiallarni sanaydi (oNAE3LW9): faqat
  o'chirilgan buyurtmasi bor tuman o'chiriladi (200). `POST /district/:id/merge`
  o'chirilgan buyurtmalarni ham B ga ko'chiradi; javobdagi `moved` ularni ham
  sanaydi, `target_before`/`target_after` da `deleted` qismi.
- [2026-10-10] 🟢 [search/identity] — Telefon bo'yicha qidiruv istalgan
  formatda ishlaydi (`0330991009`, `+998 33 099 10 09`, `330991009`,
  `998330991009`): `GET /search?q=`, buyurtmalar ro'yxatidagi `search`, mijoz va
  foydalanuvchi qidiruvlari (zfPNDCCr). Kontrakt o'zgarmagan.

### 2026-10-09 — Prod testidan keyingi backend tuzatishlar (3-bosqich)

- [2026-10-09] ⚠️ [order/identity] — Mijoz telefoni hamma yo'lda (POST /orders,
  /orders/external, /orders/telegram/bot/create, import, ai-confirm, hamkor)
  `+998XXXXXXXXX` ga normallashtiriladi; o'zbek raqamiga keltirib bo'lmaydigan
  qiymat → **400** "Telefon raqam noto'g'ri" (`customer.phone_number`)
  (zfPNDCCr). Eski normallashtirilmagan mijozlar ham topiladi (dublikat yo'q).
  → **Frontendda:** 🔧 buyurtma formasidagi telefon maskasi 12 xonali `998…`
  joylanganda prefiksni olib tashlasin (hozir `+998998887009` yuboradi).
- [2026-10-09] ✏️ [order] — Buyurtma javoblarida rolga qarab moliyaviy
  proyeksiya (kH2zZsz3): MARKET/MARKET_OPERATOR — `courier_tariff`,
  `courier_share`, `branch_share` yo'q; COURIER — `market_tariff`,
  `branch_share`, market tarif/komissiya maydonlari yo'q (detal, ro'yxat,
  qr-code, scan, `GET /finance/history/:id`). Admin/menejer/registrator —
  o'zgarmagan. `to_be_paid`/`paid_amount` kuryerga hozircha qoldirildi.
  → **Frontendda:** 🔧 kuryer detalida `to_be_paid` qatorini yashiring.
- [2026-10-09] 🆕 [order] — `GET /orders/qr-code/:token?view=light` va
  `GET /scan/:token?view=light` — skaner uchun yengil javob (id, raqam,
  status, summa, manzil, mijoz, tuman/viloyat, mahsulot nomlari) (D148eHMA).
  Parametrsiz — avvalgidek to'liq javob.
  → **Frontendda:** 🔧 skan ekranlari `view=light` dan foydalansin.
- [2026-10-09] ✏️ [analytics] — Dashboard "Jami qabul qilingan" endi ro'yxat
  bilan bir xil sanaydi (qisman sotuvdan hosil bo'lgan bola-buyurtma ham
  alohida) (SqVMuhKo).
- [2026-10-09] 🟢 [notification] — Inbox: guruhlangan qator (`group_key`)
  yangilanganda ro'yxat tepasiga chiqadi (OA16fdSq).
- [2026-10-09] ✏️ [logistics] — Tuman/viloyat o'chirish 400 xabarlari endi
  tushunarli o'zbekcha, xom API yo'lisiz (oNAE3LW9).
- [2026-10-09] 🟢 [audit] — Faoliyat jurnalida superadmin/admin amallari
  "Kim" ustunida ism bilan (2WRzdWpZ).
- [2026-10-09] ✏️ [integration] — Hamkor posilkasida `collected_from_customer`
  eski sotuvlarda ham to'ladi (snapshot yo'q bo'lsa `total_price −
  paid_online_amount`); GET va webhook bir manbadan (Lx5oONlP).

### 2026-10-09 — Kartadagidek qilib tugatildi (2-bosqich)

- [2026-10-09] ⚠️ [identity] — `market_tg_token` endi HECH bir umumiy javobda
  yo'q: `GET /users`, `GET /users/:id` (SUPERADMIN/ADMIN uchun ham — avvalgi
  istisno bekor), `GET /markets`, profil (GvL6ZFAd). Tokenni ko'rish va
  almashtirish faqat SUPERADMIN:
  - `GET /markets/:id/tg-token` → `{ id, market_tg_token }`; boshqa rol → 403,
    market yo'q → 404. Har ko'rish audit jurnaliga yoziladi.
  - `POST /markets/:id/tg-token/rotate` → yangi token, eskisi darhol yaroqsiz.
  - `POST /markets/tg-token/rotate-all` `{ "confirm": "ROTATE_ALL" }` →
    `{ rotated_count }` (operatsion amal, UI shart emas).
  - Javoblar `Cache-Control: no-store`.
  → **Frontendda:** 🔧 `User.market_tg_token` ni tipdan olib tashlang;
  `UserDetailWidget` token kartasi yangi endpointdan olsin va faqat
  SUPERADMIN'ga ko'rinsin; "Tokenni yangilash" tugmasi + tasdiqlash.
- [2026-10-09] ⚠️ [identity] — `/market-operators` endi FAQAT market uchun
  (i76gGjyq: ko'lam `requester.sub = market_id`). SUPERADMIN/ADMIN →
  **403** (ilgari `?market_id=` bilan ko'ra olardi).
- [2026-10-09] 🟢 [notification] — Telegram bot tokeni DB'da shifrlangan
  (n0kLbx3d). Kontrakt o'zgarmagan (`has_token`). Server kaliti sozlanmagan
  bo'lsa `POST/PATCH /notifications` `token` bilan 400 qaytaradi;
  `/notifications/send` natijasida "Telegram bot tokenini ochib bo'lmadi" —
  tokenni `PATCH /notifications/:id` orqali qayta kiritish kerak.
- [2026-10-09] 🆕 [notification] — Inbox'da yangi avtomatik bildirishnomalar
  (OA16fdSq, ePpLHPX2). Turlar `GET /notifications/types` katalogida:
  - `order.*` holat bildirishnomalari endi viloyat LOGIST'iga ham keladi
    (bitta buyurtma = inboxda bitta qator);
  - `order.assigned_to_courier` — kuryer va marketga, `link /orders/{id}`;
  - `finance.payment_received` — `link /cash-box`, `data.kind` =
    `market_payment` | `courier_payment`;
  - `finance.balance_topup` — market/kuryer kassasiga qo'lda kirimda;
  - `logistics.batch_arrived` — filiallararo pochta qabul qilinganda filial
    MANAGER/REGISTRATOR'lariga, `link /mails/{post_id}`.
  → **Frontendda:** 🔧 shu turlar va havolalar inboxda to'g'ri ochilishini
  tekshiring.
- [2026-10-09] ✏️ [audit] — `GET /activity-logs`: `metadata.ip`, `user_agent`,
  `device_id`, `device_name` faqat oxirgi 30 kun yozuvlarida (env
  `ACTIVITY_LOG_DEVICE_RETENTION_DAYS`) — eskiroq qatorlarda bu kalitlar yo'q,
  chip ko'rsatilmasin (f2Ud5tju). Endpoint faqat SUPERADMIN/ADMIN.
- [2026-10-09] ✏️ [logistics] — `DELETE /region/:id`: filiallararo jo'natma
  (`branch_transfer_batches`) bog'langan viloyat ham → 400 (oNAE3LW9).
  `POST /district/:id/merge` → 200 `{ from_district_id, to_district_id,
  moved: { orders, users, branches }, target_before, target_after }`. Xato
  (409 — tekshiruv mos kelmadi / servis rad etdi; 503 — javob yo'q) bo'lsa
  ko'chirilganlar A ga qaytariladi, A o'chmaydi. 120 s gacha davom etishi
  mumkin.
  → **Frontendda:** 🔧 `message` ni to'liq ko'rsating ("QO'LDA TUZATING"
  bo'lsa ogohlantirish sifatida), loader va qayta bosishdan himoya.
- [2026-10-09] ✏️ [order] — `POST /orders/telegram/bot/create`: `total_price`
  manfiy bo'lsa 400 (IDG1z5y9).

### 2026-10-09 — 8-oktabr muddatli kartalar (buyurtma, geo, logist, settlement)

- [2026-10-09] ⚠️ [order] — `POST /orders`, `/orders/external`: `total_price`
  endi **majburiy** va `≥ 0`; `items` kamida 1 ta; `items[].quantity` butun
  son `≥ 1`. Manfiy/kasr qiymat → **400** (IDG1z5y9). Order-service ichki
  yo'llarda ham (AI tasdig'i, bot, hamkor) xuddi shu tekshiruv.
  → **Frontendda:** buyurtma formasida `total_price` doim yuborilsin,
  miqdor maydoniga `min=1 step=1`.
- [2026-10-09] ⚠️ [order] — `POST /orders` / `/orders/external` /
  `/orders/ai-confirm`: market tekshiriladi (UER0MpMX): yo'q → **404**,
  nofaol → **400**, MARKET/MARKET_OPERATOR uchun `add_order=false` → **400**.
  `items[].product_id` boshqa marketniki yoki o'chirilgan → **404**; katalog
  javob bermasa → **503**.
  → **Frontendda:** shu xabarlarni toast'da ko'rsating.
- [2026-10-09] 🟢 [order] — `GET /orders/extra-cost-approvals` endi `:id`
  marshrutidan oldin turadi — ilgari 400 qaytarardi, endi ishlaydi (PINtZcLj).
- [2026-10-09] ✏️ [order] — `GET /orders/external?limit=` ruxsat etilgan
  qiymatlar: `10, 25, 50, 100, 200` (PEc4BjVX). Boshqa ro'yxatlar o'zgarmagan
  (≤ 100).
  → **Frontendda:** skan ekrani 200 tagacha so'rashi mumkin.
- [2026-10-09] ✏️ [catalog] — mahsulot javobidagi `market` endi faqat
  `{ id, name, phone_number, status }` (5hfCZgu5). Parol hash, komissiya va
  boshqa ichki maydonlar chiqmaydi.
- [2026-10-09] ⚠️ [order] — `POST /orders/settlement/*` (3 ta lump-sum yo'l)
  → **410 Gone** (MlVMpsfr). To'lovlar faqat kassa to'lov endpointlari
  orqali.
  → **Frontendda:** bu yo'llarga murojaatlarni olib tashlang (`/settlement`
  sahifasi allaqachon yo'q — 5a8HRZkl).
- [2026-10-09] ✏️ [integration] — `POST /integrations/:id/remittances` javobida
  yangi `data.cashbox_posted: boolean` (N3yNa6rO): kassaga yozildimi.
- [2026-10-09] ⚠️ [logistics] — `DELETE /district/:id` va `DELETE /region/:id`
  (oNAE3LW9): tumanda buyurtma/foydalanuvchi/filial bo'lsa → **400**
  (xabarda nechtasi bog'langani); viloyatda tuman, buyurtma yoki pochta bo'lsa
  → **400**; tekshiruv servisi javob bermasa → **503**.
  🆕 `POST /district/:id/merge` `{ target_district_id }` — barcha bog'liqlarni
  B tumanga ko'chirib, A ni o'chiradi; o'ziga → 400, B yo'q → 404, qoldiq
  qolsa → 409 (qayta urinish mumkin).
  → **Frontendda:** o'chirishda 400 bo'lsa "Birlashtirish" taklif qiling.
- [2026-10-09] 🆕 [identity/logistics] — Logist roli (dzyVftBx):
  - `POST /logists` (superadmin/admin) — `POST /admins` bilan bir xil tana
    (`branch_id` yo'q); `GET /logists?search=&status=&page=&limit=`;
    o'chirish — `DELETE /users/:id` (viloyatlari bo'shatiladi).
  - `PATCH /region/:id/logist` `{ logist_id: string|null }` — `null` olib
    tashlaydi, maydon yo'q → 400.
  - `POST /region/logist/bulk` `{ logist_id, region_ids[] }` — ro'yxatdagi
    viloyatlar logistga o'tadi, ro'yxatda yo'qlari undan olinadi.
  - Logist: yo'q/boshqa rol → 404, bloklangan → 400.
  - `GET /region` javobida har viloyatda `logist_id`.
  - `GET /region/stats/all`, `/region/stats/:id` — LOGIST ham ko'radi.
  → **Frontendda:** 🔧 `pages/region/pages/logist-assignment` sahifasi,
  `logist` rolini rol yorliqlari va routing'ga qo'shish.
- [2026-10-09] ✏️ [audit] — `GET /activity-logs` (2WRzdWpZ, f2Ud5tju):
  - har qatorda yangi `description` — o'zbekcha gap ("Buyurtma #7001 bekor
    qilindi"), PII'siz. Eski qatorlarda `null`.
  - `metadata` da `ip`, `user_agent`, `device_id`, `device_name`.
  - `?search=` endi `description` bo'yicha ham qidiradi.
  → **Frontendda:** 🔧 `description` ni ko'rsating, `null` bo'lsa `action`
  yorlig'i; har so'rovda `X-Device-Id` (localStorage UUID) va ixtiyoriy
  `X-Device-Name` (`encodeURIComponent`) yuboring (CORS ruxsat etilgan);
  `metadata.device_name` / `metadata.ip` chiplari.
- [2026-10-09] ✏️ [finance] — `GET /finance/cashbox/financial-balanse`:
  yangi `unappliedCarry` (ko'rsatkich, formulaga kirmaydi) (znD3KaZL).

### 2026-10-09 — Market operatorlari (i76gGjyq)

- [2026-10-09] 🆕 [identity] — **`/market-operators`** (market o'z xodimlari):
  - `GET /market-operators?search=&status=&page=&limit=` — FAQAT
    `@Roles(market)` (superadmin/admin → 403). Ko'lam DOIM JWT `sub`:
    market boshqa `market_id` yuborsa → **400**. Javob `/users` bilan bir xil:
    `data.items[]` (`id, name, phone_number, role:'market_operator', status,
    market_id, commission_type, commission_value, createdAt, updatedAt`) +
    `data.meta`. `limit` ≤ 100.
  - `POST /market-operators` `{ name, phone_number, password }` → 201. Rol doim
    `market_operator`, `market_id` = market. Tanada `market_id`/`role` → 400.
    Telefon band → 409, market bloklangan → 403.
  - `DELETE /market-operators/:id` → 200 `{ id }` (soft-delete; operator keyingi refresh'da
    chiqariladi). Begona/yo'q operator → **404**.
  - `PATCH /market-operators/:id/commission` `{ commission_type:
    'percent'|'fixed'|null, commission_value: number|null }` — percent 0..100,
    fixed 0..1 000 000, ko'pi bilan 2 kasr; `null` — tozalash. Faqat keyingi
    sotuvlarga ta'sir qiladi.
  → **Frontendda:** 🔧 `pages/market-operators/index.tsx` — ro'yxatni
  `useGetUser({role:'operator'})` (→ `/users`, market uchun 403) o'rniga
  `GET /market-operators` ga o'tkazing, `user.role === 'operator'` filtrini
  `'market_operator'` qiling (yoki olib tashlang — server allaqachon
  ko'lamlaydi); `handleCreateSubmit` qo'g'irchog'i o'rniga
  `POST /market-operators` mutatsiyasi (`buildCreateMarketOperatorPayload`
  natijasi aynan shu tana); o'chirish va komissiya UI'sini BeePost
  `client/src/pages/market-operators` dan port qiling;
  `locales/*/marketOperators.json` dagi `createUnavailable*` matnlarini va
  `endpoints.ts:38-40` dagi "no /operators route" izohini olib tashlang.

### 2026-10-09 — Bildirishnoma yadrosi (delivery, fan-out, turlar, hodisalar, Telegram relay)

- [2026-10-09] 🆕 [notification] — `GET /notifications/types` (JWT, istalgan rol):
  turlar reyestri `{ items: [{ key, category, priority, default_channels,
  group_key_pattern, label_uz, default_audience, user_can_mute }], free_prefix: 'x.',
  categories }` (Eh8y21Ha) → 🔧 inbox yorliqlari/ikonalari va sozlamalar shu
  katalogdan olinsin, qo'lda takrorlanmasin.
- [2026-10-09] ⚠️ [notification] — `POST /notifications/dispatch`: `type` endi
  reyestrda bo'lishi SHART (yoki `x.` prefiksli), aks holda 400. Admin formasi
  yuboradigan `${category}.manual` katalogda bor — o'zgarish shart emas.
  `telegram` faqat `{ market_id?, group_id?, group_type? }` — `telegram.token` → 400.
  `channels` berilmasa tur katalogidagi `default_channels` ishlatiladi.
- [2026-10-09] ✏️ [notification] — dispatch javobi: `by_channel`
  (`{ in_app, realtime?, telegram?, sms?, push?, email? }` — haqiqatan ketgan son),
  `no_provider` (masalan `['sms','email']`), `delivery.realtime`/`telegram_status`.
  Xabar: hammasi ketdi → `Notification dispatched`; bir qismi → `Partially
  dispatched`; hech bir tashqi kanal ketmadi → `Saved to inbox only — no external
  channel delivered` (uFmUS86e) → 🔧 natija oynasi `by_channel`/`no_provider` ni
  ko'rsatsin. Rol/broadcast 5000 dan oshsa 400 `fan-out cap exceeded` (avval
  jimgina kesilardi).
- [2026-10-09] ✏️ [notification] — inbox elementlarida `delivery` maydoni
  (`{ in_app: 'sent', realtime: 'emitted'|'failed', telegram: 'sent'|'failed'|'not_eligible',
  sms: 'queued'|'no_provider'|…, email: 'no_provider', push: 'queued'|… }`).
  ⚠️ `realtime: 'emitted'` = brokerga topshirildi, yetkazilgani tasdiqlanmagan.
- [2026-10-09] ✏️ [notification] — socket `notification:new`: rol/broadcast
  dispatch'da endi BITTA signal `{ type, category, priority }` (qator id'siz) →
  🔧 socket tinglansa: payload'da `id` bo'lmasa inbox va badge'ni qayta so'rang.
- [2026-10-09] ⚠️ [notification] — `POST /notifications/send`: `token` maydoni
  olib tashlandi (yuborilsa 400); REGISTRATOR faqat Elchi'da ulangan market
  guruhlariga (begona `group_id` → 403). `GET/POST/PATCH /notifications`
  javoblarida `token` va `isDeleted` YO'Q, o'rniga `has_token: boolean` (n0kLbx3d).
- [2026-10-09] 🟢 [order] — buyurtma holati o'zgarganda market (va buyurtma
  operatori) inboxiga avtomatik bildirishnoma: `order.created`, `order.accepted`,
  `order.on_way`, `order.sold`, `order.cancelled` (+ market "cancel" Telegram
  guruhi), `order.returned`, `order.not_accepted`; `link: /orders/{id}`, bitta
  buyurtma = bitta qator (`group_key order:{id}:status`) (OA16fdSq, ePpLHPX2).

### 2026-10-08 — 7-oktabr muddatli kartalar (analitika, RBAC, filtrlar, integratsiya)

- [2026-10-08] ✏️ [analytics] — `GET /analytics/revenue`: `data` endi MASSIV
  (bandlar), `summary {totalRevenue, totalOrders, avgRevenue}` qaytadi; raqamli
  kalitlar (`"0"`, `"1"`…) yo'q (faAfgvW1). `chart` o'zgarmagan →
  `FinancialAnalysis.tsx` dagi `Object.values(revenuePayload)` hack'i endi
  kerak emas, `data`/`chart` o'qilsin. `GET /analytics/kpi` `averageOrderValue`
  endi 0 emas (tVAWnl9O) — "Yo'qotilgan daromad" ham to'g'ri chiqadi.
- [2026-10-08] ✏️ [analytics] — `GET /analytics/reports/finance`:
  `totalIncome/totalOutcome/net` va `monthlyDynamics` BUTUN oraliq bo'yicha
  (limitga bog'liq emas); `limit` yuqori chegarasi 100 (QGxC7v1E).
- [2026-10-08] ⚠️ [analytics] — `GET /analytics/dashboard` endi `RolesGuard` bilan:
  investor va customer → 403 (ukulko6O, EgizXSKW).
- [2026-10-08] ✏️ [order] — `GET /orders`: SA/admin uchun `status=cancelled`
  oddiy filtr (hamma bekor qilinganlar, `cancelled (sent)` qayta yozilmaydi).
  Inventar rejimi (qo'ldagi, qaytarish pochtasiga biriktirilmagan) —
  `cancelled_inventory=true`. Filial xodimi/HQ registratori uchun parametrsiz
  avvalgidek inventar → 🔧 menejer «Bekor» tabi `cancelled_inventory=true`
  yuborsin (onzwA7CQ). `market_operator` boshqa `market_id` so'rasa → 400 (WWbdu8ya).
- [2026-10-08] 🟢 [identity] — `GET /users`: superadmin/admin uchun kuryerlar
  filial bo'yicha yashirilmaydi (o5jS4rUS).
- [2026-10-08] 🟢 [branch] — `GET /branches/:id` (va filial/transfer-batch
  `:id` yo'llari): raqam bo'lmagan id → 400 (avval 500) (RghzFldr).
- [2026-10-08] ✏️ [partner] — `POST /admin/partners/:id/webhook-test`:
  `target: 'main' | 'sandbox'`; javobda `target` va `secret_used`. Berilmasa
  sandbox yoqiq va manzili bo'lsa sandbox (jeU3eztP).

### 2026-10-08 — Prod testidan keyingi tuzatishlar (6-oktabr kartalari)

- [2026-10-08] ✏️ [order] — `POST /orders/sell/{id}`: `paidAmount: 0` yana qabul
  qilinadi (eskirgan, faqat 0); 0 dan boshqa qiymat 400 (ZsPLevZZ). Avval maydon
  butunlay olib tashlangani uchun `paidAmount: 0` yuboradigan klientlar ham 400
  olardi → frontendda o'zgarish shart emas (UI sotishda bu maydonni yubormaydi).
- [2026-10-08] 🟢 [gateway] — `receive_by_scan_total{outcome="ok|partial|none"}`
  Prometheus hisoblagichi (`/metrics`); `none` = hech narsa qabul qilinmadi —
  alert shunga quriladi (n9o0KYd5). Javob kontrakti o'zgarmagan.
- [2026-10-08] 🟢 [integration] — webhook payload'ini maskasiz ko'rish va qayta
  ishlash audit yozuvlarida `user_id`/`user_role` endi to'ldiriladi (Activity
  log ekranida ijrochi ko'rinadi) (Xd88lHGq).
- [2026-10-08] 🟢 [identity] — `POST /partner/markets` prodda doim 502 qaytarardi
  (`users.created_by` bigint, partner so'rovchisi `partner:N`); tuzatildi.
- [2026-10-08] 🟢 [partner] — telefon xatosi matni: `customer.phone noto'g'ri …`
  (avval `customer.customer.phone` deb takrorlanardi) (zfPNDCCr).

### 2026-10-07 — Andijon E2E va integratsiya kartalari (6-oktabr muddatli)

> Backend avval deploy qilinadi; hozirgi UI buzilmaydi (pastdagi har yozuvda
> "eski UI" xulqi aytilgan). `openapi.json` qayta generatsiya qilindi.

- ✏️ [order] **`POST /orders/cancel/:id` — bekor qilish sababi** (PUvKXWVw). Yangi `reason`
  (yopiq ro'yxat): `CUSTOMER_NO_ANSWER` | `CUSTOMER_REFUSED` | `WRONG_ADDRESS` |
  `DEFECTIVE_PRODUCT` | `PRICE_DISPUTE` | `OTHER`. `OTHER` bo'lsa `comment` majburiy. Sabab ham,
  izoh ham bo'lmasa — **400**. `reason` yuborilmasa-yu izoh bo'lsa — `OTHER` deb yoziladi (eski
  UI shunday ishlayveradi). Kod `return_reason` ga yoziladi. → **Frontendda:** 🔧 CancelModal'ga
  sabab `<select>` qo'shing, sabab tanlanmaguncha tugma disabled; `OTHER` da izoh majburiy.
- ✏️ [order] **`paidAmount`** (ZsPLevZZ, T0UGh8bL): `POST /orders/sell/:id` — maydon **olib
  tashlandi** (whitelist 400; u buyurtmani "to'landi" qilardi, kassaga hech narsa yozilmasdi).
  `POST /orders/cancel/:id` — faqat `0` qabul qilinadi (eski UI shuni yuboradi), boshqa qiymat 400.
  → **Frontendda:** 🔧 CancelModal'dan "To'langan summa" maydonini olib tashlang; SellModal'ga
  qo'shmang — marketga to'lov `/finance/cashbox/payment/market` orqali.
- ✏️ [order] **`POST /orders/partly-sell/:id`** (UlhtEpsI): hamma qator 0 bo'lsa **400** ("kamida
  bitta mahsulot sotilishi kerak") — ilgari faqat frontendda (`canDecreaseItem`) edi. 🟢
- ✏️ [order] **`POST /orders/external/receive-by-scan`** (n9o0KYd5): HTTP **200** (201 emas), tana
  bilan bir xil. `data.ok` (`false` — hech narsa qabul qilinmadi) va `data.partial` qo'shildi. 🟢
- 🟢 [order] Bekor qilingan buyurtmada `to_be_paid` endi **0** (pLmAsEsj; eski qatorlar migratsiya
  bilan tozalanadi). Skanerlab qabulda `last_handover_at/by` va ushlovchi yoziladi (rTzcjrdo).
- 🆕 [order] **`GET /orders/cancel-reasons/stats`** (SA/admin; market — o'zinikini, menejer — o'z
  filialini): `?startDate&endDate&market_id&branch_id&group_by=market|region|courier` →
  `{ total, by_reason[], rows[]? }`. Sana — bekor qilingan vaqt bo'yicha.
- ✏️ [identity] **`POST /couriers`** (wUHQrZko): `branch_id` so'rovchining filialiga (SA/admin —
  HQ) mos kelmasa **400** — ilgari jimgina e'tiborsiz qolardi. Menejer UI'si o'z filialini
  yuboradi — o'zgarish shart emas. 🟢
- ✏️ [finance] **`GET /finance/cashbox/financial-balanse`** (03avx8hG): `data.branches.cashExceedingPayable[]`
  — kassasi "berilishi kerak"dan ko'p filiallar (`branch_id, cashbox_balance, payable, excess`).
  Holat formulasi o'zgarmadi. → **Frontendda:** nazorat ro'yxati sifatida ko'rsatish mumkin.
- 🆕 [integration] **Ish rejimi** (DOZ6dtJn): ulanishda `webhook_enabled`, `reconcile_enabled`
  (`PATCH /integrations/:id` orqali, ikkalasi ham sukut `true`) va `last_reconcile_at`.
  `POST /integrations/:id/reconcile-now` — "Hoziroq tenglashtirish" (`{ checked, applied,
  unchanged, unmapped, failed, skipped, last_reconcile_at }`; master o'chiq yoki boshqa
  solishtiruv ishlayotgan bo'lsa 409). Webhook o'chiq bo'lsa jurnalda yangi holat
  `skipped_disabled`. Tashuvchidan holat so'rash uchun `status_sync_config.status_query =
  { endpoint, method, status_path, ... }` sozlanadi. → **Frontendda:** 🔧 ConnectionControl
  qator-ro'yxati (karta tavsifiga qarang).
- 🆕 [integration] **Webhook payload ko'rgichi** (Xd88lHGq): `GET /integrations/webhook-logs/:logId`
  — maskalangan `payload` (telefon `***7434`, ism bosh harflar, manzil shahar darajasi),
  `payload_note` (tana JSON bo'lmasa), `can_reprocess` + `reprocess_blocked_reason`,
  `signature_note`. `?unmasked=true` — faqat superadmin (admin 403), ko'rish jurnalga yoziladi.
  `POST /integrations/webhook-logs/:logId/reprocess` — 409 sababi bilan. Xom `raw_body` hech qachon
  qaytmaydi. → **Frontendda:** 🔧 ConnectionLog'ga Eye (Modal) va RotateCw tugmalari.
- 🆕 [partner] `PATCH /partner/shipments/:id`, `POST /partner/shipments/status` (100 tagacha),
  idempotent `POST /partner/shipments` javobida `cod_amount`, `total_price`, `mismatched_fields`;
  `customer.phone` `+998XXXXXXXXX` ga normallashtiriladi. Tafsilot: `docs/public/MARKETPLACE_API.md` §5.

### 2026-10-01 — ishga tushirish kuni: fix3 tuzatishlari

> Backend audit tuzatishlari (fix3 + fix3b) va ularga mos Elchi-Frontend o'zgarishlari.
> **Deploy tartibi: avval backend (barcha servislar), keyin frontend.** "✅ FE: qilindi" —
> o'zgarish Elchi-Frontend'da allaqachon bor. `openapi.json` qayta generatsiya qilinadi.

- ⚠️ **breaking** [logistics] **`PATCH /post/:id` (pochtani jo'natish) va `PATCH /post/reassign/:id`
  endi hamma uchun 410 Gone** (CODE-12): ular buyurtma custody'sini tekshiruvsiz o'zgartirardi.
  → **Frontendda:** chaqirmang — filialga `POST /branches/posts/:postId/dispatch`, kuryerga
  `POST /orders/assign-to-courier` yoki skan. ✅ FE: bu route'lar chaqirilmaydi (`useSendPost`,
  `reassignPost` ishlatilmaydi).
- ⚠️ **breaking** [order] **`PATCH /orders/:id` va `/:id/full` qoidalari** (M11, CODE-03): `status`,
  `market_id`, `to_be_paid`, `paid_amount` — hamma uchun (superadmin ham) **400** (holat faqat
  sotish/bekor/qaytarish/rollback orqali); `post_id`, `customer_id`, `qr_code_token`, `source` —
  faqat superadmin (aks holda 403); registrator — faqat o'z filiali doirasidagi buyurtma
  (`branch_id`/`holder_branch_id`/`home_branch_id`, aks holda 403). Ichkarida alohida
  `order.update_from_api` pattern. → **Frontendda:** bu maydonlarni yubormang. ✅ FE: qilindi —
  `new_orderUpdate`da mijoz tahriri faqat superadmin/admin, manzil va buyurtma/mahsulot
  popuplari faqat superadmin/admin/registrator.
- ⚠️ **breaking** [order] **Buyurtma yaratishda maydonlar jimgina olib tashlanadi** (`POST /orders`,
  `/orders/external`; RBAC-01/05, LC-07, LC-14): superadmin/admin'dan boshqa har kim uchun
  `status`, `post_id`, `courier_id`, `current_batch_id`, `assigned_at`, `return_reason` — buyurtma
  doim `new`, kuryersiz, pochtasiz. Market uchun `branch_id`/`source` ham tashlanadi (buyurtma HQ
  da); filial xodimiga o'z filiali majburan qo'yiladi. `customer_id` faqat superadmin/admin'dan —
  boshqalar `customer` obyektini yuboradi (faqat `customer_id` → 400). Bot buyurtmasi `new` bilan
  boshlanadi. → **Frontendda:** ✅ FE: yaratish formasi faqat `customer` obyektini yuboradi —
  o'zgarish shart emas.
- ⚠️ **breaking** [order] **`GET /orders/:id` va `/:id/tracking` endi haqiqatan doira bo'yicha
  tekshiriladi.** Tekshiruv ilgari `response.data` ni o'qirdi (order-service o'ramsiz qator
  qaytaradi) va hech qachon ishlamasdi. Endi: market — o'zinikini, market_operator — o'z
  marketinikini, customer — o'zinikini, kuryer — o'ziga biriktirilgan/qo'lidagini (tracking —
  faqat posilka qo'lida bo'lsa), filial xodimi — o'z filialinikini (HQ xodimi HQ qo'lidagini ham),
  operator/investor — 403. → **Frontendda:** 403 "Bu buyurtmani ko'rishga ruxsat yo'q" xabarini
  ko'rsating (masalan header qidiruvidan boshqa doiradagi buyurtma ochilganda); deploydan keyin
  kuryer, market va filial rollarida buyurtma detalini tekshiring.
- ⚠️ **breaking** [order] **Ro'yxat va settlement doiralari** (CODE-04, RBAC-03): `GET /orders` —
  operator/investor 403, customer o'zinikini, market_operator o'z marketinikini;
  `GET /orders/market/:marketId` — faqat superadmin/admin/market (o'zi);
  `GET /orders/markets/new`, `/markets/:id/new` — superadmin/admin/registrator/manager/branch/market
  (market — faqat o'z qatori); QR (`/orders/qr-code/:token`, `/scan/:token`) — market faqat o'z
  posilkasini; `GET /orders/:id/settlement` — manager/registrator faqat o'z filiali doirasida (403).
  → **Frontendda:** shu rollarda bu endpointlarni chaqirmang, 403 ni ko'rsating.
- ⚠️ **breaking** [branch] **Pochtani filialga jo'natish qoidalari** (`POST /branches/posts/:postId/dispatch`;
  LC-09, CODE-11, LC-13): manzil filial pochtaning hududida bo'lishi shart — boshqa hudud → **400**;
  manzil SENT pochtasi manba pochta hududi bo'yicha. `order_ids` majburiy; pochtada yo'q id → 409
  (id'lar xabarda); `new` buyurtma jo'natilmaydi → 400 ("avval HQ qabul qilsin"); manba filialga
  tegishli bo'lmaganlar → 400 "Ularni tanlovdan olib tashlang"; hududsiz buyurtma → 400; manzilda
  faol menejer bo'lishi shart. Har birida hech narsa ko'chmaydi. → **Frontendda:** backend
  xabarini ko'rsating. ✅ FE: qilindi — manzillar pochtaning o'z `region_id`si bo'yicha
  yuklanadi (`mails/detail/lib/dispatchRegion.ts`).
- ⚠️ **breaking** [order] **HQ qabuli (`POST /orders/receive`) filial qo'lidagi buyurtmani rad
  etadi** — 400 "Bu buyurtma filialda turibdi — uni o'sha filial qabul qiladi (#id)", butun so'rov
  bajarilmaydi (ilgari HQ registratori 403 olardi). → **Frontendda:** backend xabarini ko'rsating.
- ⚠️ **breaking** [notification] **Telegram guruhni ulash — faqat maxfiy token, ulanish qayta
  yozilmaydi** (CODE-02): `text` = marketning maxfiy `market_tg_token`i (`group_token-<32 hex>`,
  ixtiyoriy `-create`/`-cancel`); eski `group_token-<marketId>` rad etiladi. Ulashdan keyin token
  **almashtirilmaydi**. Mavjud (market, guruh turi) ulanishi bot/token orqali **hech qachon**
  almashtirilmaydi ("Bu market uchun bu turdagi guruh allaqachon ulangan — admin orqali
  o'zgartiring") — qayta ulash faqat admin `PATCH/DELETE /notifications/:id`. Guruhda `/id` →
  `Group ID: <chat.id>`. `POST /notifications/connect-by-token` tanasi `{ text, group_id }` (ikkalasi
  majburiy). Token faqat superadmin/admin'ga `GET /users/:id` da (market qatorida). →
  **Frontendda:** ✅ FE: qilindi — market sahifasida superadmin/admin uchun yashirin token kartasi
  (Ko'rsatish/Nusxalash); `{ token }` yuboradigan "Token orqali ulash" bo'limi olib tashlandi;
  `useConnectNotificationByToken` `{ text, group_id }` ga o'tkazildi. To'liq oqim:
  Elchi-Frontend `docs/telegram-notification-bot.md`.
- ⚠️ **breaking** [order] **Rollback qoidalari** (M6, RBAC-20, LC-05, RBAC-05): kuryer — faqat
  SOLD/CANCELLED, bekor buyurtmani esa faqat posilka hali o'zida bo'lsa; menejer — faqat
  SOLD/CANCELLED (o'z filiali). Kuryer pulni filialga topshirgan (`courier_settled`) buyurtmani
  kuryer/menejer qaytara olmaydi — 400 "Tuzatishni faqat superadmin qila oladi"; **superadmin**
  qaytara oladi, topshirilgan summa kuryerning keyingi topshirig'iga kredit bo'ladi. Pul HQ ga
  yetgan bo'lsa — hech kim. `sold_at`siz "sotilgan" buyurtma — 400. → **Frontendda:** qolgan
  holatlarda backend xabarini ko'rsating. ✅ FE: qilindi — kuryer ro'yxatida "Tiklash" faqat ruxsat
  bo'lganda ko'rinadi.
- ⚠️ **breaking** [order] **Sotuv qoidalari** (LC-04, M10, M15): menejer kuryer qo'lidagi buyurtmani
  sota/qisman sota olmaydi — 400 (bekor qilish mumkin); qisman sotuv summasi `total_price` dan
  oshsa — 400; menejer sotuvida filial kassasi topilmasa — 404. → ✅ FE: qilindi — menejerga
  kuryer qo'lidagi qatorda "Sotish" yashirin, SellModal summani buyurtma summasi bilan cheklaydi.
- ⚠️ **breaking** [finance] **Menejer kassasi faqat o'z filiali** (C3, M4, M12, CODE-08): menejer
  faqat o'z filiali kuryeridan pul qabul qiladi (403 "Bu kuryer sizning filialingizga tegishli
  emas"); `click_to_market` menejerga 403 (faqat HQ kassasi); filial kassasidan qo'lda chiqim
  (`PATCH /finance/cashbox/spend`) qoldiqdan oshmaydi (400). Registrator `GET /finance/history`,
  `/history/:id` da faqat o'z filiali BRANCH kassasini ko'radi. → ✅ FE: qilindi — menejerga
  "Marketga o'tkazma" va "Marketga to'lov" yashirildi, kuryer "O'tkazma"sidagi karta egasi tanlovi
  olib tashlandi (`source_user_id` hech bir to'lov DTO'sida yo'q).
- ✏️ **kontrakt** [finance] **`Idempotency-Key` endi `payment/market` va `payment/branch-to-main` da
  ham** (C1, M2; avval faqat `payment/courier`). Takror kalit → `{statusCode:200, data:{idempotent:true}}`.
  Kalitsiz zaxira barmoq izida `payment_date`/`comment` yo'q (30 s oyna). Market to'lovi
  commit'dan keyin darhol javob beradi (per-order PAID sinxroni fonda). → ✅ FE: qilindi
  (`paymentIdempotency.ts`; 502/503/504 da kalit saqlanadi, "natija noma'lum" ogohlantirishi va
  qayta yuklash).
- ✏️ **kontrakt** [finance] **Sanalar** (C2): `GET /finance/cashbox/user/:id` endi `fromDate`/`toDate`
  qabul qiladi (ilgari 400); financial-balance history/analytics/top-impacts `YYYY-MM-DD` ni butun
  Toshkent kuni deb oladi. → ✅ FE: qilindi — oddiy `YYYY-MM-DD` (MyCashboxPage, HistoryTab,
  AnalysisTab).
- ✏️ **kontrakt** [identity] **`GET /markets` maydonlari rolga qarab** (CODE-08): superadmin/admin —
  to'liq qator + kassa; manager/registrator/branch — `{id, name, phone_number, status}`; kuryer va
  boshqalar — `{id, name, status}`. → **Frontendda:** superadmin/admin'dan boshqa rolda market
  balansini bu ro'yxatdan o'qimang.
- ✏️ **kontrakt** [analytics] **Dashboard doirasi** (RBAC-02, CODE-08): market dashboard `markets` —
  faqat o'z qatori (`{id,name}`); boshqa dashboard market/kuryer qatorlari `{id,name}`;
  `GET /analytics/reports/couriers` manager/registrator/branch uchun faqat o'z filiali kuryerlari.
  → 🟢 FE normalizer faqat id/name o'qiydi — o'zgarish shart emas.
- ✏️ **kontrakt** [catalog/logistics/printer/excel] **Rol cheklovlari:** `GET /product`, `/product/:id`
  — superadmin/admin/registrator/manager/branch/market (market — faqat o'zinikini);
  `PATCH /district/:id` — faqat superadmin/admin; `GET /region/stats/all` — market yo'q,
  `/region/stats/:id` — market va kuryer yo'q; `POST /printer/*` — faqat superadmin/admin, ≤200
  `order_ids`; `GET /export/orders.xlsx` — manager/registrator/branch o'z filialiga majburlanadi,
  `from_date`/`to_date`/`courier_id` endi ishlaydi. → ✅ FE: "Mahsulot yaratish" faqat
  superadmin/admin/market'ga ko'rinadi (qilindi).
- ✏️ **kontrakt** [auth] **Throttle: login 30/daqiqa/IP, refresh 60/daqiqa/IP — alohida hisoblagich**
  (RBAC-11). Bitta akkaunt — bitta sessiya: yangi kirish eski qurilmani keyingi refresh'da 401
  qiladi (yangisi qoladi); parol yoki login-telefon almashsa sessiya bekor bo'ladi. Admin o'z
  ism/telefon/parolini `PATCH /auth/my-profile` orqali o'zgartira oladi. → ✅ FE: qilindi —
  refresh 429/5xx/tarmoq xatosida chiqarib yubormaydi, 1/3/7 s (+jitter) bilan ko'pi bilan 3 marta
  qayta uriniladi; o'z parolini almashtirgan foydalanuvchi darhol chiqadi va "Parol o'zgardi —
  qayta kiring" ko'radi.
- ✏️ **kontrakt** [logistics] **`PATCH /post/receive/:id` javobiga top-level `not_received_order_ids`
  va `failures` qo'shildi** (`data` o'zgarmagan); yo'lda buyurtma qolsa pochta `sent` bo'lib qoladi
  (LC-11). → ✅ FE: qilindi — qabul qilinmaganlar yashirilmaydi, ogohlantirish chiqadi.
- ✏️ **kontrakt** [order] **Kuryer skani — tranzit buyurtma** (CODE-11): filial paketidagi boshqa
  hudud buyurtmasi skanerlansa u filialga `new` bo'lib qabul qilinadi va kuryerga
  **biriktirilmaydi** — 400 "Bu buyurtma boshqa hudud uchun (tranzit) …" (ilgari "Boshqa filial
  orderi"). → **Frontendda:** backend xabarini ko'rsating.
- ✏️ **kontrakt** [order] **Rollback javobi** (CODE-14): kuryerning `cancelled_sent` rollbackida
  qaytarish pochtasi yaratilmasa javob 200, `data.cancel_post_created=false` + `data.warning`.
  → ✅ FE: kuryer sahifasida ogohlantirish sifatida ko'rsatiladi (hozir hech bir FE oqimi bu
  targetni yubormaydi).
- ✏️ **kontrakt** [order] **Qo'shimcha xarajat tasdig'i** (M3): boshqacha yangi so'rov (amal/summa)
  eski kutilayotgan tasdiqni yopadi; 202 javobi **yangi** tasdiqning `action`/`amount`ini olib
  keladi. → ✅ FE: qilindi — kuryer va market tomonida so'ralgan amal ko'rsatiladi.
- ✏️ **kontrakt** [order] **HQ registratori bekor qilinganlarni ko'radi** (LC-10, RBAC-21):
  `GET /orders/markets/cancelled`, `/markets/:id/cancelled` va `GET /orders?status=cancelled` HQ
  registratoriga HQ qo'lidagilarni qaytaradi (superadmin/admin kabi). → ✅ FE: qilindi —
  topshirish (QR) UI HQ registratoriga ko'rinadi.
- ✏️ **kontrakt** [branch] **Filial paneli `stats_unavailable`** (CODE-23): statistika kelmasa `true`
  (nol shakli saqlanadi). Filialni tahrirlashda odamlar "osilib" qolsa 409 (CODE-20). Xato
  matnlari o'zbekcha, 4xx endi 500 bo'lib ketmaydi (CODE-13). → ✅ FE: "Statistika vaqtincha
  mavjud emas" ko'rsatiladi (qilindi); boshqalarda backend xabarini ko'rsating.
- 🟢 **info** [finance] **Filial puli HQ ga faqat superadmin/admin "To'lovlar → Qabul qilinishi
  kerak" orqali o'tadi** (biznes qarori #7). Menejerning o'z "HQga o'tkazish" ekrani fix3 dan
  oldingi holatida qoldirilgan — bu qo'llab-quvvatlanadigan oqim emas, menejer → HQ topshirishni
  yoqmang. `Idempotency-Key` superadmin qabulini himoya qiladi.
- 🟢 **info** [finance] **Smena** — backend o'zgarmagan; ✅ FE superadmin/admin uchun "Smenani
  ochish/yopish"ni uladi: `GET /finance/shift?status=open&opened_by=<o'zi>&limit=1` →
  `POST /finance/shift/open {opened_by}` / `POST /finance/shift/close {closed_by, shift_id, comment?}`,
  so'ng Excel; menejerga ko'rinmaydi. ⚠️ 2026-09-14 yozuvidagi `cashbox_user_id` gateway
  `OpenShiftRequestDto`sida **yo'q** (yuborilsa 400). "Maosh to'lash" yashirildi — backendda maosh
  sozlamasi bor, to'lash buyrug'i yo'q.
- 🟢 **info** [order] **Boshqa backend tuzatishlari (FE ish yo'q):** `GET /branches/new-orders` endi
  ishlaydi (`GET /branches/:id` uni tutib olardi — CODE-21); HQ marketga qisman to'laganda
  buyurtma `partly_paid` bo'ladi (`sold → partly_paid`); hamkor prepaid (`paid_online_amount`)
  saqlanadi — kuryer faqat COD qismini yig'adi; hamkor posilkasida `region_id` bo'lmasa tumandan
  olinadi; kuryerni filialdan chiqarish/o'tkazishda sof-nol PENDING qatorlar o'z-o'zidan yopiladi
  (C8; `GET couriers/:id/transfer-check` esa faqat o'qiydi — sababni ko'rsatishda davom etadi);
  menejer/registrator o'chirilsa filial xodimi qatori ham olib tashlanadi; pul outbox hodisalari
  endi hech qachon "failed" bo'lmaydi (M8).
- 🟢 **info** [notification] Order-bot `/status` faqat token bilan bog'langan marketning o'z
  buyurtmasiga javob beradi (mavjud bo'lmagan va boshqa market buyurtmasi — bir xil "topilmadi").
  Bog'langan guruhlarga **avtomatik** buyurtma xabari hozircha yo'q. Prod'da
  `VITE_TELEGRAM_NOTIFICATION_BOT_USERNAME` sozlanmagan; `TELEGRAM_BOT_TOKEN` hali placeholder,
  `ORDER_BOT_TOKEN` qo'yilmagan — ops haqiqiy tokenlarni qo'ymaguncha ikkala bot ham ishlamaydi.

### 2026-09-14 — pul/sig'im/xavfsizlik auditi tuzatishlari

- ✏️ **kontrakt** [finance] **`GET .../financial-balance` javobi to'ldirildi.** Formula
  `main + chain_receivable + provider_receivable − market_payable` bo'ldi. Yangi bandlar:
  `chain: { chainReceivable, branchReceivable, hqReceivable, providerReceivable }`,
  `branches.branchCashboxTotal`. `formula` matni ham o'zgardi.
  → **Frontendda:** eski `branches.branchReceivable` saqlanib qoldi, ya'ni buzilmaydi;
  lekin "kompaniya holati" ekranida endi kuryerlar/kargo qismini ham ko'rsatish tavsiya
  etiladi. `couriers.couriersTotalBalanse` ilgari **doim 0** edi — endi haqiqiy yig'indi
  qaytaradi, ya'ni "0" deb qotirilgan joy bo'lsa olib tashlansin.
- ✏️ **kontrakt** [finance] **Manager paneli (`berilishi_kerak`) endi ledgerdan keladi.**
  Ilgari u "sotilgan buyurtmalar yig'indisi − davrda to'langan" edi va 5 000 qatordan
  keyin jimgina qirqilardi. Endi `order_settlement` dan olinadi va HQ'ga topshirilgani
  o'z-o'zidan chiqib ketadi. `hq_ga_tollangan` ma'lumot uchun qoladi.
  → **Frontendda:** o'zgarish shart emas; raqam kattaroq/aniqroq bo'lishi mumkin.
- 🟢 **info** [order] **Sotuvda filial kassasiga oyoq yozilmaydi.** BRANCH kassa qoldig'i endi
  "filial jismonan ushlab turgan naqd" ma'nosini beradi (kuryerdan qabul qilinganda
  ko'payadi, HQ'ga topshirilganda kamayadi). "Filial HQ'ga qancha qarz" degan raqam
  manager panelidan olinadi.
- ⚠️ **breaking** [order] **Tarif qo'riqchisi.** Market tarifi kuryer (+ hamkor filial)
  ulushini qoplamasa, sotuv **400** bilan rad etiladi va xabar yetishmagan summani
  ko'rsatadi. → **Frontendda:** bu xatoni kuryerga tushunarli ko'rsatish kerak
  (tarifni to'g'rilash kerakligi aytilsin).
- ⚠️ **breaking** [file] **Maxfiy fayl (proof-/expense-/cod-/receipt-) endi egasi bo'yicha
  tekshiriladi.** `market`/`market_operator`/`courier` rollari faqat O'Z buyurtmasining
  dalilini ocha oladi (ilgari o'sha roldagi har kim har qanday faylni ochardi).
  → **Frontendda:** 403 holatini ko'rsatish; boshqa marketning fayliga havola bo'lsa
  ishlamaydi.
- 🟢 **info** [finance] **Marketga ortiqcha to'lov endi 400 qaytaradi** (qarzdan ko'p summa).
- 🟢 **info** [finance] **Smena yopilishi** endi faqat o'z kassasi bo'yicha hisoblaydi;
  `POST .../shift/open` ixtiyoriy `cashbox_user_id` qabul qiladi (berilmasa MAIN).


### 2026-06-06 — identity-service auditi

- 🟢 **info** [identity] **Manager cashbox = `FOR_COURIER` (tasdiqlandi).** Manager (menejer)
  roli kuryer kabi pul yig'adi, shuning uchun uning cashbox'i `Cashbox_type = couriers`
  (`FOR_COURIER`) bo'ladi — alohida "manager" cashbox turi **yo'q**. Finance/cashbox UI'da
  manager cashbox'larini kuryer turi ostida ko'rsatish **to'g'ri**. Kontrakt o'zgarmadi.
- 🟢 **info** [identity] **RBAC mustahkamlandi (defense-in-depth).** courier/manager/market
  yaratishda backend endi service-darajasida ham rol tekshiradi. Frontend xatti-harakati
  **o'zgarmaydi** — gateway allaqachon bir xil `@Roles` bilan 403 qaytarardi. Yangi/o'zgargan
  endpoint yo'q.

### 2026-06-07 — order update RBAC (⚠️ BREAKING)

- ⚠️ **breaking / 🔧 frontend** [order] **`PATCH /orders/:id` va `/orders/:id/full` endi faqat
  SUPERADMIN + ADMIN + REGISTRATOR.** Boshqa rollar (courier/market/manager/customer) **403**
  oladi. (Audit: avval har qanday login qilgan user istalgan order'ning total_price/status/
  paid_amount'ini o'zgartira olardi — P0.)
  - **Frontendda qilish kerak:** order "to'liq tahrirlash" formasini/tugmasini faqat
    admin/superadmin/registrator rollarga ko'rsating; boshqa rollar uchun 403'ni handle qiling.
  - **Eslatma:** kuryer/market o'z amallarini boshqa endpointlar orqali qiladi (sell, cancel,
    scan, assign) — ular o'zgarmadi. Faqat generic "order update" cheklandi.

---

### 2026-06-07 — analytics-service auditi (⚠️ BREAKING)

- ⚠️ **breaking / 🔧 frontend** [analytics] **Moliyaviy hisobotlar endi faqat SUPERADMIN+ADMIN.**
  `GET /analytics/revenue`, `GET /analytics/kpi`, `GET /analytics/reports/orders`,
  `GET /analytics/reports/finance` endi `@Roles(SUPERADMIN, ADMIN)` bilan himoyalangan —
  boshqa rollar (courier/market/manager/registrator/customer) **403** oladi. (Audit: avval
  bu endpointlar har qanday login qilgan userga to'liq kompaniya moliyasini ko'rsatardi — P0 leak.)
  - **Frontendda qilish kerak:** bu 4 sahifani/komponentni faqat admin/superadmin rollarga
    ko'rsating; boshqa rollar uchun menyudan yashiring yoki 403'ni to'g'ri handle qiling.
  - `GET /analytics/dashboard` va `GET /analytics/reports/couriers` o'zgarmadi (ichida
    role-filter qiladi, hamma rollar uchun ochiq).
- 🟢 **info** [analytics] Dashboard/hisobotlar endi resilient — bitta downstream servis
  ishlamasa ham qisman ma'lumot qaytaradi (butun sahifa yiqilmaydi).

---

### 2026-06-07 — logistics-service auditi

- 🟢 **info** [logistics] **`post_total_price` endi `numeric(14,2)` (backend).** Post (kuryer
  to'plami) jami narxi float→numeric'ga o'tkazildi. API'da hali ham `number` — kontrakt o'zgarmadi.

---

### 2026-06-07 — finance-service auditi

- 🟢 **info** [finance] **Cashbox balanslari va P&L ledger endi `numeric(14,2)` (backend).**
  cashbox, cashbox_history, financial_balance_history, shift pul ustunlari float→numeric'ga
  o'tkazildi (moliyaviy aniqlik, drift yo'q). **API kontrakti o'zgarmadi** — `balance`,
  `balance_cash`, `balance_card`, `amount` va h.k. hali ham JSON'da `number`. Frontendda
  hech narsa qilish shart emas.

---

### 2026-06-07 — order-service auditi

- 🟢 **info** [order] **`total_price` va tariflar endi `numeric(14,2)` (backend).** Order pul
  ustunlari float→numeric(14,2) ga o'tkazildi (moliyaviy aniqlik). **API kontrakti
  o'zgarmadi** — `total_price`, `market_tariff`, `courier_tariff` hali ham JSON'da `number`
  qaytadi. Frontendda hech narsa qilish shart emas.

---

_(Audit davom etmoqda — keyingi yozuvlar tepaga qo'shiladi.)_
