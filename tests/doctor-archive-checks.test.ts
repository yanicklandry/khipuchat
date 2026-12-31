import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  checkFreshness,
  checkQuarantine,
  formatAge,
  listConfiguredAccounts,
  openArchive,
  probeNativeModule,
  wouldCreateWalFiles,
  type FreshnessInput,
} from '../src/doctor/archive-checks'
import type { AccountStatus } from '../src/doctor/sync-log'
import { BUILTIN_PLATFORMS } from '../src/platforms/types'

const NOW = new Date('2026-12-12T12:00:00Z')
const HOUR = 3600
const nowSeconds = NOW.getTime() / 1000

function input(times: Record<string, [number | null, number | null]>, overrides: Partial<FreshnessInput> = {}): FreshnessInput {
  return {
    accounts: Object.keys(times).map((subject) => {
      const [platform, account] = subject.split('/')
      return { platform: platform as never, account }
    }),
    reader: {
      recordedSyncAt: (platform, account) => times[`${platform}/${account}`][0],
      newestMessageAt: (platform, account) => times[`${platform}/${account}`][1],
    },
    now: NOW,
    staleMs: 24 * HOUR * 1000,
    hostRefusal: () => null,
    logStatus: () => undefined,
    ...overrides,
  }
}

describe('checkFreshness', () => {
  it('is ok within the threshold and warns past it', () => {
    const findings = checkFreshness(
      input({
        'telegram/default': [nowSeconds - 23 * HOUR, nowSeconds - 2 * HOUR],
        'slack/default': [nowSeconds - 25 * HOUR, nowSeconds - 2 * HOUR],
        'zalo/default': [nowSeconds - HOUR, nowSeconds - 30 * 24 * HOUR],
      }),
    )
    expect(findings.map((f) => [f.subject, f.status])).toEqual([
      ['telegram/default', 'ok'],
      ['slack/default', 'warn'],
      ['zalo/default', 'warn'],
    ])
    expect(findings[0].message).toBe('last recorded sync 23 h ago, newest message 2 h ago')
    expect(findings[1].message).toBe('last recorded sync 25 h ago, newest message 2 h ago (threshold 24 h)')
    expect(findings[2].message).toBe('last recorded sync 1 h ago, newest message 30 d ago (threshold 24 h)')
  })

  it('warns about an account that never synced', () => {
    expect(checkFreshness(input({ 'signal/default': [null, null] }))).toEqual([
      { status: 'warn', check: 'freshness', subject: 'signal/default', message: 'never synced: no recorded sync and no archived message' },
    ])
  })

  it('does not hold an old recorded sync against an account whose last daemon cycle succeeded', () => {
    const ok: AccountStatus = { kind: 'ok' }
    const [finding] = checkFreshness(
      input({ 'slack/default': [nowSeconds - 30 * 24 * HOUR, nowSeconds - HOUR] }, { logStatus: () => ok }),
    )
    expect(finding).toMatchObject({ status: 'ok', message: 'last recorded sync 30 d ago, newest message 1 h ago, the last daemon cycle succeeded' })
  })

  it('uses the configured threshold', () => {
    const [finding] = checkFreshness(input({ 'slack/default': [nowSeconds - 3 * HOUR, nowSeconds - 3 * HOUR] }, { staleMs: 2 * HOUR * 1000 }))
    expect(finding.status).toBe('warn')
  })

  it('reports a platform this host cannot run as info', () => {
    const [finding] = checkFreshness(input({ 'imessage/default': [null, null] }, { hostRefusal: () => 'imessage requires macos' }))
    expect(finding).toEqual({ status: 'info', check: 'freshness', subject: 'imessage/default', message: 'not run on this host: imessage requires macos' })
  })
})

describe('formatAge', () => {
  it.each([
    [5 * 60_000, '5 min'],
    [3 * HOUR * 1000, '3 h'],
    [47 * HOUR * 1000, '47 h'],
    [72 * HOUR * 1000, '3 d'],
  ])('%i ms is %s', (ms, text) => {
    expect(formatAge(ms)).toBe(text)
  })
})

