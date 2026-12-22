#!/usr/bin/env node
// Long-term kernel source: the pinned concord-k GitHub Release asset.
//
// Default is a read-only dry-run plan. Verification is offline via --archive;
// --fetch explicitly downloads the fixed public Release URL with no credentials
// (never reads tokens, never resolves "latest", never uses a user-supplied URL).
// Exit 44 means only "pinned Release asset unpublished (HTTP 404)"; any other
// download/verification failure exits non-zero and must not be treated as missing.
// --out writes the verified tar.gz into the Docker build context. The existing
// Actions artifact lock (apps/server/concord-k.lock) stays authoritative for
// k-stage-concord.mjs and the Dockerfile; this script cross-checks that lock.

import {
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  extractTarGz,
  fail,
  loadLock,
  setLogPrefix,
  sha256,
  verifyArchiveDigest,
  verifyContents,
} from './k-stage-concord.mjs'

setLogPrefix('[k-release]')

const RELEASE = Object.freeze({
  repository: 'kyndexx/concord-k',
  tag: 'v0.1.0-k.1',
  asset: 'concord-k-linux-amd64.tar.gz',
  commit: 'b704f9ba917578bf429601801a28fc9954a07858',
  sha256: '73a3d76b7015ca2aef0e9284d7479ce84ed3b391bb5769df3f87cfd66c16a3d2',
  target: 'x86_64-unknown-linux-gnu',
  version: '0.1.0',
})
const RELEASE_URL = `https://github.com/${RELEASE.repository}/releases/download/${RELEASE.tag}/${RELEASE.asset}`

const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
// Exit code reserved for a pinned Release asset that is not published yet
// (HTTP 404 at the fixed GitHub URL). Callers may fall back to the locked
// Actions artifact only for this code; every other failure is hard.
const RELEASE_NOT_PUBLISHED_EXIT = 44
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_LOCK = resolve(SCRIPT_DIR, '..', 'concord-k.lock')

function usage() {
  return [
    'usage: node apps/server/scripts/k-release-source.mjs [options]',
    '  --archive <path>   verify a local tar.gz against the pinned Release asset',
    '  --fetch            download the pinned public Release asset (no credentials)',
    '  --out <dir>        write the verified tar.gz into the build context',
    '  --dry-run          plan/verify without writing (default without --out)',
    '  --help             show this help',
    '',
    'Offline drill:',
    '  node apps/server/scripts/k-release-source.mjs --archive .cache/concord-k/concord-k-linux-amd64.tar.gz',
    'Stage for Docker:',
    '  node apps/server/scripts/k-release-source.mjs --fetch --out .cache/concord-k',
    'Pinned source:',
    `  ${RELEASE_URL}`,
  ].join('\n')
}

function parseArgs(argv) {
  const args = { fetch: false, dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    }
    if (arg === '--fetch') {
      args.fetch = true
      continue
    }
    if (arg === '--dry-run') {
      args.dryRun = true
      continue
    }
    if (arg === '--archive' || arg === '--out') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) fail(`${arg} requires a value`)
      args[arg.slice(2)] = value
      i += 1
      continue
    }
    fail(`unknown argument: ${arg}\n${usage()}`)
  }
  if (args.archive && args.fetch) fail('--archive and --fetch are mutually exclusive')
  if (args.dryRun && args.out) fail('--dry-run cannot be combined with --out')
  if (args.out && !args.archive && !args.fetch) {
    fail('--out requires --archive or --fetch')
  }
  return args
}

function checkLockAlignment() {
  const lock = loadLock(DEFAULT_LOCK)
  const expected = {
    repository: RELEASE.repository,
    commit: RELEASE.commit,
    target: RELEASE.target,
    archive: RELEASE.asset,
    sha256: RELEASE.sha256,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (lock[field] !== value) {
      fail(
        `pinned Release ${field}=${value} does not match concord-k.lock ${field}=${lock[field]}; update the Release pin with the lock`,
      )
    }
  }
  return lock
}

