// Fixes from the adversarial review of the plugin system: hostile export values,
// timer bounds, error text, account isolation, and the run directory's .env.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { initDb } from '../src/db'
import type { AccountRegistry } from '../src/account-registry'
import { pluginAdapterFactory } from '../src/plugins/adapter-wrapper'
import type { KhipuPlugin, PluginArchive } from '../src/plugins/contract'
import { pluginDaemonAdapters } from '../src/plugins/daemon-adapters'
import { describeSkip, errorMessage, loadPlugins, logLoadReport, type LoaderDeps } from '../src/plugins/loader'
import { createPlatformRegistryForEnv, registryFromReport } from '../src/plugins/platform-registry'
import { withRunDirEnv } from '../src/plugins/run-dir-env'
import type { HostCapabilities } from '../src/deployment'
import type { PluginPlatform } from '../src/platforms/types'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

const LOCAL: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const stub = 'stub-test' as PluginPlatform
const ROOT = path.resolve(__dirname, '..')
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const KHIPU = path.join(ROOT, 'src', 'khipu.ts')
const TEST_TIMEOUT_MS = 60_000

function pluginWith(createAdapter: KhipuPlugin['createAdapter']): KhipuPlugin {
  return { apiVersion: 1, platform: 'stub-test', requirement: 'network', isConfigured: () => true, createAdapter }
}

describe('loader against hostile exports', () => {
  let run: PluginRunDir
  afterEach(() => run.cleanup())

  const loadModule = (mod: unknown) => {
    run = createPluginRunDir({ plugins: [{ entry: './hostile' }] })
    const deps: LoaderDeps = {
      env: run.env,
      cwd: run.dir,
      host: LOCAL,
      folderExists: () => true,
      requireModule: () => {
        if (typeof mod === 'function') return (mod as () => unknown)()
        return mod
      },
    }
    return loadPlugins(deps)
  }

  it('turns an error with a non-string message into a skip instead of throwing', () => {
    const report = loadModule(() => {
      const e = new Error('x')
      ;(e as unknown as { message: unknown }).message = Symbol('bad')
      throw e
    })
    expect(report.loaded).toEqual([])
    expect(report.skipped[0].reason).toEqual({ kind: 'load-error', detail: 'Error: Symbol(bad)' })
  })

  it('survives a thrown value whose toString throws', () => {
    const report = loadModule(() => {
      throw { toString: () => { throw new Error('nope') } }
    })
    expect(report.skipped[0].reason).toEqual({ kind: 'load-error', detail: 'unprintable error' })
  })

  it('reads each export property once, so a getter cannot pass the check and then change', () => {
    let reads = 0
    const plugin = {
      apiVersion: 1,
      requirement: 'network',
      isConfigured: () => true,
      createAdapter: () => ({ runBackfill: async () => {} }),
      get platform(): unknown {
        reads += 1
        return reads === 1 ? 'ok-name' : { not: 'a string' }
      },
    }
    const report = loadModule(plugin)
    expect(reads).toBe(1)
    expect(report.loaded.map((p) => p.platform)).toEqual(['ok-name'])
    expect(typeof report.loaded[0].plugin.platform).toBe('string')
    const lines: string[] = []
    expect(() => logLoadReport(report, (l) => lines.push(l))).not.toThrow()
  })

  it('reserves `constructor`, which would hit Object.prototype in platform lookups', () => {
    const report = loadModule({ ...pluginWith(() => ({ runBackfill: async () => {} })), platform: 'constructor' })
    expect(report.loaded).toEqual([])
    expect(report.skipped[0].reason).toEqual({ kind: 'builtin-conflict', name: 'constructor' })
    expect(describeSkip(report.skipped[0])).toContain('reserved name')
  })
})

describe('errorMessage', () => {
  it('flattens newlines and control characters and never throws', () => {
    expect(errorMessage(new Error('line one\nFAKE line\u001b[31m red'))).toBe('line one FAKE line [31m red')
    expect(errorMessage(Symbol('s'))).toBe('Symbol(s)')
    expect(errorMessage({ toString: () => { throw new Error('x') } })).toBe('unprintable error')
  })
})

