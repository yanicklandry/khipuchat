/**
 * End-to-end daemon scenario against the fake Slack API (tasks 8.1 to 8.3).
 * Every request goes through the injected fake fetch; nothing reaches Slack.
 */
import { describe, it, expect } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb, setPlatformLastSyncedAt } from '../src/db'
import { createSlackAdapter } from '../src/platforms/slack/sync'
import { collectSlackStatus, renderSlackStatus } from '../src/platforms/slack/status'
import { getAccountHealth } from '../src/account-health'
import { runAdapterCycle } from '../src/watch-events'
import type { AccountRegistry } from '../src/account-registry'
import type { PlatformAdapter } from '../src/platforms/types'
import { FakeClock, FakeSlack, channel, dm, msg, workspace } from './helpers/fake-slack'

const ACME_TOKEN = 'xoxc-100-200-300-e2eacmefake'
const ACME_COOKIE = 'xoxd-e2e-acme-cookie'
const ACME_COOKIE_NEW = 'xoxd-e2e-acme-cookie-renewed'
const BETA_TOKEN = 'xoxp-400-500-600-e2ebetafake'
const GAMMA_TOKEN = 'xoxc-700-800-900-e2egammafake'
const SECRETS = [ACME_TOKEN, ACME_COOKIE, ACME_COOKIE_NEW, BETA_TOKEN, GAMMA_TOKEN]

const MINUTE = 60_000
const SETTINGS = { SLACK_WATCH_CHANNELS: 'ops', SLACK_BACKFILL_PAGES_PER_CYCLE: '2', SLACK_CONVERSATION_REFRESH_MS: '120000' }

type Fields = Record<string, string>

interface World {
  db: Database.Database
  slack: FakeSlack
  clock: FakeClock
  logs: string[]
  fields: Record<string, Fields>
  adapters: Map<string, PlatformAdapter>
}

const sec = (clock: FakeClock): number => Math.floor(clock.now() / 1000)
let seq = 0
/** A Slack ts at the fake clock's current time, unique within the run. */
const nowTs = (clock: FakeClock): string => `${sec(clock)}.${String(++seq).padStart(6, '0')}`

function world(): World {
  const db = initDb(':memory:')
  const acme = workspace({ token: ACME_TOKEN, cookie: encodeURIComponent(ACME_COOKIE), teamId: 'TACME', teamName: 'Acme' })
  acme.conversations.push(channel('CACMEOPS1', 'ops'), channel('CACMERND1', 'random'), dm('DACMEDM01', 'UFRIEND'))
  acme.users.set('UFRIEND', 'Friend')
  const beta = workspace({ token: BETA_TOKEN, teamId: 'TBETA', teamName: 'Beta' })
  beta.conversations.push(channel('CBETAGEN1', 'general'))
  const slack = new FakeSlack(acme, beta)
  slack.pageSize = 3
  const clock = new FakeClock()
  // 20 old messages in #random, one day back: the history import needs several cycles.
  for (let i = 0; i < 20; i++) slack.post('TACME', 'CACMERND1', msg(`${sec(clock) - 86_400 + i}.000100`, `random-old-${i}`))
  slack.post('TACME', 'CACMEOPS1', msg(`${sec(clock) - 3_600}.000100`, 'ops-old'))
  slack.post('TACME', 'DACMEDM01', msg(`${sec(clock) - 1_800}.000100`, 'dm-old', { user: 'UFRIEND' }))
  slack.post('TBETA', 'CBETAGEN1', msg(`${sec(clock) - 600}.000100`, 'beta-old'))
  const w: World = {
    db, slack, clock, logs: [], adapters: new Map(),
    fields: {
      acme: { SLACK_USER_TOKEN: ACME_TOKEN, SLACK_COOKIE: ACME_COOKIE, ...SETTINGS },
      beta: { SLACK_USER_TOKEN: BETA_TOKEN, ...SETTINGS },
      gamma: { SLACK_USER_TOKEN: GAMMA_TOKEN },
    },
  }
  start(w)
  return w
}

