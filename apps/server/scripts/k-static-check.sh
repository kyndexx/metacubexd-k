#!/usr/bin/env bash
# Offline static checks (no Docker, network, or services required).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$ROOT"

bash -n apps/server/docker-entrypoint.sh
bash -n apps/server/scripts/k-container-test.sh
bash -n apps/server/scripts/k-static-check.sh
node --check apps/server/scripts/k-stage-concord.mjs
node --check apps/server/scripts/k-container-check.mjs
node --check apps/server/scripts/k-release-source.mjs
node --check apps/server/scripts/k-ghcr-release.mjs
node --check apps/server/scripts/k-release-check.mjs
node --check apps/server/scripts/k-release-check-shim.mjs

# Read-only dry-run: validates the pinned Release URL/commit/SHA256 against
# concord-k.lock without network access or writes.
node apps/server/scripts/k-release-source.mjs >/dev/null

node - <<'NODE'
const fs = require('node:fs')
const lock = JSON.parse(fs.readFileSync('apps/server/concord-k.lock', 'utf8'))
if (lock.schema !== 1) throw new Error('concord-k.lock schema must be 1')
if (typeof lock.repository !== 'string' || !lock.repository) {
  throw new Error('concord-k.lock repository missing')
}
if (!/^[0-9a-f]{40}$/.test(lock.commit || '')) {
  throw new Error('concord-k.lock commit must be a 40-char lowercase hex SHA')
}
if (lock.target !== 'x86_64-unknown-linux-gnu') {
  throw new Error('concord-k.lock target must be x86_64-unknown-linux-gnu')
}
if (lock.archive !== 'concord-k-linux-amd64.tar.gz') {
  throw new Error('concord-k.lock archive must be concord-k-linux-amd64.tar.gz')
}
if (!Number.isSafeInteger(lock.artifact_id) || lock.artifact_id <= 0) {
  throw new Error('concord-k.lock artifact_id is missing/invalid (refuse empty lock)')
}
if (typeof lock.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(lock.sha256)) {
  throw new Error('concord-k.lock sha256 is missing/invalid (refuse empty lock)')
}
NODE

grep -q '^umask 077$' apps/server/docker-entrypoint.sh
grep -q 'FROM --platform=linux/amd64 node:22-bookworm-slim AS runtime' apps/server/Dockerfile
grep -q 'CONCORD_BIN=/usr/local/bin/concord' apps/server/Dockerfile
grep -q -- '--runtime-dir /opt/concord' apps/server/Dockerfile
if grep -E '^FROM ' apps/server/Dockerfile | grep -Eiv 'platform-check|node:22-bookworm-slim|^FROM server AS verify$'; then
  echo "unexpected base image in Dockerfile" >&2
  exit 1
fi
if grep -Eq 'MIHOMO_BIN|GITHUB_TOKEN' apps/server/Dockerfile; then
  echo "Dockerfile must not use mihomo overrides or repository tokens" >&2
  exit 1
fi

if grep -q 'continue-on-error' .github/workflows/k-server.yml; then
  echo "k-server.yml must not use continue-on-error (would mask Release verification failures)" >&2
  exit 1
fi
grep -q "steps.kernel-release.outputs.published == 'false'" .github/workflows/k-server.yml
grep -q 'elif \[ "$rc" -eq 44 \]' .github/workflows/k-server.yml

if command -v actionlint >/dev/null 2>&1; then
  actionlint .github/workflows/k-server.yml
fi

echo "[k-static] ok"
