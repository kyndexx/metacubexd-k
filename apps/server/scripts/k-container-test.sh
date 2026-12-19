#!/usr/bin/env bash
# Host-side orchestrator for CI. Builds no host network: the container runs
# with --network none (loopback only) and dropped capabilities, using a
# synthetic direct-rules config and synthetic tokens. Verifies built-in
# healthcheck, Agent auth, panel, Concord K kernel, profile switching,
# validation failure safety, and restarts (kernel API + container).
set -euo pipefail
umask 077

IMAGE="${1:-}"
if [ -z "$IMAGE" ]; then
  echo "usage: k-container-test.sh <image>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CHECK_SCRIPT="$SCRIPT_DIR/k-container-check.mjs"
if [ ! -f "$CHECK_SCRIPT" ]; then
  echo "missing check script: $CHECK_SCRIPT" >&2
  exit 1
fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/k-server-test.XXXXXX")"
CID=""
cleanup() {
  if [ -n "$CID" ]; then
    docker rm -f "$CID" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

DATA_DIR="$WORK/data"
PROFILES_DIR="$DATA_DIR/profiles"
mkdir -p "$PROFILES_DIR"
cat > "$DATA_DIR/active.yaml" <<'YAML'
rules:
  - MATCH,DIRECT
YAML
cat > "$DATA_DIR/active.yaml.bak" <<'YAML'
rules:
  - MATCH,DIRECT
YAML
cat > "$DATA_DIR/config.yaml" <<'YAML'
rules:
  - MATCH,DIRECT
YAML
cat > "$PROFILES_DIR/seed-existing.yaml" <<'YAML'
# synthetic pre-existing profile for permission hardening test
rules:
  - MATCH,DIRECT
YAML
# Simulate an existing volume created before umask hardening: known config
# files and a pre-existing profile are world-readable and profiles/ is 0755.
chmod 0644 \
  "$DATA_DIR/active.yaml" \
  "$DATA_DIR/active.yaml.bak" \
  "$DATA_DIR/config.yaml" \
  "$PROFILES_DIR/seed-existing.yaml"
chmod 0755 "$PROFILES_DIR"

CONTROL_TOKEN="k-ci-control-token-synthetic"
CLASH_SECRET="k-ci-clash-secret-synthetic"
RUN_USER="$(id -u):$(id -g)"

dump_logs() {
  if [ -n "$CID" ]; then
    echo "---- container logs (synthetic test container) ----" >&2
    docker logs "$CID" >&2 || true
  fi
}

wait_healthy() {
  local deadline=$((SECONDS + 60))
  local health="unknown"
  local state="unknown"
  while [ "$SECONDS" -lt "$deadline" ]; do
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$CID")"
    state="$(docker inspect --format '{{.State.Status}}' "$CID")"
    if [ "$health" = "healthy" ] && [ "$state" = "running" ]; then
      return 0
    fi
    if [ "$health" = "unhealthy" ] || [ "$state" = "exited" ] || [ "$state" = "dead" ]; then
      echo "container failed health check (health=$health state=$state)" >&2
      dump_logs
      return 1
    fi
    sleep 1
  done
  echo "timed out waiting for container health (last health=$health state=$state)" >&2
  dump_logs
  return 1
}

CID="$(docker run -d --pull=never \
  --user "$RUN_USER" \
  --network none \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --health-interval=1s \
  --health-timeout=2s \
  --health-start-period=1s \
  --health-retries=30 \
  -e HOME=/tmp \
  -e TMPDIR=/tmp \
  -e CONTROL_TOKEN="$CONTROL_TOKEN" \
  -e CLASH_SECRET="$CLASH_SECRET" \
  -e CONTROL_PORT=8080 \
  -e CLASH_API_PORT=9090 \
  -e MIXED_PORT=0 \
  -e DATA_DIR=/data \
  -e TZ=UTC \
  -v "$DATA_DIR:/data" \
  -v "$CHECK_SCRIPT:/opt/k-container-check.mjs:ro" \
  "$IMAGE")"

run_check() {
  local phase="$1"
  if ! docker exec --user "$RUN_USER" -e HOME=/tmp -e TMPDIR=/tmp \
    "$CID" node /opt/k-container-check.mjs "$phase"; then
    dump_logs
    return 1
  fi
}

wait_healthy
run_check bootstrap

# Container restart must stop/start the server + kernel cleanly and retain the
# active profile/config on the data volume.
docker restart "$CID" >/dev/null
wait_healthy
run_check after-restart

# The image's built-in HEALTHCHECK command must work from inside the container.
if ! docker exec --user "$RUN_USER" -e HOME=/tmp "$CID" sh -c \
  'wget -qO- "http://127.0.0.1:${CONTROL_PORT}/api/control/health"' \
  | grep -q '"ok":true'; then
  dump_logs
  exit 1
fi

echo "[k-container] isolated verification passed"
