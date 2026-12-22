#!/usr/bin/env node
// Manual GHCR release tool for ghcr.io/kyndexx/metacubexd-k only.
//
// Default is dry-run: nothing is built, tagged, logged in, or pushed.
// A release builds the linux/amd64 image, runs isolated acceptance, then
// promotes the SAME local image to the pinned version tag and edge.
// stable is promoted separately, only from an explicit confirmed digest.
// The tool never logs in, never reads token credentials, and never uses latest.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fail,
  loadLock,
  setLogPrefix,
  verifyArchiveDigest,
} from './k-stage-concord.mjs'

setLogPrefix('[k-ghcr]')

const REPO = 'ghcr.io/kyndexx/metacubexd-k'
const REPO_GIT_URL = 'https://github.com/kyndexx/metacubexd-k.git'
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPT_DIR, '..', '..', '..')
const LOCK_PATH = resolve(SCRIPT_DIR, '..', 'concord-k.lock')
const STAGED_ARCHIVE = resolve(
  ROOT,
  '.cache',
  'concord-k',
  'concord-k-linux-amd64.tar.gz',
)
const DOCKERFILE = 'apps/server/Dockerfile'
const CONTAINER_TEST = 'apps/server/scripts/k-container-test.sh'
// Unified version: v<upstream version>-k.<positive per-repo revision>.
const VERSION_RE =
  /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?-k\.([1-9]\d*)$/
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/
const SOURCE_REPO_URL = 'https://github.com/kyndexx/metacubexd-k'
// Strict negative signals for `imagetools inspect`: auth/denied, HTTP error
// status codes (delimiter-guarded so tag names like v1.404.0 never match),
// network/timeout and non-registry "not found" causes must never be read as
// "tag absent". Classification runs on FULL stdout+stderr, never a truncated tail.
const AUTH_OR_DENIED_RE =
  /unauthorized|authentication required|access denied|permission denied|\bdenied\b|\bforbidden\b|toomanyrequests|too many requests|rate limit/i
const HTTP_ERROR_STATUS_RE =
  /(?:http(?:\/[\d.]+)?\s+|status(?:\s+code)?\s*[=:]?\s+|:\s+)(40[13]|429|5\d\d)(?![\d.])/i
const NETWORK_OR_AMBIGUOUS_RE =
  /timeout|timed out|i\/o timeout|connection refused|connection reset|connection aborted|broken pipe|unexpected eof|\beof\b|no such host|name resolution|network is unreachable|tls handshake|\bx509\b|certificate|dial tcp|proxyconnect|tunnel connection failed|goaway|stream error|bad gateway|service unavailable|gateway timeout|internal server error|no match for platform|no matching manifest|command not found|executable[^\n]*not found/i
const STRIPPED_ENV = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_PAT',
  'CR_PAT',
  'GHCR_TOKEN',
  'REGISTRY_TOKEN',
  'DOCKER_PASSWORD',
  'DOCKER_TOKEN',
  'DOCKER_AUTH_CONFIG',
]

function usage() {
  return [
    'usage:',
    '  node apps/server/scripts/k-ghcr-release.mjs --release --version v1.280.2-k.1 \\',
    '      [--dry-run | --approve-build [--approve-push]]',
    '  node apps/server/scripts/k-ghcr-release.mjs --promote-stable --digest sha256:<64hex> \\',
    '      [--dry-run | --approve-push]',
    '  node apps/server/scripts/k-ghcr-release.mjs --check-absent --version v1.280.2-k.1 \\',
    '      (read-only real imagetools inspect using strict absence rule; no login/build/tag/push)',
    '',
    'Target is fixed to ghcr.io/kyndexx/metacubexd-k. There is no login step:',
    'authenticate Docker explicitly outside this tool. K.<N> is per-repo',
    'monotonic and checked against existing fixed-version git tags; stable',
    'promotion/rollback of the same digest does not consume a K revision.',
  ].join('\n')
}

