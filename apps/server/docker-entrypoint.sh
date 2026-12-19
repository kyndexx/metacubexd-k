#!/bin/sh
set -eu

# Keep newly created configuration files private to the container user.
umask 077

DATA_DIR="${DATA_DIR:-/data}"
PROFILES_DIR="$DATA_DIR/profiles"

# Ensure the persisted data directory exists and is writable.
# Concord K's home (provider/geo caches and working config), profiles/, and
# active.yaml all live here.
mkdir -p "$PROFILES_DIR"

# Tighten only known configuration regular files and the profiles directory on
# existing volumes (umask does not change already-created files). Never follow
# symlinks, never recurse into subdirectories, and never chmod the data volume
# root or its host parent directory.
harden_file() {
  if [ -L "$1" ]; then return 0; fi
  if [ ! -f "$1" ]; then return 0; fi
  chmod 600 "$1"
}

if [ ! -L "$PROFILES_DIR" ] && [ -d "$PROFILES_DIR" ]; then
  chmod 700 "$PROFILES_DIR"
  for profile_file in "$PROFILES_DIR"/*.yaml; do
    if [ -L "$profile_file" ]; then continue; fi
    if [ ! -f "$profile_file" ]; then continue; fi
    chmod 600 "$profile_file"
  done
fi
harden_file "$DATA_DIR/active.yaml"
harden_file "$DATA_DIR/active.yaml.bak"
harden_file "$DATA_DIR/config.yaml"

# Nitro's node-server binds NITRO_PORT/PORT (default 3000). Map the documented
# CONTROL_PORT onto it so the dashboard/control server listens where the README,
# compose, EXPOSE and HEALTHCHECK all promise (default 8080) — see #2056.
export PORT="${CONTROL_PORT:-8080}"

# Hand off to the Nitro node server as PID-1's child (tini reaps the Concord K
# subprocess this server spawns). The agent selects Concord explicitly and
# defaults CONCORD_BIN to /usr/local/bin/concord; there is no mihomo fallback.
exec node /app/server/index.mjs
