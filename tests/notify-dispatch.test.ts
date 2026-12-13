import { beforeEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { registerVerdictConsumer } from '../src/triage/outbox'
import { NO_APPROVAL_OFFER } from '../src/notify/approval-offer'
import { createChannelAdapters } from '../src/notify/channels'
import { createHttpPort } from '../src/notify/channels/http'
import type { ResolvedNotifyConfig } from '../src/notify/config'
import { deliverRow, type DeliverDeps } from '../src/notify/deliver'
import { runTick, type DispatcherDeps } from '../src/notify/dispatcher'
import { runFollowups } from '../src/notify/followups'
import { NOTIFIER_CONSUMER } from '../src/notify/intake-verdicts'
import { queueNotification } from '../src/notify/requests'
import { claimForSend, getNotification, insertNotification, listByStatus, transition, type NewNotification } from '../src/notify/store'
import { redeemCallback } from '../src/notify/callbacks'
import { recordFeedback } from '../src/triage/feedback'
import { initDb } from '../src/db'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  ALL_SECRETS, NOW_S, fakeClock, fakeFetch, fakePresenceReader, fileConfig, happyChannels, openArchive, resolvedConfig,
  seedExpeditionVerdict, seqRandom, zoned, type FakeFetch, type ScriptedResponse, type CapturedRequest, type FakeClock,
} from './fixtures/notify-fixtures'

let db: Database.Database
let lines: string[]
let clock: FakeClock
beforeEach(() => { db = openArchive(); lines = []; clock = fakeClock() })

function deliverDeps(f: FakeFetch, config: ResolvedNotifyConfig = resolvedConfig(), presence = fakePresenceReader('apart')): DeliverDeps {
  return {
    db, config, channels: createChannelAdapters(config, createHttpPort(f)), presence, offer: NO_APPROVAL_OFFER,
    nowS: clock.nowS, random: seqRandom(), log: (l) => lines.push(l),
  }
}
let n = 0
function queued(over: Partial<NewNotification> = {}): number {
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `r:${++n}`, decision_id: null, origin: null, urgency: 'normal', collapse_key: 'c',
    content: { headline: '#08-expedition (Slack work)', summary: 'secret summary text', platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
    approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S, ...over,
  }).id
  transition(db, id, { status: 'queued' }, NOW_S)
  return id
}
const hosts = (f: FakeFetch): string[] => [...new Set(f.requests.map((r) => new URL(r.url).host))]
const byUrl = (fail: (req: CapturedRequest) => ScriptedResponse | null) => (req: CapturedRequest): ScriptedResponse => fail(req) ?? happyChannels(req)

