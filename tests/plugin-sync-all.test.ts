import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'node:events'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createPlatformRegistry, type PlatformRegistry } from '../src/plugins/platform-registry'
import { pluginDaemonAdapters } from '../src/plugins/daemon-adapters'
import { getIntervalMs, intervalEnvKey, DEFAULT_INTERVAL_MS } from '../src/watch-interval'
import type { AccountRegistry } from '../src/account-registry'
import type { HostCapabilities } from '../src/deployment'
import type { PluginPlatform } from '../src/platforms/types'
import { createPluginRunDir, type FixtureName, type PluginRunDir } from './helpers/plugin-run-dir'

vi.mock('child_process', () => ({ spawn: vi.fn() }))

const LOCAL_MAC: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const LOCAL_LINUX: HostCapabilities = { profile: 'local', macos: false, localSession: true }

const NO_ACCOUNTS: AccountRegistry = {
  listAccounts: () => [],
  credentialsFor: (platform) => { throw new Error(`No accounts configured for platform "${platform}"`) },
}

function accountsOf(map: Record<string, Record<string, Record<string, string>>>): AccountRegistry {
  return {
    listAccounts: (platform) => Object.keys(map[platform] ?? {}),
    credentialsFor: (platform, account) => ({ name: account, fields: map[platform]?.[account] ?? {} }),
  }
}

function fakeChild(exitCode: number): EventEmitter {
  const child = new EventEmitter()
  void Promise.resolve().then(() => child.emit('close', exitCode))
  return child
}

let run: PluginRunDir
function registryOf(plugins: readonly FixtureName[], host: HostCapabilities = LOCAL_MAC): PlatformRegistry {
  run = createPluginRunDir({ plugins })
  return createPlatformRegistry({ env: run.env, cwd: run.dir, host })
}

afterEach(() => {
  run?.cleanup()
  vi.restoreAllMocks()
})

describe('sync all with plugins', () => {
  let spawnMock: ReturnType<typeof vi.fn>
  let scripts: string[][]

  beforeEach(async () => {
    const cp = await import('child_process')
    spawnMock = vi.mocked(cp.spawn) as unknown as ReturnType<typeof vi.fn>
    scripts = []
    spawnMock.mockImplementation((_node: string, args: string[]) => {
      scripts.push(args.slice(1))
      const isFailing = args.includes('fails-on-sync-test')
      return fakeChild(isFailing ? 1 : 0)
    })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('runs each loaded plugin through the sync entry after the built-ins, in list order', async () => {
    const platforms = registryOf(['fails-on-sync', 'throws-on-load', 'echo'])
    const { runAllPlatforms } = await import('../src/sync-all')
    const failed = await runAllPlatforms(['--force', '--account', 'work'], { env: {}, host: LOCAL_MAC, platforms })

    expect(scripts).toHaveLength(11)
    expect(scripts.slice(0, 9).every((args) => /src\/platforms\/\w+\/sync\.ts$/.test(args[0]))).toBe(true)
    expect(scripts[9]).toEqual(['src/plugins/sync-entry.ts', 'fails-on-sync-test', '--force', '--account', 'work'])
    expect(scripts[10]).toEqual(['src/plugins/sync-entry.ts', 'echo-test', '--force', '--account', 'work'])
    // The failing plugin is reported and the next one still runs.
    expect(failed).toBe(true)
    expect(console.error).toHaveBeenCalledWith('[sync-all] fails-on-sync-test failed with exit code 1')
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/^\[plugins\] skipped: .*throws-on-load: failed to load/))
  })

  it('skips a plugin whose host requirement is not met, with the usual line', async () => {
    const platforms = registryOf(['macos-only', 'echo'], LOCAL_LINUX)
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], { env: {}, host: LOCAL_LINUX, platforms })
    expect(scripts.some((args) => args.includes('macos-only-test'))).toBe(false)
    expect(scripts.some((args) => args.includes('echo-test'))).toBe(true)
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/^\[macos-only-test\] skipped: requires macos/))
  })

  it('reports nothing about plugins when none are listed', async () => {
    const platforms = registryOf([])
    const { runAllPlatforms } = await import('../src/sync-all')
    await runAllPlatforms([], { env: {}, host: LOCAL_MAC, platforms })
    expect(scripts).toHaveLength(9)
    expect(console.warn).not.toHaveBeenCalled()
  })
})

