import { describe, it, expect } from 'vitest'
import { upsertChat, insertMessage, getChats } from '../src/db'
import { createConversationDirectory } from '../src/platforms/slack/conversations'
import { channel, dm } from './helpers/fake-slack'
import { harness } from './helpers/slack-harness'

function directory(fields: Record<string, string> = {}) {
  const h = harness(fields)
  const dir = createConversationDirectory({ client: h.client, store: h.store, account: 'acme', settings: h.settings, log: (l) => h.logs.push(l) })
  return { h, dir, w: h.slack.ws('T1') }
}

describe('ConversationDirectory', () => {
  it('discovers member conversations and reuses the list until the refresh interval', async () => {
    const { h, dir, w } = directory()
    w.conversations.push(channel('C1', 'General'), dm('D1', 'U1'))
    w.users.set('U1', 'Alice')
    const first = await dir.refreshIfDue(h.clock.now(), null)
    expect(first.ok && first.value.map((v) => [v.id, v.name, v.kind])).toEqual([['C1', 'general', 'channel'], ['D1', null, 'im']])
    h.clock.advance(60_000)
    await dir.refreshIfDue(h.clock.now(), null)
    expect(h.slack.callsOf('users.conversations')).toHaveLength(1)
    h.clock.advance(30 * 60_000)
    await dir.refreshIfDue(h.clock.now(), null)
    expect(h.slack.callsOf('users.conversations')).toHaveLength(2)
    const dmChat = getChats().find((c) => c.external_id === 'D1')
    expect(dmChat).toMatchObject({ name: 'Alice', type: 'private' })
    expect(h.slack.callsOf('users.info')).toHaveLength(1)
  })

  it('warns once per refresh for unmatched watch and exclude entries', async () => {
    const { h, dir, w } = directory({ SLACK_WATCH_CHANNELS: 'missing', SLACK_EXCLUDE_CHANNELS: 'gone' })
    w.conversations.push(channel('C1', 'general'))
    await dir.refreshIfDue(h.clock.now(), null)
    dir.invalidate()
    expect(h.logs.filter((l) => l.includes('"missing"'))).toHaveLength(1)
    expect(h.logs.filter((l) => l.includes('"gone"'))).toHaveLength(1)
    await dir.refreshIfDue(h.clock.now(), null)
    expect(h.logs.filter((l) => l.includes('"missing"'))).toHaveLength(2)
  })

  it('adds a public channel watched by ID outside membership', async () => {
    const { h, dir, w } = directory({ SLACK_WATCH_CHANNELS: 'C0PUBLIC01' })
    w.conversations.push(channel('C1', 'general'), channel('C0PUBLIC01', 'announcements', { is_member: false }))
    const r = await dir.refreshIfDue(h.clock.now(), null)
    expect(r.ok && r.value.map((v) => v.id)).toEqual(['C1', 'C0PUBLIC01'])
    expect(h.logs).toEqual([])
  })

  it('corrects a chat stored with the wrong type and continues from the newest stored message', async () => {
    const { h, dir, w } = directory()
    const chatId = upsertChat({ external_id: 'C1', account: 'acme', name: 'general', type: 'user', username: null, platform: 'slack' })
    insertMessage({ external_id: '1700000000.000500', chat_id: chatId, sender_id: 'U1', sender_name: 'a', text: 'old', type: 'text', timestamp: 1700000000, is_sender: 0, reply_to_external_id: null, platform: 'slack' })
    w.conversations.push(channel('C1', 'general'))
    const r = await dir.refreshIfDue(h.clock.now(), null)
    expect(getChats().find((c) => c.id === chatId)?.type).toBe('channel')
    expect(r.ok && r.value[0].state).toMatchObject({ cursorTs: '1700000000.000500', backfillDone: true })
  })

  it('marks vanished conversations as non-members and keeps their messages', async () => {
    const { h, dir, w } = directory()
    w.conversations.push(channel('C1', 'general'), channel('C2', 'left'))
    await dir.refreshIfDue(h.clock.now(), null)
    w.conversations.splice(1, 1)
    dir.invalidate()
    const r = await dir.refreshIfDue(h.clock.now(), null)
    expect(r.ok && r.value.map((v) => v.id)).toEqual(['C1'])
    expect(h.store.getChannel('acme', 'C2')?.member).toBe(false)
  })

  it('keeps the previous list when a refresh fails', async () => {
    const { h, dir, w } = directory()
    w.conversations.push(channel('C1', 'general'))
    await dir.refreshIfDue(h.clock.now(), null)
    dir.invalidate()
    h.slack.overrides.push(() => new Response('down', { status: 503 }))
    const r = await dir.refreshIfDue(h.clock.now(), null)
    expect(r.ok).toBe(false)
    expect(dir.views().map((v) => v.id)).toEqual(['C1'])
  })
})
