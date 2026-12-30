// LinkedIn is imported, never synced: every sync path, the status and the doctor leave it out,
// and no plugin can take its name. The daemon's own case is in tests/watch.test.ts, which holds
// the opt-in and the mocks that importing src/watch.ts needs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as db from '../src/db'
import { openArchiveReadOnly } from '../src/db-readonly'
import * as accountRegistry from '../src/account-registry'
import type { AccountRegistry } from '../src/account-registry'
import type { HostCapabilities } from '../src/deployment'
import { runDoctor, type DoctorDeps } from '../src/doctor'
import * as archiveChecks from '../src/doctor/archive-checks'
import { runSyncStatus } from '../src/khipu-sync-status'
import { PLATFORM_REQUIREMENTS, gatePlatform, hostRefusal, isConfigured, requirementFor } from '../src/platform-capabilities'
import {
  BUILTIN_PLATFORMS,
  IMPORT_ONLY_PLATFORMS,
  SYNCED_PLATFORMS,
  isBuiltinPlatform,
  isImportOnlyPlatform,
  withoutImportOnlyKeys,
} from '../src/platforms/types'
import { describeSkip } from '../src/plugins/loader'
import { createPlatformRegistry, createPlatformRegistryForEnv } from '../src/plugins/platform-registry'
import { PLATFORMS, runAllPlatforms } from '../src/sync-all'
import { createPluginRunDir, type PluginRunDir, type PluginRunDirOptions } from './helpers/plugin-run-dir'

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}))

const SYNCED = ['telegram', 'imessage', 'discord', 'slack', 'email', 'whatsapp', 'signal', 'facebook', 'zalo']
const LOCAL_MAC: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const AT = 1705320000
/** Accounts as an owner could list them, with a LinkedIn entry that means nothing to a sync. */
const CONFIG = { telegram: [{ name: 'main' }], linkedin: [{ name: 'me', token: '$LINKEDIN_UNSET' }] }

let run: PluginRunDir
let savedKey: string | undefined

beforeEach(() => {
  savedKey = process.env['DB_KEY']
  delete process.env['DB_KEY']
})

afterEach(() => {
  vi.restoreAllMocks()
  run?.cleanup()
  if (savedKey !== undefined) process.env['DB_KEY'] = savedKey
})

/** A run directory whose archive holds one LinkedIn message. */
function runDirWithArchive(options: PluginRunDirOptions = {}): void {
  run = createPluginRunDir(options)
  const database = db.initDb(run.dbPath)
  const chat_id = db.upsertChat({
    external_id: 'c', account: 'default', name: 'Example Person', type: 'user', username: null, platform: 'linkedin',
  })
  db.insertMessage({
    external_id: 'm', chat_id, sender_id: null, sender_name: null, text: 'hello', type: 'text',
    timestamp: AT, is_sender: 0, reply_to_external_id: null, platform: 'linkedin',
  })
  database.close()
}

describe('platform lists', () => {
  it('has linkedin as the only import-only name, after the synced names in their order', () => {
    expect(SYNCED_PLATFORMS).toEqual(SYNCED)
    expect(IMPORT_ONLY_PLATFORMS).toEqual(['linkedin'])
    expect(BUILTIN_PLATFORMS).toEqual([...SYNCED, 'linkedin'])
    expect(PLATFORMS).toEqual(SYNCED)
  })

  it('tells an import-only name from a synced or unknown one', () => {
    expect(isBuiltinPlatform('linkedin')).toBe(true)
    expect(['linkedin', 'telegram', 'echo-test', 'constructor'].filter(isImportOnlyPlatform)).toEqual(['linkedin'])
  })

  it('removes import-only keys from a configuration object and leaves the original as it was', () => {
    const raw = { linkedin: [1], telegram: [2], 'echo-test': [3] }
    expect(withoutImportOnlyKeys(raw)).toEqual({ telegram: [2], 'echo-test': [3] })
    expect(raw).toEqual({ linkedin: [1], telegram: [2], 'echo-test': [3] })
    expect(withoutImportOnlyKeys({ linkedin: [1] })).toEqual({})
  })
})

describe('host and credential rules', () => {
  const noAccounts: AccountRegistry = { listAccounts: () => [], credentialsFor: () => { throw new Error('none') } }

  it('has rules for the synced names only', () => {
    expect(Object.keys(PLATFORM_REQUIREMENTS).sort()).toEqual([...SYNCED].sort())
  })

  it('refuses an import-only name with a clear error', () => {
    const message = /linkedin is imported, not synced/
    expect(() => requirementFor('linkedin', {})).toThrow(message)
    expect(() => isConfigured('linkedin', noAccounts, {})).toThrow(message)
    expect(() => gatePlatform('linkedin', { env: {}, host: LOCAL_MAC, registry: noAccounts })).toThrow(message)
    expect(() => hostRefusal('linkedin', { env: {}, host: LOCAL_MAC })).toThrow(message)
  })
})

