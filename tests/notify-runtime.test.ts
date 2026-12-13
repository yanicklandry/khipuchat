import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { DAEMON_SERVICES, type DaemonServiceContext } from '../src/daemon-services'
import { getVerdictConsumerStatus } from '../src/triage/outbox'
import { startNotifier, type NotifierHandle, type StartNotifierOptions } from '../src/notify/runtime'
import { notifierService } from '../src/notify/service'
import { insertNotification, transition } from '../src/notify/store'
import {
  BASE_FILE, SIGNING_KEY, fakeClock, fakeFetch, fakePresenceReader, happyChannels, openArchive, seedExpeditionVerdict, type FakeFetch,
} from './fixtures/notify-fixtures'

const ENV = { KHIPU_NOTIFY_CONFIG: '/cfg/khipu.notify.json', INGRESS_SIGNING_KEY: SIGNING_KEY, PUSHOVER_APP_TOKEN: 'a', PUSHOVER_USER_KEY: 'u', TELEGRAM_NOTIFY_BOT_TOKEN: '1:t' }
let db: Database.Database
let lines: string[]
let handles: NotifierHandle[]
beforeEach(() => { db = openArchive(); lines = []; handles = [] })
afterEach(() => { for (const h of handles) h.stop() })

function start(f: FakeFetch, over: Partial<StartNotifierOptions> = {}): NotifierHandle | null {
  const clock = fakeClock()
  const h = startNotifier({
    env: ENV, fetchImpl: f, mode: 'once', nowMs: clock.nowMs, log: (l) => lines.push(l), readFile: () => JSON.stringify(BASE_FILE),
    presence: fakePresenceReader('apart'), db, ...over,
  })
  if (h !== null) handles.push(h)
  return h
}
const sentCount = () => db.prepare(`SELECT COUNT(*) FROM notifications WHERE status = 'sent'`).pluck().get() as number
const consumers = () => getVerdictConsumerStatus().map((c) => c.consumer)

