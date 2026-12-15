/**
 * Late-reply scan (slack-all-workspaces revision 2026-12-15, requirement 5.2): a reply
 * to a parent that had no replies when it was read is found and stored.
 * Every request goes to the fake Slack API.
 */
import { describe, it, expect } from 'vitest'
import { upsertChat } from '../src/db'
import { importHistory, initializeConversation, pollConversation, scanConversation } from '../src/platforms/slack/channel-sync'
import type { ConversationView } from '../src/platforms/slack/scheduler'
import { channel, json, msg } from './helpers/fake-slack'
import { harness, messagesOf } from './helpers/slack-harness'

const BASE = 1_700_000_000
const ts = (sec: number, n = 0): string => `${BASE + sec}.${String(n).padStart(6, '0')}`
const MINUTE = 60_000

function setup(fields: Record<string, string> = {}) {
  const h = harness(fields)
  h.slack.ws('T1').conversations.push(channel('C1', 'general'))
  const chatId = upsertChat({ external_id: 'C1', account: 'acme', name: 'general', type: 'channel', username: null, platform: 'slack' })
  h.store.upsertChannel('acme', 'C1', chatId, {})
  const view = (): ConversationView => ({ id: 'C1', name: 'general', kind: 'channel', state: h.store.getChannel('acme', 'C1')! })
  // The clock sits 10 minutes after BASE; messages are posted around it.
  h.clock.t = (BASE + 600) * 1000
  return { h, chatId, view }
}
type H = ReturnType<typeof setup>['h']

/** One cycle for the conversation, as cycle-execute runs it: the poll, then the scan when the read completed. */
async function cycle(h: H, view: () => ConversationView) {
  const previousReadAt = view().state.lastPolledAt
  const poll = await pollConversation(h.deps, view(), null)
  const scan = poll.kind === 'ok' ? await scanConversation(h.deps, view(), previousReadAt, null) : null
  return { poll, scan }
}

/** A Slack ts at the fake clock's current time. */
const nowTs = (h: H, n = 100): string => `${Math.floor(h.clock.now() / 1000)}.${String(n).padStart(6, '0')}`
const texts = (h: H, chatId: number): string[] => messagesOf(h.db, chatId).map((r) => r.text ?? '')
/** Scan reads: their lower bound is the thread window start, long before BASE. */
const scanCalls = (h: H) => h.slack.callsOf('conversations.history').filter((c) => Number(c.params['oldest'] ?? 'NaN') < BASE)
const repliesCalls = (h: H): number => h.slack.callsOf('conversations.replies').length

