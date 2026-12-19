import type { KernelState, MihomoSupervisor } from './types'
import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Serializes kernel lifecycle operations (activate, config/section save,
 * scheduled refresh-apply, visual editor apply/reset, manual rollback/recover)
 * and all ProfileStore index/profile/state mutations for one profile store.
 * The lock is reentrant within the same async call chain so a route holding
 * the lock can call store methods without deadlocking.
 */
export interface LifecycleLock {
  run: <T>(work: () => Promise<T>) => Promise<T>
}

export function createLifecycleLock(): LifecycleLock {
  const active = new AsyncLocalStorage<true>()
  let tail: Promise<unknown> = Promise.resolve()
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      if (active.getStore()) return work()
      const result = tail.then(() => active.run(true, work))
      tail = result.then(
        () => {},
        () => {},
      )
      return result
    },
  }
}

const storeLocks = new WeakMap<object, LifecycleLock>()

/**
 * Returns the lifecycle lock only when the store explicitly enabled the
 * server transaction-lock path (createProfileStore({ lifecycleLock: true })).
 * Default/desktop mihomo stores keep the original write-queue-only ordering.
 */
export function lifecycleForStore(
  store: unknown,
): LifecycleLock | undefined {
  if (
    (typeof store !== 'object' || store === null) &&
    typeof store !== 'function'
  ) {
    return undefined
  }
  return storeLocks.get(store as object)
}

export function bindLifecycleLock(store: object, lock: LifecycleLock): void {
  storeLocks.set(store, lock)
}

export function withLifecycle<T>(
  lock: LifecycleLock | undefined,
  work: () => Promise<T>,
): Promise<T> {
  return lock ? lock.run(work) : work()
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Run every rollback step in order; report all failures instead of swallowing them. */
export async function runRollbackSteps(
  steps: Array<() => Promise<unknown>>,
): Promise<void> {
  const failures: string[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      failures.push(errorMessage(error))
    }
  }
  if (failures.length > 0) throw new Error(failures.join('; '))
}

export async function restartChecked(
  supervisor: Pick<MihomoSupervisor, 'restart'>,
): Promise<KernelState> {
  const kernel = await supervisor.restart()
  if (kernel.status === 'errored') {
    throw new Error(kernel.lastError || 'kernel did not become ready')
  }
  return kernel
}
