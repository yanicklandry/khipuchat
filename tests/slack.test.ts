import { describe, it, expect } from 'vitest'
import { initDb, getChats } from '../src/db'
import { getAccountHealth } from '../src/account-health'
import { createSlackAdapter, defaultHistorical } from '../src/platforms/slack/sync'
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
})
