import type { Router } from 'h3'
import type { ControlRouterDeps } from '../http'
import type { LifecycleLock } from '../lifecycle'
import { readFile as defaultReadFile } from 'node:fs/promises'
import {
  createError,
  defineEventHandler,
  getQuery,
  setResponseHeader,
  setResponseStatus,
} from 'h3'
import {
  restartChecked,
  runRollbackSteps,
  withLifecycle,
} from '../lifecycle'
import { validateCandidateYaml } from '../validate-candidate'
import {
  CONTROL_PREFIX,
  optionalBooleanField,
  readObjectBody,
  requireStringField,
  restartActivatedConfig,
  withControlErrors,
} from './helpers'

export function registerConfigRoutes(
  router: Router,
  deps: Pick<
    ControlRouterDeps,
    'supervisor' | 'profiles' | 'homeDir' | 'activeConfigPath' | 'readFile'
  > & { lifecycle?: LifecycleLock },
): void {
  const {
    supervisor,
    profiles,
    homeDir,
    activeConfigPath,
    readFile = defaultReadFile,
    lifecycle,
  } = deps

  router.get(
    `${CONTROL_PREFIX}/config`,
    defineEventHandler(async (event) => {
      const activeId = await profiles.getActiveId()
      setResponseHeader(event, 'content-type', 'text/yaml')
      return activeId ? withControlErrors(() => profiles.read(activeId)) : ''
    }),
  )

  router.put(
    `${CONTROL_PREFIX}/config`,
    defineEventHandler(async (event) => {
      const body = await readObjectBody(event)
      const content = requireStringField(body, 'content', { allowEmpty: true })
      return withControlErrors(() =>
        withLifecycle(lifecycle, async () => {
          const activeId = await profiles.getActiveId()
          if (!activeId) {
            setResponseStatus(event, 409)
            return { error: 'no active profile' }
          }
          const previousContent = await profiles.read(activeId)
          // Compose and validate the candidate without overwriting the active
          // config; only the same validated candidate may be committed.
          const composed = await profiles.compose(activeId, {
            profileContent: content,
          })
          const validation = await validateCandidateYaml(
            homeDir,
            supervisor,
            composed.content,
            '.config-',
          )
          if (!validation.valid) {
            throw createError({
              statusCode: 400,
              statusMessage: 'profile validation failed',
              data: { error: validation.message },
            })
          }
          const activation = await profiles.activateConfigCandidate(
            activeId,
            previousContent,
            content,
            composed.content,
          )
          return restartActivatedConfig(supervisor, () =>
            runRollbackSteps([
              activation.restore,
              () => restartChecked(supervisor),
            ]),
          )
        }),
      )
    }),
  )

  // ---- Runtime config (read-only) ----
  router.get(
    `${CONTROL_PREFIX}/config/runtime`,
    defineEventHandler(async (event) => {
      setResponseHeader(event, 'content-type', 'text/yaml')
      try {
        return await readFile(activeConfigPath, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
        throw err
      }
    }),
  )

  // ---- Config sections (top-level key read/write on the active profile) ----
  router.get(
    `${CONTROL_PREFIX}/config/section`,
    defineEventHandler(async (event) => {
      const key = String(getQuery(event).key ?? '')
      const activeId = await profiles.getActiveId()
      const value = activeId
        ? await withControlErrors(() => profiles.getSection(activeId, key))
        : null
      // Serialize explicitly so an absent section / no-active-profile still
      // yields a JSON `null` body (h3 would 204 a bare null return).
      setResponseHeader(event, 'content-type', 'application/json')
      return JSON.stringify(value ?? null)
    }),
  )

  router.put(
    `${CONTROL_PREFIX}/config/section`,
    defineEventHandler(async (event) => {
      const body = await readObjectBody(event)
      const key = requireStringField(body, 'key')
      const restart = optionalBooleanField(body, 'restart')
      const value = body.value

      return withControlErrors(() =>
        withLifecycle(lifecycle, async () => {
          const activeId = await profiles.getActiveId()
          if (!activeId) {
            setResponseStatus(event, 409)
            return { error: 'no active profile' }
          }
          // Preview entirely in memory: validation failures must not rewrite
          // local comments or create/update a remote managed overlay.
          const preview = await profiles.previewSetSection(
            activeId,
            key,
            value,
          )
          const validation = await validateCandidateYaml(
            homeDir,
            supervisor,
            preview.content,
            '.section-',
          )
          if (!validation.valid) {
            throw createError({
              statusCode: 400,
              statusMessage: 'profile validation failed',
              data: { error: validation.message },
            })
          }
          const activation = await profiles.activateSectionCandidate(
            activeId,
            key,
            value,
            preview.content,
            preview.revision,
          )
          if (restart === false) return supervisor.getState()
          return restartActivatedConfig(supervisor, () =>
            runRollbackSteps([
              activation.restore,
              () => restartChecked(supervisor),
            ]),
          )
        }),
      )
    }),
  )
}
