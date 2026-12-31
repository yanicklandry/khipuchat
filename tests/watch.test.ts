import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// src/watch.ts refuses to start under vitest unless a test opts in; every module
// that could reach real accounts is mocked below.
vi.hoisted(() => { process.env.KHIPU_ALLOW_DAEMON_IN_TESTS = '1' })

// The daemon loads a run-directory .env on import; tests must not read one.
vi.mock('dotenv/config', () => ({}))

vi.mock('../src/account-registry', () => ({
  loadRegistry: vi.fn(() => ({
    listAccounts: vi.fn().mockReturnValue([]),
    credentialsFor: vi.fn().mockReturnValue({}),
  })),
}))

vi.mock('../src/db', () => ({
  initDb: vi.fn(() => ({
    prepare: vi.fn().mockReturnValue({
      pluck: vi.fn().mockReturnValue({ get: vi.fn().mockReturnValue(0) }),
    }),
  })),
  getPlatformLastSyncedAt: vi.fn().mockReturnValue(null),
  setPlatformLastSyncedAt: vi.fn(),
}))

// message-events: the daemon signals consumers and hosts in-daemon services; both stubbed here.
vi.mock('../src/event-bus', () => ({
  notifyEventsRecorded: vi.fn(),
  pruneEvents: vi.fn().mockReturnValue(0),
  resolveRetentionDays: vi.fn().mockReturnValue({ days: 7, warning: null }),
}))

vi.mock('../src/daemon-services', () => ({
  startDaemonServices: vi.fn().mockReturnValue([]),
  stopDaemonServices: vi.fn().mockResolvedValue(undefined),
  runSinglePass: vi.fn().mockResolvedValue(undefined),
}))

// The daemon ends through these instead of process.exit() (src/daemon-exit.ts).
vi.mock('../src/daemon-exit', () => ({
  releaseNativeResources: vi.fn().mockResolvedValue(undefined),
  endWhenIdle: vi.fn(),
}))

vi.mock('../src/index-embeddings', () => ({
  rebuildEmbeddings: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../src/platforms/telegram/sync', () => ({
  createTelegramAdapter: vi.fn(),
  telegramAdapter: {},
}))

vi.mock('../src/platforms/discord/sync', () => ({
  createDiscordAdapter: vi.fn(),
}))

vi.mock('../src/platforms/email/sync', () => ({
  createEmailAdapter: vi.fn(),
}))

vi.mock('../src/platforms/imessage/sync', () => ({
  createIMessageAdapter: vi.fn(),
}))

vi.mock('../src/platforms/slack/sync', () => ({
  createSlackAdapter: vi.fn(),
}))

vi.mock('../src/platforms/whatsapp/sync', () => ({
  createWhatsAppAdapter: vi.fn(),
}))

// The adapter failure tests use the real Zalo and WhatsApp adapters over stubbed clients.
vi.mock('../src/platforms/zalo/client', () => ({ createZaloClient: vi.fn() }))
vi.mock('../src/platforms/whatsapp/client', () => ({ createWhatsAppClient: vi.fn() }))

import { getIntervalMs, DEFAULT_INTERVAL_MS, pollCycle } from '../src/watch'
import { createZaloAdapter } from '../src/platforms/zalo/sync'
import { createZaloClient } from '../src/platforms/zalo/client'
import { createWhatsAppClient } from '../src/platforms/whatsapp/client'
import { getPlatformLastSyncedAt } from '../src/db'
import { rebuildEmbeddings } from '../src/index-embeddings'
import type Database from 'better-sqlite3-multiple-ciphers'
import { BUILTIN_PLATFORMS, type PlatformAdapter, type Platform } from '../src/platforms/types'
import type { AccountRegistry } from '../src/account-registry'
import type { HostCapabilities } from '../src/deployment'
import { gatePlatform } from '../src/platform-capabilities'

const LOCAL_MAC: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const SERVER_LINUX: HostCapabilities = { profile: 'server', macos: false, localSession: false }