describe('notifier runtime (Req 1.1, 1.8, 10.1, 11.7, 12.4, 14.5, 14.6)', () => {
  it('logs disabled and invalid states without registering the feed', () => {
    expect(start(fakeFetch(), { env: { ...ENV, KHIPU_NOTIFY: '0' } })).toBeNull()
    expect(start(fakeFetch(), { readFile: () => null })).toBeNull()
    expect(start(fakeFetch(), { readFile: () => JSON.stringify({ ...BASE_FILE, version: 3 }) })).toBeNull()
    expect(lines).toEqual([
      '[notify] disabled (KHIPU_NOTIFY=0)',
      '[notify] disabled (no config file at /cfg/khipu.notify.json)',
      '[notify] config problem: version: must be 1',
      '[notify] disabled (invalid config at /cfg/khipu.notify.json)',
    ])
    expect(consumers()).not.toContain('notifier')
  })

  it('registers the notifier consumer, logs availability and requeues interrupted sends', () => {
    const id = insertNotification(db, {
      kind: 'test', source_ref: 'test:1', decision_id: null, origin: null, urgency: 'normal', collapse_key: 'test',
      content: { headline: 'h', summary: 's', platform: null, sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
      approval: null, open_url: null, status: 'pending', status_reason: null, now: 1,
    }).id
    transition(db, id, { status: 'sending' }, 1)
    expect(start(fakeFetch(), { env: { ...ENV, TELEGRAM_NOTIFY_BOT_TOKEN: undefined } })).not.toBeNull()
    expect(consumers()).toContain('notifier')
    expect(lines).toEqual(expect.arrayContaining([
      `[notify] resend after restart #${id}`,
      '[notify] target laptop ntfy available',
      '[notify] target tg telegram unavailable (TELEGRAM_NOTIFY_BOT_TOKEN not set)',
      '[notify] callbacks enabled',
    ]))
    expect(lines.join('\n')).not.toMatch(/1:t|kkkkkkkk/)
  })

  it('drains in once mode over several ticks', async () => {
    const f = fakeFetch(happyChannels)
    const h = start(f)!
    for (let i = 0; i < 12; i++) seedExpeditionVerdict({ text: `msg ${i}`, summary: `summary ${i}` })
    await h.drain(10_000)
    // 2 per burst window for one chat, the rest wait in the burst bucket
    expect(sentCount()).toBe(2)
    expect(db.prepare(`SELECT COUNT(*) FROM notifications WHERE status = 'deferred'`).pluck().get()).toBe(10)
  })

  it('delivers more than one tick of distinct work in once mode', async () => {
    const f = fakeFetch(happyChannels)
    const file = { ...BASE_FILE, collapse: { burst_max: 50, hourly_limit: 100 } }
    const h = start(f, { readFile: () => JSON.stringify(file) })!
    for (let i = 0; i < 25; i++) seedExpeditionVerdict({ text: `msg ${i}`, summary: `summary ${i}` })
    await h.drain(10_000)
    expect(sentCount()).toBe(25)
  })

  it('stops a once drain at its bound when work keeps arriving', async () => {
    const slow = Object.assign(async () => new Promise<never>(() => {}), { requests: [] })
    const h = start(slow as unknown as FakeFetch)!
    seedExpeditionVerdict()
    const t0 = performance.now()
    await h.drain(150)
    expect(performance.now() - t0).toBeLessThan(1_000)
  })

  it('starts no new tick in watch mode drain and returns within its timeout', async () => {
    const f = fakeFetch(happyChannels)
    const h = start(f, { mode: 'watch' })!
    seedExpeditionVerdict()
    const t0 = performance.now()
    await h.drain(500)
    expect(performance.now() - t0).toBeLessThan(500)
    expect(sentCount()).toBe(0)
    // only the Telegram press poller talks to a provider; nothing was sent
    expect(f.requests.filter((r) => !r.url.endsWith('/getUpdates'))).toEqual([])
  })

  it('awaits an in-flight tick in watch mode, bounded by the timeout', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const inner = fakeFetch(happyChannels)
    const sends: string[] = []
    const f = Object.assign(async (url: string, init: Parameters<FakeFetch>[1]) => {
      if (url.endsWith('/getUpdates')) return inner(url, init)
      sends.push(url)
      await gate
      return inner(url, init)
    }, { requests: inner.requests })
    const h = start(f as unknown as FakeFetch, { mode: 'watch', env: { ...ENV, KHIPU_NOTIFY_POLL_MS: '1000' } })!
    seedExpeditionVerdict()
    await new Promise((r) => setTimeout(r, 1_150))
    expect(sends).toHaveLength(1)
    const t0 = performance.now()
    await h.drain(150)
    expect(performance.now() - t0).toBeLessThan(400)
    expect(sentCount()).toBe(0)
    release()
    await h.drain(1_000)
    expect(sentCount()).toBe(1)
  })

  it('leaves no timers after stop', () => {
    const before = (process as unknown as { getActiveResourcesInfo(): string[] }).getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    const h = start(fakeFetch(happyChannels), { mode: 'watch' })!
    h.stop()
    const after = (process as unknown as { getActiveResourcesInfo(): string[] }).getActiveResourcesInfo().filter((r) => r === 'Timeout').length
    expect(after).toBeLessThanOrEqual(before)
  })
})

describe('notifier daemon service (D7, D16, D17)', () => {
  it('is ordered after triage-agent and before action-runner', () => {
    const names = DAEMON_SERVICES.map((s) => s.name)
    expect(names.filter((n) => n === 'notifier')).toHaveLength(1)
    expect(names.indexOf('notifier')).toBe(names.indexOf('triage-agent') + 1)
    if (names.includes('action-runner')) expect(names.indexOf('action-runner')).toBeGreaterThan(names.indexOf('notifier'))
  })

  async function buttonsWith(shared: DaemonServiceContext['shared']): Promise<string[]> {
    const f = fakeFetch(happyChannels)
    const h = notifierService({ env: ENV, mode: 'once', shared }, { fetchImpl: f, readFile: () => JSON.stringify(BASE_FILE), presence: fakePresenceReader('apart'), db, log: () => {}, nowMs: fakeClock().nowMs })!
    handles.push(h)
    seedExpeditionVerdict({ action: { id: 'adv-report', params: { t: 'T-123' } } })
    await h.drain(10_000)
    return JSON.parse(f.requests[0]!.body!).actions.map((a: { label: string }) => a.label)
  }

  it('offers Do it only with an injected shared approval offer', async () => {
    expect(await buttonsWith({})).toEqual(['Not important'])
  })

  it('shows Do it when shared.approvalOffer says yes', async () => {
    expect(await buttonsWith({ approvalOffer: { offer: () => true } })).toEqual(['Do it', 'Not important'])
  })
})