function parseArgs(argv) {
  const args = {
    release: false,
    promoteStable: false,
    checkAbsent: false,
    dryRun: false,
    approveBuild: false,
    approvePush: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    }
    if (arg === '--release') {
      args.release = true
      continue
    }
    if (arg === '--check-absent') {
      args.checkAbsent = true
      continue
    }
    if (arg === '--promote-stable') {
      args.promoteStable = true
      continue
    }
    if (arg === '--dry-run') {
      args.dryRun = true
      continue
    }
    if (arg === '--approve-build') {
      args.approveBuild = true
      continue
    }
    if (arg === '--approve-push') {
      args.approvePush = true
      continue
    }
    if (arg === '--version' || arg === '--digest') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) fail(`${arg} requires a value`)
      args[arg.slice(2)] = value
      i += 1
      continue
    }
    fail(`unknown argument: ${arg}\n${usage()}`)
  }
  const modeCount =
    Number(args.release) + Number(args.promoteStable) + Number(args.checkAbsent)
  if (modeCount !== 1) {
    fail('choose exactly one of --release, --promote-stable or --check-absent')
  }
  if (args.checkAbsent) {
    if (!args.version || args.digest || args.dryRun || args.approveBuild || args.approvePush) {
      fail('--check-absent takes only --version vX.Y.Z-k.N (it is already strictly read-only)')
    }
    parseVersion(args.version)
    return args
  }
  if (args.dryRun && (args.approveBuild || args.approvePush)) {
    fail('--dry-run cannot be combined with approval flags')
  }
  if (args.release) {
    if (!args.version) fail('--release requires --version vX.Y.Z-k.N')
    if (args.digest) fail('--digest is only valid with --promote-stable')
    if (args.approvePush && !args.approveBuild) {
      fail(
        '--approve-push requires --approve-build in the same run so the pushed image is the one just verified',
      )
    }
  } else {
    if (!args.digest) {
      fail('--promote-stable requires --digest sha256:<64hex> (confirmed digest)')
    }
    if (args.version) fail('--version is only valid with --release; stable promotes a digest')
    if (args.approveBuild) fail('--approve-build is not used by --promote-stable')
    if (!DIGEST_RE.test(args.digest)) {
      fail('--digest must be a lowercase sha256:<64 hex> content digest')
    }
  }
  return args
}

function parseVersion(version) {
  const match = VERSION_RE.exec(version)
  if (!match) {
    fail(
      `invalid version ${JSON.stringify(version)}: expected v<upstream>-k.<positive integer>, e.g. v1.280.2-k.1 (latest/edge/stable are never version tags)`,
    )
  }
  const revision = Number(match[1])
  if (!Number.isSafeInteger(revision) || revision < 1) {
    fail(`invalid K revision in ${version}`)
  }
  return revision
}

function cleanEnv() {
  const env = { ...process.env }
  for (const key of STRIPPED_ENV) delete env[key]
  env.DOCKER_CLI_HINTS = 'false'
  env.NO_COLOR = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  return env
}

function spawnTool(command, args, options = {}) {
  const common = {
    cwd: options.cwd ?? ROOT,
    env: options.env ?? cleanEnv(),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeout ?? 20 * 60 * 1000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }
  if (process.platform !== 'win32') {
    return spawnSync(command, args, common)
  }
  // Windows only resolves .cmd shims through cmd; all arguments here are
  // generated or strictly validated by this script.
  const quote = (value) => `"${String(value).replace(/"/g, '\\"')}"`
  const head = /\s/.test(command) ? quote(command) : command
  const line = [head, ...args.map(quote)].join(' ')
  return spawnSync(line, { ...common, shell: true })
}

function describe(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-2000)
}

function runChecked(label, command, args, options = {}) {
  const result = spawnTool(command, args, options)
  if (result.error) fail(`${label}: cannot run ${command}: ${result.error.message}`)
  if (result.status !== 0) {
    const output = describe(result)
    fail(`${label} failed (exit ${result.status})${output ? `: ${output}` : ''}`)
  }
  if (options.showOutput && result.stdout?.trim()) {
    console.log(result.stdout.trim())
  }
  return result
}

