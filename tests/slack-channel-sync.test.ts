import { describe, it, expect } from 'vitest'
import { upsertChat } from '../src/db'
import { importHistory, initializeConversation, pollConversation } from '../src/platforms/slack/channel-sync'
import type { ConversationView } from '../src/platforms/slack/scheduler'
import { channel, json, msg } from './helpers/fake-slack'
import { harness, messagesOf } from './helpers/slack-harness'

function setup(fields: Record<string, string> = {}) {
  const h = harness(fields)
  const w = h.slack.ws('T1')
  w.conversations.push(channel('C1', 'general'))
  const chatId = upsertChat({ external_id: 'C1', account: 'acme', name: 'general', type: 'channel', username: null, platform: 'slack' })
  h.store.upsertChannel('acme', 'C1', chatId, {})
  const view = (): ConversationView => ({ id: 'C1', name: 'general', kind: 'channel', state: h.store.getChannel('acme', 'C1')! })
  return { h, chatId, view }
}

const ts = (n: number): string => `17000000${String(n).padStart(2, '0')}.000000`

describe('ChannelSync', () => {
  it('initializes inside the historical wrapper and then reads only newer messages', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1)))
    h.slack.post('T1', 'C1', msg(ts(2), 'mine', { user: 'USELF' }))
    expect(await initializeConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 2 })
    expect(h.historicalCalls).toBe(1)
    expect(view().state).toMatchObject({ cursorTs: ts(2), backfillDone: true })
    h.slack.post('T1', 'C1', msg(ts(3)))
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 1 })
    expect(h.historicalCalls).toBe(1)
    expect(h.slack.callsOf('conversations.history').at(-1)?.params['oldest']).toBe(ts(2))
    expect(view().state.cursorTs).toBe(ts(3))
    expect(messagesOf(h.db, chatId).map((r) => r.is_sender)).toEqual([0, 1, 0])
  })

  it('keeps the read position after a partial read and leaves no gap or duplicate', async () => {
    const { h, chatId, view } = setup()
    h.store.setCursor('acme', 'C1', ts(0), 0)
    h.slack.pageSize = 2
    for (let i = 1; i <= 5; i++) h.slack.post('T1', 'C1', msg(ts(i)))
    let n = 0
    h.slack.overrides.push((c) => (c.method === 'conversations.history' && n++ === 1 ? json({ ok: false }, 429, { 'Retry-After': '600' }) : null))
    const first = await pollConversation(h.deps, view(), h.clock.now() + 10_000)
    expect(first.kind).toBe('partial')
    expect(view().state.cursorTs).toBe(ts(0))
    const second = await pollConversation(h.deps, view(), null)
    expect(second.kind).toBe('ok')
    expect(view().state.cursorTs).toBe(ts(5))
    expect(messagesOf(h.db, chatId).map((r) => r.external_id)).toEqual([1, 2, 3, 4, 5].map(ts))
  })

  it('makes progress on a backlog larger than one read: closes the gap below the stored block (review finding 1)', async () => {
    const { h, chatId, view } = setup()
    h.store.setCursor('acme', 'C1', ts(0), 0)
    h.slack.pageSize = 2
    for (let i = 1; i <= 20; i++) h.slack.post('T1', 'C1', msg(ts(i)))
    // Every second history page is rate limited: each poll reads at most one page.
    let n = 0
    h.slack.overrides.push((c) => (c.method === 'conversations.history' && n++ % 2 === 1 ? json({ ok: false }, 429, { 'Retry-After': '600' }) : null))
    const first = await pollConversation(h.deps, view(), h.clock.now() + 10_000)
    expect(first).toMatchObject({ kind: 'partial', failure: { kind: 'rate_limited' } })
    expect(view().state).toMatchObject({ cursorTs: ts(0), pendingLowTs: ts(19), pendingHighTs: ts(20) })
    let polls = 1
    while (view().state.cursorTs !== ts(20) && polls < 30) {
      h.clock.advance(601_000) // past the Retry-After penalty
      await pollConversation(h.deps, view(), h.clock.now() + 10_000)
      polls++
    }
    expect(view().state).toMatchObject({ cursorTs: ts(20), pendingLowTs: null, pendingHighTs: null })
    expect(messagesOf(h.db, chatId).map((r) => r.external_id)).toEqual(Array.from({ length: 20 }, (_, i) => ts(i + 1)))
    // New messages after the gap closed are read normally.
    h.slack.post('T1', 'C1', msg(ts(21)))
    h.clock.advance(601_000)
    n = 0
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 1 })
    expect(view().state.cursorTs).toBe(ts(21))
  })

  it('fetches thread replies left behind by a read that ran out of time, whatever their age (review finding 3)', async () => {
    const { h, chatId, view } = setup()
    for (const p of [1, 3, 5]) {
      h.slack.post('T1', 'C1', msg(ts(p), `parent-${p}`))
      h.slack.post('T1', 'C1', msg(ts(p + 1), `reply-${p}`), ts(p))
    }
    // The clock is far past the thread window: only the pending-reply check can find them.
    h.clock.t = (1_700_000_000 + 60 * 86_400) * 1000
    let replies = 0
    h.slack.overrides.push((c) => (c.method === 'conversations.replies' && replies++ === 1 ? json({ ok: false }, 429, { 'Retry-After': '600' }) : null))
    await initializeConversation(h.deps, view(), h.clock.now() + 10_000)
    expect(view().state.backfillDone).toBe(true)
    expect(messagesOf(h.db, chatId).map((r) => r.text)).not.toContain('reply-3')
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok' })
    expect(messagesOf(h.db, chatId).map((r) => r.text).sort()).toEqual(['parent-1', 'parent-3', 'parent-5', 'reply-1', 'reply-3', 'reply-5'])
  })

  it('imports history in chunks, honors the depth limit and marks it done', async () => {
    const { h, view } = setup({ SLACK_BACKFILL_DAYS: '1' })
    h.slack.pageSize = 2
    h.clock.t = (1_699_995_000 + 86_400) * 1000
    h.slack.post('T1', 'C1', msg('1699990000.000000', 'too old'))
    for (let i = 1; i <= 6; i++) h.slack.post('T1', 'C1', msg(ts(i)))
    await initializeConversation(h.deps, view(), null)
    expect(view().state).toMatchObject({ backfillDone: false, backfillBeforeTs: ts(5) })
    await importHistory(h.deps, view(), 1, null)
    expect(view().state).toMatchObject({ backfillDone: false, backfillBeforeTs: ts(3) })
    await importHistory(h.deps, view(), undefined, null)
    expect(view().state.backfillDone).toBe(true)
    const texts = (h.db.prepare('SELECT text FROM messages').pluck().all() as string[])
    expect(texts).not.toContain('too old')
    expect(texts).toHaveLength(6)
    expect(h.historicalCalls).toBe(3)
  })

  it('stores thread replies found by a history import inside the same historical scope', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1), 'parent'))
    h.slack.post('T1', 'C1', msg(ts(2), 'reply'), ts(1))
    let inside = false
    const seen: boolean[] = []
    const deps = { ...h.deps, historical: async <T,>(fn: () => Promise<T>) => { inside = true; try { return await fn() } finally { inside = false } } }
    const orig = deps.storeMessage
    const tracked = { ...deps, storeMessage: async (m: Parameters<typeof orig>[0], c: number) => { seen.push(inside); return orig(m, c) } }
    await initializeConversation(tracked, view(), null)
    expect(seen).toEqual([true, true])
    expect(messagesOf(h.db, chatId).map((r) => r.text)).toEqual(['parent', 'reply'])
  })

  it('skips a denied conversation and stops on an auth failure', async () => {
    const { h, view } = setup()
    h.store.setCursor('acme', 'C1', ts(0), 0)
    h.slack.overrides.push(() => json({ ok: false, error: 'not_in_channel' }))
    expect(await pollConversation(h.deps, view(), null)).toEqual({ kind: 'skipped', failure: { kind: 'conversation', code: 'not_in_channel' } })
    expect(view().state.lastPolledAt).toBe(h.clock.now())
    h.slack.overrides.splice(0, 1, () => json({ ok: false, error: 'token_revoked' }))
    expect(await pollConversation(h.deps, view(), null)).toEqual({ kind: 'stop', failure: { kind: 'auth', code: 'token_revoked' } })
  })

  it('reads the first message of a conversation that was empty when first read', async () => {
    const { h, chatId, view } = setup({ SLACK_BACKFILL_DAYS: '0' })
    expect(await initializeConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 0 })
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 0 })
    expect(h.slack.callsOf('conversations.history').at(-1)?.params).not.toHaveProperty('oldest')
    h.slack.post('T1', 'C1', msg(ts(1), 'first'))
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 1 })
    expect(view().state.cursorTs).toBe(ts(1))
    expect(messagesOf(h.db, chatId).map((r) => r.text)).toEqual(['first'])
  })

  it.each(['first read', 'stored zero position'])('keeps the history depth of a conversation with only older messages (%s)', async (from) => {
    const { h, chatId, view } = setup({ SLACK_BACKFILL_DAYS: '1' })
    h.slack.post('T1', 'C1', msg('1699000000.000000', 'too old'))
    if (from === 'first read') await initializeConversation(h.deps, view(), null)
    else h.store.setCursor('acme', 'C1', '0.000000', 0)
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 0 })
    // The position is fixed at the first read: a message is not lost when the next poll comes days later.
    h.slack.post('T1', 'C1', msg(ts(1), 'new'))
    h.clock.advance(5 * 86_400_000)
    expect(await pollConversation(h.deps, view(), null)).toMatchObject({ kind: 'ok', stored: 1 })
    expect(messagesOf(h.db, chatId).map((r) => r.text)).toEqual(['new'])
  })

  it('does not count the start position of an empty conversation as activity', async () => {
    const { h, view } = setup({ SLACK_BACKFILL_DAYS: '1' })
    await initializeConversation(h.deps, view(), null)
    await pollConversation(h.deps, view(), null)
    expect(view().state).toMatchObject({ cursorTs: '1699913600.000000', lastActivityTs: null, lastPolledAt: h.clock.now() })
  })

  it('closes the gap of a partial read that started from a stored zero position', async () => {
    const { h, chatId, view } = setup({ SLACK_BACKFILL_DAYS: '1' })
    h.store.setCursor('acme', 'C1', '0.000000', 0)
    h.slack.pageSize = 2
    for (let i = 1; i <= 6; i++) h.slack.post('T1', 'C1', msg(ts(i)))
    let n = 0
    h.slack.overrides.push((c) => (c.method === 'conversations.history' && n++ === 1 ? json({ ok: false }, 429, { 'Retry-After': '600' }) : null))
    expect((await pollConversation(h.deps, view(), h.clock.now() + 10_000)).kind).toBe('partial')
    h.clock.advance(3 * 86_400_000)
    expect((await pollConversation(h.deps, view(), null)).kind).toBe('ok')
    expect(messagesOf(h.db, chatId).map((r) => r.external_id)).toEqual([1, 2, 3, 4, 5, 6].map(ts))
  })

  it('does not duplicate messages read twice', async () => {
    const { h, chatId, view } = setup()
    h.slack.post('T1', 'C1', msg(ts(1)))
    await initializeConversation(h.deps, view(), null)
    h.store.resetHistoryImport('acme')
    await importHistory(h.deps, view(), undefined, null)
    expect(messagesOf(h.db, chatId)).toHaveLength(1)
  })
})
