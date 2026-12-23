#!/usr/bin/env bash
# DI boot smoke: build qilingan har servis bundle'ini DB/RabbitMQ'siz qisqa
# ishga tushirib, Nest DI xatosini ushlaydi (aylanma import → konstruktor
# parametri `undefined` → "Nest can't resolve dependencies …").
#
# NEGA: 2026-10-17 prod deployda notification-service aynan shu sabab
# ko'tarilmadi. Unit testlar DI konteynerini qurmaydi, ts-jest esa dekorator
# metadatasini webpack bundle'idan boshqacha chiqaradi — xatoni faqat haqiqiy
# bundle ko'rsatadi. DI ulanishdan OLDIN hal bo'ladi, shuning uchun soxta
# (ishlamaydigan) DB/RMQ manzillari yetarli.
#
#   bash scripts/di-boot-smoke.sh                 # hamma servis
#   bash scripts/di-boot-smoke.sh notification-service order-service
#
# 2026-12-17: servislar PARALLEL (CI 15 servis ketma-ket ~5 daq edi: har biri
# build + 12 s kutish). Avval yo'q bundle'lar SMOKE_BUILD_JOBS (sukut 2) tadan
# build qilinadi (har servisning o'z dist/apps/<svc> papkasi), keyin har
# bundle SMOKE_SECONDS (sukut 12) davomida, SMOKE_BOOT_JOBS (sukut 5) tadan
# ishga tushiriladi — build bilan bir vaqtda emas, DI vaqti siqilmasin.
# Natija servislar tartibida chiqadi; tekshiruv mezoni o'zgarmagan.
set -u
cd "$(dirname "$0")/.." || exit 1

if [ "$#" -gt 0 ]; then
  SERVICES=("$@")
else
  mapfile -t SERVICES < <(ls apps)
fi

# Joi sxemalari talab qiladigan kalitlar — soxta, lekin formatga mos qiymatlar.
export NODE_ENV=production
export POSTGRES_URI=postgres://smoke:smoke@127.0.0.1:1/smoke
export RABBITMQ_URI=amqp://smoke:smoke@127.0.0.1:1
for q in ANALYTICS BRANCH C2C CATALOG FILE FINANCE IDENTITY INTEGRATION INVESTOR \
  LOGISTICS NOTIFICATION ORDER SEARCH AI GATEWAY DISPATCH; do
  export "RABBITMQ_${q}_QUEUE=smoke_${q,,}_queue"
done
# Sekret o'xshash qiymatlar HAR ISHGA TUSHISHDA tasodifiy generatsiya qilinadi:
# repoda literal sekret bo'lmasin (gitleaks secret-scan) va "zaif sekret"
# tekshiruvlaridan o'tsin.
rand_hex() { od -An -N"$1" -tx1 /dev/urandom | tr -d ' \n'; }
export MINIO_ENDPOINT=127.0.0.1
export MINIO_ACCESS_KEY="smoke-$(rand_hex 6)"
export MINIO_SECRET_KEY="$(rand_hex 24)"
export INTEGRATION_CREDENTIAL_SECRET="$(rand_hex 32)"
export SUPERADMIN_NAME=smoke SUPERADMIN_PHONE_NUMBER=+998900000000
export SUPERADMIN_PASSWORD="Sm-$(rand_hex 12)!"
export ACCESS_TOKEN_KEY="$(rand_hex 32)"
export REFRESH_TOKEN_KEY="$(rand_hex 32)"
export PORT=0

DI_ERROR="can't resolve dependencies|UnknownDependenciesException|UndefinedDependencyException|UndefinedModuleException|Config validation error"
SMOKE_SECONDS="${SMOKE_SECONDS:-12}"
BUILD_JOBS="${SMOKE_BUILD_JOBS:-2}"
BOOT_JOBS="${SMOKE_BOOT_JOBS:-5}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Fonda ko'pi bilan $1 ta jarayon qolguncha kutadi.
throttle() {
  while [ "$(jobs -rp | wc -l)" -ge "$1" ]; do sleep 0.2; done
}

# 1) Build: faqat bundle'i yo'q servislar.
for svc in "${SERVICES[@]}"; do
  [ -f "dist/apps/${svc}/main.js" ] && continue
  throttle "$BUILD_JOBS"
  (
    npx nest build "$svc" >"$work/$svc.build" 2>&1 \
      && [ -f "dist/apps/${svc}/main.js" ] \
      || touch "$work/$svc.build-failed"
  ) &
done
wait

# 2) Boot: DB/RMQ'siz qisqa ishga tushirish, chiqishi faylga.
for svc in "${SERVICES[@]}"; do
  [ -f "$work/$svc.build-failed" ] && continue
  throttle "$BOOT_JOBS"
  timeout "$SMOKE_SECONDS" node "dist/apps/${svc}/main.js" >"$work/$svc.boot" 2>&1 &
done
wait

# 3) Natija — servislar tartibida.
failed=0
for svc in "${SERVICES[@]}"; do
  if [ -f "$work/$svc.build-failed" ]; then
    echo "❌ $svc: build yiqildi"
    tail -n 20 "$work/$svc.build"
    failed=1
  elif grep -qE "$DI_ERROR" "$work/$svc.boot"; then
    echo "❌ $svc:"
    grep -E "$DI_ERROR" "$work/$svc.boot" | head -3
    failed=1
  else
    echo "✅ $svc: DI hal bo'ldi"
  fi
done
exit "$failed"