describe('late-reply scan', () => {
  it('stores the first reply to a parent read before anyone replied, as a new message', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    h.clock.advance(MINUTE)
    await cycle(h, view)
    const historical = h.historicalCalls

    // Someone replies after the parent was read: history newer than the read position is empty.
    h.clock.advance(3 * MINUTE)
    h.slack.post('T1', 'C1', msg(nowTs(h), 'late reply'), ts(1))
    const { scan } = await cycle(h, view)
    expect(scan).toMatchObject({ kind: 'ok', stored: 1 })
    expect(texts(h, chatId)).toEqual(['parent', 'late reply'])
    expect(messagesOf(h.db, chatId)[1]?.reply_to_external_id).toBe(ts(1))
    expect(h.historicalCalls).toBe(historical)

    // Later replies in the same thread follow through the tracked-thread re-check.
    h.clock.advance(MINUTE)
    h.slack.post('T1', 'C1', msg(nowTs(h), 'second reply'), ts(1))
    await cycle(h, view)
    expect(texts(h, chatId)).toEqual(['parent', 'late reply', 'second reply'])
  })

  it('reads the newest page of the thread window at most once per SLACK_THREAD_SCAN_MS', async () => {
    const { h, view } = setup({ SLACK_THREAD_SCAN_MS: String(5 * MINUTE) })
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    await cycle(h, view)
    expect(scanCalls(h)).toHaveLength(1)
    const oldest = Number(scanCalls(h)[0]?.params['oldest'])
    // 7 days before the scan (the fake clock moves a little with each request).
    expect(oldest - (BASE + 600 - 7 * 86_400)).toBeGreaterThanOrEqual(0)
    expect(oldest - (BASE + 600 - 7 * 86_400)).toBeLessThan(10)
    expect(scanCalls(h)[0]?.params['latest']).toBeUndefined()
    for (let i = 0; i < 4; i++) {
      h.clock.advance(MINUTE)
      await cycle(h, view)
    }
    expect(scanCalls(h)).toHaveLength(1)
    h.clock.advance(MINUTE)
    await cycle(h, view)
    expect(scanCalls(h)).toHaveLength(2)
  })

  it('walks a long window one bounded read per cycle and still reads the newest page every SLACK_THREAD_SCAN_MS', async () => {
    const { h, chatId, view } = setup({ SLACK_THREAD_SCAN_PAGES: '1', SLACK_THREAD_SCAN_MS: String(3 * MINUTE) })
    h.slack.pageSize = 2
    for (let i = 1; i <= 9; i++) h.slack.post('T1', 'C1', msg(ts(i), `p${i}`))
    await initializeConversation(h.deps, view(), null)
    for (let i = 0; i < 10 && !view().state.backfillDone; i++) await importHistory(h.deps, view(), undefined, null)
    // The oldest parent gets a late reply: only the pass through older pages reaches it.
    h.slack.post('T1', 'C1', msg(ts(300), 'reply to p1'), ts(1))
    const perCycle: Array<string | undefined> = []
    for (let i = 0; i < 4; i++) {
      h.clock.advance(MINUTE)
      const n = scanCalls(h).length
      await cycle(h, view)
      expect(scanCalls(h).length - n).toBe(1)
      perCycle.push(scanCalls(h).at(-1)?.params['latest'])
      // A fresh parent replied to while the pass is under way.
      if (i === 1) {
        h.slack.post('T1', 'C1', msg(nowTs(h, 1), 'fresh parent'))
        h.slack.post('T1', 'C1', msg(nowTs(h, 2), 'fresh reply'), nowTs(h, 1))
      }
    }
    // Head, then older pages, then the head again once 3 minutes passed.
    expect(perCycle).toEqual([undefined, ts(8), ts(6), undefined])
    expect(texts(h, chatId)).toContain('fresh reply')
    for (let i = 0; i < 4 && !texts(h, chatId).includes('reply to p1'); i++) {
      h.clock.advance(MINUTE)
      await cycle(h, view)
    }
    expect(texts(h, chatId)).toContain('reply to p1')
  })

  it('stores a reply that predates the read before the first scan as history, and a newer one in a tracked thread as new', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'untracked parent'))
    h.slack.post('T1', 'C1', msg(ts(2), 'tracked parent'))
    h.slack.post('T1', 'C1', msg(ts(3), 'first'), ts(2))
    await initializeConversation(h.deps, view(), null)
    // Missed by an older version: posted before the conversation's last read.
    h.slack.post('T1', 'C1', msg(ts(100), 'missed reply'), ts(1))
    h.clock.advance(MINUTE)
    // Posted after the last read, in a thread already tracked (review finding 1).
    h.slack.post('T1', 'C1', msg(nowTs(h), 'new in tracked'), ts(2))
    const historical: string[] = []
    const store = h.deps.storeMessage
    let inHistory = false
    h.deps = {
      ...h.deps,
      storeMessage: async (m, c) => { if (inHistory) historical.push(m.text); return store(m, c) },
      historical: async (fn) => { inHistory = true; try { return await fn() } finally { inHistory = false } },
    }
    for (let i = 0; i < 2; i++) { await cycle(h, view); h.clock.advance(MINUTE) }
    expect(texts(h, chatId)).toEqual(expect.arrayContaining(['missed reply', 'new in tracked']))
    expect(historical).toEqual(['missed reply'])
  })

  it('fetches at most SLACK_MAX_THREAD_CHECKS threads per read and the rest in later cycles', async () => {
    const { h, chatId, view } = setup({ SLACK_MAX_THREAD_CHECKS: '3' })
    for (let i = 1; i <= 7; i++) h.slack.post('T1', 'C1', msg(ts(i), `p${i}`))
    await initializeConversation(h.deps, view(), null)
    for (let i = 1; i <= 7; i++) h.slack.post('T1', 'C1', msg(ts(100 + i), `r${i}`), ts(i))
    const stored: number[] = []
    const calls: number[] = []
    for (let i = 0; i < 3; i++) {
      const n = repliesCalls(h)
      await cycle(h, view)
      calls.push(repliesCalls(h) - n)
      stored.push(texts(h, chatId).filter((t) => t.startsWith('r')).length)
      h.clock.advance(MINUTE)
    }
    // Each read (the poll's re-check, then the scan's fetch) fetches at most 3 threads.
    expect(calls.every((c) => c <= 6)).toBe(true)
    expect(stored).toEqual([3, 6, 7])
    expect(texts(h, chatId).filter((t) => t.startsWith('r')).sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'])
  })

  it('stops retrying a thread Slack no longer has, even while its parent is still listed', async () => {
    const { h, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    h.slack.post('T1', 'C1', msg(ts(100), 'reply'), ts(1))
    h.slack.overrides.push((c) => (c.method === 'conversations.replies' ? json({ ok: false, error: 'thread_not_found' }) : null))
    for (let i = 0; i < 6; i++) { await cycle(h, view); h.clock.advance(MINUTE) }
    expect(repliesCalls(h)).toBe(1)
    expect(h.store.listPendingThreads('acme', 'C1', 10)).toEqual([])
  })

  it('ends on a rate limit during the scan and scans again next cycle; other failures wait the scan interval', async () => {
    const { h, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    let fail: Response | null = json({ ok: false }, 429, { 'Retry-After': '30' })
    h.slack.overrides.push((c) => (c.method === 'conversations.history' && Number(c.params['oldest']) < BASE ? fail : null))
    const first = await cycle(h, view)
    expect(first.scan).toMatchObject({ kind: 'partial', failure: { kind: 'rate_limited' } })
    h.clock.advance(MINUTE)
    fail = json({ ok: false, error: 'internal_error' })
    const n = scanCalls(h).length
    expect((await cycle(h, view)).scan).toMatchObject({ kind: 'skipped' })
    expect(scanCalls(h).length).toBe(n + 1)
    h.clock.advance(MINUTE)
    await cycle(h, view)
    expect(scanCalls(h).length).toBe(n + 1)
  })
})
