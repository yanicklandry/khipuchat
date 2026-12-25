import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as dotenv from 'dotenv'
import { recordAccountHealth } from '../src/account-health'
import * as db from '../src/db'
import * as archive from '../src/db-readonly'
import type { ArchiveReadFailure } from '../src/db-readonly'
import { loadRegistry } from '../src/account-registry'
import { PLATFORMS } from '../src/sync-all'
import { runSyncStatus, NEWEST_MESSAGE_LABEL } from '../src/khipu-sync-status'

const AT = 1705320000
const TIME = new Date(AT * 1000).toLocaleString()
const LOCAL_ONLY = '\nimessage:\n  default: never\n\nwhatsapp:\n  default: never\n\nzalo:\n  default: never\n'

let root: string
let cwd: string
let dbPath: string
let savedKey: string | undefined

beforeEach(() => {
  savedKey = process.env['DB_KEY']
  delete process.env['DB_KEY']
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-run-'))
  cwd = path.join(root, 'run')
  fs.mkdirSync(cwd)
  fs.mkdirSync(path.join(root, 'project'))
  dbPath = path.join(root, 'project', 'khipuchat.db')
})

afterEach(() => {
  vi.restoreAllMocks()
  if (savedKey === undefined) delete process.env['DB_KEY']
  else process.env['DB_KEY'] = savedKey
  fs.rmSync(root, { recursive: true, force: true })
})

function writeRunFile(name: string, text: string): void {
  fs.writeFileSync(path.join(cwd, name), text)
}

/** Runs the command with its own environment object, never the test process environment. */
function run(env: NodeJS.ProcessEnv = {}) {
  let out = ''
  let err = ''
  const code = runSyncStatus({
    cwd,
    dbPath,
    env,
    out: (text) => { out += text },
    err: (text) => { err += text },
  })
  return { code, out, err, env }
}

/** A closed archive with the real schema: telegram has a recorded time, slack only a message. */
function buildArchive(key?: string): void {
  if (key !== undefined) process.env['DB_KEY'] = key
  const database = db.initDb(dbPath)
  db.setPlatformLastSyncedAt('telegram', 'default', AT)
  const chatId = db.upsertChat({
    external_id: 'c', account: 'default', name: 'c', type: 'user', username: null, platform: 'slack',
  })
  db.insertMessage({
    external_id: 'm', chat_id: chatId, sender_id: null, sender_name: null,
    text: 'hello', type: 'text', timestamp: AT, is_sender: 0, reply_to_external_id: null, platform: 'slack',
  })
  database.close()
  delete process.env['DB_KEY']
}

const fileHash = (): string =>
  crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex')

function fakeReader(newestMessageAt: () => number | null) {
  const reader = { recordedSyncAt: () => null, newestMessageAt, close: vi.fn() }
  vi.spyOn(archive, 'openArchiveReadOnly').mockReturnValue(reader)
  return reader
}