describe('deliver (Req 3.4, 4.1, 4.3, 4.5, 4.6, 7.6 to 7.8)', () => {
  it('sends along the route recording presence, target and rendered text', async () => {
    const f = fakeFetch(happyChannels)
    const id = queued()
    expect(await deliverRow(deliverDeps(f), getNotification(db, id)!)).toBe('sent')
    expect(getNotification(db, id)).toMatchObject({
      status: 'sent', presence_state: 'apart', route: ['phone', 'tg'], route_pos: 0, target_id: 'phone', channel: 'ntfy',
      provider_ref: 'ntfy-msg-1', rendered_title: '#08-expedition (Slack work)', sent_at: NOW_S, attempts: 1, followup: null,
    })
    expect(JSON.parse(f.requests[0]!.body!).topic).toBe('phone-topic')
    expect(lines).toEqual([`[notify] sent #${id} target=phone channel=ntfy presence=apart attempt=1`])
  })

  it('falls back after a permanent failure, deleting that attempt callback', async () => {
    const f = fakeFetch(byUrl((r) => (r.url.startsWith('https://ntfy') ? { status: 403 } : null)))
    const id = queued()
    expect(await deliverRow(deliverDeps(f), getNotification(db, id)!)).toBe('sent')
    expect(getNotification(db, id)).toMatchObject({ target_id: 'tg', channel: 'telegram', route_pos: 1, provider_ref: '4242:77', attempts: 2 })
    expect(db.prepare('SELECT COUNT(*) FROM notify_callbacks WHERE notification_id = ?').pluck().get(id)).toBe(1)
  })

  it('retries transient failures at 15 s and 60 s, then falls back', async () => {
    const f = fakeFetch(byUrl((r) => (r.url.startsWith('https://ntfy') ? { status: 503 } : null)))
    const deps = deliverDeps(f)
    const id = queued()
    expect(await deliverRow(deps, getNotification(db, id)!)).toBe('retry')
    expect(getNotification(db, id)).toMatchObject({ status: 'queued', next_attempt_at: NOW_S + 15, target_attempts: 1, status_reason: 'http 503' })
    clock.advance(15)
    expect(await deliverRow(deps, getNotification(db, id)!)).toBe('retry')
    expect(getNotification(db, id)!.next_attempt_at).toBe(NOW_S + 15 + 60)
    clock.advance(60)
    expect(await deliverRow(deps, getNotification(db, id)!)).toBe('sent')
    expect(getNotification(db, id)).toMatchObject({ target_id: 'tg', attempts: 4 })
    expect(f.requests.filter((r) => r.url.startsWith('https://ntfy'))).toHaveLength(3)
  })

  it('honours a longer retry-after', async () => {
    const f = fakeFetch(byUrl((r) => (r.url.startsWith('https://ntfy') ? { status: 429, headers: { 'Retry-After': '120' } } : null)))
    const id = queued()
    await deliverRow(deliverDeps(f), getNotification(db, id)!)
    expect(getNotification(db, id)!.next_attempt_at).toBe(NOW_S + 120)
  })

  it('fails a row after every target, with its log line, and only calls configured hosts', async () => {
    const f = fakeFetch(() => ({ status: 400 }))
    const id = queued({ urgency: 'critical' })
    expect(await deliverRow(deliverDeps(f), getNotification(db, id)!)).toBe('failed')
    expect(getNotification(db, id)).toMatchObject({ status: 'failed', status_reason: 'http 400', route: ['critical', 'phone'] })
    expect(lines.at(-1)).toBe(`[notify] failed #${id} tried=critical,phone`)
    expect(hosts(f).sort()).toEqual(['api.pushover.net', 'ntfy.example.test'])
    expect(lines.join('\n')).not.toContain('secret summary')
  })

  it('fails with no available target, and supports a forced target', async () => {
    const config = resolvedConfig(fileConfig(), { ...ALL_SECRETS, telegramBotToken: null, pushover: null }, {
      targets: resolvedConfig().targets.map((t) => ({ ...t, available: false })),
    })
    const id = queued()
    expect(await deliverRow(deliverDeps(fakeFetch(), config), getNotification(db, id)!)).toBe('failed')
    expect(getNotification(db, id)).toMatchObject({ status_reason: 'no_available_target' })
    const f = fakeFetch(happyChannels)
    const forced = queued()
    expect(await deliverRow(deliverDeps(f), getNotification(db, forced)!, { forceTarget: 'tg' })).toBe('sent')
    expect(getNotification(db, forced)).toMatchObject({ route: ['tg'], target_id: 'tg' })
  })

  it('records the Pushover emergency receipt for follow-ups', async () => {
    const f = fakeFetch(happyChannels)
    const id = queued({ urgency: 'critical' })
    await deliverRow(deliverDeps(f), getNotification(db, id)!)
    expect(getNotification(db, id)).toMatchObject({ channel: 'pushover', provider_ref: 'rcpt1', followup: 'receipt' })
  })
})

