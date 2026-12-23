/**
 * Search index and query surfaces after a sync renames chats. Simulated client
 * and mocked embedder; zca-js and the model are never loaded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../src/embeddings', () => ({ embed: vi.fn(), embedOne: vi.fn() }))

import { initDb, getDb, upsertChat, insertMessage, getChatName } from '../src/db'
import { upsertChatVector, upsertEmbeddingMeta } from '../src/vec-db'
import { embedOne } from '../src/embeddings'
import { handleListChats, handleFindChatByName } from '../src/query-handlers'
import { mapChat, mapMessage, runBackfillImpl, runIncrementalImpl } from '../src/platforms/zalo/sync'
import { ZaloThreadType, type ZaloClient, type ZaloMessage, type ZaloThread } from '../src/platforms/zalo/client'

const FRIEND = '1000000000000000001' // named by friend seeding
const SENDER = '1000000000000000002' // named by an incoming sender name
const LOOKUP = '1000000000000000003' // named by lookup
const NAMES: Record<string, string> = { [LOOKUP]: 'Minh Chau' }

function message(msgId: string, threadId: string, senderName: string | null = null): ZaloMessage {
  return {
    msgId, threadId, senderName,
    threadType: ZaloThreadType.User,
    isSelf: false,
    senderId: threadId,
    content: `text of ${msgId}`,
    ts: 1_700_000_000_000,
  }
}

function makeClient(friends: ZaloThread[] = [], events: ZaloMessage[] = []) {
  let handler: ((m: ZaloMessage) => void) | null = null
  return {
    getFriends: async () => friends,
    getNicknames: async () => new Map(),
    lookupProfiles: vi.fn(async (uids: readonly string[]) =>
      uids.filter((u) => u in NAMES).map((uid) => ({ uid, displayName: NAMES[uid]!, zaloName: null }))),
    onMessage: (h: (m: ZaloMessage) => void) => { handler = h },
    start: () => { for (const e of events) handler?.(e) },
    stop: async () => {},
  } satisfies ZaloClient
}

const vec = (value: number) => new Float32Array(384).fill(value)
const OLD = 0.25
const NEW = 0.5

/** A uid-named DM with one earlier message and a vector built under the uid. */
function seedIndexed(uid: string): number {
  const id = upsertChat(mapChat({ threadId: uid, name: uid }, 'default'))
  insertMessage(mapMessage(message(`old-${uid}`, uid), id))
  upsertChatVector(id, vec(OLD))
  upsertEmbeddingMeta('chats', 1)
  return id
}

/** First component of the stored chat vector. */
const storedVector = (chatId: number) =>
  (getDb().prepare('SELECT embedding FROM vec_chats WHERE rowid = ?').pluck().get(BigInt(chatId)) as Buffer)
    .readFloatLE(0)
const storedName = (uid: string) => getChatName('zalo', 'default', uid)

const noPause = { sleep: async () => {} }
type Sync = (client: ZaloClient) => Promise<void>
const MODES: Array<[string, Sync]> = [
  ['full', (c) => runBackfillImpl(c, 'default', 0, noPause)],
  ['incremental', (c) => runIncrementalImpl(c, new Date(0), 'default', 0, noPause)],
]

let logs: string[]

beforeEach(() => {
  initDb(':memory:')
  logs = []
  const record = (...args: unknown[]) => { logs.push(args.join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
  vi.mocked(embedOne).mockReset().mockResolvedValue(vec(NEW))
})
afterEach(() => { vi.restoreAllMocks() })

describe.each(MODES)('indexed chats renamed by a %s sync', (_mode, sync) => {
  it('counts and re-embeds chats named by capture without looking them up, and lookup renames', async () => {
    const ids = [FRIEND, SENDER, LOOKUP].map(seedIndexed)
    const client = makeClient([{ threadId: FRIEND, name: 'Friend Name' }], [message('m-1', SENDER, 'Sender Name')])

    await sync(client)

    expect(client.lookupProfiles.mock.calls).toEqual([[[LOOKUP]]])
    expect(logs).toContain('[zalo] Chat names: 3 renamed, 0 still named by uid.')
    expect(vi.mocked(embedOne).mock.calls).toEqual([
      [`Friend Name. text of old-${FRIEND}`],
      [`Sender Name. text of m-1. text of old-${SENDER}`],
      [`Minh Chau. text of old-${LOOKUP}`],
    ])
    for (const id of ids) expect(storedVector(id)).toBeCloseTo(NEW)
  })

  it('keeps the new name of a chat whose embedding fails and re-embeds the others', async () => {
    const [friend, sender, lookup] = [FRIEND, SENDER, LOOKUP].map(seedIndexed) as [number, number, number]
    vi.mocked(embedOne).mockImplementation(async (input) => {
      if (input.startsWith('Sender Name')) throw new Error('embedder broke')
      return vec(NEW)
    })
    const client = makeClient([{ threadId: FRIEND, name: 'Friend Name' }], [message('m-1', SENDER, 'Sender Name')])

    await expect(sync(client)).resolves.toBeUndefined()

    expect(storedName(SENDER)).toBe('Sender Name')
    expect(logs.filter((l) => l.includes('Search index'))).toEqual([
      `[zalo] Search index update failed for chat ${sender}`,
    ])
    expect([friend, sender, lookup].map(storedVector)).toEqual([NEW, OLD, NEW])
    expect(logs).toContain('[zalo] Chat names: 3 renamed, 0 still named by uid.')
  })
})

describe('query surfaces after a rename', () => {
  it('lists and finds the chat under its new name', async () => {
    const id = upsertChat(mapChat({ threadId: LOOKUP, name: LOOKUP }, 'default'))
    insertMessage(mapMessage(message('old-1', LOOKUP), id))
    expect(handleFindChatByName('Minh Chau')).toEqual([])

    await runIncrementalImpl(makeClient(), new Date(0), 'default', 0, noPause)

    const renamed = { chat_id: id, name: 'Minh Chau', platform: 'zalo', account: 'default', message_count: 1 }
    expect(handleListChats({ platform: 'zalo' })).toMatchObject([renamed])
    expect(handleFindChatByName('minh ch')).toMatchObject([renamed])
    expect(handleFindChatByName('Minh Chau', 'zalo', 'default')).toMatchObject([renamed])
    expect(handleFindChatByName(LOOKUP)).toEqual([])
  })
})
