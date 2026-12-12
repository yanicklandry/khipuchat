import { describe, it, expect, vi, beforeEach, afterEach, type Mock, type MockInstance } from 'vitest'
import { EventEmitter } from 'events'

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Build a fake child process. exitCode=0 means success; non-zero means failure.
 * The process resolves its 'close' event asynchronously so serial ordering can
 * be observed.
 */
function makeFakeChild(exitCode = 0): EventEmitter & { stdout: EventEmitter; stderr: EventEmitter } {
  const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  // Schedule the 'close' event to fire on the next microtask tick
  Promise.resolve().then(() => child.emit('close', exitCode))
  return child
}

/** Meets every requirement, so these tests do not depend on the machine running them. */
const MAC = { env: {}, host: { profile: 'local', macos: true, localSession: true } } as const

const SERVER_LINUX = { profile: 'server', macos: false, localSession: false } as const

// ── Mock child_process ─────────────────────────────────────────────────────────

vi.mock('child_process', () => ({
  spawn: vi.fn(),
}))

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('runAllPlatforms', () => {
  let spawnMock: Mock<(...args: any[]) => any>

  beforeEach(async () => {
    const cp = await import('child_process')
    spawnMock = vi.mocked(cp.spawn)
    spawnMock.mockImplementation(() => makeFakeChild(0))
  })

  afterEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
  })

  it('spawns exactly 9 children, one per platform', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)
    expect(spawnMock).toHaveBeenCalledTimes(9)
  })

  it('spawns platforms in fixed serial order: telegram first, zalo last', async () => {
    const order: string[] = []
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      // args[1] is the script path like 'src/platforms/<p>/sync.ts'
      const match = /platforms\/(\w+)\/sync\.ts/.exec(args[1] ?? '')
      if (match) order.push(match[1])
      return makeFakeChild(0)
    })

    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)

    expect(order[0]).toBe('telegram')
    expect(order[order.length - 1]).toBe('zalo')
    expect(new Set(order).size).toBe(9) // all unique
  })

  it('forwards --force flag to all 9 children', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms(['--force'], MAC)

    for (const call of spawnMock.mock.calls) {
      const args = call[1] as string[]
      expect(args).toContain('--force')
    }
  })

  it('forwards --backfill flag to all 9 children', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms(['--backfill'], MAC)

    for (const call of spawnMock.mock.calls) {
      const args = call[1] as string[]
      expect(args).toContain('--backfill')
    }
  })

  it('forwards --account <name> to all 9 children', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms(['--account', 'work'], MAC)

    for (const call of spawnMock.mock.calls) {
      const args = call[1] as string[]
      const idx = args.indexOf('--account')
      expect(idx).toBeGreaterThanOrEqual(0)
      expect(args[idx + 1]).toBe('work')
    }
  })

  it('adds --backfill-only to telegram child only', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)

    for (const call of spawnMock.mock.calls) {
      const args = call[1] as string[]
      const isTelegram = args.some(a => a.includes('telegram'))
      if (isTelegram) {
        expect(args).toContain('--backfill-only')
      } else {
        expect(args).not.toContain('--backfill-only')
      }
    }
  })

  it('continues to the next platform when one child fails (does not abort early)', async () => {
    let callCount = 0
    spawnMock.mockImplementation(() => {
      callCount++
      // fail on the first platform (telegram)
      return makeFakeChild(callCount === 1 ? 1 : 0)
    })

    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)

    // All 9 must have been spawned despite the first failing
    expect(spawnMock).toHaveBeenCalledTimes(9)
  })

  it('returns true (aggregate success) when all children exit 0', async () => {
    spawnMock.mockImplementation(() => makeFakeChild(0))

    const { runAllPlatforms } = await import('../src/sync-all')
    const anyFailed = await runAllPlatforms([], MAC)
    expect(anyFailed).toBe(false)
  })

  it('returns false (aggregate failure) when at least one child exits non-zero', async () => {
    let callCount = 0
    spawnMock.mockImplementation(() => {
      callCount++
      return makeFakeChild(callCount === 3 ? 2 : 0) // third platform fails
    })

    const { runAllPlatforms } = await import('../src/sync-all')
    const anyFailed = await runAllPlatforms([], MAC)
    expect(anyFailed).toBe(true)
  })

  it('logs a failure message when a child exits non-zero', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    spawnMock.mockImplementationOnce(() => makeFakeChild(1)) // telegram fails
      .mockImplementation(() => makeFakeChild(0))

    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)

    const messages = consoleSpy.mock.calls.map(c => String(c[0]))
    const hasFailMsg = messages.some(m => /telegram/i.test(m) && /\b1\b/.test(m))
    expect(hasFailMsg).toBe(true)
    consoleSpy.mockRestore()
  })
})

