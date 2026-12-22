#!/usr/bin/env node
// Fake docker/git shim used only by k-release-check.mjs offline tests.
// Never touches a real Docker daemon, registry, or network.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'

const [role, ...args] = process.argv.slice(2)
const statePath = process.env.K_RELEASE_TEST_STATE || ''
if (!role || !statePath) {
  console.error('shim requires a role and K_RELEASE_TEST_STATE')
  process.exit(2)
}

let state = { images: {}, registry: {}, digests: [], calls: [] }
if (existsSync(statePath)) {
  state = JSON.parse(readFileSync(statePath, 'utf8'))
}
state.calls ??= []
state.images ??= {}
state.registry ??= {}
state.digests ??= []
state.calls.push(`${role} ${args.join(' ')}`)
const sensitiveEnv = [
  'DOCKER_AUTH_CONFIG',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITHUB_PAT',
  'CR_PAT',
  'GHCR_TOKEN',
  'REGISTRY_TOKEN',
  'DOCKER_PASSWORD',
  'DOCKER_TOKEN',
]
const leaked = sensitiveEnv.filter((key) => process.env[key] !== undefined)
if (leaked.length > 0) {
  state.envLeaks = [...new Set([...(state.envLeaks ?? []), ...leaked])]
}

function save() {
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}
function done(code = 0, stdout = '', stderr = '') {
  save()
  if (stdout) process.stdout.write(stdout)
  if (stderr) process.stderr.write(stderr)
  process.exit(code)
}
function sha256(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}
function argAfter(flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

if (role === 'git') {
  if (args.includes('ls-remote')) {
    if (process.env.K_RELEASE_TEST_REMOTE_FAIL === '1') {
      done(1, '', 'fatal: simulated remote tag lookup failure\n')
    }
    const remoteTags = (process.env.K_RELEASE_TEST_REMOTE_TAGS || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    done(
      0,
      remoteTags
        .map((tag) => `${'0'.repeat(40)}\trefs/tags/${tag}\n`)
        .join(''),
    )
  }
  if (args.includes('rev-parse') && args.includes('HEAD')) {
    done(0, `${process.env.K_RELEASE_TEST_REVISION || 'a'.repeat(40)}\n`)
  }
  const tags = (process.env.K_RELEASE_TEST_TAGS || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  done(0, tags.length ? `${tags.join('\n')}\n` : '')
}

if (role !== 'docker') done(2, '', `unknown shim role: ${role}\n`)

const [cmd, sub] = args
if (cmd === 'buildx' && sub === 'build') {
  const tag = argAfter('-t')
  const iidfile = argAfter('--iidfile')
  if (!tag || !iidfile) done(1, '', 'fake build: missing -t or --iidfile\n')
  const id = sha256(`fake-image:${tag}`)
  state.images[tag] = id
  writeFileSync(iidfile, `${id}\n`)
  done(0, `[fake-docker] built ${tag}\n`)
}
if (cmd === 'image' && sub === 'inspect') {
  const ref = args[args.length - 1]
  const id = state.images[ref]
  if (!id) done(1, '', `Error: No such image: ${ref}\n`)
  done(0, `${id}\n`)
}
if (cmd === 'run') {
  done(0, `fake-container-${Date.now()}\n`)
}
if (cmd === 'inspect') {
  const format = argAfter('--format') || ''
  if (format.includes('Health')) done(0, 'healthy\n')
  if (format.includes('State.Status')) done(0, 'running\n')
  done(0, 'running\n')
}
if (cmd === 'restart' || cmd === 'logs' || cmd === 'rm') {
  done(0)
}
if (cmd === 'exec') {
  if (args.some((arg) => arg.includes('k-container-check.mjs'))) {
    done(0, '[fake-docker] container check passed\n')
  }
  if (args.includes('wget') || args.some((arg) => arg.includes('wget'))) {
    done(0, '{"ok":true}\n')
  }
  done(0)
}
if (cmd === 'tag') {
  const [, source, target] = args
  if (!state.images[source]) done(1, '', `Error: No such image: ${source}\n`)
  state.images[target] = state.images[source]
  done(0)
}
if (cmd === 'push') {
  const ref = args[1]
  const imageId = state.images[ref]
  if (!imageId) done(1, '', `Error: No such image: ${ref}\n`)
  const digest =
    ref.endsWith(':edge') && process.env.K_RELEASE_TEST_REWRITE_EDGE === '1'
      ? sha256(`fake-manifest-rewritten-edge:${imageId}`)
      : sha256(`fake-manifest:${imageId}`)
  state.registry[ref] = digest
  if (!state.digests.includes(digest)) state.digests.push(digest)
  done(0, `${ref}: digest: ${digest} size: 1\n`)
}
if (cmd === 'buildx' && sub === 'imagetools' && args[2] === 'inspect') {
  const ref = args[3] || ''
  state.inspectCounts ??= {}
  state.inspectCounts[ref] = (state.inspectCounts[ref] || 0) + 1
  if (process.env.K_RELEASE_TEST_INSPECT_FAIL_MESSAGE) {
    done(
      Number(process.env.K_RELEASE_TEST_INSPECT_FAIL_CODE || 1),
      process.env.K_RELEASE_TEST_INSPECT_FAIL_STDOUT || '',
      process.env.K_RELEASE_TEST_INSPECT_FAIL_MESSAGE,
    )
  }
  if (ref.includes('@')) {
    const digest = ref.split('@')[1]
    if (!state.digests.includes(digest)) {
      done(1, '', `ERROR: ${ref}: not found\n`)
    }
    done(0, `Name: ${ref}\nDigest: ${digest}\n`)
  }
  const appearAt = Number(process.env.K_RELEASE_TEST_TAG_APPEARS_AT_INSPECT || 0)
  if (appearAt > 0 && state.inspectCounts[ref] === appearAt && !state.registry[ref]) {
    state.registry[ref] = `sha256:${'e'.repeat(64)}`
  }
  const digest = state.registry[ref]
  if (!digest) {
    const format = process.env.K_RELEASE_TEST_ABSENT_FORMAT || 'not-found'
    if (format === 'manifest-unknown') {
      done(1, '', `ERROR: ${ref}: manifest unknown\n`)
    } else if (format === 'buildkit-wrapper') {
      done(1, '', `ERROR: failed to resolve reference "${ref}": ${ref}: not found\n`)
    } else if (format === 'buildkit-wrapper-manifest') {
      done(1, '', `ERROR: failed to resolve reference "${ref}": ${ref}: manifest unknown\n`)
    } else if (format === 'code') {
      done(
        1,
        '',
        `{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown"}]}\n`,
      )
    } else {
      done(1, '', `ERROR: ${ref}: not found\n`)
    }
  }
  done(0, `Name: ${ref}\nDigest: ${digest}\n`)
}
if (cmd === 'buildx' && sub === 'imagetools' && args[2] === 'create') {
  const target = argAfter('--tag')
  const source = args[args.length - 1]
  const digest = source.includes('@') ? source.split('@')[1] : ''
  if (!target || !digest || !state.digests.includes(digest)) {
    done(1, '', `ERROR: ${source}: not found\n`)
  }
  const storedDigest =
    process.env.K_RELEASE_TEST_REWRITE_CREATE || digest
  state.registry[target] = storedDigest
  done(0, `[fake-docker] created ${target} -> ${storedDigest}\n`)
}

done(1, '', `fake-docker: unsupported command: ${args.join(' ')}\n`)
