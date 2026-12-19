#!/usr/bin/env node
// Obtain and verify the locked concord-k linux/amd64 artifact.
//
// Two modes:
//   host staging:  --out <dir>          (downloads via authenticated gh api +
//                                        unzip, or accepts local --archive;
//                                        writes ONLY the verified tar.gz)
//   build runtime: --runtime-dir <dir>  (requires --archive; verifies the
//                                        tar.gz inside Docker build and writes
//                                        only concord + libconcord_tsnet.so)
//
// Download is a best-effort public-read attempt using only the GitHub Actions
// built-in token supplied to this step as GH_TOKEN (permissions actions:read
// and contents:read). The token is scoped to this workflow repository and may
// not be authorized to read kyndexx/concord-k; no PAT or new credential is
// added. If the API read is denied, or the temporary artifact has expired
// (GitHub Actions artifacts can be removed after 14 days), the script fails
// explicitly and the same-SHA256 local tar.gz can be supplied offline:
//
//   CONCORD_K_ARCHIVE=/path/to/concord-k-linux-amd64.tar.gz \
//     node apps/server/scripts/k-stage-concord.mjs --out .cache/concord-k
//
// The API source is fixed to github.com/kyndexx/concord-k and the numeric
// artifact ID locked in concord-k.lock. The token is passed only via the child
// environment, never printed or forwarded; gh handles GitHub's cross-origin
// artifact redirect without carrying Authorization to the signed download
// host. Never resolves "latest".

import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'

const EXPECTED_REPOSITORY = 'kyndexx/concord-k'
const EXPECTED_ARCHIVE = 'concord-k-linux-amd64.tar.gz'
const EXPECTED_TARGET = 'x86_64-unknown-linux-gnu'
const REQUIRED_FILES = ['concord', 'libconcord_tsnet.so', 'dist.json', 'source.txt']
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_TAR_BYTES = 1024 * 1024 * 1024
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_LOCK = resolve(SCRIPT_DIR, '..', 'concord-k.lock')

let logPrefix = '[k-concord]'

export function setLogPrefix(prefix) {
  logPrefix = prefix
}

export function fail(message) {
  console.error(`${logPrefix} ${message}`)
  process.exit(1)
}

function usage() {
  return [
    'usage: node apps/server/scripts/k-stage-concord.mjs [options]',
    '  --lock <path>         lock file (default: apps/server/concord-k.lock)',
    '  --out <dir>           write the verified tar.gz into build context',
    '  --runtime-dir <dir>   extract verified runtime files (needs --archive)',
    '  --archive <path>      local concord-k-linux-amd64.tar.gz (offline rebuild)',
    '  --help                show this help',
    '',
    'Offline rebuild when CI artifact download is unavailable or expired (14 days):',
    '  CONCORD_K_ARCHIVE=/path/to/concord-k-linux-amd64.tar.gz \\',
    '    node apps/server/scripts/k-stage-concord.mjs --lock apps/server/concord-k.lock --out .cache/concord-k',
    'The local file must match the sha256 pinned in concord-k.lock.',
  ].join('\n')
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    }
    if (
      arg === '--lock' ||
      arg === '--out' ||
      arg === '--runtime-dir' ||
      arg === '--archive'
    ) {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) fail(`${arg} requires a value`)
      args[arg.slice(2)] = value
      i += 1
      continue
    }
    fail(`unknown argument: ${arg}\n${usage()}`)
  }
  return args
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function loadLock(lockPath) {
  let raw
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (error) {
    fail(`cannot read lock file ${lockPath}: ${error.message}`)
  }
  let lock
  try {
    lock = JSON.parse(raw)
  } catch (error) {
    fail(`${lockPath}: invalid JSON (${error.message})`)
  }
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) {
    fail(`${lockPath}: lock must be a JSON object`)
  }
  if (lock.schema !== 1) fail(`${lockPath}: schema must be 1`)
  if (lock.repository !== EXPECTED_REPOSITORY) {
    fail(`${lockPath}: repository must be ${EXPECTED_REPOSITORY}`)
  }
  if (typeof lock.commit !== 'string' || !/^[0-9a-f]{40}$/.test(lock.commit)) {
    fail(`${lockPath}: commit must be a 40-char lowercase hex SHA`)
  }
  if (lock.target !== EXPECTED_TARGET) {
    fail(`${lockPath}: target must be ${EXPECTED_TARGET}`)
  }
  if (
    lock.artifact_name !== undefined &&
    (typeof lock.artifact_name !== 'string' ||
      !/^[A-Za-z0-9._-]+$/.test(lock.artifact_name))
  ) {
    fail(`${lockPath}: artifact_name must be a simple artifact name when present`)
  }
  if (lock.archive !== EXPECTED_ARCHIVE) {
    fail(`${lockPath}: archive must be ${EXPECTED_ARCHIVE}`)
  }
  if (!Number.isSafeInteger(lock.artifact_id) || lock.artifact_id <= 0) {
    fail(
      `${lockPath}: artifact_id is missing or invalid; fill the locked GitHub Actions artifact ID (refusing to resolve latest)`,
    )
  }
  if (typeof lock.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(lock.sha256)) {
    fail(
      `${lockPath}: sha256 is missing or invalid; fill the locked ${EXPECTED_ARCHIVE} SHA256`,
    )
  }
  lock.sha256 = lock.sha256.toLowerCase()
  return lock
}

