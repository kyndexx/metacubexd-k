#!/usr/bin/env node
// In-container verification for the isolated CI server container.
// Runs inside the container (--network none) against loopback only, using
// synthetic profiles. No proxy traffic, TUN, remote subscriptions or real
// credentials are used.

import { createHash } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

const phase = process.argv[2]
if (phase !== 'bootstrap' && phase !== 'after-restart') {
  console.error('usage: k-container-check.mjs <bootstrap|after-restart>')
  process.exit(2)
}

const controlPort = Number(process.env.CONTROL_PORT || 8080)
const clashApiPort = Number(process.env.CLASH_API_PORT || 9090)
const dataDir = process.env.DATA_DIR || '/data'
const token = process.env.CONTROL_TOKEN || ''
const clashSecret = process.env.CLASH_SECRET || ''
if (!token || !clashSecret) {
  console.error('[k-check] CONTROL_TOKEN and CLASH_SECRET must be set')
  process.exit(1)
}

const base = `http://127.0.0.1:${controlPort}`
const clashBase = `http://127.0.0.1:${clashApiPort}`
const statePath = join(dataDir, '.k-container-check.json')
const authHeader = { Authorization: `Bearer ${token}` }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function fail(message) {
  console.error(`[k-check] FAIL: ${message}`)
  process.exit(1)
}

function check(condition, message) {
  if (!condition) fail(message)
}

async function request(url, options = {}) {
  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers: options.headers,
    body: options.body,
    signal: AbortSignal.timeout(7000),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
  }
}

