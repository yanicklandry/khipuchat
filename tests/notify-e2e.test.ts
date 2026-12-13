import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createIngressApp } from '../src/ingress/app'
import type { IngressConfig } from '../src/ingress/types'
import { notifyIngressModule } from '../src/notify/ingress-module'
import { readApprovals, registerApprovalConsumer } from '../src/notify/approvals'
import { startNotifier, type NotifierHandle } from '../src/notify/runtime'
import { runNotifyCli } from '../src/notify/cli'
import {
  BASE_FILE, NOW_S, SIGNING_KEY, fakeClock, fakeFetch, fakePresenceReader, happyChannels, openArchive, saveSlackIdentity, seedExpeditionVerdict,
  type CapturedRequest, type FakeClock, type FakeFetch,
} from './fixtures/notify-fixtures'

// The expedition scenario end to end, with fake fetch only (Req 1.1, 4.1, 4.6, 7.3, 7.9, 9.2,
// 9.3, 11.5, 12.1, 14.6).
const ENV = { KHIPU_NOTIFY_CONFIG: '/cfg/n.json', INGRESS_SIGNING_KEY: SIGNING_KEY, PUSHOVER_APP_TOKEN: 'app', PUSHOVER_USER_KEY: 'usr', TELEGRAM_NOTIFY_BOT_TOKEN: '9:bot' }
const INGRESS: IngressConfig = { host: '127.0.0.1', port: 3336, trustProxy: false, tokens: { master: 'm'.repeat(40), perModule: new Map() }, signingKey: SIGNING_KEY }

let db: Database.Database
let clock: FakeClock
let handle: NotifierHandle
let acked = false
let f: FakeFetch
beforeEach(() => {
  db = openArchive()
  clock = fakeClock()
  acked = false
  saveSlackIdentity()
  f = fakeFetch((req: CapturedRequest) => (req.url.includes('/receipts/rcpt1.json') && acked
    ? { json: { status: 1, acknowledged: 1, acknowledged_at: NOW_S + 400, expired: 0 } }
    : happyChannels(req)))
  handle = startNotifier({
    env: ENV, mode: 'once', fetchImpl: f, nowMs: clock.nowMs, log: () => {}, readFile: () => JSON.stringify(BASE_FILE),
    presence: fakePresenceReader('apart'), db, offer: { offer: (action) => action.id === 'adv-report' },
  })!
})
afterEach(() => handle.stop())

const app = () => createIngressApp({ config: INGRESS, modules: [notifyIngressModule], db, log: { info: () => {}, warn: () => {}, error: () => {} }, env: { KHIPU_NOTIFY_CONFIG: '/nonexistent/n.json' }, now: () => new Date(clock.nowMs()) })
const ntfyBodies = () => f.requests.filter((r) => r.url === 'https://ntfy.example.test/').map((r) => JSON.parse(r.body!) as { topic: string; title: string; actions: Array<{ label: string; url: string }>; click: string })

describe('expedition scenario end to end', () => {
  it('alerts the phone, takes Not important, escalates a critical alert by Pushover, and hands a Do it to action-runner', async () => {
    registerApprovalConsumer('action-runner')

    // 1. An important #08-expedition message while laptop and phone are apart => phone ntfy topic.
    const first = seedExpeditionVerdict({ action: { id: 'adv-report', params: { ticket: 'T-123' } }, ts: '1700000500.000100' })
    await handle.drain(10_000)
    const sent = ntfyBodies()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ topic: 'phone-topic', title: 'High: #08-expedition (Slack work)' })
    expect(sent[0]!.actions.map((a) => a.label)).toEqual(['Open', 'Do it', 'Not important'])
    expect(sent[0]!.actions[0]!.url).toBe('https://acme.slack.com/archives/C08EXP/p1700000500000100')

    // 2. Not important through the real ingress app => triage feedback.
    const notImportant = new URL(sent[0]!.actions[2]!.url).pathname
    const res = await request(app()).post(notImportant)
    expect(res.body).toEqual({ ok: true, action: 'not_important', outcome: 'feedback_recorded' })
    expect(db.prepare('SELECT feedback, feedback_source FROM triage_decisions WHERE id = ?').get(first.decisionId)).toEqual({ feedback: 'not_important', feedback_source: 'notifier' })

    // 3. A critical verdict goes to Pushover as an emergency; the receipt is acknowledged.
    clock.advance(400)
    const critical = seedExpeditionVerdict({ urgency: 'critical', summary: 'server down' })
    acked = true
    await handle.drain(10_000)
    const push = f.requests.find((r) => r.url === 'https://api.pushover.net/1/messages.json')!
    expect(new URLSearchParams(push.body!).get('priority')).toBe('2')
    expect(db.prepare('SELECT channel, target_id, acked_at, ack_via, followup FROM notifications WHERE decision_id = ?').get(critical.decisionId))
      .toEqual({ channel: 'pushover', target_id: 'critical', acked_at: NOW_S + 400, ack_via: 'pushover', followup: null })

    // 4. Do it on a third verdict => one approval for the action-runner consumer.
    clock.advance(400)
    const third = seedExpeditionVerdict({ action: { id: 'adv-report', params: { ticket: 'T-456' } }, summary: 'another transaction' })
    await handle.drain(10_000)
    const doIt = ntfyBodies().at(-1)!.actions.find((a) => a.label === 'Do it')!
    const page = await request(app()).post(new URL(doIt.url).pathname).set('Accept', 'text/html')
    expect(page.status).toBe(200)
    expect(readApprovals('action-runner').records).toEqual([expect.objectContaining({ decision_id: third.decisionId, action_id: 'adv-report', params: { ticket: 'T-456' }, approved_via: 'page' })])

    // 5. The delivery log shows the three alerts.
    const out: string[] = []
    expect(await runNotifyCli(['log'], { env: ENV, out: (l) => out.push(l), err: () => {}, openDb: () => db, readFile: () => JSON.stringify(BASE_FILE) })).toBe(0)
    const rows = out.slice(1).map((l) => l.split('\t'))
    expect(rows.map((r) => [r[3], r[4], r[6], r[7], r[8]])).toEqual([
      ['high', 'sent', 'apart', 'phone', 'ntfy'],
      ['critical', 'sent', 'apart', 'critical', 'pushover'],
      ['high', 'sent', 'apart', 'phone', 'ntfy'],
    ])
    expect(rows.map((r) => r[10]!.split(' ').slice(1).join(' '))).toEqual(['page do_it', 'pushover', 'ntfy not_important'])
  })
})
