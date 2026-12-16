// `khipu sync <plugin>[@account]` end to end: the real router and the plugin sync entry
// run as child processes against a temporary run directory and archive.
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

const ROOT = path.join(__dirname, '..')
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const KHIPU = path.join(ROOT, 'src', 'khipu.ts')
const SYNC_ENTRY = path.join(ROOT, 'src', 'plugins', 'sync-entry.ts')
const CHILD_TIMEOUT_MS = 30_000
const TEST_TIMEOUT_MS = 90_000

function run(r: PluginRunDir, script: string, args: readonly string[], env: NodeJS.ProcessEnv = {}): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [TSX, script, ...args], {
    cwd: r.dir,
    env: { ...r.env, ...env },
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  })
}

const khipu = (r: PluginRunDir, args: readonly string[], env?: NodeJS.ProcessEnv) => run(r, KHIPU, args, env)

function archiveRows(r: PluginRunDir): { account: string; chat: string; external_id: string }[] {
  const db = new Database(r.dbPath, { readonly: true })
  try {
    return db
      .prepare(`SELECT c.account AS account, c.name AS chat, m.external_id AS external_id
        FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.platform = 'echo-test' ORDER BY c.account, m.external_id`)
      .all() as { account: string; chat: string; external_id: string }[]
  } finally {
    db.close()
  }
}

function syncedAccounts(r: PluginRunDir): string[] {
  const db = new Database(r.dbPath, { readonly: true })
  try {
    return (db.prepare(`SELECT account FROM sync_state WHERE platform = 'echo-test' ORDER BY account`).all() as { account: string }[]).map(
      (row) => row.account,
    )
  } finally {
    db.close()
  }
}

const CONFIGURED = { ECHO_TEST_CONFIGURED: '1' }

describe('khipu sync <plugin>', () => {
  let r: PluginRunDir
  afterEach(() => r.cleanup())

  it('backfills on the first run, syncs incrementally on the second with no duplicates, and --force re-reads', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })

    const first = khipu(r, ['sync', 'echo-test'], CONFIGURED)
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(first.stdout.split('\n')).toContain('backfill')
    expect(archiveRows(r)).toEqual([
      { account: 'default', chat: 'Echo Chat', external_id: 'echo-1' },
      { account: 'default', chat: 'Echo Chat', external_id: 'echo-2' },
      { account: 'default', chat: 'Echo Chat', external_id: 'echo-3' },
    ])
    expect(syncedAccounts(r)).toEqual(['default'])

    const second = khipu(r, ['sync', 'echo-test'], CONFIGURED)
    expect(second.status).toBe(0)
    expect(second.stdout.split('\n')).toContain('incremental')
    expect(archiveRows(r)).toHaveLength(3)

    const forced = khipu(r, ['sync', 'echo-test', '--force'], CONFIGURED)
    expect(forced.status).toBe(0)
    expect(forced.stdout.split('\n')).toContain('backfill')
    expect(archiveRows(r)).toHaveLength(3)
  })

  it('syncs one configured account with <plugin>@<account>, passing its credentials', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'acct', label: 'Acct' }, { name: 'other' }] } })
    const result = khipu(r, ['sync', 'echo-test@acct'])
    expect(result.status).toBe(0)
    expect(new Set(archiveRows(r).map((row) => `${row.account}:${row.chat}`))).toEqual(new Set(['acct:Echo Acct']))
    expect(syncedAccounts(r)).toEqual(['acct'])
  })

  it('syncs every configured account when no account is named', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'a' }, { name: 'b' }] } })
    const result = khipu(r, ['sync', 'echo-test'])
    expect(result.status).toBe(0)
    expect(syncedAccounts(r)).toEqual(['a', 'b'])
  })

  it('refuses an account that is not configured', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'acct' }] } })
    const result = khipu(r, ['sync', 'echo-test@nobody'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Account "nobody" is not configured for platform "echo-test"')
  })

  it('skips an unconfigured plugin with the usual line and exit 0', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    const result = khipu(r, ['sync', 'echo-test'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[echo-test] skipped: not configured (missing credentials)')
    expect(fs.existsSync(r.dbPath)).toBe(false)
  })

  it('keeps the unknown platform error, listing loaded plugins among the known names', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    const result = khipu(r, ['sync', 'nope'])
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe(
      'Unknown platform: "nope". Known platforms: telegram, imessage, discord, slack, email, whatsapp, signal, facebook, zalo, echo-test',
    )
  })

  it('treats a skipped plugin name as unknown', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['bad-version'] })
    const result = khipu(r, ['sync', 'bad-version-test'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown platform: "bad-version-test"')
    expect(result.stderr).toContain('1 plugin was skipped; run "khipu doctor" to see why.')
  })

  it('says plugins are ignored when a plugin name is used under the server profile', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    const result = khipu(r, ['sync', 'echo-test'], { ...CONFIGURED, KHIPU_DEPLOYMENT: 'server' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown platform: "echo-test"')
    expect(result.stderr).toContain('Plugins are ignored in the server deployment.')
    expect(fs.existsSync(r.dbPath)).toBe(false)
  })

  it('lists loaded plugin platforms in `khipu sync --help`', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    const result = khipu(r, ['sync', '--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Plugin platforms: echo-test')
  })

  it('never loads plugin code for a built-in platform command', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir()
    const marker = path.join(r.dir, 'loaded.marker')
    const folder = path.join(r.dir, 'marker-plugin')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')\nmodule.exports = {}\n`)
    r.writePluginList([folder])
    const result = khipu(r, ['sync', 'telegram@nobody'])
    expect(result.status).toBe(1)
    expect(fs.existsSync(marker)).toBe(false)
    // The marker works: an unknown name does load the list.
    khipu(r, ['sync', 'nope'])
    expect(fs.existsSync(marker)).toBe(true)
  })

  describe('sync entry run directly', () => {
    it('exits 1 with the skip reasons for a name that is not a loaded plugin', { timeout: TEST_TIMEOUT_MS }, () => {
      r = createPluginRunDir({ plugins: ['echo', 'throws-on-load'] })
      const result = run(r, SYNC_ENTRY, ['telegram'])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('khipu sync "telegram": not a loaded plugin platform')
      expect(result.stderr).toContain('skipped plugin: ')
      expect(result.stderr).toContain('failed to load (Error: throws-on-load fixture failed at load time)')
    })

    it('refuses to run under the server profile', { timeout: TEST_TIMEOUT_MS }, () => {
      r = createPluginRunDir({ plugins: ['echo'] })
      const result = run(r, SYNC_ENTRY, ['echo-test'], { ...CONFIGURED, KHIPU_DEPLOYMENT: 'server' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('plugins are ignored in the server deployment')
      expect(fs.existsSync(r.dbPath)).toBe(false)
    })

    it('exits 1 when the plugin fails during its sync', { timeout: TEST_TIMEOUT_MS }, () => {
      r = createPluginRunDir({ plugins: ['fails-on-sync'] })
      const result = run(r, SYNC_ENTRY, ['fails-on-sync-test'])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('fails-on-sync fixture: backfill failed')
    })
  })
})