/** (Re)creates every adapter, as a daemon start does. */
function start(w: World, only?: string): void {
  for (const account of Object.keys(w.fields)) {
    if (only !== undefined && account !== only) continue
    w.adapters.set(account, createSlackAdapter(account, { name: account, fields: w.fields[account] }, {
      mode: 'daemon',
      deps: { fetch: w.slack.fetch, clock: w.clock, env: {}, log: (l) => w.logs.push(l) },
    }))
  }
}

/** One daemon round: every account's cycle, then a minute passes. */
async function round(w: World): Promise<void> {
  for (const adapter of w.adapters.values()) {
    // The daemon logs and rethrows a failed cycle; the Slack adapter resolves instead.
    await runAdapterCycle(adapter, w.db)
  }
  w.clock.advance(MINUTE)
}

function texts(db: Database.Database, chatExternalId: string): string[] {
  return (db.prepare(`
    SELECT m.text FROM messages m JOIN chats c ON c.id = m.chat_id
    WHERE c.platform = 'slack' AND c.external_id = ? ORDER BY m.external_id
  `).pluck().all(chatExternalId) as string[])
}

function origin(db: Database.Database, text: string): string | null {
  return (db.prepare(`
    SELECT e.origin FROM message_events e JOIN messages m ON m.id = e.message_id WHERE m.text = ?
  `).pluck().get(text) as string | undefined) ?? null
}

function counts(db: Database.Database): { messages: number; events: number; distinct: number } {
  return {
    messages: db.prepare('SELECT COUNT(*) FROM messages').pluck().get() as number,
    events: db.prepare('SELECT COUNT(*) FROM message_events').pluck().get() as number,
    distinct: db.prepare('SELECT COUNT(DISTINCT message_id) FROM message_events').pluck().get() as number,
  }
}

/** Emulates a daemon that records the account sync time (decision D1, pending PR #17). */
function markSynced(w: World, account: string): void {
  setPlatformLastSyncedAt('slack', account, sec(w.clock))
}