function readKTagHistory() {
  const result = spawnTool('git', ['-C', ROOT, 'tag', '--list', 'v*-k.*'])
  if (result.error || result.status !== 0) {
    fail(
      `cannot read fixed-version git tag history (fetch tags first; refusing to guess K revision)${result.error ? `: ${result.error.message}` : describe(result) ? `: ${describe(result)}` : ''}`,
    )
  }
  const tags = (result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let maxRevision = 0
  let maxTag = ''
  for (const tag of tags) {
    const match = VERSION_RE.exec(tag)
    if (!match) continue
    const revision = Number(match[1])
    if (Number.isSafeInteger(revision) && revision > maxRevision) {
      maxRevision = revision
      maxTag = tag
    }
  }
  return { maxRevision, maxTag }
}

function assertMonotonicRevision(version, revision) {
  const history = readKTagHistory()
  if (revision <= history.maxRevision) {
    fail(
      `K revision in ${version} (K.${revision}) must be greater than existing fixed-version tag max K.${history.maxRevision}${history.maxTag ? ` (${history.maxTag})` : ''}; K.N is per-repo monotonic and never reset by upstream upgrades`,
    )
  }
  return history
}

function readRemoteKTagHistory() {
  const result = spawnTool('git', [
    '-C',
    ROOT,
    '-c',
    'credential.helper=',
    'ls-remote',
    '--tags',
    '--refs',
    REPO_GIT_URL,
  ])
  if (result.error || result.status !== 0) {
    fail(
      `cannot read remote fixed-version tag history from ${REPO_GIT_URL}; refusing to write${result.error ? `: ${result.error.message}` : describe(result) ? `: ${describe(result)}` : ''}`,
    )
  }
  let maxRevision = 0
  let maxTag = ''
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/)
    const ref = parts[1] ?? ''
    if (!ref.startsWith('refs/tags/')) continue
    const tag = ref.slice('refs/tags/'.length)
    const match = VERSION_RE.exec(tag)
    if (!match) continue
    const revision = Number(match[1])
    if (Number.isSafeInteger(revision) && revision > maxRevision) {
      maxRevision = revision
      maxTag = tag
    }
  }
  return { maxRevision, maxTag }
}

function assertRemoteMonotonicRevision(version, revision) {
  const remote = readRemoteKTagHistory()
  if (revision <= remote.maxRevision) {
    fail(
      `K revision in ${version} (K.${revision}) must be greater than remote fixed-version tag max K.${remote.maxRevision}${remote.maxTag ? ` (${remote.maxTag})` : ''} in ${REPO_GIT_URL}; K.N is per-repo monotonic`,
    )
  }
  return remote
}

function verifyStagedKernel() {
  if (!existsSync(STAGED_ARCHIVE)) {
    fail(
      `missing staged kernel archive ${STAGED_ARCHIVE}; stage it first with: node apps/server/scripts/k-release-source.mjs --fetch --out .cache/concord-k (or --archive <verified tar.gz> --out .cache/concord-k)`,
    )
  }
  const lock = loadLock(LOCK_PATH)
  let buffer
  try {
    buffer = readFileSync(STAGED_ARCHIVE)
  } catch (error) {
    fail(`cannot read staged kernel archive: ${error.message}`)
  }
  verifyArchiveDigest(buffer, lock)
  console.log(`[k-ghcr] staged kernel archive matches concord-k.lock sha256 ${lock.sha256}`)
}

function inspectImageId(ref) {
  const result = runChecked(
    `docker image inspect ${ref}`,
    'docker',
    ['image', 'inspect', '--format', '{{.Id}}', ref],
  )
  const id = (result.stdout ?? '').trim()
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) {
    fail(`unexpected image ID for ${ref}: ${JSON.stringify(id)}`)
  }
  return id
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isStrictAbsenceJson(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray(value.errors) &&
    value.errors.length > 0 &&
    value.errors.every(
      (entry) =>
        entry !== null &&
        typeof entry === 'object' &&
        (entry.code === 'MANIFEST_UNKNOWN' || entry.code === 'NAME_UNKNOWN'),
    )
  )
}

function tryParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function isManifestAbsentOutput(rawOutput, ref) {
  const output = String(rawOutput ?? '')
  if (!output.trim()) return false
  // Deny auth/denied, HTTP error status codes, network/timeout/ambiguous failures
  // FIRST on the FULL untruncated text, so MANIFEST_UNKNOWN elsewhere cannot mask them.
  if (
    AUTH_OR_DENIED_RE.test(output) ||
    HTTP_ERROR_STATUS_RE.test(output) ||
    NETWORK_OR_AMBIGUOUS_RE.test(output)
  ) {
    return false
  }
  if (isStrictAbsenceJson(tryParseJson(output.trim()))) return true

  const refEsc = escapeRegExp(ref)
  // 1) Plain line: <ref>: not found | manifest unknown
  // 2) BuildKit wrapped line with DOUBLE exact ref match:
  //    failed to resolve reference "<ref>": <ref>: not found | manifest unknown
  //    (foreign ref or single-ref mismatch never matches).
  const plainRe = new RegExp(
    `^${refEsc}:\\s+(?:not found|manifest unknown)$`,
  )
  const wrappedRe = new RegExp(
    `^failed to resolve reference "${refEsc}":\\s+${refEsc}:\\s+(?:not found|manifest unknown)$`,
  )
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^error:\s+/i, '')
    if (plainRe.test(line) || wrappedRe.test(line)) return true
    if (line.startsWith('{') && isStrictAbsenceJson(tryParseJson(line))) return true
  }
  return false
}

function assertPinnedTagAbsent(version) {
  const ref = `${REPO}:${version}`
  const result = spawnTool('docker', ['buildx', 'imagetools', 'inspect', ref])
  if (result.error || result.signal || typeof result.status !== 'number') {
    fail(
      `cannot inspect ${ref} (refusing to assume tag absent): ${result.error ? result.error.message : `no clean exit status (signal ${result.signal ?? 'none'}, status ${result.status ?? 'null'})`}`,
    )
  }
  if (result.status === 0) {
    fail(`refusing to overwrite existing pinned version tag ${ref}`)
  }
  // Match the FULL untruncated output; only surface a bounded tail in errors.
  const fullOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (!isManifestAbsentOutput(fullOutput, ref)) {
    fail(
      `cannot confirm pinned tag ${ref} is absent (auth/network/ambiguous or unrecognized registry error; refusing to push): ${describe(result) || `exit ${result.status}`}`,
    )
  }
  console.log(`[k-ghcr] confirmed pinned version tag ${ref} is absent`)
}

function readSourceRevision() {
  const result = spawnTool('git', ['-C', ROOT, 'rev-parse', 'HEAD'])
  if (result.error || result.status !== 0) {
    fail(
      `cannot read git HEAD for OCI source revision label${result.error ? `: ${result.error.message}` : describe(result) ? `: ${describe(result)}` : ''}`,
    )
  }
  const sha = (result.stdout ?? '').trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    fail(`unexpected git HEAD for OCI source revision label: ${JSON.stringify(sha)}`)
  }
  return sha
}

function parseInspectDigest(result, ref) {
  const match = /Digest:\s*(sha256:[0-9a-f]{64})/i.exec(result.stdout ?? '')
  if (!match) {
    fail(
      `cannot parse digest from docker buildx imagetools inspect ${ref}: ${describe(result)}`,
    )
  }
  return match[1].toLowerCase()
}

function inspectRegistryDigest(ref) {
  const result = runChecked(`docker buildx imagetools inspect ${ref}`, 'docker', [
    'buildx',
    'imagetools',
    'inspect',
    ref,
  ])
  return parseInspectDigest(result, ref)
}