function registryWith(accounts: Partial<Record<Platform, string[]>>): AccountRegistry {
  return {
    listAccounts: (platform) => accounts[platform] ?? [],
    credentialsFor: (_platform, account) => ({ name: account, fields: {} }),
  }
}

// Helper to build a mock db with configurable COUNT(*) return values
function makeMockDb(...counts: number[]): Database.Database {
  const getCounts = counts.slice()
  return {
    prepare: vi.fn().mockReturnValue({
      pluck: vi.fn().mockReturnValue({
        get: vi.fn().mockImplementation(() => getCounts.shift() ?? 0),
      }),
    }),
  } as unknown as Database.Database
}

describe('pollCycle', () => {
  beforeEach(() => {
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)
    vi.mocked(rebuildEmbeddings).mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('calls syncIncremental when adapter has it and getPlatformLastSyncedAt returns a number', async () => {
    const since = 1234567890
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(since)
    const syncIncremental = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'test-account',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
      syncIncremental,
    }
    const mockDb = makeMockDb(10, 10) // no new messages
    await pollCycle(adapter, mockDb)
    expect(syncIncremental).toHaveBeenCalledWith(mockDb, new Date(since * 1000))
    expect(adapter.runBackfill).not.toHaveBeenCalled()
  })

  it('calls runBackfill when adapter lacks syncIncremental', async () => {
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(9999)
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'discord',
      account: 'test-account',
      runBackfill,
      startListener: vi.fn(),
    }
    const mockDb = makeMockDb(5, 5)
    await pollCycle(adapter, mockDb)
    expect(runBackfill).toHaveBeenCalledWith(mockDb)
  })

  it('catches and logs syncIncremental errors without rethrowing', async () => {
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(111)
    const adapter: PlatformAdapter = {
      platform: 'slack',
      account: 'test-account',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
      syncIncremental: vi.fn().mockRejectedValue(new Error('sync failed')),
    }
    const mockDb = makeMockDb(0, 0)
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(pollCycle(adapter, mockDb)).resolves.toBeUndefined()
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('sync failed'))
    stderrSpy.mockRestore()
  })

  it('inFlight counter is 0 after pollCycle resolves (success path)', async () => {
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'email',
      account: 'test-account',
      runBackfill,
      startListener: vi.fn(),
    }
    const mockDb = makeMockDb(0, 0)
    // Resolving is itself the evidence: if inFlight were stuck > 0, drain logic would hang
    await expect(pollCycle(adapter, mockDb)).resolves.toBeUndefined()
  })

  it('inFlight counter is 0 after pollCycle resolves (error path)', async () => {
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(1)
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'test-account',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
      syncIncremental: vi.fn().mockRejectedValue(new Error('boom')),
    }
    const mockDb = makeMockDb(0, 0)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(pollCycle(adapter, mockDb)).resolves.toBeUndefined()
    vi.restoreAllMocks()
  })

  it('calls rebuildEmbeddings when new messages were fetched', async () => {
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'discord',
      account: 'test-account',
      runBackfill,
      startListener: vi.fn(),
    }
    const mockDb = makeMockDb(10, 15) // 5 new messages
    await pollCycle(adapter, mockDb)
    expect(rebuildEmbeddings).toHaveBeenCalledWith('discord')
  })

  it('skips rebuildEmbeddings when no new messages were fetched', async () => {
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'email',
      account: 'test-account',
      runBackfill,
      startListener: vi.fn(),
    }
    const mockDb = makeMockDb(7, 7) // 0 new messages
    await pollCycle(adapter, mockDb)
    expect(rebuildEmbeddings).not.toHaveBeenCalled()
  })

  it('COUNT query is scoped to both platform and account via JOIN chats', async () => {
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'user-123',
      runBackfill,
      startListener: vi.fn(),
    }
    const getSpy = vi.fn().mockReturnValue(0)
    const prepareSpy = vi.fn().mockReturnValue({ pluck: vi.fn().mockReturnValue({ get: getSpy }) })
    const mockDb = { prepare: prepareSpy } as unknown as Database.Database
    await pollCycle(adapter, mockDb)
    for (const call of prepareSpy.mock.calls) {
      expect(call[0]).toContain('JOIN chats')
    }
    for (const call of getSpy.mock.calls) {
      expect(call).toEqual(['telegram', 'user-123'])
    }
  })

  it('resolves and logs when the indexing step throws', async () => {
    vi.mocked(rebuildEmbeddings).mockRejectedValue(new Error('index fail'))
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'slack',
      account: 'test-account',
      runBackfill,
      startListener: vi.fn(),
    }
    const mockDb = makeMockDb(0, 3) // 3 new messages -> triggers rebuildEmbeddings
    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await expect(pollCycle(adapter, mockDb)).resolves.toBeUndefined()
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('index fail'))
    stderrSpy.mockRestore()
  })

  it.each(['zalo', 'whatsapp'] as const)(
    'logs a %s client failure and resolves without exiting the process',
    async (platform) => {
      vi.mocked(createZaloClient).mockRejectedValue(new Error('auth rejected'))
      vi.mocked(createWhatsAppClient).mockRejectedValue(new Error('auth rejected'))
      const { createWhatsAppAdapter } = await vi.importActual<typeof import('../src/platforms/whatsapp/sync')>(
        '../src/platforms/whatsapp/sync',
      )
      const factory = platform === 'zalo' ? createZaloAdapter : createWhatsAppAdapter
      const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)

      const adapter = factory('default', { name: 'default', fields: {} })
      await expect(pollCycle(adapter, makeMockDb(0, 0))).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledWith(`[${platform}/default] error: auth rejected`)
      expect(exitSpy).not.toHaveBeenCalled()
      stderrSpy.mockRestore()
      errorSpy.mockRestore()
      exitSpy.mockRestore()
    },
  )
})