describe('Slack end-to-end daemon scenario', () => {
  it('syncs two accounts, spreads the history import, keeps the watched cadence, follows threads, resumes, recovers auth and isolates a misconfigured account', async () => {
    const w = world()

    // First round: every conversation initialized, the history import started but not finished.
    await round(w)
    expect(texts(w.db, 'CACMEOPS1')).toEqual(['ops-old'])
    expect(texts(w.db, 'DACMEDM01')).toEqual(['dm-old'])
    expect(texts(w.db, 'CBETAGEN1')).toEqual(['beta-old'])
    const afterFirst = texts(w.db, 'CACMERND1').length
    expect(afterFirst).toBeGreaterThan(0)
    expect(afterFirst).toBeLessThan(20)
    expect(getAccountHealth(w.db, 'slack', 'gamma')).toMatchObject({ status: 'misconfigured', reason: 'missing_cookie' })
    expect(w.slack.calls.filter((c) => c.params['token'] === GAMMA_TOKEN)).toHaveLength(0)
    for (const a of ['acme', 'beta']) markSynced(w, a)

    // Watched channel: a message posted now is stored within two rounds, while the import continues.
    for (let i = 0; i < 4; i++) {
      w.slack.post('TACME', 'CACMEOPS1', msg(nowTs(w.clock), `ops-live-${i}`))
      await round(w)
      expect(texts(w.db, 'CACMEOPS1')).toContain(`ops-live-${i}`)
    }
    expect(texts(w.db, 'CACMERND1').length).toBeGreaterThan(afterFirst)

    // A thread that starts late (5.2): the parent is read while nobody has replied yet,
    // so no later history read returns it. The first reply, posted minutes later, is
    // found by the late-reply scan within the watched cadence and reaches the event
    // stream as a new message; a second reply follows the tracked thread.
    const parent = nowTs(w.clock)
    w.slack.post('TACME', 'CACMEOPS1', msg(parent, 'thread-parent'))
    await round(w)
    expect(texts(w.db, 'CACMEOPS1')).toContain('thread-parent')
    w.clock.advance(2 * MINUTE)
    w.slack.post('TACME', 'CACMEOPS1', msg(nowTs(w.clock), 'thread-first'), parent)
    for (let i = 0; i < 3 && !texts(w.db, 'CACMEOPS1').includes('thread-first'); i++) await round(w)
    expect(texts(w.db, 'CACMEOPS1')).toContain('thread-first')
    expect(origin(w.db, 'thread-first')).toBe('live')
    w.slack.post('TACME', 'CACMEOPS1', msg(nowTs(w.clock), 'thread-reply'), parent)
    for (let i = 0; i < 3; i++) await round(w)
    expect(texts(w.db, 'CACMEOPS1')).toContain('thread-reply')
    expect(origin(w.db, 'thread-reply')).toBe('live')
    const links = w.db.prepare("SELECT reply_to_external_id FROM messages WHERE text IN ('thread-first', 'thread-reply')").pluck().all()
    expect(links).toEqual([parent, parent])

    // Let the history import finish.
    for (let i = 0; i < 10; i++) await round(w)
    expect(texts(w.db, 'CACMERND1')).toHaveLength(20)

    // Restart: new adapters, same database. Reads resume from the stored positions.
    start(w)
    const before = w.slack.calls.length
    w.slack.post('TBETA', 'CBETAGEN1', msg(nowTs(w.clock), 'beta-after-restart'))
    for (let i = 0; i < 6 && !texts(w.db, 'CBETAGEN1').includes('beta-after-restart'); i++) await round(w)
    expect(texts(w.db, 'CBETAGEN1')).toContain('beta-after-restart')
    const opsReads = w.slack.calls.slice(before).filter((c) => c.method === 'conversations.history' && c.params['channel'] === 'CACMEOPS1')
    expect(opsReads.length).toBeGreaterThan(0)
    for (const c of opsReads) expect(c.params['oldest']).not.toBe('0.000000')

    // acme's session cookie is revoked; beta keeps syncing.
    w.slack.ws('TACME').cookie = encodeURIComponent(ACME_COOKIE_NEW)
    w.slack.post('TACME', 'CACMEOPS1', msg(nowTs(w.clock), 'ops-while-revoked'))
    for (let i = 0; i < 2; i++) {
      w.slack.post('TBETA', 'CBETAGEN1', msg(nowTs(w.clock), `beta-during-outage-${i}`))
      await round(w)
    }
    // The auth check runs every 30 minutes: keep going until it notices.
    for (let i = 0; i < 31 && getAccountHealth(w.db, 'slack', 'acme')?.status !== 'needs_reauth'; i++) await round(w)
    expect(getAccountHealth(w.db, 'slack', 'acme')).toMatchObject({ status: 'needs_reauth', reason: 'invalid_auth' })
    for (let i = 0; i < 6 && !texts(w.db, 'CBETAGEN1').includes('beta-during-outage-1'); i++) await round(w)
    expect(texts(w.db, 'CBETAGEN1')).toEqual(expect.arrayContaining(['beta-during-outage-0', 'beta-during-outage-1']))
    expect(getAccountHealth(w.db, 'slack', 'beta')?.status).toBe('ok')
    expect(w.logs.filter((l) => l.includes('khipu slack login --account acme'))).toHaveLength(1)

    // New credentials (khipu slack login wrote them; the daemon reloads the account).
    w.fields.acme = { ...w.fields.acme, SLACK_COOKIE: ACME_COOKIE_NEW }
    start(w, 'acme')
    await round(w)
    await round(w)
    expect(getAccountHealth(w.db, 'slack', 'acme')?.status).toBe('ok')
    expect(texts(w.db, 'CACMEOPS1')).toContain('ops-while-revoked')

    // The misconfigured account never sent a request and never blocked the others.
    expect(w.slack.calls.filter((c) => c.params['token'] === GAMMA_TOKEN)).toHaveLength(0)
    expect(getAccountHealth(w.db, 'slack', 'gamma')?.status).toBe('misconfigured')

    // No duplicates: one event per stored message, one stored row per Slack message.
    const c = counts(w.db)
    expect(c.events).toBe(c.messages)
    expect(c.distinct).toBe(c.messages)
    const posted = w.slack.workspaces.reduce((n, ws) => n + [...ws.history.values()].reduce((m, h) => m + h.length, 0) + [...ws.replies.values()].reduce((m, r) => m + r.length, 0), 0)
    expect(c.messages).toBe(posted)
  })
})