describe('daemon plugin adapters', () => {
  const lines = { log: [] as string[], error: [] as string[] }
  const io = { log: (l: string) => lines.log.push(l), error: (l: string) => lines.error.push(l) }
  beforeEach(() => {
    lines.log = []
    lines.error = []
  })

  it('runs a plugin with no config accounts as `default`, and one adapter per configured account', () => {
    const platforms = registryOf(['echo', 'fails-on-sync'])
    const byDefault = pluginDaemonAdapters({ platforms, accounts: NO_ACCOUNTS, env: { ECHO_TEST_CONFIGURED: '1' }, host: LOCAL_MAC, ...io })
    expect(byDefault.map((a) => `${a.platform}/${a.account}`)).toEqual(['echo-test/default', 'fails-on-sync-test/default'])

    const configured = pluginDaemonAdapters({
      platforms,
      accounts: accountsOf({ 'echo-test': { a: {}, b: { label: 'B' } } }),
      env: {},
      host: LOCAL_MAC,
      ...io,
    })
    expect(configured.map((a) => `${a.platform}/${a.account}`)).toEqual(['echo-test/a', 'echo-test/b', 'fails-on-sync-test/default'])
  })

  it('logs the usual skip line for an unconfigured or unsupported plugin', () => {
    const platforms = registryOf(['echo', 'macos-only'], LOCAL_LINUX)
    const adapters = pluginDaemonAdapters({ platforms, accounts: NO_ACCOUNTS, env: {}, host: LOCAL_LINUX, ...io })
    expect(adapters).toEqual([])
    expect(lines.log).toEqual([
      '[echo-test] skipped: not configured (missing credentials)',
      expect.stringMatching(/^\[macos-only-test\] skipped: requires macos/),
    ])
  })

  it('logs and skips a plugin that cannot be started, and still starts the others', () => {
    const platforms = registryOf(['fails-on-sync', 'echo'])
    const accounts: AccountRegistry = {
      listAccounts: (platform) => (platform === 'fails-on-sync-test' ? ['x'] : []),
      credentialsFor: () => { throw new Error('bad\ncredentials') },
    }
    const adapters = pluginDaemonAdapters({ platforms, accounts, env: { ECHO_TEST_CONFIGURED: '1' }, host: LOCAL_MAC, ...io })
    expect(adapters.map((a) => a.platform)).toEqual(['echo-test'])
    expect(lines.error).toEqual(['[fails-on-sync-test/x] plugin account not started: bad credentials'])
  })

  it('a failing plugin cycle does not stop the echo cycle', async () => {
    const { initDb } = await import('../src/db')
    const { runAdapterCycle } = await import('../src/watch-events')
    const db: Database.Database = initDb(':memory:')
    try {
      const platforms = registryOf(['fails-on-sync', 'echo'])
      const adapters = pluginDaemonAdapters({ platforms, accounts: NO_ACCOUNTS, env: { ECHO_TEST_CONFIGURED: '1' }, host: LOCAL_MAC, ...io })
      const results = await Promise.allSettled(adapters.map((adapter) => runAdapterCycle(adapter, db)))
      expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled'])
      const count = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE platform = 'echo-test'`).get() as { n: number }
      expect(count.n).toBe(3)
    } finally {
      db.close()
    }
  })
})

describe('daemon interval for plugin platforms', () => {
  const echo = 'echo-test' as PluginPlatform

  it('maps hyphens to underscores in the env key', () => {
    expect(intervalEnvKey(echo)).toBe('WATCH_INTERVAL_ECHO_TEST_MS')
    expect(intervalEnvKey('telegram')).toBe('WATCH_INTERVAL_TELEGRAM_MS')
  })

  it('uses the plugin default, overridden by WATCH_INTERVAL_ECHO_TEST_MS', () => {
    const platforms = registryOf(['echo'])
    const [adapter] = pluginDaemonAdapters({
      platforms,
      accounts: NO_ACCOUNTS,
      env: { ECHO_TEST_CONFIGURED: '1' },
      host: LOCAL_MAC,
      log: () => {},
      error: () => {},
    })
    expect(getIntervalMs(adapter.platform, adapter.pollIntervalMs, {})).toBe(120_000)
    expect(getIntervalMs(adapter.platform, adapter.pollIntervalMs, { WATCH_INTERVAL_ECHO_TEST_MS: '5000' })).toBe(5000)
    expect(getIntervalMs(adapter.platform, undefined, {})).toBe(DEFAULT_INTERVAL_MS)
  })
})
