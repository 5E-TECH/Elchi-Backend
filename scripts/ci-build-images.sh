#!/usr/bin/env bash
#
# ZfI9nERJ: build the service images on the GitHub runner instead of the server
# and push them to GHCR. Called by deploy.yml, only with CI_IMAGES_ENABLED.
#
#   ghcr.io/<owner>/<repo>/<service>:<IMAGE_TAG>   apps/<service>/Dockerfile
#   ghcr.io/<owner>/<repo>/ops:<IMAGE_TAG>         Dockerfile.ops
#
# An image that already exists is left alone: `test` built this commit, so
# production gets the very image the test server ran. Layers are shared in the
# local builder (same `npm ci`), so the whole run takes minutes, not an hour.
#
# Env: GHCR_TOKEN (job token, packages: write), IMAGE_TAG (commit sha),
#      GITHUB_ACTOR, GITHUB_REPOSITORY (set by Actions).
set -euo pipefail

: "${GHCR_TOKEN:?}" "${IMAGE_TAG:?}" "${GITHUB_ACTOR:?}" "${GITHUB_REPOSITORY:?}"
REPO="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr 'A-Z' 'a-z')"

printf '%s' "$GHCR_TOKEN" | docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin > /dev/null

# GHCR sometimes answers the push that CREATES a package with a bare "denied"
# (2026-12-21, first test run: ai-service, then c2c-service; the other new
# packages went through, and a re-run pushed ai-service fine). The package
# exists after that, so a later attempt succeeds. Layers already uploaded are
# not sent again.
PUSH_ATTEMPTS="${PUSH_ATTEMPTS:-4}"
PUSH_RETRY_DELAY="${PUSH_RETRY_DELAY:-15}"
push() { # <image>
  local n
  for ((n = 1; n <= PUSH_ATTEMPTS; n++)); do
    docker push "$1" && return 0
    [ "$n" -lt "$PUSH_ATTEMPTS" ] || break
    echo "push of $1 failed (attempt $n/$PUSH_ATTEMPTS) — retrying in $((n * PUSH_RETRY_DELAY))s" >&2
    sleep $((n * PUSH_RETRY_DELAY))
  done
  echo "push of $1 failed $PUSH_ATTEMPTS times" >&2
  return 1
}

build() { # <image name> <dockerfile>
  local img="$REPO/$1:$IMAGE_TAG"
  if docker manifest inspect "$img" > /dev/null 2>&1; then
    echo "$img already in the registry — reused"
    return 0
  fi
  docker build -f "$2" -t "$img" \
    --label "org.opencontainers.image.source=https://github.com/$GITHUB_REPOSITORY" .
  push "$img"
}

for dockerfile in apps/*/Dockerfile; do
  service="${dockerfile#apps/}"
  build "${service%/Dockerfile}" "$dockerfile"
done
build ops Dockerfile.ops