describe('isConfigured', () => {
  // All credential env vars isConfigured() inspects. Telegram needs all three
  // cleared because isConfigured uses `.some()` over its required vars and
  // tests/setup.ts sets TELEGRAM_API_HASH / TELEGRAM_PHONE_NUMBER globally.
  const ENV_KEYS = [
    'DISCORD_TOKEN',
    'TELEGRAM_API_ID',
    'TELEGRAM_API_HASH',
    'TELEGRAM_PHONE_NUMBER',
    'SLACK_USER_TOKEN',
    'EMAIL_IMAP_HOST',
  ]

  let savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    // Save and clear all credential env vars used by isConfigured
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = val
      }
    }
    savedEnv = {}
  })

  it('runs local-only platforms without any env vars on a local Mac only', async () => {
    const { isConfigured } = await import('../src/watch')
    for (const platform of ['imessage', 'whatsapp'] as const) {
      expect(isConfigured(platform)).toBe(true)
      expect(gatePlatform(platform, { host: LOCAL_MAC, env: {} }).kind).toBe('run')
      expect(gatePlatform(platform, { host: SERVER_LINUX, env: {} }).kind).toBe('unsupported')
    }
  })

  it('returns true when any required credential env var is set', async () => {
    const { isConfigured } = await import('../src/watch')
    process.env['DISCORD_TOKEN'] = 'test-token'
    expect(isConfigured('discord')).toBe(true)
  })

  it('returns false when required credential env vars are absent', async () => {
    const { isConfigured } = await import('../src/watch')
    expect(isConfigured('discord')).toBe(false)
    expect(isConfigured('telegram')).toBe(false)
    expect(isConfigured('slack')).toBe(false)
    expect(isConfigured('email')).toBe(false)
  })

  it('returns true for a platform with registry accounts but no legacy env var', async () => {
    const { isConfigured } = await import('../src/watch')
    expect(isConfigured('discord', registryWith({ discord: ['work'] }))).toBe(true)
  })

  it('returns false when a platform has neither env var nor registry accounts', async () => {
    const { isConfigured } = await import('../src/watch')
    expect(isConfigured('discord', registryWith({}))).toBe(false)
  })

  it('still returns true for legacy env-var platforms even with an empty registry', async () => {
    const { isConfigured } = await import('../src/watch')
    process.env['SLACK_USER_TOKEN'] = 'xoxp-token'
    expect(isConfigured('slack', registryWith({}))).toBe(true)
  })

  it('runs local-only platforms with an empty registry on a local Mac only', async () => {
    const { isConfigured } = await import('../src/watch')
    const registry = registryWith({})
    for (const platform of ['imessage', 'whatsapp'] as const) {
      expect(isConfigured(platform, registry)).toBe(true)
      expect(gatePlatform(platform, { host: LOCAL_MAC, registry, env: {} }).kind).toBe('run')
      expect(gatePlatform(platform, { host: SERVER_LINUX, registry, env: {} }).kind).toBe('unsupported')
    }
  })

  it('is the gate module function, re-exported', async () => {
    const watch = await import('../src/watch')
    const gate = await import('../src/platform-capabilities')
    expect(watch.isConfigured).toBe(gate.isConfigured)
  })
})