function releasePlan(version, revision, history, sourceRevision) {
  const localTag = `metacubexd-k-server:k-release-${version}`
  console.log('[k-ghcr] dry-run plan (no docker calls, no login, no writes)')
  console.log(`  target repo: ${REPO} (fixed)`)
  console.log(`  pinned tag:  ${REPO}:${version} (K revision ${revision})`)
  console.log(
    `  history:     existing max K.${history.maxRevision}${history.maxTag ? ` (${history.maxTag})` : ' (no fixed-version tags)'}`,
  )
  console.log(
    `  oci labels:  org.opencontainers.image.source=${SOURCE_REPO_URL}, org.opencontainers.image.revision=${sourceRevision}`,
  )
  console.log('  steps:')
  console.log('    1. verify .cache/concord-k/concord-k-linux-amd64.tar.gz against concord-k.lock')
  console.log(
    `    2. docker buildx build --platform linux/amd64 --load -f ${DOCKERFILE} -t ${localTag} --label <source> --label <revision> --iidfile <tmp> .`,
  )
  console.log(`    3. bash ${CONTAINER_TEST} ${localTag}`)
  console.log('    4. re-inspect local image ID: must equal the built image ID')
  console.log(
    `    5. before push: git ls-remote --tags --refs ${REPO_GIT_URL} must show max K < ${revision}`,
  )
  console.log(`    6. docker buildx imagetools inspect ${REPO}:${version} must be strictly not found (404-like auth/network/ambiguous errors abort)`)
  console.log(`    7. docker tag ${localTag} ${REPO}:${version}`)
  console.log(`    8. docker tag ${localTag} ${REPO}:edge`)
  console.log(`    8b. re-inspect ${REPO}:${version} immediately before push: must still be strictly not found`)
  console.log(`    9. docker push ${REPO}:${version}`)
  console.log(`    10. docker push ${REPO}:edge`)
  console.log(
    `    11. re-inspect ${REPO}:${version} and ${REPO}:edge: digests must match each other and the push report`,
  )
  console.log(
    `  execute: --approve-build (build + acceptance), then add --approve-push for the same verified image`,
  )
  console.log(
    `  stable: separate --promote-stable --digest <confirmed sha256>; no latest tag exists`,
  )
}

