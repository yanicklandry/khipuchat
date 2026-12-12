import { describe, it, expect } from 'vitest'
import { initDb, getChats } from '../src/db'
import { getAccountHealth } from '../src/account-health'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createSlackAdapter, defaultHistorical, reloadSlackFields } from '../src/platforms/slack/sync'
import { runIngest } from '../src/ingest-context'
import { runAdapterCycle } from '../src/watch-events'
import { FakeClock, FakeSlack, channel, msg, workspace } from './helpers/fake-slack'

const XOXC = 'xoxc-1-2-3-adapterfake'
const COOKIE = 'xoxd-adaptercookie'

function setup(fields: Record<string, string> = { SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE }, mode: 'daemon' | 'one-shot' = 'daemon') {
  const db = initDb(':memory:')
  const w = workspace({ token: XOXC, cookie: COOKIE, teamId: 'T1' })
  w.conversations.push(channel('C1', 'general'))
  const slack = new FakeSlack(w)
  slack.post('T1', 'C1', msg('1700000000.000001', 'hello'))
  const logs: string[] = []
  const clock = new FakeClock()
  const adapter = createSlackAdapter('acme', { name: 'acme', fields }, {
    mode, deps: { fetch: slack.fetch, clock, env: {}, log: (l) => logs.push(l), embed: async () => undefined },
  })
  return { db, slack, logs, clock, adapter }
}

describe('Slack adapter', () => {
  it('stores channels with the channel type and their messages', async () => {
    const { db, adapter } = setup()
    await adapter.runBackfill(db)
    expect(getChats()).toMatchObject([{ external_id: 'C1', type: 'channel', platform: 'slack', account: 'acme' }])
    expect(db.prepare('SELECT text FROM messages').pluck().all()).toEqual(['hello'])
  })

  it('uses the watched interval as its daemon interval', () => {
    expect(setup().adapter.pollIntervalMs).toBe(60_000)
    const custom = createSlackAdapter('x', { name: 'x', fields: { SLACK_WATCHED_INTERVAL_MS: '90000' } }, { deps: { env: {} } })
    expect(custom.pollIntervalMs).toBe(90_000)
  })

  it('resolves in daemon mode on a misconfiguration and on an auth failure, never exiting', async () => {
    const mis = setup({ SLACK_USER_TOKEN: XOXC })
    await expect(mis.adapter.syncIncremental!(mis.db, new Date())).resolves.toBeUndefined()
    const bad = setup({ SLACK_USER_TOKEN: 'xoxc-revoked-fake', SLACK_COOKIE: COOKIE })
    await expect(bad.adapter.runBackfill(bad.db)).resolves.toBeUndefined()
    expect(getAccountHealth(bad.db, 'slack', 'acme')?.status).toBe('needs_reauth')
  })

  it('rejects in one-shot mode on a misconfiguration or an auth failure', async () => {
    const mis = setup({ SLACK_USER_TOKEN: '' }, 'one-shot')
    await expect(mis.adapter.runBackfill(mis.db)).rejects.toThrow(/SLACK_USER_TOKEN is not set/)
    const bad = setup({ SLACK_USER_TOKEN: 'xoxc-revoked-fake', SLACK_COOKIE: COOKIE }, 'one-shot')
    await expect(bad.adapter.runBackfill(bad.db)).rejects.toThrow(/needs_reauth/)
  })

  it('skips and logs a cycle that starts while the previous one still runs', async () => {
    const { db, adapter, logs } = setup()
    await Promise.all([adapter.runBackfill(db), adapter.runBackfill(db)])
    expect(logs).toContain('[slack/acme] previous cycle still running; skipped')
  })

  it('runs history reads in a nested backfill scope that rolls up into the outer scope', async () => {
    const inner = await runIngest('live', async () => defaultHistorical(async () => 42))
    expect(inner).toMatchObject({ ok: true, result: 42 })
    const failed = await runIngest('live', () => defaultHistorical(async () => { throw new Error('boom') }))
    expect(failed.ok).toBe(false)
    const { db, adapter } = setup()
    const outer = await runIngest('live', () => adapter.runBackfill(db))
    expect(outer.stats.backfillEvents).toBe(1)
    expect(outer.stats.liveEvents).toBe(0)
  })

  it('gives the daemon cycle runner an ok outcome that counts the inner backfill events (D1, D11)', async () => {
    const { db, adapter } = setup()
    const stats = await runAdapterCycle(adapter, db)
    expect(stats.backfillEvents).toBe(1)
    const bad = setup({ SLACK_USER_TOKEN: 'xoxc-revoked-fake', SLACK_COOKIE: COOKIE })
    await expect(runAdapterCycle(bad.adapter, bad.db)).resolves.toBeDefined()
  })

  it('picks up credentials saved by khipu slack login on the next daemon cycle (review finding 2)', async () => {
    const db = initDb(':memory:')
    const w = workspace({ token: XOXC, cookie: 'xoxd-renewed', teamId: 'T1' })
    w.conversations.push(channel('C1', 'general'))
    const slack = new FakeSlack(w)
    slack.post('T1', 'C1', msg('1700000000.000001', 'hello'))
    let current: Record<string, string> = { SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE }
    const logs: string[] = []
    const adapter = createSlackAdapter('acme', { name: 'acme', fields: current }, {
      deps: { fetch: slack.fetch, clock: new FakeClock(), env: {}, log: (l) => logs.push(l), reload: () => current },
    })
    await adapter.runBackfill(db)
    expect(getAccountHealth(db, 'slack', 'acme')?.status).toBe('needs_reauth')
    current = { SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: 'xoxd-renewed' }
    await adapter.runBackfill(db)
    expect(getAccountHealth(db, 'slack', 'acme')?.status).toBe('ok')
    expect(getChats()).toHaveLength(1)
  })
})

describe('reloadSlackFields', () => {
  it('reads the config and .env again, the file winning for login-managed names only', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-reload-'))
    const config = path.join(dir, 'khipu.config.json')
    const envFile = path.join(dir, '.env')
    fs.writeFileSync(config, JSON.stringify({ slack: [{ name: 'acme', SLACK_USER_TOKEN: '$SLACK_TOKEN_ACME', SLACK_COOKIE: '$SLACK_COOKIE_ACME', SLACK_WATCH_CHANNELS: '$WATCH' }] }))
    fs.writeFileSync(envFile, 'SLACK_TOKEN_ACME=xoxc-new-fake\nSLACK_COOKIE_ACME=xoxd-new-fake\nWATCH=from-file\n')
    const env = { SLACK_TOKEN_ACME: 'xoxc-old-fake', SLACK_COOKIE_ACME: 'xoxd-old-fake', WATCH: 'from-process' }
    expect(reloadSlackFields('acme', config, envFile, env)).toEqual({ SLACK_USER_TOKEN: 'xoxc-new-fake', SLACK_COOKIE: 'xoxd-new-fake', SLACK_WATCH_CHANNELS: 'from-process' })
    expect(reloadSlackFields('other', config, envFile, env)).toBeNull()
    fs.writeFileSync(config, '{ not json')
    expect(reloadSlackFields('acme', config, envFile, env)).toBeNull()
  })
})