describe('follow-ups (Req 7.9, 9.7)', () => {
  async function sentCritical(f: FakeFetch): Promise<{ id: number; deps: DeliverDeps }> {
    const deps = deliverDeps(f)
    const id = queued({ urgency: 'critical' })
    await deliverRow(deps, getNotification(db, id)!)
    return { id, deps }
  }

  it('records an acknowledgment within one poll', async () => {
    const f = fakeFetch(byUrl((r) => (r.url.includes('/receipts/rcpt1.json') ? { json: { status: 1, acknowledged: 1, acknowledged_at: NOW_S + 40, expired: 0 } } : null)))
    const { id, deps } = await sentCritical(f)
    expect(await runFollowups({ db, pushover: deps.channels.pushover!, nowS: clock.nowS, log: (l) => lines.push(l) })).toBe(1)
    expect(getNotification(db, id)).toMatchObject({ acked_at: NOW_S + 40, ack_via: 'pushover', followup: null })
  })

  it('clears the follow-up on expiry and keeps polling while open', async () => {
    let expired = 0
    const f = fakeFetch(byUrl((r) => (r.url.includes('/receipts/rcpt1.json') ? { json: { status: 1, acknowledged: 0, expired } } : null)))
    const { id, deps } = await sentCritical(f)
    const run = () => runFollowups({ db, pushover: deps.channels.pushover!, nowS: clock.nowS, log: () => {} })
    expect(await run()).toBe(0)
    expect(getNotification(db, id)!.followup).toBe('receipt')
    expired = 1
    expect(await run()).toBe(1)
    expect(getNotification(db, id)).toMatchObject({ followup: null, acked_at: null })
  })

  it('cancels the receipt after a Not important press elsewhere', async () => {
    const f = fakeFetch(happyChannels)
    const { id, deps } = await sentCritical(f)
    const cb = db.prepare('SELECT * FROM notify_callbacks WHERE notification_id = ?').get(id) as { nonce_hash: string }
    expect(cb).toBeDefined()
    transition(db, id, { action_taken: 'not_important', followup: 'cancel' }, NOW_S)
    await runFollowups({ db, pushover: deps.channels.pushover!, nowS: clock.nowS, log: () => {} })
    expect(f.requests.at(-1)!.url).toBe('https://api.pushover.net/1/receipts/rcpt1/cancel.json')
    expect(getNotification(db, id)!.followup).toBeNull()
    void redeemCallback; void recordFeedback
  })
})

