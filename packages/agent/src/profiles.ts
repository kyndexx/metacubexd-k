import type { ConfigObject } from '@metacubexd/config-editor'
import type { ScriptRunner } from './script'
import type { ProfileMeta, ProfileStore } from './types'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  applyPatch,
  diffDocument,
  openDocument,
  replaceDocumentData,
} from '@metacubexd/config-editor'
import { parse, stringify } from 'yaml'
import {
  bindLifecycleLock,
  createLifecycleLock,
  errorMessage,
} from './lifecycle'
import {
  ConfigPatchConflictError,
  isPlainObject,
  mergeConfigs,
  parseVisualPatch,
  visualOverlayName,
  visualPatchContent,
} from './merge'

export interface ProfileStoreOptions {
  dir: string
  activeConfigPath: string
  fetch?: typeof fetch
  // Bounds subscription import/refresh network I/O; default 30_000.
  subscriptionTimeoutMs?: number
  idGen?: () => string
  // Runs enabled 'script' profiles during setActive. Injected so tests use a
  // fake (no real worker). Absent runner => script profiles are skipped.
  scriptRunner?: ScriptRunner
  // Explicit server transaction-lock path (Concord server). Default false
  // preserves the desktop/mihomo write-queue-only ordering.
  lifecycleLock?: boolean
}

interface StateFile {
  activeId?: string
}

// Stores for the same directory share a write queue. Atomic rename protects a
// single file, but an index read/modify/write must also be one transaction.
const writes = new Map<string, Promise<void>>()

function withProfileWrite<T>(
  dir: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = resolve(dir)
  const result = (writes.get(key) ?? Promise.resolve()).then(action)
  const settled = result.then(
    () => {},
    () => {},
  )
  writes.set(key, settled)
  void settled.then(() => {
    if (writes.get(key) === settled) writes.delete(key)
  })
  return result
}

/** Known HTTP failure returned by a Remote Profile provider. */
export class SubscriptionFetchError extends Error {
  constructor(readonly upstreamStatus: number) {
    super(`subscription provider returned HTTP ${upstreamStatus}`)
    this.name = 'SubscriptionFetchError'
  }
}

export class ProfileNotFoundError extends Error {
  constructor(readonly profileId: string) {
    super(`profile not found: ${profileId}`)
    this.name = 'ProfileNotFoundError'
  }
}

export class ProfileInvalidOperationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProfileInvalidOperationError'
  }
}

export class ProfileCandidateConflictError extends Error {
  constructor() {
    super('profile changed during validation')
    this.name = 'ProfileCandidateConflictError'
  }
}

const PRIVATE_FILE_MODE = 0o600
const PRIVATE_DIR_MODE = 0o700

function restrictModeEnabled(): boolean {
  return process.platform !== 'win32'
}

async function readOptionalText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

function combineErrors(primary: unknown, rollback: unknown): Error {
  return new Error(
    `${errorMessage(primary)}; rollback failed: ${errorMessage(rollback)}`,
  )
}

interface RollbackSnapshot {
  profileContent?: string
  overlayId?: string
  overlayContent?: string
  indexContent?: string
  stateContent?: string
  activeConfigContent?: string
  backupContent?: string
}

interface ActiveSnapshot {
  stateContent?: string
  activeConfigContent?: string
  backupContent?: string
}

function revisionOf(snapshot: RollbackSnapshot): string {
  const hash = createHash('sha256')
  for (const part of [
    snapshot.profileContent,
    snapshot.overlayId,
    snapshot.overlayContent,
    snapshot.indexContent,
  ]) {
    hash.update(part ?? '\u0000')
    hash.update('\u0000')
  }
  return hash.digest('hex')
}

export function findManagedOverlay(
  list: ProfileMeta[],
  baseId: string,
): ProfileMeta | undefined {
  return list.find(
    (meta) =>
      meta.type === 'merge' &&
      meta.managedBy === 'visual-editor' &&
      meta.baseProfileId === baseId,
  )
}