describe('listConfiguredAccounts and openArchive', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-archive-'))
  })
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('lists config accounts even when a variable is missing', () => {
    const configPath = path.join(dir, 'khipu.config.json')
    fs.writeFileSync(
      configPath,
      JSON.stringify({ slack: [{ name: 'default', cookie: '$SLACK_COOKIE' }, { name: 'work' }], zalo: [{ name: 'default' }], nope: [] }),
    )
    expect(listConfiguredAccounts(configPath, {})).toEqual([
      { platform: 'slack', account: 'default' },
      { platform: 'slack', account: 'work' },
      { platform: 'zalo', account: 'default' },
    ])
  })

  it('falls back to the legacy accounts without a config', () => {
    const accounts = listConfiguredAccounts(path.join(dir, 'khipu.config.json'), { DISCORD_TOKEN: 't' })
    expect(accounts).toContainEqual({ platform: 'discord', account: 'default' })
    expect(accounts).toContainEqual({ platform: 'imessage', account: 'default' })
  })

  it('reports a missing archive without creating it', () => {
    const dbPath = path.join(dir, 'khipuchat.db')
    const result = openArchive(dbPath, undefined)
    expect(result).toMatchObject({ kind: 'failed', finding: { status: 'error', message: `no archive at ${dbPath}` } })
    expect(fs.existsSync(dbPath)).toBe(false)
  })

  it('reports an unreadable archive without the key', () => {
    const dbPath = path.join(dir, 'khipuchat.db')
    fs.writeFileSync(dbPath, 'this is not a database, it is long enough to have a header'.repeat(20))
    // As while the daemon has it open, so the doctor does try to read it.
    fs.writeFileSync(`${dbPath}-wal`, '')
    fs.writeFileSync(`${dbPath}-shm`, '')
    const result = openArchive(dbPath, 'super-secret-key')
    expect(result.kind).toBe('failed')
    const text = JSON.stringify(result)
    expect(text).toContain('not a database, or DB_KEY is missing or wrong')
    expect(text).not.toContain('super-secret-key')
  })

  it('lists no account for an invalid config, without quoting it', () => {
    const configPath = path.join(dir, 'khipu.config.json')
    fs.writeFileSync(configPath, '{"slack":[{"cookie":hunter2}]}')
    expect(listConfiguredAccounts(configPath, {})).toEqual([])
  })

  describe('with a LinkedIn entry, which names an import-only platform', () => {
    const linkedin = [{ name: 'me', token: '$LINKEDIN_UNSET' }]
    const list = (config: unknown, env: NodeJS.ProcessEnv) => {
      const configPath = path.join(dir, 'khipu.config.json')
      fs.writeFileSync(configPath, JSON.stringify(config))
      return listConfiguredAccounts(configPath, env, BUILTIN_PLATFORMS)
    }

    it('lists the other accounts only', () => {
      expect(list({ linkedin, slack: [{ name: 'work' }] }, {})).toEqual([{ platform: 'slack', account: 'work' }])
    })

    it('falls back to the legacy accounts when the file lists only LinkedIn', () => {
      const accounts = list({ linkedin }, { DISCORD_TOKEN: 't' })
      expect(accounts).toContainEqual({ platform: 'discord', account: 'default' })
      expect(accounts).toEqual(list({}, { DISCORD_TOKEN: 't' }))
      expect(accounts.map((a) => a.platform)).not.toContain('linkedin')
    })
  })

  it.each([null, [], ['slack'], 'slack', 5])('lists no account for a config that holds %j, not an object', (content) => {
    const configPath = path.join(dir, 'khipu.config.json')
    fs.writeFileSync(configPath, JSON.stringify(content))
    expect(listConfiguredAccounts(configPath, { DISCORD_TOKEN: 't' })).toEqual([])
  })

  function makeArchive(journalMode: 'wal' | 'delete'): string {
    const dbPath = path.join(dir, `${journalMode}.db`)
    const db = new Database(dbPath)
    db.pragma(`journal_mode = ${journalMode}`)
    db.exec('CREATE TABLE sync_state (platform TEXT, account TEXT, last_synced_at INTEGER)')
    db.exec('CREATE TABLE chats (id INTEGER, platform TEXT, account TEXT)')
    db.exec('CREATE TABLE messages (chat_id INTEGER, timestamp INTEGER)')
    db.close()
    return dbPath
  }

  it('does not open a closed WAL archive, which would create its -wal and -shm files', () => {
    const dbPath = makeArchive('wal')
    expect(fs.readdirSync(dir)).toEqual(['wal.db'])
    expect(wouldCreateWalFiles(dbPath)).toBe(true)
    const result = openArchive(dbPath, undefined)
    expect(result).toMatchObject({ kind: 'failed', finding: { status: 'warn', message: expect.stringContaining('not checked') } })
    expect(fs.readdirSync(dir)).toEqual(['wal.db'])
  })

  it('opens a WAL archive that a running daemon holds open', () => {
    const dbPath = makeArchive('wal')
    const daemon = new Database(dbPath)
    try {
      daemon.prepare('SELECT 1').get()
      const result = openArchive(dbPath, undefined)
      expect(result.kind).toBe('open')
      if (result.kind === 'open') result.reader.close()
    } finally {
      daemon.close()
    }
  })

  it('opens a rollback-journal archive without creating files', () => {
    const dbPath = makeArchive('delete')
    expect(wouldCreateWalFiles(dbPath)).toBe(false)
    const result = openArchive(dbPath, undefined)
    expect(result.kind).toBe('open')
    if (result.kind === 'open') result.reader.close()
    expect(fs.readdirSync(dir)).toEqual(['delete.db'])
  })

  it('loads the native module without touching a file', () => {
    expect(() => probeNativeModule()).not.toThrow()
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe('checkQuarantine', () => {
  const settings = { afterRuns: 5, afterHours: 24, retryHours: 24 }
  const base = {
    platform: 'signal', account: 'default', consecutiveFailures: 7, lastAttemptAt: nowSeconds - HOUR,
    lastError: 'chat not found', sinceAt: nowSeconds - 50 * HOUR,
  }
  const quarantined = { ...base, chatExternalId: 'q1', chatLabel: 'Gone chat', firstFailedAt: nowSeconds - 50 * HOUR, quarantinedAt: nowSeconds - 26 * HOUR }
  const failing = { ...base, chatExternalId: 'f1', chatLabel: 'Flaky chat', consecutiveFailures: 2, firstFailedAt: nowSeconds - 2 * HOUR, quarantinedAt: null }
  const recovered = { ...base, chatExternalId: 'r1', chatLabel: 'Back chat', consecutiveFailures: 0, firstFailedAt: null, quarantinedAt: null }
  const accounts = [{ platform: 'signal' as never, account: 'default' }, { platform: 'telegram' as never, account: 'work' }]

  it('warns per account with quarantined chats and gives the retry and forget commands', () => {
    const findings = checkQuarantine({
      accounts,
      reader: { chatFailures: (platform) => (platform === 'signal' ? [quarantined, failing, recovered] : []) },
      now: NOW,
      settings,
    })
    expect(findings).toEqual([
      {
        status: 'warn',
        check: 'chat quarantine',
        subject: 'signal/default',
        message: expect.stringContaining('1 chat(s) quarantined') as unknown as string,
        fix: 'node bin/khipu sync signal --retry-quarantined (or, for a chat that is gone for good, node bin/khipu sync signal --forget-quarantined)',
      },
      {
        status: 'info',
        check: 'chat quarantine',
        subject: 'signal/default',
        message: expect.stringContaining('1 chat(s) failing') as unknown as string,
      },
    ])
    expect(findings[0].message).toContain('Gone chat (failing 2 d, 7 runs: chat not found)')
    expect(findings[1].message).toContain('quarantined after 5 failed runs in a row spanning at least 24 h')
    expect(findings[1].message).toContain('Flaky chat (failing 2 h, 2 runs: chat not found)')
  })

  it('names a non-default account with @ and redacts tokens in the last error', () => {
    const findings = checkQuarantine({
      accounts,
      reader: { chatFailures: (platform) => (platform === 'telegram' ? [{ ...quarantined, platform: 'telegram', account: 'work', lastError: 'auth xoxc-1234-abcd failed' }] : []) },
      now: NOW,
      settings,
    })
    expect(findings).toHaveLength(1)
    expect(findings[0].fix).toContain('node bin/khipu sync telegram@work --retry-quarantined')
    expect(findings[0].message).not.toContain('xoxc-1234')
  })

  it('lists five chats and counts the rest', () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...quarantined, chatExternalId: `q${i}`, chatLabel: `Chat ${i}` }))
    const [finding] = checkQuarantine({ accounts: accounts.slice(0, 1), reader: { chatFailures: () => many }, now: NOW, settings })
    expect(finding.message).toContain('7 chat(s) quarantined')
    expect(finding.message).toContain('; and 2 more')
    expect(finding.message).not.toContain('Chat 5')
  })

  it('tells a failing chat that no sync tried since the last recorded sync from one that holds the sync time', () => {
    const findings = checkQuarantine({
      accounts: accounts.slice(0, 1),
      reader: { chatFailures: () => [failing], recordedSyncAt: () => failing.lastAttemptAt + 60 },
      now: NOW,
      settings,
    })
    expect(findings).toHaveLength(1)
    expect(findings[0]).toMatchObject({ status: 'info', fix: 'node bin/khipu sync signal --forget-quarantined, if they are gone for good' })
    expect(findings[0].message).toContain('no sync has tried them since')
  })

  it('turns a read failure into its own finding instead of throwing', () => {
    const findings = checkQuarantine({
      accounts: accounts.slice(0, 1),
      reader: { chatFailures: () => { throw new Error('query failed') } },
      now: NOW,
      settings,
    })
    expect(findings).toEqual([{ status: 'warn', check: 'chat quarantine', subject: 'signal/default', message: 'not checked: query failed' }])
  })

  it('reports nothing without records or on a reader without the table', () => {
    expect(checkQuarantine({ accounts, reader: { chatFailures: () => [recovered] }, now: NOW, settings })).toEqual([])
    expect(checkQuarantine({ accounts, reader: {}, now: NOW, settings })).toEqual([])
  })
})
