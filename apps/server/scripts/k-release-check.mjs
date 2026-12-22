#!/usr/bin/env node
// Offline self-test for the kernel Release source and GHCR release tooling.
// Uses a verified local kernel archive plus synthetic git/docker shims in a
// temp directory. Never contacts a registry or real Docker daemon.

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(SCRIPT_DIR, '..', '..', '..')
const SHIM = join(SCRIPT_DIR, 'k-release-check-shim.mjs')
const REPO = 'ghcr.io/kyndexx/metacubexd-k'
const VALID_DIGEST = `sha256:${'b'.repeat(64)}`

function fail(message) {
  throw new Error(message)
}
function check(condition, message) {
  if (!condition) fail(message)
}
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}
function quoteBash(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}
function quoteCmd(value) {
  return `"${String(value).replace(/"/g, '""')}"`
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--archive') {
      args.archive = argv[i + 1]
      i += 1
    } else {
      fail(`unknown argument: ${argv[i]}`)
    }
  }
  const archive = resolve(
    args.archive ??
      resolve(ROOT, '.cache', 'concord-k', 'concord-k-linux-amd64.tar.gz'),
  )
  if (!existsSync(archive)) {
    fail(`test archive not found: ${archive} (pass --archive <verified tar.gz>)`)
  }
  return { archive }
}

function makeFakeBin(baseDir) {
  const binDir = join(baseDir, 'bin')
  mkdirSync(binDir, { recursive: true })
  for (const role of ['docker', 'git']) {
    const posix = join(binDir, role)
    writeFileSync(
      posix,
      `#!/usr/bin/env bash\nexec ${quoteBash(process.execPath)} ${quoteBash(SHIM)} ${role} "$@"\n`,
    )
    chmodSync(posix, 0o755)
    const cmd = join(binDir, `${role}.cmd`)
    writeFileSync(
      cmd,
      `@${quoteCmd(process.execPath)} ${quoteCmd(SHIM)} ${role} %*\r\n`,
    )
  }
  return binDir
}

function runScript(script, args, env = {}) {
  const result = spawnSync(process.execPath, [join(SCRIPT_DIR, script), ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 180_000,
  })
  if (result.error) fail(`${script}: ${result.error.message}`)
  return result
}