function executeRelease(args, version, revision, history, sourceRevision) {
  const localTag = `metacubexd-k-server:k-release-${version}`
  const tempDir = mkdtempSync(join(tmpdir(), 'k-ghcr-'))
  const iidPath = join(tempDir, 'image.iid')
  try {
    if (args.approvePush) {
      const remoteHistory = assertRemoteMonotonicRevision(version, revision)
      console.log(
        `[k-ghcr] remote fixed-version tag history max K.${remoteHistory.maxRevision}${remoteHistory.maxTag ? ` (${remoteHistory.maxTag})` : ''}`,
      )
    }
    verifyStagedKernel()
    runChecked('docker build', 'docker', [
      'buildx',
      'build',
      '--platform',
      'linux/amd64',
      '--load',
      '-f',
      DOCKERFILE,
      '-t',
      localTag,
      '--label',
      `org.opencontainers.image.source=${SOURCE_REPO_URL}`,
      '--label',
      `org.opencontainers.image.revision=${sourceRevision}`,
      '--iidfile',
      iidPath,
      '.',
    ])
    let imageId = ''
    try {
      imageId = readFileSync(iidPath, 'utf8').trim()
    } catch (error) {
      fail(`docker build did not write an image ID file: ${error.message}`)
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) {
      fail(`unexpected built image ID: ${JSON.stringify(imageId)}`)
    }
    if (inspectImageId(localTag) !== imageId) {
      fail(`built image ID mismatch for ${localTag}`)
    }
    runChecked('isolated container acceptance', 'bash', [
      CONTAINER_TEST,
      localTag,
    ])
    if (inspectImageId(localTag) !== imageId) {
      fail(`image ID changed during isolated acceptance for ${localTag}`)
    }
    console.log(
      `[k-ghcr] built + isolated-accepted ${localTag} (${imageId}); history max K.${history.maxRevision}`,
    )

    if (!args.approvePush) {
      console.log(
        `[k-ghcr] push not approved; no registry write. Re-run with --approve-build --approve-push to rebuild, re-verify and promote ${version} + edge.`,
      )
      return
    }

    assertPinnedTagAbsent(version)
    runChecked('docker tag pinned', 'docker', [
      'tag',
      localTag,
      `${REPO}:${version}`,
    ])
    runChecked('docker tag edge', 'docker', ['tag', localTag, `${REPO}:edge`])
    if (
      inspectImageId(`${REPO}:${version}`) !== imageId ||
      inspectImageId(`${REPO}:edge`) !== imageId
    ) {
      fail('remote-tagged local image ID does not match the accepted image')
    }
    // Fresh absence re-check immediately before any registry push: abort if
    // someone pushed the pinned tag meanwhile or registry auth/errors changed.
    assertPinnedTagAbsent(version)
    const pushedVersion = runChecked(
      'docker push pinned',
      'docker',
      ['push', `${REPO}:${version}`],
    )
    const pushedEdge = runChecked('docker push edge', 'docker', [
      'push',
      `${REPO}:edge`,
    ])
    if (pushedVersion.stdout?.trim()) console.log(pushedVersion.stdout.trim())
    if (pushedEdge.stdout?.trim()) console.log(pushedEdge.stdout.trim())
    const versionDigest = inspectRegistryDigest(`${REPO}:${version}`)
    const edgeDigest = inspectRegistryDigest(`${REPO}:edge`)
    if (versionDigest !== edgeDigest) {
      fail(
        `fixed version and edge digest mismatch after push: ${REPO}:${version} -> ${versionDigest}, ${REPO}:edge -> ${edgeDigest}`,
      )
    }
    const reported = [
      ...`${pushedVersion.stdout ?? ''}\n${pushedEdge.stdout ?? ''}`.matchAll(
        /digest:\s*(sha256:[0-9a-f]{64})/gi,
      ),
    ].map((match) => match[1].toLowerCase())
    if (reported.some((item) => item !== versionDigest)) {
      fail(
        `push digest report mismatch: expected ${versionDigest}, reported ${reported.join(', ')}`,
      )
    }
    const digest = versionDigest
    console.log(
      `[k-ghcr] promoted same image ${imageId} to ${REPO}:${version} and ${REPO}:edge (digest ${digest})`,
    )
    console.log(
      `[k-ghcr] confirm digest ${digest}; stable promotion: node apps/server/scripts/k-ghcr-release.mjs --promote-stable --digest ${digest}`,
    )
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function stablePlan(digest) {
  console.log('[k-ghcr] dry-run stable plan (no docker calls, no login, no writes)')
  console.log(`  target repo: ${REPO} (fixed)`)
  console.log(`  digest:      ${digest}`)
  console.log(`  ref:         ${REPO}@${digest}`)
  console.log('  steps:')
  console.log(`    1. docker buildx imagetools inspect ${REPO}@${digest}`)
  console.log(
    `    2. docker buildx imagetools create --prefer-index=false --tag ${REPO}:stable ${REPO}@${digest}`,
  )
  console.log(
    `    3. docker buildx imagetools inspect ${REPO}:stable must report Digest ${digest}`,
  )
  console.log(
    '  stable moves only by an explicit confirmed digest; it never builds and does not consume a new K revision (rollback to a previous digest uses this same command)',
  )
}

function executeStable(digest) {
  const ref = `${REPO}@${digest}`
  const inspect = spawnTool('docker', ['buildx', 'imagetools', 'inspect', ref])
  if (inspect.error) fail(`cannot inspect ${ref}: ${inspect.error.message}`)
  if (inspect.status !== 0) {
    fail(`confirmed digest not found in registry: ${ref}: ${describe(inspect)}`)
  }
  runChecked('promote stable', 'docker', [
    'buildx',
    'imagetools',
    'create',
    '--prefer-index=false',
    '--tag',
    `${REPO}:stable`,
    ref,
  ])
  const actual = inspectRegistryDigest(`${REPO}:stable`)
  if (actual !== digest) {
    fail(
      `stable digest mismatch after promotion: expected ${digest}, got ${actual} (imagetools create rewrapped the manifest?)`,
    )
  }
  console.log(
    `[k-ghcr] promoted ${REPO}:stable to confirmed digest ${digest} (same digest rollback does not consume a K revision)`,
  )
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.checkAbsent) {
    assertPinnedTagAbsent(args.version)
    console.log(
      `[k-ghcr] read-only check-absent passed for ${REPO}:${args.version} (strict absence confirmed; no build/tag/push)`,
    )
    return
  }
  if (args.release) {
    const revision = parseVersion(args.version)
    const history = assertMonotonicRevision(args.version, revision)
    const sourceRevision = readSourceRevision()
    if (args.dryRun || (!args.approveBuild && !args.approvePush)) {
      releasePlan(args.version, revision, history, sourceRevision)
      return
    }
    executeRelease(args, args.version, revision, history, sourceRevision)
    return
  }
  if (args.dryRun || !args.approvePush) {
    stablePlan(args.digest)
    return
  }
  executeStable(args.digest)
}

main()
