import { EventEmitter } from 'events'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * Messages sent between two syncs: Zalo returns them only when asked (`old_messages`),
 * never through the live 'message' event. The fake below pages like Zalo does: up to
 * `pageSize` messages after the given id, oldest first, and everything it holds for
 * a null id. zca-js, the session file and the network are never touched.
 */
const zca = vi.hoisted(() => ({ login: vi.fn() }))
vi.mock('zca-js', () => ({
  Zalo: class {
    login = zca.login
  },
}))
vi.mock('../src/platforms/zalo/session', () => ({
  resolveSessionPath: () => '/nonexistent/zalo-session.json',
  readSession: () => ({ imei: 'fake', cookie: [], userAgent: 'fake' }),
  writeSession: vi.fn(),
}))
const embed = vi.hoisted(() => ({
  messages: vi.fn(async () => {}),
  chats: vi.fn(async () => {}),
  reembed: vi.fn(async () => ({ reembedded: 1, failed: [] })),
}))
vi.mock('../src/index-embeddings', async (original) => ({
  ...(await original<typeof import('../src/index-embeddings')>()),
  embedNewMessages: embed.messages,
  embedNewChats: embed.chats,
  reembedChats: embed.reembed,
}))
vi.mock('../src/vec-db', async (original) => ({
  ...(await original<typeof import('../src/vec-db')>()),
  isIndexed: () => true,
}))

import { createZaloClient } from '../src/platforms/zalo/client'
import { runBackfillImpl, runIncrementalImpl } from '../src/platforms/zalo/sync'
import { getDb, initDb } from '../src/db'

const T0 = 1_700_000_000
const raw = (id: number, o: { at?: number; threadId?: string; isSelf?: boolean; content?: unknown } = {}) => ({
  type: 0,
  threadId: o.threadId ?? 'u-alice',
  isSelf: o.isSelf ?? false,
  data: {
    msgId: String(id),
    uidFrom: o.isSelf ? 'me' : (o.threadId ?? 'u-alice'),
    dName: o.isSelf ? 'Me' : 'Alice',
    ts: String((o.at ?? T0 + id) * 1000),
    content: o.content ?? `text ${id}`,
  },
})
type Raw = ReturnType<typeof raw>

class FakeZalo extends EventEmitter {
  requests: Array<[number, string | null]> = []
  constructor(readonly held: Raw[] = [], readonly pageSize = 50) {
    super()
  }
  start(): void {
    this.emit('connected')
    this.emit('cipher_key', 'fake-key')
  }
  stop(): void {}
  requestOldMessages(threadType: number, lastMsgId: string | null = null): void {
    this.requests.push([threadType, lastMsgId])
    this.answer(lastMsgId)
  }
  answer(lastMsgId: string | null): void {
    const from = lastMsgId === null ? 0 : this.held.findIndex((m) => m.data.msgId === lastMsgId) + 1
    this.emit('old_messages', this.held.slice(from, from + this.pageSize), 0)
  }
}

async function sync(listener: FakeZalo, since: number | null = T0): Promise<void> {
  zca.login.mockResolvedValueOnce({ listener, getAllFriends: async () => [], getAliasList: async () => ({ items: [] }), getUserInfo: async () => ({}) })
  const client = await createZaloClient()
  if (since === null) await runBackfillImpl(client, 'default', 0)
  else await runIncrementalImpl(client, new Date(since * 1000), 'default', 0)
}

const storedIds = () =>
  getDb().prepare('SELECT external_id FROM messages ORDER BY timestamp, id').pluck().all() as string[]