describe('dispatcher tick (Req 1.3, 5.2, 5.4, 6.1 to 6.3, 11.4)', () => {
  function tickDeps(f: FakeFetch, file = fileConfig(), presence = fakePresenceReader('apart')): DispatcherDeps {
    const config = resolvedConfig(file)
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    return { ...deliverDeps(f, config), readPresence: presence, serverZone: 'UTC' }
  }

  it('sends a verdict within one tick', async () => {
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    const f = fakeFetch(happyChannels)
    const { decisionId } = seedExpeditionVerdict()
    const result = await runTick(tickDeps(f))
    expect(result).toMatchObject({ intake: 1, gated: 1, delivered: 1 })
    expect(db.prepare('SELECT status, target_id FROM notifications WHERE decision_id = ?').get(decisionId)).toEqual({ status: 'sent', target_id: 'phone' })
    expect(JSON.parse(f.requests[0]!.body!).actions.map((a: { label: string }) => a.label)).toEqual(['Not important'])
  })

  it('holds during quiet hours and releases one original, or a summary', async () => {
    const quietFile = fileConfig({ quiet_hours: { start: '22:00', end: '07:00', timezone: 'UTC' } })
    clock.set(zoned('2027-01-15T23:00', 'UTC'))
    const f = fakeFetch(happyChannels)
    const deps = tickDeps(f, quietFile)
    const one = queued(); transition(db, one, { status: 'pending' }, clock.nowS())
    await runTick(deps)
    expect(getNotification(db, one)).toMatchObject({ status: 'deferred', bucket: 'quiet', release_at: zoned('2027-01-16T07:00', 'UTC') })
    expect(f.requests).toHaveLength(0)
    clock.set(zoned('2027-01-16T07:00', 'UTC'))
    await runTick(deps)
    expect(getNotification(db, one)).toMatchObject({ status: 'sent', released: true })

    clock.set(zoned('2027-01-16T23:00', 'UTC'))
    const a = queued({ collapse_key: 'a', content: { ...getNotification(db, one)!.content, summary: 'first' } })
    const b = queued({ collapse_key: 'b', content: { ...getNotification(db, one)!.content, summary: 'second' } })
    transition(db, a, { status: 'pending' }, clock.nowS()); transition(db, b, { status: 'pending' }, clock.nowS())
    await runTick(deps)
    clock.set(zoned('2027-01-17T07:00', 'UTC'))
    await runTick(deps)
    const summary = getNotification(db, getNotification(db, a)!.summary_id!)!
    expect(summary).toMatchObject({ kind: 'summary', status: 'sent' })
    expect(summary.content.headline).toBe('2 alerts during quiet hours')
    expect(getNotification(db, b)).toMatchObject({ status: 'merged', summary_id: summary.id })
  })

  it('turns a burst into a summary with merged links, and suppresses duplicates', async () => {
    const f = fakeFetch(happyChannels)
    const deps = tickDeps(f)
    const ids = [1, 2, 3, 4].map((i) => insertNotification(db, {
      kind: 'verdict', source_ref: `b:${i}`, decision_id: null, origin: null, urgency: 'normal', collapse_key: 'chat:3',
      content: { headline: '#08-expedition (Slack work)', summary: `msg ${i}`, platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
      approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S,
    }).id)
    const dup = insertNotification(db, {
      kind: 'verdict', source_ref: 'b:dup', decision_id: null, origin: null, urgency: 'normal', collapse_key: 'chat:3',
      content: { headline: '#08-expedition (Slack work)', summary: 'MSG 1', platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
      approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S,
    }).id
    await runTick(deps)
    expect(ids.map((id) => getNotification(db, id)!.status)).toEqual(['sent', 'sent', 'deferred', 'deferred'])
    expect(getNotification(db, dup)).toMatchObject({ status: 'suppressed', status_reason: 'duplicate' })
    clock.advance(300)
    await runTick(deps)
    const summary = getNotification(db, getNotification(db, ids[2]!)!.summary_id!)!
    expect(summary).toMatchObject({ kind: 'summary', status: 'sent' })
    expect(summary.content.headline).toBe('2 more important messages in #08-expedition (Slack work)')
    expect(getNotification(db, ids[3]!)!.summary_id).toBe(summary.id)
  })

  it('holds past the hourly limit in the rate bucket', async () => {
    const f = fakeFetch(happyChannels)
    const deps = tickDeps(f, fileConfig({ collapse: { hourly_limit: 2, burst_max: 50 } }))
    const ids = [1, 2, 3].map((i) => { const id = queued({ collapse_key: `k${i}`, content: { headline: 'h', summary: `s${i}`, platform: null, sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null } }); transition(db, id, { status: 'pending' }, NOW_S); return id })
    await runTick(deps)
    expect(ids.map((id) => getNotification(db, id)!.status)).toEqual(['sent', 'sent', 'deferred'])
    expect(getNotification(db, ids[2]!)).toMatchObject({ bucket: 'rate', release_at: NOW_S + 3600 })
  })

  it('delivers a request row queued from a separate connection', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-dispatch-'))
    try {
      db = initDb(path.join(dir, 'archive.db'))
      const other = new Database(path.join(dir, 'archive.db'))
      const r = queueNotification({ origin: 'action-runner', key: 'run:1', urgency: 'normal', title: 'Report ready', body: 'Drafted.' }, other, NOW_S)
      other.close()
      const f = fakeFetch(happyChannels)
      await runTick(tickDeps(f))
      expect(getNotification(db, (r as { notification_id: number }).notification_id)).toMatchObject({ kind: 'request', status: 'sent' })
      expect(JSON.parse(f.requests[0]!.body!)).toMatchObject({ title: 'Report ready', message: 'Drafted.\nUrgency: normal' })
    } finally {
      db.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('review fixes', () => {
    const verdict = (over: Partial<NewNotification> = {}): number => insertNotification(db, {
      kind: 'verdict', source_ref: `rv:${++n}`, decision_id: null, origin: null, urgency: 'normal', collapse_key: 'k',
      content: { headline: 'h', summary: `s${n}`, platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
      approval: null, open_url: null, status: 'pending', status_reason: null, now: clock.nowS(), ...over,
    }).id

    it('never dedupes or merges approval requests: each keeps its own Do it', async () => {
      const f = fakeFetch(happyChannels)
      const deps = { ...tickDeps(f), offer: { offer: () => true } }
      const ids = [1, 2, 3, 4].map((i) => (queueNotification({
        origin: 'action-runner', key: `run:${i}`, urgency: 'normal', title: 'Approve the report', body: '',
        approval: { action_id: 'adv-report', params: { ticket: `T-${i}` }, decision_id: null },
      }, db, clock.nowS()) as { notification_id: number }).notification_id)
      await runTick(deps)
      clock.advance(300)
      await runTick(deps)
      const rows = ids.map((id) => getNotification(db, id)!)
      expect(rows.map((r) => [r.status, r.summary_id])).toEqual([['sent', null], ['sent', null], ['sent', null], ['sent', null]])
      expect(listByStatus(db, 'merged', 10)).toEqual([])
    })

    it('a health problem after its resolved alert is not a duplicate', async () => {
      const f = fakeFetch(happyChannels)
      const deps = tickDeps(f)
      const health = (summary: string): number => verdict({ kind: 'health', collapse_key: 'health:slack/work', content: { ...getContent(summary) } })
      const getContent = (summary: string) => ({ headline: 'Slack work', summary, platform: 'slack' as const, sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null })
      const first = health('needs sign-in again'); await runTick(deps)
      clock.advance(60); const resolved = health('works again'); await runTick(deps)
      clock.advance(60); const again = health('needs sign-in again'); await runTick(deps)
      expect([first, resolved].map((id) => getNotification(db, id)!.status)).toEqual(['sent', 'sent'])
      expect(getNotification(db, again)!.status).not.toBe('suppressed')
      // a plain repeat right after is still a duplicate
      const repeat = health('needs sign-in again'); await runTick(deps)
      expect(getNotification(db, repeat)).toMatchObject({ status: 'suppressed', status_reason: 'duplicate' })
    })

    it('a summary of critical alerts still bypasses quiet hours', async () => {
      const quietFile = fileConfig({ quiet_hours: { start: '22:00', end: '07:00', timezone: 'UTC' } })
      clock.set(zoned('2027-01-15T23:00', 'UTC'))
      const f = fakeFetch(happyChannels)
      const deps = tickDeps(f, quietFile)
      const ids = [1, 2, 3, 4].map(() => verdict({ urgency: 'critical' }))
      await runTick(deps)
      expect(ids.map((id) => getNotification(db, id)!.status)).toEqual(['sent', 'sent', 'deferred', 'deferred'])
      clock.advance(300)
      await runTick(deps)
      const summary = getNotification(db, getNotification(db, ids[2]!)!.summary_id!)!
      expect(summary).toMatchObject({ kind: 'summary', status: 'sent', status_reason: null })
    })

    it('a row that throws fails alone; the next row is still delivered', async () => {
      const f = fakeFetch(happyChannels)
      let calls = 0
      const deps = { ...tickDeps(f), random: (b: number) => { if (calls++ === 0) throw new TypeError('boom'); return Buffer.alloc(b, calls) } }
      const a = verdict({ collapse_key: 'x' }); const b = verdict({ collapse_key: 'y' })
      await runTick(deps)
      expect(getNotification(db, a)).toMatchObject({ status: 'failed', status_reason: 'internal_error' })
      expect(getNotification(db, b)!.status).toBe('sent')
      expect(lines).toContain(`[notify] failed #${a} internal error: TypeError`)
    })

    it('skips a row another dispatcher already claimed', async () => {
      const f = fakeFetch(happyChannels)
      const id = queued()
      const stale = getNotification(db, id)!
      expect(claimForSend(db, id, { target_id: 'phone', attempts: 1, target_attempts: 1 }, NOW_S)).toBe(true)
      expect(await deliverRow(deliverDeps(f), stale)).toBe('skipped')
      expect(f.requests).toHaveLength(0)
    })
  })
})