export function verifyArchiveDigest(buffer, lock) {
  if (buffer.length === 0) fail('concord-k archive is empty')
  if (buffer.length > MAX_ARCHIVE_BYTES) {
    fail(`concord-k archive exceeds ${MAX_ARCHIVE_BYTES} bytes`)
  }
  const actual = sha256(buffer)
  if (actual !== lock.sha256) {
    fail(
      `archive SHA256 mismatch: expected ${lock.sha256}, got ${actual}; refusing unverified input`,
    )
  }
}

function redact(text, token) {
  const value = String(text ?? '')
  return token ? value.split(token).join('[redacted]') : value
}

function downloadArchive(lock, token, tempDir) {
  const ghEnv = {
    ...process.env,
    GH_TOKEN: token,
    GH_HOST: 'github.com',
    GH_CONFIG_DIR: join(tempDir, 'gh-config'),
    NO_COLOR: '1',
    GH_PROMPT_DISABLED: '1',
  }
  // Fixed API origin/host (github.com -> api.github.com) and fixed repository.
  // The endpoint uses the numeric artifact ID; no "latest" or user-supplied URL.
  const endpoint = `/repos/${EXPECTED_REPOSITORY}/actions/artifacts/${lock.artifact_id}/zip`
  console.log(
    `[k-concord] downloading locked artifact ${EXPECTED_REPOSITORY}#${lock.artifact_id} via gh api`,
  )
  const gh = spawnSync(
    'gh',
    [
      'api',
      '--method',
      'GET',
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      'X-GitHub-Api-Version: 2022-11-28',
      endpoint,
    ],
    {
      env: ghEnv,
      encoding: null,
      maxBuffer: MAX_ARCHIVE_BYTES,
      timeout: 180_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  if (gh.error) {
    fail(
      `cannot run gh CLI: ${redact(gh.error.message, token)}; install gh or pass --archive/CONCORD_K_ARCHIVE for an offline rebuild`,
    )
  }
  if (gh.status !== 0) {
    const stderr = redact(gh.stderr?.toString('utf8') ?? '', token).trim()
    const hint =
      '; github.token is scoped to this workflow repository and may not be authorized to read the public kyndexx/concord-k artifact, or the temporary artifact may have expired (14-day retention). Do not add a PAT or new credential: obtain concord-k-linux-amd64.tar.gz with the SHA256 pinned in concord-k.lock locally and rerun with --archive <path> or CONCORD_K_ARCHIVE=<path>'
    fail(
      `gh api artifact download failed (exit ${gh.status})${hint}${stderr ? `: ${stderr.slice(0, 500)}` : ''}`,
    )
  }
  const zip = gh.stdout
  if (!zip || zip.length === 0) fail('gh api returned an empty artifact archive')
  if (zip.length > MAX_ARCHIVE_BYTES) {
    fail(`downloaded artifact archive exceeds ${MAX_ARCHIVE_BYTES} bytes`)
  }
  const zipPath = join(tempDir, 'artifact.zip')
  writeFileSync(zipPath, zip)

  const listed = spawnSync('unzip', ['-Z1', zipPath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (listed.error || listed.status !== 0) {
    const detail = listed.error
      ? listed.error.message
      : redact(listed.stderr ?? '', token).trim()
    fail(`cannot list artifact ZIP with unzip: ${detail}`)
  }
  const entries = listed.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const matches = entries.filter(
    (entry) =>
      !entry.endsWith('/') &&
      entry.split('/').pop() === lock.archive,
  )
  if (matches.length !== 1) {
    fail(
      `artifact ZIP must contain exactly one ${lock.archive}, found ${matches.length}`,
    )
  }
  const extracted = spawnSync('unzip', ['-p', zipPath, matches[0]], {
    encoding: null,
    maxBuffer: MAX_ARCHIVE_BYTES,
    timeout: 180_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (extracted.error || extracted.status !== 0) {
    const detail = extracted.error
      ? extracted.error.message
      : redact(extracted.stderr?.toString('utf8') ?? '', token).trim()
    fail(`cannot extract ${lock.archive} from artifact ZIP: ${detail}`)
  }
  if (!extracted.stdout || extracted.stdout.length === 0) {
    fail(`extracted ${lock.archive} is empty`)
  }
  return extracted.stdout
}

function readLocalArchive(lock, localArchive) {
  const archivePath = resolve(localArchive)
  let buffer
  try {
    buffer = readFileSync(archivePath)
  } catch (error) {
    fail(`cannot read local archive ${archivePath}: ${error.message}`)
  }
  console.log(`[k-concord] using local archive ${archivePath}`)
  return buffer
}

function readCString(buffer, start, length) {
  let end = start
  const limit = start + length
  while (end < limit && buffer[end] !== 0) end += 1
  return buffer.toString('utf8', start, end)
}

function parseTarNumber(field) {
  const text = field
    .toString('ascii')
    .replace(/\0/g, ' ')
    .trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) {
    fail(`invalid tar numeric field: ${JSON.stringify(text)}`)
  }
  const value = Number.parseInt(text, 8)
  if (!Number.isSafeInteger(value) || value < 0) {
    fail('tar numeric field out of range')
  }
  return value
}

function parsePax(data) {
  const values = {}
  let offset = 0
  while (offset < data.length) {
    let space = offset
    while (space < data.length && data[space] !== 0x20) space += 1
    if (space >= data.length) fail('malformed PAX header')
    const length = Number(data.toString('ascii', offset, space))
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      offset + length > data.length
    ) {
      fail('malformed PAX record length')
    }
    let record = data.toString('utf8', space + 1, offset + length)
    if (record.endsWith('\n')) record = record.slice(0, -1)
    const eq = record.indexOf('=')
    if (eq > 0) values[record.slice(0, eq)] = record.slice(eq + 1)
    offset += length
  }
  return values
}

function verifyTarChecksum(header) {
  const stored = parseTarNumber(header.subarray(148, 156))
  let sum = 0
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]
  }
  if (sum !== stored) fail('tar header checksum mismatch')
}

export function extractTarGz(archive) {
  let tar
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_TAR_BYTES })
  } catch (error) {
    fail(`concord-k archive is not a valid gzip tar: ${error.message}`)
  }
  if (tar.length > MAX_TAR_BYTES) fail('uncompressed tar exceeds size limit')

  const files = new Map()
  let offset = 0
  let paxPath = null
  let paxSize = null
  let gnuLongName = null

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    verifyTarChecksum(header)

    const typeByte = header[156]
    const type =
      typeByte === 0 || typeByte === 0x30
        ? '0'
        : String.fromCharCode(typeByte)
    const headerSize = parseTarNumber(header.subarray(124, 136))
    let name = readCString(header, 0, 100)
    if (header.toString('ascii', 257, 262) === 'ustar') {
      const prefix = readCString(header, 345, 155)
      if (prefix) name = `${prefix}/${name}`
    }

    const meta = type === 'x' || type === 'g' || type === 'L'
    const size = meta ? headerSize : (paxSize ?? headerSize)
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    if (dataEnd > tar.length) fail(`truncated tar entry ${name}`)
    const paddedEnd = dataStart + Math.ceil(size / 512) * 512
    if (paddedEnd > tar.length) fail(`truncated tar padding after ${name}`)
    const data = tar.subarray(dataStart, dataEnd)
    offset = paddedEnd

    if (type === 'g') continue
    if (type === 'x') {
      const pax = parsePax(data)
      if (pax.path !== undefined) paxPath = pax.path
      if (pax.size !== undefined) {
        const parsed = Number(pax.size)
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          fail('invalid PAX size')
        }
        paxSize = parsed
      }
      continue
    }
    if (type === 'L') {
      gnuLongName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }

    if (paxPath !== null) {
      name = paxPath
      paxPath = null
    } else if (gnuLongName !== null) {
      name = gnuLongName
      gnuLongName = null
    }
    paxSize = null

    if (type === '5' && (name === '.' || name === './')) continue
    if (type !== '0') {
      fail(
        `unexpected tar entry type '${type}' for ${name}; expected flat regular files only`,
      )
    }
    const flatName = name.startsWith('./') ? name.slice(2) : name
    if (!REQUIRED_FILES.includes(flatName)) {
      fail(`unexpected tar entry: ${name}`)
    }
    if (files.has(flatName)) fail(`duplicate tar entry: ${name}`)
    files.set(flatName, Buffer.from(data))
  }

  for (const required of REQUIRED_FILES) {
    if (!files.has(required)) fail(`archive is missing flat file ${required}`)
  }
  return files
}