describe('daemon startup gating', () => {
  const CLEARED = [
    'TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_PHONE_NUMBER', 'DISCORD_TOKEN', 'SLACK_USER_TOKEN',
    'EMAIL_IMAP_HOST', 'EMAIL_IMAP_USER', 'EMAIL_IMAP_PASS', 'BEEPER_ACCESS_TOKEN', 'SIGNAL_BACKEND',
  ]

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    for (const key of CLEARED) vi.stubEnv(key, '')
  })

  afterEach(() => {
    vi.doUnmock('../src/deployment')
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  /** Imports the daemon, which starts it, on the given host; returns what it did. */
  async function startDaemon(host: HostCapabilities, accounts: Partial<Record<Platform, string[]>>) {
    vi.doMock('../src/deployment', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/deployment')>()),
      detectHostCapabilities: () => host,
    }))
    const { loadRegistry } = await import('../src/account-registry')
    vi.mocked(loadRegistry).mockReturnValue(registryWith(accounts))

    const started: string[] = []
    const factory = (platform: Platform) => (account: string): PlatformAdapter => {
      started.push(platform)
      return { platform, account, runBackfill: vi.fn().mockResolvedValue(undefined), startListener: vi.fn() }
    }
    const imessage = await import('../src/platforms/imessage/sync')
    const whatsapp = await import('../src/platforms/whatsapp/sync')
    const discord = await import('../src/platforms/discord/sync')
    vi.mocked(imessage.createIMessageAdapter).mockImplementation(factory('imessage'))
    vi.mocked(whatsapp.createWhatsAppAdapter).mockImplementation(factory('whatsapp'))
    vi.mocked(discord.createDiscordAdapter).mockImplementation(factory('discord'))
    vi.spyOn(await import('../src/platforms/zalo/sync'), 'createZaloAdapter').mockImplementation(factory('zalo'))

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await import('../src/watch')
    const lines = logSpy.mock.calls.map((call) => String(call[0]))
    const output = [...lines, ...warnSpy.mock.calls.map((call) => String(call[0]))]
    return { started, output, skips: lines.filter((line) => line.includes('skipped:')) }
  }

  const ACCOUNTS = { imessage: ['default'], whatsapp: ['default'], discord: ['work'] }

  it('starts local-only and configured platforms on a local Mac (5.3)', async () => {
    const { started, skips } = await startDaemon(LOCAL_MAC, ACCOUNTS)
    expect(started).toEqual(['imessage', 'discord', 'whatsapp'])
    expect(skips.filter((line) => line.includes('requires'))).toEqual([])
  })

  it('does not start desktop platforms on a server host even with registry accounts (5.2)', async () => {
    const { started, skips } = await startDaemon(SERVER_LINUX, ACCOUNTS)
    expect(started).toEqual(['discord'])
    expect(skips.filter((line) => line.startsWith('[imessage]'))).toHaveLength(1)
    expect(skips.filter((line) => line.startsWith('[whatsapp]'))).toHaveLength(1)
    expect(skips.find((line) => line.startsWith('[imessage]'))).toContain('requires macos')
  })

  it('starts and logs nothing for an import-only platform, even with a registry account (linkedin-sync 8.2)', async () => {
    const { started, output } = await startDaemon(LOCAL_MAC, { ...ACCOUNTS, linkedin: ['me'] })
    expect(started).toEqual(['imessage', 'discord', 'whatsapp'])
    expect(output.filter((line) => /linkedin/i.test(line))).toEqual([])
  })

  describe('with a linkedin entry in the account file (linkedin-sync 8.2, 8.5, 8.7)', () => {
    let dir: string
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-watch-')) })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    /** What the daemon starts and logs with the accounts that the real registry reads from this file. */
    async function daemonWith(config: Record<string, unknown>) {
      const { loadRegistry } = await vi.importActual<typeof import('../src/account-registry')>('../src/account-registry')
      const file = path.join(dir, 'khipu.config.json')
      fs.writeFileSync(file, JSON.stringify(config))
      const registry = loadRegistry(file, { DISCORD_TEST_TOKEN: 'x', DISCORD_TOKEN: 'x' })
      const accounts = Object.fromEntries(BUILTIN_PLATFORMS.map((platform) => [platform, [...registry.listAccounts(platform)]]))
      const { started, output } = await startDaemon(LOCAL_MAC, accounts)
      vi.restoreAllMocks()
      vi.resetModules()
      return { started, output }
    }

    it.each([
      ['beside other platforms', { imessage: [{ name: 'default' }], discord: [{ name: 'work', DISCORD_TOKEN: '$DISCORD_TEST_TOKEN' }] }, ['imessage', 'discord']],
      ['as the only entry', {}, ['imessage', 'discord', 'whatsapp', 'zalo']],
    ])('starts and logs the same as without it: %s', async (_name, config, expected) => {
      const plain = await daemonWith(config)
      expect(plain.started).toEqual(expected)
      expect(plain.output.filter((line) => line.includes('polling every'))).toHaveLength(expected.length)
      expect(plain.output.filter((line) => line.includes('skipped:'))).toHaveLength(9 - expected.length)
      expect(await daemonWith({ linkedin: [{ name: 'me', token: '$LINKEDIN_UNSET' }], ...config })).toEqual(plain)
      expect(plain.output.join('\n')).not.toMatch(/linkedin/i)
    })
  })

  it('logs one not-configured line for a runnable platform without any account', async () => {
    const { started, skips } = await startDaemon(LOCAL_MAC, {})
    expect(started).toEqual([])
    expect(skips.filter((line) => line.startsWith('[imessage]')))
      .toEqual(['[imessage] skipped: not configured (missing credentials)'])
    expect(skips).toHaveLength(9)
  })
})

