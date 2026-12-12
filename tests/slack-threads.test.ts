import { describe, it, expect } from 'vitest'
import { upsertChat } from '../src/db'
import { recheckActiveThreads, syncThreadsForPage } from '../src/platforms/slack/threads'
import { channel, json, msg } from './helpers/fake-slack'
import { harness, messagesOf } from './helpers/slack-harness'

const P1 = '1700000000.000100'
const P2 = '1700000000.000200'

function setup(fields: Record<string, string> = {}) {
  const h = harness(fields)
  const w = h.slack.ws('T1')
  w.conversations.push(channel('C1', 'general'))
  const chatId = upsertChat({ external_id: 'C1', account: 'acme', name: 'general', type: 'channel', username: null, platform: 'slack' })
  h.store.upsertChannel('acme', 'C1', chatId, { cursorTs: '1.000000' })
  return { h, w, chatId }
}

async function historyPage(h: ReturnType<typeof setup>['h']) {
  const r = await h.client.fetchHistory('C1', {}, null)
  if (!r.ok) throw new Error('history failed')
  return r.value.messages
}

describe('ThreadSync', () => {
  it('stores replies linked to their parent, a broadcast reply once', async () => {
    const { h, chatId } = setup()
    h.slack.post('T1', 'C1', msg(P1, 'parent'))
    h.slack.post('T1', 'C1', msg('1700000001.000001', 'reply 1'), P1)
    h.slack.post('T1', 'C1', msg('1700000001.000002', 'also in channel', { subtype: 'thread_broadcast' }), P1)
    const page = await historyPage(h)
    for (const m of page) await h.deps.storeMessage(m, chatId)
    const out = await syncThreadsForPage(h.deps, 'C1', chatId, page, null)
    expect(out).toMatchObject({ checked: 1, failed: [], stop: null })
    const rows = messagesOf(h.db, chatId)
    expect(rows.map((r) => [r.text, r.reply_to_external_id])).toEqual([
      ['parent', null], ['reply 1', P1], ['also in channel', P1],
    ])
  })

  it('captures a reply to a parent stored in an earlier cycle through the re-check', async () => {
    const { h, chatId } = setup()
    h.slack.post('T1', 'C1', msg(P1, 'parent'))
    h.slack.post('T1', 'C1', msg('1700000001.000001', 'first'), P1)
    await syncThreadsForPage(h.deps, 'C1', chatId, await historyPage(h), null)
    h.slack.post('T1', 'C1', msg('1700000002.000001', 'later'), P1)
    const nowMs = 1_700_000_002_000
    const out = await recheckActiveThreads(h.deps, 'C1', chatId, nowMs, null)
    expect(out.stored).toBe(1)
    expect(messagesOf(h.db, chatId).map((r) => r.text)).toEqual(['first', 'later'])
    expect(h.slack.callsOf('conversations.replies').at(-1)?.params['oldest']).toBe('1700000001.000001')
  })

  it('skips threads idle beyond the window and caps re-checks, most recent first', async () => {
    const { h, chatId } = setup({ SLACK_MAX_THREAD_CHECKS: '2' })
    for (const [ts, at] of [[P1, 100], [P2, 1_700_000_000], ['1700000000.000300', 1_699_999_000], ['1700000000.000400', 1_699_000_000]] as const) {
      h.slack.post('T1', 'C1', msg(ts, 'p'))
      h.store.upsertThread({ account: 'acme', channelId: 'C1', threadTs: ts, latestReplyTs: null, fetchedReplyTs: null, lastActivityAt: at })
    }
    const out = await recheckActiveThreads(h.deps, 'C1', chatId, 1_700_000_000_000, null)
    expect(out.checked).toBe(2)
    expect(h.slack.callsOf('conversations.replies').map((c) => c.params['ts'])).toEqual([P2, '1700000000.000300'])
  })

  it('continues after one failing thread and reports it for retry', async () => {
    const { h, chatId } = setup()
    h.slack.post('T1', 'C1', msg(P1, 'a'))
    h.slack.post('T1', 'C1', msg(P2, 'b'))
    h.slack.post('T1', 'C1', msg('1700000001.000001', 'ra'), P1)
    h.slack.post('T1', 'C1', msg('1700000001.000002', 'rb'), P2)
    h.slack.overrides.push((c) => (c.method === 'conversations.replies' && c.params['ts'] === P1 ? json({ ok: false, error: 'thread_not_found' }) : null))
    const out = await syncThreadsForPage(h.deps, 'C1', chatId, await historyPage(h), null)
    expect(out.failed).toEqual([P1])
    expect(out.stop).toBeNull()
    expect(messagesOf(h.db, chatId).map((r) => r.text)).toEqual(['rb'])
  })

  it('stops the poll on an auth failure', async () => {
    const { h, chatId } = setup()
    h.slack.post('T1', 'C1', msg(P1, 'a'))
    h.slack.post('T1', 'C1', msg('1700000001.000001', 'ra'), P1)
    const page = await historyPage(h)
    h.slack.overrides.push((c) => (c.method === 'conversations.replies' ? json({ ok: false, error: 'invalid_auth' }) : null))
    const out = await syncThreadsForPage(h.deps, 'C1', chatId, page, null)
    expect(out.stop).toEqual({ kind: 'auth', code: 'invalid_auth' })
  })
})