function assertLinuxAmd64Elf(name, buffer) {
  if (
    buffer.length < 64 ||
    buffer[0] !== 0x7f ||
    buffer[1] !== 0x45 ||
    buffer[2] !== 0x4c ||
    buffer[3] !== 0x46
  ) {
    fail(`${name} is not an ELF binary`)
  }
  if (buffer[4] !== 2) fail(`${name} is not a 64-bit ELF binary`)
  if (buffer[5] !== 1) fail(`${name} is not little-endian`)
  const machine = buffer.readUInt16LE(18)
  if (machine !== 62) {
    fail(`${name} is not x86_64 (ELF e_machine=${machine})`)
  }
}

export function verifyContents(files, lock) {
  const concord = files.get('concord')
  const tsnet = files.get('libconcord_tsnet.so')
  assertLinuxAmd64Elf('concord', concord)
  assertLinuxAmd64Elf('libconcord_tsnet.so', tsnet)

  const source = files.get('source.txt').toString('utf8').trim()
  if (source.toLowerCase() !== lock.commit) {
    fail(
      `source.txt commit mismatch: expected ${lock.commit}, got ${JSON.stringify(source)}`,
    )
  }

  let dist
  try {
    dist = JSON.parse(files.get('dist.json').toString('utf8'))
  } catch (error) {
    fail(`dist.json is not valid JSON: ${error.message}`)
  }
  if (!dist || typeof dist !== 'object' || Array.isArray(dist)) {
    fail('dist.json must be a JSON object')
  }
  if (dist.schema !== 1) fail('dist.json schema must be 1')
  if (dist.target !== lock.target) {
    fail(`dist.json target mismatch: expected ${lock.target}, got ${dist.target}`)
  }
  if (typeof dist.version !== 'string' || dist.version.trim() === '') {
    fail('dist.json version is missing')
  }
  if (
    !dist.core ||
    dist.core.file !== 'concord' ||
    typeof dist.core.sha256 !== 'string'
  ) {
    fail('dist.json core entry is invalid')
  }
  if (dist.core.sha256.toLowerCase() !== sha256(concord)) {
    fail('dist.json concord SHA256 does not match the binary')
  }
  if (
    !dist.tsnet ||
    dist.tsnet.file !== 'libconcord_tsnet.so' ||
    typeof dist.tsnet.sha256 !== 'string' ||
    dist.tsnet.pinned !== true
  ) {
    fail('dist.json tsnet entry is invalid or not pinned')
  }
  if (dist.tsnet.sha256.toLowerCase() !== sha256(tsnet)) {
    fail('dist.json libconcord_tsnet.so SHA256 does not match the library')
  }
  return dist
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.out && args['runtime-dir']) {
    fail('--out and --runtime-dir are mutually exclusive')
  }
  const lock = loadLock(resolve(args.lock ?? DEFAULT_LOCK))
  const runtimeDir = args['runtime-dir']
    ? resolve(args['runtime-dir'])
    : null
  const outDir = runtimeDir
    ? null
    : resolve(args.out ?? '.cache/concord-k')
  const localArchive = args.archive || process.env.CONCORD_K_ARCHIVE || ''

  if (runtimeDir && !localArchive) {
    fail(
      '--runtime-dir requires --archive: Docker build must verify the staged tar.gz itself',
    )
  }

  let archive
  let tempDir
  try {
    if (localArchive) {
      archive = readLocalArchive(lock, localArchive)
    } else {
      const token = (process.env.GH_TOKEN || '').trim()
      if (!token) {
        fail(
          'artifact download requires GH_TOKEN (GitHub Actions built-in github.token, passed only to the download step; may not be authorized cross-repo) or the same-SHA256 local file via --archive/CONCORD_K_ARCHIVE for an offline rebuild',
        )
      }
      tempDir = mkdtempSync(join(tmpdir(), 'concord-k-download-'))
      archive = downloadArchive(lock, token, tempDir)
    }
    verifyArchiveDigest(archive, lock)
    console.log(
      `[k-concord] verified ${lock.archive} sha256 ${lock.sha256}`,
    )
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }

  const files = extractTarGz(archive)
  const dist = verifyContents(files, lock)

  if (runtimeDir) {
    rmSync(runtimeDir, { recursive: true, force: true })
    mkdirSync(runtimeDir, { recursive: true })
    const stagedConcord = join(runtimeDir, 'concord')
    const stagedTsnet = join(runtimeDir, 'libconcord_tsnet.so')
    writeFileSync(stagedConcord, files.get('concord'), { mode: 0o755 })
    writeFileSync(stagedTsnet, files.get('libconcord_tsnet.so'), {
      mode: 0o644,
    })
    if (!existsSync(stagedConcord) || !existsSync(stagedTsnet)) {
      fail('failed to extract Concord K runtime files')
    }
    chmodSync(stagedConcord, 0o755)
    chmodSync(stagedTsnet, 0o644)
    console.log(
      `[k-concord] extracted Concord K ${dist.version} (${lock.target}) commit ${lock.commit} -> ${runtimeDir}`,
    )
    return
  }

  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(outDir, { recursive: true })
  const dest = join(outDir, lock.archive)
  writeFileSync(dest, archive)
  console.log(
    `[k-concord] staged verified archive ${lock.archive} commit ${lock.commit} -> ${dest}`,
  )
}

const invokedPath = resolve(process.argv[1] ?? '')
const selfPath = resolve(fileURLToPath(import.meta.url))
if (
  invokedPath === selfPath ||
  (process.platform === 'win32' &&
    invokedPath.toLowerCase() === selfPath.toLowerCase())
) {
  main()
}
