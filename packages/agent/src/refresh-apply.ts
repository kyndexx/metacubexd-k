import type { LifecycleLock } from './lifecycle'
import type { MihomoSupervisor, ProfileStore } from './types'
import { tmpdir } from 'node:os'
import { sanitizeConcordMessage } from './concord'
import {
  errorMessage,
  lifecycleForStore,
  restartChecked,
  runRollbackSteps,
  withLifecycle,
} from './lifecycle'
import { validateCandidateYaml } from './validate-candidate'

export interface ApplyActiveRefreshOptions {
  homeDir?: string
  lifecycle?: LifecycleLock
}

// A refreshed Remote Profile only takes effect once recomposed into the Active
// Config. Scheduled refreshes validate an isolated candidate before committing
// it, and skip the commit if the user changes the active profile or composition
// in the meantime. Non-active profiles only update storage.
export async function applyActiveRefresh(
  profiles: ProfileStore,
  supervisor: MihomoSupervisor,
  id: string,
  options: ApplyActiveRefreshOptions = {},
): Promise<void> {
  const lifecycle = options.lifecycle ?? lifecycleForStore(profiles)
  if (!lifecycle) {
    // Default desktop/mihomo path: preserve upstream f1a41bd semantics and
    // ordering (write-queue only, no transaction lock, no extra rollback or
    // second restart, and propagate restart errors untouched).
    const activeId = await profiles.getActiveId()
    if (!activeId || activeId !== id) return
    const { content } = await profiles.compose(id)
    const validation = await validateCandidateYaml(
      options.homeDir ?? tmpdir(),
      supervisor,
      content,
      '.refresh-',
    )
    if (!validation.valid) {
      throw new Error(validation.message || 'refreshed profile validation failed')
    }
    if (await profiles.setActiveIfCurrent(id, content)) {
      await supervisor.restart()
    }
    return
  }

  // Explicit server Concord transaction-lock path.
  await withLifecycle(lifecycle, async () => {
    const activeId = await profiles.getActiveId()
    if (!activeId || activeId !== id) return
    const { content } = await profiles.compose(id)
    const validation = await validateCandidateYaml(
      options.homeDir ?? tmpdir(),
      supervisor,
      content,
      '.refresh-',
    )
    if (!validation.valid) {
      throw new Error(
        validation.message || 'refreshed profile validation failed',
      )
    }
    // Activation and comparison share the profile write queue, so switching
    // profiles or editing an overlay during validation cannot be overwritten.
    const activation = await profiles.activateIfCurrentCandidate(id, content)
    if (!activation) return
    let failure: unknown
    try {
      await restartChecked(supervisor)
    } catch (error) {
      failure = error
    }
    if (failure === undefined) return
    try {
      await runRollbackSteps([
        activation.restore,
        () => restartChecked(supervisor),
      ])
    } catch (rollbackError) {
      throw new Error(
        `refreshed profile failed to start: ${sanitizeConcordMessage(errorMessage(failure))}; rollback failed: ${sanitizeConcordMessage(errorMessage(rollbackError))}`,
      )
    }
    throw new Error(
      `refreshed profile failed to start: ${sanitizeConcordMessage(errorMessage(failure))}`,
    )
  })
}
