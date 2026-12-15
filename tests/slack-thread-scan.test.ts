/**
 * Late-reply scan (slack-all-workspaces revision 2026-12-15, requirement 5.2): a reply
 * to a parent that had no replies when it was read is found and stored.
 * Every request goes to the fake Slack API.
 */
import { describe, it, expect } from 'vitest'
import { upsertChat } from '../src/db'
import { initializeConversation, pollConversation } from '../src/platforms/slack/channel-sync'
import type { ConversationView } from '../src/platforms/slack/scheduler'
import { scanThreads } from '../src/platforms/slack/thread-scan'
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

/** A Slack ts at the fake clock's current time. */
const nowTs = (h: ReturnType<typeof setup>['h'], n = 100): string => `${Math.floor(h.clock.now() / 1000)}.${String(n).padStart(6, '0')}`
const texts = (h: ReturnType<typeof setup>['h'], chatId: number): string[] => messagesOf(h.db, chatId).map((r) => r.text ?? '')
const scanCalls = (h: ReturnType<typeof setup>['h']) =>
  h.slack.callsOf('conversations.history').filter((c) => c.params['oldest'] !== undefined && c.params['oldest'].endsWith('.000000') && Number(c.params['oldest']) < BASE)

describe('late-reply scan', () => {
  it('stores the first reply to a parent read before anyone replied, as a new message', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok' })
    const historical = h.historicalCalls

    // Someone replies after the parent was read: history newer than the read position is empty.
    h.clock.advance(3 * MINUTE)
    h.slack.post('T1', 'C1', msg(nowTs(h), 'late reply'), ts(1))
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 1 })
    expect(texts(h, chatId)).toEqual(['parent', 'late reply'])
    expect(messagesOf(h.db, chatId)[1]?.reply_to_external_id).toBe(ts(1))
    // Posted after the scan started watching: a new message, not history.
    expect(h.historicalCalls).toBe(historical)

    // Later replies in the same thread follow as before.
    h.clock.advance(3 * MINUTE)
    h.slack.post('T1', 'C1', msg(nowTs(h), 'second reply'), ts(1))
    await pollConversation(h.deps, view(), null)
    expect(texts(h, chatId)).toEqual(['parent', 'late reply', 'second reply'])
  })

  it('scans at most once per SLACK_THREAD_SCAN_MS and reads only the thread window', async () => {
    const { h, view } = setup({ SLACK_THREAD_SCAN_MS: String(5 * MINUTE) })
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    await pollConversation(h.deps, view(), null)
    expect(scanCalls(h)).toHaveLength(1)
    // The window starts 7 days before the scan (the fake clock moves a little with each request).
    expect(Number(scanCalls(h)[0]?.params['oldest']) - (BASE + 600 - 7 * 86_400)).toBeGreaterThanOrEqual(0)
    expect(Number(scanCalls(h)[0]?.params['oldest']) - (BASE + 600 - 7 * 86_400)).toBeLessThan(10)
    expect(scanCalls(h)[0]?.params['latest']).toBeUndefined()
    for (let i = 0; i < 4; i++) {
      h.clock.advance(MINUTE)
      await pollConversation(h.deps, view(), null)
    }
    expect(scanCalls(h)).toHaveLength(1)
    h.clock.advance(MINUTE)
    await pollConversation(h.deps, view(), null)
    expect(scanCalls(h)).toHaveLength(2)
  })

  it('reads a bounded number of pages per poll and resumes a long window on the next poll', async () => {
    const { h, chatId, view } = setup({ SLACK_THREAD_SCAN_PAGES: '1' })
    h.slack.pageSize = 2
    for (let i = 1; i <= 5; i++) h.slack.post('T1', 'C1', msg(ts(i), `p${i}`))
    await initializeConversation(h.deps, view(), null)
    await importHistoryAll(h, view)
    // The oldest parent gets a late reply: the third scan page reaches it.
    h.slack.post('T1', 'C1', msg(ts(300), 'reply to p1'), ts(1))
    const before = scanCalls(h).length
    const polls: number[] = []
    for (let i = 0; i < 3; i++) {
      const n = scanCalls(h).length
      await pollConversation(h.deps, view(), null)
      polls.push(scanCalls(h).length - n)
    }
    expect(polls).toEqual([1, 1, 1])
    const resumed = scanCalls(h).slice(before)
    expect(resumed[0]?.params['latest']).toBeUndefined()
    expect(resumed[1]?.params['latest']).toBe(ts(4))
    expect(resumed[2]?.params['latest']).toBe(ts(2))
    expect(texts(h, chatId)).toContain('reply to p1')
    expect(h.store.getThreadScan('acme', 'C1')).toMatchObject({ beforeTs: null })
  })

  it('stores replies posted before the first scan as history', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    // An older version read the parent; its reply came before this version's first scan.
    h.slack.post('T1', 'C1', msg(ts(100), 'missed reply'), ts(1))
    const historical = h.historicalCalls
    await pollConversation(h.deps, view(), null)
    expect(texts(h, chatId)).toContain('missed reply')
    expect(h.historicalCalls).toBe(historical + 1)
  })

  it('does not ask Slack again about parents the scan just saw without new replies', async () => {
    const { h, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    h.slack.post('T1', 'C1', msg(ts(2), 'reply'), ts(1))
    await initializeConversation(h.deps, view(), null)
    const replies = h.slack.callsOf('conversations.replies').length
    h.clock.advance(3 * MINUTE)
    await pollConversation(h.deps, view(), null)
    expect(scanCalls(h)).toHaveLength(1)
    expect(h.slack.callsOf('conversations.replies')).toHaveLength(replies)
    // Without a scan (not due), the active thread is re-checked as before.
    h.clock.advance(MINUTE)
    await pollConversation(h.deps, view(), null)
    expect(h.slack.callsOf('conversations.replies')).toHaveLength(replies + 1)
  })

  it('fetches at most SLACK_MAX_THREAD_CHECKS threads per poll and the rest on later polls', async () => {
    const { h, chatId, view } = setup({ SLACK_MAX_THREAD_CHECKS: '3' })
    for (let i = 1; i <= 7; i++) h.slack.post('T1', 'C1', msg(ts(i), `p${i}`))
    await initializeConversation(h.deps, view(), null)
    for (let i = 1; i <= 7; i++) h.slack.post('T1', 'C1', msg(ts(100 + i), `r${i}`), ts(i))
    const counts: number[] = []
    for (let i = 0; i < 3; i++) {
      const n = h.slack.callsOf('conversations.replies').length
      await pollConversation(h.deps, view(), null)
      counts.push(h.slack.callsOf('conversations.replies').length - n)
      h.clock.advance(MINUTE)
    }
    expect(counts).toEqual([3, 3, 1])
    expect(texts(h, chatId).filter((t) => t.startsWith('r')).sort()).toEqual(['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'])
  })

  it('stops retrying a thread Slack no longer has', async () => {
    const { h, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    h.slack.post('T1', 'C1', msg(ts(100), 'reply'), ts(1))
    h.slack.overrides.push((c) => (c.method === 'conversations.replies' ? json({ ok: false, error: 'thread_not_found' }) : null))
    await pollConversation(h.deps, view(), null)
    expect(h.slack.callsOf('conversations.replies')).toHaveLength(1)
    expect(h.store.listPendingThreads('acme', 'C1', 10)).toEqual([])
    // The parent is gone: the scan no longer reports it, and nothing is retried.
    h.slack.ws('T1').history.set('C1', [])
    h.clock.advance(3 * MINUTE)
    await pollConversation(h.deps, view(), null)
    await pollConversation(h.deps, view(), null)
    expect(h.slack.callsOf('conversations.replies')).toHaveLength(1)
  })

  it('ends the poll on a rate limit during the scan, after the read position moved', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    h.slack.post('T1', 'C1', msg(ts(2), 'new'))
    let n = 0
    h.slack.overrides.push((c) => (c.method === 'conversations.history' && n++ === 1 ? json({ ok: false }, 429, { 'Retry-After': '30' }) : null))
    expect(await pollConversation(h.deps, view(), h.clock.now() + 10_000)).toMatchObject({ kind: 'partial', failure: { kind: 'rate_limited' } })
    expect(view().state.cursorTs).toBe(ts(2))
    expect(texts(h, chatId)).toEqual(['parent', 'new'])
    // No pass was recorded: the next poll scans again.
    expect(h.store.getThreadScan('acme', 'C1')?.scannedAt).toBeNull()
  })

  it('prunes fully fetched threads idle for twice the window, keeps pending ones', async () => {
    const { h, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    await initializeConversation(h.deps, view(), null)
    const old = BASE - 20 * 86_400
    h.store.upsertThread({ account: 'acme', channelId: 'C1', threadTs: `${old}.000000`, latestReplyTs: `${old + 5}.000000`, fetchedReplyTs: `${old + 5}.000000`, lastActivityAt: old + 5 })
    h.store.upsertThread({ account: 'acme', channelId: 'C1', threadTs: `${old}.000100`, latestReplyTs: `${old + 9}.000000`, fetchedReplyTs: null, lastActivityAt: old + 9 })
    const out = await scanThreads(h.deps, 'C1', null)
    expect(out).toMatchObject({ kind: 'scanned', passDone: true })
    expect(h.store.getThread('acme', 'C1', `${old}.000000`)).toBeNull()
    expect(h.store.getThread('acme', 'C1', `${old}.000100`)).not.toBeNull()
  })
})

async function importHistoryAll(h: ReturnType<typeof setup>['h'], view: () => ConversationView): Promise<void> {
  const { importHistory } = await import('../src/platforms/slack/channel-sync')
  for (let i = 0; i < 10 && !view().state.backfillDone; i++) await importHistory(h.deps, view(), undefined, null)
}