describe('runAllPlatforms host gating', () => {
  let spawnMock: Mock<(...args: any[]) => any>
  let logSpy: MockInstance<typeof console.log>

  beforeEach(async () => {
    const cp = await import('child_process')
    spawnMock = vi.mocked(cp.spawn)
    spawnMock.mockReset()
    spawnMock.mockImplementation(() => makeFakeChild(0))
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.doUnmock('../src/account-registry')
    vi.resetModules()
    vi.restoreAllMocks()
  })

  const spawned = (): string[] =>
    spawnMock.mock.calls.map(call => /platforms\/(\w+)\/sync\.ts/.exec((call[1] as string[])[1] ?? '')?.[1] ?? '')

  const logged = (): string[] => logSpy.mock.calls.map(call => String(call[0]))

  it('does not spawn unsupported platforms on a server Linux host and reports no failure', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    const anyFailed = await runAllPlatforms([], { env: {}, host: SERVER_LINUX })

    expect(spawned()).toEqual(['telegram', 'discord', 'slack', 'email'])
    expect(anyFailed).toBe(false)
  })

  it('logs one skip line naming the unmet requirement per skipped platform', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], { env: {}, host: SERVER_LINUX })

    const skips = logged().map(line => /^\[(\w+)\] skipped: requires ([\w-]+) .*deployment: server/.exec(line))
    expect(skips.map(m => m && `${m[1]}:${m[2]}`)).toEqual([
      'imessage:macos',
      'whatsapp:local-session',
      'signal:local-session',
      'facebook:local-session',
      'zalo:local-session',
    ])
  })

  it('spawns Signal on a server host when it uses the signal-cli backend', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], { env: { SIGNAL_BACKEND: 'cli' }, host: SERVER_LINUX })

    expect(spawned()).toEqual(['telegram', 'discord', 'slack', 'email', 'signal'])
  })

  it('still reports a failing supported platform alongside skipped ones', async () => {
    spawnMock.mockImplementationOnce(() => makeFakeChild(1))
    vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const { runAllPlatforms } = await import('../src/sync-all')
    expect(await runAllPlatforms([], { env: {}, host: SERVER_LINUX })).toBe(true)
  })

  it('never reads the account registry, so a broken one cannot stop the run', async () => {
    vi.doMock('../src/account-registry', () => ({
      loadRegistry: () => { throw new Error('Missing env var') },
    }))

    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], MAC)

    expect(spawnMock).toHaveBeenCalledTimes(9)
  })

  it('derives the host from the env when none is injected', async () => {
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], { env: { KHIPU_DEPLOYMENT: 'server' } })

    expect(spawned()).toEqual(['telegram', 'discord', 'slack', 'email'])
  })

  it('exits 1 with one line and spawns nothing on an unknown deployment profile', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const { main } = await import('../src/sync-all')
    const status = await main([], { env: { KHIPU_DEPLOYMENT: 'cloud' } })

    expect(status).toBe(1)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(errorSpy.mock.calls).toEqual([[expect.stringContaining('KHIPU_DEPLOYMENT "cloud" is not recognized')]])
  })
})