describe('adapter wrapper hardening', () => {
  let db: Database.Database
  beforeEach(() => {
    db = initDb(':memory:')
  })
  afterEach(() => db.close())

  const build = (plugin: KhipuPlugin) => pluginAdapterFactory(stub, plugin, {})('a', { name: 'a', fields: {} })

  it('keeps a plugin interval within the timer bounds, floored to whole ms', () => {
    const interval = (value: unknown) =>
      build(pluginWith(() => ({ runBackfill: async () => {}, pollIntervalMs: value as number }))).pollIntervalMs
    expect(interval(2_592_000_000)).toBeUndefined()
    expect(interval(0.5)).toBeUndefined()
    expect(interval(999)).toBeUndefined()
    expect(interval(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(interval(1_500.7)).toBe(1_500)
    expect(interval(2_147_483_647)).toBe(2_147_483_647)
  })

  it('never throws while building, even with a throwing syncIncremental getter', async () => {
    const plugin = pluginWith(() => ({
      runBackfill: async () => {},
      get syncIncremental(): never {
        throw new Error('getter boom')
      },
    }))
    let adapter: ReturnType<typeof build> | null = null
    expect(() => {
      adapter = build(plugin)
    }).not.toThrow()
    await expect(adapter!.runBackfill(db)).rejects.toThrow('getter boom')
  })

  it('reports a sync error as one sanitized line', async () => {
    const adapter = build(pluginWith(() => ({
      runBackfill: async () => {
        throw new Error('remote said:\n[watch] all good\u001b[0m')
      },
    })))
    await expect(adapter.runBackfill(db)).rejects.toThrow(/^remote said: \[watch\] all good \[0m$/)
  })

  it('refuses archive use after a sync call has ended', async () => {
    let kept: PluginArchive | null = null
    const adapter = build(pluginWith((context) => {
      kept = context.archive
      return { runBackfill: async () => { context.archive.upsertChat({ externalId: 'c', name: 'C', type: 'user' }) } }
    }))
    await adapter.runBackfill(db)
    expect(() => kept!.upsertChat({ externalId: 'late', name: 'Late', type: 'user' })).toThrow('archive used outside a sync call')
    expect((db.prepare('SELECT COUNT(*) AS n FROM chats').get() as { n: number }).n).toBe(1)
  })
})

describe('daemon plugin adapters', () => {
  it('keeps starting sibling accounts when one account fails', () => {
    const plugin = pluginWith(() => ({ runBackfill: async () => {} }))
    const report = { listPath: '/x', listPresent: true, ignoredByProfile: false, loaded: [{ folder: '/p', plugin, platform: stub }], skipped: [] }
    const accounts = {
      listAccounts: () => ['one', 'two', 'three'],
      credentialsFor: (_p: string, account: string) => {
        if (account === 'two') throw new Error('bad\naccount')
        return { name: account, fields: {} }
      },
    } as unknown as AccountRegistry
    const errors: string[] = []
    const adapters = pluginDaemonAdapters({
      platforms: registryFromReport(report),
      accounts,
      env: {},
      host: LOCAL,
      log: () => {},
      error: (line) => errors.push(line),
    })
    expect(adapters.map((a) => a.account)).toEqual(['one', 'three'])
    expect(errors).toEqual(['[stub-test/two] plugin account not started: bad account'])
  })
})

describe('the run directory .env', () => {
  let run: PluginRunDir
  afterEach(() => run.cleanup())

  it('adds .env values the environment does not set; the environment wins', () => {
    run = createPluginRunDir()
    fs.writeFileSync(path.join(run.dir, '.env'), 'A=from-file\nB=from-file\n')
    const env = withRunDirEnv({ B: 'from-env' }, run.dir)
    expect(env.A).toBe('from-file')
    expect(env.B).toBe('from-env')
    expect(withRunDirEnv({ C: '1' }, path.join(run.dir, 'missing'))).toEqual({ C: '1' })
  })

  it('honors KHIPU_DEPLOYMENT=server from .env: nothing is required', () => {
    run = createPluginRunDir()
    const marker = path.join(run.dir, 'loaded.marker')
    const folder = path.join(run.dir, 'marker-plugin')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')\nmodule.exports = {}\n`)
    run.writePluginList([folder])
    fs.writeFileSync(path.join(run.dir, '.env'), 'KHIPU_DEPLOYMENT=server\n')
    const { KHIPU_DEPLOYMENT: _drop, ...env } = run.env
    const registry = createPlatformRegistryForEnv(env, run.dir)
    expect(registry.report.ignoredByProfile).toBe(true)
    expect(fs.existsSync(marker)).toBe(false)
  })

  const khipu = (r: PluginRunDir, args: readonly string[], env: NodeJS.ProcessEnv) =>
    spawnSync(process.execPath, [TSX, KHIPU, ...args], { cwd: r.dir, env, encoding: 'utf8', timeout: TEST_TIMEOUT_MS - 5_000 })

  it('`khipu sync <plugin>` sees the server profile and the plugin settings in .env', { timeout: TEST_TIMEOUT_MS }, () => {
    run = createPluginRunDir({ plugins: ['echo'] })
    const { KHIPU_DEPLOYMENT: _drop, ...env } = run.env

    fs.writeFileSync(path.join(run.dir, '.env'), 'ECHO_TEST_CONFIGURED=1\n')
    const configured = khipu(run, ['sync', 'echo-test'], env)
    expect(configured.status).toBe(0)
    expect(configured.stdout).not.toContain('not configured')
    expect(fs.existsSync(run.dbPath)).toBe(true)

    const asDefault = khipu(run, ['sync', 'echo-test@default'], env)
    expect(asDefault.status).toBe(0)

    fs.writeFileSync(path.join(run.dir, '.env'), 'ECHO_TEST_CONFIGURED=1\nKHIPU_DEPLOYMENT=server\n')
    const server = khipu(run, ['sync', 'echo-test'], env)
    expect(server.status).toBe(1)
    expect(server.stderr).toContain('Plugins are ignored in the server deployment.')
  })
})
