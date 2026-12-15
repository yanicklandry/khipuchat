import { describe, it, expect } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { getAccountHealth } from '../src/account-health'
import { createCycleSession, runSlackCycle, SlackCycleError, type CycleSession } from '../src/platforms/slack/cycle'
import type { CycleMode } from '../src/platforms/slack/scheduler'
import { FakeClock, FakeSlack, channel, json, msg, workspace } from './helpers/fake-slack'

const XOXC = 'xoxc-1-2-3-cyclefake'
const COOKIE = 'xoxd-cyclecookie'
const XOXP = 'xoxp-1-2-3-cyclefake'

interface Rig { db: Database.Database; slack: FakeSlack; clock: FakeClock; session: CycleSession; logs: string[]; fields: Record<string, string> }

function rig(fields: Record<string, string> = { SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE }): Rig {
  const db = initDb(':memory:')
  const w = workspace({ token: fields['SLACK_USER_TOKEN'] ?? XOXC, cookie: fields['SLACK_COOKIE'] ?? null, teamId: 'T1' })
  return { db, slack: new FakeSlack(w), clock: new FakeClock(), session: createCycleSession(), logs: [], fields }
}

function cycle(r: Rig, mode: CycleMode = 'daemon', force = false) {
  return runSlackCycle({
    db: r.db, account: 'acme', fields: r.fields, env: {}, clock: r.clock, fetch: r.slack.fetch,
    historical: (fn) => fn(), log: (l) => r.logs.push(l), session: r.session,
  }, { mode, force })
}

const count = (db: Database.Database): number => db.prepare('SELECT COUNT(*) FROM messages').pluck().get() as number

describe('SlackCycle gate and health', () => {
  it('records a misconfigured account without sending any request and logs once', async () => {
    const r = rig({ SLACK_USER_TOKEN: XOXC })
    expect(await cycle(r)).toEqual({ kind: 'skipped', reason: 'misconfigured' })
    expect(await cycle(r)).toEqual({ kind: 'skipped', reason: 'misconfigured' })
    expect(r.slack.calls).toHaveLength(0)
    expect(getAccountHealth(r.db, 'slack', 'acme')).toMatchObject({ status: 'misconfigured', reason: 'missing_cookie' })
    expect(r.logs.filter((l) => l.includes('missing_cookie'))).toHaveLength(1)
    await expect(cycle(r, 'one-shot')).rejects.toBeInstanceOf(SlackCycleError)
  })

  it('sets needs_reauth on invalid_auth, logs once, honors the re-check interval and validates new credentials', async () => {
    const r = rig()
    r.slack.ws('T1').cookie = 'xoxd-other'
    expect(await cycle(r)).toEqual({ kind: 'auth_failed', status: 'needs_reauth', reason: 'invalid_auth' })
    expect(r.logs.filter((l) => l.includes('needs_reauth'))).toEqual(['[slack/acme] needs_reauth (invalid_auth): run "khipu slack login --account acme"'])
    const calls = r.slack.calls.length
    r.clock.advance(60_000)
    expect(await cycle(r)).toEqual({ kind: 'skipped', reason: 'unhealthy_wait' })
    r.clock.advance(60_000)
    await cycle(r)
    expect(r.slack.calls).toHaveLength(calls)
    expect(r.logs.filter((l) => l.includes('run "khipu slack login'))).toHaveLength(1)
    expect(r.logs.filter((l) => l.includes('reads paused'))).toHaveLength(1)
    r.clock.advance(3_600_000)
    await cycle(r)
    expect(r.slack.calls.length).toBe(calls + 1)
    r.fields = { SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: 'xoxd-other' }
    r.clock.advance(60_000)
    expect((await cycle(r)).kind).toBe('completed')
    expect(getAccountHealth(r.db, 'slack', 'acme')?.status).toBe('ok')
    expect(r.logs).toContain('[slack/acme] auth healthy again')
  })

  it('stops reads on an auth failure in the middle of a cycle', async () => {
    const r = rig()
    const w = r.slack.ws('T1')
    w.conversations.push(channel('C1', 'a'), channel('C2', 'b'))
    r.slack.overrides.push((c) => (c.method === 'conversations.history' ? json({ ok: false, error: 'token_revoked' }) : null))
    expect(await cycle(r)).toEqual({ kind: 'auth_failed', status: 'needs_reauth', reason: 'token_revoked' })
    expect(r.slack.callsOf('conversations.history')).toHaveLength(1)
  })

  it('never writes the platform last-sync time', async () => {
    const r = rig()
    r.slack.ws('T1').conversations.push(channel('C1', 'a'))
    r.slack.post('T1', 'C1', msg('1700000000.000001'))
    await cycle(r)
    expect(r.db.prepare('SELECT COUNT(*) FROM sync_state').pluck().get()).toBe(0)
  })
})

