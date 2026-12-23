# Elchi Backend — Project Map (single source of truth)

> **Purpose.** This document lets an AI agent (or a new engineer) understand the
> **entire backend** without scanning all 16 apps. When asked to "analyze the
> whole project", **read this file first** and only open specific source files
> when this map points you there or is insufficient for the task.
>
> **Maintenance rule (keep this fresh).** Whenever you add/remove a service,
> entity/table, message pattern, gateway route, enum, env var, or change a core
> flow (order lifecycle, settlement/money model, cashbox invariant, branch
> transfer), **update this file in the same change**. The code is the detail;
> this map is the index. Companion docs:
> [`docs/frontend/`](./frontend/) (API contract + frontend coverage audit),
> [`AI_INTEGRATION_ROADMAP.md`](./AI_INTEGRATION_ROADMAP.md) (future AI/`ai-service` plan — not yet started).

Last structural sync: **2026-10-01** (fix3 launch-day audit remediation — the
"fix3 (2026-10-01)" notes below; journal: [`audit/AUDIT_LOG.md`](./audit/AUDIT_LOG.md)).

---

## 1. System architecture in one screen

- **NestJS monorepo** (`nest-cli.json`): **15 microservices + 1 API Gateway + 1
  shared library** (`libs/common`). Each service is a separate Nest app under
  `apps/<svc>/`; build/run scripts per service in `package.json`.
- **Transport:** RabbitMQ via `@nestjs/microservices`. Communication is
  predominantly **synchronous request/response RPC** (`client.send({cmd}, payload)`
  → `@MessagePattern({cmd})`). A few flows are **event/fire-and-forget**
  (`client.emit` / `@EventPattern`): realtime push, some webhook/notify paths.
  **No general pub/sub event bus.**
- **Database:** a single **PostgreSQL** instance, **schema-per-service** (TypeORM).
  Each service owns its schema (`DB_SCHEMA` env, defaults like `order_schema`).
  Services **never** touch another service's tables — they call its message
  patterns instead.
- **Object storage:** MinIO (S3-compatible) for files, used by `file-service`.
- **Edge:** the gateway sits behind a **Cloudflare Tunnel**; `api.elchipochta.uz`.
- **The frontend only talks to the API Gateway** (HTTP REST). Everything else is
  internal RMQ. See [`docs/frontend/FRONTEND_INTEGRATION_GUIDE.md`](./frontend/FRONTEND_INTEGRATION_GUIDE.md).

```
Browser/Mobile ──HTTP──> API Gateway ──RMQ(cmd)──> [identity, order, catalog,
   ▲  socket.io /realtime    │                       logistics, finance, branch,
   └────────────────────────┘                       investor, integration,
                                                     notification, analytics,
                                                     file, c2c, search, ai,
                                                     dispatch]
                                                          │
                                            Postgres (schema/service) · MinIO · Telegram · providers
```

---

## 2. Service catalog

| Service | DB schema | Owns (entities/tables) | Responsibility |
|---|---|---|---|
| **api-gateway** | — (no DB) | — | HTTP→RMQ proxy, auth guards, RBAC, throttling, Swagger, socket.io, webhooks, excel/printer |
| **identity-service** | `identity_schema` | `user`, `app_settings` | Users of every role, auth (login/refresh/logout/validate), profiles, markets (+telegram token), couriers/managers/registrators/admins/customers |
| **order-service** | `order_schema` | `order`, `order_item`, `order_tracking`, `order_settlement`, `order_custody_event`, `branch` (mirror), `branch_transfer_batch(+item,+history)`, `order_batch_inbox_message`, `order_settings` (intake cutoff / day change), `tezkor_settings` (Elchi Tezkor, BE-01), `city_order` (+`_status_log`, `_photo`, `_call_log`, `_change`, `_request`, `_draft`), `pickup_point` (Elchi Tezkor, BE-02) | The core. Order lifecycle, sell/cancel/return/rollback, per-order FIFO settlement, transfer batches, order analytics source |
| **catalog-service** | `catalog_schema` | `product` (+ Tezkor `mxik_code`/`unit_code`/`vat_rate`/`has_marking`), `warehouses`, `warehouse_stock`, `stock_movements`, `stock_reservations` | Market product catalog + **temporary warehouse module** (hY7uacJu: regional-branch stock, stock-in/inventory, order reserve/out/release/return RPCs) |
| **logistics-service** | `logistics_schema` | `region`, `district` (+ `polygon`), `post`, `delivery_tariff`, `delivery_pricing_settings`, `city_tariff_version`, `city_fallback_distance`, `service_area` (Elchi Tezkor, BE-02) | Geo (regions/districts, SATO codes) + **posts** (courier delivery batches): create/send/receive/reassign/cancel/return-requests + **delivery pricing engine** (DAqXPeSy: versioned tariffs, formula settings, `logistics.delivery.quote`) |
| **finance-service** | `finance_schema` | `cashbox`, `cashbox_history`, `shift`, `user_salary`, `operator_earning`, `operator_payment`, `financial_balance_history`, `payment_corrections` (T6), `cashbox_receipts` (T3), `approval_request` (Elchi Tezkor 2-step approval, BE-01) | Cashboxes (main/courier/market/branch), payments, shifts, salaries, operator earnings, company P&L ledger |
| **branch-service** | `branch_schema` | `branch`, `branch_config`, `branch_user` | Branch tree (HQ→regional→pickup), per-branch config (ownership/compensation), branch staff, transfer-batch orchestration, branch analytics/dashboard |
| **investor-service** | `investor_schema` | `investor`, `investment`, `profit_share` | Investor capital, investments, profit-share calculation/payout |
| **integration-service** | `integration_schema` | `external_integration`, `provider_shipment`, `provider_receivable`, `provider_remittance`, `sync_queue`, `sync_history`, `provider_webhook_log`, `carrier_accounts`, `carrier_request_logs`, `partners` (+`partner_*_refs`, `partner_webhook_outbox`), `inbound_deal_refs`, `crm_deal_events` | External providers (cargo/marketplace): credentials (AES-encrypted), sync queue, dispatch shipments, COD receivables/remittances, inbound HMAC webhooks; Carrier API keys (external carrier = one courier); CRM connectors (amoCRM / Bitrix24) |
| **notification-service** | `notification_schema` | `telegram_market`, `notification` | Per-user in-app notification inbox (dispatch/list/read/unread) + realtime socket.io push + Telegram group notifications (configs, connect-by-token, send) |
| **analytics-service** | — (no DB; aggregator) | — | Dashboards, KPI, revenue, reports — **reads other services** (order/finance/branch/identity) via RMQ; stores nothing |
| **file-service** | `file_schema` (bookkeeping only; objects in MinIO) | `file_objects`, `file_uploads`, `video_transcodes` | Upload/download (signed URLs), chunked upload of large proofs, background video compression (ffmpeg), PDF & QR generation in MinIO, per-object ownership registry (dgvwZasd B) |
| **c2c-service** | `c2c_schema` | `listing`, `c2c_order`, `review`, `dispute` | Consumer-to-consumer marketplace (listings/orders/reviews/disputes). **Not yet exposed via gateway** — no c2c gateway controller |
| **search-service** | `search_schema` | `search_document` | Global search index (upsert/remove/query); other services push index updates |
| **dispatch-service** | `dispatch_schema` | `courier_state`, `courier_shift`, `courier_shift_break`, `courier_location` (daily range partitions), `dispatch_settings`, `dispatch_job`, `dispatch_offer`, `service_switch`, `fraud_signal`, `idempotency_keys`, `outbox_events`, `dispatch_runtime` | **Elchi Tezkor** same-city dispatching. BE-03 PR-A: courier work state, shift preflight/start/end, breaks, GPS ingest, pause switches. BE-03 PR-B: dispatch jobs, courier selection (J-01 tick), offers, assignment (T-04/T-05), escalation (T-03), dispatcher manual assign; `outbox_events` → ORDER / GATEWAY. BE-03 PR-C: background jobs J-02/J-06/J-07/J-08 (advisory-lock single runner), `dispatch_runtime`, manual mode (DP-09). Port 3025, queue `dispatch_queue` |

> Message-pattern naming convention: `{service}.{resource}.{action}` (e.g.
> `order.sell`, `finance.cashbox.payment_courier`, `branch.transfer_batches.create`).
> Health checks: `{service}.health`. A pattern listed under a service that is
> NOT its own prefix means that service **calls** another (cross-service RPC).

---

## 3. Per-service detail

### identity-service (`identity_schema`)
- **Entity:** `user` (all roles in one table; `Roles` enum, `Status`).
- **Elchi Tezkor roles (BE-01, migration 1716000000305):** `Roles` +
  `dispatcher`, `senior_dispatcher`, `finance`, `support`, `branch_cashier`,
  `branch_head` (DB `admins_role_enum` too). Role catalog
  (`roles/role-catalog.ts`): all `staff`, no create endpoint;
  dispatcher/senior_dispatcher/finance/support are `changeable` (admin creates a
  staff user, superadmin switches it via `PATCH /users/:id/role`);
  branch_cashier/branch_head are NOT (bound to a branch in a later epic). They
  get NO existing endpoint — only `/tezkor/*` (see «Elchi Tezkor» below).
  `admins` + `legal_form` varchar(16) NULL (CHECK `yatt`/`legal`/`individual`)
  and `inn` varchar(9) NULL (CHECK 9 digits) — columns only, not mapped in the
  `user` entity yet (market onboarding epic).
- **Contacts (T7 QPq2C1co, 2026-10-30, migration 1716000000185):**
  `admins.market_responsible_id` (MARKET only; NULL = default) + table
  `app_settings` (`key` UNIQUE, `value` jsonb, `updated_by`; keys
  `contacts.support_phones` 0–2, `contacts.default_market_responsible_id`).
  `contacts/contacts.service.ts` (`identity.contacts.*`, names in
  `libs/common/src/contacts/contacts.ts`): settings + responsible bulk/single
  (SA/admin only, codes `SUPPORT_PHONES_INVALID` / `RESPONSIBLE_ROLE_INVALID` /
  `RESPONSIBLE_INACTIVE` / `NOT_A_MARKET`), market responsible resolver
  (active assigned → active default → none; responsible roles SA/admin/
  registrator/logist), `identity.contacts.for_user` (`GET /users/me/contacts`)
  and `identity.contacts.problem` (order region → `regions.logist_id` active
  logist, else support phones; one logistics RPC + one IN query). Deleting a
  responsible or changing its role to a non-responsible one resets its markets
  and the default in the SAME transaction (`saveWithResponsibleRelease`).
  Gateway: `contacts-gateway.controller.ts`, `contacts/problem-contacts.service.ts`
  (`problem_contacts` on order responses, incl. `GET /transfer-batches/:id`,
  `/remaining` and the short post-scan `orders[]`, before the role projection, 60 s
  cache) and `auth/order-contact-projection.ts` (market/operator phones hidden
  from MANAGER/BRANCH/COURIER unless SA/admin/registrator/logist; applied inside
  `projectOrderPayloadForRoles` + market lists). Printer «Muammo bo'lsa» —
  only `problem_contacts`, row omitted when empty.
  **Market «Qo'shimcha raqam» (2026-11-12, migration 1716000000220):**
  `admins.problem_phone_enabled` (default false) + `problem_phone`
  (`+998XXXXXXXXX`), set only by SA/admin via `PATCH /admin/markets/:id`
  (identity `resolveMarketProblemPhone`: enabling needs a phone → 400; market
  itself → 403; turning off keeps the phone). `identity.contacts.problem`
  takes `market_ids` and returns `markets: {id: [{source:'market'}] | []}`;
  the gateway asks for row `market_id`s in the same RPC (cache key `m:<id>`,
  cleared by `forgetMarket` on that PATCH) and, when the market's list is
  non-empty, uses it INSTEAD of the region logist/support phones. Print rows
  (`order.print.find`) and the short post-scan `orders[]` carry `market_id`.
- **Auth:** `identity.login` / `identity.refresh` / `identity.logout` /
  `identity.validate` / `identity.user.profile`. Issues access+refresh JWT
  (gateway sets refresh as httpOnly cookie).