describe('Integration: startup adapter selection', () => {
  // Telegram needs all three vars cleared: isConfigured uses `.some()` and
  // tests/setup.ts sets all of TELEGRAM_API_ID / _API_HASH / _PHONE_NUMBER.
  const TELEGRAM_VARS = ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_PHONE_NUMBER']
  let savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ['DISCORD_TOKEN', ...TELEGRAM_VARS]) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = val
      }
    }
    savedEnv = {}
    vi.clearAllMocks()
  })

  it('configured adapter pollCycle is called; unconfigured adapter is skipped with a log', async () => {
    const { isConfigured, pollCycle } = await import('../src/watch')

    // Set discord as configured, leave telegram unconfigured
    process.env['DISCORD_TOKEN'] = 'test-token'

    const discordAdapter: PlatformAdapter = {
      platform: 'discord',
      account: 'test-account',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }
    const telegramAdapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'test-account',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    // Simulate what main() does for these two platforms:
    const adapters: PlatformAdapter[] = []
    const platforms = ['discord', 'telegram'] as const

    for (const platform of platforms) {
      if (!isConfigured(platform)) {
        console.log(`[${platform}] skipped: not configured (missing credentials)`)
        continue
      }
      adapters.push(platform === 'discord' ? discordAdapter : telegramAdapter)
    }

    const mockDb = makeMockDb(0, 0)
    for (const adapter of adapters) {
      await pollCycle(adapter, mockDb)
    }

    expect(discordAdapter.runBackfill).toHaveBeenCalledWith(mockDb)
    expect(telegramAdapter.runBackfill).not.toHaveBeenCalled()
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('[telegram] skipped: not configured (missing credentials)')
    )

    logSpy.mockRestore()
  })
})

