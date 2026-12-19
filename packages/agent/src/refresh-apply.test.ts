import type { KernelState, MihomoSupervisor } from './types'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { lifecycleForStore } from './lifecycle'
import { createProfileStore } from './profiles'
import { applyActiveRefresh } from './refresh-apply'

const directories: string[] = []
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

async function fixture(options: { lifecycleLock?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mcxd-refresh-apply-'))
  directories.push(home)
  const activeConfigPath = join(home, 'active.yaml')
  let sequence = 0
  const profiles = createProfileStore({
    dir: join(home, 'profiles'),
    activeConfigPath,
    idGen: () => `id${++sequence}`,
    lifecycleLock: options.lifecycleLock ?? true,
  })
  const profile = await profiles.create({
    name: 'first',
    content: 'mode: rule\n',
  })
  const other = await profiles.create({
    name: 'other',
    content: 'mode: direct\n',
  })
  await profiles.setActive(profile.id)
  const state: KernelState = {
    status: 'running',
    externalController: '127.0.0.1:9090',
    secret: 's',
  }
  const supervisor = {
    validate: vi.fn(async (_path: string) => ({ valid: true, message: '' })),
    restart: vi.fn(async () => ({ ...state, pid: 9 })),
  } as unknown as MihomoSupervisor
  return { home, activeConfigPath, profiles, profile, other, supervisor }
}

describe('applyActiveRefresh', () => {
  it('validates an isolated candidate before applying and restarting', async () => {
    const f = await fixture()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    vi.mocked(f.supervisor.validate).mockImplementation(async (candidate) => {
      expect(candidate).not.toBe(f.activeConfigPath)
      expect(readFileSync(candidate, 'utf8')).toBe('mode: global\n')
      expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: rule\n')
      return { valid: true, message: '' }
    })
    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(f.supervisor.validate).toHaveBeenCalledOnce()
    expect(f.supervisor.restart).toHaveBeenCalledOnce()
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: global\n')
  })

  it('keeps the working config and kernel when candidate validation fails', async () => {
    const f = await fixture()
    await f.profiles.update(f.profile.id, { content: 'mode: [\n' })
    vi.mocked(f.supervisor.validate).mockResolvedValue({
      valid: false,
      message: 'invalid YAML',
    })
    await expect(
      applyActiveRefresh(f.profiles, f.supervisor, f.profile.id),
    ).rejects.toThrow('invalid YAML')
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: rule\n')
    expect(f.supervisor.restart).not.toHaveBeenCalled()
  })

  it('rolls back the active config and restarts the previous one when the kernel fails to start', async () => {
    const f = await fixture()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    vi.mocked(f.supervisor.restart)
      .mockResolvedValueOnce({
        status: 'errored',
        externalController: '127.0.0.1:9090',
        secret: 's',
        lastError: 'concord run exited 1',
      })
      .mockResolvedValueOnce({
        status: 'running',
        externalController: '127.0.0.1:9090',
        secret: 's',
      })
    await expect(
      applyActiveRefresh(f.profiles, f.supervisor, f.profile.id),
    ).rejects.toThrow('concord run exited 1')
    expect(f.supervisor.restart).toHaveBeenCalledTimes(2)
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: rule\n')
  })

  it('shares the lifecycle lock so a failed refresh rollback cannot overwrite a concurrent activation', async () => {
    const f = await fixture()
    const lifecycle = lifecycleForStore(f.profiles)!
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    let releaseRefresh!: () => void
    let markRefreshStarted!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve
    })
    const started = new Promise<void>((resolve) => {
      markRefreshStarted = resolve
    })
    vi.mocked(f.supervisor.restart)
      .mockImplementationOnce(async () => {
        markRefreshStarted()
        await gate
        return {
          status: 'errored',
          externalController: '127.0.0.1:9090',
          secret: 's',
          lastError: 'refreshed start failed',
        }
      })
      .mockResolvedValue({
        status: 'running',
        externalController: '127.0.0.1:9090',
        secret: 's',
      })
    const refresh = applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    await started
    const activation = lifecycle.run(async () => {
      await f.profiles.setActive(f.other.id)
      return f.supervisor.restart()
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(await f.profiles.getActiveId()).toBe(f.profile.id)
    releaseRefresh()
    await expect(refresh).rejects.toThrow('refreshed start failed')
    await activation
    expect(await f.profiles.getActiveId()).toBe(f.other.id)
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: direct\n')
  })

  it('preserves upstream desktop restart-error semantics when no server lock is enabled', async () => {
    const f = await fixture({ lifecycleLock: false })
    expect(lifecycleForStore(f.profiles)).toBeUndefined()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    const rollbackSpy = vi.spyOn(f.profiles, 'rollback')
    vi.mocked(f.supervisor.restart).mockRejectedValueOnce(
      new Error('privileged start failed'),
    )
    const error = await applyActiveRefresh(
      f.profiles,
      f.supervisor,
      f.profile.id,
    ).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('privileged start failed')
    expect(f.supervisor.restart).toHaveBeenCalledTimes(1)
    expect(rollbackSpy).not.toHaveBeenCalled()
    // Upstream commits the refreshed active config before restart and does not
    // roll it back on a desktop/TUN restart error.
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: global\n')
  })

  it('keeps upstream desktop semantics for an errored restart result', async () => {
    const f = await fixture({ lifecycleLock: false })
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    vi.mocked(f.supervisor.restart).mockResolvedValueOnce({
      status: 'errored',
      externalController: '127.0.0.1:9090',
      secret: 's',
      lastError: 'ready timeout',
    })
    const rollbackSpy = vi.spyOn(f.profiles, 'rollback')
    await expect(
      applyActiveRefresh(f.profiles, f.supervisor, f.profile.id),
    ).resolves.toBeUndefined()
    expect(f.supervisor.restart).toHaveBeenCalledTimes(1)
    expect(rollbackSpy).not.toHaveBeenCalled()
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: global\n')
  })

  it('does not deadlock when a desktop TUN transition waits on setSection while restart waits on the transition', async () => {
    // Desktop/default mihomo store: no transaction lock is bound.
    const f = await fixture({ lifecycleLock: false })
    expect(lifecycleForStore(f.profiles)).toBeUndefined()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    let markRestartEntered!: () => void
    const restartEntered = new Promise<void>((resolve) => {
      markRestartEntered = resolve
    })
    let tunTransitionDone = false
    const tunTransition = (async () => {
      // Simulates an in-flight TUN transition (T1) waiting on setSection while
      // refreshSupervisor.restart() awaits tunController.restart().
      await restartEntered
      await f.profiles.setSection(f.profile.id, 'allow-lan', true)
      tunTransitionDone = true
    })()
    vi.mocked(f.supervisor.restart).mockImplementationOnce(async () => {
      markRestartEntered()
      await tunTransition
      return {
        status: 'running',
        externalController: '127.0.0.1:9090',
        secret: 's',
      }
    })

    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(tunTransitionDone).toBe(true)
    expect(readFileSync(f.activeConfigPath, 'utf8')).toContain('mode: global')
    expect(await f.profiles.getSection(f.profile.id, 'allow-lan')).toBe(true)
  })

  it('does nothing for a profile that is no longer active', async () => {
    const f = await fixture()
    await f.profiles.setActive(f.other.id)
    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(f.supervisor.validate).not.toHaveBeenCalled()
    expect(f.supervisor.restart).not.toHaveBeenCalled()
  })

  it('does nothing when no profile is active', async () => {
    const f = await fixture()
    await f.profiles.resetActive()
    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(f.supervisor.validate).not.toHaveBeenCalled()
    expect(f.supervisor.restart).not.toHaveBeenCalled()
  })

  it('does not switch back if the user activates another profile during validation', async () => {
    const f = await fixture()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    vi.mocked(f.supervisor.validate).mockImplementation(async () => {
      await f.profiles.setActive(f.other.id)
      return { valid: true, message: '' }
    })
    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(await f.profiles.getActiveId()).toBe(f.other.id)
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: direct\n')
    expect(f.supervisor.restart).not.toHaveBeenCalled()
  })

  it('does not apply an unvalidated edit made while validation is running', async () => {
    const f = await fixture()
    await f.profiles.update(f.profile.id, { content: 'mode: global\n' })
    vi.mocked(f.supervisor.validate).mockImplementation(async () => {
      await f.profiles.update(f.profile.id, { content: 'mode: [\n' })
      return { valid: true, message: '' }
    })
    await applyActiveRefresh(f.profiles, f.supervisor, f.profile.id)
    expect(readFileSync(f.activeConfigPath, 'utf8')).toBe('mode: rule\n')
    expect(f.supervisor.restart).not.toHaveBeenCalled()
    expect(
      readdirSync(f.home).some((name) => name.startsWith('.refresh-')),
    ).toBe(false)
  })
})