describe('runSyncStatus: environment and accounts', () => {
  const envOnly = 'TELEGRAM_API_ID=FAKEtelegramid\nSLACK_USER_TOKEN=FAKEslacktoken\n'

  it('lists accounts configured only in the run directory env file', () => {
    writeRunFile('.env', envOnly)
    const result = run()
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toBe(
      '\ntelegram:\n  default: never\n\nimessage:\n  default: never\n\nslack:\n  default: never\n' +
      '\nwhatsapp:\n  default: never\n\nzalo:\n  default: never\n',
    )
    expect(result.env).toEqual({ TELEGRAM_API_ID: 'FAKEtelegramid', SLACK_USER_TOKEN: 'FAKEslacktoken' })
  })

  it('keeps existing process values, empty ones included', () => {
    writeRunFile('.env', envOnly)
    const result = run({ TELEGRAM_API_ID: 'FAKEfromprocess', SLACK_USER_TOKEN: '' })
    expect(result.env).toEqual({ TELEGRAM_API_ID: 'FAKEfromprocess', SLACK_USER_TOKEN: '' })
    expect(result.out).toContain('telegram:')
    expect(result.out).not.toContain('slack:')
  })

  it('lists the same accounts as the registry over the same configuration and environment', () => {
    const envText = 'FAKE_WORK_TOKEN=FAKEworktoken\n'
    writeRunFile('.env', envText)
    writeRunFile('khipu.config.json', JSON.stringify({
      slack: [{ name: 'work', token: '$FAKE_WORK_TOKEN' }, { name: 'home' }],
      telegram: [{ name: 'main' }],
      discord: [],
    }))
    const result = run()
    const registry = loadRegistry(path.join(cwd, 'khipu.config.json'), dotenv.parse(envText))
    const expected = PLATFORMS.flatMap((platform) => {
      const accounts = registry.listAccounts(platform)
      return accounts.length === 0 ? [] : ['', `${platform}:`, ...accounts.map((a) => `  ${a}: never`)]
    })
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toBe(`${expected.join('\n')}\n`)
  })

  it.each([
    ['there is no env file', () => {}],
    ['the env file cannot be read', () => fs.mkdirSync(path.join(cwd, '.env'))],
  ])('lists the remaining accounts without an error when %s', (_name, arrange) => {
    arrange()
    expect(run()).toEqual({ code: 0, out: LOCAL_ONLY, err: '', env: {} })
    expect(run({ DISCORD_TOKEN: 'FAKEdiscord' }).out).toContain('discord:\n  default: never')
  })

  it('writes nothing when no account is configured', () => {
    writeRunFile('khipu.config.json', '{"telegram": []}')
    const out = vi.fn()
    const err = vi.fn()
    expect(runSyncStatus({ cwd, dbPath, env: {}, out, err })).toBe(0)
    expect(out).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
  })
})

describe('runSyncStatus: configuration errors', () => {
  it.each([
    ['{"slack": FAKEsecretValue', 'khipu.config.json is not valid JSON'],
    [
      '{"slack": [{"name": "work", "token": "$FAKEsecretValue"}]}',
      'a "$" value for account "work" on platform "slack" does not name a set variable',
    ],
  ])('writes one prefixed line without the secret for %s', (config, message) => {
    writeRunFile('khipu.config.json', config)
    expect(run()).toMatchObject({ code: 1, out: '', err: `khipu sync: ${message}\n` })
  })
})