async function control(path, options = {}) {
  const headers = {}
  if (options.auth !== false) Object.assign(headers, authHeader)
  if (options.headers) Object.assign(headers, options.headers)
  let body
  if (options.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  return request(`${base}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body,
  })
}

function expectStatus(response, expected, label) {
  if (response.status !== expected) {
    fail(
      `${label}: expected HTTP ${expected}, got ${response.status}: ${response.text.slice(0, 300)}`,
    )
  }
}

function assertKernelState(state, label) {
  check(state && typeof state === 'object', `${label}: missing kernel state`)
  check(state.status === 'running', `${label}: kernel status is ${state.status}`)
  check(
    typeof state.version === 'string' && state.version.length > 0,
    `${label}: kernel version missing`,
  )
  check(
    Number.isInteger(state.pid) && state.pid > 0,
    `${label}: kernel pid missing`,
  )
}

function assertPrivateConfigFile(path) {
  check(existsSync(path), `expected private config file missing: ${path}`)
  const stats = lstatSync(path)
  check(!stats.isSymbolicLink(), `config file must not be a symlink: ${path}`)
  check(stats.isFile(), `expected regular file: ${path}`)
  const mode = stats.mode & 0o777
  check(
    (mode & 0o077) === 0,
    `${path} is accessible by group/other (mode ${mode.toString(8).padStart(4, '0')})`,
  )
}

function verifyPrivateConfigFiles() {
  for (const name of ['active.yaml', 'active.yaml.bak', 'config.yaml']) {
    assertPrivateConfigFile(join(dataDir, name))
  }
  const profilesDir = join(dataDir, 'profiles')
  check(existsSync(profilesDir), `profiles directory missing: ${profilesDir}`)
  const dirStats = lstatSync(profilesDir)
  check(!dirStats.isSymbolicLink(), 'profiles directory must not be a symlink')
  check(dirStats.isDirectory(), 'profiles path must be a directory')
  const dirMode = dirStats.mode & 0o777
  check(
    (dirMode & 0o077) === 0,
    `profiles directory is accessible by group/other (mode ${dirMode.toString(8).padStart(4, '0')})`,
  )
  const profileFiles = readdirSync(profilesDir).filter((name) =>
    name.endsWith('.yaml'),
  )
  check(profileFiles.length > 0, 'no profile files found for permission check')
  for (const name of profileFiles) {
    assertPrivateConfigFile(join(profilesDir, name))
  }
}

async function waitReady(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let last = 'no response'
  while (Date.now() < deadline) {
    try {
      const health = await request(`${base}/api/control/health`)
      if (health.status === 200 && health.json?.ok === true) {
        const status = await control('/api/control/kernel/status')
        if (
          status.status === 200 &&
          status.json?.status === 'running' &&
          typeof status.json.version === 'string' &&
          status.json.version.length > 0 &&
          Number.isInteger(status.json.pid)
        ) {
          return status.json
        }
        last = `kernel status ${status.status} ${status.text.slice(0, 160)}`
      } else {
        last = `health ${health.status} ${health.text.slice(0, 160)}`
      }
    } catch (error) {
      last = error.message
    }
    await sleep(500)
  }
  fail(`timeout waiting for server and Concord K kernel: ${last}`)
}

async function verifyPanelAndAuth() {
  const health = await request(`${base}/api/control/health`)
  expectStatus(health, 200, 'public health')
  check(health.json?.ok === true, 'public health did not return {"ok":true}')

  const noAuthInfo = await control('/api/control/info', { auth: false })
  expectStatus(noAuthInfo, 401, 'info without token')

  const wrongInfo = await request(`${base}/api/control/info`, {
    headers: { Authorization: 'Bearer k-ci-wrong-token' },
  })
  expectStatus(wrongInfo, 401, 'info with wrong token')

  const info = await control('/api/control/info')
  expectStatus(info, 200, 'info with token')
  check(info.json?.hasAgent === true, 'info.hasAgent must be true')
  check(info.json?.kernel?.bundled === true, 'info.kernel.bundled must be true')
  check(
    info.json?.kernel?.path === '/usr/local/bin/concord',
    `unexpected kernel path ${info.json?.kernel?.path}`,
  )
  check(
    typeof info.json?.kernel?.version === 'string' &&
      info.json.kernel.version.length > 0,
    'info.kernel.version missing',
  )
  const features = Array.isArray(info.json?.features) ? info.json.features : []
  for (const required of ['profiles', 'kernel-control']) {
    check(features.includes(required), `info.features missing ${required}`)
  }
  for (const forbidden of ['kernel-version', 'tun', 'system-proxy']) {
    check(!features.includes(forbidden), `info.features unexpectedly includes ${forbidden}`)
  }

  const noAuthStatus = await control('/api/control/kernel/status', { auth: false })
  expectStatus(noAuthStatus, 401, 'kernel status without token')

  const index = await request(`${base}/`)
  expectStatus(index, 200, 'dashboard index')
  check(
    /text\/html/i.test(index.headers.get('content-type') ?? ''),
    'dashboard index is not HTML',
  )
  check(/<html|<!doctype/i.test(index.text), 'dashboard index body is not HTML')

  const spa = await request(`${base}/proxies`)
  expectStatus(spa, 200, 'dashboard SPA route')
  check(
    /text\/html/i.test(spa.headers.get('content-type') ?? ''),
    'dashboard SPA route is not HTML',
  )

  const configJs = await request(`${base}/config.js`)
  expectStatus(configJs, 200, 'runtime dashboard config')
  check(
    configJs.text.includes('window.__METACUBEXD_CONFIG__'),
    'config.js missing runtime config',
  )
  check(
    configJs.text.includes('controlToken') && configJs.text.includes(token),
    'config.js missing injected control token',
  )
}

async function verifyClash(kernelState) {
  const noAuth = await request(`${clashBase}/version`)
  expectStatus(noAuth, 401, 'Clash /version without secret')

  const wrong = await request(`${clashBase}/version`, {
    headers: { Authorization: 'Bearer k-ci-wrong-clash-secret' },
  })
  expectStatus(wrong, 401, 'Clash /version with wrong secret')

  const ok = await request(`${clashBase}/version`, {
    headers: { Authorization: `Bearer ${clashSecret}` },
  })
  expectStatus(ok, 200, 'Clash /version with secret')
  check(
    typeof ok.json?.version === 'string' && ok.json.version.length > 0,
    'Clash /version did not report a version',
  )
  check(
    ok.json.version === kernelState.version,
    `Clash version ${ok.json.version} != agent kernel version ${kernelState.version}`,
  )
}

async function createProfile(name, content) {
  const response = await control('/api/control/profiles', {
    method: 'POST',
    body: { name, type: 'local', content },
  })
  check(
    response.status === 200 || response.status === 201,
    `create profile ${name}: expected HTTP 200, got ${response.status}: ${response.text.slice(0, 300)}`,
  )
  check(
    typeof response.json?.id === 'string' && response.json.id.length > 0,
    `create profile ${name}: missing id`,
  )
  return response.json
}

async function activateProfile(id) {
  const response = await control(
    `/api/control/profiles/${encodeURIComponent(id)}/activate`,
    { method: 'POST' },
  )
  expectStatus(response, 200, `activate profile ${id}`)
  assertKernelState(response.json, `activate profile ${id}`)
  return response.json
}

async function activeProfiles() {
  const response = await control('/api/control/profiles')
  expectStatus(response, 200, 'list profiles')
  check(Array.isArray(response.json), 'profiles list is not an array')
  return response.json
}

async function bootstrap() {
  for (const file of ['/usr/local/bin/concord', '/usr/local/bin/libconcord_tsnet.so']) {
    check(existsSync(file), `missing runtime file ${file}`)
  }
  accessSync('/usr/local/bin/concord', constants.X_OK)
  const homeDir = process.env.HOME || ''
  check(homeDir.length > 0, 'HOME is not set for the container user')
  accessSync(homeDir, constants.W_OK)

  const initial = await waitReady()
  assertKernelState(initial, 'initial kernel')
  await verifyPanelAndAuth()
  await verifyClash(initial)

  const runtimeInitial = await control('/api/control/config/runtime')
  expectStatus(runtimeInitial, 200, 'runtime config initial')
  check(
    runtimeInitial.text.includes(`external-controller: 0.0.0.0:${clashApiPort}`),
    'runtime config missing managed external-controller',
  )
  check(
    runtimeInitial.text.includes(`secret: ${clashSecret}`),
    'runtime config missing managed secret',
  )
  check(
    runtimeInitial.text.includes('mixed-port: 0'),
    'runtime config missing managed mixed-port: 0',
  )
  check(
    runtimeInitial.text.includes('MATCH,DIRECT'),
    'runtime config missing synthetic direct rule',
  )

  const switchResponse = await control('/api/control/kernel/switch', {
    method: 'POST',
    body: { version: 'latest' },
  })
  expectStatus(switchResponse, 404, 'kernel version switch must be unavailable')
  check(
    String(switchResponse.json?.error ?? switchResponse.text).includes('kernel-version'),
    'kernel switch did not report kernel-version unavailable',
  )

  const contentA = '# k-ci-profile-a\nlog-level: info\nrules:\n  - MATCH,DIRECT\n'
  const metaA = await createProfile('k-ci-profile-a', contentA)
  const stateA = await activateProfile(metaA.id)
  check(
    stateA.pid !== initial.pid,
    'kernel pid did not change after activating profile A',
  )
  const runtimeA = await control('/api/control/config/runtime')
  expectStatus(runtimeA, 200, 'runtime config after profile A')
  check(
    runtimeA.text.includes('k-ci-profile-a'),
    'runtime config missing profile A marker',
  )

  const contentB = '# k-ci-profile-b\nlog-level: info\nrules:\n  - MATCH,DIRECT\n'
  const metaB = await createProfile('k-ci-profile-b', contentB)
  const stateB = await activateProfile(metaB.id)
  check(
    stateB.pid !== stateA.pid,
    'kernel pid did not change after activating profile B',
  )
  const runtimeB = await control('/api/control/config/runtime')
  expectStatus(runtimeB, 200, 'runtime config after profile B')
  check(
    runtimeB.text.includes('k-ci-profile-b') &&
      !runtimeB.text.includes('k-ci-profile-a'),
    'runtime config did not switch to profile B',
  )
  const configB = await control('/api/control/config')
  expectStatus(configB, 200, 'profile config after profile B')
  check(configB.text.includes('k-ci-profile-b'), 'active profile is not B')
  const listB = await activeProfiles()
  const activeB = listB.filter((profile) => profile.active)
  check(
    activeB.length === 1 && activeB[0].id === metaB.id,
    'profile B is not the single active profile',
  )

  const runtimeBeforeBad = runtimeB.text
  const configBeforeBad = configB.text
  const badContent = 'rules: [unterminated\n'

  const badPut = await control('/api/control/config', {
    method: 'PUT',
    body: { content: badContent },
  })
  expectStatus(badPut, 400, 'PUT invalid active config')
  const runtimeAfterBadPut = await control('/api/control/config/runtime')
  expectStatus(runtimeAfterBadPut, 200, 'runtime config after rejected PUT')
  check(
    runtimeAfterBadPut.text === runtimeBeforeBad,
    'rejected PUT changed the running config',
  )
  const configAfterBadPut = await control('/api/control/config')
  expectStatus(configAfterBadPut, 200, 'profile config after rejected PUT')
  check(
    configAfterBadPut.text === configBeforeBad,
    'rejected PUT overwrote the active profile',
  )

  const badMeta = await createProfile('k-ci-invalid', badContent)
  const badActivate = await control(
    `/api/control/profiles/${encodeURIComponent(badMeta.id)}/activate`,
    { method: 'POST' },
  )
  expectStatus(badActivate, 400, 'activate invalid profile')
  const runtimeAfterBadActivate = await control('/api/control/config/runtime')
  expectStatus(runtimeAfterBadActivate, 200, 'runtime config after rejected activation')
  check(
    runtimeAfterBadActivate.text === runtimeBeforeBad,
    'rejected profile activation changed the running config',
  )
  const listAfterBad = await activeProfiles()
  const activeAfterBad = listAfterBad.filter((profile) => profile.active)
  check(
    activeAfterBad.length === 1 && activeAfterBad[0].id === metaB.id,
    'rejected profile activation changed the active profile',
  )
  const statusAfterBad = await control('/api/control/kernel/status')
  expectStatus(statusAfterBad, 200, 'kernel status after rejected activation')
  assertKernelState(statusAfterBad.json, 'kernel after rejected activation')
  check(
    statusAfterBad.json.pid === stateB.pid,
    'rejected profile activation restarted the kernel',
  )

  // Synthetic Leigod profile activation (no traffic is sent anywhere).
  const leigodContent = [
    '# k-ci-profile-leigod',
    'mixed-port: 0',
    'log-level: info',
    'proxies:',
    '  - name: synthetic-leigod',
    '    type: leigod',
    '    server: a.example.test',
    '    port: 443',
    '    username: synthetic-user',
    '    password: 0123456789abcdef',
    '    udp: true',
    '    leigod-tag: synthetic-tag',
    'rules:',
    '  - MATCH,DIRECT',
    '',
  ].join('\n')
  const metaLeigod = await createProfile('k-ci-leigod', leigodContent)
  const stateLeigod = await activateProfile(metaLeigod.id)
  check(
    stateLeigod.pid !== stateB.pid,
    'kernel pid did not change after activating Leigod profile',
  )
  const runtimeLeigod = await control('/api/control/config/runtime')
  expectStatus(runtimeLeigod, 200, 'runtime config after Leigod activation')
  check(
    runtimeLeigod.text.includes('k-ci-profile-leigod') &&
      runtimeLeigod.text.includes('type: leigod') &&
      runtimeLeigod.text.includes('synthetic-leigod'),
    'runtime config missing synthetic Leigod profile',
  )
  const configLeigod = await control('/api/control/config')
  expectStatus(configLeigod, 200, 'profile config after Leigod activation')
  check(
    configLeigod.text.includes('type: leigod'),
    'active profile is not the synthetic Leigod profile',
  )
  const listLeigod = await activeProfiles()
  const activeLeigod = listLeigod.filter((profile) => profile.active)
  check(
    activeLeigod.length === 1 && activeLeigod[0].id === metaLeigod.id,
    'Leigod profile is not the single active profile',
  )

  // exit-0 validation warning that isolates a node must still be rejected,
  // and the previous Leigod config/profile must remain active.
  const quarantineContent = [
    '# k-ci-quarantine-warning',
    'proxies:',
    '  - name: synthetic-unknown-type',
    '    type: synthetic-unsupported',
    '    server: a.example.test',
    '    port: 443',
    'rules:',
    '  - MATCH,DIRECT',
    '',
  ].join('\n')
  const metaQuarantine = await createProfile(
    'k-ci-quarantine-warning',
    quarantineContent,
  )
  const validation = await control(
    `/api/control/profiles/${encodeURIComponent(metaQuarantine.id)}/validate`,
    { method: 'POST' },
  )
  expectStatus(validation, 200, 'validate quarantine-warning profile')
  check(
    validation.json?.valid === false &&
      String(validation.json?.message ?? '').includes('proxy_quarantined'),
    `exit-0 quarantine warning was not rejected: ${validation.text.slice(0, 300)}`,
  )
  const quarantineActivate = await control(
    `/api/control/profiles/${encodeURIComponent(metaQuarantine.id)}/activate`,
    { method: 'POST' },
  )
  expectStatus(quarantineActivate, 400, 'activate quarantine-warning profile')
  const runtimeAfterQuarantine = await control('/api/control/config/runtime')
  expectStatus(runtimeAfterQuarantine, 200, 'runtime config after quarantine rejection')
  check(
    runtimeAfterQuarantine.text === runtimeLeigod.text,
    'quarantine-warning profile changed the running config',
  )
  const configAfterQuarantine = await control('/api/control/config')
  expectStatus(configAfterQuarantine, 200, 'profile config after quarantine rejection')
  check(
    configAfterQuarantine.text === configLeigod.text,
    'quarantine-warning profile overwrote the active Leigod profile',
  )
  const listAfterQuarantine = await activeProfiles()
  const activeAfterQuarantine = listAfterQuarantine.filter((profile) => profile.active)
  check(
    activeAfterQuarantine.length === 1 &&
      activeAfterQuarantine[0].id === metaLeigod.id,
    'quarantine-warning rejection changed the active profile',
  )
  const statusAfterQuarantine = await control('/api/control/kernel/status')
  expectStatus(statusAfterQuarantine, 200, 'kernel status after quarantine rejection')
  assertKernelState(statusAfterQuarantine.json, 'kernel after quarantine rejection')
  check(
    statusAfterQuarantine.json.pid === stateLeigod.pid,
    'quarantine-warning rejection restarted the kernel',
  )

  const restarted = await control('/api/control/kernel/restart', {
    method: 'POST',
  })
  expectStatus(restarted, 200, 'kernel restart')
  assertKernelState(restarted.json, 'kernel after restart')
  check(
    restarted.json.pid !== stateLeigod.pid,
    'kernel restart did not replace the process',
  )
  await verifyClash(restarted.json)
  const runtimeAfterRestart = await control('/api/control/config/runtime')
  expectStatus(runtimeAfterRestart, 200, 'runtime config after kernel restart')
  check(
    runtimeAfterRestart.text.includes('k-ci-profile-leigod') &&
      runtimeAfterRestart.text.includes('type: leigod'),
    'runtime config lost synthetic Leigod profile after kernel restart',
  )
  const configAfterRestart = await control('/api/control/config')
  expectStatus(configAfterRestart, 200, 'profile config after kernel restart')
  check(
    configAfterRestart.text === configLeigod.text,
    'active profile changed after kernel restart',
  )

  verifyPrivateConfigFiles()
  writeFileSync(
    statePath,
    `${JSON.stringify(
      {
        activeId: metaLeigod.id,
        runtimeSha256: sha256(runtimeAfterRestart.text),
        profileSha256: sha256(configAfterRestart.text),
        kernelVersion: restarted.json.version,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  console.log('[k-check] bootstrap passed')
}

async function afterRestart() {
  const status = await waitReady()
  assertKernelState(status, 'kernel after container restart')
  await verifyPanelAndAuth()
  await verifyClash(status)

  let expected
  try {
    expected = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (error) {
    fail(`cannot read persisted check state: ${error.message}`)
  }

  const list = await activeProfiles()
  const active = list.filter((profile) => profile.active)
  check(
    active.length === 1 && active[0].id === expected.activeId,
    'active profile did not persist across container restart',
  )
  const runtime = await control('/api/control/config/runtime')
  expectStatus(runtime, 200, 'runtime config after container restart')
  check(
    sha256(runtime.text) === expected.runtimeSha256,
    'runtime config did not persist across container restart',
  )
  check(
    runtime.text.includes('k-ci-profile-leigod') &&
      runtime.text.includes('type: leigod'),
    'runtime config lost synthetic Leigod profile after container restart',
  )
  const config = await control('/api/control/config')
  expectStatus(config, 200, 'profile config after container restart')
  check(
    sha256(config.text) === expected.profileSha256,
    'active profile content did not persist across container restart',
  )
  verifyPrivateConfigFiles()
  console.log('[k-check] after-restart passed')
}

try {
  if (phase === 'bootstrap') await bootstrap()
  else await afterRestart()
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}