describe('platform registry', () => {
  it('lists the synced built-ins, then the plugins, and still knows that linkedin exists', () => {
    run = createPluginRunDir({ plugins: ['echo'] })
    const registry = createPlatformRegistry({ env: run.env, cwd: run.dir, host: LOCAL_MAC })
    expect(registry.syncedPlatforms()).toEqual([...SYNCED, 'echo-test'])
    expect(registry.allPlatforms()).toEqual([...SYNCED, 'linkedin', 'echo-test'])
    expect(registry.parsePlatform('linkedin')).toBe('linkedin')
  })

  it('refuses a plugin named linkedin with the built-in conflict report (8.6)', () => {
    run = createPluginRunDir({ plugins: [{ entry: '/p/linkedin' }, 'echo'] })
    const registry = createPlatformRegistryWithLinkedInPlugin()
    expect(registry.pluginPlatforms()).toEqual(['echo-test'])
    expect(registry.isPluginPlatform('linkedin')).toBe(false)
    expect(registry.report.skipped).toEqual([{ folder: '/p/linkedin', reason: { kind: 'builtin-conflict', name: 'linkedin' } }])
    expect(describeSkip(registry.report.skipped[0])).toBe('/p/linkedin: platform name "linkedin" is a built-in platform or a reserved name')
  })

  function createPlatformRegistryWithLinkedInPlugin() {
    const plugin = (platform: string) => ({
      apiVersion: 1, platform, requirement: 'network', isConfigured: () => true, createAdapter: () => ({ runBackfill: async () => {} }),
    })
    return createPlatformRegistry({
      env: run.env,
      cwd: run.dir,
      host: LOCAL_MAC,
      folderExists: () => true,
      requireModule: (folder) => plugin(folder === '/p/linkedin' ? 'linkedin' : 'echo-test'),
    })
  }
})

describe('full sync (8.2)', () => {
  it('starts one child per synced platform and never mentions linkedin', async () => {
    const started: string[] = []
    vi.mocked(spawn).mockImplementation(((_node: string, args: string[]) => {
      started.push(args[1])
      const child = new EventEmitter()
      void Promise.resolve().then(() => child.emit('close', 0))
      return child
    }) as unknown as typeof spawn)
    const printed: unknown[] = []
    for (const method of ['log', 'warn', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args) })
    }
    run = createPluginRunDir({ config: CONFIG })
    const platforms = createPlatformRegistryForEnv(run.env, run.dir)

    expect(await runAllPlatforms([], { env: {}, host: LOCAL_MAC, platforms })).toBe(false)
    expect(started).toEqual(SYNCED.map((platform) => `src/platforms/${platform}/sync.ts`))
    expect(printed).toEqual([])
  })
})

describe('sync status (8.3)', () => {
  function status(): { code: number; out: string; err: string } {
    let out = ''
    let err = ''
    const code = runSyncStatus({
      cwd: run.dir, dbPath: run.dbPath, env: { ...run.env }, out: (text) => { out += text }, err: (text) => { err += text },
    })
    return { code, out, err }
  }

  it('does not list linkedin although its messages are in the archive', () => {
    runDirWithArchive()
    const result = status()
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toContain('imessage:')
    expect(result.out).not.toMatch(/linkedin/i)
  })

  it('does not list a linkedin account of the configuration (8.5)', () => {
    runDirWithArchive({ config: CONFIG })
    expect(status()).toEqual({ code: 0, out: '\ntelegram:\n  main: never\n', err: '' })
  })

  it('asks for the synced platforms only, even if the account registry knew a linkedin account', () => {
    runDirWithArchive()
    const everywhere: AccountRegistry = { listAccounts: () => ['main'], credentialsFor: () => { throw new Error('unused') } }
    vi.spyOn(accountRegistry, 'loadRegistry').mockReturnValue(everywhere)
    const listed = status().out.match(/^\S+(?=:$)/gm)
    expect(listed).toEqual(SYNCED)
  })
})

describe('doctor (8.4)', () => {
  async function doctor(checks: Partial<typeof archiveChecks> = {}): Promise<string[]> {
    const lines: string[] = []
    const deps: DoctorDeps = {
      platform: 'linux',
      nodeVersion: '24.15.0',
      execPath: '/usr/bin/node',
      uid: 1000,
      projectRoot: run.dir,
      homeDir: run.dir,
      cwd: run.dir,
      env: { ...run.env, TELEGRAM_API_ID: '1' },
      launchEnv: run.env,
      now: () => new Date(AT * 1000 + 90 * 86_400_000),
      readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
      fileSize: () => null,
      readTail: () => null,
      exists: () => false,
      run: () => { throw new Error('no command expected') },
      loadArchiveChecks: async () => ({
        ...archiveChecks,
        openArchive: () => ({ kind: 'open', reader: openArchiveReadOnly(run.dbPath, undefined) }),
        ...checks,
      }),
      loadPlatforms: (env) => createPlatformRegistryForEnv(env, run.dir),
    }
    await runDoctor([], deps, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
    return lines
  }

  it('says nothing about linkedin with old linkedin messages in the archive', async () => {
    runDirWithArchive()
    const text = (await doctor()).join('\n')
    expect(text).toMatch(/freshness telegram\/default/)
    expect(text).not.toMatch(/linkedin/i)
  })

  it('says nothing about a linkedin account of the configuration (8.5)', async () => {
    runDirWithArchive({ config: CONFIG })
    const lines = await doctor()
    expect(lines.filter((line) => /\bfreshness\b/.test(line))).toEqual([expect.stringContaining('telegram/main')])
    expect(lines.join('\n')).not.toMatch(/linkedin/i)
  })

  it('asks for the accounts of the synced platforms only', async () => {
    runDirWithArchive()
    const listConfiguredAccounts = vi.fn<typeof archiveChecks.listConfiguredAccounts>(() => [])
    await doctor({ listConfiguredAccounts })
    expect(listConfiguredAccounts.mock.calls.map((call) => call[2])).toEqual([SYNCED])
  })
})
