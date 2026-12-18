#!/usr/bin/env bash
#
# Reclaim the disk a deploy leaves behind (Audit devops).
#
# Every deploy rebuilds and retags the 14 service images, and the superseded
# ones stay on disk because a running container still references them by id.
# The build that produced them leaves its cache behind too. Nothing capped
# either, so over five months the box reached 156G/81% full — 87.65GB of build
# cache and 640 images — while the data the project actually owns (the
# postgres/rabbitmq/minio volumes) was 138MB of that.
#
# `docker image prune -a` does NOT cover this. The daemon uses the containerd
# image store, where prune only drops dangling images, not the superseded
# service tags. So this matches image ids against what the containers actually
# reference and removes the rest — which can never touch an image in use.
#
# Usage:
#   scripts/docker-gc.sh                 # ad-hoc
#   CACHE_KEEP=72h scripts/docker-gc.sh  # keep less build cache
#   DRY_RUN=1 scripts/docker-gc.sh       # only list what would go; removes nothing
#
# Runs automatically at the end of a successful deploy (.github/workflows/
# deploy.yml). A weekly cron on the server is the backstop for the weeks
# nothing ships:
#   15 4 * * 0  root  /usr/local/bin/elchi-docker-gc > /var/log/elchi-docker-gc.log 2>&1
#
# The hard ceiling is separate and belongs to the daemon: /etc/docker/
# daemon.json sets builder.gc maxUsedSpace=10GB, minFreeSpace=20GB.
set -uo pipefail

# Build cache younger than this is kept — the next deploy reuses it, and the
# daemon's GC caps the total no matter what this leaves.
CACHE_KEEP="${CACHE_KEEP:-168h}"

inuse="$(mktemp)"
trap 'rm -f "$inuse"' EXIT

case "${DRY_RUN:-}" in 1 | true) DRY_RUN=1 ;; *) DRY_RUN= ;; esac

# Every container, not just running ones: a stopped container is still a
# rollback target and its image must survive.
containers="$(docker ps -aq)"
printf '%s\n' $containers | xargs -r docker inspect -f '{{.Image}}' | sort -u > "$inuse"

# ...and the image each container's tag (`.Config.Image`, e.g.
# elchi-staging-order-service) points to NOW. On the containerd store a
# rebuild of unchanged code (a rollback's `up --build`) moves the tag to a new
# image id, but compose does not recreate the container (its image label is
# the same), so `.Image` keeps the old id. Matching on `.Image` alone removed
# the tagged image: staging 2026-12-18 ran 11 services with no image left and
# a manual `up --no-build` failed with "No such image". The tag's image is
# what the next `up --no-build` / restart uses, so it is in use too. A tag that
# no longer resolves is not an error — nothing to keep for it.
kept_by_tag=0
for ref in $(printf '%s\n' $containers | xargs -r docker inspect -f '{{.Config.Image}}' | sort -u); do
  id="$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null)" || continue
  [ -n "$id" ] || continue
  grep -qx "$id" "$inuse" && continue
  echo "$id" >> "$inuse"
  kept_by_tag=$((kept_by_tag + 1))
done

removed=0
for id in $(docker images --no-trunc --format '{{.ID}}' | sort -u); do
  grep -qx "$id" "$inuse" && continue
  if [ -n "$DRY_RUN" ]; then
    echo "docker-gc: would remove $id"
    removed=$((removed + 1))
    continue
  fi
  # -f: an image can carry several tags; failing on one must not stop the sweep.
  if docker rmi -f "$id" >/dev/null 2>&1; then
    removed=$((removed + 1))
  fi
done

if [ -z "$DRY_RUN" ]; then
  docker builder prune -f --filter "until=$CACHE_KEEP" >/dev/null 2>&1 || true
fi

echo "docker-gc:${DRY_RUN:+ DRY_RUN} images_removed=$removed images_kept_by_tag=$kept_by_tag cache_kept=$CACHE_KEEP disk=$(df -h / | awk 'NR==2{print $5" used, "$4" free"}')"