export function createProfileStore(opts: ProfileStoreOptions): ProfileStore {
  const { dir, activeConfigPath, scriptRunner } = opts
  const lifecycle = opts.lifecycleLock ? createLifecycleLock() : undefined
  const runExclusive = <T>(work: () => Promise<T>): Promise<T> =>
    lifecycle ? lifecycle.run(work) : work()
  const doFetch = opts.fetch ?? fetch
  const subscriptionTimeoutMs = opts.subscriptionTimeoutMs ?? 30_000
  const idGen = opts.idGen ?? (() => randomUUID())
  const indexPath = join(dir, 'index.json')
  const statePath = join(dir, 'state.json')
  const profilePath = (id: string) => join(dir, `${id}.yaml`)

  async function ensureDir(): Promise<void> {
    // Private profile storage. Do not touch an existing shared parent; only
    // this profile directory is restricted to its owner.
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
    if (restrictModeEnabled()) await chmod(dir, PRIVATE_DIR_MODE)
  }

  async function ensureActiveParent(): Promise<void> {
    // DATA_DIR may be an operator-managed/shared mount: create a missing
    // parent privately, but never chmod an already-existing parent directory.
    await mkdir(dirname(activeConfigPath), {
      recursive: true,
      mode: PRIVATE_DIR_MODE,
    })
  }

  async function atomicWrite(path: string, content: string): Promise<void> {
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, content, { mode: PRIVATE_FILE_MODE })
    try {
      if (restrictModeEnabled()) await chmod(temporary, PRIVATE_FILE_MODE)
      await rename(temporary, path)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async function restrictFile(path: string): Promise<void> {
    if (restrictModeEnabled()) await chmod(path, PRIVATE_FILE_MODE)
  }

  async function readIndex(): Promise<ProfileMeta[]> {
    if (!existsSync(indexPath)) return []
    return JSON.parse(await readFile(indexPath, 'utf8')) as ProfileMeta[]
  }

  async function writeIndex(list: ProfileMeta[]): Promise<void> {
    await ensureDir()
    await atomicWrite(indexPath, `${JSON.stringify(list, null, 2)}\n`)
  }

  async function readState(): Promise<StateFile> {
    if (!existsSync(statePath)) return {}
    return JSON.parse(await readFile(statePath, 'utf8')) as StateFile
  }

  async function writeState(s: StateFile): Promise<void> {
    await ensureDir()
    await atomicWrite(statePath, `${JSON.stringify(s, null, 2)}\n`)
  }

  async function readRawIndex(): Promise<{
    content?: string
    entries: ProfileMeta[]
  }> {
    const content = await readOptionalText(indexPath)
    if (content === undefined) return { entries: [] }
    return { content, entries: JSON.parse(content) as ProfileMeta[] }
  }

  async function restoreFile(
    path: string,
    content: string | undefined,
  ): Promise<void> {
    if (content === undefined) {
      await rm(path, { force: true })
      return
    }
    await ensureActiveParentUnless(path)
    await atomicWrite(path, content)
  }

  async function ensureActiveParentUnless(path: string): Promise<void> {
    if (path === activeConfigPath || path === `${activeConfigPath}.bak`) {
      await ensureActiveParent()
    }
  }

  async function captureActiveSnapshot(): Promise<ActiveSnapshot> {
    return {
      stateContent: await readOptionalText(statePath),
      activeConfigContent: await readOptionalText(activeConfigPath),
      backupContent: await readOptionalText(`${activeConfigPath}.bak`),
    }
  }

  async function restoreActiveSnapshot(
    snapshot: ActiveSnapshot,
  ): Promise<void> {
    const failures: string[] = []
    const attempt = async (step: () => Promise<void>) => {
      try {
        await step()
      } catch (error) {
        failures.push(errorMessage(error))
      }
    }
    await attempt(() =>
      restoreFile(activeConfigPath, snapshot.activeConfigContent),
    )
    const backup =
      snapshot.backupContent ??
      (snapshot.activeConfigContent !== undefined
        ? snapshot.activeConfigContent
        : undefined)
    await attempt(() => restoreFile(`${activeConfigPath}.bak`, backup))
    await attempt(() => restoreFile(statePath, snapshot.stateContent))
    if (failures.length > 0) throw new Error(failures.join('; '))
  }

  async function captureRollbackSnapshot(
    id: string,
  ): Promise<RollbackSnapshot> {
    const index = await readRawIndex()
    const overlay = findManagedOverlay(index.entries, id)
    return {
      profileContent: await readOptionalText(profilePath(id)),
      overlayId: overlay?.id,
      overlayContent: overlay
        ? await readOptionalText(profilePath(overlay.id))
        : undefined,
      indexContent: index.content,
      stateContent: await readOptionalText(statePath),
      activeConfigContent: await readOptionalText(activeConfigPath),
      backupContent: await readOptionalText(`${activeConfigPath}.bak`),
    }
  }

  async function restoreRollbackSnapshot(
    snapshot: RollbackSnapshot,
    id: string,
  ): Promise<void> {
    const failures: string[] = []
    const attempt = async (step: () => Promise<void>) => {
      try {
        await step()
      } catch (error) {
        failures.push(errorMessage(error))
      }
    }
    let currentOverlayId: string | undefined
    try {
      const current = await readRawIndex()
      currentOverlayId = findManagedOverlay(current.entries, id)?.id
    } catch (error) {
      failures.push(errorMessage(error))
    }
    if (currentOverlayId && currentOverlayId !== snapshot.overlayId) {
      const extraId = currentOverlayId
      await attempt(() => rm(profilePath(extraId), { force: true }))
    }
    await attempt(() =>
      restoreFile(profilePath(id), snapshot.profileContent),
    )
    if (snapshot.overlayId) {
      await attempt(() =>
        restoreFile(profilePath(snapshot.overlayId!), snapshot.overlayContent),
      )
    }
    await attempt(() => restoreFile(indexPath, snapshot.indexContent))
    await attempt(() => restoreFile(statePath, snapshot.stateContent))
    await attempt(() =>
      restoreFile(activeConfigPath, snapshot.activeConfigContent),
    )
    const backup =
      snapshot.backupContent ??
      (snapshot.activeConfigContent !== undefined
        ? snapshot.activeConfigContent
        : undefined)
    await attempt(() => restoreFile(`${activeConfigPath}.bak`, backup))
    if (failures.length > 0) throw new Error(failures.join('; '))
  }

  async function writeActive(id: string, content: string): Promise<void> {
    await ensureActiveParent()
    if (existsSync(activeConfigPath)) {
      await copyFile(activeConfigPath, `${activeConfigPath}.bak`)
      await restrictFile(`${activeConfigPath}.bak`)
    }
    await atomicWrite(activeConfigPath, content)
    await writeState({ activeId: id })
  }

  async function findMeta(id: string): Promise<ProfileMeta> {
    const meta = (await readIndex()).find((m) => m.id === id)
    if (!meta) throw new ProfileNotFoundError(id)
    return meta
  }

  function parseSubscriptionUserinfo(
    header: string | null,
  ): ProfileMeta['subscriptionInfo'] | undefined {
    if (!header) return undefined
    const out: Record<string, number> = {}
    for (const part of header.split(';')) {
      const [k, v] = part.split('=').map((s) => s.trim())
      if (k && v != null && !Number.isNaN(Number(v))) out[k] = Number(v)
    }
    if (!('upload' in out) && !('download' in out) && !('total' in out)) {
      return undefined
    }
    return {
      upload: out.upload ?? 0,
      download: out.download ?? 0,
      total: out.total ?? 0,
      expire: out.expire ?? 0,
    }
  }

  // Shared fetch+parse used by both importFromUrl (mints a new id) and
  // refresh (overwrites an existing id) so the two stay DRY.
  async function fetchSubscription(
    url: string,
    userAgent: string,
  ): Promise<{
    content: string
    subscriptionInfo: ProfileMeta['subscriptionInfo'] | undefined
  }> {
    const signal = AbortSignal.timeout(subscriptionTimeoutMs)
    try {
      const res = await doFetch(url, {
        headers: { 'User-Agent': userAgent },
        signal,
      })
      if (!res.ok) {
        // Keep the provider status without echoing a potentially credentialed
        // subscription URL into logs or API responses (#2138).
        throw new SubscriptionFetchError(res.status)
      }
      const content = await res.text()
      const subscriptionInfo = parseSubscriptionUserinfo(
        res.headers.get('subscription-userinfo'),
      )
      return { content, subscriptionInfo }
    } catch (err) {
      if (signal.aborted) {
        throw new Error(
          `subscription fetch timed out after ${subscriptionTimeoutMs}ms`,
        )
      }
      throw err
    }
  }

  // A refresh replaces a remote base, so its section edits are kept as visual
  // editor overrides: the base plus the patch in its managed overlay.
  async function editableRemote(id: string) {
    const list = await readIndex()
    const overlay = findManagedOverlay(list, id)
    const baseYaml = await readFile(profilePath(id), 'utf8')
    const stored = overlay
      ? parseVisualPatch(await readFile(profilePath(overlay.id), 'utf8'))
      : undefined
    const { document, conflicts } = stored
      ? applyPatch(baseYaml, stored)
      : { document: openDocument(baseYaml), conflicts: [] }
    return { overlay, baseYaml, document, conflicts }
  }

  async function computeSectionPlan(
    id: string,
    key: string,
    value: unknown,
  ): Promise<{ composedContent: string }> {
    const meta = await findMeta(id)
    if (meta.type === 'remote') {
      const { overlay, baseYaml, document, conflicts } =
        await editableRemote(id)
      if (conflicts.length) throw new ConfigPatchConflictError(conflicts)
      const data: ConfigObject = Object.fromEntries(
        Object.entries(document.data).filter(([name]) => name !== key),
      )
      if (value != null) {
        Object.defineProperty(data, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
      const patch = diffDocument(baseYaml, replaceDocumentData(document, data))
      const content = visualPatchContent(patch)
      const composed =
        overlay || patch.operations.length > 0
          ? await store.compose(id, { managedOverlayContent: content })
          : await store.compose(id)
      return { composedContent: composed.content }
    }
    const parsed = parse(await readFile(profilePath(id), 'utf8')) as unknown
    const doc: Record<string, unknown> = isPlainObject(parsed) ? parsed : {}
    if (value == null) {
      if (Object.hasOwn(doc, key)) delete doc[key]
    } else {
      Object.defineProperty(doc, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    const composed = await store.compose(id, {
      profileContent: stringify(doc),
    })
    return { composedContent: composed.content }
  }

  const store: ProfileStore = {
    async list() {
      return readIndex()
    },

    async read(id) {
      await findMeta(id)
      return readFile(profilePath(id), 'utf8')
    },

    async create(i) {
      await ensureDir()
      const current = await readIndex()
      if (i.managedBy === 'visual-editor') {
        if (i.type !== 'merge' || !i.baseProfileId) {
          throw new Error(
            'visual editor overlays must be scoped merge profiles',
          )
        }
        if (
          current.some(
            (meta) =>
              meta.managedBy === 'visual-editor' &&
              meta.baseProfileId === i.baseProfileId,
          )
        ) {
          throw new Error(
            `visual editor overlay already exists for ${i.baseProfileId}`,
          )
        }
      }
      const id = idGen()
      const meta: ProfileMeta = {
        id,
        name: i.name,
        type: i.type ?? 'local',
        ...(i.enabled !== undefined ? { enabled: i.enabled } : {}),
        ...(i.baseProfileId ? { baseProfileId: i.baseProfileId } : {}),
        ...(i.managedBy ? { managedBy: i.managedBy } : {}),
        ...(i.editorStatus ? { editorStatus: i.editorStatus } : {}),
        updatedAt: Date.now(),
      }
      await atomicWrite(profilePath(id), i.content ?? '')
      try {
        await writeIndex([...current, meta])
      } catch (error) {
        await rm(profilePath(id), { force: true }).catch(() => {})
        throw error
      }
      return meta
    },

    async update(id, p) {
      const list = await readIndex()
      const meta = list.find((m) => m.id === id)
      if (!meta) throw new ProfileNotFoundError(id)
      if (p.content != null) await atomicWrite(profilePath(id), p.content)
      if (p.name != null) meta.name = p.name
      if (p.enabled != null) meta.enabled = p.enabled
      // 0 is meaningful (disables auto-update) so distinguish it from omitted.
      if (p.updateInterval != null) meta.updateInterval = p.updateInterval
      if (p.editorStatus === null) delete meta.editorStatus
      else if (p.editorStatus !== undefined) meta.editorStatus = p.editorStatus
      // Editor status is derived metadata; changing it must not reset the
      // subscription refresh schedule.
      if (
        p.name != null ||
        p.content != null ||
        p.enabled != null ||
        p.updateInterval != null
      ) {
        meta.updatedAt = Date.now()
      }
      await writeIndex(list)
      return meta
    },

    async delete(id) {
      const list = await readIndex()
      const removed = list.find((meta) => meta.id === id)
      if (!removed) throw new ProfileNotFoundError(id)
      const removedIds = new Set([
        id,
        ...list
          .filter((meta) => meta.baseProfileId === id)
          .map((meta) => meta.id),
      ])
      await Promise.all(
        [...removedIds].map((removedId) =>
          rm(profilePath(removedId), { force: true }),
        ),
      )
      const retained = list.filter((m) => !removedIds.has(m.id))
      if (removed.managedBy === 'visual-editor' && removed.baseProfileId) {
        const base = retained.find((meta) => meta.id === removed.baseProfileId)
        if (base) base.editorStatus = 'clean'
      }
      await writeIndex(retained)
      const state = await readState()
      if (state.activeId === id) {
        delete state.activeId
        await writeState(state)
      }
    },

    async duplicate(id, name) {
      const src = await findMeta(id)
      const content = await readFile(profilePath(id), 'utf8')
      const newId = idGen()
      const meta: ProfileMeta = {
        id: newId,
        name: name ?? `${src.name} copy`,
        type: 'local',
        updatedAt: Date.now(),
      }
      await atomicWrite(profilePath(newId), content)
      await writeIndex([...(await readIndex()), meta])
      return meta
    },

    async importFromUrl(url, name) {
      await ensureDir()
      const userAgent = 'clash.meta'
      // Network I/O stays outside the lifecycle lock; only the index/profile
      // write transaction serializes with activation/rollback/editor work.
      const { content, subscriptionInfo } = await fetchSubscription(
        url,
        userAgent,
      )
      return runExclusive(() =>
        withProfileWrite(dir, async () => {
          const id = idGen()
          const meta: ProfileMeta = {
            id,
            name: name ?? url,
            type: 'remote',
            url,
            userAgent,
            updatedAt: Date.now(),
            ...(subscriptionInfo ? { subscriptionInfo } : {}),
          }
          await atomicWrite(profilePath(id), content)
          await writeIndex([...(await readIndex()), meta])
          return meta
        }),
      )
    },

    async refresh(id) {
      const meta = await findMeta(id)
      if (meta.type !== 'remote' || !meta.url) {
        throw new ProfileInvalidOperationError(
          `refresh: profile ${id} is not a remote profile`,
        )
      }
      const previousContent = await readFile(profilePath(id), 'utf8')
      const userAgent = meta.userAgent ?? 'clash.meta'
      const { content, subscriptionInfo } = await fetchSubscription(
        meta.url,
        userAgent,
      )
      // Network I/O does not hold the write queue or lifecycle lock. Re-read
      // and change only this record under the shared lock as every other
      // mutation, preserving intervening additions/removals/edits.
      return runExclusive(() =>
        withProfileWrite(dir, async () => {
          const list = await readIndex()
          const current = list.find((item) => item.id === id)
          if (!current) throw new ProfileNotFoundError(id)
          if (
            current.type !== 'remote' ||
            current.url !== meta.url ||
            (current.userAgent ?? 'clash.meta') !== userAgent ||
            (await readFile(profilePath(id), 'utf8')) !== previousContent
          ) {
            throw new Error(
              'profile changed while the subscription was refreshing',
            )
          }
          await atomicWrite(profilePath(id), content)
          current.updatedAt = Date.now()
          if (subscriptionInfo) current.subscriptionInfo = subscriptionInfo
          try {
            await store.compose(id)
            current.editorStatus = 'clean'
          } catch (error) {
            if (!(error instanceof ConfigPatchConflictError)) {
              // The subscription was fetched and written: record it before
              // reporting the compose failure, or the scheduler sees a stale
              // updatedAt and fetches it again on every tick (#2278).
              await writeIndex(list)
              throw error
            }
            current.editorStatus = 'conflicted'
          }
          await writeIndex(list)
          return current
        }),
      )
    },

    async getActiveId() {
      return (await readState()).activeId
    },

    async setActive(id) {
      const { content } = await store.compose(id)
      await writeActive(id, content)
    },

    async setActiveIfCurrent(id, validatedContent) {
      if ((await readState()).activeId !== id) return false
      const { content } = await store.compose(id)
      if (content !== validatedContent) return false
      await writeActive(id, validatedContent)
      return true
    },

    async activateCandidate(id, validatedContent) {
      const { content } = await store.compose(id)
      if (content !== validatedContent) return null
      const snapshot = await captureActiveSnapshot()
      try {
        await writeActive(id, validatedContent)
      } catch (error) {
        try {
          await restoreActiveSnapshot(snapshot)
        } catch (rollbackError) {
          throw combineErrors(error, rollbackError)
        }
        throw error
      }
      return {
        restore: () =>
          runExclusive(() =>
            withProfileWrite(dir, () => restoreActiveSnapshot(snapshot)),
          ),
      }
    },

    async activateIfCurrentCandidate(id, validatedContent) {
      if ((await readState()).activeId !== id) return null
      const { content } = await store.compose(id)
      if (content !== validatedContent) return null
      const snapshot = await captureActiveSnapshot()
      try {
        await writeActive(id, validatedContent)
      } catch (error) {
        try {
          await restoreActiveSnapshot(snapshot)
        } catch (rollbackError) {
          throw combineErrors(error, rollbackError)
        }
        throw error
      }
      return {
        restore: () =>
          runExclusive(() =>
            withProfileWrite(dir, () => restoreActiveSnapshot(snapshot)),
          ),
      }
    },

    async activateConfigCandidate(
      id,
      expectedBaseContent,
      content,
      validatedContent,
    ) {
      const currentBase = await readOptionalText(profilePath(id))
      if (currentBase !== expectedBaseContent) {
        throw new ProfileCandidateConflictError()
      }
      const preview = await store.compose(id, { profileContent: content })
      if (preview.content !== validatedContent) {
        throw new ProfileCandidateConflictError()
      }
      const snapshot = await captureRollbackSnapshot(id)
      try {
        await store.update(id, { content })
        const composed = await store.compose(id)
        if (composed.content !== validatedContent) {
          throw new ProfileCandidateConflictError()
        }
        await writeActive(id, validatedContent)
      } catch (error) {
        try {
          await restoreRollbackSnapshot(snapshot, id)
        } catch (rollbackError) {
          throw combineErrors(error, rollbackError)
        }
        throw error
      }
      return {
        restore: () =>
          runExclusive(() =>
            withProfileWrite(dir, () =>
              restoreRollbackSnapshot(snapshot, id),
            ),
          ),
      }
    },

    async previewSetSection(id, key, value) {
      const snapshot = await captureRollbackSnapshot(id)
      const plan = await computeSectionPlan(id, key, value)
      return {
        content: plan.composedContent,
        revision: revisionOf(snapshot),
      }
    },

    async activateSectionCandidate(
      id,
      key,
      value,
      validatedContent,
      revision,
    ) {
      const snapshot = await captureRollbackSnapshot(id)
      if (revisionOf(snapshot) !== revision) {
        throw new ProfileCandidateConflictError()
      }
      const plan = await computeSectionPlan(id, key, value)
      if (plan.composedContent !== validatedContent) {
        throw new ProfileCandidateConflictError()
      }
      try {
        await store.setSection(id, key, value)
        const composed = await store.compose(id)
        if (composed.content !== validatedContent) {
          throw new ProfileCandidateConflictError()
        }
        await writeActive(id, validatedContent)
      } catch (error) {
        try {
          await restoreRollbackSnapshot(snapshot, id)
        } catch (rollbackError) {
          throw combineErrors(error, rollbackError)
        }
        throw error
      }
      return {
        restore: () =>
          runExclusive(() =>
            withProfileWrite(dir, () =>
              restoreRollbackSnapshot(snapshot, id),
            ),
          ),
      }
    },

    async createRollbackPoint(id) {
      const snapshot = await captureRollbackSnapshot(id)
      return () =>
        runExclusive(() =>
          withProfileWrite(dir, () => restoreRollbackSnapshot(snapshot, id)),
        )
    },

    async compose(id, overrides) {
      const base = await findMeta(id)
      if (base.type === 'merge' || base.type === 'script') {
        throw new ProfileInvalidOperationError(
          `compose: profile ${id} is a ${base.type} overlay and cannot be the active base`,
        )
      }
      const baseContent =
        overrides?.profileContent ?? (await readFile(profilePath(id), 'utf8'))
      const index = await readIndex()
      const managed = index.filter(
        (meta) =>
          meta.managedBy === 'visual-editor' && meta.baseProfileId === id,
      )
      if (managed.length > 1) {
        throw new Error(`multiple visual editor overlays found for ${id}`)
      }
      // Collect enabled merge overlays in index order (undefined enabled == on).
      const overlays: string[] = []
      // Collect enabled script profiles in index order (undefined enabled == on).
      // A runner is required to apply them; without one, scripts are skipped.
      const scripts: string[] = []
      const composition: ProfileMeta[] = []
      let managedOverrideApplied = false
      for (const meta of index) {
        if (meta.enabled === false) continue
        if (meta.type === 'merge') {
          // A scoped overlay only applies to its owning base; legacy overlays
          // have no scope and retain their global behavior.
          if (meta.baseProfileId && meta.baseProfileId !== id) continue
          if (
            overrides?.omitManagedOverlay &&
            meta.managedBy === 'visual-editor' &&
            meta.baseProfileId === id
          ) {
            continue
          }
          const content =
            meta.managedBy === 'visual-editor' &&
            meta.baseProfileId === id &&
            overrides?.managedOverlayContent !== undefined
              ? overrides.managedOverlayContent
              : await readFile(profilePath(meta.id), 'utf8')
          if (
            meta.managedBy === 'visual-editor' &&
            meta.baseProfileId === id &&
            overrides?.managedOverlayContent !== undefined
          ) {
            managedOverrideApplied = true
          }
          overlays.push(content)
          composition.push(meta)
        } else if (meta.type === 'script' && scriptRunner) {
          scripts.push(await readFile(profilePath(meta.id), 'utf8'))
          composition.push(meta)
        }
      }
      // Previewing the first visual edit has no on-disk managed overlay yet.
      // Apply the supplied candidate as the final merge layer, matching where
      // the newly-created managed profile will be appended in the index.
      if (
        overrides?.managedOverlayContent !== undefined &&
        !managedOverrideApplied
      ) {
        overlays.push(overrides.managedOverlayContent)
      }
      // Compose pipeline: base -> merge overlays -> script transforms.
      // No overlays AND no scripts -> write the base verbatim (preserve
      // formatting byte-for-byte).
      let content = overlays.length
        ? mergeConfigs(baseContent, overlays)
        : baseContent
      if (scripts.length && scriptRunner) {
        let obj = parse(content) as unknown
        for (const code of scripts) {
          obj = await scriptRunner.run(code, obj)
        }
        content = stringify(obj)
      }
      return { content, composition }
    },

    async rollback() {
      const bak = `${activeConfigPath}.bak`
      if (!existsSync(bak)) return false
      await ensureActiveParent()
      await restrictFile(bak)
      await copyFile(bak, activeConfigPath)
      await restrictFile(activeConfigPath)
      return true
    },

    async resetActive() {
      await ensureActiveParent()
      // Keep the broken config aside (same .bak channel) so an operator can still
      // inspect it on the volume after a reset-to-minimal recovery.
      if (existsSync(activeConfigPath)) {
        await copyFile(activeConfigPath, `${activeConfigPath}.bak`)
        await restrictFile(`${activeConfigPath}.bak`)
      }
      // Empty body => the supervisor's injectClashConfig writes just its managed
      // header (external-controller/secret/mixed-port) and mihomo runs on its
      // defaults — enough for the dashboard to reconnect and re-import a profile.
      await atomicWrite(activeConfigPath, '')
      await writeState({})
    },

    async getSection(id, key) {
      const meta = await findMeta(id)
      if (meta.type === 'remote') {
        const { document } = await editableRemote(id)
        const value = Object.hasOwn(document.data, key)
          ? document.data[key]
          : undefined
        return value === undefined ? null : value
      }
      const parsed = parse(await readFile(profilePath(id), 'utf8')) as unknown
      if (!isPlainObject(parsed)) return null
      const value = Object.hasOwn(parsed, key) ? parsed[key] : undefined
      return value === undefined ? null : value
    },

    async setSection(id, key, value) {
      const meta = await findMeta(id)
      if (meta.type === 'remote') {
        const { overlay, baseYaml, document, conflicts } =
          await editableRemote(id)
        if (conflicts.length) throw new ConfigPatchConflictError(conflicts)
        const data: ConfigObject = Object.fromEntries(
          Object.entries(document.data).filter(([name]) => name !== key),
        )
        if (value != null) {
          Object.defineProperty(data, key, {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          })
        }
        const patch = diffDocument(
          baseYaml,
          replaceDocumentData(document, data),
        )
        const content = visualPatchContent(patch)
        if (overlay) {
          await store.update(overlay.id, { content, editorStatus: 'clean' })
        } else if (patch.operations.length) {
          await store.create({
            name: visualOverlayName(meta.name),
            type: 'merge',
            content,
            baseProfileId: id,
            managedBy: 'visual-editor',
            editorStatus: 'clean',
          })
        }
        return
      }
      const parsed = parse(await readFile(profilePath(id), 'utf8')) as unknown
      // Empty / non-mapping content seeds a fresh top-level mapping.
      const doc: Record<string, unknown> = isPlainObject(parsed) ? parsed : {}
      if (value == null) {
        if (Object.hasOwn(doc, key)) delete doc[key]
      } else {
        Object.defineProperty(doc, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        })
      }
      await store.update(id, { content: stringify(doc) })
    },
  }

  const result: ProfileStore = {
    ...store,
    // Every direct mutation acquires the shared lifecycle lock only when the
    // server transaction-lock path is explicitly enabled around its
    // write-queue transaction (reentrant for already-locked callers).
    create: (...args) =>
      runExclusive(() => withProfileWrite(dir, () => store.create(...args))),
    update: (...args) =>
      runExclusive(() => withProfileWrite(dir, () => store.update(...args))),
    delete: (...args) =>
      runExclusive(() => withProfileWrite(dir, () => store.delete(...args))),
    duplicate: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.duplicate(...args)),
      ),
    setActive: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.setActive(...args)),
      ),
    setActiveIfCurrent: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.setActiveIfCurrent(...args)),
      ),
    activateCandidate: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.activateCandidate(...args)),
      ),
    activateIfCurrentCandidate: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () =>
          store.activateIfCurrentCandidate(...args),
        ),
      ),
    activateConfigCandidate: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.activateConfigCandidate(...args)),
      ),
    previewSetSection: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.previewSetSection(...args)),
      ),
    activateSectionCandidate: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.activateSectionCandidate(...args)),
      ),
    createRollbackPoint: (id) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.createRollbackPoint(id)),
      ),
    rollback: () =>
      runExclusive(() => withProfileWrite(dir, () => store.rollback())),
    resetActive: () =>
      runExclusive(() => withProfileWrite(dir, () => store.resetActive())),
    setSection: (...args) =>
      runExclusive(() =>
        withProfileWrite(dir, () => store.setSection(...args)),
      ),
  }
  if (lifecycle) bindLifecycleLock(result, lifecycle)
  return result
}