function runScriptWithFetch(script, args, workDir, fetchImpl, env = {}) {
  const preload = join(workDir, `fetch-preload-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`)
  writeFileSync(preload, fetchImpl)
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(preload).href, join(SCRIPT_DIR, script), ...args],
    {
      cwd: ROOT,
      env: { ...process.env, ...env },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 180_000,
    },
  )
  if (result.error) fail(`${script}: ${result.error.message}`)
  return result
}
function output(result) {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`
}
function expectOk(result, label) {
  if (result.status !== 0) {
    fail(`${label}: expected exit 0, got ${result.status}\n${output(result)}`)
  }
}
function expectFail(result, label, needle) {
  if (result.status === 0) fail(`${label}: expected failure\n${output(result)}`)
  if (needle && !output(result).includes(needle)) {
    fail(`${label}: output missing ${JSON.stringify(needle)}\n${output(result)}`)
  }
}

function makeEnv(binDir, statePath, tags = '', extra = {}) {
  return {
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    K_RELEASE_TEST_STATE: statePath,
    K_RELEASE_TEST_TAGS: tags,
    ...extra,
  }
}
function writeState(statePath, initial = {}) {
  mkdirSync(dirname(statePath), { recursive: true })
  writeFileSync(
    statePath,
    `${JSON.stringify({ images: {}, registry: {}, digests: [], calls: [], ...initial }, null, 2)}\n`,
  )
}
function readState(statePath) {
  if (!existsSync(statePath)) return { images: {}, registry: {}, digests: [], calls: [] }
  return JSON.parse(readFileSync(statePath, 'utf8'))
}
function noDockerCalls(state, label) {
  const dockerCalls = state.calls.filter((call) => call.startsWith('docker '))
  check(dockerCalls.length === 0, `${label}: unexpected docker calls: ${dockerCalls.join(' ; ')}`)
}
function noPushCalls(state, label) {
  const bad = state.calls.filter(
    (call) =>
      call.startsWith('docker push ') ||
      call.startsWith('docker tag ') ||
      call.includes('imagetools create') ||
      call.includes('login'),
  )
  check(bad.length === 0, `${label}: unexpected write/login calls: ${bad.join(' ; ')}`)
}

function main() {
  const { archive } = parseArgs(process.argv.slice(2))
  const archiveBytes = readFileSync(archive)
  const archiveSha = sha256(archiveBytes)
  const releasePin = runScript('k-release-source.mjs', [])
  expectOk(releasePin, 'release-source plan')
  check(output(releasePin).includes(archiveSha), 'release plan sha256 mismatch')

  const workDir = mkdtempSync(join(tmpdir(), 'k-release-check-'))
  const binDir = makeFakeBin(workDir)
  const stageDir = join(ROOT, '.cache', 'concord-k')
  const stageFile = join(stageDir, 'concord-k-linux-amd64.tar.gz')
  const stageDirExisted = existsSync(stageDir)
  const stageFileExisted = existsSync(stageFile)
  let checks = 0
  const pass = (message) => {
    checks += 1
    console.log(`[k-release-check] ok ${checks}: ${message}`)
  }

  try {
    if (!stageFileExisted) {
      mkdirSync(stageDir, { recursive: true })
      copyFileSync(archive, stageFile)
    }

    // Existing Actions-artifact lock path still works after exports/refactor.
    let result = runScript('k-stage-concord.mjs', [
      '--archive',
      archive,
      '--out',
      join(workDir, 'legacy-stage'),
    ])
    expectOk(result, 'legacy k-stage-concord --out')
    check(
      sha256(readFileSync(join(workDir, 'legacy-stage', 'concord-k-linux-amd64.tar.gz'))) ===
        archiveSha,
      'legacy stage hash changed',
    )
    result = runScript('k-stage-concord.mjs', [
      '--archive',
      archive,
      '--runtime-dir',
      join(workDir, 'runtime'),
    ])
    expectOk(result, 'legacy k-stage-concord --runtime-dir')
    check(
      existsSync(join(workDir, 'runtime', 'concord')) &&
        existsSync(join(workDir, 'runtime', 'libconcord_tsnet.so')),
      'legacy runtime files missing',
    )
    pass('existing artifact-lock staging and runtime extraction still work')

    // Long-term Release source: dry-run, offline verify, stage, negatives.
    // (releasePin above validates the dry-run plan and pinned SHA256.)
    result = runScript('k-release-source.mjs', ['--archive', archive])
    expectOk(result, 'release-source offline verify')
    check(output(result).includes('verified v0.1.0-k.1'), 'release verify output missing')
    result = runScript('k-release-source.mjs', [
      '--archive',
      archive,
      '--out',
      join(workDir, 'release-stage'),
    ])
    expectOk(result, 'release-source stage')
    check(
      sha256(readFileSync(join(workDir, 'release-stage', 'concord-k-linux-amd64.tar.gz'))) ===
        archiveSha,
      'release stage hash changed',
    )
    const tampered = Buffer.from(archiveBytes)
    tampered[tampered.length - 1] ^= 0xff
    const tamperedPath = join(workDir, 'tampered.tar.gz')
    writeFileSync(tamperedPath, tampered)
    expectFail(
      runScript('k-release-source.mjs', ['--archive', tamperedPath]),
      'release-source tampered archive',
      'SHA256 mismatch',
    )
    expectFail(
      runScript('k-release-source.mjs', ['--archive', archive, '--fetch']),
      'release-source archive+fetch conflict',
    )
    expectFail(
      runScript('k-release-source.mjs', ['--out', join(workDir, 'x')]),
      'release-source --out without source',
    )
    expectFail(
      runScript('k-release-source.mjs', ['--archive', archive, '--out', 'x', '--dry-run']),
      'release-source dry-run+out conflict',
    )

    // Simulated Release fetch: only true HTTP 404 at the pinned URL may map
    // to exit 44 (workflow fallback); tampered/corrupt or other errors hard-fail.
    const missingOut = join(workDir, 'fetch-missing-out')
    result = runScriptWithFetch(
      'k-release-source.mjs',
      ['--fetch', '--out', missingOut],
      workDir,
      `globalThis.fetch = async (url) => ({ ok: false, status: 404, url: String(url), body: null })\n`,
    )
    check(
      result.status === 44 && output(result).includes('not published (HTTP 404)'),
      `missing Release should exit 44: status=${result.status}\n${output(result)}`,
    )
    check(!existsSync(missingOut), 'missing Release must not create output directory')

    const tamperedOut = join(workDir, 'fetch-tampered-out')
    result = runScriptWithFetch(
      'k-release-source.mjs',
      ['--fetch', '--out', tamperedOut],
      workDir,
      [
        "import { readFileSync } from 'node:fs'",
        'const bytes = readFileSync(process.env.K_RELEASE_TEST_FETCH_BODY)',
        'globalThis.fetch = async () => ({',
        '  ok: true, status: 200,',
        "  url: 'https://release-assets.githubusercontent.com/fake/concord-k-linux-amd64.tar.gz',",
        '  body: new Response(bytes).body,',
        '})',
      ].join('\n'),
      { K_RELEASE_TEST_FETCH_BODY: tamperedPath },
    )
    check(
      result.status !== 0 && result.status !== 44,
      `tampered Release must hard-fail (not exit 0/44): status=${result.status}\n${output(result)}`,
    )
    check(
      output(result).includes('SHA256 mismatch') && !existsSync(tamperedOut),
      'tampered Release must fail verification before writing output',
    )

    const failedOut = join(workDir, 'fetch-500-out')
    result = runScriptWithFetch(
      'k-release-source.mjs',
      ['--fetch', '--out', failedOut],
      workDir,
      `globalThis.fetch = async (url) => ({ ok: false, status: 500, url: String(url), body: null })\n`,
    )
    check(
      result.status !== 0 &&
        result.status !== 44 &&
        output(result).includes('HTTP 500') &&
        !existsSync(failedOut),
      `HTTP 500 must hard-fail, not fall back: status=${result.status}\n${output(result)}`,
    )

    const fetchOkOut = join(workDir, 'fetch-ok-out')
    result = runScriptWithFetch(
      'k-release-source.mjs',
      ['--fetch', '--out', fetchOkOut],
      workDir,
      [
        "import { readFileSync } from 'node:fs'",
        'const bytes = readFileSync(process.env.K_RELEASE_TEST_FETCH_BODY)',
        'globalThis.fetch = async () => ({',
        '  ok: true, status: 200,',
        "  url: 'https://release-assets.githubusercontent.com/fake/concord-k-linux-amd64.tar.gz',",
        '  body: new Response(bytes).body,',
        '})',
      ].join('\n'),
      { K_RELEASE_TEST_FETCH_BODY: archive },
    )
    expectOk(result, 'release-source simulated fetch')
    check(
      sha256(readFileSync(join(fetchOkOut, 'concord-k-linux-amd64.tar.gz'))) ===
        archiveSha,
      'simulated fetch staged hash changed',
    )
    pass('long-term Release source pins URL/commit/SHA256 and works offline')
    pass('Release fetch falls back only on HTTP 404; tampered/500 hard-fail')

    // GHCR dry-run and argument guards (never invokes docker).
    let statePath = join(workDir, 'state-dry.json')
    writeState(statePath)
    let env = makeEnv(binDir, statePath, '')
    result = runScript('k-ghcr-release.mjs', ['--release', '--version', 'v1.280.2-k.1'], env)
    expectOk(result, 'ghcr release dry-run')
    check(
      output(result).includes(REPO) &&
        output(result).includes('v1.280.2-k.1') &&
        output(result).includes(':edge') &&
        !output(result).includes(':latest'),
      'ghcr release dry-run output incorrect',
    )
    noDockerCalls(readState(statePath), 'ghcr dry-run')

    for (const bad of ['latest', 'edge', 'stable', 'v1.280.2', 'v1.280.2-k.0', 'v1.280.2-k.01']) {
      expectFail(
        runScript('k-ghcr-release.mjs', ['--release', '--version', bad], env),
        `ghcr invalid version ${bad}`,
      )
    }
    expectFail(
      runScript('k-ghcr-release.mjs', [
        '--release',
        '--version',
        'v1.280.2-k.1',
        '--approve-push',
      ], env),
      'ghcr approve-push without build',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', [
        '--release',
        '--version',
        'v1.280.2-k.1',
        '--approve-build',
        '--dry-run',
      ], env),
      'ghcr dry-run with approval',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', [
        '--release',
        '--version',
        'v1.280.2-k.1',
        '--image',
        'ghcr.io/evil/x',
      ], env),
      'ghcr unknown image override',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', ['--promote-stable'], env),
      'ghcr stable missing digest',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', ['--promote-stable', '--digest', 'latest'], env),
      'ghcr stable non-digest tag',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', [
        '--promote-stable',
        '--digest',
        VALID_DIGEST,
        '--version',
        'v1.280.2-k.1',
      ], env),
      'ghcr stable with version',
    )
    expectFail(
      runScript('k-ghcr-release.mjs', ['--promote-stable', '--version', 'v1.280.2-k.1'], env),
      'ghcr stable with version in absence list',
    )
    for (const badArgs of [
      ['--check-absent'],
      ['--check-absent', '--version', 'latest'],
      ['--check-absent', '--version', 'v1.280.2-k.1', '--release'],
      ['--check-absent', '--version', 'v1.280.2-k.1', '--promote-stable', '--digest', VALID_DIGEST],
      ['--check-absent', '--version', 'v1.280.2-k.1', '--approve-push'],
      ['--check-absent', '--version', 'v1.280.2-k.1', '--approve-build'],
      ['--check-absent', '--version', 'v1.280.2-k.1', '--dry-run'],
    ]) {
      expectFail(runScript('k-ghcr-release.mjs', badArgs, env), `bad check-absent args ${badArgs.join(' ')}`)
      noDockerCalls(readState(statePath), `bad check-absent ${badArgs.join(' ')}`)
    }
    pass('GHCR dry-run is default and rejects latest/overrides/missing approvals')

    // Per-repo monotonic K.N against existing fixed-version tags.
    const monotonicCases = [
      ['', 'v1.280.2-k.1', true],
      ['v1.280.2-k.1', 'v1.280.2-k.2', true],
      ['v1.280.2-k.1\nv1.280.2-k.2', 'v1.281.0-k.2', false],
      ['v1.280.2-k.1\nv1.280.2-k.2', 'v1.281.0-k.3', true],
      ['v1.280.2-k.1\nv1.280.2-k.2\nv1.281.0-k.3', 'v1.281.0-k.3', false],
      ['v1.280.2-k.1\nv1.280.2-k.2\nv1.281.0-k.3', 'v1.281.0-k.1', false],
      ['v0.9.6-pre.5-k.1', 'v0.9.6-pre.5-k.2', true],
      ['v1.280.2-k.1\nv2.10', 'v1.281.0-k.2', true],
    ]
    for (const [tags, version, allowed] of monotonicCases) {
      statePath = join(workDir, `state-mono-${version}-${tags.length}.json`)
      writeState(statePath)
      result = runScript(
        'k-ghcr-release.mjs',
        ['--release', '--version', version, '--dry-run'],
        makeEnv(binDir, statePath, tags),
      )
      if (allowed) {
        expectOk(result, `monotonic allow ${version}`)
        check(output(result).includes('K revision'), `monotonic plan missing revision ${version}`)
      } else {
        expectFail(result, `monotonic reject ${version}`, 'must be greater')
      }
      noDockerCalls(readState(statePath), `monotonic ${version}`)
    }
    pass('K.N is per-repo monotonic and never reset by upstream upgrades')

    // Stable dry-run ignores K history and uses only the confirmed digest.
    statePath = join(workDir, 'state-stable-dry.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, 'v9.9.9-k.99')
    result = runScript(
      'k-ghcr-release.mjs',
      ['--promote-stable', '--digest', VALID_DIGEST],
      env,
    )
    expectOk(result, 'ghcr stable dry-run')
    check(
      output(result).includes(
        `docker buildx imagetools create --prefer-index=false --tag ${REPO}:stable ${REPO}@${VALID_DIGEST}`,
      ) && !output(result).includes(':latest'),
      'ghcr stable dry-run output incorrect',
    )
    noDockerCalls(readState(statePath), 'ghcr stable dry-run')
    pass('stable dry-run promotes only by explicit digest, independent of K history')

    // Execute path: build + isolated acceptance only (no push approval).
    statePath = join(workDir, 'state-build.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, 'v1.280.2-k.1')
    result = runScript(
      'k-ghcr-release.mjs',
      ['--release', '--version', 'v1.280.2-k.2', '--approve-build'],
      env,
    )
    expectOk(result, 'ghcr build only')
    check(
      output(result).includes('push not approved') &&
        readState(statePath).calls.some((call) => call.startsWith('docker buildx build ')) &&
        readState(statePath).calls.some((call) => call.startsWith('docker run ')),
      'ghcr build-only sequence missing',
    )
    noPushCalls(readState(statePath), 'ghcr build only')
    pass('approved build runs isolated acceptance and stops before push')

    // Full release: same verified image -> pinned version + edge.
    statePath = join(workDir, 'state-push.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, 'v1.280.2-k.1', {
      GH_TOKEN: 'synthetic-gh-token',
      GITHUB_TOKEN: 'synthetic-github-token',
      DOCKER_AUTH_CONFIG: '{"auths":{"ghcr.io":{"auth":"c3ludGhldGlj"}}}',
      GHCR_TOKEN: 'synthetic-ghcr-token',
      CR_PAT: 'synthetic-cr-pat',
    })
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectOk(result, 'ghcr full release')
    const state = readState(statePath)
    check(
      !state.envLeaks || state.envLeaks.length === 0,
      `sensitive env passed to child tools: ${JSON.stringify(state.envLeaks)}`,
    )
    let calls = state.calls
    const iBuild = calls.findIndex((call) => call.startsWith('docker buildx build '))
    const iRun = calls.findIndex((call) => call.startsWith('docker run '))
    const iPinnedInspect = calls.findIndex((call) =>
      call.startsWith(`docker buildx imagetools inspect ${REPO}:v1.280.2-k.2`),
    )
    const iTagVersion = calls.findIndex((call) =>
      call.startsWith(`docker tag metacubexd-k-server:k-release-v1.280.2-k.2 ${REPO}:v1.280.2-k.2`),
    )
    const iTagEdge = calls.findIndex((call) =>
      call.startsWith(`docker tag metacubexd-k-server:k-release-v1.280.2-k.2 ${REPO}:edge`),
    )
    const iPushVersion = calls.findIndex((call) =>
      call.startsWith(`docker push ${REPO}:v1.280.2-k.2`),
    )
    const iPushEdge = calls.findIndex((call) => call.startsWith(`docker push ${REPO}:edge`))
    check(
      iBuild >= 0 &&
        iBuild < iRun &&
        iRun < iPinnedInspect &&
        iPinnedInspect < iTagVersion &&
        iTagVersion < iTagEdge &&
        iTagEdge < iPushVersion &&
        iPushVersion < iPushEdge,
      `ghcr full release order wrong: ${JSON.stringify(calls)}`,
    )
    check(
      calls.some(
        (call) =>
          call.startsWith('git ') &&
          call.includes('ls-remote') &&
          call.includes('credential.helper='),
      ),
      'remote fixed-version tag check missing before push',
    )
    check(
      calls.slice(iPushEdge + 1).some((call) =>
        call.startsWith(`docker buildx imagetools inspect ${REPO}:v1.280.2-k.2`),
      ) &&
        calls.slice(iPushEdge + 1).some((call) =>
          call.startsWith(`docker buildx imagetools inspect ${REPO}:edge`),
        ),
      'post-push registry digest re-inspection missing',
    )
    check(
      !calls.some((call) => call.includes(' login')) &&
        !calls.some((call) => call.includes(':latest')),
      'ghcr full release used login or latest',
    )
    check(
      state.registry[`${REPO}:v1.280.2-k.2`] &&
        state.registry[`${REPO}:v1.280.2-k.2`] === state.registry[`${REPO}:edge`],
      'version and edge do not share the same digest',
    )
    check(
      output(result).includes('promoted same image') &&
        output(result).includes(`confirm digest ${state.registry[`${REPO}:v1.280.2-k.2`]}`),
      'push summary missing digest confirmation',
    )
    pass('release promotes the same verified image to pinned version then edge')
    pass('sensitive env (including DOCKER_AUTH_CONFIG) is stripped from child tools')

    // Existing pinned version tag must never be overwritten.
    statePath = join(workDir, 'state-overwrite.json')
    writeState(statePath, {
      registry: { [`${REPO}:v1.280.2-k.2`]: `sha256:${'c'.repeat(64)}` },
    })
    env = makeEnv(binDir, statePath, 'v1.280.2-k.1')
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(result, 'ghcr overwrite pinned', 'refusing to overwrite existing pinned version tag')
    noPushCalls(readState(statePath), 'ghcr overwrite pinned')
    pass('existing pinned version tag is refused, never overwritten')

    // Regression guard runs before any docker call.
    statePath = join(workDir, 'state-regress.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, 'v1.280.2-k.1\nv1.280.2-k.2')
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.281.0-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(result, 'ghcr regressed K revision execute', 'must be greater')
    noDockerCalls(readState(statePath), 'ghcr regressed K revision')
    pass('regressed/reused K revision is rejected before build or push')

    // Remote fixed-version tag history is checked before any write.
    statePath = join(workDir, 'state-remote-regress.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '', {
      K_RELEASE_TEST_REMOTE_TAGS: 'v1.280.2-k.1\nv1.281.0-k.5',
    })
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(result, 'ghcr remote K regression', 'remote fixed-version tag max K.5')
    noDockerCalls(readState(statePath), 'ghcr remote K regression')

    statePath = join(workDir, 'state-remote-fail.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '', { K_RELEASE_TEST_REMOTE_FAIL: '1' })
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(result, 'ghcr remote tag lookup failure', 'cannot read remote fixed-version tag history')
    noDockerCalls(readState(statePath), 'ghcr remote tag lookup failure')
    pass('remote fixed-version tag history is enforced before push and fails closed')

    // Fixed version and edge must resolve to the same digest after push.
    statePath = join(workDir, 'state-edge-mismatch.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, 'v1.280.2-k.1', {
      K_RELEASE_TEST_REWRITE_EDGE: '1',
    })
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(
      result,
      'ghcr fixed/edge digest mismatch',
      'fixed version and edge digest mismatch after push',
    )
    pass('post-push fixed version and edge digests are compared')

    // Stable promotion by confirmed digest only; no build/tag/push/login/git.
    statePath = join(workDir, 'state-stable.json')
    writeState(statePath, { digests: [VALID_DIGEST] })
    env = makeEnv(binDir, statePath, 'v9.9.9-k.99')
    result = runScript(
      'k-ghcr-release.mjs',
      ['--promote-stable', '--digest', VALID_DIGEST, '--approve-push'],
      env,
    )
    expectOk(result, 'ghcr stable promote')
    calls = readState(statePath).calls
    check(
      calls.length === 3 &&
        calls[0] === `docker buildx imagetools inspect ${REPO}@${VALID_DIGEST}` &&
        calls[1] ===
          `docker buildx imagetools create --prefer-index=false --tag ${REPO}:stable ${REPO}@${VALID_DIGEST}` &&
        calls[2] === `docker buildx imagetools inspect ${REPO}:stable`,
      `ghcr stable calls unexpected: ${JSON.stringify(calls)}`,
    )
    check(
      readState(statePath).registry[`${REPO}:stable`] === VALID_DIGEST &&
        !output(result).includes(':latest'),
      'stable did not move to confirmed digest',
    )
    pass('stable promotion consumes no new K revision and never builds')

    // Same digest rollback/repromotion works even with high tag history.
    writeState(statePath, {
      registry: { [`${REPO}:stable`]: VALID_DIGEST },
      digests: [VALID_DIGEST],
    })
    result = runScript(
      'k-ghcr-release.mjs',
      ['--promote-stable', '--digest', VALID_DIGEST, '--approve-push'],
      env,
    )
    expectOk(result, 'ghcr stable rollback same digest')
    pass('stable rollback/repromotion of the same digest consumes no K revision')

    // If imagetools create rewraps/changes the digest, post-inspect must catch it.
    const wrongDigest = `sha256:${'d'.repeat(64)}`
    statePath = join(workDir, 'state-stable-rewrite.json')
    writeState(statePath, { digests: [VALID_DIGEST] })
    env = makeEnv(binDir, statePath, '', {
      K_RELEASE_TEST_REWRITE_CREATE: wrongDigest,
    })
    result = runScript(
      'k-ghcr-release.mjs',
      ['--promote-stable', '--digest', VALID_DIGEST, '--approve-push'],
      env,
    )
    expectFail(result, 'ghcr stable digest rewrite', 'stable digest mismatch after promotion')
    check(
      output(result).includes(VALID_DIGEST) && output(result).includes(wrongDigest),
      'stable rewrite failure must report expected and actual digests',
    )
    calls = readState(statePath).calls
    check(
      calls.length === 3 &&
        calls[1] ===
          `docker buildx imagetools create --prefer-index=false --tag ${REPO}:stable ${REPO}@${VALID_DIGEST}` &&
        calls[2] === `docker buildx imagetools inspect ${REPO}:stable` &&
        readState(statePath).registry[`${REPO}:stable`] === wrongDigest,
      `stable rewrite simulation calls unexpected: ${JSON.stringify(calls)}`,
    )
    pass('stable post-promotion digest mismatch is detected and reports actual digest')

    // Unknown confirmed digest must fail before imagetools create.
    statePath = join(workDir, 'state-stable-missing.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '')
    result = runScript(
      'k-ghcr-release.mjs',
      ['--promote-stable', '--digest', VALID_DIGEST, '--approve-push'],
      env,
    )
    expectFail(result, 'ghcr stable missing digest in registry', 'confirmed digest not found')
    calls = readState(statePath).calls
    check(
      calls.length === 1 &&
        calls[0] === `docker buildx imagetools inspect ${REPO}@${VALID_DIGEST}`,
      `ghcr stable missing digest called create: ${JSON.stringify(calls)}`,
    )
    pass('stable promotion refuses a digest not present in the registry')

    // Strict GHCR manifest absence: real not-found formats must still pass even
    // when the version string itself contains digits like 404, and build args
    // must carry the OCI source + git revision labels.
    const ociRevision = '0123456789abcdef'.repeat(3).slice(0, 40)
    for (const format of ['not-found', 'manifest-unknown', 'buildkit-wrapper', 'buildkit-wrapper-manifest', 'code']) {
      statePath = join(workDir, `state-absent-${format}.json`)
      writeState(statePath)
      env = makeEnv(binDir, statePath, '', {
        K_RELEASE_TEST_ABSENT_FORMAT: format,
        K_RELEASE_TEST_REVISION: ociRevision,
      })
      result = runScript(
        'k-ghcr-release.mjs',
        [
          '--release',
          '--version',
          'v1.404.0-k.1',
          '--approve-build',
          '--approve-push',
        ],
        env,
      )
      expectOk(result, `absent format ${format} on v1.404.0-k.1`)
      const buildCall =
        readState(statePath).calls.find((call) =>
          call.startsWith('docker buildx build '),
        ) ?? ''
      check(
        buildCall.includes(
          '--label org.opencontainers.image.source=https://github.com/kyndexx/metacubexd-k',
        ) &&
          buildCall.includes(
            `--label org.opencontainers.image.revision=${ociRevision}`,
          ),
        `OCI labels missing from build command: ${buildCall}`,
      )
    }
    pass('strict absence accepts plain/manifest-unknown/double-ref BuildKit wrapper/strict JSON on v1.404.0-k.1 with OCI labels')

    // Auth/denied, HTTP 4xx/5xx, timeout/network and ambiguous "not found" must
    // never be read as tag absence, even when a valid not-found line appears
    // after >2 KiB of output (guards against matching on describe()'s tail).
    const refusalCases = [
      ['401-with-404-version', 'v1.404.0-k.1', `ERROR: ${REPO}:v1.404.0-k.1: 401 Unauthorized`],
      ['401-http-status', 'v1.401.0-k.1', `ERROR: ${REPO}:v1.401.0-k.1: HTTP/1.1 401 Unauthorized`],
      ['401-numeric', 'v1.401.0-k.1', `error: ${REPO}:v1.401.0-k.1: 401`],
      ['denied-403', 'v1.280.2-k.2', 'denied: requested access to the resource is denied'],
      ['403-numeric', 'v1.280.2-k.2', `ERROR: ${REPO}:v1.280.2-k.2: 403`],
      ['500-internal', 'v1.280.2-k.2', `ERROR: ${REPO}:v1.280.2-k.2: 500 Internal Server Error`],
      ['503-status-code', 'v1.280.2-k.2', 'Get "https://ghcr.io/v2/": status code 503'],
      ['network-timeout', 'v1.280.2-k.2', 'dial tcp: i/o timeout'],
      ['dns-no-such-host', 'v1.280.2-k.2', 'dial tcp: lookup ghcr.io: no such host'],
      ['binary-not-found', 'v1.280.2-k.2', 'docker: executable file not found in $PATH'],
      ['wrong-ref-not-found', 'v1.280.2-k.2', `ERROR: ${REPO}:latest: not found`],
      ['platform-not-found', 'v1.280.2-k.2', 'ERROR: no match for platform in manifest: not found'],
      ['429-rate-limit', 'v1.280.2-k.2', 'ERROR: failed to do request: 429 Too Many Requests'],
      ['http2-goaway-plus-not-found', 'v1.280.2-k.2', `http2: client connection force closed via GOAWAY\nERROR: ${REPO}:v1.280.2-k.2: not found`],
      ['bad-gateway-text', 'v1.280.2-k.2', 'Bad Gateway'],
      ['wrapper-401', 'v1.404.0-k.1', `ERROR: failed to resolve reference "${REPO}:v1.404.0-k.1": ${REPO}:v1.404.0-k.1: 401 Unauthorized`],
      ['wrapper-second-ref-mismatch', 'v1.280.2-k.2', `ERROR: failed to resolve reference "${REPO}:v1.280.2-k.2": ghcr.io/other/repo:v1.280.2-k.2: not found`],
      ['wrapper-foreign-ref', 'v1.280.2-k.2', 'ERROR: failed to resolve reference "ghcr.io/other/repo:v1.280.2-k.2": ghcr.io/other/repo:v1.280.2-k.2: not found'],
      ['manifest-unknown-bare-substring', 'v1.280.2-k.2', 'noise MANIFEST_UNKNOWN in random text'],
      ['manifest-unknown-prefix-suffix', 'v1.280.2-k.2', 'wrapper failure: MANIFEST_UNKNOWN trailing details'],
      ['json-mixed-absence-and-blob-code', 'v1.280.2-k.2', '{"errors":[{"code":"MANIFEST_UNKNOWN"},{"code":"BLOB_UNKNOWN"}]}'],
      ['json-unauthorized-object', 'v1.280.2-k.2', '{"errors":[{"code":"UNAUTHORIZED","message":"bad credentials"}]}'],
      [
        'late-not-found-after-401',
        'v1.280.2-k.2',
        `HTTP/1.1 401 Unauthorized\n${'x'.repeat(50_000)}\nERROR: ${REPO}:v1.280.2-k.2: not found\n`,
      ],
      [
        'late-code-after-timeout',
        'v1.280.2-k.2',
        `Get "https://ghcr.io/v2/": dial tcp: i/o timeout\n${'y'.repeat(50_000)}\n{"errors":[{"code":"MANIFEST_UNKNOWN"}]}\n`,
      ],
    ]
    for (const [label, version, stderrText] of refusalCases) {
      statePath = join(workDir, `state-absent-deny-${label}.json`)
      writeState(statePath)
      env = makeEnv(binDir, statePath, '', {
        K_RELEASE_TEST_INSPECT_FAIL_MESSAGE: stderrText,
      })
      result = runScript(
        'k-ghcr-release.mjs',
        [
          '--release',
          '--version',
          version,
          '--approve-build',
          '--approve-push',
        ],
        env,
      )
      expectFail(
        result,
        `strict absence must reject ${label}`,
        'cannot confirm pinned tag',
      )
      const st = readState(statePath)
      noPushCalls(st, `strict absence reject (${label})`)
      check(
        !st.calls.some((call) => call.startsWith('docker tag ')),
        `${label}: local docker tag ran despite first absence check failing`,
      )
    }
    pass('strict absence rejects 401/403/denied/5xx/timeout/ambiguous not-found on untruncated output before tag/push')

    // Pre-push re-check must catch a tag created between the initial absence
    // check and push, aborting with zero registry writes.
    statePath = join(workDir, 'state-prepush-recheck.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '', {
      K_RELEASE_TEST_TAG_APPEARS_AT_INSPECT: '2',
    })
    result = runScript(
      'k-ghcr-release.mjs',
      [
        '--release',
        '--version',
        'v1.280.2-k.2',
        '--approve-build',
        '--approve-push',
      ],
      env,
    )
    expectFail(
      result,
      'pre-push absence re-check must catch concurrent tag push',
      'refusing to overwrite existing pinned version tag',
    )
    calls = readState(statePath).calls
    const pinnedInspects = calls.filter(
      (call) =>
        call === `docker buildx imagetools inspect ${REPO}:v1.280.2-k.2`,
    )
    check(
      pinnedInspects.length === 2,
      `expected 2 pinned absence inspections (initial + pre-push), got ${pinnedInspects.length}: ${JSON.stringify(calls)}`,
    )
    check(
      !calls.some((call) => call.startsWith('docker push ')) &&
        !calls.some((call) => call.includes('imagetools create')),
      `registry write happened after pre-push tag appearance: ${JSON.stringify(calls)}`,
    )
    pass('pinned tag is re-checked immediately before push and concurrent appearance aborts with zero pushes')

    // OCI revision label must be a real 40-hex git HEAD, failing before build.
    statePath = join(workDir, 'state-bad-revision.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '', {
      K_RELEASE_TEST_REVISION: 'not-a-sha',
    })
    result = runScript(
      'k-ghcr-release.mjs',
      ['--release', '--version', 'v1.280.2-k.2', '--approve-build'],
      env,
    )
    expectFail(result, 'invalid git HEAD rejected', 'unexpected git HEAD')
    noDockerCalls(readState(statePath), 'invalid git HEAD')
    pass('OCI revision label requires a validated 40-hex git HEAD before any docker call')

    // Read-only real-registry pre-flight --check-absent mode used by k-publish.yml
    // after docker login and before build: exactly one imagetools inspect call,
    // never tag/build/push/login/git.
    const caRef = `${REPO}:v1.280.2-k.1`
    for (const fmt of ['not-found', 'buildkit-wrapper', 'buildkit-wrapper-manifest', 'code']) {
      statePath = join(workDir, `state-ca-ok-${fmt}.json`)
      writeState(statePath)
      env = makeEnv(binDir, statePath, '', { K_RELEASE_TEST_ABSENT_FORMAT: fmt })
      result = runScript(
        'k-ghcr-release.mjs',
        ['--check-absent', '--version', 'v1.280.2-k.1'],
        env,
      )
      expectOk(result, `--check-absent positive ${fmt}`)
      const st = readState(statePath)
      check(
        JSON.stringify(st.calls) === JSON.stringify([`docker buildx imagetools inspect ${caRef}`]) &&
          output(result).includes('read-only check-absent passed'),
        `--check-absent must make exactly one read-only inspect call: ${JSON.stringify(st.calls)}`,
      )
    }
    statePath = join(workDir, 'state-ca-present.json')
    writeState(statePath, { registry: { [caRef]: VALID_DIGEST } })
    env = makeEnv(binDir, statePath, '')
    result = runScript('k-ghcr-release.mjs', ['--check-absent', '--version', 'v1.280.2-k.1'], env)
    expectFail(result, '--check-absent rejects existing tag', 'refusing to overwrite')
    check(
      JSON.stringify(readState(statePath).calls) ===
        JSON.stringify([`docker buildx imagetools inspect ${caRef}`]),
      '--check-absent existing-tag path must only inspect',
    )
    statePath = join(workDir, 'state-ca-401.json')
    writeState(statePath)
    env = makeEnv(binDir, statePath, '', {
      K_RELEASE_TEST_INSPECT_FAIL_MESSAGE: `failed to resolve reference "${caRef}": 401 Unauthorized`,
    })
    result = runScript('k-ghcr-release.mjs', ['--check-absent', '--version', 'v1.280.2-k.1'], env)
    expectFail(result, '--check-absent rejects 401', 'cannot confirm pinned tag')
    check(
      JSON.stringify(readState(statePath).calls) ===
        JSON.stringify([`docker buildx imagetools inspect ${caRef}`]),
      '--check-absent 401 path must only inspect and fail',
    )
    pass('--check-absent performs exactly one real read-only inspect (wrapper/manifest/JSON pass; present/401 abort)')

    console.log(`[k-release-check] all ${checks} checks passed`)
  } finally {
    if (!stageFileExisted) rmSync(stageFile, { force: true })
    if (!stageDirExisted) rmSync(stageDir, { recursive: true, force: true })
    rmSync(workDir, { recursive: true, force: true })
  }
}

try {
  main()
} catch (error) {
  console.error(`[k-release-check] FAIL: ${error.message}`)
  process.exit(1)
}