describe('SlackCycle execution', () => {
  it('reads watched conversations first and defers work beyond the budget', async () => {
    const r = rig({ SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE, SLACK_WATCH_CHANNELS: 'zz-watched', SLACK_CYCLE_BUDGET_MS: '4000' })
    const w = r.slack.ws('T1')
    for (const [id, name] of [['C1', 'aa'], ['C2', 'bb'], ['C3', 'zz-watched'], ['C4', 'cc']]) {
      w.conversations.push(channel(id, name))
      r.slack.post('T1', id, msg('1700000000.000001'))
    }
    await cycle(r)
    const first = r.slack.callsOf('conversations.history').map((c) => c.params['channel'])
    expect(first[0]).toBe('C3')
    expect(first.length).toBeLessThan(4)
    r.clock.advance(60_000)
    await cycle(r)
    const all = new Set(r.slack.callsOf('conversations.history').map((c) => c.params['channel']))
    expect(all.size).toBe(4)
  })

  it('runs late-reply scans only after every due read, with the budget left (review finding 2)', async () => {
    const watched = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6']
    const r = rig({ SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE, SLACK_WATCH_CHANNELS: watched.join(','), SLACK_CYCLE_BUDGET_MS: '10000' })
    const w = r.slack.ws('T1')
    watched.forEach((name, i) => {
      w.conversations.push(channel(`CW${i}`, name))
      r.slack.post('T1', `CW${i}`, msg('1700000000.000001'))
    })
    await cycle(r)
    for (let n = 0; n < 3; n++) {
      r.clock.advance(60_000)
      const before = r.slack.calls.length
      const report = await cycle(r)
      const history = r.slack.calls.slice(before).filter((c) => c.method === 'conversations.history')
      const isScan = (c: { params: Record<string, string> }): boolean => Number(c.params['oldest']) < 1_699_000_000
      const firstScan = history.findIndex(isScan)
      const polls = history.filter((c) => !isScan(c))
      // Every due watched read happened, before any scan; scans fill the rest of the budget.
      expect(new Set(polls.map((c) => c.params['channel'])).size).toBe(watched.length)
      if (firstScan >= 0) expect(history.slice(firstScan).every(isScan)).toBe(true)
      expect(report).toMatchObject({ kind: 'completed', deferred: 0 })
    }
  })

  it('re-reads history on --force without duplicates and updates the sent-by-me flag', async () => {
    const r = rig()
    const w = r.slack.ws('T1')
    w.conversations.push(channel('C1', 'a'))
    r.slack.post('T1', 'C1', msg('1700000000.000001', 'x', { user: 'USELF' }))
    r.slack.post('T1', 'C1', msg('1700000000.000002'))
    await cycle(r, 'one-shot')
    r.db.prepare('UPDATE messages SET is_sender = 0').run()
    await cycle(r, 'one-shot', true)
    expect(count(r.db)).toBe(2)
    expect(r.db.prepare("SELECT is_sender FROM messages WHERE external_id = '1700000000.000001'").pluck().get()).toBe(1)
  })

  it('goes degraded after repeatedly throttled app-token cycles and recovers', async () => {
    const r = rig({ SLACK_USER_TOKEN: XOXP, SLACK_DEGRADED_AFTER_CYCLES: '2' })
    const w = r.slack.ws('T1')
    w.conversations.push(channel('C1', 'a'))
    r.slack.post('T1', 'C1', msg('1700000000.000001'))
    await cycle(r)
    let throttle = true
    r.slack.overrides.push((c) => (throttle && c.method === 'conversations.history' ? json({ ok: false }, 429, { 'Retry-After': '1' }) : null))
    for (let i = 0; i < 2; i++) {
      r.clock.advance(3_600_001)
      await cycle(r)
    }
    expect(getAccountHealth(r.db, 'slack', 'acme')).toMatchObject({ status: 'degraded', reason: 'app_rate_limited' })
    throttle = false
    r.clock.advance(3_600_001)
    await cycle(r)
    expect(getAccountHealth(r.db, 'slack', 'acme')?.status).toBe('ok')
  })
})
