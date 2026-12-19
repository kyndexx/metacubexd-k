import type { Router } from 'h3'
import type { ControlRouterDeps } from '../http'
import type { LifecycleLock } from '../lifecycle'
import type { KernelState } from '../types'
import {
  createError,
  defineEventHandler,
  getRouterParam,
  readBody,
  sendNoContent,
} from 'h3'
import {
  restartChecked,
  runRollbackSteps,
  withLifecycle,
} from '../lifecycle'
import { isPlainObject } from '../merge'
import { validateCandidateYaml } from '../validate-candidate'
import {
  badRequest,
  CONTROL_PREFIX,
  optionalBooleanField,
  optionalNumberField,
  optionalStringField,
  profileChangedError,
  readObjectBody,
  requireStringField,
  restartActivatedConfig,
  withControlErrors,
} from './helpers'

const CREATABLE_PROFILE_TYPES = new Set(['local', 'merge', 'script'] as const)

export function registerProfileRoutes(
  router: Router,
  deps: Pick<
    ControlRouterDeps,
    'supervisor' | 'profiles' | 'homeDir'
  > & { lifecycle?: LifecycleLock },
): void {
  const { supervisor, profiles, homeDir, lifecycle } = deps

  // Validate a freshly composed candidate BEFORE touching the active config,
  // then commit the same validated candidate under the lifecycle lock. A
  // failed start restores the exact prior active/.bak/state before restarting.
  async function safeActivate(id: string): Promise<KernelState> {
    return withControlErrors(() =>
      withLifecycle(lifecycle, async () => {
        const composed = await profiles.compose(id)
        const validation = await validateCandidateYaml(
          homeDir,
          supervisor,
          composed.content,
          `.activate-${id}-`,
        )
        if (!validation.valid) {
          throw createError({
            statusCode: 400,
            statusMessage: 'profile validation failed',
            data: { error: validation.message },
          })
        }
        const activation = await profiles.activateCandidate(
          id,
          composed.content,
        )
        if (!activation) throw profileChangedError()
        return restartActivatedConfig(supervisor, () =>
          runRollbackSteps([
            activation.restore,
            () => restartChecked(supervisor),
          ]),
        )
      }),
    )
  }

  router.get(
    `${CONTROL_PREFIX}/profiles`,
    defineEventHandler(async () => {
      const [list, activeId] = await Promise.all([
        profiles.list(),
        profiles.getActiveId(),
      ])
      return list.map((p) => ({ ...p, active: p.id === activeId }))
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles`,
    defineEventHandler(async (event) => {
      const body = await readObjectBody(event)
      const name = requireStringField(body, 'name')
      const content = optionalStringField(body, 'content')
      const rawType = optionalStringField(body, 'type')
      let type: 'local' | 'merge' | 'script' | undefined
      if (rawType !== undefined) {
        if (
          !CREATABLE_PROFILE_TYPES.has(rawType as 'local' | 'merge' | 'script')
        ) {
          throw badRequest(`invalid profile type: ${rawType}`)
        }
        type = rawType as 'local' | 'merge' | 'script'
      }
      // Pick only caller-editable fields so HTTP callers cannot inject internal
      // visual-editor metadata (managedBy / baseProfileId / editorStatus).
      return withControlErrors(() =>
        withLifecycle(lifecycle, () =>
          profiles.create({
            name,
            ...(content !== undefined ? { content } : {}),
            ...(type !== undefined ? { type } : {}),
          }),
        ),
      )
    }),
  )

  router.get(
    `${CONTROL_PREFIX}/profiles/:id`,
    defineEventHandler((event) => {
      const id = getRouterParam(event, 'id')!
      return withControlErrors(async () => {
        const [meta, content] = await Promise.all([
          profiles.list().then((l) => l.find((m) => m.id === id)),
          profiles.read(id),
        ])
        return { meta, content }
      })
    }),
  )

  router.put(
    `${CONTROL_PREFIX}/profiles/:id`,
    defineEventHandler(async (event) => {
      const id = getRouterParam(event, 'id')!
      const body = await readObjectBody(event)
      const name = optionalStringField(body, 'name')
      const content = optionalStringField(body, 'content')
      const enabled = optionalBooleanField(body, 'enabled')
      const updateInterval = optionalNumberField(body, 'updateInterval')

      return withControlErrors(() =>
        withLifecycle(lifecycle, async () => {
          const meta = (await profiles.list()).find((item) => item.id === id)
          if (meta?.managedBy === 'visual-editor') {
            throw createError({
              statusCode: 403,
              statusMessage: 'managed visual editor overlays are read-only',
            })
          }
          // Pick only caller-editable fields so HTTP callers cannot overwrite
          // derived editorStatus metadata.
          return profiles.update(id, {
            ...(name !== undefined ? { name } : {}),
            ...(content !== undefined ? { content } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
            ...(updateInterval !== undefined ? { updateInterval } : {}),
          })
        }),
      )
    }),
  )

  router.delete(
    `${CONTROL_PREFIX}/profiles/:id`,
    defineEventHandler(async (event) => {
      const id = getRouterParam(event, 'id')!
      await withControlErrors(() =>
        withLifecycle(lifecycle, () => profiles.delete(id)),
      )
      return sendNoContent(event)
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/:id/duplicate`,
    defineEventHandler(async (event) => {
      const id = getRouterParam(event, 'id')!
      const raw = await readBody(event).catch(() => undefined)
      const name =
        isPlainObject(raw) && typeof raw.name === 'string'
          ? raw.name
          : undefined
      return withControlErrors(() =>
        withLifecycle(lifecycle, () => profiles.duplicate(id, name)),
      )
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/import`,
    defineEventHandler(async (event) => {
      const body = await readObjectBody(event)
      const url = requireStringField(body, 'url')
      const name = optionalStringField(body, 'name')
      return withControlErrors(() => profiles.importFromUrl(url, name))
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/:id/refresh`,
    defineEventHandler((event) => {
      const id = getRouterParam(event, 'id')!
      return withControlErrors(() => profiles.refresh(id))
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/:id/refresh-and-activate`,
    defineEventHandler(async (event) => {
      const id = getRouterParam(event, 'id')!
      const meta = await withControlErrors(() => profiles.refresh(id))
      const kernel = await safeActivate(id)
      return { meta, kernel }
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/:id/activate`,
    defineEventHandler((event) => {
      const id = getRouterParam(event, 'id')!
      return safeActivate(id)
    }),
  )

  router.post(
    `${CONTROL_PREFIX}/profiles/:id/validate`,
    defineEventHandler((event) => {
      const id = getRouterParam(event, 'id')!
      return withControlErrors(async () => {
        const content = await profiles.read(id)
        return validateCandidateYaml(
          homeDir,
          supervisor,
          content,
          `.validate-${id}-`,
        )
      })
    }),
  )
}