- **Sessions (Elchi Pochta #3, 2026-10-21):** one `user_sessions` row per
  login — per DEVICE since 2026-10-23, see below (sha256 of the refresh JWT, device/IP from the gateway audit context,
  `created_at` / `last_seen_at` / `expires_at` / `revoked_at`). A new login
  does not log other devices out; `identity.logout` revokes only the session
  from the access token `sid` / refresh cookie; `identity.auth.sessions`
  (`GET /auth/sessions`) lists the caller's own active sessions. Password /
  phone / role change, blocking and deletion revoke ALL sessions atomically
  via `admins.session_epoch` (+ a password-hash fingerprint per session);
  since 2026-10-23 a SELF password change keeps the current session (see
  «Password change» below).
  Pre-deploy tokens (`admins.refresh_token`) get their row on first refresh;
  that column is still written on login for rollback only. Hourly cleanup:
  epoch-reset open rows (expired ones too) → `security_reset`, rows 90 days
  past expiry deleted (`SESSION_RETENTION_DAYS`, was 30).
  Tokens: access 1h, refresh 1d, refresh not rotated and not sliding.
  **One session per device (2026-10-23, migration 1716000000140):** a login
  carrying a valid `X-Device-Id` (16–128 `[A-Za-z0-9._:-]`, else stored as
  `null`) reuses the user's NOT-closed row for that device (`revoked_at IS
  NULL` and `epoch` current; expired and password-fingerprint-stale rows
  ARE reused): same `id`/`sid` and `created_at` (first login), new hash /
  `expires_at` / epoch / fingerprint / method / `last_login_at` /
  `last_seen_at` / device name / UA / IP. Closed rows (logout,
  `revoked_by_owner`, `security_reset`, `merged`) are never reused — so the
  gateway revoked-sid cache stays valid; an epoch-stale open row is first
  closed as `security_reset`, then a new row is inserted. No device id → a
  new row per login (old behaviour). Partial UNIQUE
  `UQ_USER_SESSIONS_USER_DEVICE_OPEN (user_id, device_id) WHERE revoked_at
  IS NULL AND device_id IS NOT NULL`; a concurrent same-device login hits
  23505 and retries into an UPDATE (≤3 attempts) → exactly one open row;
  `adoptLegacy` on 23505 returns the same-hash row, else the device's open
  row. The migration added `last_login_at` (NOT NULL, backfilled from
  `created_at`, no default) and closed duplicate open rows per device as
  `merged` (most recently seen kept) before building the index; a BEFORE
  INSERT trigger `TRG_USER_SESSIONS_LEGACY_INSERT` fires only for INSERTs
  without `last_login_at` (pre-140 code during the deploy build / rollback
  window): fills it from `created_at` and closes the device's previous open
  row as `merged` instead of failing with 23505 (droppable later).
  `identity.auth.sessions` returns open rows (epoch current, `expires_at`
  within 90 days) with `status` `active` (not expired AND fingerprint
  matches) / `expired`, `first_logged_in_at` (= `created_at`) and
  `logged_in_at` (= `last_login_at`); order current → active → expired (each
  by `last_seen_at` desc), ≤50; `active_count` counts ACTIVE only. Revoke
  one / revoke-others also close expired-but-open rows (unchanged SQL:
  `revoked_at IS NULL`). Gateway `normalizeDeviceName` cleans
  `X-Device-Name` (invisible/bidi removed, controls → space, ≤128) with the
  UA-derived fallback.
  **Owner revoke (2026-10-22):** `identity.auth.sessions.revoke`
  (`DELETE /auth/sessions/:id`) closes ONE of the caller's own open
  sessions (not the current one → 400; foreign/unknown/closed → 404);
  `identity.auth.sessions.revoke_others` (`POST /auth/sessions/revoke-others`)
  closes every own open session except the current `sid` (one
  `UPDATE … RETURNING`; no `sid` → 400). Reason `revoked_by_owner`; the
  legacy `admins.refresh_token` is cleared when it would resurrect a closed
  device. A closed session's token cannot revoke the owner's others (401).
  Immediate cut-off: the gateway `JwtStrategy` asks
  `identity.auth.session_state` (`{active}` = own row, `revoked_at IS NULL`,
  one PK lookup) for every token WITH `sid` through
  `SessionRevocationService` — in-memory cache (open 30 s, revoked
  ACCESS_TOKEN_TIME, ≤10k entries), 1.5 s timeout, FAIL OPEN on identity
  errors (warn once/min, 5 s). Revoke endpoints and logout mark the returned
  `session_ids` locally at once (another gateway instance: ≤30 s). Tokens
  without `sid` (Telegram Mini App, bot actor) are not checked; epoch /
  password-fingerprint / expiry stay refresh-time checks (the hourly
  cleanup stamps epoch-reset rows, after which they are cut off too).
  **Socket kick (2026-10-24):** the realtime gateway applies the same check.
  A socket whose token has a `sid` first joins `session:<sid>`, then asks
  `SessionRevocationService.isRevoked` (cache / `session_state`, fail open);
  closed → `error { message: 'Session revoked', code: 'SESSION_REVOKED' }` +
  `disconnect(true)` before it joins `user:`/`role:` (a kick that lands during
  the check reaches it through the session room; a stale `active` reply loses
  to a concurrent mark). `connected` carries `session_id`. Every place the
  gateway learns closed ids goes through ONE helper,
  `SessionRevocationService.kickSessions(ids, reason)`: marks them revoked
  (UUIDs only, lower-cased, deduped) and notifies listeners — `RealtimeGateway`
  emits `auth:session_revoked { session_id, reason }` to each `session:<sid>`
  room and `SESSION_KICK_DISCONNECT_DELAY_MS` (250 ms) later calls
  `in(rooms).disconnectSockets(true)` (event first, then the socket.io
  DISCONNECT packet → client reason `io server disconnect`, no auto-reconnect).
  Callers / reasons: revoke one + revoke-others → `revoked_by_owner`; logout →
  `logout` (the current session's other tabs); `PATCH /auth/my-profile` /
  `PATCH /users/:id` with a password (`applyRevokedSessionIds`) →
  `password_changed`; identity's `{cmd:'auth.sessions.kick'}` event on the
  gateway queue (`RealtimeController.sessionsKick`, ≤1000 ids, unknown reason →
  `security_reset`) → `security_reset`. Identity publishes that event
  (`SessionKickPublisher`, `GATEWAY` client, needs `RABBITMQ_GATEWAY_QUEUE`,
  fire-and-forget, 2 s timeout, chunks of 500) only for closures outside the
  gateway request path: hourly `cleanup` (`UPDATE … RETURNING s."id"`),
  refresh-time `revokeOwn(…, 'security_reset')` and the stale-epoch device row
  closed on re-login. An epoch bump alone (role/phone change, block, delete)
  still does not close rows — those sockets are kicked when the refresh or the
  hourly cleanup stamps them (HTTP keeps the same ≤1 h window).
  Multi-instance: the gateway queue is a competing-consumer queue and there is
  no socket.io adapter, so a kick only reaches sockets on the instance that
  handled it (today: one instance); other instances reject reconnects and cut
  HTTP within 30 s.
  **48-hour lock (2026-10-23):** revoke one / revoke-others load the
  caller's open session (`AuthSessionService.findOpen` → `created_at` = first
  login on that device, kept when the device re-logs in) and refuse with 403
  `{ statusCode, message, code: 'SESSION_TOO_NEW', available_at }` while
  `now < created_at + SESSION_REVOKE_LOCK_HOURS` (identity env, default 48,
  `0` = off; `sessionRevokeLock` in `session-security.ts`, boundary
  inclusive at exactly 48:00). Applies to every role and to older AND newer
  targets; an old session may close a new one; logout is not restricted. With
  the lock on, a sid-less token gets 400 on DELETE too. `identity.auth.sessions`
  adds `can_revoke_others` / `revoke_available_at` (from the current row's
  `first_logged_in_at`; no current row → false / null). The gateway error
  envelope passes `code` plus that code's fields only for codes listed in
  `libs/common/src/filters/public-error-fields.ts` (`PUBLIC_ERROR_CODES`).
  **Password change (2026-10-23):** `identity.user.update` with `password`
  (`PATCH /auth/my-profile`, `PATCH /users/:id`; gateway passes the JWT `sid`
  as `current_session_id`). Self change from a sid session with no other
  security event in the request → epoch NOT bumped, legacy `refresh_token`
  cleared, `AuthSessionService.afterPasswordChange` rebinds the current row's
  `password_fp` to the new hash (refresh keeps working) and revokes every
  other open row as `password_changed` (`revokeOwnExcept`). Otherwise (admin /
  manager reset, sid-less token, phone change in the same request, current row
  closed or epoch-stale) → `invalidateAllSessions` in the same save + every
  open row revoked as `password_changed` (`revokeAllOpen`, `UPDATE …
  RETURNING`). `identity.market.update` with a password → all. Not subject to
  the 48 h lock. Reply adds `sessions_revoked` and internal
  `revoked_session_ids`, which the gateway marks in `SessionRevocationService`
  and strips (`applyRevokedSessionIds`). Activity log: `logout`, entity
  `Auth`/user id, metadata `{ scope: 'password_change', by: 'self'|'admin',
  kept_current, sessions_revoked, session_ids }`. If revoking fails after the
  save the password stays changed (warn): stale rows are still refused at
  refresh by the fingerprint. No OTP / forgot-password reset exists (OTP
  purposes: `login`, `phone_verify`).
  **Temporary password + SMS (aidsxJ2H, 2026-10-30):** `POST /admins`,
  `/registrators`, `/logists`, `/couriers`, `/managers`, `/markets` take
  `password_mode: generate_sms (default) | manual` and
  `must_change_password` (`temp-password/create-password.ts`). No mode +
  `password` → `manual` (legacy form). `generate_sms`: 12-char
  `generateTempPassword` (`libs/common/src/security/temp-password.ts`), hash
  only, SMS after the create saga, `must_change_password` and
  `admins.password_change_forced` both true; reply adds `password_mode` and
  `password_sms` (`pending|sent|delivered|failed` + `failure_reason`,
  `failure_message`), never the password. SMS failure never fails creation.
  `TempPasswordService` keeps `user_password_sms` (no secret: who, when,
  status, `client_message_id`), sends via `notification.sms.send_temp_password`
  with no RMQ retry, and reads live status via `notification.sms.delivery_status`.
  In `sms_outbox` the password lives in `text` only until the provider accepts
  or the row is terminal, then `text` becomes `redacted_text` (added by
  migration 195); `last_error`, `last_response` and the scheduler log are
  scrubbed with `scrubSmsSecret`. Template `user.temp_password` (class
  `security`, OTP quota) needs provider approval.
  `POST /users/:id/password/resend-sms`: SA; admin except admin/SA; manager — a
  courier or registrator CURRENTLY in his branch (KQINMdeQ, same rule as edit;
  was: own `created_by` courier); 60 s cooldown and 5/Tashkent day under a per-user
  advisory xact lock (429 `PASSWORD_SMS_COOLDOWN` / `PASSWORD_SMS_DAILY_LIMIT`).
  The hash is swapped and all sessions revoked only AFTER the SMS is queued; a
  queue failure leaves password and sessions untouched. `GET
  /users/:id/password/sms-status` is the live status. `pwd_forced` JWT claim
  (from `password_change_forced`) makes `PasswordChangeGuard` return 403
  `PASSWORD_CHANGE_REQUIRED` regardless of `PASSWORD_CHANGE_GATE` (which still
  governs NDmZMzCP's weak-password `pwd_change`). Self password change:
  `old_password`, when sent, is always verified (400 `OLD_PASSWORD_INVALID`);
  when absent, `PASSWORD_CHANGE_REQUIRE_OLD=on` gives 400
  `OLD_PASSWORD_REQUIRED`, default off keeps the current FE working. A
  must-change user cannot reuse the current password; a self change clears both
  flags.
- **Per-role create/list:** `identity.{courier,manager,registrator,market,customer}.*`,
  generic `identity.user.{create,find_all,find_by_id,update,delete,status}`.
  YEThmZBn (2026-10-23): `find_by_id` with `include_branch: true` (only the
  gateway's `GET /users/:id` sends it) attaches `branch: { id, name } | null`
  via `branch.user.find_by_user` (self requester) for courier / manager /
  registrator / branch; internal callers (finance, order, branch…) get the old
  shape and no branch call. `identity.user.update` accepts `district_id`
  (null clears; else `logistics.district.find_by_id` must find it and its
  `region_id` must equal the user's, if the user has one; 404 → 400, other
  errors → 503); region is not changed there. `GET /users` (gateway only)
  adds the same `branch` to every row with ONE `branch.user.find_by_user_ids`
  call per page (`{ user_ids, requester }` → `[{ user_id, branch: { id, name }
  | null }]` for every requested id; one SQL: `DISTINCT ON (user_id)` latest
  active `branch_users` row LEFT JOIN live `branches`, `user_id = ANY(...)`;
  superadmin / admin / manager only, ≤500 ids). Branch-service down / 3 s
  timeout → `branch: null`, list still 200; `identity.user.find_all` itself is
  unchanged. Manager scope (2CBnPAeg, strict since 2026-11-04): the gateway
  sends `query.branch_scope.user_ids` = the manager's branch `branch_users`
  ids and `findAllAdmins` adds `admin.id IN (...)` (empty → `1 = 0`) to the
  base query, so list, `total`, `totalUsers` and `countsByRole` only cover
  branch members (no admins, logists or other branches' staff); an
  unassigned manager gets an empty page (no HQ fallback). SA/ADMIN: no scope.
  Since 2026-11-12 the scope also carries `market_owner_id` (the manager's
  numeric id) and the condition is `(admin.id IN (...) OR (admin.role =
  'market' AND admin.created_by = :owner))` — a manager sees the markets he
  created (list, `?role=market` tab, counts) and `GET /users/:id` opens such
  a market without the branch-member check (`isManagerOwnMarket`, one extra
  `identity.user.find_by_id`; lookup error → old check, fail-closed;
  view only — `can_manage: false`). KQINMdeQ (2026-11-17): `GET /users/:id`
  for a manager no longer requires a REGIONAL/HYBRID branch — any branch type,
  target must be an active member of his branch (other managers included,
  read-only); `resolveManagerBranchMembers` errors → 403. Other people's markets stay hidden. `POST
  /markets` by a manager: PICKUP («Qabul punkti») or HYBRID («Aralash»)
  branch only (was HYBRID only), others / unassigned → 403; `created_by` =
  the manager.
  `GET /couriers`: non-SA/ADMIN, non-logist requesters always get their own
  branch's couriers (client `branch_id` ignored); unassigned → empty page.
  Manager mutations (`PATCH /users/:id`, `POST /users/:id/password/resend-sms`,
  `GET /users/:id/password/sms-status`) — KQINMdeQ (2026-11-17), the CURRENT
  branch decides, `created_by` neither grants nor limits: the gateway
  (`assertManagerTargetInOwnBranch` → `resolveManagerBranchMembers`, read per
  request) requires the target to be an active `branch_users` member of the
  manager's branch whose branch role is not MANAGER (self is exempt;
  unassigned manager or branch-service error → 403, identity not called);
  identity re-checks (`assertManagerCanManageTarget`: target role courier /
  registrator, `branch.user.find_by_user_ids` for [manager, target], both
  branch ids equal; RPC error / null → 403). Child branches are not included.
  `GET /users/:id` and every `GET /users` row carry `can_manage: boolean`
  (gateway `computeCanManage`: SA — all; admin — self and non-admin/SA;
  manager — self and courier/registrator members of his branch).
  The manager's own cashbox (`GET /finance/cashbox/user/:id`) no longer adds
  the unscoped `meta.couriers`.
- **Market specifics:** telegram token (`market.find_by_tg_token`, `rotate_tg_token`),
  `expense_proof_conditions`. Creating a user also creates its cashbox
  (`finance.cashbox.create`) and may assign to a branch (`branch.user.assign`),
  and indexes to search.
- **fix3 (2026-10-01):** `market_tg_token` (format `group_token-<32 hex>`) is
  returned only by `identity.user.find_by_id` with `include_tg_token` (the
  gateway sets it for SUPERADMIN/ADMIN only) and only on market rows — the
  admin hands it to the market for the Telegram group bind. `rotate_tg_token`
  now has **no caller** (a group bind no longer rotates). Refresh: a validly
  signed but unknown token → 401 without touching other sessions (since
  Elchi Pochta #3 every login has its own session, see above); a password or
  login-phone change revokes all of the account's sessions (a self password
  change from a sid session keeps that one — 2026-10-23, see above).
  Admins may edit their own name/phone/password (`PATCH /auth/my-profile`).
  Deleting a manager/registrator also removes the active `branch_users` row
  (`branch.user.remove`, best-effort, warn log). User-create saga: a failed
  branch assign / cashbox create compensates (unassign + soft-delete) instead
  of leaving an orphan user.
- **Market operators (`identity.market_operator.*`, MARKET only, own operator
  else 404):** `create`, `find_by_market`, `delete`, `update_commission`,
  `update_warehouse_access`, `set_status` (mFkrqvMi, `PATCH
  /market-operators/:id/status {status: active|inactive}`): `inactive` →
  `invalidateAllSessions` (same save), `active` → the market itself must be
  ACTIVE (else 403); orders / commission / earnings untouched; activity log
  `status_change` (actor = market, `metadata.reason =
  market_operator_status`); unchanged status → 200 without a log. `create`
  takes an optional `commission_type` + `commission_value` (B3ZtzCCx; both
  or neither, same bounds as `update_commission` via shared
  `parseMarketOperatorCommission` / `assertMarketOperatorCommissionBounds`),
  saved in the same INSERT. Exception — `selectable` (`{ market_id,
  operator_id? }` → `{ items: [{ id, name }] }`, active non-deleted
  operators of that market, name-sorted case-insensitive, cap 500, no
  requester): the order-form «Operator» pick list. Scope is resolved in the
  gateway (`GET /market-operators/selectable`: SA/ADMIN/REGISTRATOR/MANAGER/
  BRANCH — `market_id` required; MARKET — own; MARKET_OPERATOR — its
  `user.market_id`, shared helper `auth/market-operator-market.ts`); with
  `operator_id` it returns only that row — `POST /orders` validates the chosen
  operator through the same query.

### order-service (`order_schema`) — the core
- **Entities:** `order` (key cols incl. `status` (`Order_status`), `total_price`;
  money cols `total_price`/`market_tariff`/`courier_tariff`/`courier_share`/`branch_share`
  are `numeric(14,2)` — audit 2026-06-07, was float),
  `order_item`, `order_tracking` (history timeline), `order_settlement` (per-order
  FIFO chain state, `SettlementStatus`), `order_custody_event`, a local `branch`
  mirror, `branch_transfer_batch` + `_item` + `_history`, `order_batch_inbox_message`.
- **Lifecycle patterns:** `order.create`, `order.receive`, `order.external.create`/
  `receive_external`, `order.sell`, `order.partly_sell`, `order.cancel`,
  `order.could_not_deliver`, `order.initiate_return`, `order.mark_returned_to_market`,
  `order.rollback_waiting`, `order.update`/`update_full`/`update_normalized`,
  `order.update_from_api`, `order.delete`. Reads: `find_all(_enriched)`, `find_by_id(_enriched)`,
  `find_by_qr(_enriched)`, `find_new_by_market`, `find_new_markets`, `tracking`,
  `custody_history`, `print.find`.
- **Integratsiyalar sahifalari uchun yengil o'qishlar (2026-12-06,
  `src/integration-views/`, faqat o'qish, har biri bitta SQL):**
  `order.external.unsynced_terminal {slug, exclude_ids[], page, limit | all,
  max≤1000}` — sayt buyurtmalari (`operator = external_<slug>`, `source =
  external`, `external_id` bor) yakuniy holatda (sold/paid/partly_paid →
  `action: sold`; cancelled/cancelled (sent)/returned_to_market/closed →
  `canceled`), `exclude_ids` (navbat yozuvi borlar) chiqarilgan;
  `order.external.orders {slug, page, limit, today}` — saytdan olinganlar
  (bugun — `startOfBusinessDay`); `order.courier.assigned_open_ids
  {courier_id, assigned_since, limit≤500}` — `courier_id` = X, `on the road`,
  `assigned_at ≥ since`; `order.courier.held_summary {courier_id}` —
  `holder_type=COURIER`, `holder_courier_id` = X: `active` (on the road /
  waiting / waiting_customer), `cancelled_held`, `total`, `active_amount`
  (faollar `total_price` yig'indisi); `order.market.flow_counts {market_ids}`
  — `source = external` market bo'yicha `today`, `in_transit` (received / on
  the road / waiting / waiting_customer), `awaiting_intake` (created / new).
  - **Sm3LZ6EN (2026-10-30) — incoming bags:** `order.external.find_all` adds
    `meta.batches` (`lookup/external-batch-counts.ts`): one `GROUP BY
    external_batch_token` over whole bags seen on the page — not cut by
    page/status/date, same market + branch scope as the list.
    `received_count` = past `created`/`new`, except `cancelled` with no post
    (partner cancelled before intake); `pending_count` = `new`; arrived =
    received + pending vs. the partner's `external_batch_size`. The same counts
    answer `order.receive_by_scan` (`batch`/`batches`, after intake, failure
    swallowed — parcels are already received) and
    `order.find_batch_by_external_token` (`batch`; `market_id` also limits
    `members`, so a market gets 404 on a foreign bag).
  - **fix3 (2026-10-01):** `order.update_from_api` `{id, dto, requester}` is the
    **only** target of the gateway's HTTP `PATCH /orders/:id` and `/:id/full`
    → `updateFromApi` (API field/role/branch rules, §5.1; a call without a
    requester → 403). `order.update` / `update_full` / `update_normalized`
    stay plain `updateFull` — trusted internal writes (branch dispatch,
    logistics post/return flows, finance's requester-less PAID/PARTLY_PAID
    sync); never put API rules there. `order.external.create` now receives and
    uses `requester`; `order.create` accepts `paid_online_amount` (partner
    prepaid, §5.2). `order.find_by_id(_enriched)` returns the **raw** order row
    (no `{data}` wrapper) — gateway scope checks unwrap it.
- **Settlement:** `order.settlement.courier_to_branch` / `branch_to_hq` /
  `hq_to_market` (legacy lump-sum paths — answer 410 since Faza 2b; cash moves
  only via the finance payment endpoints) / `find_by_order`;
  `order.settlement.advance` (per-order FIFO advance enqueued by finance's
  outbox). (See §5.2.)
  - **T6 (2026-10-30):** `order.settlement.retreat` `{level: courier_to_branch |
    hq_to_market, match_value, amount, request_id}` (finance outbox, persistent,
    `runIdempotent` + `reclaimFailed`, applied marker
    `order.settlement.retreat.applied:<sha256>`): takes min(carry, X), then
    reopens the newest rows not yet past the next hop of the ORIGINAL
    receiver (`receiver_cashbox_type`/`receiver_branch_id`: branch →
    COURIER_SETTLED of that branch, main → BRANCH_SETTLED with NULL branch →
    PENDING; MARKET_SETTLED → BRANCH_SETTLED; click_to_market enqueues
    `hq_to_market` first). Rows are locked FOR UPDATE in createdAt order and
    `runFifoSettlement` now locks its candidates too (no lost update),
    excess → carry, shortfall → NEGATIVE carry. `runFifoSettlement` no longer
    clamps a negative carry (the next payment closes it first); summaries and
    `courier_scope.carry_amount` are signed. `order.payment_reversal.apply`
    `{order_id, paid_amount, status}` uses `ORDER_PAYMENT_REVERSAL_EXTRA_
    TRANSITIONS` (PAID → PARTLY_PAID|SOLD, PARTLY_PAID → SOLD) — only there.
  - **fix3 (2026-10-01):** `order.settlement.advance` runs with
    `reclaimFailed: true` and writes an "applied" marker
    (`order.settlement.advance.applied:<sha256(token)>` in `idempotency_keys`)
    inside the FIFO transaction, so a retried/reclaimed message never applies
    a payment twice (M8). New `order.settlement.close_zero_courier_rows`
    `{courier_id, requester}` (C8): closes a courier's PENDING
    `courier_to_branch` rows only when their sum is exactly 0 tiyin **and** the
    carry is 0 — one transaction under the carry lock, all-or-nothing; reply
    `{courier_id, closed_count, closed_order_ids, skipped_reason}`; no money
    moves. branch-service calls it best-effort before a courier transfer /
    branch removal.
- **Transfer batches (also mirrored in branch-service):**
  `order.transfer_batch.{create,create_return,send,receive,receive_orders,cancel,cancel_many,find_*,history.add}`,
  `order.bulk_assign_batch`, `order.bulk_remove_from_batch`.
- **Analytics source:** `order.analytics.*` (overview, revenue, courier/market
  stats, top couriers/markets/operators) — consumed by analytics-service.
- **Warehouse fulfillment (6kHnNH9j, 2026-10-25, migration `1716000000153`)** —
  `src/warehouse/order-warehouse.service.ts` (`OrderWarehouseService`); the
  lifecycle only has call sites. `orders.fulfillment_source` varchar(16)
  `HQ | WAREHOUSE` (default `HQ`, CHECK) + `warehouse_id` bigint (CHECK
  `WAREHOUSE ⇔ warehouse_id`, partial index); old orders HQ.
  - Create: `order.create` `dto.fulfillment` (`auto | hq`; ABSENT → HQ, so
    bot / partner / import / partly-sell children stay HQ; the gateway sends
    `auto` by default for `POST /orders` and ai-confirm, `hq` for the bot).
    `planCreate`: `auto` + creator SA/ADMIN/REGISTRATOR/MARKET/MARKET_OPERATOR
    + every item a catalog `product_id` + district (else region) + no explicit
    placement (courier/post/batch/non-NEW status/external/parent) →
    `catalog.warehouse.resolve_source` (3 s; error → HQ). WAREHOUSE plan →
    `create()` → `createOnce(plan)`: order inserted `RECEIVED`,
    `branch_id = home_branch_id = holder_branch_id = warehouse branch`
    (holder BRANCH, no post, no HQ intake), then — inside the same tx —
    `reserveForNewOrder`: a separately committed GUARD outbox event
    (`catalog.warehouse.release`, scheduled +10 min, note
    `order_create_guard`) → `catalog.warehouse.reserve` (order id = key) →
    guard deleted in the order tx. Reserve fails (4xx: guard marked
    published; timeout/5xx: guard kept) → `WarehouseReserveFallback` → tx
    rolled back → `createOnce(null)` = the WHOLE order at HQ (new id). The
    guard frees an orphan reservation after a lost reply / commit failure /
    crash (release without reservation is a no-op).
  - Transitions (`updateFull` → `writeOrderChanges` → `onOrderWritten`, same
    tx, transactional outbox, target CATALOG): custody → COURIER (first time
    or again) → `catalog.warehouse.out` (`lenient`; parent orders only);
    `cancelled (sent)` → `cancelled` with holder BRANCH = `home_branch_id`
    (the courier's canceled post received at the warehouse branch) →
    `catalog.warehouse.return` (partly-sell child: parent's order id, the
    child's items, key `child-order-<id>`) and the order is CLOSED in the same
    tx: `returned_to_market`, holder MARKET, tracking action
    `warehouse_returned` + custody event (no HQ return flow, no market
    handover). A cancelled parcel received by another branch / HQ → no return
    (stock stays OUT). `remove()` (SA, RECEIVED) → `catalog.warehouse.release`
    (`lenient`). Partly-sell children inherit `fulfillment_source` /
    `warehouse_id`. Outbox option `persistentPatterns` += `catalog.warehouse.*`
    (never poisoned); catalog `out`/`release` with `lenient: true` answer
    no-op instead of 409 (out after release / release after out), so a
    reordered retry (return delivered before out) converges to the same stock.
  - Reads: `findAll` filter `fulfillment_source` (HQ | WAREHOUSE, else 400);
    `enrichOrders` adds `warehouse: { id, name, branch_id } | null`
    (`catalog.warehouse.find_by_ids`; catalog down → `{ id, name: null,
    branch_id: null }`).
- **«Kun tartibi»: yaratish / qabul chegaralari + kun almashish soati
  (2026-11-09 / 2026-11-11, migration `1716000000213`, Trello #756)** —
  `intake/order-intake.service.ts` (`OrderIntakeService`), pure rules in
  `libs/common/src/order/order-intake.ts`. Table `order_schema.order_settings`
  (key/value jsonb, `finance_settings` shape): `intake.day_change_time`
  `{time:'HH:MM'}` (none → `00:00`), `intake.cutoff` and
  `intake.receive_cutoff` `{cutoff_time}`. Both cutoffs are PERMANENT — they
  repeat every work day until SA changes / clears them (owner 2026-11-11; the
  2026-11-09 `{window_start, date, cutoff_time}` shape is read as permanent).
  Work day = Tashkent `day_change_time` → next `day_change_time` (24 h; `date`
  = calendar day of start + 12 h); a cutoff closes at its first occurrence in
  the window and reopens at the next day change. RPCs: `order.intake.state`
  (also `receive_cutoff_time` (key always present), `receive_is_open`,
  `receive_closes_at`, `receive_reopens_at`), `order.intake.update` (SUPERADMIN
  only, several fields at once, all validated before the tx, under
  `pg_advisory_xact_lock`; unchanged values are not written / logged; audit
  verbs `order.intake_cutoff_changed`, `order.receive_cutoff_changed`,
  `order.day_change_time_changed`). Gates (controller `guardOrderIntake`):
  create — `order.create`, `order.external.create`, `order.receive_external`
  BEFORE `executeIdempotent` (a rejected partner `request_id` must not be
  cached as `failed`) → 409 `ORDER_INTAKE_CLOSED` + `reopens_at` /
  `cutoff_time`; receive — `order.receive`, `order.receive_by_scan` → 409
  `ORDER_RECEIVE_CLOSED` + `reopens_at` / `receive_cutoff_time` (both in
  `PUBLIC_ERROR_CODES`); settings unreadable (DB error) → both gates FAIL OPEN
  with an error log.
  Gateway `GET|PATCH
  /orders/intake-settings` (before `:id`; GET any role, PATCH
  `@Roles(SUPERADMIN)`); ai-confirm maps the 409 to `intake_closed`. No
  gateway pre-check: a closed-day POST /orders may still upsert the customer
  card by phone (same as any other order.create failure). integration
  `createPartnerShipment` → `requestPartnerOrderCreate` turns the 409 into an
  English 409 (it used to be swallowed into a 502). The day-change hour drives
  ONLY this intake window — reports, per-day posts, shifts and finance days
  stay on Tashkent 00:00.
- **Heavy cross-service caller:** branch, finance, identity, catalog, logistics,
  integration, file. This is where most money/state orchestration lives.

### logistics-service (`logistics_schema`)
- **Entities:** `region`, `district` (with SATO codes), `post`.
- **Posts (courier delivery batches, `Post_status`):** create/send (`post.update`),
  receive (`post.receive`, `receive_order`, `receive_orders`, `receive_scan`),
  reassign, cancel (`post.cancel.create`, `cancel.receive`), check/check_cancel,
  courier-scoped lists (`new`, `on_the_road`, `my_for_courier`, `old_for_courier`,
  `rejected*`), return-requests (`list`/`approve`/`reject`).
- **Order assignment:** `logistics.order.assign_to_courier`, `scan_assign`,
  `post.dispatch_to_courier` / `post.courier_destinations` (NEW HQ post →
  HQ courier, 2026-11-15 — §5.3).
- **Geo:** regions/districts CRUD, SATO match preview/apply, region stats.
- **fix3 (2026-10-01):**
  - **Disabled for launch (CODE-12):** `logistics.post.create`,
    `logistics.post.update` (sendPost) and `logistics.post.reassign` reply
    RpcException **410** without calling the service (methods kept, re-enable =
    restore the handlers); the gateway's `PATCH /post/:id` and
    `PATCH /post/reassign/:id` throw 410 and send no RPC. Posts reach a branch
    via `POST /branches/posts/:postId/dispatch`, an HQ courier straight from a
    NEW HQ post via `POST /branches/posts/:postId/dispatch-to-courier`
    (`logistics.post.dispatch_to_courier`, 2026-11-15 — see §5.3), a courier via
    `POST /orders/assign-to-courier` or a scan.
  - `post.receive` keeps the post SENT while any ON_THE_ROAD order remains and
    adds top-level `failures` / `not_received_order_ids` (LC-11); `post.new`
    adopts only orphan RECEIVED orders in **HQ custody** (LC-03). Open posts
    are reused only within the same Tashkent day (owner decision 2026-11-03,
    per-day cards): HQ→branch SENT transfer posts, courier SENT posts
    (assign/scan-assign), courier CANCELED posts and requeue return posts;
    `findCanceledPostGroup` groups only same-day posts. A courier can flag a
    not-arrived order in his SENT post (`post.return_request.create`,
    `POST /post/:postId/orders/:orderId/return-request`): it stays ON_THE_ROAD
    with `return_requested` (order-service `courier_return_request` locked
    recheck, tracking `courier_return_requested`) and goes to the return-request
    list; approval closes the post. The destination branch MANAGER can do the
    same on a SENT HQ→branch transfer post (courier_id empty/'0', branch scope
    as in `receivePost`; marker `branch_return_request`, tracking
    `branch_return_requested`, activity `source: 'branch_not_arrived'`). Such
    transfer rows (and partial-receive leftovers of a transfer post; not
    initiate-return rows with `return_reason`) are listed, approved and
    rejected only in the HQ scope (`source: 'branch_transfer'` group);
    approval returns them to their pre-dispatch HQ state (RECEIVED, holder HQ,
    in the HQ NEW post of the transfer post's region — the only
    `on the road → received` edge, order-service `return_request_review.source:
    'branch_transfer'`), so `dispatchPostToBranch` can resend them, and closes
    the post. Approve/reject writes are conditional (`return_request_review`,
    locked recheck, stale rows → `skipped_order_ids`), as are `receivePost`
    order writes (`post_receive_guard`), so HQ approval and the branch receive
    cannot overwrite each other. Day reuse: HQ NEW region posts and
    the manager→HQ CANCELED post are unchanged. A partial
    **branch** receipt of a cancelled post sends unreceived parcels back to the
    real sender (LC-06). At **HQ** (owner decision 2026-11-03) unselected
    parcels stay in the same CANCELED post; only `post.cancel.return`
    (`POST /post/cancel/return/:id`, selected `order_ids`) sends them back to
    the sender branch (HQ-courier posts and unknown senders: 400), and the
    post becomes CANCELED_RECEIVED once nothing is pending (counters = HQ
    received). Both HQ actions pass `canceled_post_guard` (order-service 409 if
    the order already left the post); a return writes tracking
    `cancelled_post_returned`; scanner receives write `return_requested:false` (CODE-09);
    `assign_to_courier` refuses NEW external orders and inactive/deleted
    couriers (CODE-11); return-request approve/reject update orders in chunks
    of 5 (CODE-10); `district.update` takes the requester and is SA/ADMIN only
    (LC-08).
  - Courier scan of an order in a branch transfer batch
    (`order.transfer_batch.receive_one_by_scan`): downstream 4xx keep their
    status (CODE-13); a **transit** reply (`reason:'transit'`) → clear 400
    ("boshqa hudud uchun (tranzit) … kuryerga berilmaydi") instead of
    "Boshqa filial buyurtmasi" — the order is not assigned (§5.3).
- **Delivery pricing engine (DAqXPeSy, 2026-10-24, migration 142)** —
  `src/delivery-pricing/` (own controller + service; NOT in the 7k-line
  service). Math is the pure `computeDeliveryQuote` in
  `libs/common/src/pricing/delivery-pricing.ts` (landing `lib/pricing.ts`
  formula 1:1, 13 golden vectors; integer grams / cm³ / tiyin). Data:
  `delivery_tariffs` (versioned by `valid_from`, current = `is_active` and
  `valid_from <= now()`, newest; new price = new row, old rows kept),
  `delivery_pricing_settings` (one active row, PATCH = new version under
  `pg_advisory_xact_lock`), `regions.is_city_zone` (only Toshkent SHAHRI,
  SOATO 1726). Tariff choice: both ends city zone → `city`, else
  `where_deliver`; a district counts by its GEOGRAPHIC `region_id`, not
  `assigned_region`. RPCs: `logistics.delivery.quote` (read-only;
  `items[]` = `product_id` → dims via `catalog.product.find_by_ids`, MARKET
  only own products, or raw dims), `logistics.delivery.tariffs.find_all` /
  `.create` / `.cancel` (B0ILd7YI: only a scheduled version, `valid_from >
  now()` in one UPDATE; row kept with `is_active = false`, `cancelled_at`,
  `cancelled_by` — migration `1716000000235`; repeat → 200
  `already_cancelled`), `logistics.delivery.settings.get` / `.update` (audit
  verbs `logistics.delivery_tariff_created`,
  `logistics.delivery_tariff_cancelled`,
  `logistics.delivery_pricing_settings_updated`). No cache. Pickup fee is
  returned separately and never part of `total`. **Sale wiring (KmWO9gTA)**:
  `logistics.delivery.sale_quote` (internal: order-service and the partner
  tariff; optional `from` = market region, unknown → not city; `product_id`
  items, unknown → unmeasured; returns `extra`, table bases, `min_delivery_price`,
  `extra_cost_limit_amount` — migration `1716000000183`). order-service
  `pricing/sale-pricing.ts` + `domain/order-money.ts`
  `resolveOrderTariffDetailed`: snapshot first; with
  `SALE_PRICING_ENGINE=on` (default `off` = old behaviour byte-for-byte),
  optional canary `SALE_PRICING_ENGINE_MARKET_IDS` and market
  `weight_volume_pricing` (identity, migration `1716000000182`, default
  true) the MARKET leg = standard price (`tariff_home`/`tariff_center`, else
  table base) + weight/volume surcharge, floored at courier + branch share /
  `min_delivery_price`; sell extra-cost limit from table
  `address.base − center.base` / `extra_cost_limit_amount`. Courier tariff
  and rollback (snapshot) untouched. `orders.quoted_market_tariff`
  (migration `1716000000184`) = open-time quote; drift →
  `order.delivery_price_changed` activity log.
  **Partner tariff (6tGZzupr)**: `GET /partner/tariff` (gateway) no longer has
  its own center/home ternary — `market_tariff` comes from
  `resolveOrderTariffDetailed`, moved with `readSalePricingConfig` /
  `isSalePricingEngineActive` to `libs/common/src/pricing/sale-tariff.ts`
  (order-service re-exports them, behaviour unchanged). Same switches as the
  sale: engine off → profile tariff, on → standard + surcharge, floored at
  `min_delivery_price` only (seller share unknown before the sale). The gateway
  calls `logistics.delivery.sale_quote` (not `quote`: `from` must stay optional
  like in the sale) only when measures/`express`/`pickup` are given, the engine
  is active or the profile tariff is NULL/0; `sale_quote` gained raw measure
  items and `express` / `pickup_count` (sale payload unchanged). Response adds
  `estimated`, `tariff_source`, `quote`; a NULL profile → table base, never a
  silent 0 (no quote → 503); an explicit 0 stays 0 (contract, sale charges 0).
  Engine failure → profile tariff, `estimated: true`, `quote: null`.
  External import `delivery_price` is the shop's own price: it only joins
  `total_price`, never `market_tariff` (guard spec).
  Volumetric threshold (AQ9lkgVB, migration `1716000000154`):
  `delivery_pricing_settings.volumetric_from_kg` numeric(10,3) DEFAULT 0 —
  shipment volumetric weight below it is ignored (billable = actual weight),
  ≥ applies as before; quote returns `volumetricFromKg` / `volumetricApplied`.
  catalog-service warehouse «Hisob vazni» (`warehouseChargeableWeight`) stays
  threshold-free on purpose — the threshold is shipment-level (Σ × quantity),
  a per-unit view cannot reflect it.

### finance-service (`finance_schema`)
- **Entities:** `cashbox` (`Cashbox_type`: main/couriers/markets/branch),
  `cashbox_history` (per-cashbox movements, `Source_type`), `shift`,
  `user_salary`, `operator_earning`, `operator_payment`,
  `financial_balance_history` (company P&L ledger, `FinancialSource_type`),
  `pickup_visits` (B824gOu5).
- **Patterns:** cashbox create/find/main/my/all_info/user_by_id, `update_balance`,
  `fill`, `spend`, payments (`payment_courier`, `payment_market`,
  `payment_branch_main`), `financial_balance.{record,history}`, history list,
  shifts (`open`/`close`/`find_all`), salary CRUD, operator earnings/payments/balance.
- **Operator payments (F2qp6FtE, 2026-11-18, migr `1716000000242`):** owner
  decision 2026-11-16 — a market pays its own operators itself; Elchi's MAIN
  cashbox is NOT involved. `OperatorPaymentService`
  (`operator-payment/`, RMQ `finance.operator.market_payment.{record,cancel,list}`,
  `finance.operator.market_balances`) writes `operator_payments` rows only
  (`source = 'market'`, `affects_cashbox = false` — DB CHECK) — no cashbox,
  cashbox_history, P&L ledger, expense or shift effect. Gateway
  `OperatorPaymentGatewayController` (`/finance/operator-payments`, MARKET only,
  market = JWT `sub`, operator must be one of the market's non-deleted
  operators via `identity.market_operator.find_by_market`, else 404):
  `GET balances` (earned / paid / balance per operator), `GET` history,
  `POST` (Idempotency-Key required, UNIQUE `(market_id, idempotency_key)`;
  replay → 200, other payment → 409; `paid_at` Tashkent day, not future;
  overpayment allowed → negative balance), `POST :id/cancel` (reason
  required; row kept with `cancelled_*`; legacy `elchi` row → 409; repeat →
  200). Balance = Σ non-deleted earnings − Σ non-deleted, non-cancelled
  payments (legacy `elchi` payments included). 2026-11-20: `GET balances`
  and `GET` history also include DELETED operators
  (`find_by_market` `query.include_deleted`, internal only; balances keep a
  deleted operator only if it has earnings, payments or in-flight orders,
  `status: deleted`) and add per-operator order counts
  (`orders_total` / `orders_sold` / `orders_pending` from order-service
  `order.operator.order_counts`; null if it does not answer); `GET earnings`
  (`operator_id` required, own operator incl. deleted) lists the earning
  rows behind «Ishlab topdi» via `finance.operator.earning.list`. Recording a
  payment still requires a non-deleted operator.
  Also 2026-11-20 — earning
  backfill (`OperatorEarningBackfillGatewayController`,
  `/finance/operator-payments/missing-earnings`, MARKET only): an operator
  whose commission was unset at sale earned nothing and setting it later
  never re-computed past sales. `GET ?operator_id` previews, `POST
  { operator_id }` records: own non-deleted operator (`identity.user.
  find_by_id` role + market, else 404) → order-service
  `order.operator.sold_orders` (own market, this operator, currently sold,
  ≤ 5000) → finance `finance.operator.earning.backfill` — inserts at the
  CURRENT rate only for orders with NO `operator_earnings` row at all (live
  and rolled-back rows untouched), `ON CONFLICT (order_id) DO NOTHING`,
  `dry_run` for the preview; activity log `reason: backfill`. No cashbox
  effect. The old superadmin cash-out
  (`finance.operator.payment.create`, MAIN cashbox expense + `SALARY` ledger)
  is removed — the RMQ handler answers 410 without writing (deploy window).
  Legacy rows keep their cashbox/ledger rows; migr 242 marks them
  `source = 'elchi'`, `affects_cashbox` from data (cashbox history or
  `operator-payment:<id>` ledger row), `paid_at` = Tashkent date of
  `createdAt`. Activity verbs `finance.operator_payment_recorded` /
  `_cancelled`.
- **Invariant:** the cashbox system enforces a money invariant (checked by
  `scripts/check-cashbox-invariant.ts`, `npm run db:check-cashbox`).
- **Realtime (rWdLuoP3, 2026-10-25):** `FinanceRealtimeService` writes
  `{cmd:'realtime.notify'}` to the outbox (target `GATEWAY`, fire-and-forget)
  INSIDE the business transaction: `finance.shift.closed` /
  `finance.shift.auto_closed` (shift close; MAIN → roles superadmin/admin/
  registrator, BRANCH → `manager` of that branch only, + opener/closer user
  rooms), `finance.shift.account_checked` (kiZgTybn: emitted by
  `ShiftAccountCheckService.applyAiResult` when a card-balance screenshot AI
  result lands; payload `shift_id`, `card_id`, `ai_status`, `checked_at`),
  `finance.cashbox.card_changed` (card create/rename/update/status/
  make-default/transfer/convert → superadmin/admin; Zv3MLn0a: a BRANCH cashbox
  card also → `manager` of that branch, payload `cashbox_type: 'branch'` +
  `branch_id`). Skipped when `RABBITMQ_GATEWAY_QUEUE` is unset. Payloads
  carry ids + times only (no amounts).
- **Cashbox cards / accounts (3PE0B03q base, Zv3MLn0a 2026-10-26):**
  `finance_schema.cashbox_cards` (migr 105 + 161) lives in MAIN **and BRANCH**
  cashboxes; invariant per cashbox `Σ(cards) == cashbox.balance_card` (the
  default «Asosiy karta» balance is derived `balance_card − Σ named`, stored 0).
  Details (migr 161, additive): `kind` (virtual_card|plastic_card|bank_account,
  NULL = legacy), `bank_name`, `card_network`, `last4` (ONLY last 4 digits,
  DB CHECK `^[0-9]{4}$` — full PAN/account numbers are never stored),
  `holder_name`, `note`, `require_photo_on_shift_close`, `ai_check_enabled`
  (CHECK: AI only with photo; writable by SUPERADMIN only — gateway 403 for
  ADMIN + service `allow_shift_settings` flag). `cashbox-card.service.ts`:
  every mutation locks the cashbox row FOR UPDATE first (id-based ops take the
  cashbox from the card), then cards; `applyCashboxCardSelection` binds a
  CLICK leg to a card of the SAME cashbox (MAIN/BRANCH; other cashbox → 403,
  cash/click_to_market → 400, no `card_id` → default card). `card_id` is
  accepted by `fill`/`spend` (SA/admin, MAIN cashbox only — 63HO6cBU),
  `payment_courier` (receiver leg, MAIN only — a BRANCH cashbox is a single
  total, its cards are disabled), `payment_market` (MAIN),
  `payment_branch_main` (`card_id` = MAIN leg; `branch_card_id` ignored).
  `make_default` swaps the default card under the cashbox lock (no money
  moves; old default keeps its derived balance as stored balance; its
  card-less CLICK history rows are stamped with its id so both ledgers stay
  exact). Shift close adds card↔cash conversions of the shift's own cashbox
  (MAIN or BRANCH). Gateway `/finance/cashbox/cards*`: list / movements /
  `:id/ledger` / `:id/ledger/export` (xlsx) — SA/ADMIN (+ optional
  `branch_id`) and MANAGER (always own branch; other branch → 403); create /
  PATCH `:id` (details, also on the default card — only its name is locked) /
  `:id/status` / `:id/make-default` / transfer / convert — SA/ADMIN.
- **Shift close — per-card balance confirmation (kiZgTybn, 2026-10-26):**
  `finance_schema.shift_account_checks` (migr 166; UNIQUE shift_id +
  cashbox_card_id) + `finance_schema.finance_settings` (key/value, SA only).
  Global keys (BE-A, 2026-11-10, migr 215 sets them at deploy): settings are
  resolved PER CASHBOX (`loadSettingsFor`): MAIN — `shift.account_check.enabled`
  (default true → `accounts[]` required for EVERY active card of the MAIN
  shift), branches — `shift.account_check.branch_enabled` (default false →
  accounts optional, legacy flow); `shift.photo.required` (default true,
  master switch AND card `require_photo_on_shift_close`),
  `shift.ai_check.enabled` (default true, master switch AND card
  `ai_check_enabled`). Card flags default true/true for MAIN cards (create
  path + Asosiy karta; migr 215 flips existing MAIN cards) and false/false for
  branch cards; SA can switch a card off. The MAIN Asosiy karta row is created
  if missing by shift settings GET / close / auto-close too (so an empty card
  list never bypasses the MAIN requirement). Rollback hazard: pre-BE-A finance
  code applies `shift.account_check.enabled` globally (branches too); pair a
  code rollback with `migration:revert` of 215 or PATCH
  account_check_enabled=false first. BE-B (2026-11-10, no migration): on an
  AUTO-closed MAIN shift (`close_reason = 'auto'`) SA/ADMIN may upload a card
  photo within 24 h of `closed_at` (`SHIFT_LATE_PHOTO_WINDOW_MS`) via
  `POST /finance/shift/:shift_id/accounts/:card_id/late-photo` →
  `finance.shift.account_check.late_photo` (row FOR UPDATE: entered, difference
  vs the auto-close SNAPSHOT `expected_balance`, confirmed_at/by = uploader,
  new `ai_request_id`, realtime `finance.shift.account_checked` + `late: true`;
  codes `SHIFT_LATE_PHOTO_{MAIN_ONLY,NOT_AUTO_CLOSED,EXPIRED,CARD_NOT_IN_SHIFT}`
  in libs/common), and every report row gets computed `photo_status` /
  `late_upload_deadline` / `late_uploaded` / `can_upload_late` (rules file;
  gateway ANDs the latter with SA/ADMIN). A cashier's pre-close draft photo
  replaced by a late upload is evidence: its file is never deleted
  (`previous_photo_file_key` is returned — and deleted by the gateway — only
  for a superseded LATE upload); old key + AI readings go to the activity-log
  `old_value` (no `ai_raw`), metadata `replaced_photo_key` /
  `kept_pre_close_photo`. The cashier's pre-close draft `comment` never
  satisfies the late "difference ≠ 0 → comment" rule and is replaced (kept in
  `old_value.comment`); only an earlier LATE upload's comment carries over
  when a re-upload omits it. `recordAtAutoClose` also re-snapshots draft rows of
  cards archived mid-shift (expected = the card's stored `balance` at close —
  0 only for a deleted card; `not_required`). Flow: gateway `POST /finance/shift/account-photo`
  (jpeg/png/webp ≤5 MB, magic bytes, `stripImageMetadata` removes EXIF/XMP/
  IPTC/text chunks, file-service folder `shift-check`, private, signed URL
  300 s) → `finance.shift.account_check.attach_photo` (draft row, expected
  balance snapshot, `ai_status` pending/disabled, new `ai_request_id`) → if AI
  on, gateway background task → ai-service `ai.finance.balance_screenshot`
  (feature `finance_balance_screenshot`, area `internal`, counts in
  `AI_DAILY_USD_CAP`, returns only last4) → `finance.shift.account_check.
  ai_result` (stale `ai_request_id` ignored; `ai_status` match = |read −
  system| ≤ 1 so'm AND last4 equal, else mismatch / unreadable / error;
  `ai_entered_ok` = entered vs read) + realtime. `closeShift` waits ≤30 s
  (`SHIFT_CLOSE_AI_WAIT_MS`) for fresh pending rows OUTSIDE the lock, then in
  the shift transaction `confirmAtClose` re-snapshots expected per card
  (named = balance, default = derived), validates (photo required → 400;
  difference ≠ 0 / AI mismatch / entered ≠ read → comment required → 400) and
  finalizes rows. NO money moves (balances only read). `finance.shift.report`
  (`GET /finance/shift/:id/report`): cash + card aggregates, `accounts[]`,
  `accounts_summary`, operations (type × method: count, sum) for the shift
  window; manager → own branch, registrator → MAIN (else 404); gateway signs
  photo URLs, `ai_raw` only for SUPERADMIN. Settings: `finance.shift.settings.
  {get,update}` (`GET|PATCH /finance/shift/settings`; PATCH SUPERADMIN only).
  Activity-log: `finance.shift_settings_updated`,
  `finance.shift_account_photo_uploaded`, `finance.shift_account_ai_checked`,
  `finance.shift_late_photo_uploaded` (BE-B), shift close metadata `accounts`.
- **«Kun tartibi» — shift auto-OPEN + late alert (2026-11-11, migr
  `1716000000216`):** `shifts.opened_by` nullable + `opened_by_system`
  (CHECK `opened_by IS NOT NULL OR opened_by_system`), `shift_schedule_claims.
  shift_id` nullable (cashbox claims). Settings in `finance_settings`
  (`shift.auto_open.{enabled,times,scope}` default off/['09:00']/main;
  `shift.late_alert.{enabled,grace_min,channels}` default off/15/in_app;
  rules + PATCH parsing in `shift-auto-close/shift-schedule.rules.ts`; PATCH
  re-validates the resulting schedule: open ∩ close times → 400
  `SHIFT_SCHEDULE_CONFLICT` + `times` (`PUBLIC_ERROR_CODES`), enabled
  auto-open without times / late alert without channels → 400). The same
  scheduler tick, after auto-close: due open slots (slot ≤ now < slot+10 min)
  → `FinanceServiceService.autoOpenShift` per cashbox in scope ('0' +
  BRANCH cashboxes for `main+branches`): cashbox row FOR UPDATE → skip if an
  open shift exists → `auto_open:<cashbox>:<slot>` claim → shift with
  `opened_by NULL`, `opened_by_system true`, live opening balances → realtime
  `finance.shift.auto_opened` (outbox, same tx) → activity
  `finance.shift_auto_opened`. Late alert (`late_alert.enabled`): at slot +
  `grace_min` (+10 min catch-up) — cashbox in `auto_open.scope` without an
  open shift / a shift opened since the slot → `late_open:<cashbox>:<slot>`;
  shift opened before an `auto_close.times` slot still open →
  `late_close:<shift>:<slot>`; times come from the schedules even when the
  automations are off. A failed `autoOpenShift` / `autoCloseShift` claims the
  same key at once with the reason. Claim + `notification.dispatch`
  (`finance.shift_late`, active superadmins via `identity.user.
  active_ids_by_role`, channels from settings) in ONE tx. A system-opened
  shift is closed as usual (`closeShift` falls back to the cashbox's open
  shift); its auto-close warning has no recipient.
- **Shift auto-close + shift report delivery (y8Tqm9Ap + gWI4gYkw,
  2026-10-26):** migr 167 adds `shifts.close_reason` (manual|auto, NULL =
  open / legacy → API `manual`), `closed_by_system`, `report_status`
  (pending|processing|sent|skipped|failed), `report_claimed_at`,
  `report_round`, `report_file_key`, `report_file_format`; tables
  `shift_schedule_claims` (PK `key` = `auto_close:<shift>:<slot>` /
  `warn:<shift>:<slot>`) and `shift_report_deliveries` (UNIQUE shift, round,
  recipient, channel; status queued|sent|failed|skipped + `failed_reason`).
  Settings in `finance_settings` (SA only, `PATCH /finance/shift/settings`
  `auto_close{enabled,times[],scope,warn_before_min}` + `report{recipients:
  {superadmin|couriers|markets: {telegram,in_app}}, format pdf|xlsx}`).
  Defaults: auto-close OFF and report delivery OFF (every recipient × channel
  `false`, release 9) — until SA enables `report.recipients`, `deliver` sends
  nothing and sets `report_status = skipped`.
  `ShiftAutoCloseScheduler` (`ScheduleModule`, CronJob every minute,
  Asia/Tashkent; `FINANCE_SHIFT_SCHEDULER=off` kills it): session
  `pg_try_advisory_lock(716000000167)` per tick (skip if busy) → warn window
  (`warn:` claim + `finance.shift_auto_close_warning` outbox in ONE tx, to
  `opened_by`) → due slots (slot ≤ now < slot+10 min) → `autoCloseShift`
  for open shifts in scope (`main` = cashbox '0'/NULL, `main+branches` = all)
  opened BEFORE the slot: shift row FOR UPDATE + status open + `auto_close:`
  claim (ON CONFLICT DO NOTHING) → same totals as manual close
  (`fillShiftCloseTotals`), counted = NULL → `discrepancy_* = NULL`,
  `closed_by = NULL`, `closed_by_system = true`; card rows via
  `recordAtAutoClose` (all active cards if account check is on, else only
  drafts; `entered_balance/difference = NULL`, `ai_status = not_required`,
  unconfirmed); realtime `finance.shift.auto_closed`; activity-log
  `finance.shift_auto_closed`. Next shift is NOT opened. Report:
  `ShiftReportService` — close tx sets `report_status = pending`, after
  commit `deliverSoon` (+ scheduler `processPending` for pending > 30 s /
  stale processing > 10 min) → atomic claim (UPDATE … RETURNING) → snapshot
  (shift money blocks, card rows, courier slices = INCOME courier_payment
  rows of the shift cashbox grouped by `source_user_id` + FOR_COURIER
  balance, market slices = EXPENSE market_payment rows + FOR_MARKET balance)
  → superadmins (`identity.user.active_ids_by_role`, explicit ids) get full
  text + PDF/XLSX in file-service folder `shift-report` (private,
  `data.telegram_media`); couriers/markets only their own slice (no ops → no
  message); markets' Telegram = group relay (`telegram.market_id`, text +
  link); Telegram link pre-check `identity.telegram.resolve_many` → unlinked
  = `failed` «Telegram ulanmagan», in-app only. ONE tx: delivery rows +
  `notification.dispatch` outbox (`client_request_id` = UUIDv5
  `shift-report:<shift>:<round>:<recipient>`) + `report_status = sent`.
  Types `finance.shift_closed` / `finance.shift_auto_closed` (group key
  `finance:shift:{{shift_id}}:report:{{round}}`). `queued` rows are synced on
  read by the GATEWAY (SA report view): notification-service
  `notification.delivery.by_dispatch` → `finance.shift.report.deliveries.sync`
  (finance itself never injects the NOTIFICATION client — outbox only).
  `POST /finance/shift/:id/report/resend` (SA) → new round. Report response
  adds `close_reason`, `closed_by_system`, `auto_close{closed_at,label}`,
  `report{status,round,file_format,has_file,file_url(SA)}`, `deliveries[]`
  (SA only). NO money moves anywhere in this flow.
- **fix3 (2026-10-01):** `payment_market` replies right after commit (+ the 2 s
  bounded ledger publish); the per-order PAID/PARTLY_PAID sync and the partner
  webhook run in the background (serialized per market, in-process, drained
  ≤5 s on shutdown — a crash mid-sync drops them, display-only). The sync
  pages SOLD/PARTLY_PAID orders oldest-first (100/page, ≤50 pages; remaining =
  `to_be_paid − extra_cost − paid_amount`). `payment_courier` with
  `click_to_market`: the amount must not exceed the market payable (400) and a
  second `hq_to_market` advance is enqueued (token `<token>:m`). (M4,
  2026-11-11) A BRANCH receiver (manager path) is allowed: branch +X/−X (net
  0) and a `branch_to_hq` advance (token `<token>:b`, match = branch id) is
  enqueued between the two, so `branch_payable` drops with
  `courier_receivable` (no phantom branch debt). `payment_market` takes
  optional `payer_cashbox_type: 'branch'` + `payer_user_id` (branch id; set by
  the gateway for a manager): the branch cashbox is locked and debited
  (strict, no negative; `card_id` must be that branch's card; branch shift
  gate R6), idempotency on the branch leg, `branch_to_hq` (`<token>:b`) then
  `hq_to_market` (`<token>`). Both new shapes are NOT correctable (T6
  `classifyTransfer` requires MAIN). A BRANCH cashbox may go negative only for system
  legs; manual `spend`/`fill` on a BRANCH cashbox is rejected outright
  (63HO6cBU: 400, gateway — SA/admin only, MAIN). `all_info` adds
  `marketPayableTotal` (sum of positive market balances). Financial-balance
  history/analytics/top-impacts and the cashbox history date filters use
  Tashkent days for `YYYY-MM-DD`.
- **Shift list dates (F7PWp6cK BE-D, 2026-11-11):** `finance.shift.find_all` (`GET /finance/shift`, `shifts.xlsx`, AI `get_shift_summaries`) filters `opened_at` by inclusive Tashkent days for `YYYY-MM-DD` (`parseDateRange`; was UTC midnight = 05:00 Tashkent); full ISO unchanged. The AI assistant whitelist also has `finance.history.daily` (exact SQL period totals for `get_cashbox_history` / `get_expenses_by_category`). Acceptance TC (10 questions vs. report endpoints): `docs/ai/ASSISTANT_TC_F7PWp6cK.md`; runner `npm run ai:tc` (`scripts/ai/assistant-tc.mjs` + pure `assistant-tc.lib.ts`; read-only, credentials from env only, no redirects followed; results JSON `assistant-tc-results*.json` holds live financial data — gitignored, mode 0600).
- **Finance Excel reports (B1–B6, 2026-11-25):** builders in `apps/api-gateway/src/excel/finance-reports/*` on top of `@app/report-kit` (`cashbox-history.xlsx`, `shifts.xlsx`, `financial-balance.xlsx`, card `ledger/export`, `cashbox-report.xlsx`). Opening/closing balances and the «Mos keldi» check are printed only for ONE cashbox with a period-only filter (chain ordered by `cashbox_history.id` — written under the cashbox lock; `createdAt` is the tx start); a mismatch is printed as a yellow «Mos kelmadi: farq X». Row limit 50 000 → explicit DIQQAT note. Names (users, branches, cards) are bulk RPCs, ≤ 5 s, fail-open. **`GET /export/cashbox-report.xlsx`** — SA/ADMIN: main cashbox; MANAGER: own branch cashbox only (any other cashbox selector → 403); `shift_id` (scope checked by `finance.shift.report`, foreign shift 404) or `from_date`/`to_date`, default TODAY (Tashkent).
- **Branch cashbox debt (2026-11-11, migration `1716000000217`
  `branch_schema.branches.cashbox_debt_enabled`, default false):**
  `payment_branch_main` reads the flag via `branch.find_by_id` BEFORE the
  transaction (RPC error / HQ / non-boolean → closed) and, when on, passes
  `allowNegativeOverride` for the branch EXPENSE leg (cash or card bucket)
  and `allow_negative_default` to `applyCashboxCardSelection` (explicit
  Asosiy card may go negative; a NAMED card stays strict). The full amount is
  enqueued as the `branch_to_hq` advance — the surplus stays as that carry,
  so `branch_payable` goes negative (HQ owes the branch) and later sales close
  it. Gateway keeps `berilishi_kerak = max(payable, 0)` and adds
  `hq_qarzi = max(-payable, 0)` (manager settlement, payable-to-hq, all-info,
  SA branch view, `GET /branches`, `GET /managers` list). Toggle:
  `PATCH /branches/:id {cashbox_debt_enabled}` — SA/ADMIN only, not on HQ.
  `updateBalancesByMethod` now checks the non-negative rule only for EXPENSE
  legs: an INCOME into an already-negative MAIN/BRANCH bucket is never
  refused (a manager can receive courier cash into a branch cashbox that
  HQ drove negative).
- **Payment correction (T6, 2026-10-30, migr `1716000000186`):** SUPERADMIN
  only reverses or re-amounts a courier receipt (`courier_payment`, MAIN/BRANCH,
  cash/click/click_to_market) or an HQ market payment (`market_payment`).
  Every payment leg now carries `cashbox_history.transfer_id` (uuid; written
  by `applyCourierPaymentInTx` / `applyMarketPaymentInTx` — the tx-scoped money
  parts of `paymentsFromCourier` / `paymentsToMarket`; migration backfilled 365
  days of unambiguous pairs, ambiguous → NULL = `LEGACY_UNLINKED`).
  `PaymentCorrectionService` (`payment-correction/`): locks courier → MAIN/
  BRANCH → market, writes one `payment_reversal` row per original leg
  (`reverses_history_id` UNIQUE partial, `source_id` = leg id, `dedup_epoch`
  `pc:<id>`, comment = reason; originals untouched), edit = reversal +
  replacement payment in ONE tx (`dedup_epoch pc:<id>`, no
  `finance.payment_received` / PAYMENT audit). Journal
  `finance_schema.payment_corrections` (`original_transfer_id` and
  `idempotency_key` UNIQUE, chain `root_transfer_id` / `root_created_at`).
  `payment_reversal` is internal-only: `PATCH /finance/cashbox/balance` (DTO)
  and `updateBalance` (RMQ) reject it with 400 (AG1Mlikw).
  Window `finance_settings` `payment_correction.window_days` (1…365, none → 30)
  from the chain root. Same tx outbox: `order.settlement.retreat` (persistent
  pattern; courier → `courier_to_branch`, market leg → `hq_to_market`), then
  (edit) `order.settlement.advance`, `finance.payment_corrected` per recipient
  (BRANCH: gateway passes `branch_users` MANAGERs + legacy `branches.manager_id`,
  deduped; recipient language via `identity.audience.resolve`), realtime
  `finance.payment.corrected`. After commit: audit
  `finance.payment_reversed` / `finance.payment_amount_corrected`
  (`partner_notified: false`) and, for market legs, background
  `revertPaymentFromOrders` (newest PAID/PARTLY_PAID → `order.payment_
  reversal.apply`) then `applyPaymentToOrders(new)`. Coded errors in
  `libs/common/src/finance/payment-correction.ts` (+ `PUBLIC_ERROR_CODES`).
  History responses carry `transfer_id`, `reverses_history_id`, `correction`
  (+ `payment_kind`, `related` leg, batched in `attachCorrectionViews`);
  `/history/:id` gives SA `correctable` (`null` for out-of-scope types). Courier ack on a corrected payment →
  409 `PAYMENT_CORRECTED`. Gateway (via `finance.payment_correction.context`:
  receiver, courier, `replay`) refuses a courier payment whose courier no
  longer sits at the original receiver (409 `COURIER_MOVED`) and, for
  correct-amount, applies C3/C4; a same-key replay skips both. Retreat maps
  an HQ-branch BRANCH receiver to MAIN and only spends carry tagged for the
  same receiver. RMQ: `finance.payment_correction.{reverse,
  correct_amount,context,settings.get,settings.update}`.
- **Pickup visits (B824gOu5, 2026-10-31, migr `1716000000198`):** a courier
  call is an independent record (`finance_schema.pickup_visits`: market,
  courier, `parcel_count`, `fee`, `is_free`, `occurred_at`, UNIQUE
  `idempotency_key`), NOT anchored to `POST /orders/receive` or
  `assign-to-courier`: neither says how many parcels one visit carried.
  `POST /finance/pickup-visits` (SA/ADMIN/REGISTRATOR, `Idempotency-Key`
  required; gateway reads `pickup_fee` / `pickup_free_from_count` from
  `logistics.delivery.settings.get`, the client cannot send them) →
  `finance.pickup_visit.record`. `computePickupFee` (`libs/common`, shared with
  `computeDeliveryQuote`): `parcel_count >= pickup_free_from_count` → 0. In one
  tx under the market cashbox lock (`applyPickupFeeInTx`): visit row,
  FOR_MARKET **EXPENSE** `source_type=pickup_fee` (`source_id` = visit id; HQ
  owes the market less = market debt grows; a free visit is a 0-amount row so
  it shows in the history) and P&L **+fee** `FinancialSource_type.pickup_fee`
  (`dedup_key pickup-visit:<id>`, none when free). No cash moves (MAIN, shift),
  nothing goes to order-service: `order_settlement`, tariffs and
  `computeSaleLegs` are untouched, so the conservation identity holds. Replay
  with the same key returns the stored row (200, `idempotent: true`, fee not
  recomputed); same key with another visit → 409. `pickup_fee` is internal:
  `PATCH /finance/cashbox/balance` → 400.
  **FIFO (`PickupFifoService`):** the fee lowers the cashbox (`B`) but not the
  open orders (`U`), and a payment cannot exceed `B`, so a pool equal to the
  payment would leave the last orders open forever. The NEXT market payment
  (`applyMarketPaymentInTx`, or `click_to_market` in `applyCourierPaymentInTx`)
  claims the open fees under the cashbox lock (`fifo_applied_at`,
  `fifo_transfer_id`) and sends `amount + fees` to `order.settlement.advance`
  and the order status sync; the partner webhook still gets the cash amount.
  Invariant: `B = U − hq_to_market carry − open fees`;
  `scripts/check-cashbox-invariant.ts` subtracts open fees from the
  settlement↔cashbox recon. No visits → pool unchanged. T6 replacement legs
  skip the claim (`skipPickupFifo`), a reversal keeps the fee netted. There is
  no visit cancel/correct flow yet. Market payment with `B <= 0` is still 400:
  the debt is recovered from later sales.
  History rows (`withCorrections`) add `parcel_count`, `is_free`,
  `pickup_visit`. `GET /finance/pickup-visits` (+ MARKET: own only) returns
  `items`, `summary {income,visits,paid_visits,free_visits,parcels}`,
  `pagination`. Report: `finance.pickup_visit.income_summary` (by `occurred_at`).
- **Expense categories (Elchi Pochta №1):** `cashbox_expense_categories`
  (superadmin CRUD, soft delete); a manual `spend` stores the category id +
  name snapshot on its history row. Since 2026-10-22 the HTTP
  `PATCH /finance/cashbox/spend` DTO REQUIRES `expense_category_id` (400
  «Xarajat kategoriyasini tanlang»), `comment` is optional; the
  `finance.cashbox.spend` RMQ handler still accepts no category (internal
  spends such as the investor profit payout).
- **Ledger expense category (ljVOuNz4, 2026-10-31, migr `1716000000197`):**
  closed enum `ExpenseCategory` (18, `libs/common/enums`), column
  `financial_balance_history.expense_category`; rules in
  `libs/common/src/finance/expense-category.ts` (`resolveLedgerExpenseCategory`):
  `manual_expense` full list, `bills` six values, `salary` automatic,
  everything else NULL. Required only at the gateway (`POST
  /financial-balance/entries`) behind `FINANCIAL_ENTRY_CATEGORY_REQUIRED=on`
  (default off, the current FE does not send it); internal RMQ callers stay
  optional. The kassa list stays superadmin-managed:
  `cashbox_expense_categories.ledger_category` maps a kassa category to the
  enum, and a manual spend copies it to its ledger row (no mapping → `other`;
  no CRUD for the column yet). `GET /finance/financial-balance/expense-report`
  (`expense-category/expense-report.ts`, RMQ
  `finance.financial_balance.expense_report`): ledger plus kassa rows that have
  no ledger twin (`cashbox-history:<id>`, `operator-payment:<source_id>`,
  `dedup_epoch`), transfers excluded by allow-list, unknown rows in a separate
  `uncategorized`. Filters: `expense_category` (ledger history + xlsx),
  `expense_category_id` (`GET /finance/history`), both accept `none`.
  `CASHBOX_SPEND_COMMENT_REQUIRED=on` makes the spend comment mandatory
  (default off, owner decision 2026-10-22).
- **Cashbox receipts (T3, 2026-10-30, migr `1716000000188`):** photo + AI
  check for manual expenses (`manual_expense`) and click courier → HQ /
  branch → HQ transfers (`courier_to_hq` / `branch_to_hq`). Since BE-C
  (owner 2026-11-10) a receipt applies ONLY to card (`click`) operations —
  manual expenses too (`isReceiptPaymentMethod` in libs/common; cash /
  click_to_market + `receipt_id` → 400 `RECEIPT_NOT_APPLICABLE`, no
  `RECEIPT_REQUIRED`; `RECEIPT_EXPECTED_SQL` counts only click manual
  expenses). HQ transfers since Dilshod 2026-11-12: «O'tkazma» (`click`) AND
  «Marketga o'tkazma» (`click_to_market`, courier → market and branch →
  market) follow the same `hq_transfer` setting (`isTransferReceiptPaymentMethod`;
  photo on → required on both, off → asked on neither; history = MAIN INCOME,
  counter = courier/branch EXPENSE; `RECEIPT_EXPECTED_SQL` MAIN INCOME clause
  takes both methods, so older cheque-less click_to_market rows also count as
  «Chek yo'q»; `card_mismatch` is skipped for click_to_market — the money went
  to the market's card, not an HQ card). Cash stays receipt-less.
  `cashbox-receipt/`: `CashboxReceiptService` (settings in `finance_settings`
  `receipt.{manual_expense,hq_transfer}.{photo_required,ai_enabled}`, SA-only
  update; draft upload; `linkInTx` inside the payment tx — `spendMoney`,
  `paymentsFromCourier`, `paymentFromBranchToMain` pass `receipt_policy` /
  `receipt_id`, injected via the `CASHBOX_RECEIPTS` token; `applyAiResult`,
  `requestReanalyze`, `summary`), hourly draft cleanup (24 h, advisory lock;
  linked receipts and files are never deleted), `receipt.rules.ts` (outcome
  + flags, pure), `cashbox-receipt.views.ts` (`RECEIPT_EXPECTED_SQL` — the
  single «no receipt» predicate shared by the history filter and the summary).
  Gateway uploads the photo to file-service (`cashbox-receipt-` key, signed
  300 s links), runs `ai.finance.receipt_extract` in the background and posts
  `finance.receipt.ai_result`; `ReceiptProjectionInterceptor` hides receipts
  from non SA/admin/manager roles. Realtime `finance.receipt.checked` (outbox).
  Coded errors in `libs/common/src/finance/cashbox-receipt.ts`
  (+ `PUBLIC_ERROR_CODES`). AI assistant tool `get_receipt_checks`. RMQ:
  `finance.receipt.{settings.get,settings.update,upload_check,create_draft,
  ai_result,reanalyze,get}`, `finance.receipt_checks.summary`.
  History `receipt` blocks are FAIL CLOSED: finance attaches them only when
  the gateway passes `include_receipts` (SA/admin/manager routes; never for
  courier/market cashboxes or `my-cashbox`). T6 `correctAmount` moves the
  receipt to the replacement legs in the same tx
  (`carryOverForCorrection`); reversed legs (`notReversedSql`) are out of
  «no receipt» and the summary. The gateway downsizes the photo (1568 px)
  before `ai.finance.receipt_extract`.

### branch-service (`branch_schema`)
- **Entities:** `branch` (`BranchType`, `BranchOwnership`), `branch_config`
  (key/value: ownership, courier compensation, per-order share), `branch_user`
  (`BranchUserRole`). Elchi Tezkor (BE-01, migration 305) added `CASHIER` and
  `HEAD` to `BranchUserRole` / `branch_users_role_enum`; assignment
  (`branch.user.assign`, `POST /branches/:id/users`) still accepts only
  MANAGER / REGISTRATOR / COURIER (400 otherwise) until the cashier epic.
- **Patterns:** tree/descendants/find_hq/find_by_code, CRUD, config CRUD, user
  assign/remove/find, dashboard, market analytics, new-orders branches,
  transfer-batch orchestration (`branch.transfer_batches.*`, `post.dispatch`,
  `return_batches.create`) which delegates to order-service `order.transfer_batch.*`.
- **fix3 (2026-10-01):** no new patterns. `branch.cashbox.resolve_for_manager`
  and manager→courier access use **only the manager's own branch** (no
  ancestor walk — HQ/parent couriers are out of scope; C3/M7). `post.dispatch`
  rules are in §5.3. `extractRpcError` keeps downstream 4xx (no more 500) and
  error texts are Uzbek (CODE-13). `branch.dashboard` data carries
  `stats_unavailable: true` when the order-service stats call fails (zeros kept
  for shape; CODE-23). `branch.update` → 409 when couriers are attached and the
  branch would become PICKUP / inactive / move region, or when open
  orders/batches exist (`order.branch_can_delete`) and it would become PICKUP /
  inactive (CODE-20). Courier transfer and `branch.user.remove` first call
  `order.settlement.close_zero_courier_rows` best-effort when the courier's
  holdings are exactly 0, then re-check (the 409 stays if anything remains).
  Dispatch destinations count only **active** managers (identity check, 503
  fail-closed; CODE-07).

### integration-service (`integration_schema`)
- **Entities:** `external_integration` (provider config, **AES-encrypted creds**
  via `INTEGRATION_CREDENTIAL_SECRET`), `provider_shipment`, `provider_receivable`,
  `provider_remittance`, `sync_queue`, `sync_history`, `provider_webhook_log`.
- **Patterns:** CRUD, healthcheck, `external.request`/`search_by_qr`,
  shipment dispatch/get/list/upsert, sync enqueue/process/queue/retry/trigger/
  history, receivable list/balance, remittance create, `webhook.receive` (HMAC
  verified here — see §5.5). SSRF guard on outbound URLs (`libs/common/src/security`).
- **fix3 (2026-10-01):** new `LOGISTICS` RMQ client. `createPartnerShipment`
  takes a numeric `region_id` as given, otherwise derives it from the district
  (`logistics.district.find_by_id`: assigned region first); district missing or
  without a region → 400, logistics transport/5xx → 503 (partner retries). It
  passes `paid_online_amount = subtotal − cod_amount` to `order.create`, which
  now persists it (§5.2).
- **6tGZzupr (2026-10-30):** partner `items[]` accept `weight_kg`, `length_cm`,
  `width_cm`, `height_cm` (optional, `ShipmentItemDto`, L/W/H together).
  `resolvePartnerOrderItems`: with `external_product_id` the measures go to the
  auto-created product (`createCatalogProduct`, `system` requester) or, for an
  existing ref / same-name product, to `catalog.product.fill_missing_measure`
  (NULL fields only). Without measures the shipment is still accepted, the
  product stays `needs_measurement` and a warning is logged (price falls to the
  base tariff at sale). Measures without `external_product_id` are not stored
  (logged). Marketplace repo is separate: its `ElchiTariffInput` and checkout
  still send no measures — tracked outside this repo.
- **Saytlar — Beepost hujjati (2026-12-03):** status saytga
  `status_sync_config.external_update` bo'yicha. Qiymat: xaritada hodisa
  kaliti (`sold`/`canceled`/`rollback`/`waiting`) → holat kodi → Beepost
  standarti (`completed`/`cancelled`/`returned`/`pending`). Navbatga
  qo'yilmaydi (`syncSkipReason`): `enabled=false`, yo'l yo'q, `paid` (ega
  qarori — saytga «To'landi» ketmaydi), `skip_actions`, ketma-ket takror (bekor
  bir marta). `include_order_id_in_body` (sukut true). `updateIntegration`
  `status_sync_config` ni qismlab birlashtiradi (`mergeSyncConfig`).
  `search-by-qr`/`request`: to'liq endpoint faqat ulanish hostiga; QR standart
  yo'li `/qrorder/find`. Yangi: `POST :id/status-test`, `GET :id/sync-events`
  (+ buyurtma xulosasi), `POST :id/retry-many`. `category='site'` (migratsiya
  262: market bog'langan, dispatch/CRM bo'lmagan ulanishlar). Hujjat:
  `docs/public/SITE_INTEGRATION.md`.
- **Saytlar — «Yuborilmagan eski buyurtmalar» va «Olingan buyurtmalar»
  (2026-12-06, dizayn `site-sync` / `site-detail`).**
  `integration.sync.never_sent` (`GET /integrations/:id/sync/never-sent?page&limit`):
  navbatda (`sync_queue`, har qanday holatda, o'chirilmagan) shu ulanish uchun
  UMUMAN yozuvi yo'q yakuniy buyurtmalar — `DISTINCT order_id` → order-service
  `order.external.unsynced_terminal` (`exclude_ids`); qator: `order_id`,
  `order_number`, `external_order_id`, `status`, `action` (`sold` | `canceled`;
  to'langan → `sold`, «To'landi» o'zi ketmaydi), `external_status` (sayt
  lug'atidan), `updated_at`, `would_send`, `skip_reason`
  (`inactive|disabled|no_endpoint|action_off|no_stage`); javobda
  `blocked_reason`; order-service yo'q → 503. Gateway `order` xulosasini
  qo'shadi. `integration.sync.never_sent.enqueue` (`POST …/never-sent/enqueue
  {limit≤1000}`, 200): to'silgan ulanish → 409 `data.reason` (`inactive`,
  `disabled`, `no_endpoint`); ulanish bo'yicha sessiya qulfi
  (`pg_try_advisory_lock(hashtext('never-sent:<id>'))`, band → 409 `busy`);
  `skip_actions`/CRM bosqichi yo'q — `skipped`; yozishdan oldin qayta
  tekshiruv (`already_queued`); qatorlar jonli `enqueueSync` bilan bir xil
  (`pending`, 4 urinish, `external_status`), yuborishni navbat ishchisi qiladi;
  javob `{queued, skipped{action_off,no_stage,already_queued}, remaining,
  limit}`, activity-log. `integration.sync.events` — `status=never_sent`
  filtri (shu ro'yxat hodisa shaklida, `id: null`) va har filtrda
  `counts.never_sent` (fail-soft `null`). `integration.site.orders`
  (`GET /integrations/:id/orders?page&limit&today`): order-service
  `order.external.orders` + har qatorga oxirgi navbat hodisasi (`sync`).
  KPI «Bugun olingan / Jami olingan» — mavjud `imported_orders`.
- **CRM ulagichlari — amoCRM / Kommo, Bitrix24 (2026-12-06, Integratsiyalar
  qayta dizayni 4-bosqich).** Kod: `src/crm/` (adapterlar provayderga xos
  hamma narsani yashiradi: `amocrm.adapter.ts`, `bitrix24.adapter.ts`,
  `crm-adapter.ts` interfeysi; `crm-http.ts` — `fetchPinned`, 15 s, host
  bo'yicha oraliq amoCRM 150 ms / Bitrix24 500 ms, 429 va Bitrix
  `QUERY_LIMIT_EXCEEDED` da `Retry-After`/1s·n kutib ≤2 qayta urinish).
  **Sozlama** `external_integrations.crm_config` jsonb (migratsiya 269):
  `provider`, `base_url` (amoCRM — faqat `*.amocrm.ru|.amocrm.com|.kommo.com`;
  Bitrix24 — havolaning sirsiz portali), `token` (amoCRM uzoq muddatli) /
  `webhook_url` (Bitrix24 `…/rest/<user>/<kalit>/`), `pipeline_id` /
  `category_id`, `create_stage_id`, `field_map` (`customer_name, phone,
  extra_phone, address, district, region, total_price, items, comment` →
  havola: `lead.price`, `lead.cf.<id>`, `contact.PHONE`, `contact.PHONE.2`,
  `deal.OPPORTUNITY`, `deal.UF_CRM_…`, `contact.FULL_NAME`, `products`),
  `district_value_map` (CRM qiymati matni yoki ro'yxat id'si → Elchi tuman
  id), `result_stage_map {sold, canceled, rollback, waiting}` (null —
  o'zgartirmaslik; `paid` rad etiladi), `add_note` (sukut true),
  `inbound_token`, `bitrix_application_token`, `webhook_destination`,
  `webhook_installed_at`. Sirlar AES (`enc:` — `encryptCredential` bilan
  bir format, `crm-secret.ts`), javobda faqat `has_*` + `ready`
  (`sanitizeCrmConfig`). `POST/PATCH /integrations` `crm_config` ni
  qismlab birlashtiradi (xaritalarda `null`/`''` — kalitni o'chiradi;
  `rotate_inbound_token: true`), berilsa `role=source`, `category=crm`,
  `base_url` CRM'dan; create DTO'da `type/base_url/credentials/status`
  `crm_config` bilan ixtiyoriy.
  **Usta** (gateway `CrmGatewayController`, SA/ADMIN): `POST
  /integrations/crm/connect-test` (yozuvsiz; CRM rad etsa ham 200 `{ok:false,
  error}`), `GET :id/crm/pipelines|fields|district-suggestions`, `POST
  :id/crm/preview` (buyurtma YARATILMAYDI), `POST|DELETE
  :id/crm/install-webhook` (amoCRM — `POST /api/v4/webhooks`
  `add_lead,status_lead`; Bitrix24 — qo'lda: manzil + yo'riqnoma),
  `GET :id/crm/summary|deal-events`, `POST
  :id/crm/deal-events/:eventId/reprocess`. Kiruvchi manzil =
  `PUBLIC_API_BASE_URL/webhooks/crm/<slug>/<inbound_token>` (env yo'q →
  install 503).
  **Kiruvchi** `POST /webhooks/crm/:slug/:token` (@Public, `@Throttle`
  `CRM_WEBHOOK_THROTTLE_LIMIT` sukut 300/daq; xom tana ≤ 64 KB —
  `crm-webhook-body.ts` umumiy parserdan OLDIN, Express `parameterLimit`
  ga urilmasin) → `integration.crm.webhook.receive`: slug+kalit doimiy
  vaqtda (yo'q/xato — 404), o'chiq/`webhook_enabled=false` — 200
  `inactive`; form-urlencoded yoki JSON (`crm-webhook-parse.ts`, prototip
  kalitlari tashlanadi, ≤100 bitim); amoCRM `account[subdomain]` mos emas —
  403, Bitrix24 `auth[application_token]` (saqlangan bo'lsa) — 401,
  `auth[domain]` — 403. amoCRM xabaridagi voronka/bosqich API'siz saralanadi
  (boshqa voronka — yozilmaydi, boshqa bosqich — `ignored/wrong_stage`).
  Qolgani `pending` qator + FONDA (ulanish bo'yicha ketma-ket, ≤500 navbat)
  `processDeal`: `getDeal` (kontakt, telefonlar, ro'yxat matni, mahsulotlar)
  → voronka/bosqich → `buildCrmOrderDraft` (tuman: xarita → SOATO → ANIQ va
  yagona nom, viloyat bilan ajratish; taxmin YO'Q) → `inbound_deal_refs`
  claim → `order.receive_external {options:{strict:true, normalized:true}}`
  (order-service: `normalized` — ulanish `field_mapping` i qo'llanmaydi;
  `operator=external_<slug>`, `external_id=bitim id`, market — ulanishniki).
  **`crm_deal_events`** (migratsiya 270, bitta bitim — bitta qator,
  UNIQUE (integration_id, deal_id); `pending|created|skipped|ignored`,
  `reason`, `detail` ≤300, `meta` {district_value, field_ref}, `order_id`;
  `created` ALMASHTIRILMAYDI; telefon/manzil YOZILMAYDI). Sabablar:
  `phone_missing|phone_invalid|district_missing|district_unresolved|
  price_missing|price_invalid` (0 ham), order-service'niki
  (`customer_create_failed`, `region_*`), `api_error`, `intake_closed`,
  `order_error`, `order_timeout` (claim saqlanadi), `duplicate`,
  `wrong_stage|wrong_pipeline|deal_not_found` (ignored). `CrmScheduler`
  (`CRM_CRON_EXPR` sukut har daqiqa, `CRM_CRON_ENABLED`): 5 daq osilgan
  `pending` + `api_error|intake_closed|order_error` 15 daq·2ⁿ⁻¹ (≤6 s, ≤8
  urinish) qayta; 30 kundan eski qatorlar soatiga tozalanadi.
  **Natija CRM'ga:** status navbati o'zgarmagan (`queueExternalStatusSync` →
  `enqueueSync`); `syncSkipReason` CRM'da manzil talab qilmaydi, qo'shimcha
  `no_stage` (bosqich null va izoh o'chiq); `paid` — `not_sent`, takror —
  `duplicate`. `processQueueItem` CRM'da `buildStatusUpdateRequest` /
  `executeExternalRequest` O'RNIGA `CrmService.sendResult`: `moveDeal`
  (amoCRM `PATCH /api/v4/leads/{id}` `{status_id, pipeline_id}`; Bitrix24
  `crm.deal.update {STAGE_ID}`) + `add_note` bo'lsa izoh «Elchi #<order>:
  sotildi, 250 000 so'm» (summa `order.find_by_id`; amoCRM notes `common`,
  Bitrix24 `crm.timeline.comment.add`); `external_status` = bosqich yoki
  `note`; xato `CrmApiError` → odatdagi qayta urinish. Hujjat:
  `docs/public/CRM_GUIDE.md`. Eski umumiy CRM yo'li (`/webhooks/:slug` +
  HMAC + `inbound_order_config`) — «Boshqa CRM», o'zgarmagan.
- **Hamkorlar — «Biz yetkazamiz» / «Marketplace'lar» (2026-12-03,
  Integratsiyalar qayta dizayni 3-bosqich).** `partners.kind`
  (`delivery_service` | `marketplace`, migratsiya 265, NOT NULL sukut
  `delivery_service`, CHECK; mavjudlar: nomida «marketplace» bo'lsa —
  marketplace, faqat ustun qo'shilganda) — API'ga ta'sir qilmaydi, faqat tab;
  `integration.partner.list {kind}` (`GET /admin/partners?kind=`, noma'lum →
  400). Yaratishda `webhook_secret` berilmasa `whsec_<64 hex>` avto (AES,
  javobda bir marta `webhook_secret` + `webhook_secret_generated`); qo'lda
  berilgani avvalgidek (javobda qaytmaydi). **Status lug'ati**
  `partners.status_map` jsonb (NULL = bugungi xatti-harakat): kalit — faqat
  chiquvchi kodlar `PARTNER_STATUS_MAP_CODES` (received, on the road,
  waiting, waiting_customer, sold, paid, partly_paid, cancelled, cancelled
  (sent), returned_to_market; slug ham qabul qilinadi), qiymat 1..64,
  takrorsiz (`normalizePartnerStatusMap`, libs/common). Chiquvchi
  `shipment.status_changed`: `enqueuePartnerWebhook` lug'atni o'qib
  (fail-soft) `partner_status` QO'SHADI (`status` va dedup kaliti
  o'zgarmaydi; lug'atsiz hamkorda tana bayt-baytga avvalgidek). Kiruvchi:
  `fromPartnerStatus` tayyor, lekin bugun `/partner/*` da status qabul
  qiladigan endpoint yo'q. Yangi: `integration.partner.get` (`GET
  /admin/partners/:id`, sirlarsiz + `status_map_catalog`),
  `integration.partner.balance` (`GET /admin/partners/:id/balance`: faol
  `partner_market_refs` → `finance.cashbox.market_balances`, musbat qoldiq
  `we_owe`, manfiy `they_owe`; oxirgi to'lov — o'z outbox'idagi
  `settlement.payment`; finance yo'q → `finance_available:false`, summalar
  null). `markets.list` qatorida `seller_name` (`partner_market_refs`,
  migratsiya 266; provision yozadi/yangilaydi) va `market_status`
  (`linked|missing|unknown`). **2026-12-06:** «Bugun kelgan» / «Yo'lda» —
  `partnerParcelCounts`: faol `partner_market_refs` → order-service
  `order.market.flow_counts` (bitta so'rov, 3 s, fail-soft `null`);
  `partner.list` va `partner.get` qatorida `parcels {today, in_transit,
  awaiting_intake}`, `markets.list` qatorida `today`, `in_transit`,
  `awaiting_intake` (sotuvchi «Bugun»). `markets.link {mode:'create', name, phone, tariff_*}` — provision
  yo'li bilan yangi market; yopilgan sotuvchi → 409
  `PARTNER_SELLER_DETACHED` (+`elchi_market_id`). Hujjat «Hamkor API»
  (`docs/public/MARKETPLACE_API.md` §6.5.1).
- **Qisman sotuv va qolgan qism — hamkor webhooki (E6 / holat-13,
  2026-12-11).** `partlySellOrder` sotuv hodisasiga `partial_sale` uzatadi
  (`splitPartlySellItems` — tranzaksiyadan OLDIN, asl miqdor), keyin bola
  uchun `cancelled`. `queueExternalStatusSync`: `external_id` siz, lekin
  `parent_order_id` li buyurtma → `queuePartnerRemainderSync` (ota zanjiri
  bo'ylab `external_id` li ildiz, ≤5; qatorlar nomi ota qatordan; hech qachon
  otmaydi). Rollback: `mergePartialChildrenBack(..., mergedOut)` →
  commitdan keyin, ota hodisasidan KEYIN `merged`. integration-service
  `enqueuePartnerWebhook`: `remainder_of_order_id` bo'lsa ref ota bo'yicha,
  outbox `order_id` = bola, `event_type`
  `shipment.remainder_status_changed`; `partial_sale` bo'lsa
  `shipment.status_changed` ga QO'SHIMCHA maydonlar (`partner-webhook-
  remainder.ts`; katalog id → `external_product_id`, noaniq → null).
  Migratsiya/env yo'q. Hujjat «Hamkor API» §6.5.4.
  **GET (2026-12-12):** `getPartnerShipment` (bulk ham) →
  `loadShipmentRemainderFields` → order-service `order.partner_remainders`
  (`listPartnerRemainders`: tirik bolalar + nabiralar, ≤5 qadam, ≤50,
  `isDeleted` va `external_id` li kirmaydi; pul — `resolvePartnerMoneyFields`)
  → `buildShipmentRemainderFields`: `remainders[]` + sotuv holatida qisman
  sotuv maydonlari (joriy holat; narx tushirishda
  `partly_sell_original_total_price`). Fail-soft: o'qib bo'lmasa (null yoki
  `remainders` massivi yo'q) `{}`; o'qilsa `remainders` HAR DOIM, bo'sh
  bo'lsa `[]` (2026-12-12, Rizo: «hammasi qo'shilgan» ≠ «bilmaymiz»).
  Qolgan qism id'si bilan GET — ataylab 404. Migratsiya 293:
  `IDX_ORDERS_PARENT_ORDER_ID` (qism indeks).
  `parent_shipment_id` (2026-12-12, Rizo so'rovi): to'g'ridan-to'g'ri ota —
  webhookda order-service `remainder_parent_order_id`, GET `remainders[]` da
  `parent_order_id`; nabirada bola id'si (ildiz `shipment_id` da). Kelmasa
  `null`.
  Narx tushirib sotuvda (ustun to'la) GET `remaining_shipment_id` — `null`,
  sotuv hodisasidagi kabi: `remainders[]` dagi bola avvalgi sotuvniki
  (qaytish pochtasida bo'lgani uchun qo'shilmagan).
- **Carrier API (2026-11-10):** `carrier_accounts` (migration 218) — an
  external delivery company works as ONE courier user. `CarrierAccountService`
  (`src/carrier/`): `integration.carrier.{validate_key,create,list,update,
  rotate_key,set_active}`; key `elc_…` stored as SHA-256 hash, shown once;
  `courier_user_id` unique among non-deleted rows; create / rotate-key /
  status(true) check via `identity.user.find_by_ids` that the user is an
  active COURIER (identity down → 503). `validate_key` returns
  `courier_active` — the bound courier is re-checked on EVERY request (30 s
  in-memory cache per replica; identity down → 503, not cached), so blocking /
  deleting the courier stops the key. Writes touch only the changed columns
  (`repo.update`), ip_allowlist is validated + canonicalized
  (`libs/common/src/security/ip-allowlist-rule.ts`: IPv4, IPv4 CIDR without
  host bits, IPv6; no IPv6 CIDR), ids are BIGINT-bounded. Separate from
  `partners` on purpose: a carrier key can't reach `/partner/*` and vice
  versa. See §5.5.
  - **HQ-only create (owner decision 2026-11-15):** «faqat integratsiya
    qilingan tashqi yetkazib beruvchiga faqat HQ ga ochilgan o'z kurieri
    bo'lsagina biriktirish mumkin». `create` (after the identity check,
    before the existing-account 409) asks branch-service through the new
    **BRANCH** RMQ client (`branch.user.find_by_user`, system requester,
    ≤6.5 s; `branch.find_hq` 3 s only when the row has no branch type): the
    courier's active `branch_users` row must be COURIER in the HQ branch,
    else 400 `courier_not_hq` (`details: {courier_id, branch_id|null}`);
    branch-service down → 503. `rotate_key` / `set_active` / `validate_key`
    are NOT checked — legacy non-HQ accounts keep working. Needs
    `RABBITMQ_BRANCH_QUEUE` in integration-service's env (not validated at
    boot; missing → carrier create 503).
  - `integration.carrier.find_by_courier_ids {courier_ids}` (internal, ≤500
    bigint ids, deduplicated): non-deleted rows as
    `{courier_user_id, name, is_active}` only (no id / key hash / ip list /
    hidden toggles). Used by the gateway for the «Tashqi: …» marker in
    `GET /branches/posts/:postId/courier-destinations` (fail-soft, 3 s) and
    by the transfer guard: `PATCH /couriers/:id/branch` of a linked courier
    to a non-HQ branch → 409 `courier_carrier_linked`; integration or
    `branch.find_hq` down → 503. `DELETE /branches/:id/users/:userId` is not
    guarded.
  **Hidden rollback toggle (2026-11-14):** `rollback_enabled` (migration
  223, `NOT NULL DEFAULT false` — new AND existing accounts off). Only
  `update` (`PATCH /admin/carriers/:id`) changes it (create always false;
  the gateway create DTO rejects the field); audit logs `old_value` →
  `new_value`. `validate_key` returns it read fresh from the row on every
  request (no cache) → effective from the next `/carrier/*` call. Shown in
  list/create/update/rotate-key/status responses. Runbook + un-hide
  checklist: `docs/ops/carrier-rollback.md`.
  - **Status dictionary (2026-12-03, migration 263):** `status_map` JSONB
    NULL — per-account Courier API dictionary `{ "<their value, lowercased>":
    "sold" | "cancelled" | "rollback" | "ack" }` for `POST /orderstatus/update`.
    `null` → `CARRIER_COURIER_STATUS_DEFAULTS`
    (`libs/common/src/integration/carrier-status-map.ts`, single source for
    gateway + admin); a saved map REPLACES the defaults (UI edits the whole
    table). `update` validates strictly (`parseCarrierStatusMap`: ≤ 50 rows,
    key 1–32 chars after trim+lowercase, no control chars, no case-duplicates,
    allowed actions only; `{}` → `null`; invalid → 400, nothing written; audit
    old → new). `validate_key` / `validate_token` return it sanitized
    (`sanitizeCarrierStatusMap`, invalid rows dropped, never throws), read
    fresh per request like `rollback_enabled` (no extra RPC, no cache). A
    `rollback` row still needs `rollback_enabled` at runtime. Lookup is
    own-key only (`lookupCarrierStatusAction` — `constructor` etc. → 400).
    `integration.carrier.find_one {id}` (`GET /admin/carriers/:id`) = view +
    `status_map_defaults`.
  - **Request journal (2026-12-03, migration 264):**
    `carrier_request_logs` (id, createdAt, carrier_account_id FK CASCADE,
    kind `token|qr|status|returns|orders|cashbox|scan|payment|debt|ping|other`,
    method, path = route PATTERN without query, status_code = LOGICAL code,
    error_code, message ≤ 300 with phone-like digit runs masked,
    duration_ms; indexes (account, createdAt) and (createdAt)). Written by
    the `integration.carrier.request_log` **EventPattern** (gateway `emit`,
    ack after handling, errors swallowed; unknown account → FK 23503 → dropped
    silently). No body / phone / name / QR / key is ever stored.
    `CarrierActivityService`: `integration.carrier.requests {id, page, limit
    ≤100, only_errors, kind}` → `{items, meta{page,limit,total,totalPages}}`
    newest first; `integration.carrier.activity {id}` → per-kind
    `count_24h/count_7d/errors_24h/errors_7d/last_request_at` (all 11 kinds,
    zero-filled), `total`, `no_result_alert`, `no_result_alert_sent_on`.
    `CarrierActivityScheduler` (hourly `CARRIER_ACTIVITY_CRON_EXPR`, default
    `0 7 * * * *`; `CARRIER_ACTIVITY_CRON_ENABLED`): (1) «skan bor, natija
    yo'q» — active account with `qr`+`scan` > 0 and `status` = 0 in the last
    24 h → ONE Telegram admin-group message per account per Tashkent day
    (`carrier_accounts.no_result_alert_on`, claimed by a conditional UPDATE so
    two replicas send once; `updatedAt` untouched; send failure releases the
    claim → retried next hour; group not configured → skipped); (2) purge rows
    older than 7 days in 5000-row batches (≤ 20 per tick). Admin group =
    `CarrierAdminNotifier` (`notification.send` → `NOTIFICATION_ADMIN_GROUP_ID`
    / `TELEGRAM_ADMIN_GROUP_ID`, same channel as partner-webhook alerts).
  - **Create with a new courier (2026-12-03):** `create` accepts EXACTLY ONE
    of `courier_id` (existing HQ courier, unchanged path) or `courier {name?,
    phone, tariff_home, tariff_center}` (both → 400). New-courier path:
    validate everything first (name, ip_allowlist, phone → `+998XXXXXXXXX`,
    tariffs 0–100 000 000), `branch.find_hq` (id + region_id; missing → 503),
    then `identity.courier.create` (same RPC as admin `POST /couriers`;
    `branch_id` = HQ, `password_mode: manual` with a random never-shown
    password + `must_change_password` → NO SMS to the company; 1 attempt,
    10 s), then the account INSERT. Order is courier-first because the account
    needs a NOT NULL unique `courier_user_id` and must never exist with a live
    key but no courier; identity's own saga cleans its partial state. If the
    INSERT fails the courier is compensated with `identity.user.delete`
    (soft-delete, frees the phone, closes sessions/branch row; retried once);
    if that also fails → ERROR log + admin Telegram with the courier id.
    Identity 4xx → 400 (`data.reason` `courier_phone_taken` when the message
    is about the phone, else `courier_invalid`); identity timeout → 503 («may
    have been created — check the courier list»). Response adds
    `courier_created: true` and `courier_name`; audit `new_value.courier_created`.

- **2-xil tashqi yetkazuvchi — «biz ularga jo'natamiz» (2026-12-06, migratsiya
  268):** LDG/FCargo kabi kompaniya Elchi'da BITTA HQ kuryeri bo'lib turadi;
  posilka shu kuryerga biriktirilsa Elchi uni kompaniya API'siga AVTOMATIK
  jo'natadi, kompaniya statusni HMAC webhook bilan qaytaradi.
  - **Ma'lumot:** `external_integrations.courier_user_id` (bigint, o'chirilmaganlar
    orasida noyob), `dispatch_alert_at` / `signature_alert_at` (admin Telegram
    toshqinsizligi); `provider_shipments.dispatch_state` (`queued | sent | failed
    | skipped | cancel_pending | cancelled | cancel_failed`, NULL — eski qatorlar),
    `next_attempt_at` (qisman indeks), `cancel_attempts`;
    `provider_receivables.fee` (NOT NULL DEFAULT 0) + `fee_source`
    (`courier_tariff | unavailable | NULL`).
  - **Shablonlar** (`dispatch_config.template`, `src/dispatch/dispatch-templates.ts`,
    sof funksiyalar): `custom` (sukut — eski `endpoint/body_template/response_paths`,
    + ixtiyoriy `cancel`), `ldg` (BeePost `ldg-cargo` dan: `POST /orders` +
    `X-API-Key`/`X-Tenant-Domain`/`Idempotency-Key`, sender/package/payer, SOATO
    satr, `cod_amount = total − paid_online`; javob `data.order_id`/`tracking_number`,
    `success:false` → 422, «already exists» → `sent`; bekor `POST /orders/{id}/cancel`;
    holat `GET /orders/{id}` → `data.status.code`; imzo `X-FCargo-Signature
    t=,d=,v1=,v2=` = HMAC(`t.d.body`), ±300 s; chuqur maydon qidiruvi; `webhook.test`),
    `elchi_standard` (bizning kontrakt — `docs/public/DISPATCH_API.md`: `POST
    /shipments` Bearer, `POST /shipments/{ref}/cancel`, `GET /shipments/{ref}`;
    webhook `X-Elchi-Timestamp` + `X-Elchi-Signature` = HMAC(`ts.body`), ±300 s,
    `X-Elchi-Delivery-Id`; statuslar `accepted|in_transit|out_for_delivery|delivered|
    returned|cancelled`). Shablonda status lug'ati, imzo sarlavhalari va webhook
    sekreti (yaratishda generatsiya, javobda BIR MARTA `webhook_secret`) avtomatik;
    `sandbox` + `sandbox_api_url`; `auto_dispatch` / `auto_retry` (sukut true).
    Tahrirlashda shablon sozlamasi mavjudining USTIGA yoziladi (`custom` —
    avvalgidek almashtiriladi). Solishtiruvchi (`reconcile`) shablonda `status_query`
    siz ishlaydi.
  - **Status → buyurtma:** sukut lug'at — `CREATED/NEW → on the road`;
    `RECEIVED/IN_TRANSIT/OUT_FOR_DELIVERY/"8" → waiting` (action `receive`:
    kuryer nomidan `logistics.post.receive_order`); `DELIVERED → sold` (`sell`);
    `CANCELLED → cancelled` (`cancel`); `RETURNED → cancelled (sent)` (action
    `return_to_sender` = `order.provider.mark cancel` + kuryer nomidan
    `logistics.post.cancel.create`). CLOSED hech qachon (faqat skaner). Shablonli
    ulanishda yakunlangan posilka oraliq status bilan orqaga qaytmaydi.
  - **Kuryer:** create/PATCH `courier_user_id` (mavjud HQ kuryeri: faol, HQ'da,
    1-xil Carrier API akkauntiga bog'lanmagan — `CarrierAccountService.
    assertLinkableCourier`, `CARRIER_LINK_PROVIDER` tokeni) YOKI `courier {name?,
    phone, tariff_home, tariff_center}` (1-xil bilan AYNI `identity.courier.create`;
    ulanish yozilmasa kuryer `identity.user.delete` bilan qaytariladi). PATCH
    `courier_user_id: null` — uzish. Teskarisi: 2-xil ulanishga bog'langan kuryerga
    Carrier API akkaunti ochilmaydi (409). Role `carrier` shart.
  - **Avtomatik jo'natish (hodisalar):** order-service outbox `emit`
    (fire-and-forget) — `integration.dispatch.courier_changed {order_id,
    courier_id, previous_courier_id, status}` (`OrderLifecycleService.updateFull`
    — barcha `order.update`, ya'ni logistics pochta jo'natish / kuryer almashtirish
    / assign-to-courier / dispatch-to-courier / skan-biriktirish — va `create`,
    o'sha tranzaksiyada; boshqa joy `courier_id` yozmaydi) va
    `integration.dispatch.order_status {order_id, from_status, to_status}`
    (`OrderCustodyService.createTrackingEvent`, faqat `cancelled | cancelled
    (sent) | closed | returned_to_market` ga KIRISH). integration-service
    (`@EventPattern`, doim ack) faqat navbatga yozadi (bog'langan kuryerlar 30 s
    kesh): idempotent buyurtma+ulanish bo'yicha (`queued`/ochiq `sent` — hech
    narsa; `failed` — qayta navbat; yakunlangan/qaytgan — yangi raund, yangi
    `Idempotency-Key`, eski raqamlar `meta.previous`); posilka kuryerdan olinsa
    yoki buyurtma bekor bo'lsa — `cancel_pending` (yuborilmagan — `skipped`;
    kompaniya o'zi yakunlagan — hech narsa, aks sado yo'q). Boshqa 2-xil
    kompaniyaga o'tsa — avval bekor, keyin `meta.next_dispatch` bo'yicha yangi.
  - **Ishchi** `DispatchQueueScheduler` (`DISPATCH_QUEUE_CRON_EXPR` sukut har
    20 s, `DISPATCH_QUEUE_BATCH_SIZE` 30, `DISPATCH_QUEUE_CRON_ENABLED`) + hodisadan
    keyin 1,5 s: qatorni shartli UPDATE bilan 5 daqiqaga band qiladi (ko'p
    replika), buyurtmani qayta o'qiydi (kuryer/holat mos bo'lmasa `skipped`),
    `dispatchShipment` (shablon yoki `custom`). Xato: 5xx/408/425/429/tarmoq —
    qayta (2,4,6… daqiqa ≤ 30, `DISPATCH_RETRY_DELAY_MS`), 429 urinishga sanalmaydi;
    boshqa 4xx va bizning 400 — darhol `failed`; `DISPATCH_MAX_ATTEMPTS` (8) dan
    keyin `failed`. Bekor ham shunday (`cancel_failed`; bekor yo'li yo'q —
    darhol `cancel_failed`).
  - **Kompaniya haqi:** sotuvda `fee` = bog'langan kuryer tarifi
    (`identity.courier.find_by_ids`; `where_deliver = center` → `tariff_center`,
    aks holda `tariff_home`; `order.provider.mark` javobiga `where_deliver`
    qo'shildi), COD dan oshmaydi; o'qilmasa 0 + `unavailable`. `receivable.balance`
    → `outstanding_amount` (yalpi COD, o'zgarmagan) + `fee_amount` +
    `net_outstanding_amount` (= ular bizga qarzdor), `payable_amount =
    max(0, net − avans)`; remittance FIFO qatorni NETTO (`amount − fee`) bilan
    yopadi; MAIN kassaga — avvalgidek kelgan summa. `outstanding_total` ga
    `fee_amount`/`net_outstanding_amount` qo'shildi (finance hamon yalpini o'qiydi).
    Sotuv foydasi (`sell_profit`) va order settlement o'zgarmagan (haq u yerda yo'q).
  - **Ogohlantirish:** jo'natish/bekor yakuniy yiqilganda — ulanish bo'yicha 30
    daqiqada bitta xabar; webhook imzosi rad etilganda (har qanday ulanish) — soatiga
    bitta; shartli UPDATE bilan band (`updatedAt` tegilmaydi), yuborilmasa bo'shatiladi.
  - **Yangi yo'llar:** `POST /integrations/:id/shipments/retry {order_ids?}` →
    `integration.shipment.retry_failed` (`failed`→`queued`, `cancel_failed`→
    `cancel_pending`, urinishlar 0); `POST /integrations/:id/webhook-secret/rotate`
    → `integration.webhook_secret.rotate` (yangi sekret faqat javobda, eskisi
    rotatsiya oynasida). Detal/ro'yxat javobiga: `inbound_webhook_path`,
    `inbound_webhook_url` (`PUBLIC_API_BASE_URL` bo'lsa), `dispatch_template`,
    `has_api_key`, `readiness[]`; detalga `linked_courier {id,name,tariff_home,
    tariff_center}`, `dispatch_summary {sent_24h, open, delivered_7d, failed, queued,
    flow}`.
  - **Dizayn bo'shliqlari (2026-12-06):**
    «Oqim» — `dispatchFlow` (`provider_shipments`, raund boshi `meta.queued_at`
    yoki `createdAt` oxirgi N kunda): `assigned`, `sent` (raqam bor yoki
    `sent|cancel_pending|cancelled|cancel_failed`), `accepted`
    (`internal_status` bor va `on the road` emas), `delivered` (sold/paid/
    partly_paid/closed), `cancelled` (cancelled/cancelled (sent)/
    returned_to_market yoki `dispatch_state=cancelled`); `dispatch_summary.flow`
    (30 kun) va `integration.dispatch.flow` (`GET /integrations/:id/dispatch-flow
    ?days=1..365`). **Sinov posilkasi** `integration.dispatch.test`
    (`POST /integrations/:id/dispatch/test`; `POST /integrations/dispatch/test`
    — yaratish tanasi, hech narsa saqlanmaydi): faqat `ldg`/`elchi_standard`,
    `sandbox=true` + `sandbox_api_url` (asosiy API bilan bir xil origin emas),
    API kalit, jo'natuvchi telefoni va SOATO — aks holda 400; sintetik posilka
    (`dispatch/dispatch-test.ts`: `elchi-test-<ts>`, qabul qiluvchi =
    jo'natuvchi, COD 0) `buildCreateRequest` bilan, `assertOutboundUrlSafe` +
    `outboundFetch` (pinned, redirect'siz), ≤ 30 s; buyurtma/posilka/navbat
    yozilmaydi; javob `{ok, http_status, external_ref, tracking_number,
    provider_status, response_excerpt (sirsiz ≤2000), error, template, sandbox,
    request{method,url,body}}` — kompaniya xatosi ham 200; activity-log kalitsiz.
    **Navbat tekshiruvi** `DispatchSweepScheduler` (`DISPATCH_SWEEP_ENABLED`
    sukut true, `DISPATCH_SWEEP_CRON_EXPR` sukut har 10 daqiqa,
    `DISPATCH_SWEEP_LOOKBACK_HOURS` 72 (1..720), `DISPATCH_SWEEP_LIMIT` 200
    (1..500)) → `sweepCarrierDispatch`: faol, `auto_dispatch` yoqiq, kuryeri
    bog'langan ulanishlar; `order.courier.assigned_open_ids` (`assigned_at ≥
    max(now − lookback, ulanish createdAt)`) dan `provider_shipments` da qatori
    YO'Qlari → `enqueueAutoDispatch(…, 'sweep')` (idempotent, qatori borlari
    tegilmaydi). **Kuryer tanlovi** `integration.dispatch.carrier_links`
    (`GET /integrations/dispatch-carriers`, SA/ADMIN/MANAGER/REGISTRATOR):
    `{courier_user_id, integration_id, name, template, auto_dispatch}` —
    `linkedCarrierIntegrations` (30 s kesh), sirsiz. **Tahrirlash:** `PATCH`
    da `api_key`/`api_secret`/`password` almashsa `credentials` JSON'idagi
    shifrlangan nusxa ham almashadi (bo'sh — o'chiriladi); shablon
    `dispatch_config` da `sandbox_api_url`, `sender.address`,
    `sender.branch_id` `null`/`''` bilan tozalanadi (majburiy maydonlar bo'sh
    qiymat bilan o'zgarmaydi).

### investor-service (`investor_schema`)
- **Entities:** `investor`, `investment`, `profit_share`.
- **Patterns:** investor CRUD, investment CRUD + find_by_investor, profit
  create/calculate/find/mark_paid. Read-only-ish portfolio domain.

### notification-service (`notification_schema`)
- **Entities:** `telegram_market`, `notification` (per-recipient inbox row —
  one row per recipient so read-state is per-user; `recipient_id`, `type`
  `{domain}.{event}`, `category`/`priority` enums, `title`/`body`/`data`/`link`,
  `channels`/`delivery` jsonb, `group_key` for dedupe, `is_read`/`read_at`).
- **Inbox engine (`NotificationInboxService`):** generic dispatch + inbox read API.
  - `notification.dispatch` — resolve recipients (`recipient_id` / `recipient_ids` /
    `roles[]` via `identity.user.find_all` paging / `broadcast`) → persist one row
    each (dedupe by `group_key`) → realtime push → optional telegram relay →
    email/sms stubbed. Returns `{dispatched, recipient_ids, channels, telegram}`.
  - `notification.inbox.{list,find_one,unread_count,mark_read,mark_all_read,delete}`
    — all scoped to the caller's `recipient_id` (set by the gateway from the JWT).
  - **Realtime:** first emitter of `{cmd:'realtime.notify'}` to the `GATEWAY` queue
    (socket.io `notification:new` to room `user:<sub>`); best-effort — when
    `RABBITMQ_GATEWAY_QUEUE` is unset the row still persists, push is skipped.
    (identity-service also emits `{cmd:'auth.sessions.kick'}` to the same queue
    since 2026-10-24 — see Sessions › Socket kick. finance-service since
    2026-10-25 via outbox, with `targets` `[{user_id}|{role}|{role,branch_id}]`
    → one socket.io emit to `user:` / `role:` / `branch:<id>:role:<role>` rooms;
    the gateway consumer runs with `noAck: false` — handlers ack manually.)
  - Default channels when omitted: `[in_app, realtime]`. The DB row is the system
    of record regardless of channel outcome. `role`/`broadcast` targeting can't
    reach superadmin/customer (excluded by `identity.user.find_all`) — use
    explicit `recipient_id` for those.
- **Telegram bot (zDUUxyH2 — rewritten, 2026-10-31):** ONE bot, one token
  (`TELEGRAM_BOT_TOKEN`), one core in `apps/notification-service/src/bot/`
  (the old order-bot and group-alert bot were merged, ZlpXb4Wh). Incoming:
  api-gateway `POST /telegram/webhook/:botSlug` → RMQ event
  `notification.telegram.webhook_update` (`TELEGRAM_UPDATE_EVENT`, single
  constant in `libs/common`) on the `NOTIFICATION_BOT` queue → `BotController`.
  Groups and personal chats are linked only with a **one-time deep-link code**
  from the cabinet (`telegram_link_tokens`); the text `group_token-…` form is
  removed (6jXw0DDr). Outgoing messages go through `telegram_outbox`
  (retry, dead-letter, `parts_sent`). Full description, modes, rollout and
  monitoring: [`docs/ops/telegram-bot.md`](ops/telegram-bot.md).
- **Gateway routes:** `GET/PATCH/DELETE /notifications/inbox*` (any authed user,
  own inbox), `POST /notifications/dispatch` (`@Roles(superadmin, admin)`).

### catalog-service (`catalog_schema`)
- **Entity:** `product`. CRUD + `update_own` (market), `delete_by_market`,
  `find_by_ids`. Pushes search index updates; resolves market via identity.
- **fix3 (2026-10-01, gateway):** `GET /product` and `/product/:id` require
  SUPERADMIN/ADMIN/REGISTRATOR/MANAGER/BRANCH/MARKET; a MARKET sees only its
  own products (another `market_id` / product → 403).
- **MH-3 (9fHyFp3y) + hY7uacJu (2026-10-24, migration `1716000000141`):**
  `products` gained `weight_kg numeric(10,3)`, `length_cm/width_cm/height_cm
  int`, `volumetric_enabled bool NOT NULL DEFAULT true`, `barcode
  varchar(512)` and `sku_code varchar(32)` — a STORED generated column
  `'ELC-P-' || lpad(id, GREATEST(6, len), '0')` (never written by the app;
  `UQ_products_sku_code`). All measure columns are NULLABLE (old / partner
  products); CHECKs: weight and each dimension `> 0`, L/W/H all-or-none,
  barcode not blank. `UQ_products_barcode_user_id (barcode, user_id) WHERE
  is_deleted = false AND barcode IS NOT NULL` — one code per market, reusable
  after soft delete, the same EAN allowed in different markets. Barcode rules
  live in `libs/common/src/catalog/product-code.ts`: EAN/UPC/GTIN check digit
  is enforced and GTINs are stored **canonical** (`canonicalGtin`: UPC-A 12 /
  GTIN-14 → 13-digit EAN form, GTIN-8 → 8, indicator GTIN-14 as is; GS1
  DataMatrix/QR → extracted GTIN); an 8-digit scan is EAN-8 or UPC-E
  (`0…` → UPC-E first, `1…` → GTIN-8 first; UPC-E is stored as its expanded
  UPC-A, `04963406` → `0049000006346`), and the UPC-E/EAN-8 ambiguity is
  covered by `productBarcodeEquivalents` in lookups and the duplicate
  check; free QR text kept verbatim; `ELC-P-…` rejected. Measure limits: `libs/common/src/catalog/product-measure.ts`
  (0.001..1000 kg, 1..1000 cm — owner not yet confirmed).
  - HTTP `POST /product`: the 4 measures are **required** (MH-S1, DTO
    `IsDefined`), multipart strings → numbers; `volumetric_enabled` /
    `barcode` optional. `PATCH /product/:id`: all optional, `null` / `''`
    measure → 400 (measures are only replaced). `PATCH /product/my/:id` was
    removed (Pc4CAFdB): product create/delete/update is staff-only
    (superadmin/admin/registrator/manager), market/market_operator read only.
    Service level (`catalog.product.create`) keeps measures optional —
    the `integration-service` partner path may create `{ name, user_id }`.
  - **6tGZzupr (2026-10-30, no migration):** `catalog.product.create` takes
    `{ dto, requester? }` (`remove` pattern). Gateway sends the HTTP user; the
    partner path sends `PRODUCT_SYSTEM_REQUESTER` (`{ id: 'system', roles:
    ['system'], via: 'partner:<id>' }`), so auto-created products are visible
    in `activity_log` (`user_role = 'system'`, `metadata.source`, `via`,
    `needs_measurement`). `market`/`market_operator` requester → 403; no
    requester still works (rolling deploy, `source: 'unknown'`).
    `needs_measurement` is **derived, not stored**
    (`productNeedsMeasurement`, same rule as the engine's `estimated`: no
    weight, or volumetric on and L/W/H missing) — returned on product rows and
    filterable: `GET /product?needs_measurement=true|false`
    (`catalog.product.find_all`); a registrator PATCH clears it. Legacy
    products without measures are included. New RMQ
    `catalog.product.fill_missing_measure { id, dto: { user_id, …measures },
    requester }` fills only NULL measures (a staff value is never replaced;
    other market → 403).
  - `update` and `update_own` use the same field whitelist (name, image_url,
    price, measures, barcode); `update_own` only adds the ownership check.
  - New RMQ `catalog.product.find_by_code {code, user_id?}` → `{data, total,
    matched_by: 'sku_code'|'barcode'|null}` (limit 50; not found → empty, not
    404). Gateway `GET /product/by-code/:code` (declared before `:id`,
    PRODUCT_DETAIL_ROLES): MARKET → own `sub` (other `market_id` → 403),
    MARKET_OPERATOR → assigned market (unassigned → 400), staff/BRANCH →
    optional `market_id`.
  - Search index: `tags` stay `['product']`; codes and measures go to
    `metadata` only (search-service does not scope catalog docs by market for
    unprivileged roles). `findAll` `search` also matches exact `sku_code` /
    canonical barcode.

- **Warehouse module (hY7uacJu, 2026-10-24, migration `1716000000143`)** —
  `apps/catalog-service/src/warehouse/` (registered inside
  `CatalogServiceModule`, not a separate Nest module — a second
  `ActivityLogModule.forService` would double the retention cron). Temporary
  until the marketplace: stock in pieces only, no cost/price.
  - Tables: `warehouses` (one per branch — partial UNIQUE `branch_id WHERE
    NOT is_deleted`; only an ACTIVE REGIONAL/HYBRID branch or the HQ —
    «Markaziy ombor» since Pa1KaXmj: no manager (`manager_user_id` → 400,
    default `null`), default name «Markaziy ombor»; views carry
    `kind: REGIONAL|HQ` derived from the branch, no column; `ACTIVE|PAUSED`,
    CHECK `paused_at` set iff PAUSED; `low_stock_default` 5),
    `warehouse_stock` (UNIQUE `(warehouse_id, product_id)`, `market_id` =
    products.user_id copy, CHECK `on_hand >= 0`, `0 <= reserved <= on_hand`,
    optional `low_stock_threshold`), `stock_movements` (APPEND-ONLY — BEFORE
    UPDATE/DELETE trigger raises 55000; `idempotency_key` UNIQUE; `qty` sign
    CHECK per type: IN/RETURN/MOVE_IN/RESERVE > 0, OUT/MOVE_OUT/RELEASE < 0,
    ADJUST ≠ 0; `on_hand_after`/`reserved_after` snapshot; `ref_type`
    stock_in|inventory|order|move), `stock_reservations` (order bandi:
    RESERVED → RELEASED | OUT → RETURNED, `returned_qty` for partial returns;
    partial UNIQUE `(order_id, product_id) WHERE status IN (RESERVED, OUT)`).
    identity: `admins.can_order_from_warehouse` (default false). The migration
    takes schema names in its constructor (defaults) so the pg spec runs in
    its own schema.
  - Locking (every write is one transaction): order ops take
    `pg_advisory_xact_lock(hashtextextended('catalog.warehouse.order:<id>'))`
    → warehouse row `FOR NO KEY UPDATE` (serialises with pause and other
    writes of that warehouse) → stock rows `FOR UPDATE` in `product_id`
    order → stock delta + movement row. Available = `on_hand − reserved`;
    level `out` (≤0) / `low` (≤ threshold ?? low_stock_default) / `ok`.
  - Admin/read RPCs (`@app/common` `WAREHOUSE_RPC`): `catalog.warehouse.
    {create, update, pause, resume, find_all, find_by_id, find_by_ids, stock,
    movements, lookup, stock_in, inventory, set_threshold, market_stock,
    availability}`. `scope: {branch_id}` (gateway, branch staff — see
    «Access» below) limits to the own branch (foreign → 404; empty/invalid
    scope → 403). Stock-in and
    inventory need an `idempotency_key` (gateway `Idempotency-Key`): same key
    + same lines → previous result `replayed: true`; same key + other lines →
    409 `WAREHOUSE_IDEMPOTENCY_CONFLICT`. Lines by `product_id` or scanner
    `code` (`ELC-P-…` sku_code / canonical barcode, same helpers as
    `catalog.product.find_by_code`); any unresolved/ambiguous/deleted/
    foreign-market line → 400, nothing written. Inventory `counted` is
    absolute, reason required, `counted < reserved` → 409. Binding a factory
    barcode stays `PATCH /product/:id { barcode }`.
  - Order RPCs (wired by order-service `OrderWarehouseService` since
    6kHnNH9j — see order-service «Warehouse fulfillment»; `out` / `release`
    also take `lenient: true` = no-op instead of 409, used by the outbox):
    `catalog.warehouse.resolve_source {region_id|district_id, items,
    market_id?, requester?}` → `{source: WAREHOUSE|HQ, reason, warehouse,
    items, shortages}` (read-only; district → `assigned_region ?? region_id`;
    first ACTIVE warehouse of a regional branch (REGIONAL/HYBRID — the HQ
    «Markaziy ombor» is never a candidate, even with a matching
    `region_id`) in that region with ALL items
    available; else HQ — reasons NO_ITEMS / NO_REGION / NO_WAREHOUSE /
    WAREHOUSE_PAUSED / INSUFFICIENT_STOCK / MARKET_NOT_ALLOWED (market or
    market operator creator and the market switch is off — fail-closed) /
    PRODUCT_INVALID); `reserve {order_id, warehouse_id, items, market_id?,
    actor?}` (all-or-nothing; 409 `WAREHOUSE_STOCK_INSUFFICIENT` +
    `shortages`, `WAREHOUSE_PAUSED`, `WAREHOUSE_ORDER_ALREADY_RESERVED`;
    same warehouse + same items again → `already: true`); `release
    {order_id}` (RESERVED → RELEASED; no reservation → `status: NONE`; OUT →
    409 `WAREHOUSE_ORDER_ALREADY_OUT`); `out {order_id}` (on_hand−, reserved−;
    RELEASED → 409 `WAREHOUSE_ORDER_RELEASED`); `return {order_id, items?,
    idempotency_key?}` (OUT → on_hand+ into the SAME warehouse; RESERVED rows
    are released; partial via `items`; repeat → `skipped`; several partial
    returns need distinct keys); `order_state {order_id}`. Repeats never
    change stock twice (state machine + unique movement keys; pg spec
    proves parallel reserves never oversell).
  - Activity log: `Warehouse` created/updated/status_change,
    `warehouse.stock_in`, `warehouse.inventory`, `WarehouseStock` updated
    (threshold). Order-driven movements are only in `stock_movements`.
  - New env (catalog): `RABBITMQ_BRANCH_QUEUE` (default `branch_queue`),
    `RABBITMQ_LOGISTICS_QUEUE` (default `logistics_queue`) — branch/region
    lookups (30 s in-memory branch cache; HQ id via `branch.find_hq` — found
    id cached for the process lifetime (HQ type is locked, single HQ),
    404/error → 30 s backoff, one shared in-flight request, warmed on
    module init; read paths incl. `find_by_ids` wait at most 500 ms).
  - Gateway `WarehouseGatewayController` — see FRONTEND_CHANGELOG
    2026-10-24 «Ombor moduli» for the HTTP list and roles.
  - **Access (XtcEyQjb, 2026-10-24, migration `1716000000152`):** read
    routes (`GET /warehouses`, `/:id`, `/:id/stock`, `/:id/movements`,
    `/:id/export`) — SUPERADMIN/ADMIN/REGISTRATOR unscoped
    (`WAREHOUSE_GLOBAL_READ_ROLES`); MANAGER/BRANCH/OPERATOR/LOGIST scoped to
    their branch (`branch.user.find_by_user`, fallback JWT `branch_id`, none
    → 403); COURIER/MARKET/MARKET_OPERATOR/CUSTOMER/INVESTOR → 403. Writes
    unchanged (SA/ADMIN). `stock_in` on a PAUSED warehouse → 409
    `WAREHOUSE_PAUSED` (checked under the warehouse row lock, after the
    idempotent replay check; inventory still allowed). Manager not given on
    create, or `manager_user_id: null` on update → first ACTIVE branch
    MANAGER by user id (`WarehouseDirectoryService.
    getFirstActiveBranchManagerId`: `branch_users` MANAGER rows whose
    identity user `status = active`), none → null; branch-service down → 503.
    identity: `admins.can_view_warehouse_stock` (default false) — the market
    toggles it per operator via `identity.market_operator.
    update_warehouse_access` (`PATCH /market-operators/:id/warehouse-access`,
    MARKET only, own operator else 404; activity log
    `identity.market_operator_warehouse_access_changed`); returned in the
    operator view (`GET /market-operators`) and in `identity.user.profile`
    for MARKET_OPERATOR. `GET /market/warehouse-stock` for MARKET_OPERATOR
    requires it (read from `identity.user.find_by_id`), else 403
    `WAREHOUSE_STOCK_FORBIDDEN`. Both codes are in `PUBLIC_ERROR_CODES`.

### analytics-service (no DB)
- Pure aggregator. `analytics.{dashboard,kpi,revenue,report.orders,report.couriers,
  report.finance}` — fans out to order/finance/branch/identity patterns and
  composes role-aware results.
- **fix3 (2026-10-01):** MARKET/MARKET_OPERATOR dashboard `markets` holds only
  the requester's own row (market cut to `{id,name}`; fail-closed `[]`);
  admin/branch dashboard market/courier rows are `{id,name}`;
  `report.couriers` is limited to the requester's own branch couriers for
  MANAGER/REGISTRATOR/BRANCH (empty report when the branch can't be
  resolved); `report.finance` monthly buckets use Tashkent months. (Order
  revenue chart buckets in order-service also use the Tashkent wall clock.)
- **Branch-only courier data (2026-11-04):** the COURIER dashboard leaderboard
  (`topCouriers`, `myRank`, `myRanking`) keeps only active COURIER members of
  the requester's branch (`branch.user.find_by_branch`, fetched in parallel
  with the order parts); no branch → `[]`/`null`, lookup failure →
  `failed_parts: ['topCouriers']`. Branch roles' `couriers` rows are filtered
  the same way (failure → `couriers: null`, `failed_parts: ['couriers']`).
  A branch role with no branch assignment gets a neutral dashboard (zeros,
  empty lists, `branch_assigned: false`, no order-service calls) instead of
  the company-wide one. Dashboard paths (`failClosed`) always resolve the
  branch via `branch.user.find_by_user` (DB), never the JWT `branch_id`, so a
  removed/moved user is not shown the old branch until the token expires.
- **Pickup income (B824gOu5):** order profit (`PROFIT_SQL`) has no pickup money
  by design. SA/ADMIN company dashboard adds `orders.pickup`,
  `orders.pickupIncome` and `orders.profitWithPickup` (`profit` stays equal to
  `sell_profit`; finance down → the fields are absent, `failed_parts:
  ['pickup']`), and `report.finance` adds `pickup` (`null` when finance is down). Branch cuts: none (a fee has
  no branch).

### file-service (MinIO + `file_schema`)
- `file.{upload,get_url,delete,exists,read,find_owner,generate_pdf,generate_qr}`.
  Signed URLs; size/TTL from env.
- **Chunked upload (migr 299):** `file.upload_{start,chunk,status,complete}` ←
  gateway `files/uploads` (roles of the `proof` folder). 1 MB chunks
  are temporary objects `ai-tmp/upload-<id>/<n>` (the only prefix the R2 backup
  skips; swept after 1 h by ai-service); which ones arrived is read from
  MinIO, not from the DB, so an upload resumes after a restart. `complete`
  joins them (~6 MB in RAM at a time) under the key fixed at `start` and is safe
  to repeat. Limits: video 80 MB, image 10 MB. Session belongs to the uploader
  (others get 404); an unfinished session is removed after 24 h.
- **Video compression (migr 299, `video_transcodes`):** every uploaded video
  (chunked or `file.upload`) is queued; one at a time, `nice 19`, ffmpeg → 720p
  H.264/AAC mp4 written over the SAME key. The original stays when the result is
  not smaller (mp4 only — mov/webm are always replaced, not every phone plays
  them), is shorter than the source, a frame is lost, ffmpeg fails, or the
  object changed meanwhile. ffmpeg has its own memory ceiling (container limit −
  220 MB, max 800 MB): 4K 60 fps HDR needs ~420 MB, so it compresses in 1 GB
  (prod) and stays original in 512 MB (staging) without taking the service down. Row stuck in `processing` > 20 min is taken again, 3 attempts.
- `file.read` with `length` returns one range plus `total_size`/`etag`
  (gateway and Telegram DM read large files this way); without it — the whole
  file, only for small ones (catalog, receipts): base64 over RMQ needs several
  times its size in RAM.
- **Proofs in Telegram** (`TelegramDmService.withFiles`, `data.telegram_media`):
  size is known from the first 1 MB range; files over the message budget (49 MB
  in total, photo 10 MB) are not read and the text says how many to open in the
  app. Messages over 4 MB go one at a time per process, so memory does not grow
  with the number of requests (80 MB video: +700 MB before, +6 MB now; worst
  case, 49 MB per message: ~+420 MB — fits 1 GB (prod), tight in 512 MB).
  They are sent by `TelegramDmWorker` from `telegram_dm_jobs` (media lane), not
  in an RMQ handler, so waiting ones block nothing and keep their files.
- **Ownership registry (dgvwZasd B, migr 193):** `file_schema.file_objects`
  (`key` PK, `folder`, `owner_id` varchar — user id or `system`, `owner_role`,
  `owner_branch_id`, `mime_type`, `size_bytes`, `created_at`). Written by
  `file.upload` only when the payload has `owner` (gateway JWT: `POST
  files/upload`, order sell/cancel proof, shift photo, cashbox receipt;
  `system`: shift report); catalog images and generated QR/PDF stay out.
  Row is removed by `file.delete`. A failed registry write never fails the
  upload (no row = legacy rule); `file.find_owner` DB error is an error, not
  "not found". Internal `file.read`/`file.exists` callers (Telegram DM, AI
  receipt/balance check, order proof check) are not gated by the registry.
- **Read rule** (`FileGatewayController.assertCanAccessPrivateKey`, `GET
  files/:key`, `GET files/:key/content`; gateway env
  `FILE_OWNERSHIP_ENFORCE`, default `off` = registry is write-only). With `on`
  a private-prefix key that has a row: SA/admin; the uploader; market/courier
  who is on the order (`order.proof_files`); branch staff (manager,
  registrator, branch, operator) when the order's `branch_id` /
  `holder_branch_id` / `home_branch_id` or the uploader's branch is theirs,
  or they are in the HQ branch. Registry lookup failure → 503, never the
  legacy rule. Key WITHOUT a row (files uploaded before migr 193) → legacy
  rule in both modes (role gate + order owner for market/courier). `GET
  files/signed/:token` is a bearer link and does not consult the registry;
  `shift-check-` / `shift-report-` / `cashbox-receipt-` via `GET files/:key`
  stay SA/admin only.

### search-service (`search_schema`)
- `search_document` index. `search.{index.upsert,index.remove,query}`. Other
  services emit upsert/remove on writes; gateway exposes `GET /search`.

### c2c-service (`c2c_schema`) — internal only
- `listing`, `c2c_order`, `review`, `dispute` with full pattern set, but **no
  gateway controller yet** → not reachable from the frontend. (Registered in
  gateway RmqModule as `C2C` client for future wiring.)

### dispatch-service (`dispatch_schema`) — Elchi Tezkor dispatching (skeleton)

- **What it will own:** Tezkor (same-city COD) dispatching — courier offers,
  assignment, routes, problems, pause switches. Tables/entities, business logic
  and gateway routes come in later Tezkor epics; BE-01 PR-2 adds only the
  service skeleton.
- **Runtime:** `apps/dispatch-service/`, port **3025** (`GET /health` liveness
  via `registerLiveness`), RMQ queue **`dispatch_queue`** (env
  `RABBITMQ_DISPATCH_QUEUE`, Joi default `dispatch_queue`; DLQ topology
  `setupDlqTopology('DISPATCH')`), schema **`dispatch_schema`** (`DB_SCHEMA`
  default; schema created by migration `1716000000305-TezkorFoundation`).
  `DatabaseModule` with no entities (`autoLoadEntities`, nothing registered —
  boots without queries). Env: `dispatchValidationSchema` — every key has a
  default, so the shared `.env.production` needs no new key.
- **Patterns:** `dispatch.health` → `{service:'dispatch-service', status:'ok',
  timestamp}`. Gateway: RMQ client `DISPATCH` (`api-gateway.module.ts`), used
  only by `HealthController` readiness (`SERVICE_HEALTH_PROBES` token
  `DISPATCH`) — no HTTP routes yet. The deploy readiness gate therefore waits
  for it too.
- **Deploy:** container `dispatch-service` in `docker-compose.prod.yml`
  (`x-svc-limits`: mem_limit 1g / reservation 256m, `DB_POOL_MAX=5`,
  healthcheck `:3025/health`), staging override (`x-stg-svc-limits` 512m),
  `deploy.yml` `APP_SERVICES`.

### Elchi Tezkor — dispatch core: shift, GPS, pause (BE-03 PR-A)

- **Migration `1716000000309-TezkorDispatchCore`** (dispatch + identity
  schemas, `IF NOT EXISTS`, `lock_timeout` 5 s, no cross-schema FK):
  - `dispatch_schema.idempotency_keys` (same DDL as order's 1713700000000 —
    `IdempotencyModule.forService()` in dispatch-service).
  - `courier_state` (PK `courier_id`) — `work_state` (`offline | online |
    on_order | break | emergency | blocked`, CHECK: shift states need
    `shift_id`, offline has none), `shift_id`, `device_id`, last GPS
    (`lat/lng/accuracy_m/battery/last_gps_at`, `last_seen_at`),
    `mock_suspected`, `active_city_orders`, `has_returning`, `cash_on_hand`,
    `cod_block_reasons text[]` (CHECK ⊂ 6 reasons), break counters
    (`break_day`, `breaks_used_today`, `break_ends_at`), last preflight
    (`last_preflight jsonb`, `_at`, `_ok`), `app_version`. Partial index on
    (lat,lng) for online/on_order couriers (PR-B selection).
  - `courier_shift` (`UQ_courier_shift_open` — one open shift per courier;
    `end_reason` courier | gps_lost | dispatcher | auto_day_end | blocked;
    `preflight` jsonb incl. server checks at start; online/break seconds,
    `cash_at_end`), `courier_shift_break` (FK shift CASCADE,
    `UQ_courier_shift_break_open`, kind manual | auto_unanswered |
    dispatcher, `planned_end_at`).
  - `courier_location` — `PARTITION BY RANGE (recorded_at)`, PK
    (`courier_id`, `recorded_at`) (= de-dup of offline batches), daily
    partitions `courier_location_pYYYYMMDD` on **Tashkent** day bounds, no
    DEFAULT partition. Function `courier_location_maintain(p_days_ahead=3,
    p_retention_days=90, p_now)` — creates yesterday … today+N, drops
    partitions older than retention (7…3650 days), advisory-locked,
    `RETURNS TABLE(action, partition_name, day)`. up() calls it once.
  - `dispatch_settings` (versioned jsonb, active row with max version ≤ now),
    `dispatch_job` (PK `order_id`), `dispatch_offer` (one pending offer per
    order and per courier) — tables only, logic in PR-B/PR-C.
  - `service_switch` (scope all | express | district; `reason_internal`
    3…1000; `public_text_key`; `started_at`/`ended_at` window, `ended_by`,
    `end_note`), `fraud_signal` (open signal unique per subject/kind/order;
    `occurrences`, `details jsonb`, review fields).
  - `identity_schema.courier_profile` (PK `courier_id`; employment type,
    transport, level, `cash_limit`, `home_branch_id`, thermo bag, sanitary
    book, liability contract, `application_status`, `status`,
    `blocked_until`, encrypted `pinfl_enc` / `payout_card_enc`,
    emergency contact) and `courier_device` (one `approved` device per
    courier). **No onboarding flow yet** — rows are inserted by ops.
- **dispatch-service:** RMQ clients `IDENTITY` / `BRANCH` / `ORDER`
  (`identity.courier_profile.get`, `branch.find_hq`,
  `order.tezkor.settings.list` — cached 30 s / 5 min; stale cache on error).
  `CourierShiftService` (`dispatch.courier.state`, `dispatch.shift.preflight
  | start | end | break_start | break_end`): eligibility = active user +
  approved profile + pilot `tezkor_settings.pilot.hq_couriers_only` (default
  true → `home_branch_id` must equal HQ; NULL denied) → 403
  `TEZKOR_COURIER_NOT_APPROVED` (`reason`). Preflight =
  `evaluateCourierPreflight` (`libs/common/src/tezkor/dispatch.contract.ts`):
  device report + server checks (approved device, account, working hours
  from `calendar` minus `shift_open_lead_minutes`, cash ≤ limit); stored on
  `courier_state`, valid 10 min, must match the device at start. State
  machine — `libs/common/src/tezkor/courier-work-state.ts`
  (`nextCourierWorkState`; shift end with active orders → 409
  `ACTIVE_ORDERS_EXIST`). Breaks: `break_max_per_day` (3) per Tashkent day,
  `break_max_minutes` (30). `CourierLocationService`
  (`dispatch.location.ingest`): ≤ 20 points, sorted/de-duplicated,
  shift-window, accuracy, mock (→ `fraud_signal` `mock_location`, not
  stored) and impossible-jump (`impossible_jump`) filters; one
  `INSERT … unnest … ON CONFLICT DO NOTHING`; missing partition →
  `courier_location_maintain` + one retry. `CourierLocationPartitionScheduler`
  — daily 04:00 Tashkent + on boot (`DISPATCH_PARTITION_SCHEDULER=off`
  disables), retention from `tezkor_settings.storage.gps_retention_days`
  (default 90; settings unreadable → nothing dropped).
  `ServiceSwitchService` (`dispatch.switch.list | set | clear | active`):
  one active switch per scope/district (409
  `SERVICE_SWITCH_ALREADY_ACTIVE`), optional `duration_minutes`.
- **order-service:** `CityPauseGuard` (`src/city/city-pause.guard.ts`) reads
  `dispatch.switch.active` (5 s cache, 1.5 s timeout, stale ≤ 10 min, then
  **fail-open**) — `CityOrderService.create` checks all/express before
  pricing and pickup/dropoff district after → 409 `SERVICE_PAUSED`
  (`scope`, `public_text_key`, generic text). Legacy
  `tezkor_settings.dispatch` pause keys are no longer read.
- **Gateway:** `tezkor-dispatch-gateway.controller.ts` — `/tezkor/courier/*`
  (COURIER; `courier_id` from token; `Idempotency-Key` required for start /
  end / break; `POST /tezkor/courier/locations` has its own per-courier
  throttler `TezkorGpsThrottlerGuard`, env `TEZKOR_GPS_THROTTLE_LIMIT` /
  `_TTL_MS`, and a 5 s RPC timeout) and `/tezkor/dispatch/switches`
  (read: superadmin/admin/dispatcher/senior_dispatcher; write:
  superadmin/admin/senior_dispatcher).
- **Staging:** `anonymize.sql` wipes `courier_location`, clears
  `courier_state` coordinates/preflight, `courier_shift` preflight,
  `fraud_signal.details`, `service_switch.reason_internal`/`end_note`,
  `courier_profile` PII and `courier_device.fcm_token`; `verify.sql` checks
  them.

### Elchi Tezkor — selection, offers, assignment (BE-03 PR-B)

- **Migration `1716000000310-TezkorDispatchOffers`** (dispatch_schema,
  `IF NOT EXISTS`, `lock_timeout` 5 s): `outbox_events` (same DDL as
  1713800000000 — dispatch now uses `OutboxModule.forService`);
  `dispatch_job` columns `pickup_point_id`, `payment_method`, `distance_m`,
  `delivery_fee`, `excluded_courier_ids bigint[]`, `radius_attempts`
  (CHECK ≥ 0), `assignment_ack_at`, `cash_override jsonb`, `cancelled_at`;
  partial index `IDX_dispatch_offer_pending_expires` (pending offers by
  `expires_at`). No new PII (coordinates of pickup/dropoff are copies of
  order data; staging anonymize unchanged).
- **Contracts** (`libs/common/src/tezkor/dispatch-offer.contract.ts`, pure):
  `evaluateDispatchCandidate` — design 3.2 step-1 filter, collects every
  reason (`not_on_shift`, `not_available`, `gps_stale`,
  `device_not_approved`, `profile_not_approved`, `pilot_hq_only`,
  `transport_size`, `foot_too_far`, `thermo_required`, `cod_blocked`,
  `cash_limit`, `busy`, `express_busy`, `pending_offer`, `excluded`,
  `outside_radius`, `after_cutoff`; `mock_suspected` is **not** a reason —
  owner 2026-12-22). `classifyManualAssign` (hard: COD block → 409
  `TEZKOR_COD_BLOCKED`, transport → 409 `TEZKOR_TRANSPORT_SIZE_MISMATCH`,
  shift/state/profile/device/busy → 409 `TEZKOR_COURIER_NOT_ELIGIBLE`;
  soft (overridable): `gps_stale`, `outside_radius`, `excluded`,
  `after_cutoff`; cash limit: reason + senior_dispatcher/admin/superadmin,
  ≤ `cash_override_max_pct` over the limit). `dispatchScore` = w_eta·ETA_min
  + w_rating·(5 − rating) + w_today·orders_today − w_acceptance·acceptance
  (weights in `dispatch_settings`), `rankDispatchCandidates`,
  `planDispatchRadius` (3 → 5 → 8 km; `attempts_per_radius` auto offers per
  step; no candidates → next step at once), `dispatchEscalateAt`
  (standard 10 / express 5 min), `buildDispatchEarningSnapshot`
  (`tariff_pending` — courier tariff components do not exist yet).
  `DispatchSettings` gained PR-B keys (TTLs, radius steps, escalation,
  staff ack, GPS freshness, max active, foot max km, override %, weights).
- **dispatch-service** (`src/offers/`):
  - `DispatchJobService` — `dispatch.city_order.created` → `dispatch_job`
    (`INSERT … ON CONFLICT (order_id) DO NOTHING`; payload is the full
    `CityDispatchSnapshot`, older events fall back to
    `order.city.dispatch_snapshots` RPC); `.cancelled` → pending offer
    withdrawn / assigned courier released, job `cancelled`; `reconcile()`
    (bounded pages of 100).
  - `DispatchTickService` (J-01, 1 s, `DISPATCH_TICK=off` disables, off in
    `NODE_ENV=test`): due job `FOR UPDATE SKIP LOCKED` (priority, then
    `next_action_at`), one SAVEPOINT per job (error → retry in 10 s); expired
    offer → `expired` + next candidate; T-03 once at `escalate_at` (radius →
    max, search continues, outbox `order.city.escalate`, push to
    dispatchers); staff courier → forced assignment (`assignment_ack_due_at`
    = now + `staff_ack_seconds`), self-employed → `dispatch_offer`
    (`offer_ttl_seconds`, `earning_snapshot`, `score` breakdown).
  - `DispatchCandidateService` — bounding-box SQL on `courier_state`
    (on shift, fresh GPS, no pending offer, not excluded, never offered on
    this job), identity profile (30 s cache), filter, top
    `matrix_top_n` → `YandexMatrixClient` (`YANDEX_ROUTER_API_KEY`,
    1.5 s timeout, 60 s cache, never logs the key) else straight line ×1.4
    by transport speed.
  - `DispatchOfferService` (RPC `dispatch.offer.current | accept | reject`,
    `dispatch.order.ack | decline`, `dispatch.job.list | get |
    assign_manual`, event `dispatch.courier.cod_block_changed`). Accept /
    reject / ack / decline / manual assign are idempotent
    (`runDispatchIdempotent`).
  - **Race safety:** lock order `dispatch_job` → `courier_state` →
    `dispatch_offer`; conditional `UPDATE`s on `courier_state`
    (`pending_offer_id IS NULL`, active < max) + partial unique indexes
    (one pending offer per order / per courier); TypeORM returns
    `[rows, count]` for `UPDATE … RETURNING` — read via `returnedRows`.
  - Outbox targets: ORDER (`order.city.*` — persistent, infinite retries;
    order handlers are state-idempotent and ACK permanent mismatches) and
    GATEWAY (`realtime.notify`, fire-and-forget; disabled when
    `RABBITMQ_GATEWAY_QUEUE` is empty). Realtime events:
    `tezkor.offer.new`, `tezkor.offer.withdrawn`, `tezkor.order.assigned`,
    `tezkor.order.cancelled` (courier `user:<id>`),
    `tezkor.dispatch.escalated` (dispatcher roles).
- **order-service** (`src/city/city-dispatch-sync.*`):
  `order.city.assign` (T-04, actor courier/system/dispatcher/
  senior_dispatcher; sets `assigned_courier_id`, `assigned_at`,
  `courier_earning_snapshot`; already assigned → `applied:false`; order
  cancelled meanwhile → re-enqueues `dispatch.city_order.cancelled`
  `resync:true`), `order.city.unassign` (T-05, reason required),
  `order.city.escalate` (T-03), `order.city.assignment_ack`,
  `order.city.dispatch_snapshots` (by ids ≤ 100 or searching/escalated
  cursor page ≤ 100). `dispatch.city_order.created` now carries the full
  snapshot (pickup/dropoff coordinates, COD, declared value, food flag,
  distance, delivery fee).
- **Gateway** (`tezkor-dispatch-offers.controller.ts`): `/tezkor/courier/
  offers/current`, `offers/:id/accept|reject`, `orders/:id/ack|decline`
  (COURIER, `Idempotency-Key` optional) and `/tezkor/dispatch/jobs`,
  `/:orderId`, `/:orderId/assign` (superadmin/admin/dispatcher/
  senior_dispatcher; key required for assign).
- Background jobs and manual mode — see PR-C below.

### Elchi Tezkor — background jobs, manual mode (BE-03 PR-C)

- **Migration `1716000000311-TezkorDispatchJobs`** (dispatch_schema,
  `IF NOT EXISTS`, `lock_timeout` 5 s): `dispatch_runtime(key PK, value
  jsonb, updated_at)` — job heartbeats (`heartbeat:<job>`), manual-mode
  lease (`manual_mode`), J-08 report (`day_end:<YYYY-MM-DD>`);
  `dispatch_job.ack_escalated_at` + partial index `IDX_dispatch_job_ack_due`;
  `courier_state.gps_alert_stage` (0 none / 1 alert / 2 escalated, CHECK),
  `gps_alert_at`, `gps_alert_escalated_at`, `gps_alert_acked_at`,
  `gps_alert_acked_by` + partial index `IDX_courier_state_gps_alert`.
  No new PII.
- **Contracts** (`libs/common/src/tezkor/dispatch-jobs.contract.ts`, pure):
  `gpsSilenceAction` (none | offline | alert | escalate | restore),
  `dispatchDayEnd` (due from `calendar.work_end`, after midnight still
  yesterday until `work_start − shift_open_lead_minutes`),
  `dispatchHealthVerdict` (`tick_disabled`, `tick_stale`, `queue_lag`),
  `nextAutoDispatchState` (hysteresis 2), `dispatchFlagOff`, cron table,
  `TezkorSystemStatusView`. `DispatchSettings` gained
  `unanswered_break_threshold` (3), `auto_break_minutes` (15),
  `gps_silent_offline_minutes` (5), `gps_silent_alert_minutes` (5),
  `gps_silent_release_minutes` (10), `health_tick_stale_seconds` (30),
  `health_max_lag_seconds` (60). T-05 actors now include `system`.
- **dispatch-service** (`src/jobs/`):
  - `DispatchJobsScheduler` — `CronJob` (`Asia/Tashkent`) per job; per-run
    in-replica guard + `DispatchRuntimeService.runExclusive`
    (`pg_try_advisory_lock(hashtext('<table>:<job>'))` on a dedicated
    connection → one runner across replicas); heartbeat row after each
    run, error → log + Sentry + error heartbeat. Env: `DISPATCH_JOBS=off`
    (all), `DISPATCH_J02|J06|J07|J08=off` (one); all off in
    `NODE_ENV=test`.
  - `DispatchBackgroundService` (each courier/job in its own transaction,
    `FOR UPDATE SKIP LOCKED`, conditional updates, `returnedRows`):
    - **J-06** every 10 s: assigned + unacked + `assignment_ack_due_at`
      passed → `ack_escalated_at` (once), push
      `tezkor.dispatch.ack_overdue` to dispatcher roles. No auto-unassign —
      dispatcher decides (unassign RPC below); job list `ack_overdue`
      filter, overdue first.
    - **J-02** every 30 s (E-05): silent = `COALESCE(last_seen_at,
      state_changed_at)`. Free online courier ≥ `gps_silent_offline_minutes`
      → `gps_lost` transition, offer withdrawn, shift closed (`gps_lost`).
      Courier with orders/cash ≥ `gps_silent_alert_minutes` → stage 1, push
      `tezkor.dispatch.gps_alert {stage: alert}`; +`gps_silent_release_minutes`
      → stage 2: orders still `assigned` on the order side (snapshot RPC;
      failure → retry next run) go back to search (job `searching`, courier
      excluded, `order.city.unassign` actor `system`, `reason_code
      gps_lost`, courier push `tezkor.order.unassigned`); picked-up orders
      stay → `senior_required`. GPS back / shift closed → restore (push
      `stage: restored`). Auto-block and «kechikmoqda» to market/recipient —
      later epics.
    - **J-07** every 30 s: `consecutive_unanswered ≥
      unanswered_break_threshold` on shift (online / on_order) → break
      `kind auto_unanswered` (`planned_end = now + auto_break_minutes`),
      offer withdrawn, counter 0, push `tezkor.courier.state {reason:
      auto_unanswered}`; due breaks end (`auto_timeout`) → `by_orders`
      state, push `{reason: break_timeout}`.
    - **J-08** every minute (works once `work_end`, default 21:00, passed):
      free online/break couriers → shift closed (`auto_day_end`, push
      `{reason: day_end}`); E-18 report once per date in `dispatch_runtime`
      (searching/offered jobs, assigned jobs, couriers with orders) +
      push to couriers with orders (`day_end_finish_orders`) + dispatcher
      push `tezkor.dispatch.day_end`. New offers already stop after
      `work_end` in J-01 (PR-B).
  - Offer withdraw reason `courier_unavailable` (`withdrawUnavailableOffer`)
    when a courier with a pending offer goes to break (manual or J-07),
    ends the shift, goes offline (J-02/J-08) or GPS-silent (J-02 alert);
    J-01 re-offers the job at once (offered job without a pending offer is
    due).
  - `DispatchSystemService` RPC: `dispatch.system.health` (verdict, tick
    heartbeat age, queue lag, job counts, heartbeats, manual mode),
    `dispatch.system.manual_mode {on, lease_seconds, reason}`,
    `dispatch.gps_alert.list | ack`, `dispatch.day_end.get`;
    `dispatch.job.unassign` (dispatcher T-05, only while order
    `city_status = assigned`, 409 `TEZKOR_UNASSIGN_NOT_ALLOWED`).
  - **Manual mode (DP-09):** lease in `dispatch_runtime.manual_mode`; jobs
    created while it is active get `mode = manual` (J-01 skips them);
    lease end (gateway `on:false`, or expiry noticed by the J-01 reconcile
    step) → manual searching/offered jobs back to `auto`,
    `next_action_at = now`. Event `dispatch.city_order.assigned` (from
    order-service) → `adoptAssigned`: job `assigned`, `mode manual`,
    `assigned_by dispatcher`, courier occupied, conflicting pending offer /
    previous courier released. Reconcile also adopts orders assigned on the
    order side while the job is still searching (unless that courier is in
    `excluded_courier_ids`).
- **order-service** (`src/city/city-manual-assign.*`):
  `order.city.assign_manual` — dispatcher/senior/admin; checks with what
  exists without dispatch: identity `courier_profile` (approval, block,
  device, transport ↔ size, foot distance, thermo bag, pilot HQ, staff COD,
  cash limit ↔ order exposure), active orders from `city_order`; rules =
  `classifyManualAssign`. Not checked (`unchecked[]` in the reply): shift,
  GPS, cash on hand, finance COD block (no finance courier-cash RPC). T-04
  with `meta.manual_mode`, outbox `dispatch.city_order.assigned` (full
  snapshot). Self-employed couriers are assigned directly (no offer).
  `order.city.manual_queue` — searching/escalated orders, oldest first.
- **Gateway:** `TezkorSystemStatusService` (J-35, every 10 s, 3 s RPC
  timeout, hysteresis 2; on only when `TEZKOR_ENABLED` and
  `TEZKOR_HEALTH_MONITOR` ≠ `off`, never in tests) — `auto_dispatch` on/off,
  push `tezkor.system.status` to dispatcher/senior/admin/superadmin rooms on
  change; while off it refreshes the dispatch lease every check and routes
  `POST /tezkor/dispatch/jobs/:orderId/assign` → `order.city.assign_manual`,
  `GET /tezkor/dispatch/jobs` (no status / `searching`) →
  `order.city.manual_queue`. New routes: `GET /tezkor/system/status`,
  `POST /tezkor/dispatch/jobs/:orderId/unassign` (key required),
  `GET /tezkor/dispatch/gps-alerts`,
  `POST /tezkor/dispatch/couriers/:courierId/gps-alert/ack`,
  `GET /tezkor/dispatch/day-end?date=`.
- **Open:** finance COD block / cash on hand in manual mode; J-02
  auto-block and late notices (epics 6/11); T-25 lost; Telegram N-30;
  SMS/TG/fiscal health in `system/status`.

### Elchi Tezkor — foundation (BE-01, `TEZKOR_ENABLED`)

Same-city COD delivery («Elchi Tezkor», TZ v0.2). BE-01 adds only the
foundation; hub (regional) flows are unchanged. Contracts:
`libs/common/src/tezkor/` (`approval.contract.ts`, `settings.contract.ts`).

- **Feature flag:** gateway env `TEZKOR_ENABLED` (Joi boolean, default
  `false`). `TezkorEnabledGuard` (`apps/api-gateway/src/tezkor/`) → every
  `/tezkor/*` route answers 404 `Cannot <METHOD> <path>` while off (global
  `JwtAuthGuard` still runs first → 401 without a token). Rollback = flag off.
- **Migration `1716000000305-TezkorFoundation`:** 6 role enum values,
  `BranchUserRole` CASHIER/HEAD, `admins.legal_form` / `admins.inn`,
  `CREATE SCHEMA dispatch_schema` (empty — dispatch-service epic; also in
  `scripts/init-schemas.sql`, `db-prepare.ts`, staging anonymize lists),
  `order_schema.tezkor_settings`, `finance_schema.approval_request`; seeds
  `tezkor_settings` `pilot` v1 `{"hq_couriers_only": true}` (system row,
  `approval_id`/`created_by` NULL). down() drops tables/columns/schema; enum
  values stay.
- **`finance_schema.approval_request`** (finance-service, entity
  `ApprovalRequest`): generic 2-step approval. `kind` CHECK (`t1_paid`,
  `day_close`, `compensation`, `rollback`, `act_close`, `tariff_change`,
  `settings_change`, `level_config`, `deposit_deduction`, `courier_payout`,
  `click_payme`), `entity_type`/`entity_id`, `payload` jsonb, `reason` NOT
  NULL, `status` `pending`→`approved`|`rejected`|`cancelled`, `requested_by/at`,
  `approved_by/at`, `reject_reason`, `decided_by/at` (any terminal transition);
  CHECK `approved_by <> requested_by`; idx (status, kind), (entity_type,
  entity_id). Service `tezkor-approval/` — `finance.tezkor.approval.create`
  (reason 3–1000; `single_pending` → advisory lock + 409
  `APPROVAL_PENDING_EXISTS` `approval_id`), `.list` (status/kind/entity
  filters, `{items, pagination}`), `.get`, `.approve`, `.reject` (reason),
  `.cancel` (requester only, 403 `APPROVAL_NOT_REQUESTER`). Rules (row lock,
  one transaction): requester ≠ approver → 403 `APPROVAL_SAME_USER`; approver
  role by kind (`TEZKOR_APPROVAL_APPROVER_ROLES`: settings/tariff/levels —
  admin+superadmin, money kinds — finance+superadmin) → 403
  `APPROVAL_ROLE_FORBIDDEN`; only `pending` changes → 409
  `APPROVAL_NOT_PENDING` `status`; the same user repeating the same decision →
  200 `idempotent: true`, nothing re-written; every transition →
  `activity_logs` via `logWithin` (entity `TezkorApproval`).
- **Extension point — `TezkorApprovalExecutors`** (kind → executor, runs INSIDE
  the approve transaction): only `settings_change` is wired (outbox
  `ORDER / order.tezkor.settings.apply`). A kind without an executor cannot be
  created (400 `APPROVAL_KIND_NOT_SUPPORTED`) — later epics register theirs
  (finance kinds write with the same `manager`; other services via outbox +
  idempotent handler keyed by `approval_id`).
- **`order_schema.tezkor_settings`** (order-service, entity `TezkorSettings`):
  versioned no-deploy settings; `group` CHECK (`calendar`, `cutoff`,
  `cash_deadlines`, `registry`, `retry`, `geofence`, `control_thresholds`,
  `sms`, `storage`, `pilot`, `dispatch`), `version`, `payload` jsonb (object),
  `effective_from`, `approval_id`, `created_by`, `created_at`, `is_active`;
  partial UNIQUE one active row per group, UNIQUE (group, version), UNIQUE
  `approval_id`. Patterns `order.tezkor.settings.list` / `.get` (active or code
  default `TEZKOR_SETTINGS_DEFAULTS` with `is_default: true`, + versions) /
  `.propose` (validates group + payload — `checkTezkorSettingsPayload`, `pilot`
  strict `{hq_couriers_only: boolean}`, others any snake_case object ≤16 KB —
  then `finance.tezkor.approval.create` kind `settings_change`,
  `single_pending`, no retry; finance errors forwarded as-is) / `.apply` (finance
  outbox only: group advisory lock, idempotent by `approval_id`, old row
  `is_active=false`, new version `max+1` active, `effective_from` = approval
  time, audit `TezkorSettings`). Payload is the FULL group value (no partial
  update). Scheduled (future `effective_from`) activation — not yet.
- **Gateway routes** (`apps/api-gateway/src/tezkor/`, tag `Tezkor`):
  `GET /tezkor/approvals` (filters, `*_by_name` enrichment), `GET
  /tezkor/approvals/:id`, `POST /tezkor/approvals/:id/approve` | `/reject`
  (body `{reason}`) | `/cancel` — roles superadmin, admin, finance,
  senior_dispatcher (per-kind rules in finance). `GET /tezkor/admin/settings`,
  `GET /tezkor/admin/settings/:group` (+ `pending` open approval, fail-open) —
  superadmin, admin, finance; `POST /tezkor/admin/settings/:group` (body
  `{payload, reason}`) → 201 approval — superadmin, admin. Error codes in
  `PUBLIC_ERROR_CODES`: `APPROVAL_*`, `TEZKOR_SETTINGS_GROUP_INVALID`,
  `TEZKOR_SETTINGS_PAYLOAD_INVALID` (`field`).

### Elchi Tezkor — city order model (BE-02 PR-A)

Data model + status machine only — no RMQ pattern, gateway route, quote or
UI flow yet (PR-B / PR-C). Nothing writes these tables in production until
PR-B; every existing order is `delivery_mode = 'hub'` and hub behaviour is
unchanged.

- **Migration `1716000000306-TezkorCityOrderModel`** (hand-written SQL,
  `lock_timeout` 5 s, idempotent, no `CONCURRENTLY` — prod runs pending
  migrations in one transaction). Existing big tables get catalog-only DDL:
  `orders.delivery_mode varchar(8) NOT NULL DEFAULT 'hub'` +
  `CHK_orders_delivery_mode` (`NOT VALID`) + partial index
  `IDX_orders_delivery_mode_city (market_id, "createdAt") WHERE
  delivery_mode = 'city'` (one scan of `orders`, ~1 s); `order_items` +
  nullable `unit_price`, `line_total` (numeric 20,2), `mxik_code`
  varchar(17), `unit_code`, `vat_rate` numeric(5,2), `marking_code`,
  `is_discount_line`; `catalog_schema.products` + `mxik_code`, `unit_code`,
  `vat_rate`, `has_marking` (default false); `logistics_schema.districts` +
  `polygon` jsonb (GeoJSON; entity `select: false` — read it explicitly).
  New CHECKs on those tables are `NOT VALID`.
  down() refuses while any `delivery_mode = 'city'` row exists.
- **New `order_schema` tables** (order-service entities, registered in
  `order-service.module.ts`): `city_order` (1:1 with `orders`, PK/FK
  `order_id` ON DELETE CASCADE; `market_id` copy; `city_status` 16 values,
  `version` optimistic lock, `closed_at` ⇔ terminal (CHECK); service /
  pickup / recipient / payment / frozen price / exception policy /
  assignment / secrets (`*_hash`, `*_enc`) / handover / fail / return /
  cancel / waiting columns), `city_order_status_log` (APPEND-ONLY trigger
  `TRG_city_order_status_log_append_only`, `UNIQUE (order_id, version)`,
  `transition_id`, actor, reason, GPS, device time, request id, meta),
  `city_order_photo` (`file_key` = MinIO key, not a file id),
  `city_order_call_log`, `city_order_change` (`old`/`new` jsonb),
  `city_order_request` (one OPEN request per `(order_id, kind)`),
  `city_order_draft`, `pickup_point` (soft delete `deleted_at`).
  Value lists are varchar + CHECK; `CITY_ORDER_ENUMS_306` in the migration
  is spec-checked against `@app/common` lists.
- **New `logistics_schema` tables** (logistics-service entities):
  `city_tariff_version` (versioned `city_km` tariff, `params` jsonb, `UNIQUE
  version`, `UNIQUE approval_id`), `city_fallback_distance` (PK `(from, to)`
  district, FK `districts` CASCADE), `service_area` (GeoJSON polygon,
  `(name, version)` unique).
- **Status machine** — `libs/common/src/tezkor/city-status.ts` (pure):
  `CityStatus` (16; terminal `delivered`, `returned`, `cancelled`, `lost`,
  `replaced`), `CITY_TRANSITIONS` T-01…T-27 (`from[]`, `to`, actor roles
  `system`/`market`/`courier`/`dispatcher`/`senior_dispatcher`/`finance`/
  `branch_cashier`, required inputs, `orderStatusEffect`,
  `orderStatusGuard`). Only exit from a terminal status: T-26 (finance
  correction `delivered → at_dropoff`). `assertCityTransition(from, to,
  actor, transitionId?)` throws `CityStatusTransitionError` → 409
  `CITY_STATUS_TRANSITION_NOT_ALLOWED` (`from_status`, `to_status`).
  `CITY_STATUS_ORDER_STATUSES` maps `city_status` → allowed `orders.status`
  (`orders.status` changes only at money points: pickup → `waiting`,
  delivered → `sellOrder`, failed/returning → `cancelOrder`, returned →
  `markReturnedToMarket`, T-26 → `waiting`).
- **Applier** — `apps/order-service/src/city/city-order-transition.service.ts`
  (`CityOrderTransitionService.apply(command, manager?)`): reads the row,
  checks `version` (409 `CITY_ORDER_VERSION_CONFLICT` with
  `current_version`, `city_status`), checks the table, required `reason`
  (any actor) / GPS (courier) → 400 `CITY_TRANSITION_INPUT_REQUIRED`
  (`field`), then `UPDATE … SET city_status, version = version + 1,
  closed_at WHERE order_id AND version = expected` (0 rows → 409) and
  inserts the status-log row in the SAME transaction. Returns
  `order_status_effect` — the caller (PR-B) applies it to `orders` in that
  transaction; the applier never touches `orders`. `logCreated` writes the
  T-01 row. Not exposed over RMQ yet (`TEZKOR_CITY_ORDER_CMD` names are
  reserved). Error codes are in `PUBLIC_ERROR_CODES`.
- **Hub guard (`delivery_mode`) — DONE in PR-B** (see «BE-02 PR-B» below for
  the per-place list).

### Elchi Tezkor — market cabinet API (BE-02 PR-B)

Market-facing city orders: quote, create (T-01 → T-02), list/detail, edit
(M-14), cancel (T-10), pickup points, drafts. All gateway routes are
`/tezkor/*` behind `TezkorEnabledGuard` (404 while `TEZKOR_ENABLED=false`),
roles `market` + `market_operator`; `market_id` ALWAYS comes from the token
(market = `sub`) or operator membership (`?market_id=` only picks among the
operator's active markets — foreign → 403, ambiguous write → 400; a body
`market_id` is rejected by the whitelist pipe). Other market's order → 404
`CITY_ORDER_NOT_FOUND`. No migration (tables from 306).

- **Gateway** (`apps/api-gateway/src/tezkor/tezkor-city-gateway.controller.ts`,
  DTOs `tezkor-city.dto.ts`, scope helpers `tezkor-market-scope.ts`):
  `POST /tezkor/quote`; `POST /tezkor/orders` (Idempotency-Key REQUIRED);
  `GET /tezkor/orders` (`status` csv, `from`/`to` Tashkent dates, `search`:
  id / phone digits ≥ 4 / `market_order_ref` / recipient name, `page`,
  `limit ≤ 100`); `GET /tezkor/orders/:id` (+ items, status log, changes);
  `PATCH /tezkor/orders/:id` (key); `POST /tezkor/orders/:id/changes/:changeId/confirm|reject`
  (key); `GET /tezkor/orders/:id/cancel/preview`; `POST /tezkor/orders/:id/cancel`
  (key, `reason_code` required); `GET|POST /tezkor/pickup-points`,
  `GET|PATCH|DELETE /tezkor/pickup-points/:id`; `GET|POST /tezkor/drafts`,
  `GET|PATCH|DELETE /tezkor/drafts/:id`, `POST /tezkor/drafts/:id/submit` (key).
  Idempotency-Key → `idem:<user>:<sha256>` (`resolveOrderCreateRequestId`);
  order-service wraps the mutating handlers in `executeIdempotent`
  (prefix `tezkor`, binding = pattern + id + payload fingerprint).
- **RMQ** (`TEZKOR_CITY_ORDER_CMD`, order-service `city/city-order.controller.ts`):
  `order.city.quote|create|get|list|update|change_confirm|change_reject|cancel_preview|cancel`,
  `order.city.pickup_point_list|get|create|update|delete`,
  `order.city.draft_list|get|create|update|delete|submit`. order-service →
  logistics `logistics.city.quote` (`TEZKOR_CITY_LOGISTICS_CMD.quote`), →
  identity `identity.market.tezkor_requisites` (`legal_form`, `inn`).
  Outbox → DISPATCH (`dispatch_queue`): `dispatch.city_order.created` /
  `dispatch.city_order.cancelled` (dispatch-service ACKs only; dispatch logic
  is a later epic). These are in order-service `fireAndForgetPatterns`
  (`dispatch.city_order.*`): a slow/down dispatch-service must not stall the
  sequential outbox (FINANCE money events behind it). The message still sits
  in the durable `dispatch_queue`; BE-03 PR-B's dispatch-side sweeper
  (`DispatchJobService.reconcile`, every ~15 s) opens jobs for `searching`
  orders without one and closes jobs whose order was cancelled.
- **Planner statistics:** migration `1716000000308-AnalyzeOrdersDeliveryMode`
  runs `ANALYZE order_schema.orders (delivery_mode)` — 306 added the column
  metadata-only (no `pg_statistic` row), and the PR-B hub filters
  (`delivery_mode = 'hub'`) would otherwise be estimated at ~0.5% and flip
  hub list/analytics joins to nested loops until autoanalyze.
- **Pricing** (`libs/common/src/tezkor/city-pricing.ts` pure +
  logistics `city-pricing/`): ACTIVE `city_tariff_version` (approved,
  `effective_from ≤ now`, newest) — none / incomplete params → 409
  `CITY_TARIFF_NOT_CONFIGURED` (`field`); no active `service_area` → 409
  `CITY_SERVICE_AREA_NOT_CONFIGURED`; pickup/dropoff outside → 409
  `OUTSIDE_SERVICE_AREA` (`field`). Distance: Yandex Router
  (`YANDEX_ROUTER_API_KEY`, optional, 3 s timeout, key never logged) →
  `city_fallback_distance` (district → district) → straight line ×
  `straight_line_coefficient` (default 1.4); `price_needs_review` = not
  Yandex. Max = min(tariff, area) `max_distance_km` → 409 `DISTANCE_TOO_LONG`.
  Fee = max(base + started-km × per_km, min_price) + size surcharge, ×
  express coefficient, + COD commission % of goods (cash). `quote_id` =
  HMAC-signed snapshot (`q1.<payload>.<mac>`, key from `ACCESS_TOKEN_KEY`,
  TTL 15 min, bound to market/point/dropoff/size/level) — create with it
  keeps the quoted price; expired / tampered / other data → 409
  `CITY_QUOTE_EXPIRED` (`reason`).
- **Create guards (T-01, before the transaction):** pickup point own +
  active (404 `PICKUP_POINT_NOT_FOUND` / 409 `PICKUP_POINT_INACTIVE`);
  `tezkor_settings.dispatch.service_paused|express_paused` → 409
  `SERVICE_PAUSED` (`scope`); requisites → 409 `MARKET_REQUISITES_PENDING`
  (`field`); `tezkor_settings.calendar` / `cutoff` + point `work_hours`
  (Tashkent) → 409 `TEZKOR_CUTOFF_PASSED` / `PICKUP_POINT_CLOSED`
  (`reason`, `draft_allowed: true`); COD / declared value > 5 000 000 →
  409 `COD_LIMIT_EXCEEDED` / `DECLARED_VALUE_LIMIT_EXCEEDED` (`max`). Items:
  1–100 lines, MXIK (17 digits) required for cash non-discount lines.
  NOT yet checked (source tables don't exist — `HOOK` comment in
  `CityOrderService.create`): oferta acceptance, market `tezkor_status`
  (`MARKET_TEZKOR_SUSPENDED`), exit request, negative balance, virtual cash.
- **Create transaction** (`CityOrderService.create`): advisory lock per
  (market, request key) → replay lookup (T-01 log `request_id`, 48 h) →
  `pickup_point FOR SHARE` → `orders` (`delivery_mode='city'`, `new`,
  holder MARKET, `customer_id` sentinel `0`, `total_price` = COD,
  `market_tariff` = fee, `to_be_paid` 0) → `order_items` → `city_order`
  (frozen `fee_breakdown` incl. cancel policy) → T-01 + T-02 log → outbox.
  Retry with the same key → 200 `idempotent_replay: true`, same order.
- **Edit (M-14)** `order.city.update`: pre-pickup statuses — recipient,
  courier note / comment, items, dropoff (size / service level are not
  editable); post-pickup (`picked_up`,
  `at_dropoff`) — note + items with COD DECREASE only (increase → 400
  `CITY_COD_INCREASE_NOT_ALLOWED`); others → 409 `CITY_ORDER_NOT_EDITABLE`.
  Address change that moves the price → `city_order_change`
  `pending_market` (15 min) → confirm/reject; others applied at once.
- **Cancel (T-10)**: preview `{cancellable, cancel_fee, rule, grace_until}`
  — free before assignment / within `cancel_grace_minutes`, then
  `late_cancel_fee`; `at_pickup` → `call_fee`; `pickup_failed` → free.
  Cancel = transition T-10 + `orders.status new → cancelled` (WHERE
  `status='new' AND delivery_mode='city'`, else 409) + `cancel_fee`,
  `cancelled_reason`, `cancelled_by_role` + outbox, one transaction.
- **Pickup points** (`CityPickupPointService`, ≤ 50 per market): soft
  delete; delete / deactivate with open orders (`closed_at IS NULL`) → 409
  `ACTIVE_ORDERS_EXIST` (`count`). Staff Telegram link — later epic.
- **Drafts** (`CityOrderDraftService`, ≤ 200 open, payload ≤ 32 KB):
  submit = the SAME create path; draft row locked and closed
  (`submitted_order_id`) inside the create transaction; again → 409
  `CITY_DRAFT_ALREADY_SUBMITTED` (`order_id`). J-18 reminder — BE-11.
- **Env:** `YANDEX_ROUTER_API_KEY` (logistics, optional, empty → fallback);
  order-service `RABBITMQ_DISPATCH_QUEUE` (default `dispatch_queue`).
- **Hub guard (`delivery_mode`)** — city orders never enter hub flows:
  - order-service `buildOrderListQuery` (`OrderListQuery.delivery_mode`,
    default `hub`, `all` = no filter, `city`): `findAll` / `order.find_all`,
    `find_all_enriched` (+ Excel), `statusCounts`, `findNewOrdersByMarket`,
    `findCancelledOrdersByMarket`, `findAllExternal`, `courierOrderCounts`.
    Hub-only: `findNewMarkets`, `getIntakeProgress`, `findCancelledMarkets`,
    `new_incoming`, `findExternalSources`, `handoverBatchBaseQuery`,
    `countMarketHandoverCandidates`, `visibleExtraCostQuery`, transfer-batch
    «batch all» / `bulkAssignBatch`, cancel daily digest, courier hold
    (`summary`, `warnedToday`, `markDue`), integration views
    (`courierHeldSummary`, `marketFlowCounts`), external batch counts,
    customer segments, 20/25 analytics queries. City kept: `postOrderTotals`,
    `findById` / `findByQr`, `getMarketStat`, `getMarketSaleAmounts`,
    operator stats (`getOperatorOrderCounts`, `getOperatorSoldOrders`,
    `getTopOperatorsByMarket`).
  - 409 `CITY_ORDER_HUB_FLOW_FORBIDDEN` (`order_id`) before any write:
    `receiveNewOrders`, `receiveExternalByScan`, QR market handover,
    `updateFull` new → received (`HUB_ONLY_STATUS_TRANSITIONS`), explicit
    city order in a transfer batch; logistics `scanAssignOrder`,
    `assignOrdersToCourier`, `moveOrdersToCourierDailyPost` (+
    `dispatchPostToCourier`). `processCanceledSend` skips city with that
    reason. Order notifications / Telegram card / search sync skip city.
  - `'all'` callers: finance `findMarketPayableOrders`,
    `revertPaymentFromOrders`; branch `isPostFreeOfOrders`; logistics reads
    by post / order id (`findOrdersDeliveryMode`).
- **Staging:** `scripts/staging/anonymize.sql` masks `city_order` recipient
  name/phones/address/flat/notes (coordinates rounded to 0.01°),
  `pickup_point` contacts, `city_order_draft.payload`, `city_order_change`
  diffs, and scrubs `city_order_status_log` comment/meta with the
  append-only trigger disabled only inside the anonymize transaction;
  `verify.sql` checks them.

---

## 4. Shared library `libs/common`

Imported as `@app/common`. Top level: `enums/`, `helpers/`, `src/`.

- **`enums/index.ts`** — ALL domain enums (Roles, Order_status, SettlementStatus,
  BranchType/Ownership, CourierCompensationMode, PaymentMethod, Cashbox_type,
  Source_type, FinancialSource_type, ExpenseProofCondition, Post_status,
  BranchTransfer*, Notification{Channel,Priority,Category,DeliveryStatus}).
  Single source of truth for state machines.
- **`helpers/response`** — `successRes`/`errorRes`/`catchError` (the
  `{statusCode,message,data}` envelope). `helpers/bcrypt` — hashing.
- **`src/config`** — all Joi validation schemas (`gatewayValidationSchema`,
  `identityValidationSchema`, …). One per service. The contract for env vars.
  fix3 (2026-10-01): gateway `AUTH_THROTTLE_LIMIT` default **30** (was 10; login,
  per IP); new `AUTH_REFRESH_THROTTLE_LIMIT` (default **60**) and
  `AUTH_REFRESH_THROTTLE_TTL_MS` (default **60000**) for `POST /auth/refresh`,
  both `.empty('')`. The real values are read from `process.env` by
  `authThrottleConfig()` in `auth-gateway.controller.ts` (the `@Throttle`
  metadata loads before Joi defaults apply) — keep the two defaults equal.
- **`src/rmq`** — `RmqModule.register({name})` (client factory),
  `rmq-client.helper.ts` (`rmqSend` with trace propagation),
  `execute-and-ack.helper.ts` (`executeAndAck`: the standard controller wrapper
  that runs the handler and **acks/nacks** the RMQ message; default nack
  `requeue=false` → a thrown error drops the message, risk of message loss).
- **`src/database`** — `DatabaseModule` with per-service `DB_SCHEMA` support.
- **`src/context`** — async trace context; server-side counterpart of the gateway
  `x-request-id` middleware. Propagates `trace_id` through RMQ payloads → pino logs.
- **`src/logger`** — pino (`nestjs-pino`) structured logging (`AppLoggerModule`).
- **`src/filters`** — `AllExceptionsFilter`, `RpcExceptionFilter` (uniform errors).
- **`src/sentry`** — `initSentry`/`flushSentry` (no-op without `SENTRY_DSN`).
- **`src/activity-log`** — pluggable audit-log entity+service; every row stores
  `serviceName` + acting user (denormalized) for a centralized audit dashboard.
  `ActivityLogService.log/logChange` (fail-safe writes), `query(filters,page)`,
  `findByEntity`, `prune`. **Wired into 9 services** (identity/order/finance/
  branch/logistics/catalog/integration/investor/notification — ~96 state-changing
  ops; tables in those schemas, action VARCHAR(64), migration 1716000000009).
  Each exposes `{svc}.activity_log.find_all` + `.find_by_entity`. Read via gateway
  **`GET /activity-logs`** (+ `/entity/:type/:id`, `/user/:id`, `/actions`),
  `@Roles(SUPERADMIN, ADMIN)`: fans in across per-schema tables, merges
  newest-first, and `AuditEnrichmentService` resolves raw ids (actor/entity/
  `*_id` refs) into full objects via batch find_by_ids (best-effort).
- **`src/idempotency`** — `idempotent-execute.helper.ts`: dedupe repeated
  operations (e.g. order money ops) by idempotency key. `in_progress` reservations
  carry a **lease** (`DEFAULT_IDEMPOTENCY_LEASE_MS`=30s): a key abandoned by a
  crashed worker is atomically reclaimed by the next caller so a `request_id` is
  never permanently stuck. (Audit 2026-06-06.)
- **`src/outbox`** — transactional outbox pattern support (reliable RMQ emit).
  fix3 (2026-10-01, M8): **money events never become `failed`** —
  `DEFAULT_PERSISTENT_OUTBOX_PATTERNS` = `finance.*` + `order.settlement.advance`
  (+ `order.settlement.retreat`, T6)
  retry forever at the 60 s backoff cap (other events still poison after
  `maxAttempts`, default 10). New `OutboxOptions`: `maxAttempts`,
  `persistentPatterns` (`[]` = old behaviour), `stuckAlertAttempts` (pending
  events with ≥10 attempts → error log every check, Sentry when the count
  changes). `OutboxService.requeueFailed({ids?, patterns?})` + inspect/replay
  SQL in `libs/common/src/outbox/README.md`.
- **`src/soft-delete`** — soft-delete base (deleted rows kept for audit).
- **`src/security`** — SSRF guard for outbound URLs from operator-supplied
  integration config (`INTEGRATION_ALLOW_PRIVATE_HOSTS` toggles private hosts).
  `assertPublicUrl` is the early check (config time + before each call);
  `fetchPinned` is the only outbound path: `redirect: 'error'` plus a shared
  undici `Agent` whose connect-time lookup (`createPinnedLookup`) validates
  every answer and hands exactly those IPs to the socket, so a DNS rebind
  between check and connect cannot reach an internal host (dgvwZasd B). URL is
  not rewritten: Host header, SNI and certificate check use the hostname.
  `undici` stays on the major bundled with Node (22 → 6.x): global `fetch` gets
  the `Agent` as `dispatcher`.
- **`src/webhook`** — HMAC signature helpers for inbound provider webhooks.
- **`src/tezkor`** — Elchi Tezkor contracts (BE-01): approval kinds/statuses,
  approver roles per kind, `TEZKOR_APPROVAL_CMD`, error codes; settings
  groups, defaults, `TEZKOR_SETTINGS_CMD`, `checkTezkorSettingsPayload`.
  BE-02: `city-status.ts` — the PURE `city_status` machine (16 statuses,
  T-01…T-27, `assertCityTransition`, `CITY_STATUS_ORDER_STATUSES`);
  `city-order.contract.ts` — `delivery_mode` (`hub`/`city`,
  `hubDeliveryModeSql`), city value lists, limits, `TEZKOR_CITY_ORDER_CMD`
  (reserved names), `TEZKOR_CITY_ORDER_ERROR_CODES`.

---

## 5. Core domain flows (the business logic that matters)

### 5.1 Order lifecycle
`Order_status`: `created · new · received · on the road · waiting ·
waiting_customer · sold · cancelled · returned_to_market · paid · partly_paid ·
cancelled (sent) · closed`. Happy path: `new → received → on the road → sold`.
Created by market / registrator / market_operator (Telegram bot route) / external
provider feed. A market's order waits in `new` until HQ accepts it by hand
(`order.receive` = HQ intake, `POST /orders/receive`, SA/ADMIN/REGISTRATOR/MANAGER;
business decision #1). Routed through branches via **transfer batches**
and assigned to couriers (`logistics.order.assign_to_courier`,
`order.scan_assign`). Courier records outcome: `sell` / `partly_sell` / `cancel`
/ `could_not_deliver`. Return: `initiate_return` → `mark_returned_to_market`.
`rollback_waiting` reverses sold/cancelled (settlement-aware). Full history in
`order_tracking`; custody in `order_custody_event`.
**Courier scan = acceptance (COURIER-SCAN, owner 2026-11-17).**
`order.scan_assign` (`POST /orders/scan-assign`) takes
`new`/`received`/`waiting`/`waiting_customer` and always ends `waiting` with
the courier (`courier_id`, holder COURIER) — never `on the road`, no separate
courier «receive» step; sell/cancel work at once. A branch courier also takes an
`on the road` order from his own branch's HQ → branch transfer post
(`courier_id` '0', `sent`) before the manager received the post: the scan
receives just that order into the branch (`receivePostByScan` with
`courierScan.mode = 'BRANCH'`, same `post_receive:<id>` lock and conditional
write; LC-11 closes the post and sends one «arrived» notification when the last
`on the road` order leaves) and then assigns it. `return_requested` → 409
`order_marked_not_arrived`; other region → 403 before any write; HQ courier
rule unchanged. Re-scan of an own `on the road` order is acceptance (scan
receive in his own post, `mode = 'OWN'`); own `waiting` is idempotent. Two
couriers at once → one winner (`courier_scan_guard`, 409
`courier_scan_conflict` under the order row lock). Courier post: today's
`sent` → today's `received` → new `received`; a `sent` one with no `on the
road` left is closed. Tracking: `courier_scan_received` /
`branch_post_received_by_courier_scan` (notes `COURIER_SCAN_TRACKING_NOTES`),
a manager scan of a taken order → 400 `order_taken_by_courier`. The courier
list (`courierPostOrdersQuery`, also counts and `/region/my/district-stats`)
hides `on the road` until the post is received; migration 1716000000240 moved
scan-taken `on the road` rows to `waiting`. The 6qypMFeT exception
(`isCourierScanTakenOrder` / `scan_taken_courier_id`) stays for ONE release only
— for rows the old code writes in the deploy window — and is removed next
release. **Auto-receive on sell/cancel (2026-11-12):** `POST
/orders/sell|partly-sell|cancel/:id` on an `on the road`/`waiting_customer`
order with a `post_id` first runs the scan receive at the gateway
(`OrderGatewayController.autoReceiveOnRoadOrder` → `logistics.post.receive`
`{order_ids:[id], scan:true}`) — courier: only his own post, manager: only a
branch transfer post (`courier_id` '0'/empty); others skip and order-service
answers as before. Tracking gets `on the road → waiting` (post received) then
`waiting → sold/cancelled`. Receive error → the action is not sent; receive OK
but the action rejected → the order stays `waiting`.

**Warehouse orders (6kHnNH9j):** `fulfillment_source = WAREHOUSE` orders skip
HQ intake and posts — created `received` at the regional warehouse branch
(stock reserved in catalog), assigned to a courier there (→ stock OUT), and a
cancelled parcel received back at that branch goes straight back into stock
and ends `returned_to_market` (holder MARKET) instead of the HQ return flow.
Money (settlement, cashboxes) and tariffs are unchanged. Details: order-service
«Warehouse fulfillment» above.

**fix3 rules (2026-10-01)** — gateway and order-service enforce the same rules:
- **Create** (`POST /orders`, `/orders/external`, bot, ai-confirm): for every
  requester except SUPERADMIN/ADMIN the lifecycle/custody fields (`status`,
  `post_id`, `courier_id`, `current_batch_id`, `assigned_at`, `return_reason`,
  `sold_at`, `canceled_post_id`, `holder_*`, `home_branch_id`,
  `parent_order_id`, `to_be_paid`, `paid_amount`, `qr_code_token`,
  `operator_id`; service also `paid_online_amount`) are **silently dropped** →
  always `new`, no courier, no post. Markets and the bot also lose
  `branch_id`/`source` (order at HQ); branch staff get their own branch forced
  (`source='branch'`; staff without a branch → 400; on
  `order.external.create` the source stays `external` and a branch-service
  failure → 503 instead of silently creating at HQ). `customer_id` is
  honoured only from SA/ADMIN — everyone else sends the `customer` object
  (`customer_id` alone → 400). Bot orders start `new` (not `created`).
  Requester-less internal imports are unchanged; the site import derives
  `region_id` from the district and skips unresolvable rows
  (`region_unresolved`).
  Exception — the `POST /orders` «Operator» pick (`operator_id`, 2026-11-04):
  the gateway checks it against `identity.market_operator.selectable` of the
  order's final market (every role, SA/ADMIN too; MARKET_OPERATOR may pick
  only itself; else 400, nothing created), then sets `operator_id` +
  `operator` = that name and sends the id at the payload TOP level
  (`verified_operator_id`). order-service prefers it over `dto.operator_id`
  (still stripped for non-admins); without it the old rule holds
  (REGISTRATOR / MARKET_OPERATOR → requester). `/orders/external`, bot, AI
  and partner paths never send it.
- **«Kun tartibi» cutoffs (2026-11-09 / 2026-11-11, daily):** after the
  create cutoff (`order.intake.*`, order-service «Kun tartibi» above) every
  create path — POST /orders, /orders/external, bot, ai-confirm, external
  import, CRM webhook, partner API — gets 409 `ORDER_INTAKE_CLOSED` until the
  next day change; after the receive cutoff HQ intake (`order.receive`,
  `order.receive_by_scan`) gets 409 `ORDER_RECEIVE_CLOSED`. Partly-sell
  children (internal insert) are not affected.
- **Edit** (`PATCH /orders/:id`, `/:id/full` → `order.update_from_api`):
  SA/ADMIN/REGISTRATOR only. `status`, `market_id`, `to_be_paid`,
  `paid_amount` → 400 for everyone, SA included (status changes only through
  sell/cancel/return/rollback); `post_id`, `customer_id`, `qr_code_token`,
  `source` → SUPERADMIN only (403); the service also rejects internal
  snapshot fields (`courier_id`, `branch_id`, `sold_at`, tariffs/shares,
  `branch_cashbox_amount`, `sale_collectible_amount`, `extra_cost`,
  `external_id`, …) with 400. REGISTRATOR: only orders whose `branch_id` /
  `holder_branch_id` / `home_branch_id` is its branch (403, fail-closed).
- **Delete:** a market deletes only its own NEW orders; a registrator only in
  its branch scope (403).
- **Special categories (T8, 2026-10-30, migr `1716000000187`):**
  `orders.special_categories varchar(32)[] NOT NULL DEFAULT '{}'` with a CHECK
  limited to `fragile, religious_book, liquid, perishable, battery, heavy,
  documents` (`OrderSpecialCategory` / `ORDER_SPECIAL_CATEGORIES` /
  `normalizeSpecialCategories` in `libs/common/enums`; canonical order, unknown
  or duplicate code → 400 «Noma'lum maxsus belgi: <kod>»). Set at create
  (`POST /orders`, `/orders/external`, ai-confirm per order; `create()` also
  validates bot/partner payloads, missing → `[]`); a partly-sold cancelled
  child inherits the parent's set, a replacement order does not. PATCH DTOs
  do not carry the field (400) and `update_full` ignores it. Changes go only
  through `PUT /orders/:id/special-categories` → `order.special_categories.set`
  (`OrderLifecycleService.setSpecialCategories`): same roles as POST /orders;
  scope in the gateway (market own, market_operator its market — none → 403,
  REGISTRATOR/MANAGER/BRANCH own branch triple), market ownership re-checked
  under FOR UPDATE; lock (`libs/common/src/order/order-special-categories.ts`):
  market side `created`/`new`, staff also `received`, `on the road`,
  `waiting`, `waiting_customer`, `cancelled`, `cancelled (sent)`; terminal
  statuses → 409 `SPECIAL_CATEGORIES_LOCKED`. Unchanged set → `changed:false`
  with no tracking/journal; otherwise `order_tracking` `action:
  special_categories_changed` (from = to = current status, old/new
  `{special_categories}`) + activity verb `order.special_categories_changed`.
  The column is in the scan light view (`ORDER_SCAN_LIGHT_SELECT`), the scan
  summaries (`order.summary_by_ids` → `ScanOrderSummaryRef`: post `POST-` and
  batch `BTB-`/`BTR-` scans) and `POST /orders/scan-assign` `data.order`.
  `updateFull` never writes it (dropped before `save()`, so a stale PATCH read
  cannot overwrite a concurrent PUT); a partly-sold child takes the set from the
  row locked by `lockWaitingOrder`. Analytics cancel counts
  (`historicallyCancelledTrackingQuery`, courier report `canceled`) skip
  tracking rows with `from_status = to_status` (status-less edits on a
  cancelled order). Migration: CHECK `NOT VALID`, `lock_timeout` 5 s inside
  the block.
- **Operator after create (2026-11-16, owner request, no migration):** an
  order created without an operator (`operator_id IS NULL`) gets one later via
  `PUT /orders/:id/operator` `{ operator_id }` → `order.operator.assign`
  (`OrderLifecycleService.assignOperator`). Roles: SUPERADMIN, ADMIN,
  REGISTRATOR, MANAGER, BRANCH, MARKET (not MARKET_OPERATOR — he is written as
  operator automatically at create; not COURIER). Scope in the gateway: market
  own order, branch staff own branch triple (as `PATCH /orders/:id`), SA/admin
  any. The operator must be an active operator of the ORDER's market —
  `resolveChosenOrderOperator` with `identity.market_operator.selectable`
  (same check as `POST /orders` `operator_id`), else 400. Under FOR UPDATE
  (`libs/common/src/order/order-operator-assign.ts`): market ownership again
  (403); `operator_id` already set → 409 `ORDER_OPERATOR_ALREADY_ASSIGNED`
  (assign only, no change of operator); `operator` text `external_…`
  (integration status-sync key) → 409 `ORDER_OPERATOR_EXTERNAL`; order market ≠
  the checked market → 409 `ORDER_OPERATOR_MARKET_CHANGED`. Writes
  `operator_id`, `operator` = operator name (typed text kept if the name is
  empty), `order_tracking` `action: operator_assigned` (from = to = status) and
  activity verb `order.operator_assigned`. Status is unchanged. If the order is
  already sold (`sold`, `paid`, `partly_paid` — `ORDER_OPERATOR_EARNING_STATUSES`)
  the sale-time `finance.operator.earning.record` is enqueued in the same
  transaction (finance is idempotent on `order_id`); a later rollback removes
  it as usual.
- **Operator name left as text — bulk assign (2026-11-20, owner: «operator
  nomidan yaratilgan buyurtmalarga xizmat haqqi yozilmayapti»):** the web AI
  panel and the typed «Ro'yxatda yo'q operator» field used to store the
  operator only as `operator` text (`operator_id` NULL), so no commission was
  ever earned. MARKET only, `MarketOperatorOrdersGatewayController`:
  `GET /market-operators/unlinked-orders` → `order.operator.unlinked`
  (`findUnlinkedOperatorGroups`, `lifecycle/order-operator-unlinked.ts`):
  own market, `operator_id IS NULL`, non-empty text, not `external_%`,
  not deleted — grouped by normalized name (leading `#`, case, whitespace),
  ≤ 200 groups, ≤ 500 `order_ids` each, with `total_orders` / `sold_orders`.
  `POST /market-operators/unlinked-orders/assign` `{ operator_id, order_ids
  (1–100) }` — operator checked ONCE with `resolveChosenOrderOperator`, then
  `order.operator.assign_bulk` runs `assignOperator` per order (same lock and
  409/403 rules, sold → earning enqueued); one failure does not stop the
  rest; result per id. No automatic name matching — the market picks.
- **Read scope (gateway):** `GET /orders/:id` — market own, market_operator own
  market, customer own, courier (`courier_id`/`holder_courier_id`), branch
  staff own branch triple (+ HQ staff: HQ-held), operator/investor 403;
  `/:id/tracking` — branch staff the same, courier only while holding the
  parcel. These checks used to read `response.data` (always undefined — the
  service returns the raw row) and never ran; they now enforce.
  `GET /orders` → 403 for OPERATOR/INVESTOR/unknown, CUSTOMER own,
  MARKET_OPERATOR own market; `/orders/market/:id` SA/ADMIN/MARKET;
  `/orders/markets/new` + `/:id/new` SA/ADMIN/REGISTRATOR/MANAGER/BRANCH/MARKET
  (market: own row); the cancelled lists give the HQ registrator HQ custody
  (like SA/admin); `GET /orders/:id/settlement` — MANAGER/REGISTRATOR own
  branch scope (403); QR lookups — a market sees only its own parcels;
  `orders.xlsx` — branch forced for MANAGER/REGISTRATOR/BRANCH.
- **HQ intake** (`order.receive` by SA/ADMIN/HQ registrator): orders held by a
  non-HQ branch → 400 "Bu buyurtma filialda turibdi — uni o'sha filial qabul
  qiladi (#ids)"; the whole request is refused, nothing reaches logistics.
- **Status machine:** `sold → partly_paid` is allowed (finance's partial market
  payout sync).
- **Outcome:** a manager (without the courier role) cannot sell / partly-sell a
  courier-held order → 400, the courier sells it (cancel is still allowed);
  partly-sell price > `total_price` → 400; a manager sale whose settlement
  branch cashbox is missing → 404 before the transaction; sell clears
  `return_requested`; a different new extra-cost request (action, amount,
  price) closes the old pending approval and creates a new one (the 202 reply
  carries the new approval); `initiate_return` — SA/ADMIN, or REGISTRATOR in
  its branch scope (others 403).
- **Rollback** (`rollback_waiting`) — the boundary is **HQ**:
  - courier: SOLD/CANCELLED only; a CANCELLED order only while the parcel is
    still with that courier (`holder_courier_id` = requester); target
    `cancelled_sent` is courier-only. Manager: SOLD/CANCELLED only, own
    branch. Superadmin: SOLD/CANCELLED/CLOSED/PAID/PARTLY_PAID (PARTLY_PAID is
    SA-only).
  - SOLD/PAID/PARTLY_PAID without `sold_at` → 400 for everyone (forged sale).
  - settlement row BRANCH_SETTLED/MARKET_SETTLED (cash at HQ) → 400 for
    **everyone**.
  - COURIER_SETTLED with a courier and non-zero `courier_amount` (the courier
    already remitted to the branch) → couriers and managers 400 ("Tuzatishni
    faqat superadmin qila oladi"). **SUPERADMIN correction:** inside the
    rollback transaction, under the same locks as `runFifoSettlement`
    (courier_to_branch carry → branch_to_hq carry → settlement row re-read),
    the row's `courier_amount` is added to the courier's `courier_to_branch`
    carry (credit toward his next settlement), then the legs are reversed as
    for a pending sale. Refused with 400/503 and no change: credit (negative)
    rows, rows without a branch or on the HQ branch, a courier now in another
    branch, a missing carry table, HQ/assignment lookup failure (503), a row
    that changed or reached HQ meanwhile.
  - which cashboxes are reversed comes from the settlement row, not from who
    clicks (§5.2). If the post-commit return-post creation fails the reply is
    200 with `data.cancel_post_created=false` + a warning.
  - target `cancelled` / `cancelled_sent` from SOLD/PAID/PARTLY_PAID/CLOSED
    (y2RarzlT, 2026-10-23): these edges live only in
    `ORDER_ROLLBACK_EXTRA_TRANSITIONS` (`isValidRollbackStatusTransition`,
    used when `rollbackOrderToWaiting` calls `updateFull(..., { rollback:
    true })`); the general machine still forbids sold → cancelled for PATCH /
    finance / sell paths. Money is unwound exactly like the `waiting` target;
    `enqueueFinanceOnStatusChange` treats sold-state → CANCELLED as leaving the
    sale (operator earning removed, sell profit reversed). An invalid
    transition now answers 400 «Buyurtma holatini o'zgartirib bo'lmaydi: a -> b».

### 5.2 COD settlement & money model (config-driven, FIFO per order)
Cash collected on delivery flows **courier → branch → HQ → market**, reconciled
**per order, oldest-first**, as lump-sum payments are recorded:
`order.settlement.courier_to_branch` → `branch_to_hq` → `hq_to_market`. Each
order has an `order_settlement` row advancing through `SettlementStatus`
(`pending → courier_settled → branch_settled → market_settled`).
Who keeps what:
- **Courier share** ← `CourierCompensationMode` (`salary_only`=keep 0 owe all;
  `per_order`=keep tariff; `salary_plus_per_order`).
- **Branch share** ← `BranchOwnership` (`owned`=remit all, HQ pays staff;
  `partner`=keep `per_order_share`).
Finance mirrors this in cashboxes (`payment_courier`/`payment_market`/
`payment_branch_main`) and the company P&L ledger (`financial_balance_history`,
`FinancialSource_type.sell_profit` = market tariff − courier tariff).
A pickup fee (B824gOu5) is NOT a leg of this chain: it belongs to a visit, not
an order — see finance-service › Pickup visits.
**Details:** memory `settlement_compensation_initiative.md`, `order_flow_money_fixes.md`.

**Deferred extra cost (SPEC v2, 2026-11-12, migration `1716000000219`):**
- **When:** sell / partly_sell / cancel with E > 0 by a courier or manager
  (HQ manager too) on a market with `extra_cost_requires_approval`, numeric
  requester + market ids (`shouldDeferExtraCost` in the lifecycle). Partner
  orders (non-empty `external_id`), admin/superadmin requesters and the legacy
  replay execution keep the old 202/replay path; approval OFF stays immediate
  (the immediate row now also stores `items`).
- **At operation time** the order is sold / cancelled NOW with E = 0 (legs,
  settlement row, ledger, `orders.extra_cost` = 0, comment, payment state);
  only the market-paid-at-sale limit (X ≤ C − T − E) uses the requested E. E
  becomes an `order_extra_cost_approval` row `mode='deferred'` with `items`
  (order_item_id, product_id, product_name, quantity; partly-sell also
  sold_quantity / returned_quantity) and
  `deferred_snapshot` (who is charged — courier `couriers` / manager `branch`
  cashbox, settlement start status, shares). Response: `extra_cost_request`
  (no 202). Legacy rows have `mode='replay'` (column default).
- **Approve** (market/admin, Telegram, auto-approve) = its own transaction:
  FOR_MARKET −E, charged cashbox −E, ledger `cancel_extra_cost` /
  `sell_extra_cost` (dedup `extra-cost:<approvalId>`), `orders.extra_cost` = E,
  and new `order_settlement` rows — `kind='extra_cost_chain'`
  (−E_courier/−E_branch/0 at the snapshot start status) and
  `kind='extra_cost_market'` (0/0/−E at BRANCH_SETTLED); one `kind='sale'`
  row per order (`UQ_order_settlement_sale_order`), at most one row per
  extra kind per approval. If the market was already paid at least
  `to_be_paid − E` (SOLD / PARTLY_PAID / PAID) the order goes PAID
  (`paid_amount = to_be_paid`) and the overage goes through the outbox to
  `finance.market.extra_cost_overage` (payload: `market_id`, `amount`,
  `approval_id`, `order_id`, `dedup_key`, `market_leg`). In that case the
  FOR_MARKET −E leg is NOT enqueued on its own: finance, in the market's
  order-sync chain, first calls order-service
  `order.extra_cost.apply_overage` (`applyDeferredExtraCostOverage`: one
  transaction, approval row locked, market SOLD / PARTLY_PAID orders FIFO
  `FOR UPDATE`, exactly once via `overage_applied_at`; a duplicate returns
  `duplicate: true`), THEN posts `market_leg` (`updateBalance`, dedup
  `extra-cost:<approvalId>`). So a sale never sees −E before the overage is
  applied (no double E via autopay); leftover with no open order stays as a
  negative FOR_MARKET balance for the next sale's autopay. Failures reject
  and the outbox retries; concurrent duplicates share one in-flight result.
  After commit `nudgeExtraCostSettlement` runs the pending carries
  (courier→branch, branch→HQ, HQ→market). Result = today's "approval OFF
  with E" for every balance, carry, ledger and order column (real-Postgres
  spec `order-service.extra-cost-deferred.pg.spec.ts`).
- **Reject / void:** nothing moves (= sale with E = 0).
- **Rollback:** pending deferred row → void; approved → reversed from the
  snapshot (FOR_MARKET +E, charged +E, ledger correction, extra rows at
  their start status deleted, `extra_cost` = 0). Plan per row
  (`planDeferredExtraCostRows`), re-checked under `FOR UPDATE` of all the
  order's settlement rows (`ORDER BY createdAt, id`, after the courier
  carries — same order as the settlement FIFO); if anything changed since
  the pre-check → 400 «Rollback holati o'zgargan … qayta urinib ko'ring»:
  - market row MARKET_SETTLED (consumed by an HQ→market payment, maybe for
    another order) → kept, plus a compensation row
    `kind='extra_cost_reversal'` (0/0/+E, BRANCH_SETTLED): the market is
    owed E again and the next HQ→market payment closes it;
  - chain row COURIER_SETTLED together with a COURIER_SETTLED sale row
    (courier paid C − E after approval), superadmin only → deleted; the
    courier carry credit is sale + chain (C − E), like approval OFF;
  - chain row pulled by ANOTHER order's courier payment → 400 «Qo'shimcha
    xarajat krediti boshqa buyurtma hisob-kitobida ishlatilgan — hozir
    rollback mumkin emas … Kuryer bu buyurtma pulini ham topshirgach, uni
    superadmin qaytara oladi»;
  - anything else → 400 «… rollback mumkin emas (…). Buxgalteriya
    tuzatishi kerak».
- **Reads:** `extra_cost_request` (latest approval row, any status/mode) on
  every enriched order; `pending_extra_cost_approval` only for replay rows;
  approval lists/serializer add `mode` + `items` (with product names).
  Courier transfer/removal check counts deferred PENDING rows regardless of
  order status. Settlement provider flips / counts read only `kind='sale'`
  rows; `getSettlementByOrderId` adds `extra_rows` (base = the sale row,
  else an unreversed extra row, else `null`). FIFO results
  (`settled_order_ids`) list each order once even when its sale and extra
  rows close together. Activity action `order.extra_cost_approved` is in
  `ACTIVITY_ACTION_REGISTRY`.

**fix3 money rules (2026-10-01):**
- **Rollback reverses what the sale recorded** (M1/LC-01,
  `resolveRollbackReversalActor`): if the `order_settlement` row has a
  `courier_id`, that courier's FOR_COURIER sale leg is reversed and his extra
  cost refunded, whoever rolls back (a manager rollback of a courier sale = the
  courier's own rollback). `courier_id` null (manager/branch or provider sale)
  → no courier leg; the extra cost goes back to the settlement branch's BRANCH
  cashbox. Orders with no settlement row keep the old requester-based logic. A
  missing cashbox → 404 (no silent skip).
- **Extra-cost refund = `order.extra_cost`** (M5; the 5-second finance-history
  lookup is gone). `partly_sell` now writes `extra_cost`; rollback zeroes it
  after the refund. Extra-cost P&L entries carry sale/cancel/rollback dedup
  keys (M13). Partly-sell price ≤ `total_price`, so the rollback merge-back
  restores the original total exactly (M10).
- **Partner prepaid:** `order.create` persists `paid_online_amount`
  (0 ≤ value ≤ `total_price`, else 400; kept only for SA/ADMIN, the partner
  path and requester-less calls, stripped for markets/branch staff). The
  courier collects only the COD part (cod 0 → he collects 0; his share is
  booked as a credit).
- **Branch share (CODE-05):** `resolveBranchShare` asks branch-service with a
  system requester; 404 → 0; **any other failure → `logger.error` + 0**
  (launch-only fallback instead of a 503 — no PARTNER branch exists and
  ownership/`per_order_share` can't be set yet; revisit before onboarding one,
  log key `CODE-05: branch.find_by_id`).
- Provider sale (`markByProvider`): `branch_cashbox_amount = 0`,
  `sale_collectible_amount = total`; `markProviderSettledToHq` stamps a
  numeric actor or NULL.
- **SA correction after remittance** (M6): credit to the courier's
  `courier_to_branch` carry (§5.1). **Net-zero rows** (C8):
  `order.settlement.close_zero_courier_rows`. **Outbox** (M8): money events
  never poison (§4); `order.settlement.advance` is exactly-once via the
  applied marker.
- **Manager cash scope** (C3/M7/RBAC-07): own branch only — a manager receives
  cash only from couriers whose active `branch_users` row is in his branch
  (403 "Bu kuryer sizning filialingizga tegishli emas"; branch-service down →
  503). (M4, 2026-11-11) A manager may take `click_to_market` (via his branch
  cashbox, net 0) and `POST /finance/cashbox/payment/market` is SA/ADMIN/MANAGER
  — a manager pays from HIS branch cashbox (branch from JWT/branch_users, 403
  if none; HQ MAIN untouched); SA/ADMIN pay from MAIN as before.
- **Payout idempotency** (C1/M2): `payment/courier`, `payment/market` and
  `payment/branch-to-main` honour `Idempotency-Key` (used as `dedup_epoch`;
  duplicate → `{statusCode:200, data:{idempotent:true}}`). Without a key the
  market/branch-to-main fallback token = kind|actor|target|amount|method in a
  30 s bucket (no `payment_date`/`comment`).
- **Branch cash → HQ (business decision #7, 2026-10-01):** branch cash reaches
  HQ **only** when SA/admin receive it in "To'lovlar → Qabul qilinishi kerak"
  (choose the branch → `POST /finance/cashbox/payment/branch-to-main`).
  Managers do **not** push to HQ (owner re-confirmed 2026-10-25, IjqTYQks): the
  gateway route is `@Roles(SUPERADMIN, ADMIN)` and the handler rejects any
  non-HQ caller with 403 `BRANCH_TO_MAIN_HQ_ONLY_MESSAGE`; the FE removed the
  manager's "HQ'ga o'tkazish" button/form (read-only HQ cashbox page).
- **Branch → market «Marketga o'tkazma» (Dilshod 2026-11-11):** the branch
  paid the market directly instead of handing the money to HQ. SA/ADMIN send
  `POST /finance/cashbox/payment/branch-to-main` with
  `payment_method: click_to_market` + `market_id` (required → 400; receipt —
  same `hq_transfer` rule as click since 2026-11-12, linked to MAIN INCOME +
  branch EXPENSE, replay returns it; `card_id`/`branch_card_id` → 400;
  `market_id` with cash/click → 400, also re-checked in finance). finance
  `paymentFromBranchToMarket` — ONE tx, same `Idempotency-Key`/`dedup_epoch`
  dedup as branch → HQ: branch EXPENSE `branch_to_main` −X, MAIN INCOME
  `branch_to_main` +X and MAIN EXPENSE `market_payment` −X (trace, net 0),
  market EXPENSE `market_payment` −X (`assertMarketPayoutWithinDebt`), all four
  legs share one `transfer_id`; ledger advances `branch_to_hq` X then
  `hq_to_market` X (pickup FIFO like `paymentsToMarket`); after commit the
  market order sync / partner emit runs like `paymentsToMarket`. Bucket: KARTA
  on every leg (`updateBalancesByMethod` treats CLICK_TO_MARKET as card, same
  as the courier click_to_market MAIN legs). The branch card bucket may go
  negative only when the branch has «Kassa qarzga ishlaydi»
  (`cashbox_debt_enabled`), otherwise 400 "Karta hisobida yetarli mablag'
  yo'q". Requires an open shift on the branch and on MAIN like branch → HQ.
  T6 payment correction does not touch this shape: `classifyTransfer` → null,
  409 `NOT_CORRECTABLE` / `unsupported_type`. History label (FE):
  «Filialdan marketga o'tkazma» (`branch_to_main` + `click_to_market`). The FE
  no longer offers «Marketga o'tkazma» to a manager receiving from his own
  courier (only «Naqd» / «O'tkazma»); the BE manager courier
  `click_to_market` path (M4) is unchanged.

### 5.3 Branch transfer batches
Orders move between branches in QR-coded batches (forward + return),
`BranchTransferBatchStatus` (`PENDING→SENT→RECEIVED/CANCELLED`). Orchestrated by
branch-service, persisted by order-service (`branch_transfer_batch*`). Lifecycle:
create from a branch by `order_ids` → `send` (vehicle info) → `receive` /
`receive_orders` (partial) → `cancel`; `return_batches.create` groups by origin;
`post.dispatch` pushes an HQ post to a destination branch.

**fix3 (2026-10-01):**
- **`post.dispatch`** (`POST /branches/posts/:postId/dispatch`): `order_ids` is
  required; any id not in the post → 409 naming the ids, nothing moves. Only
  RECEIVED orders are dispatchable (NEW removed — CODE-11) → 400 naming the
  ids; a selection with orders that don't belong to the source (HQ) → 400
  "…Ularni tanlovdan olib tashlang…". The destination needs an **active**
  manager (identity check, 503 fail-closed). **LC-09:** a destination branch
  whose `region_id` differs from the source post's region → 400 (nothing
  moves); the destination SENT post is keyed by the **source post's region**
  (fallback: the order's region); no region at all → 400 naming the ids
  (LC-13). The source post is deleted only if a re-query shows it empty
  (LC-02).
- **Pochta → HQ courier (owner decision 2026-11-15)** — «Pochta jo'natishda
  ham agar HQ ning shu viloyatda o'z kurieri bo'lsa u ham ro'yxatda chiqib
  kelishi kerak». Two routes next to `post.dispatch` (gateway
  SUPERADMIN/ADMIN/REGISTRATOR; logistics re-checks the «Yangi pochtalar»
  rule — SA/ADMIN or an HQ registrator, else 403 `new_posts_hq_only`):
  - `GET /branches/posts/:postId/courier-destinations` →
    `logistics.post.courier_destinations` (15 s) + gateway enrichment
    `carrier_name` / `carrier_active` / `carrier_lookup_failed`.
  - `POST /branches/posts/:postId/dispatch-to-courier`
    `{courier_id, order_ids[1..1000]}` → `logistics.post.dispatch_to_courier`
    (120 s).
  - Both use ONE helper, `resolveHqCouriersForRegion(R)`: HQ couriers =
    active COURIER rows of HQ `branch_users`; they serve the post region R when
    R = HQ region (every HQ courier, `region_match: hq_region`) or identity
    `courier.find_all {user_ids, status: active, region_id: R}` returns them
    (own region `home`, super-courier «Xizmat viloyatlari» `listed`,
    `serves_all_regions` `all_regions`). branch-service / identity down → 503.
  - **Exception to owner decision 6 (HQ courier = HQ-region orders only) on
    this Pochta path ONLY.** `assignOrdersToCourier` (/dispatch) and
    scan-assign keep 403 `hq_courier_region_only`.
  - Checks before any write: post NEW + courierless + has region (400
    `post_not_sendable` / `branch_region_missing`), courier in HQ (400
    `courier_not_hq`), active (400 `courier_inactive`), serves R (403
    `courier_region_not_served`), every selected id in the post (409
    `order_not_in_post`), cancelled/closed/deleted skipped (none left → 400
    `no_dispatchable_orders`), only RECEIVED, courierless, HQ-held orders
    (400 `order_not_dispatchable`), region: R = HQ region → existing
    `assertOrdersServedByBranch`; else batch 409 `order_in_outgoing_batch` and
    service region ≠ R → 409 `order_region_mismatch`.
  - Write: `moveOrdersToCourierDailyPost` — the write tail extracted from
    `assignOrdersToCourier` (today's courier SENT post or a new one with
    `region_id = R`, per-order update, counters, best-effort rollback), then
    `releaseOrderFromNewRegionPost` per order and `deletePost` when the NEW
    post has no orders left (failure → `post_deleted: false`, request still
    200). No migration.
- **`order.transfer_batch.receive_one_by_scan`** (a branch courier scans an
  order of a SENT batch addressed to his branch): when the batch has a
  `target_region_id` and the order's region differs (incl. NULL), custody
  moves to the branch but the status becomes **`new`** (transit — tracking
  `branch_batch_requeued`), mirroring the whole-batch receive; reply
  `received:false, reason:'transit', status:'new'`. logistics then answers the
  courier with a clear 400 and does **not** assign the order. Local orders
  still become RECEIVED.
- Gateway route order: `GET /branches/new-orders` is declared before
  `GET /branches/:id` (it was shadowed — the superadmin new-orders branch list
  was always empty/erroring; CODE-21). `GET /branches/hq` (Pa1KaXmj,
  SUPERADMIN/ADMIN) is also before `:id`: `branch.find_hq` projected to
  `{id, name, code, type, status, address, region_id, region}` (no money
  fields; region via `branch.find_by_id`, best-effort) — the «Markaziy ombor»
  option of the warehouse-create dialog. An older gateway without this route
  answers 400 (`:id` + `ParseBigintIdPipe`), so FE treats 400/404 as «no HQ».

### 5.4 Cashbox invariant
The sum of cashbox balances must reconcile with recorded movements. Enforced in
finance-service and auditable via `npm run db:check-cashbox`. The frontend never
edits balances directly except via `fill`/`spend`/`update_balance`.

### 5.5 Provider integration & inbound webhooks
Operators register providers (`external_integration`, AES-encrypted creds).
Outbound: dispatch shipments, universal `request`/`search_by_qr` (SSRF-guarded).
Sync queue processes provider order feeds. COD `provider_receivable` accrues;
`remittance.create` settles it. Inbound `POST /webhooks/{slug}` is
**unauthenticated at JWT layer** — the gateway captures **raw bytes** and forwards
to `integration.webhook.receive`, which verifies the **HMAC** with the per-provider
secret (secret never reaches the gateway).
**Details:** memory `pcs_parity_initiative.md`.

**2-xil yetkazuvchi (2026-12-06):** dispatch endi avtomatik — posilka
kompaniyaga bog'langan HQ kuryeriga biriktirilsa (order-service outbox
`integration.dispatch.courier_changed`) navbatga tushadi va kompaniya API'siga
ketadi; Elchi bekor qilsa — bekor so'rovi. Shablonlar `ldg` / `elchi_standard`
(kompaniyalar uchun hujjat: `docs/public/DISPATCH_API.md`) / `custom`. Tafsilot —
§3 integration-service, «2-xil tashqi yetkazuvchi».

**Carrier API (`/carrier/*`, 2026-11-10)** — the opposite of the dispatch
flow above: the external company pulls from US, acting as one courier.
`CarrierApiKeyGuard` (`X-Api-Key: elc_…`, IP allowlist via
`CF-Connecting-IP`, `CarrierThrottlerGuard` 120/min) sets `req.carrier`;
`CarrierGatewayController` forwards every action with requester
`{ id: courier_user_id, roles: ['courier'] }` to the EXISTING courier RMQ
commands, so ownership checks, the status machine, the FOR_COURIER cashbox,
settlement FIFO and tracking are unchanged (no `markByProvider`, no
`provider_receivable`):
- `POST /carrier/scan {qr_token}` — `order.find_by_qr_enriched`; only an order
  whose `courier_id`/`holder_courier_id` is that courier (else 404, same text
  as not-found — unlike internal couriers, who may QR-look-up any parcel);
  `on the road` → `logistics.post.receive_order` (→ `waiting`).
- `POST /carrier/orders/:id/status` — `sold|partly_sold|cancelled|rollback` →
  `order.sell|partly_sell|cancel|rollback_waiting` (`target_status: waiting`).
  `rollback` is HIDDEN and per-account (`req.carrier.rollback_enabled`, set
  by `CarrierApiKeyGuard`, default off): the body is validated by
  `@CarrierStatusBody()` (`carrier-status-body.ts`, NOT the global pipe) with
  `CarrierOrderStatusRequestDto` (off) or
  `CarrierOrderStatusWithRollbackRequestDto` (on), so with the toggle off
  `rollback` gets exactly the unknown-value 400 (message lists only
  `sold, partly_sold, cancelled` — in every case) before any read/RPC; a
  controller guard repeats the check. Absent from `/carrier-docs`, the static
  spec and `docs/public/*` (guard: `carrier-public-docs.no-rollback.spec.ts`);
  internal runbook `docs/ops/carrier-rollback.md`.
  `Idempotency-Key` REQUIRED (400 `CARRIER_IDEMPOTENCY_KEY_REQUIRED`) →
  `resolveOrderCreateRequestId(courier_user_id, key)`. order-service
  courier-op keys never expire, so after the op a RAW re-read
  (`order.find_by_id`) compares the status: not a target AND unchanged →
  409 `CARRIER_IDEMPOTENCY_KEY_STALE` (silent replay of an older attempt);
  raw read fails → 503. The enriched re-read only builds the body
  (`refreshed:false, order:null` on failure — never 5xx after commit).
  Downstream 404 after the ownership check → 503 (partly-sell item mismatch
  → 400). Optional multipart `proof` (type/size checked like file-service,
  `order-proof-upload.ts`, shared with `/orders/sell|cancel|partly-sell`).
  v1 has no `extraCost`/`paidAmount` (the 202 market-approval path doesn't
  fit a machine client).
- `POST /carrier/returns {order_ids}` — cancelled parcels (incl. partly-sell
  remainders) → `logistics.post.cancel.create` with the courier requester;
  repeats are idempotent (an order whose `canceled_post_id` post has
  `courier_id` = the carrier courier counts as the carrier's own — also for
  scan/status ownership after custody moved to the branch).
- `GET /carrier/orders` (`order.find_all_enriched`, `courier_ids=[id]`),
  `GET /carrier/cashbox` (`finance.cashbox.my`, FOR_COURIER; history window
  `from`/`to` YYYY-MM-DD, default last 30 days, max 92). Scan also receives
  `waiting_customer`. Rows whose geo/customer/market enrichment came back
  empty (enrichOrders swallows RPC errors) → retry once, then 503 — SOATO
  never silently null.
- Responses use `toCarrierOrderView` / `toCarrierCashboxView`, allowlists —
  internal order fields and staff data never leak; region/district are
  `{ id, soato_code }` (only a valid 4/7-digit code, else null). Rate limit:
  `CarrierThrottlerGuard` keys per carrier across ALL endpoints
  (`CARRIER_THROTTLE_LIMIT/TTL_MS`, read per request). Related fixes outside
  the gateway: logistics `receiveOrderWithScannerCourier` accepts only
  `on the road`/`waiting_customer` (status guard 2026-11-07; anything else,
  incl. WAITING, → 400 `order_not_receivable`) — a concurrent duplicate carrier
  scan treats that 400 as a plain re-scan (re-read, `received:false`); order-service
  `mergePartialChildrenBack` keys lines by product_id or product_name and skips
  remainders already put into a return post (`canceled_post_id`) or ever sent
  in one (`order_tracking.to_status = 'cancelled (sent)'` — after
  `receiveCanceledPost` the id is cleared but the parcel is at the
  branch/HQ, 2026-12-12). Admin: `/admin/carriers` (SA/ADMIN).
  Public contract: `docs/public/CARRIER_API.md` (doc↔DTO spec
  `carrier-api-docs-contract.spec.ts`).
- **Olcha-style access (2026-11-27, owner):** the carrier half of
  https://api.olchamarket.uz/swagger mirrored under `/carrier/` (base URL
  `BASE_URL/carrier` → identical paths/fields/shapes). `POST
  /carrier/auth/token` (`CarrierAuthGatewayController`, `@Public`, IP throttle
  `CARRIER_AUTH_THROTTLE_LIMIT` 20/min) `{username = carrier account id,
  password = elc_ key}` (JSON or form) → `{access_token, token_type: Bearer,
  expires_in: 3600}`; errors Yii2-shaped `{name, message, code: 0, status}`.
  JWT signed by `CarrierTokenService` with an HMAC-derived key from
  `ACCESS_TOKEN_KEY` (aud `elchi-carrier-api`) — never valid as a staff token
  and vice versa; claims `sub` + `kfp` (key fingerprint,
  `carrierTokenFingerprint(api_key_hash)`). `CarrierApiKeyGuard` accepts
  `Authorization: Bearer` on ALL `/carrier/*` when `X-Api-Key` is absent →
  `integration.carrier.validate_token {id, token_fp}` (rotate/delete → 401
  immediately), then the same `admit` checks (active/IP/courier). `POST
  /carrier/qrorder/find {qr_code}` = `scan` core (`scanAndReceive`, receives
  `on the road`/`waiting_customer`) → `{success, msg, data}`
  (`toCarrierQrOrderData`: SOATO ints, digits-only phones, `total_price` = COD,
  `delivery_price` 0, `items` text readable by `external-items-text.ts`);
  only `on the road`/`waiting_customer`/`waiting` else 400. 400/404 →
  HTTP 200 `{success:false, msg, status}` (`CarrierOlchaExceptionFilter`,
  wraps `AllExceptionsFilter`; Elchi code → `error_code`). Contract:
  `docs/public/CARRIER_API.md` §10.
- **Olcha root aliases (2026-11-27, owner «Ha, qo'sh»):** `POST /auth/token`
  and `POST /qrorder/find` (also `/v1/...`) — a carrier built for Olcha only
  swaps the domain. `CarrierOlchaRootGatewayController` (`@Controller()`) has
  NO logic: it delegates via `ModuleRef` to the same `/carrier/*` handlers,
  and both paths take guards/throttle/filter/Swagger from the shared
  decorators in `carrier-olcha-routes.ts` (`CarrierApiAccess`,
  `CarrierAuthTokenRoute`, `CarrierQrOrderFindRoute`; parity spec
  `carrier-olcha-root.spec.ts`). `CarrierThrottlerGuard` key is
  endpoint-agnostic → one 120/min bucket per account across both paths.
  Staff `AuthGatewayController` (`/auth/login` …) has no `auth/token`; its
  filters/throttles don't apply. Other `/carrier/*` routes are NOT exposed at
  the root. Carrier Swagger includes the two root paths
  (`CARRIER_ROOT_ALIAS_PATHS`).
- **Courier API (2026-12-03, Toshkent Pochta):** `POST /orderstatus/update`
  `{order_id, status}` (root and `/carrier/`, `CarrierCourierStatusRoute`) —
  the result endpoint of the Olcha-platform Courier API that sites (Alion) also
  expose; the company sends us results the same way it sends them to sites.
  Default dictionary (`carrier-courier-api.ts`): `12`/`completed` → `order.sell`,
  `7`/`cancelled` → `order.cancel` (reason OTHER), `1`/`pending` → ack (no
  change), `returned` → rollback (only with the account's rollback toggle).
  No Idempotency-Key: repeat-safe by STATE (already in target → success, no
  RMQ). `POST /payment/update` and `/debt/update` → ack + log only (money goes
  through the courier cashbox). Errors → HTTP 200 `{success:false,msg,status}`
  (`CarrierOlchaExceptionFilter('result')`). Per-account dictionary
  (2026-12-03): `request.carrier.status_map` (from `validate_key` /
  `validate_token`, sanitized in `CarrierApiKeyGuard.admit`) replaces the
  defaults when set; unknown-value 400 then lists that account's values
  (rollback rows hidden).
- **Carrier request journal (2026-12-03):** `CarrierRequestJournal`
  (`carrier-request-journal.ts`). `CarrierApiKeyGuard` calls `begin(req,
  accountId)` as soon as the account is known (key resolved, or a token with a
  valid signature — so 403 inactive/IP/courier and revoked-token 401 are
  logged); `/auth/token` begins with the numeric `username` (wrong password →
  401 in that account's journal; non-existent id dropped by the FK). Unknown
  key / bad-signature token → nothing. `CarrierRequestJournalInterceptor`
  (in `CarrierApiAccess` and `CarrierAuthTokenRoute`, so root aliases too)
  records handler/pipe errors BEFORE the Olcha filter → the LOGICAL 400/404
  is stored even though the HTTP status is 200; guard errors are recorded in
  the guard; throttler 429 comes from `res.statusCode`. On `res` `finish`
  (or `close` → 499) it fire-and-forget `emit`s `integration.carrier.request_log`
  once; emit errors are swallowed (request never slowed/failed). Handlers add
  short notes (`#id qabul qilindi`, `12 → sold (#id)`, `Token berildi`); 5xx
  messages get `trace_id`. Admin (SA/ADMIN): `GET /admin/carriers/:id`,
  `GET /admin/carriers/:id/requests?page&limit&only_errors&kind`,
  `GET /admin/carriers/:id/activity`; `PATCH /admin/carriers/:id
  {status_map}`; `POST /admin/carriers {name, courier_id | courier{…}}`.
  **«Posilkalar» (2026-12-06):** `GET /admin/carriers/:id/parcels?page&limit
  &status` — gateway: `integration.carrier.find_one` → `order.find_all_enriched
  {holder_courier_ids:[kuryer], holder_type:'COURIER', status}` (sukut on the
  road, waiting, waiting_customer, cancelled; slug ham; boshqasi 400),
  `carrier-parcels-view.ts` allowlist ko'rinishi + `summary`
  (`order.courier.held_summary`); order-service yo'q → 503. `GET
  /admin/carriers/:id` javobiga `parcels {active, cancelled_held, total,
  active_amount}` (3 s, fail-soft `null`).
- Separate Swagger for carriers: `/carrier-docs` (+ `-json`), built by
  `carrier-swagger.ts` from the gateway doc filtered to `/carrier/*` + the two
  Olcha root aliases (unused
  schemas and other security schemes pruned; `X-Api-Key` = `carrier-api-key`
  scheme). Independent of `/api`: in production (staging image too) mounted
  ONLY with `CARRIER_SWAGGER_ENABLED=true` + `CARRIER_SWAGGER_PASSWORD`
  (Basic Auth; no password → stays closed). Its description is the quickstart
  (`CARRIER_SWAGGER_GUIDE` = `docs/public/CARRIER_API_QUICKSTART.md`, spec
  keeps them equal). `npm run openapi:generate` also writes
  `docs/public/carrier-openapi.json` (servers: production + test
  `test-api.elchipochta.uz`, `CARRIER_API_SERVERS`); CI drift gate checks both
  specs. Guide/quickstart examples use `BASE_URL` + a «Muhitlar» table.

---

## 6. Cross-cutting conventions (apply everywhere)

- **Response envelope:** `{ statusCode, message, data }` via `successRes`.
- **Requester signature (gShYHHGj, P2·B):** a message whose payload carries a
  requester claim (`requester`, `requester_id`, `requester_roles`, `actor`,
  `user`) gets an `x-requester-sig` AMQP header, `v1.<kind>.<iat>.<hmac>` over
  kind + cmd + iat + sha256(data), 120 s TTL. Signed once in
  `RequestContextRmqSerializer` (every RMQ client; `kind` = `gateway` in
  api-gateway via `setRmqSignerKind`, `internal` for service→service and the
  outbox relay, signed at publish time), checked once in `RmqTraceInterceptor`
  (global in every service) before pipes/handlers. Claim-less messages are
  `system` and need no signature. `RMQ_REQUESTER_SIG_MODE`: `off` (default, no
  header, no check), `log` (warn only, staging forces it),
  `enforce` (403 + DLQ, boot fails without `RMQ_REQUESTER_SIG_SECRET`).
  Handlers and payloads are unchanged. Not checked: the gateway's own realtime
  consumer (no interceptor, no requester). HMAC is symmetric, so this does not
  stop a container that has read the secret; rollout, limits and the per-service
  RabbitMQ permissions: `docs/ops/rmq-service-users.md`.
- **RMQ handler pattern:** controllers wrap logic in `executeAndAck`. Errors →
  nack `requeue=false` (message dropped) — be careful adding new patterns.
- **Auth/RBAC:** JWT (`ACCESS_TOKEN_KEY`); gateway guards `JwtAuthGuard` +
  `RolesGuard` (`@Roles(...)`) + `SelfGuard`. JWT payload: `{sub, username,
  roles[], branch_id?}`. Roles are lowercase. Full role→route matrix in the
  frontend guide §11.
- **Tracing:** `x-request-id` minted/echoed at gateway → `requestContext` →
  `trace_id` in every RMQ payload → pino logs. Use for end-to-end correlation.
- **Rate limiting:** `ThrottlerModule` global (~60/min/IP); auth endpoints have
  their own per-IP counters: login 30/min (`AUTH_THROTTLE_*`), refresh 60/min
  (`AUTH_REFRESH_THROTTLE_*`) — fix3 RBAC-11. `POST /csp-report` — 30/min/IP
  (KwodkKWY, `CSP_REPORT_THROTTLE`).
- **Idempotency / outbox / activity-log / soft-delete:** available in
  `libs/common` — use for money ops and audit-sensitive writes.
- **Validation:** gateway `ValidationPipe` is `whitelist + forbidNonWhitelisted`
  → unknown body fields are rejected (400). The global pipe is `UzValidationPipe`
  (ZDweRm02, `apps/api-gateway/src/validation`): class-validator texts are
  translated to Uzbek by `translateValidationMessage` (`libs/common/src/validation`)
  keeping the field name and nested path; custom DTO messages stay.
- **Error texts (ZDweRm02):** user-facing 4xx/5xx messages are Uzbek. Exceptions:
  `/partner/*` DTOs (list `PARTNER_API_DTOS`, a spec walks the controller — add new
  partner DTOs there), `order.cancel` on the partner path
  (`partner-cancel-messages.ts`: `rmqRequestStrict` forwards the text to the
  partner), webhooks, `integration-service`, and strings matched by code/FE
  (`Session revoked`, `Idempotency in_progress`, `Cashbox already exists`).
  Business logic must branch on `statusCode` / `code`, never on message text.

---

## 7. Infra, config & ops

- **docker-compose.prod.yml** services: `rabbitmq`, `postgres`, `minio`,
  `migration-runner`, `api-gateway`, `cloudflared`, + all 15 other services.
  Volumes: `rabbitmq_data`, `postgres_data`, `minio_data`.
- **Konteyner qotirish (qUEE0Bgd):** servis image'lari `USER node` (fayllar
  root'niki, `/app` ga yozilmaydi — ilova diskka yozmasligi kerak, kerak bo'lsa
  faqat `/tmp`). Compose: `x-hardening` (`no-new-privileges`, `cap_drop: ALL`) app
  servislari, cloudflared va ops sidecar'lariga; `x-backup-hardening`
  (+ `DAC_OVERRIDE`, `DAC_READ_SEARCH`) `db-backup` / `backup-offsite` ga — ular
  root qoladi, chunki `backups/` dagi dump'lar 0600 va turli egalarniki.
  postgres/rabbitmq/minio ta'rifiga hardening qo'shilmagan (entrypoint root'da
  ishlaydi; ta'rif o'zgarsa deploy qayta yaratadi).
- **Ops sidecar'lari (qUEE0Bgd):** `migration-runner`, `db-reconcile`,
  `activity-log-prune` — `Dockerfile.ops` (kod + dev deps image ichida, repo
  bind-mount va ishga tushishdagi `npm ci` yo'q). Kod image'da bo'lgani uchun
  `deploy.yml` ishlayotgan sidecar'larni har deploy'da yangilaydi; ularni o'zi
  yoqmaydi.
- **Image'lar (qUEE0Bgd):** rabbitmq va cloudflared — tag + digest. rabbitmq
  deploy'da `--no-recreate`: qayta yaratilsa broker foydalanuvchilari yo'qoladi
  (`docs/ops/secret-rotation.md` §3). minio — `pull_policy: never`
  (`minio/minio` Docker Hub'da 404, digest'ga o'tish uchun serverdagi image
  tekshirilishi kerak), postgres — `pull_policy: missing`.
- **Deploy darvozalari (AFiXurLH):** `deploy.yml` skriptining boshida env preflight
  (`POSTGRES_PASSWORD` ≥ 24, `SUPERADMIN_PASSWORD` ≥ 12, serverga tegilmasdan; chegaralar
  Joi bilan bir xil, biri o'zgarsa ikkinchisi ham), gateway almashgandan keyin readiness
  darvozasi: `/health/readiness` ~3 daqiqada ketma-ket 2 marta 200 bermasa rollback.
  Readiness'ga notification'ning `degraded` holati ham kiradi (bot tokeni bor, `getMe` o'tmagan).
- **Off-site zaxira (6RaEn5cN):** `backup-offsite` (DB) va host cron `backup-minio-offsite.sh`
  (MinIO) → R2. `OFFSITE_ENCRYPTION_KEY` (≥ 32, sukut bo'sh) bilan rclone `crypt` orqali
  `encrypted/` prefiksiga; kalit yaroqsiz bo'lsa run yiqiladi, ochiq nusxaga qaytmaydi. Oylik mashq:
  `restore-drill.yml` (`RESTORE_DRILL_ENABLED`, sukut o'chiq). `docs/ops/db-backups.md` §6.7.
- **CI image'lar (ZfI9nERJ):** repo variable `CI_IMAGES_ENABLED` (`staging` | `true`, sukut
  o'chiq) bilan alohida `build-images` job'i GHCR'ga build/push qiladi (`packages: write` faqat
  unda); deploy job'lari faqat o'qish tokeni bilan pull qiladi, compose tag'i ishlatishdan
  oldingina ko'chadi, server `up --no-build` ishlatadi; o'chiq yoki registry xatosi — serverda
  `--build`, rollback har doim serverda. `docs/ops/staging.md` §6.3.
  Tashqi monitor: `uptime-monitor.yml`. Rotatsiyada gateway swap bilan almashadi; rabbitmq'ga
  tegmaslik uchun qo'lda `up -d` faqat `--no-deps` + servis ro'yxati bilan.
- **Schemas:** `scripts/init-schemas.sql` auto-creates every `*_schema` on
  Postgres start. Per-service `DB_SCHEMA` env (defaults in `libs/common/src/config`).
  `dispatch_schema` (Elchi Tezkor, BE-01) is owned by `dispatch-service`
  (skeleton since BE-01 PR-2) and has no tables yet.
- **Adding a new service — registration checklist** (dispatch-service, BE-01
  PR-2, touched all of these): `apps/<svc>/` (`main.ts` with pino, Sentry,
  `RmqTraceInterceptor`, `setupDlqTopology`, `connectMicroservice(...,
  {inheritAppConfig: true})`, `registerLiveness`, a unique port;
  `Dockerfile`; `tsconfig.app.json`); `nest-cli.json`; `package.json`
  (`build:all`, `start:<x>`, `start:all`, `start:prod:<x>`); Joi schema in
  `libs/common/src/config/index.ts` (+ the gateway key if the gateway calls
  it); `.env.example` **and** `.env.staging.example` (CI parity check);
  `docker-compose.yml`, `docker-compose.prod.yml` (limits, healthcheck port),
  `docker-compose.staging.yml` (`env_file: !override` — CI renders it);
  `deploy.yml` `APP_SERVICES` then `node
  scripts/staging/sync-deploy-workflow.mjs`; gateway `RmqModule.register` +
  `HealthController` probe + `apps/api-gateway/test/gateway-test-env.ts` /
  `health.e2e-spec.ts`; `scripts/di-boot-smoke.sh` queue list (the service
  itself is picked up from `ls apps`); schema in migration +
  `scripts/init-schemas.sql` + `scripts/db-prepare.ts` + staging anonymize
  lists; service lists in `scripts/rotate-secrets.sh`,
  `scripts/rotate-datastore-secrets.sh`, `docs/ops/db-backups.md`,
  `docs/audit/SECRET_ROTATION_RUNBOOK.md`; `docs/ops/rmq-service-users.md`;
  app counts in `container-hardening.qUEE0Bgd.spec.ts` /
  `ops-ci-images.ZfI9nERJ.spec.ts`; this map. CI images
  (`scripts/ci-build-images.sh`) pick `apps/*/Dockerfile` up by themselves.
- **Migrations:** TypeORM (`typeorm.config.ts`, `migrations/`,
  `npm run migration:*`). `npm run db:prepare`.
- **Env:** `.env.example` is the template; `.env.production` is server-managed.
  Every var is validated by a Joi schema in `libs/common/src/config/index.ts`.
  `TEZKOR_ENABLED` (gateway only, default `false`) — Elchi Tezkor `/tezkor/*`
  routes 404 while off.
- **fix3 env (2026-10-01):** `AUTH_THROTTLE_LIMIT` default 30 (if
  `.env.production` still pins `AUTH_THROTTLE_LIMIT=10`, login stays at 10/min —
  remove or raise it; refresh no longer uses it); new
  `AUTH_REFRESH_THROTTLE_LIMIT` (60) and `AUTH_REFRESH_THROTTLE_TTL_MS` (60000),
  both in `.env.example` (recreate api-gateway to apply). integration-service
  now also reads `RABBITMQ_LOGISTICS_QUEUE` (present in the shared
  `.env.production`; not in `integrationValidationSchema`). Telegram:
  `TELEGRAM_BOT_TOKEN` (notification bot; empty = listener off) is still a
  placeholder on prod and `ORDER_BOT_TOKEN` is unset — neither bot works until
  ops sets real tokens.
- **fix3 deploy order:** backend first (all services — `libs/common` changed),
  then the frontend. Ship together: api-gateway + order-service (PATCH →
  `order.update_from_api`; a gateway alone gets no handler → 504),
  api-gateway + logistics-service (`district.update` needs the forwarded
  requester), api-gateway + branch-service (raised timeouts),
  integration-service + order-service (prepaid amounts).
- **Deploy:** Cloudflare Tunnel → `api.elchipochta.uz`. Details in memory
  `deployment_domain_setup.md`.
- **Useful scripts:** `npm run start:all` (dev, all services), `build:all`,
  `openapi:generate`, `audit:frontend`, `db:check-cashbox`, `db:sync:sato`.

---

## 8. Concept → file index (where to look)

| Need | Path |
|---|---|
| Public HTTP routes | `apps/api-gateway/src/*-gateway.controller.ts` |
| Auth guards / JWT | `apps/api-gateway/src/auth/`, `apps/identity-service` |
| Realtime (socket.io) | `apps/api-gateway/src/realtime/` |
| Inbound webhooks | `apps/api-gateway/src/webhook-gateway.controller.ts` + `integration-service` (CRM: `src/crm/`) |
| CSP violation reports (`POST /csp-report`, @Public, log-only `event: csp_violation`) | `apps/api-gateway/src/csp-report/` |
| All enums / state machines | `libs/common/enums/index.ts` |
| Env contracts (Joi) | `libs/common/src/config/index.ts` |
| Delivery price formula (pure) / tariffs | `libs/common/src/pricing/delivery-pricing.ts` / `apps/logistics-service/src/delivery-pricing/` |
| Warehouse (stock, reservations, RPCs) | `libs/common/src/catalog/warehouse.ts` / `apps/catalog-service/src/warehouse/` / `apps/api-gateway/src/warehouse-gateway.controller.ts` |
| RMQ client / ack helper | `libs/common/src/rmq/` |
| Order logic & settlement | `apps/order-service/src/` |
| Money / cashboxes / ledger | `apps/finance-service/src/` |
| Branch tree / transfers | `apps/branch-service/src/` + order-service batch entities |
| Provider sync / webhooks | `apps/integration-service/src/` |
| Frontend contract | `docs/frontend/openapi.json` + guides |
| Elchi Tezkor (2-step approval, settings, flag) | `libs/common/src/tezkor/` / `apps/finance-service/src/tezkor-approval/` / `apps/order-service/src/tezkor-settings/` / `apps/api-gateway/src/tezkor/` |
| Elchi Tezkor city order (model, `city_status` machine, transition applier) | `libs/common/src/tezkor/city-status.ts` / `apps/order-service/src/entities/city-order*.entity.ts` / `apps/order-service/src/city/` / migration `1716000000306` |
| Elchi Tezkor dispatching (offers, assignment, routes — skeleton) | `apps/dispatch-service/` (`dispatch_schema`, `dispatch_queue`, port 3025) |
| Existing planning docs | `docs/BRANCH_*.md` |

---

## 9. Open / notable state (as of last sync)

- **c2c-service** is fully built internally but **not exposed via the gateway**.
- **dispatch-service** (Elchi Tezkor) is a **skeleton**: only `dispatch.health`
  (gateway readiness), no tables, no gateway routes yet.
- **analytics-service** has **no database** (aggregator). **file-service** keeps
  objects in MinIO; `file_schema` holds only its bookkeeping tables.
- Frontend has significant **coverage gaps** vs backend — see
  [`docs/frontend/COVERAGE_REPORT.md`](./frontend/COVERAGE_REPORT.md)
  (Investor, Integration-sync, Finance shift/salary/operator, Files, Excel,
  branch-config, analytics-reports not yet wired; several stale paths). Since
  2026-10-01 shift open/close is wired for SUPERADMIN/ADMIN (MAIN cashbox).
- Active initiatives tracked in memory: settlement/compensation, branch system,
  PCS parity, order-flow money fixes, audit findings.
- **After the fix3 deploy (ops, 2026-10-01):** the code stops new cases but does
  not repair old data — the 140 000 phantom on courier 289's FOR_COURIER
  cashbox (a manager rollback before M1; correction or test-data wipe); order
  65 still attached to an HQ region NEW post (LC-03); money outbox events
  already `failed` before M8 (`outbox_events` in `order_schema` /
  `finance_schema` — review, then `requeueFailed`/README SQL; for a failed
  `order.settlement.advance` first check the FIFO was not applied);
  partly-sold orders from before fix3 with 0/stale `extra_cost`; external /
  partner orders with `region_id` NULL; couriers without a cashbox (CODE-26,
  grep logs for "Saga compensation").
- **fix3 residuals / open decisions:** ~~decision #7 is enforced only by the FE~~
  — enforced by the gateway since 2026-10-25 (IjqTYQks); ~~one refresh session per
  account (RBAC-10)~~ — resolved by Elchi Pochta #3 (per-login sessions,
  2026-10-21); courier assignment is last-write-wins (CODE-25, needs a
  compare-and-set on `courier_id`); the per-order PAID sync after a market
  payout is an approximation and in-process (M9/M2 — should come from
  `hq_to_market` settled ids); a manager may still **cancel** a courier-held
  order (LC-04); a stale extra-cost approval can still be approved after a
  courier restore (M3); after an SA credit a PENDING row equal to the carry
  waits for the courier's next payment and `close_zero_courier_rows` needs
  carry 0 (M6); the plain PENDING rollback path takes no carry lock
  (pre-existing); COURIER keeps `GET region/stats/all` (aggregates only,
  RBAC-14); partner tariff ownership = username prefix `mp<partner_id>_`
  (RBAC-13); identity `sanitize()` still returns salary/commission to internal
  consumers (CODE-08); the market dashboard `topMarkets` leaderboard is shared
  (RBAC-02 decision); registrators no longer see MAIN cashbox history; no SA
  "detach order from NEW post" endpoint (FE hides the action, LC-15); no
  salary payout command (FE hides "Maosh to'lash"); `GET /export/shifts.xlsx`
  is not wired in the FE; bound Telegram
  groups get no automatic order alerts; FE popups are capped at 100 rows
  (FE-PAY-13).
```
