# syntax=docker/dockerfile:1
# Build context MUST be the repo root:
#   node apps/server/scripts/k-stage-concord.mjs --out .cache/concord-k
#   docker buildx build --platform linux/amd64 -f apps/server/Dockerfile .
#
# The server only supports linux/amd64. Concord K's Linux release binary
# requires glibc, so every stage uses Node 22 on Debian bookworm (glibc 2.36)
# instead of Alpine/musl. The kernel artifact is verified inside the Docker
# build against apps/server/concord-k.lock; this file never downloads a kernel
# or receives a GitHub token.
#
# If the temporary CI artifact expired (14-day retention) or cross-repo read
# is unavailable, stage a local file with the same locked SHA256:
#   CONCORD_K_ARCHIVE=/path/concord-k-linux-amd64.tar.gz \
#     node apps/server/scripts/k-stage-concord.mjs --lock apps/server/concord-k.lock --out .cache/concord-k
#   docker buildx build --platform linux/amd64 -f apps/server/Dockerfile .

FROM --platform=linux/amd64 node:22-bookworm-slim AS platform-check
ARG TARGETARCH
RUN set -eu; \
    if [ "$TARGETARCH" != "amd64" ]; then \
      echo "unsupported target architecture: ${TARGETARCH:-unknown} (only linux/amd64 is supported)" >&2; \
      exit 1; \
    fi

# ---- Stage 1: build the static UI ----
FROM platform-check AS ui
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH HUSKY=0
WORKDIR /repo
RUN corepack enable
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/ packages/
COPY apps/ apps/
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @metacubexd/ui generate
# -> /repo/packages/ui/.output/public

# ---- Stage 2: build the standalone Nitro server + agent ----
FROM platform-check AS server
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH HUSKY=0
WORKDIR /repo
RUN corepack enable
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./
COPY packages/ packages/
COPY apps/ apps/
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @metacubexd/server... build
# -> /repo/apps/server/.output

# ---- Verification stage: Linux Agent/server typecheck + tests ----
# Not used by the runtime image. CI runs this through an isolated container
# (--network none) to cover POSIX permission behavior with synthetic fixtures.
FROM server AS verify
# Agent's kernel/unzip-entry POSIX test extracts a real ZIP via the `unzip`
# CLI. Keep this tool in the verification layer only (never the runtime image).
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip \
 && rm -rf /var/lib/apt/lists/*
CMD ["sh", "-lc", "pnpm --filter @metacubexd/agent typecheck && pnpm --filter @metacubexd/agent test && pnpm --filter @metacubexd/server typecheck && pnpm --filter @metacubexd/server test"]

# ---- Stage 3: verify + extract the locked Concord K runtime files ----
# Docker build itself verifies the tar.gz SHA256 against concord-k.lock,
# source.txt commit, dist.json hashes and flat archive layout, then writes only
# concord and libconcord_tsnet.so. The build never trusts pre-extracted cache
# files. Concord loads libconcord_tsnet.so from the directory beside its
# executable, so both files must stay together.
FROM platform-check AS kernel
COPY apps/server/concord-k.lock /tmp/concord-k.lock
COPY apps/server/scripts/k-stage-concord.mjs /tmp/k-stage-concord.mjs
COPY .cache/concord-k/concord-k-linux-amd64.tar.gz /tmp/concord-k-linux-amd64.tar.gz
RUN node /tmp/k-stage-concord.mjs \
      --lock /tmp/concord-k.lock \
      --archive /tmp/concord-k-linux-amd64.tar.gz \
      --runtime-dir /opt/concord \
 && /opt/concord/concord run --help >/dev/null

# ---- Stage 4: slim glibc runtime ----
FROM --platform=linux/amd64 node:22-bookworm-slim AS runtime
ARG TARGETARCH
RUN set -eu; \
    if [ "$TARGETARCH" != "amd64" ]; then \
      echo "unsupported target architecture: ${TARGETARCH:-unknown} (only linux/amd64 is supported)" >&2; \
      exit 1; \
    fi
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata tini wget \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server  /repo/apps/server/.output ./
COPY --from=ui      /repo/packages/ui/.output/public ./ui-dist
COPY --from=kernel  /opt/concord/concord /usr/local/bin/concord
COPY --from=kernel  /opt/concord/libconcord_tsnet.so /usr/local/bin/libconcord_tsnet.so
COPY apps/server/docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod 0755 /docker-entrypoint.sh /usr/local/bin/concord \
 && chmod 0644 /usr/local/bin/libconcord_tsnet.so
ENV NODE_ENV=production \
    UI_DIST=/app/ui-dist \
    CONCORD_BIN=/usr/local/bin/concord \
    DATA_DIR=/data \
    CONTROL_PORT=8080 \
    CLASH_API_PORT=9090 \
    MIXED_PORT=7890
LABEL org.opencontainers.image.source="https://github.com/kyndexx/metacubexd-k"
VOLUME ["/data"]
EXPOSE 8080 9090 7890
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${CONTROL_PORT}/api/control/health" || exit 1
# tini is PID 1 so the Concord K subprocess spawned by the server is reaped on
# kill/restart. Debian's tini lives at /usr/bin/tini.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/docker-entrypoint.sh"]
