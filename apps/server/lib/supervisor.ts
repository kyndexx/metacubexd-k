import { join } from 'node:path'
import { createAgent } from '@metacubexd/agent'

/** Parsed server runtime config, sourced entirely from env. */
export interface ServerEnv {
  controlPort: number
  clashApiPort: number
  mixedPort: number
  dataDir: string
  concordBin: string
  controlToken: string
  clashSecret: string
  githubToken: string
  defaultBackendURL: string
}

function int(value: string | undefined, fallback: number): number {
  const n = value == null ? Number.NaN : Number.parseInt(value, 10)
  return Number.isFinite(n) ? n : fallback
}

/** Read process.env into a typed ServerEnv with documented defaults. */
export function serverEnv(): ServerEnv {
  return {
    controlPort: int(process.env.CONTROL_PORT, 8080),
    clashApiPort: int(process.env.CLASH_API_PORT, 9090),
    mixedPort: int(process.env.MIXED_PORT, 7890),
    dataDir: process.env.DATA_DIR ?? '/data',
    // Concord is the server kernel. The legacy MIHOMO_BIN is intentionally
    // ignored so an old compose/env override cannot swap the binary, and a
    // missing/failed Concord never falls back to mihomo.
    concordBin: process.env.CONCORD_BIN || '/usr/local/bin/concord',
    controlToken: process.env.CONTROL_TOKEN ?? '',
    clashSecret: process.env.CLASH_SECRET ?? '',
    githubToken: process.env.GITHUB_TOKEN ?? '',
    defaultBackendURL: process.env.DEFAULT_BACKEND_URL ?? '',
  }
}

export type Agent = ReturnType<typeof createAgent>

let agentSingleton: Agent | undefined

/**
 * Module-singleton agent. Built once per process from serverEnv():
 * homeDir/profilesDir/activeConfigPath live under DATA_DIR; the kernel is
 * always Concord (binary CONCORD_BIN or /usr/local/bin/concord); agentToken
 * comes from CONTROL_TOKEN (empty => unauthenticated, which the auth middleware
 * treats as "no token configured").
 */
export function getAgent(): Agent {
  if (agentSingleton) return agentSingleton
  const env = serverEnv()
  agentSingleton = createAgent({
    kernel: 'concord',
    lifecycleLock: true,
    binaryPath: env.concordBin,
    homeDir: env.dataDir,
    profilesDir: join(env.dataDir, 'profiles'),
    activeConfigPath: join(env.dataDir, 'active.yaml'),
    agentToken: env.controlToken || undefined,
    scheduledBackup: true,
    // The agent's supervisor injects these into the active config before
    // spawning Concord (per Plan 02). external-controller must bind 0.0.0.0 so
    // the published container port is reachable; secret is CLASH_SECRET.
    externalController: `0.0.0.0:${env.clashApiPort}`,
    secret: env.clashSecret,
    // Inject mixed-port too, otherwise MIXED_PORT is dead env: the supervisor
    // strips any profile mixed-port on spawn and, without a managed value, never
    // re-adds one, so the published proxy port (7890) stays closed (#2067).
    mixedPort: env.mixedPort,
  })
  return agentSingleton
}

/** Test-only reset hook. */
export function __resetAgentForTests(): void {
  agentSingleton = undefined
}