describe('Zalo messages missed between two syncs', () => {
  let out: string[]
  beforeEach(() => {
    initDb(':memory:')
    out = []
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')) })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    embed.messages.mockClear()
    embed.chats.mockClear()
    embed.reembed.mockClear()
  })

  it.each([['full', null], ['incremental', T0]] as const)('stores them in a %s sync', async (_mode, since) => {
    await sync(new FakeZalo([raw(1), raw(2, { isSelf: true })]), since)
    expect(storedIds()).toEqual(['1', '2'])
    const rows = getDb().prepare('SELECT is_sender, sender_name FROM messages ORDER BY id').all()
    expect(rows).toEqual([{ is_sender: 0, sender_name: 'Alice' }, { is_sender: 1, sender_name: null }])
  })

  it('stores one older than the sync point, which earlier syncs moved past without receiving it', async () => {
    await sync(new FakeZalo([raw(1, { at: T0 - 3600 })]), T0)
    expect(storedIds()).toEqual(['1'])
  })

  it('asks page after page until Zalo has nothing newer', async () => {
    const zalo = new FakeZalo([1, 2, 3, 4, 5].map((id) => raw(id)), 2)
    await sync(zalo)
    expect(storedIds()).toEqual(['1', '2', '3', '4', '5'])
    expect(zalo.requests).toEqual([[0, null], [0, '2'], [0, '4'], [0, '5']])
  })

  it('stops asking when Zalo repeats a page, and fails because newer ones may remain', async () => {
    const zalo = new FakeZalo([raw(1), raw(2)])
    zalo.answer = () => { zalo.emit('old_messages', zalo.held, 0) }
    await expect(sync(zalo)).rejects.toThrow('Zalo did not send all missed messages')
    expect(zalo.requests).toHaveLength(2)
    expect(storedIds()).toEqual(['1', '2'])
  })

  it('does not count or index the same missed messages again on the next sync', async () => {
    await sync(new FakeZalo([raw(1), raw(2)]))
    expect(out.join('\n')).toContain('2 messages captured')
    expect(embed.messages).toHaveBeenCalledTimes(1)
    out.length = 0
    await sync(new FakeZalo([raw(1), raw(2)]))
    expect(out.join('\n')).toContain('0 messages captured')
    expect(embed.messages).toHaveBeenCalledTimes(1)
    expect(embed.chats).toHaveBeenCalledTimes(1)
    expect(storedIds()).toEqual(['1', '2'])
  })

  it('still runs the name step when a failed sync only repeats stored messages', async () => {
    await sync(new FakeZalo([raw(1)]))
    getDb().prepare("UPDATE chats SET name = external_id").run()
    const zalo = new FakeZalo([raw(1)])
    zalo.answer = () => { zalo.emit('old_messages', zalo.held, 0) }
    out.length = 0
    await expect(sync(zalo)).rejects.toThrow('Zalo did not send all missed messages')
    expect(getDb().prepare('SELECT name FROM chats').pluck().all()).toEqual(['Alice'])
    expect(embed.reembed).toHaveBeenCalledTimes(1)
  })

  it('stores a message once when it is both missed and delivered live', async () => {
    const zalo = new FakeZalo([raw(1)])
    zalo.on('cipher_key', () => { zalo.emit('message', raw(1)) })
    await sync(zalo)
    expect(storedIds()).toEqual(['1'])
  })

  it('skips deletion notices, and goes on past them', async () => {
    const zalo = new FakeZalo([raw(1), raw(2, { content: { deleteMsg: [{}] } }), raw(3)], 1)
    await sync(zalo)
    expect(storedIds()).toEqual(['1', '3'])
  })

  it('ignores group messages', async () => {
    const zalo = new FakeZalo()
    zalo.answer = () => {
      zalo.emit('old_messages', [{ ...raw(9), type: 1 }], 1)
      zalo.emit('old_messages', [], 0)
    }
    await sync(zalo)
    expect(storedIds()).toEqual([])
  })

  it('fails the sync when Zalo never answers, and keeps the live messages', async () => {
    const zalo = new FakeZalo()
    zalo.answer = () => { zalo.emit('message', raw(7)) }
    await expect(sync(zalo)).rejects.toThrow('Zalo did not send all missed messages')
    expect(storedIds()).toEqual(['7'])
  })

  it('fails the sync when a later page never comes, and keeps the first one', async () => {
    const zalo = new FakeZalo([raw(1), raw(2)], 1)
    const answer = zalo.answer.bind(zalo)
    zalo.answer = (last) => { if (last === null) answer(last) }
    await expect(sync(zalo)).rejects.toThrow('Zalo did not send all missed messages')
    expect(storedIds()).toEqual(['1'])
  })

  it('stores nothing from an answer that comes after the sync stopped', async () => {
    const zalo = new FakeZalo([raw(1)])
    const answer = zalo.answer.bind(zalo)
    zalo.answer = () => {}
    await expect(sync(zalo)).rejects.toThrow('Zalo did not send all missed messages')
    answer(null)
    expect(storedIds()).toEqual([])
  })
})