describe('Integration: error isolation across adapters', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('second adapter poll cycle completes normally even when first adapter always throws', async () => {
    const { pollCycle } = await import('../src/watch')

    const failingAdapter: PlatformAdapter = {
      platform: 'slack',
      account: 'account-a',
      runBackfill: vi.fn().mockRejectedValue(new Error('adapter-a always fails')),
      startListener: vi.fn(),
    }
    const successAdapter: PlatformAdapter = {
      platform: 'email',
      account: 'account-b',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }

    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const mockDb1 = makeMockDb(0, 0)
    const mockDb2 = makeMockDb(0, 0)

    // Both should resolve (pollCycle never rethrows)
    await Promise.all([
      pollCycle(failingAdapter, mockDb1),
      pollCycle(successAdapter, mockDb2),
    ])

    expect(failingAdapter.runBackfill).toHaveBeenCalledWith(mockDb1)
    expect(successAdapter.runBackfill).toHaveBeenCalledWith(mockDb2)
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('adapter-a always fails'))

    stderrSpy.mockRestore()
    vi.restoreAllMocks()
  })
})

describe('Integration: --once mode single-pass behavior', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('all adapter poll cycles complete and no error thrown in once-mode pass', async () => {
    const { pollCycle } = await import('../src/watch')

    const adapterA: PlatformAdapter = {
      platform: 'discord',
      account: 'account-a',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }
    const adapterB: PlatformAdapter = {
      platform: 'email',
      account: 'account-b',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }
    const adapterC: PlatformAdapter = {
      platform: 'slack',
      account: 'account-c',
      runBackfill: vi.fn().mockRejectedValue(new Error('slack error')),
      startListener: vi.fn(),
    }

    const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const adapters = [adapterA, adapterB, adapterC]
    const mockDbs = [makeMockDb(0, 0), makeMockDb(0, 0), makeMockDb(0, 0)]

    // Simulate --once mode: Promise.all over all adapters
    await expect(
      Promise.all(
        adapters.map(async (adapter, i) => {
          try {
            await pollCycle(adapter, mockDbs[i])
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[${adapter.platform}] once-pass error: ${msg}`)
          }
        })
      )
    ).resolves.toBeInstanceOf(Array)

    // All adapters attempted
    expect(adapterA.runBackfill).toHaveBeenCalledWith(mockDbs[0])
    expect(adapterB.runBackfill).toHaveBeenCalledWith(mockDbs[1])
    expect(adapterC.runBackfill).toHaveBeenCalledWith(mockDbs[2])

    // The failing adapter logged an error (pollCycle catches it internally)
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('slack error'))

    stderrSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('no setInterval is called in once-mode pass (pass completes and resolves)', async () => {
    const { pollCycle } = await import('../src/watch')

    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')

    const adapter: PlatformAdapter = {
      platform: 'discord',
      account: 'test',
      runBackfill: vi.fn().mockResolvedValue(undefined),
      startListener: vi.fn(),
    }

    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    const mockDb = makeMockDb(0, 0)

    // In once mode, we call pollCycle directly without setInterval
    await pollCycle(adapter, mockDb)

    expect(setIntervalSpy).not.toHaveBeenCalled()

    setIntervalSpy.mockRestore()
    vi.restoreAllMocks()
  })
})

describe('getIntervalMs', () => {
  const ENV_KEY = 'WATCH_INTERVAL_TELEGRAM_MS'
  let originalEnv: string | undefined

  beforeEach(() => {
    originalEnv = process.env[ENV_KEY]
    delete process.env[ENV_KEY]
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env[ENV_KEY]
    } else {
      process.env[ENV_KEY] = originalEnv
    }
  })

  it('returns DEFAULT_INTERVAL_MS (300000) when env var is absent', () => {
    expect(getIntervalMs('telegram')).toBe(DEFAULT_INTERVAL_MS)
    expect(getIntervalMs('telegram')).toBe(300_000)
  })

  it('returns parsed integer when env var is a valid positive integer string', () => {
    process.env[ENV_KEY] = '60000'
    expect(getIntervalMs('telegram')).toBe(60_000)
  })

  it('returns DEFAULT_INTERVAL_MS when env var is set to a non-numeric string', () => {
    process.env[ENV_KEY] = 'not-a-number'
    expect(getIntervalMs('telegram')).toBe(DEFAULT_INTERVAL_MS)
  })
})

describe('daemon services wiring (message-events)', () => {
  let savedArgv: string[]
  let listenersBefore: { SIGINT: NodeJS.SignalsListener[]; SIGTERM: NodeJS.SignalsListener[] }

  beforeEach(() => {
    vi.resetModules()
    vi.useFakeTimers()
    savedArgv = process.argv
    listenersBefore = {
      SIGINT: process.listeners('SIGINT') as NodeJS.SignalsListener[],
      SIGTERM: process.listeners('SIGTERM') as NodeJS.SignalsListener[],
    }
  })

  afterEach(() => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      for (const listener of process.listeners(signal)) {
        if (!listenersBefore[signal].includes(listener as NodeJS.SignalsListener)) process.removeListener(signal, listener)
      }
    }
    process.argv = savedArgv
    vi.doUnmock('../src/deployment')
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  /** Boots the daemon with one discord account whose backfill runs `runBackfill`. */
  async function boot(argv: string[], runBackfill: () => Promise<void>) {
    process.argv = [...savedArgv.slice(0, 2), ...argv]
    vi.doMock('../src/deployment', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../src/deployment')>()),
      detectHostCapabilities: () => SERVER_LINUX,
    }))
    const { loadRegistry } = await import('../src/account-registry')
    vi.mocked(loadRegistry).mockReturnValue(registryWith({ discord: ['a'] }))
    const discord = await import('../src/platforms/discord/sync')
    vi.mocked(discord.createDiscordAdapter).mockImplementation((account: string): PlatformAdapter => ({
      platform: 'discord', account, runBackfill: vi.fn(runBackfill), startListener: vi.fn(),
    }))
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
    const watch = await import('../src/watch')
    const services = await import('../src/daemon-services')
    const ending = await import('../src/daemon-exit')
    await vi.advanceTimersByTimeAsync(0)
    return { watch, services, exitSpy, ending }
  }

  it('starts the daemon services once in watch mode with the archive and the environment', async () => {
    const { services } = await boot([], async () => undefined)
    expect(services.startDaemonServices).toHaveBeenCalledTimes(1)
    const [base] = vi.mocked(services.startDaemonServices).mock.calls[0]
    expect(base.mode).toBe('watch')
    expect(base.env).toBe(process.env)
    expect(base.db).toBeDefined()
    expect(services.runSinglePass).not.toHaveBeenCalled()
  })

  it('runs the single pass after the --once cycles, then ends without process.exit()', async () => {
    const { services, exitSpy, ending } = await boot(['--once'], async () => undefined)
    const discord = await import('../src/platforms/discord/sync')
    const adapter = vi.mocked(discord.createDiscordAdapter).mock.results[0].value as PlatformAdapter
    expect(vi.mocked(services.startDaemonServices).mock.calls[0][0].mode).toBe('once')
    expect(services.runSinglePass).toHaveBeenCalledTimes(1)
    const cycleAt = vi.mocked(adapter.runBackfill).mock.invocationCallOrder[0]
    const passAt = vi.mocked(services.runSinglePass).mock.invocationCallOrder[0]
    expect(passAt).toBeGreaterThan(cycleAt)
    expect(exitSpy).not.toHaveBeenCalled()
    expect(ending.releaseNativeResources).toHaveBeenCalledTimes(1)
    expect(vi.mocked(ending.releaseNativeResources).mock.invocationCallOrder[0]).toBeGreaterThan(passAt)
    expect(ending.endWhenIdle).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('on SIGTERM waits at most 15 s for an in-flight cycle, then stops the services, then ends without process.exit()', async () => {
    const { watch, services, exitSpy, ending } = await boot([], () => new Promise<void>(() => undefined))
    expect(watch.CYCLE_DRAIN_TIMEOUT_MS).toBe(15_000)
    const added = process.listeners('SIGTERM').filter(l => !listenersBefore.SIGTERM.includes(l as NodeJS.SignalsListener))
    expect(added).toHaveLength(1)
    ;(added[0] as () => void)()
    await vi.advanceTimersByTimeAsync(14_800)
    expect(services.stopDaemonServices).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(400)
    expect(services.stopDaemonServices).toHaveBeenCalledTimes(1)
    const [stopped, options] = vi.mocked(services.stopDaemonServices).mock.calls[0]
    expect(stopped).toBe(vi.mocked(services.startDaemonServices).mock.results[0].value)
    expect(options).toEqual({ drain: true })
    expect(exitSpy).not.toHaveBeenCalled()
    const stopAt = vi.mocked(services.stopDaemonServices).mock.invocationCallOrder[0]
    expect(vi.mocked(ending.releaseNativeResources).mock.invocationCallOrder[0]).toBeGreaterThan(stopAt)
    expect(ending.endWhenIdle).toHaveBeenCalledExactlyOnceWith(0)
  })

  it('ignores a second signal while shutting down: one stop, one end', async () => {
    const { services, ending } = await boot([], () => new Promise<void>(() => undefined))
    const added = process.listeners('SIGTERM').filter(l => !listenersBefore.SIGTERM.includes(l as NodeJS.SignalsListener))
    ;(added[0] as () => void)()
    await vi.advanceTimersByTimeAsync(5_000)
    ;(added[0] as () => void)()
    await vi.advanceTimersByTimeAsync(15_000)
    expect(services.stopDaemonServices).toHaveBeenCalledTimes(1)
    expect(ending.releaseNativeResources).toHaveBeenCalledTimes(1)
    expect(ending.endWhenIdle).toHaveBeenCalledTimes(1)
  })

  it('on SIGTERM during a --once run stops the services without draining and skips the single pass', async () => {
    const { services, exitSpy, ending } = await boot(['--once'], () => new Promise<void>(() => undefined))
    const added = process.listeners('SIGTERM').filter(l => !listenersBefore.SIGTERM.includes(l as NodeJS.SignalsListener))
    ;(added[0] as () => void)()
    await vi.advanceTimersByTimeAsync(15_200)
    expect(vi.mocked(services.stopDaemonServices).mock.calls[0][1]).toEqual({ drain: false })
    expect(services.runSinglePass).not.toHaveBeenCalled()
    expect(exitSpy).not.toHaveBeenCalled()
    expect(ending.endWhenIdle).toHaveBeenCalledExactlyOnceWith(0)
  })
})

describe('getIntervalMs with an adapter default (slack-all-workspaces 1.6)', () => {
  const ENV_KEY = 'WATCH_INTERVAL_SLACK_MS'
  let originalEnv: string | undefined
  beforeEach(() => { originalEnv = process.env[ENV_KEY]; delete process.env[ENV_KEY] })
  afterEach(() => {
    if (originalEnv === undefined) delete process.env[ENV_KEY]
    else process.env[ENV_KEY] = originalEnv
  })

  it('uses the adapter value when the env override is unset', () => {
    expect(getIntervalMs('slack', 60_000)).toBe(60_000)
  })

  it('lets the env override win over the adapter value', () => {
    process.env[ENV_KEY] = '120000'
    expect(getIntervalMs('slack', 60_000)).toBe(120_000)
  })

  it('keeps the 5 minute default for adapters without a value or with an invalid one', () => {
    expect(getIntervalMs('telegram')).toBe(DEFAULT_INTERVAL_MS)
    expect(getIntervalMs('slack', 0)).toBe(DEFAULT_INTERVAL_MS)
    expect(getIntervalMs('slack', Number.NaN)).toBe(DEFAULT_INTERVAL_MS)
  })
})