describe('runSyncStatus: archive', () => {
  it('shows recorded, fallback and never values without changing the archive', () => {
    buildArchive()
    const before = fileHash()
    writeRunFile('.env', 'TELEGRAM_API_ID=FAKEtelegramid\nSLACK_USER_TOKEN=FAKEslacktoken\n')
    const result = run()
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toContain(`telegram:\n  default: ${TIME}\n`)
    expect(result.out).toContain(`slack:\n  default: ${TIME} ${NEWEST_MESSAGE_LABEL}  [not yet checked]\n`)
    expect(result.out).toContain('zalo:\n  default: never\n')
    expect(fileHash()).toBe(before)
  })

  it('shows the recorded account health next to the sync time (slack-all-workspaces 11.2)', () => {
    const database = db.initDb(dbPath)
    recordAccountHealth(database, { platform: 'slack', account: 'default', status: 'needs_reauth', reason: 'invalid_auth', now: AT })
    recordAccountHealth(database, { platform: 'telegram', account: 'default', status: 'ok', now: AT })
    database.close()
    writeRunFile('.env', 'TELEGRAM_API_ID=FAKEtelegramid\nSLACK_USER_TOKEN=FAKEslacktoken\n')
    const result = run()
    expect(result.out).toContain('slack:\n  default: never  [needs_reauth: invalid_auth]\n')
    expect(result.out).toContain('telegram:\n  default: never  [ok]\n')
    expect(result.out).toContain('zalo:\n  default: never\n')
  })

  it('opens an encrypted archive with the key from the env file and prints no env value', () => {
    buildArchive('FAKEdatabasekey')
    const values = ['FAKEdatabasekey', 'FAKEtelegramid', 'FAKEslacktoken', 'FAKEunrelated']
    writeRunFile(
      '.env',
      `DB_KEY=${values[0]}\nTELEGRAM_API_ID=${values[1]}\nSLACK_USER_TOKEN=${values[2]}\nOTHER=${values[3]}\n`,
    )
    const result = run()
    expect(result).toMatchObject({ code: 0, err: '' })
    expect(result.out).toContain(`telegram:\n  default: ${TIME}\n`)
    for (const value of values) expect(result.out + result.err).not.toContain(value)
  })

  it('lists never for a missing archive and creates no file', () => {
    expect(run()).toMatchObject({ code: 0, out: LOCAL_ONLY, err: '' })
    expect(fs.readdirSync(path.dirname(dbPath))).toEqual([])
  })

  it('reports an unreadable archive instead of never lines', () => {
    fs.writeFileSync(dbPath, 'FAKEfilecontent'.repeat(500))
    writeRunFile('.env', 'DB_KEY=FAKEdatabasekey\n')
    expect(run()).toMatchObject({
      code: 1,
      out: '',
      err: `khipu sync: cannot read the archive at ${dbPath}: not a database, or DB_KEY is missing or wrong\n`,
    })
  })

  it.each<[ArchiveReadFailure, string]>([
    ['unreadable_file', 'file cannot be opened'],
    ['readonly_directory', 'its directory is not writable and no shared-memory file exists'],
    ['not_database_or_key', 'not a database, or DB_KEY is missing or wrong'],
    ['schema_outdated', 'schema is missing or outdated, run a sync first'],
    ['query_failed', 'query failed'],
  ])('words the %s failure as in the error table', (reason, text) => {
    vi.spyOn(archive, 'openArchiveReadOnly').mockImplementation(() => {
      throw new archive.ArchiveReadError(reason)
    })
    expect(run()).toMatchObject({
      code: 1,
      out: '',
      err: `khipu sync: cannot read the archive at ${dbPath}: ${text}\n`,
    })
  })

  it('closes the reader after a complete listing', () => {
    const reader = fakeReader(() => null)
    expect(run().code).toBe(0)
    expect(reader.close).toHaveBeenCalledTimes(1)
  })

  it('writes no partial listing and closes the reader when a later lookup fails', () => {
    let calls = 0
    const reader = fakeReader(() => {
      calls += 1
      if (calls > 1) throw new archive.ArchiveReadError('query_failed')
      return AT
    })
    expect(run()).toMatchObject({
      code: 1,
      out: '',
      err: `khipu sync: cannot read the archive at ${dbPath}: query failed\n`,
    })
    expect(reader.close).toHaveBeenCalledTimes(1)
  })
})

describe('khipu-sync-status module', () => {
  it('opens no database when imported', async () => {
    vi.resetModules()
    const freshDb = await import('../src/db')
    const initDb = vi.spyOn(freshDb, 'initDb').mockImplementation(() => {
      throw new Error('initDb must not run on import')
    })
    await import('../src/khipu-sync-status')
    expect(initDb).not.toHaveBeenCalled()
  })

  // A fresh process: in this one, an `import 'dotenv/config'` stays cached and would not run again.
  // Starts a fresh Node that compiles the module: 1 to 3.5 s alone, over 5 s during a full run.
  it('loads no env file when imported', { timeout: 30_000 }, () => {
    writeRunFile('.env', 'KHIPU_FAKE_IMPORT_KEY=FAKEvalue\n')
    const project = path.resolve(__dirname, '..')
    const script = `
      const before = new Set(Object.keys(process.env))
      require(${JSON.stringify(path.join(project, 'src', 'khipu-sync-status.ts'))})
      process.stdout.write(JSON.stringify(Object.keys(process.env).filter((key) => !before.has(key))))
    `
    const child = spawnSync(
      process.execPath,
      ['--require', path.join(project, 'node_modules', 'tsx', 'dist', 'cjs', 'index.cjs'), '-e', script],
      { cwd, env: {}, encoding: 'utf8' },
    )
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout)).not.toContain('KHIPU_FAKE_IMPORT_KEY')
  })
})
