// LinkedIn is imported, never synced: every sync path, the status and the doctor leave it out,
// and no plugin can take its name. The daemon's own cases are in tests/watch.test.ts, which holds
// the opt-in and the mocks that importing src/watch.ts needs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as db from '../src/db'
import { openArchiveReadOnly } from '../src/db-readonly'
import * as accountRegistry from '../src/account-registry'
import type { AccountRegistry } from '../src/account-registry'
import { main as khipu } from '../src/khipu'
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
  type Platform,
} from '../src/platforms/types'
import { buildPlan } from '../src/platforms/linkedin/export/plan'
import { readMessages } from '../src/platforms/linkedin/export/rows'
import { storePlan } from '../src/platforms/linkedin/export/store'
import { describeSkip } from '../src/plugins/loader'
import { createPlatformRegistry, createPlatformRegistryForEnv } from '../src/plugins/platform-registry'
import { PLATFORMS, runAllPlatforms } from '../src/sync-all'
import { messagesCsv } from './helpers/linkedin-export'
import { createPluginRunDir, type PluginRunDir, type PluginRunDirOptions } from './helpers/plugin-run-dir'

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}))

const SYNCED = ['telegram', 'imessage', 'discord', 'slack', 'email', 'whatsapp', 'signal', 'facebook', 'zalo']
const LOCAL_MAC: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const AT = 1705320000
const NOW = AT + 90 * 86_400
/** An entry as an owner could write it; it means nothing to a sync. */
const LINKEDIN_ENTRY = { linkedin: [{ name: 'work', token: '$LINKEDIN_UNSET' }] }
const LINKEDIN_ANSWER = 'LinkedIn is imported, not synced. Run: khipu import linkedin-export <folder-or-zip>'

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

/** Makes every child process end at once with status 0; returns the arguments each one was started with. */
function recordChildren(): string[][] {
  const started: string[][] = []
  vi.mocked(spawn).mockImplementation(((_node: string, args: string[]) => {
    started.push(args.slice(1))
    const child = new EventEmitter()
    void Promise.resolve().then(() => child.emit('close', 0))
    return child
  }) as unknown as typeof spawn)
  return started
}

/** Everything printed through the console from now on. */
function recordConsole(): unknown[] {
  const printed: unknown[] = []
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args) })
  }
  return printed
}

/** An archive with a fresh Telegram account and an old Slack one; LinkedIn messages come from a real import. */
async function createArchive(withLinkedIn: boolean): Promise<void> {
  const database = db.initDb(run.dbPath)
  try {
    for (const [platform, account, timestamp] of [['telegram', 'main', NOW - 3600], ['slack', 'work', AT]] as const) {
      const chat_id = db.upsertChat({ external_id: 'c', account, name: 'Example Chat', type: 'user', username: null, platform })
      db.insertMessage({
        external_id: 'm', chat_id, sender_id: null, sender_name: null, text: 'hello', type: 'text',
        timestamp, is_sender: 0, reply_to_external_id: null, platform,
      })
      db.setPlatformLastSyncedAt(platform, account, timestamp)
    }
    if (!withLinkedIn) return
    const file = readMessages(Buffer.from(messagesCsv([{ content: 'an old message' }])))
    if (file.kind !== 'ok') throw new Error(file.kind)
    const plan = buildPlan([file.rows], null, null)
    if (!plan.ok) throw new Error(plan.reason)
    for (const account of ['default', 'work']) expect(await storePlan(plan.plan, account)).toEqual({ added: 1, present: 0, indexComplete: true })
  } finally {
    database.close()
  }
}

function syncStatus(): { code: number; out: string; err: string } {
  let out = ''
  let err = ''
  const code = runSyncStatus({
    cwd: run.dir, dbPath: run.dbPath, env: { ...run.env }, out: (text) => { out += text }, err: (text) => { err += text },
  })
  return { code, out, err }
}

