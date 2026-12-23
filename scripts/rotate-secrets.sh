#!/usr/bin/env bash
#
# Secret-rotation helper (audit P0 — see docs/audit/SECRET_ROTATION_RUNBOOK.md).
#
# What it does (LOCAL, non-destructive):
#   1. Backs up the current .env.production to .env.production.bak.<timestamp>.
#   2. Writes a NEW file .env.production.new with fresh random values for every
#      openssl-generatable secret (JWT keys, DB/MinIO/Swagger passwords, and the
#      password embedded in POSTGRES_URI / RABBITMQ_URI).
#   3. Leaves the secrets that CANNOT be auto-generated (bot tokens, tunnel
#      token, superadmin password) untouched and prints them as manual TODOs.
#
# It does NOT touch the live .env.production, does NOT restart anything, and does
# NOT print any secret value — the new values only ever land in .env.production.new
# (git-ignored). Review that file, then rename it over .env.production yourself and
# apply the datastore-side changes (§1 of the runbook).
#
# Usage:  bash scripts/rotate-secrets.sh
set -euo pipefail

SRC=".env.production"
NEW=".env.production.new"
TS="$(date -u +%Y%m%d-%H%M%S)"
BAK=".env.production.bak.${TS}"

[ -f "$SRC" ] || { echo "❌ $SRC not found (run from the repo root on the server)."; exit 1; }

cp "$SRC" "$BAK"
cp "$SRC" "$NEW"
echo "🔒 Backed up $SRC -> $BAK"

# --- helpers ------------------------------------------------------------------
# Replace KEY=<anything-to-eol> with KEY=<value> in $NEW, only if the key exists.
set_key() {
  local key="$1" val="$2"
  if grep -qE "^${key}=" "$NEW"; then
    # value is hex (no /,&,| specials) so a simple sed is safe; use | as delim.
    sed -i -E "s|^(${key}=).*$|\1${val}|" "$NEW"
    echo "  ✓ rotated ${key}"
  fi
}
# Replace the password component of a URI value: scheme://user:PASS@host...
set_uri_password() {
  local key="$1" val="$2"
  if grep -qE "^${key}=" "$NEW"; then
    sed -i -E "s|^(${key}=[a-zA-Z0-9+.-]+://[^:@/]+:)[^@]*(@)|\1${val}\2|" "$NEW"
    echo "  ✓ rotated ${key} (embedded password)"
  fi
}
# Keep the old integration secret as *_PREVIOUS: rows in the DB (partner
# credentials, the web push key) are encrypted with it and would be unreadable
# without it. Values shorter than 32 chars are skipped — the config validation
# rejects them. The value is never printed.
keep_previous_integration_secret() {
  local key="INTEGRATION_CREDENTIAL_SECRET" old
  old="$(sed -n "s/^${key}=//p" "$SRC" | tail -n 1)"
  if [ "${#old}" -lt 32 ]; then
    echo "  ⚠️  ${key} is missing or shorter than 32 chars — ${key}_PREVIOUS not written"
    return 0
  fi
  grep -vE "^${key}_PREVIOUS=" "$SRC" > "$NEW"
  # The file may not end with a newline.
  [ -z "$(tail -c 1 "$NEW")" ] || echo >> "$NEW"
  printf '%s\n' "${key}_PREVIOUS=${old}" >> "$NEW"
  echo "  ✓ kept the old ${key} as ${key}_PREVIOUS"
}

echo "🎲 Generating fresh random secrets into $NEW ..."
# One password per datastore, reused in both the standalone key and its URI.
PG_PASS="$(openssl rand -hex 24)"
MQ_PASS="$(openssl rand -hex 16)"

keep_previous_integration_secret    # must stay first: it rebuilds $NEW from $SRC
set_key ACCESS_TOKEN_KEY            "$(openssl rand -hex 32)"
set_key REFRESH_TOKEN_KEY           "$(openssl rand -hex 32)"
set_key INTEGRATION_CREDENTIAL_SECRET "$(openssl rand -hex 32)"
set_key POSTGRES_PASSWORD           "$PG_PASS"
set_uri_password POSTGRES_URI       "$PG_PASS"
set_uri_password RABBITMQ_URI       "$MQ_PASS"
set_key MINIO_ACCESS_KEY            "$(openssl rand -hex 16)"
set_key MINIO_SECRET_KEY            "$(openssl rand -hex 24)"
set_key SWAGGER_PASSWORD            "$(openssl rand -hex 16)"

echo ""
echo "✋ MANUAL rotation still required (these can't be openssl-generated):"
echo "   - TELEGRAM_BOT_TOKEN / ORDER_BOT_TOKEN : @BotFather -> /revoke each, paste new token into $NEW"
echo "   - TUNNEL_TOKEN                         : Cloudflare Zero-Trust dashboard -> revoke + reissue"
echo "   - SUPERADMIN_PASSWORD                  : choose a strong, unique value (NOT the old one)"
echo "   - RABBITMQ user: rabbitmqctl change_password with the new password, never recreate the container"
echo ""
echo "Next:"
echo "   1. Fill the MANUAL values into $NEW."
echo "   2. Apply the datastore-side changes (Postgres ALTER USER, MinIO, RabbitMQ, Cloudflare, BotFather)"
echo "      using the NEW values — see docs/audit/SECRET_ROTATION_RUNBOOK.md §1."
echo "   3. mv $NEW $SRC   (review the diff first: diff $BAK $NEW)"
echo "   4. Recreate the services, then swap the gateway (no API gap):"
# Never a bare `up -d` / `up -d --force-recreate`: it recreates rabbitmq, whose
# node name is the container id. A new container opens an empty mnesia, the broker
# users are gone and no service can connect (qUEE0Bgd). --no-deps + an explicit
# list leaves it alone. cloudflared is rolled by hand (docs/ops/secret-rotation.md §8).
echo "      docker compose -f docker-compose.prod.yml up -d --no-deps --force-recreate postgres minio db-backup backup-offsite identity-service order-service catalog-service logistics-service finance-service notification-service integration-service analytics-service branch-service investor-service file-service c2c-service search-service ai-service dispatch-service"
echo "      bash scripts/rotate-datastore-secrets.sh gateway-swap --execute"
echo "   5. Keep INTEGRATION_CREDENTIAL_SECRET_PREVIOUS until every integration was saved again and"
echo "      notification-service logged the web push key as re-encrypted, then remove it."
echo ""
echo "⚠️  $NEW and $BAK are git-ignored — never commit them. Delete backups once verified."