function verifyReleaseArchive(buffer) {
  const view = {
    commit: RELEASE.commit,
    target: RELEASE.target,
    sha256: RELEASE.sha256,
  }
  verifyArchiveDigest(buffer, view)
  const files = extractTarGz(buffer)
  const dist = verifyContents(files, view)
  if (dist.version !== RELEASE.version) {
    fail(
      `dist.json version mismatch: expected ${RELEASE.version}, got ${dist.version}`,
    )
  }
  return dist
}

function readLocalArchive(path) {
  const archivePath = resolve(path)
  try {
    return readFileSync(archivePath)
  } catch (error) {
    fail(`cannot read local archive ${archivePath}: ${error.message}`)
  }
}

async function readLimitedBody(response, url) {
  if (!response.body) fail(`empty response body from ${url}`)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_ARCHIVE_BYTES) {
        fail(`Release asset exceeds ${MAX_ARCHIVE_BYTES} bytes`)
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total)
}

async function fetchReleaseArchive() {
  console.log(`[k-release] fetching pinned public Release asset ${RELEASE_URL}`)
  let response
  try {
    response = await fetch(RELEASE_URL, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        accept: 'application/octet-stream',
        'user-agent': 'metacubexd-k-release-source',
      },
      signal: AbortSignal.timeout(180_000),
    })
  } catch (error) {
    fail(`Release download failed: ${error.message}`)
  }
  let finalUrl
  try {
    finalUrl = new URL(response.url)
  } catch {
    fail(`Release download returned an invalid URL: ${response.url}`)
  }
  if (response.status === 404) {
    const requested = new URL(RELEASE_URL)
    if (
      finalUrl.protocol === 'https:' &&
      finalUrl.hostname === 'github.com' &&
      finalUrl.pathname === requested.pathname
    ) {
      console.error(
        `[k-release] pinned Release asset not published (HTTP 404): ${RELEASE_URL}`,
      )
      process.exit(RELEASE_NOT_PUBLISHED_EXIT)
    }
    fail(`Release download returned HTTP 404 from an unexpected URL: ${finalUrl.href}`)
  }
  if (!response.ok) {
    fail(`Release download returned HTTP ${response.status} for ${RELEASE_URL}`)
  }
  if (
    finalUrl.protocol !== 'https:' ||
    (finalUrl.hostname !== 'github.com' &&
      !finalUrl.hostname.endsWith('.githubusercontent.com'))
  ) {
    fail(`Release download redirected to an untrusted host: ${finalUrl.hostname}`)
  }
  const buffer = await readLimitedBody(response, finalUrl.href)
  if (buffer.length === 0) fail('Release asset is empty')
  return buffer
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const lock = checkLockAlignment()

  if (!args.archive && !args.fetch) {
    console.log('[k-release] dry-run plan (no network, no writes)')
    console.log(`  source: ${RELEASE_URL}`)
    console.log(`  commit: ${RELEASE.commit}`)
    console.log(`  sha256: ${RELEASE.sha256}`)
    console.log(`  dist version: ${RELEASE.version} target: ${RELEASE.target}`)
    console.log(
      `  lock: apps/server/concord-k.lock matches pinned commit/SHA256 (artifact ${lock.artifact_id})`,
    )
    console.log(
      '  next: --archive <path> for offline verify, or --fetch --out .cache/concord-k to stage',
    )
    return
  }

  const archive = args.archive
    ? readLocalArchive(args.archive)
    : await fetchReleaseArchive()
  const dist = verifyReleaseArchive(archive)
  console.log(
    `[k-release] verified ${RELEASE.tag} ${RELEASE.asset} sha256=${sha256(archive)} version=${dist.version} commit=${RELEASE.commit}`,
  )

  if (args.out) {
    const outDir = resolve(args.out)
    rmSync(outDir, { recursive: true, force: true })
    mkdirSync(outDir, { recursive: true })
    const dest = join(outDir, RELEASE.asset)
    writeFileSync(dest, archive)
    console.log(`[k-release] staged verified archive -> ${dest}`)
  } else {
    console.log('[k-release] verify-only (no files written)')
  }
}

await main()