/** The whole doctor report on a Mac without the sync agent. */
async function doctor(checks: Partial<typeof archiveChecks> = {}): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = []
  const deps: DoctorDeps = {
    platform: 'darwin',
    nodeVersion: '24.15.0',
    execPath: '/usr/bin/node',
    uid: 501,
    projectRoot: run.dir,
    homeDir: run.dir,
    cwd: run.dir,
    env: run.env,
    launchEnv: run.env,
    now: () => new Date(NOW * 1000),
    readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    fileSize: () => null,
    readTail: () => null,
    exists: () => false,
    run: () => ({ status: 113, stdout: '', stderr: '' }),
    loadArchiveChecks: async () => ({
      ...archiveChecks,
      openArchive: () => ({ kind: 'open', reader: openArchiveReadOnly(run.dbPath, undefined) }),
      ...checks,
    }),
    loadPlatforms: (env) => createPlatformRegistryForEnv(env, run.dir),
  }
  const code = await runDoctor([], deps, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
  return { code, lines }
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

describe('platforms asked for by each output, even if the account registry knew a linkedin account', () => {
  it('is the synced platforms only in the sync status (8.3)', async () => {
    run = createPluginRunDir()
    await createArchive(true)
    const everywhere: AccountRegistry = { listAccounts: () => ['main'], credentialsFor: () => { throw new Error('unused') } }
    vi.spyOn(accountRegistry, 'loadRegistry').mockReturnValue(everywhere)
    expect(syncStatus().out.match(/^\S+(?=:$)/gm)).toEqual(SYNCED)
  })

  it('is the synced platforms only in the doctor (8.4)', async () => {
    run = createPluginRunDir()
    await createArchive(true)
    const listConfiguredAccounts = vi.fn<typeof archiveChecks.listConfiguredAccounts>(() => [])
    await doctor({ listConfiguredAccounts })
    expect(listConfiguredAccounts.mock.calls.map((call) => call[2])).toEqual([SYNCED])
  })
})

describe('LinkedIn in the archive and in the configuration (8.1 to 8.5, 8.7)', () => {
  /** One situation: the account file (null for none) and whether the archive holds LinkedIn messages. */
  interface Situation { readonly config: Record<string, unknown> | null; readonly archive: boolean }

  const ENV = { TELEGRAM_API_ID: '1', SLACK_TEST_TOKEN: 'x', ECHO_TEST_CONFIGURED: '1' }
  const ACCOUNTS = { telegram: [{ name: 'main' }], slack: [{ name: 'work', SLACK_USER_TOKEN: '$SLACK_TEST_TOKEN' }] }

  /** Runs `use` in a new run directory for the situation; the directory's own path is replaced in the result. */
  async function inSituation<T>({ config, archive }: Situation, use: () => Promise<T>): Promise<T> {
    run = createPluginRunDir({ config: config ?? undefined, plugins: ['echo'], env: ENV })
    const previousCwd = process.cwd()
    process.chdir(run.dir)
    try {
      await createArchive(archive)
      return JSON.parse(JSON.stringify(await use()).replaceAll(run.dir, '<run>')) as T
    } finally {
      process.chdir(previousCwd)
      run.cleanup()
      vi.restoreAllMocks()
    }
  }

  /** What each platform's own sync script would read from the account file, or the error that stops it. */
  function accountsRead(platforms: readonly Platform[]): unknown {
    try {
      const registry = accountRegistry.loadRegistry(run.configPath, run.env)
      return platforms.flatMap((platform) =>
        registry.listAccounts(platform).map((account) => [platform, registry.credentialsFor(platform, account)]))
    } catch (err) {
      return (err as Error).message
    }
  }

  /** Every output that must not know LinkedIn. */
  async function outputs() {
    const children = recordChildren()
    const printed = recordConsole()
    const platforms = createPlatformRegistryForEnv(run.env, run.dir)
    const npmRunSync = { failed: await runAllPlatforms([], { env: run.env, host: LOCAL_MAC, platforms }), children: children.splice(0) }
    const khipuSyncAll = { code: await khipu(['sync', 'all'], run.env, () => null), children: children.splice(0) }
    return { npmRunSync, khipuSyncAll, printed, accounts: accountsRead(platforms.allPlatforms()), status: syncStatus(), doctor: await doctor() }
  }

  async function answers() {
    const children = recordChildren()
    const printed = recordConsole()
    const codes: number[] = []
    for (const target of ['linkedin', 'linkedin@work', 'linkedin@other']) codes.push(await khipu(['sync', target], run.env, () => null))
    return { codes, printed, children }
  }

  const CASES: readonly (readonly [string, Record<string, unknown> | null])[] = [
    ['no account file', null],
    ['LinkedIn beside other platforms', ACCOUNTS],
    ['LinkedIn beside an account whose own variable is unset', { ...ACCOUNTS, discord: [{ name: 'bot', DISCORD_TOKEN: '$DISCORD_UNSET' }] }],
    ['LinkedIn as the only entry', {}],
  ]

  /** The situations of a case that differ from the plain one only by LinkedIn. */
  function withLinkedIn(config: Record<string, unknown> | null): Situation[] {
    if (config === null) return [{ config, archive: true }]
    const listed = { ...LINKEDIN_ENTRY, ...config }
    return [{ config, archive: true }, { config: listed, archive: false }, { config: listed, archive: true }]
  }

  it.each(CASES)('changes no output of the sync, the status or the doctor: %s', async (_name, config) => {
    const plain = await inSituation({ config, archive: false }, outputs)
    expect(JSON.stringify(plain)).not.toMatch(/linkedin/i)
    for (const situation of withLinkedIn(config)) {
      expect(await inSituation(situation, outputs), JSON.stringify(situation)).toEqual(plain)
    }
  })

  it.each(CASES)('answers the direct request with the import command and starts nothing: %s', async (_name, config) => {
    for (const situation of withLinkedIn(config)) {
      expect(await inSituation(situation, answers), JSON.stringify(situation))
        .toEqual({ codes: [1, 1, 1], printed: [LINKEDIN_ANSWER, LINKEDIN_ANSWER, LINKEDIN_ANSWER], children: [] })
    }
  })

  it('control: these outputs do show the other platforms', async () => {
    const listed = await inSituation({ config: { ...LINKEDIN_ENTRY, ...ACCOUNTS }, archive: true }, outputs)
    expect(listed.npmRunSync).toEqual({
      failed: false,
      children: [
        ['src/platforms/telegram/sync.ts', '--backfill-only'],
        ...SYNCED.slice(1).map((platform) => [`src/platforms/${platform}/sync.ts`]),
        ['src/plugins/sync-entry.ts', 'echo-test'],
      ],
    })
    expect(listed.khipuSyncAll).toEqual({ code: 0, children: [[path.join(__dirname, '..', 'src', 'watch.ts')]] })
    expect(listed.printed).toEqual([expect.stringMatching(/^\[plugins\] loaded echo-test /)])
    expect(listed.accounts).toEqual([
      ['telegram', { name: 'main', fields: {} }],
      ['slack', { name: 'work', fields: { SLACK_USER_TOKEN: 'x' } }],
    ])
    expect(listed.status).toMatchObject({ code: 0, err: expect.stringMatching(/^\[plugins\] loaded echo-test .*\n$/) })
    expect(listed.status.out.match(/^\S+(?=:$)/gm)).toEqual(['telegram', 'slack', 'echo-test'])
    const report = listed.doctor.lines.join('\n')
    expect(report).toContain('2 accounts in khipu.config.json, every variable set')
    expect(report).toMatch(/ok\b.*freshness telegram\/main/)
    expect(report).toMatch(/warn\b.*freshness slack\/work/)
    expect(report).toMatch(/warn\b.*freshness echo-test\/default/)

    const alone = await inSituation({ config: LINKEDIN_ENTRY, archive: true }, outputs)
    expect(alone.status.out.match(/^\S+(?=:$)/gm)).toEqual(['telegram', 'imessage', 'whatsapp', 'zalo', 'echo-test'])
    expect(alone.doctor.lines.join('\n')).toMatch(/freshness imessage\/default/)
  })
})