describe('Slack event origins with message-events', () => {
  it('marks a first sync and a newly found conversation as historical, and new messages in established ones as new', async () => {
    const w = world()
    delete w.fields.gamma
    w.adapters.delete('gamma')
    await round(w)
    for (const t of ['ops-old', 'dm-old', 'beta-old', 'random-old-19']) expect(origin(w.db, t)).toBe('backfill')
    for (const a of ['acme', 'beta']) markSynced(w, a)

    w.slack.post('TACME', 'CACMEOPS1', msg(nowTs(w.clock), 'ops-new'))
    w.slack.post('TBETA', 'CBETAGEN1', msg(nowTs(w.clock), 'beta-new'))
    // ops is watched (every minute); beta's general is active (every 5 minutes).
    for (let i = 0; i < 6 && origin(w.db, 'beta-new') === null; i++) await round(w)
    expect(origin(w.db, 'ops-new')).toBe('live')
    expect(origin(w.db, 'beta-new')).toBe('live')

    // Older history imported later is still historical.
    for (let i = 0; i < 10; i++) await round(w)
    expect(origin(w.db, 'random-old-0')).toBe('backfill')

    // A conversation joined later: its existing messages are historical, later ones new.
    w.slack.ws('TACME').conversations.push(channel('CACMENEW1', 'launch'))
    w.slack.post('TACME', 'CACMENEW1', msg(`${sec(w.clock) - 7_200}.000100`, 'launch-old'))
    w.slack.post('TACME', 'CACMENEW1', msg(nowTs(w.clock), 'launch-recent'))
    for (let i = 0; i < 3 && texts(w.db, 'CACMENEW1').length < 2; i++) await round(w)
    expect(origin(w.db, 'launch-old')).toBe('backfill')
    expect(origin(w.db, 'launch-recent')).toBe('backfill')
    w.slack.post('TACME', 'CACMENEW1', msg(nowTs(w.clock), 'launch-new'))
    // `launch` is active (recent message): polled every 5 minutes.
    for (let i = 0; i < 6 && origin(w.db, 'launch-new') === null; i++) await round(w)
    expect(origin(w.db, 'launch-new')).toBe('live')
  })
})

describe('Slack secret hygiene over a full fake cycle', () => {
  it('keeps every token and cookie out of logs, health rows, stored identities and status output', async () => {
    const w = world()
    await round(w)
    w.slack.ws('TACME').cookie = 'xoxd-revoked'
    w.slack.overrides.push((call) => (call.method === 'conversations.history' && call.team === 'TBETA'
      ? new Response('upstream error', { status: 503 }) : null))
    for (let i = 0; i < 32; i++) await round(w)
    expect(getAccountHealth(w.db, 'slack', 'acme')?.status).toBe('needs_reauth')

    const registry: AccountRegistry = {
      listAccounts: () => Object.keys(w.fields),
      credentialsFor: (_p, a) => ({ name: a, fields: w.fields[a] }),
    }
    const surfaces = [
      w.logs.join('\n'),
      JSON.stringify(w.db.prepare('SELECT * FROM account_health').all()),
      JSON.stringify(w.db.prepare('SELECT * FROM slack_accounts').all()),
      renderSlackStatus(collectSlackStatus(w.db, registry, w.clock.now(), {}), true),
    ]
    expect(w.logs.length).toBeGreaterThan(0)
    for (const text of surfaces) {
      for (const secret of [...SECRETS, encodeURIComponent(ACME_COOKIE)]) expect(text).not.toContain(secret)
      expect(text).not.toMatch(/xox[a-z]-[0-9]/)
    }
  })
})
