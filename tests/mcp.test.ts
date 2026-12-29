import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initDb, upsertChat, insertMessage, getDb, rebuildFtsIndex } from '../src/db'
import {
  handleListChats,
  handleFindChatByName,
  handleListMessages,
  handleSearchMessages,
  handleGetChatSummary,
  handleSemanticFindContacts,
  handleSemanticSearchMessages,
  createMcpServer,
} from '../src/mcp'
import {
  upsertChatVector,
  upsertMessageVector,
  upsertEmbeddingMeta,
} from '../src/vec-db'

vi.mock('../src/embeddings', () => ({
  embedOne: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.9)),
}))

const T = 1700000000

function msg(
  externalId: string,
  chatId: number,
  text: string | null,
  type: 'text' | 'voice' | 'image' | 'notice',
  offset: number,
  isSender: 0 | 1 = 0,
  senderName = 'Tony',
  platform: 'telegram' | 'imessage' = 'telegram',
) {
  return {
    external_id: externalId,
    chat_id: chatId,
    sender_id: '999',
    sender_name: senderName,
    text,
    type,
    timestamp: T + offset,
    is_sender: isSender,
    reply_to_external_id: null,
    platform,
  } as const
}

// ── Seed helper ───────────────────────────────────────────────────────────────

let seedIds: { tony: number; work: number; imsg: number }

function seed() {
  const tony = upsertChat({ external_id: '1', account: 'default', name: 'Tony Lin', type: 'user', username: 'tonylin1115', platform: 'telegram' })
  const work = upsertChat({ external_id: '2', account: 'default', name: 'Work Group', type: 'group', username: null, platform: 'telegram' })
  const imsg = upsertChat({ external_id: '3', account: 'default', name: 'iMsg Friend', type: 'user', username: null, platform: 'imessage' })
  seedIds = { tony, work, imsg }

  // Tony Lin — mixed message types (platform: telegram)
  insertMessage(msg('1', tony, 'hello there', 'text', 1))
  insertMessage(msg('2', tony, null, 'voice', 2))
  insertMessage(msg('3', tony, '', 'text', 3))
  insertMessage(msg('4', tony, 'how are you', 'text', 4))
  insertMessage(msg('5', tony, null, 'image', 5))
  insertMessage(msg('6', tony, 'doing well', 'text', 6, 1, 'Me'))

  // Work Group — a few messages (platform: telegram)
  insertMessage(msg('10', work, 'meeting at 3', 'text', 10))
  insertMessage(msg('11', work, 'sounds good', 'text', 11))

  // iMessage chat — one message for platform filter tests
  insertMessage(msg('20', imsg, 'hey from imessage', 'text', 20, 0, 'Friend', 'imessage'))
}

beforeEach(() => {
  initDb(':memory:')
  seed()
})

// ── list_chats ────────────────────────────────────────────────────────────────

describe('handleListChats', () => {
  it('returns all chats when no platform filter', () => {
    const results = handleListChats()
    expect(results.length).toBeGreaterThanOrEqual(3)
  })

  it('filters by platform', () => {
    const tg = handleListChats({ platform: 'telegram' })
    expect(tg.every(r => r.platform === 'telegram')).toBe(true)
    const im = handleListChats({ platform: 'imessage' })
    expect(im).toHaveLength(1)
    expect(im[0].platform).toBe('imessage')
  })

  it('respects limit parameter', () => {
    expect(handleListChats({ limit: 2 })).toHaveLength(2)
  })

  it('result shape includes chat_id, name, type, username, message_count, platform', () => {
    const results = handleListChats({ platform: 'telegram' })
    const tony = results.find(r => r.name === 'Tony Lin')
    expect(tony).toBeDefined()
    expect(tony).toMatchObject({ chat_id: seedIds.tony, name: 'Tony Lin', type: 'user', username: 'tonylin1115', platform: 'telegram' })
    expect(typeof tony!.message_count).toBe('number')
  })

  it('sorts by most recent activity (chat with latest message comes first)', () => {
    // iMsg Friend has timestamp T+20, Tony Lin max is T+6, Work Group max is T+11
    const results = handleListChats()
    expect(results[0].name).toBe('iMsg Friend')
  })
})

// ── find_chat_by_name ─────────────────────────────────────────────────────────

describe('handleFindChatByName', () => {
  it('matches by partial name, case-insensitive', () => {
    const results = handleFindChatByName('tony')
    expect(results).toHaveLength(1)
    expect(results[0].name).toBe('Tony Lin')
  })

  it('matches by username', () => {
    const results = handleFindChatByName('tonylin')
    expect(results).toHaveLength(1)
    expect(results[0].chat_id).toBe(seedIds.tony)
  })

  it('returns empty array when nothing matches', () => {
    expect(handleFindChatByName('zzznomatch')).toEqual([])
  })

  it('result shape includes chat_id, name, type, username, message_count, platform', () => {
    const [r] = handleFindChatByName('Tony')
    expect(r).toMatchObject({ chat_id: seedIds.tony, name: 'Tony Lin', type: 'user', username: 'tonylin1115', platform: 'telegram' })
    expect(typeof r.message_count).toBe('number')
  })

  it('sorts by message_count descending', () => {
    const results = handleFindChatByName('o')
    expect(results[0].message_count).toBeGreaterThanOrEqual(results[1].message_count)
  })

  it('platform filter returns only telegram chats', () => {
    const results = handleFindChatByName('', 'telegram')
    expect(results.every(r => r.platform === 'telegram')).toBe(true)
    expect(results.some(r => r.name === 'iMsg Friend')).toBe(false)
  })

  it('platform filter returns only imessage chats', () => {
    const results = handleFindChatByName('', 'imessage')
    expect(results).toHaveLength(1)
    expect(results[0].name).toBe('iMsg Friend')
  })

  it('omitting platform returns chats from all platforms', () => {
    const results = handleFindChatByName('')
    expect(results.length).toBeGreaterThanOrEqual(3)
  })
})

// ── list_messages ─────────────────────────────────────────────────────────────

describe('handleListMessages', () => {
  it('returns messages of every type, in time order', () => {
    const { messages } = handleListMessages(seedIds.tony, { limit: 50 })
    expect(messages.map(m => m.type)).toEqual(['text', 'voice', 'text', 'text', 'image', 'text'])
  })

  it('type limits the list to one type', () => {
    const { messages } = handleListMessages(seedIds.tony, { type: 'image' })
    expect(messages.map(m => m.timestamp)).toEqual([T + 5])
  })

  it('returns messages ordered by timestamp ASC', () => {
    const { messages } = handleListMessages(seedIds.tony, { limit: 50 })
    const timestamps = messages.map(m => m.timestamp)
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b))
  })

  it('defaults to limit 50 when not specified', () => {
    expect(handleListMessages(seedIds.tony).messages).toHaveLength(6)
  })

  it('caps limit at 200', () => {
    for (let i = 0; i < 205; i++) insertMessage(msg(`cap${i}`, seedIds.work, `m${i}`, 'text', 100 + i))
    const { messages, has_more } = handleListMessages(seedIds.work, { limit: 999 })
    expect(messages).toHaveLength(200)
    expect(has_more).toBe(true)
  })

  it('a negative limit does not return the whole chat', () => {
    expect(handleListMessages(seedIds.tony, { limit: -5 }).messages).toHaveLength(0)
  })

  it('supports before_timestamp pagination', () => {
    const { messages } = handleListMessages(seedIds.tony, { limit: 50, before: T + 5 })
    expect(messages.map(m => m.timestamp)).toEqual([T + 1, T + 2, T + 3, T + 4])
  })

  it('returns the N most recent messages before timestamp when more than N exist', () => {
    const bigChatId = upsertChat({ external_id: 'big-chat', account: 'default', name: 'Big Chat', type: 'group', username: null, platform: 'telegram' })
    for (let i = 1; i <= 10; i++) {
      insertMessage({
        external_id: String(200 + i), chat_id: bigChatId, sender_id: '1', sender_name: 'Alice',
        text: `message ${i}`, type: 'text', timestamp: T + i * 10, is_sender: 0,
        reply_to_external_id: null, platform: 'telegram',
      })
    }
    const { messages } = handleListMessages(bigChatId, { limit: 3, before: T + 100 })
    expect(messages).toHaveLength(3)
    expect(messages.map(m => m.timestamp)).toEqual([T + 70, T + 80, T + 90])
  })

  it('returns results in chronological order even when paginating backwards', () => {
    const orderedChatId = upsertChat({ external_id: 'ordered-chat', account: 'default', name: 'Ordered Chat', type: 'group', username: null, platform: 'telegram' })
    for (let i = 1; i <= 5; i++) {
      insertMessage({
        external_id: String(300 + i), chat_id: orderedChatId, sender_id: '1', sender_name: 'Bob',
        text: `msg ${i}`, type: 'text', timestamp: T + i * 100, is_sender: 0,
        reply_to_external_id: null, platform: 'telegram',
      })
    }
    const { messages } = handleListMessages(orderedChatId, { limit: 3, before: T + 500 })
    const timestamps = messages.map(m => m.timestamp)
    expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b))
    expect(timestamps[timestamps.length - 1]).toBeLessThan(T + 500)
  })

  it('result shape includes id, sender_name, text, type, timestamp, is_sender, platform', () => {
    // With limit=1 the single most-recent text message is returned.
    const { messages } = handleListMessages(seedIds.tony, { limit: 1 })
    const [r] = messages
    expect(r).toMatchObject({
      sender_name: 'Me', text: 'doing well', type: 'text', timestamp: T + 6,
      is_sender: 1, platform: 'telegram',
    })
    expect(typeof r.id).toBe('number')
  })

  it('returns the N most recent text messages when no beforeTimestamp', () => {
    const bigChatId2 = upsertChat({ external_id: 'big-chat-2', account: 'default', name: 'Big Chat', type: 'group', username: null, platform: 'telegram' })
    for (let i = 1; i <= 10; i++) {
      insertMessage({
        external_id: String(500 + i), chat_id: bigChatId2, sender_id: '1', sender_name: 'Alice',
        text: `message ${i}`, type: 'text', timestamp: T + i * 10, is_sender: 0,
        reply_to_external_id: null, platform: 'telegram',
      })
    }
    const { messages } = handleListMessages(bigChatId2, { limit: 3 })
    expect(messages).toHaveLength(3)
    // Messages 8, 9, 10 are the 3 most recent, returned in chronological (ASC) order.
    expect(messages.map(m => m.text)).toEqual(['message 8', 'message 9', 'message 10'])
  })

  it('returns has_more=true when there are more messages beyond the page', () => {
    const hasMoreChatId = upsertChat({ external_id: 'has-more', account: 'default', name: 'HasMore Chat', type: 'group', username: null, platform: 'telegram' })
    for (let i = 1; i <= 5; i++) {
      insertMessage({
        external_id: String(600 + i), chat_id: hasMoreChatId, sender_id: '1', sender_name: 'Alice',
        text: `msg ${i}`, type: 'text', timestamp: T + i * 10, is_sender: 0,
        reply_to_external_id: null, platform: 'telegram',
      })
    }
    const result = handleListMessages(hasMoreChatId, { limit: 3 })
    expect(result.has_more).toBe(true)
    expect(result.messages).toHaveLength(3)
  })

  it('returns has_more=false when all messages fit in the page', () => {
    const smallChatId = upsertChat({ external_id: 'small-chat', account: 'default', name: 'Small Chat', type: 'group', username: null, platform: 'telegram' })
    for (let i = 1; i <= 3; i++) {
      insertMessage({
        external_id: String(700 + i), chat_id: smallChatId, sender_id: '1', sender_name: 'Alice',
        text: `msg ${i}`, type: 'text', timestamp: T + i * 10, is_sender: 0,
        reply_to_external_id: null, platform: 'telegram',
      })
    }
    const result = handleListMessages(smallChatId, { limit: 10 })
    expect(result.has_more).toBe(false)
    expect(result.messages).toHaveLength(3)
  })
})

describe('handleListMessages date range (#53)', () => {
  const times = (opts: Parameters<typeof handleListMessages>[1]) =>
    handleListMessages(seedIds.tony, opts).messages.map(m => m.timestamp - T)

  it('since only, inclusive', () => expect(times({ since: T + 4 })).toEqual([4, 5, 6]))
  it('until only, inclusive', () => expect(times({ until: T + 2 })).toEqual([1, 2]))
  it('since and until together', () => expect(times({ since: T + 2, until: T + 4 })).toEqual([2, 3, 4]))

  it('returns the newest end of the range, and paging stays inside it', () => {
    const range = { since: T + 2, until: T + 5, limit: 2 }
    const first = handleListMessages(seedIds.tony, range)
    expect(first.messages.map(m => m.timestamp - T)).toEqual([4, 5])
    expect(first.has_more).toBe(true)
    const next = handleListMessages(seedIds.tony, { ...range, before: first.messages[0].timestamp, beforeId: first.messages[0].id })
    expect(next.messages.map(m => m.timestamp - T)).toEqual([2, 3])
    expect(next.has_more).toBe(false)
  })

  it('beforeId keeps the messages that share the second at a page boundary', () => {
    for (let i = 1; i <= 5; i++) insertMessage(msg(`album${i}`, seedIds.work, `photo ${i}`, 'image', 50))
    const seen: (string | null)[] = []
    let page = handleListMessages(seedIds.work, { limit: 2 })
    for (;;) {
      seen.unshift(...page.messages.map(m => m.text))
      if (!page.has_more) break
      const [oldest] = page.messages
      page = handleListMessages(seedIds.work, { limit: 2, before: oldest.timestamp, beforeId: oldest.id })
    }
    expect(seen).toEqual(['meeting at 3', 'sounds good', 'photo 1', 'photo 2', 'photo 3', 'photo 4', 'photo 5'])
  })

  it('platform and account are applied, not ignored', () => {
    expect(times({ platform: 'imessage' })).toEqual([])
    expect(times({ account: 'someone-else' })).toEqual([])
    expect(times({ platform: 'telegram', account: 'default' })).toHaveLength(6)
  })
})

// ── search_messages ───────────────────────────────────────────────────────────

describe('handleSearchMessages', () => {
  it('returns FTS matches across all chats', () => {
    const results = handleSearchMessages('meeting')
    expect(results).toHaveLength(1)
    expect(results[0].text).toBe('meeting at 3')
  })

  it('finds messages after rebuildFtsIndex restores search', () => {
    getDb().exec("DELETE FROM messages_fts")
    expect(handleSearchMessages('meeting')).toHaveLength(0)
    rebuildFtsIndex()
    expect(handleSearchMessages('meeting')).toHaveLength(1)
  })

  it('returns empty array when query matches nothing', () => {
    expect(handleSearchMessages('zzznomatch')).toEqual([])
  })

  it('result shape includes chat_id, chat_name, sender_name, text, timestamp, platform, type', () => {
    const [r] = handleSearchMessages('hello')
    expect(r).toMatchObject({
      chat_id: seedIds.tony, chat_name: 'Tony Lin', sender_name: 'Tony',
      text: 'hello there', platform: 'telegram', type: 'text',
    })
    expect(typeof r.timestamp).toBe('number')
  })

  it('platform filter returns only telegram messages', () => {
    const results = handleSearchMessages('hey', { platform: 'telegram' })
    expect(results).toHaveLength(0) // 'hey' only in imessage chat
  })

  it('platform filter returns only imessage messages', () => {
    const results = handleSearchMessages('hey', { platform: 'imessage' })
    expect(results).toHaveLength(1)
    expect(results[0].platform).toBe('imessage')
  })

  it('omitting platform returns messages from all platforms', () => {
    const results = handleSearchMessages('hey')
    expect(results).toHaveLength(1) // only in imessage chat
    expect(results[0].platform).toBe('imessage')
  })
})

// ── get_chat_summary ──────────────────────────────────────────────────────────

describe('handleGetChatSummary', () => {
  it('returns correct name, type, username, platform', () => {
    const s = handleGetChatSummary(seedIds.tony)
    expect(s).toMatchObject({ name: 'Tony Lin', type: 'user', username: 'tonylin1115', platform: 'telegram' })
  })

  it('returns total message_count (all types)', () => {
    const s = handleGetChatSummary(seedIds.tony)
    expect(s.message_count).toBe(6)
  })

  it('returns first and last message timestamps', () => {
    const s = handleGetChatSummary(seedIds.tony)
    expect(s.first_message_date).toBe(T + 1)
    expect(s.last_message_date).toBe(T + 6)
  })

  it('returns up to 5 most recent text messages in last_5_texts', () => {
    const s = handleGetChatSummary(seedIds.tony)
    expect(s.last_5_texts).toHaveLength(3)
    expect(s.last_5_texts).toContain('doing well')
    expect(s.last_5_texts).toContain('hello there')
  })

  it('returns null dates and empty last_5_texts for a chat with no messages', () => {
    const emptyChatId = upsertChat({ external_id: 'empty', account: 'default', name: 'Empty', type: 'user', username: null, platform: 'telegram' })
    const s = handleGetChatSummary(emptyChatId)
    expect(s.message_count).toBe(0)
    expect(s.first_message_date).toBeNull()
    expect(s.last_message_date).toBeNull()
    expect(s.last_5_texts).toEqual([])
  })

  it('result includes platform field', () => {
    const s = handleGetChatSummary(seedIds.imsg)
    expect(s.platform).toBe('imessage')
  })
})

// ── semantic_find_contacts ────────────────────────────────────────────────────

const CLOSE_VEC = new Float32Array(384).fill(0.9)
const FAR_VEC = (() => {
  const v = new Float32Array(384)
  for (let i = 0; i < 192; i++) v[i] = 1.0
  for (let i = 192; i < 384; i++) v[i] = -1.0
  return v
})()

describe('handleSemanticFindContacts', () => {
  it('returns error object when chats index is not built', async () => {
    const result = await handleSemanticFindContacts('old friend', {})
    expect(result).toMatchObject({ error: expect.stringContaining('khipu index') })
  })

  it('returns results after index is built and vectors seeded', async () => {
    upsertEmbeddingMeta('chats', Date.now())
    upsertChatVector(seedIds.tony, CLOSE_VEC)  // Tony Lin — close to query
    upsertChatVector(seedIds.work, FAR_VEC)    // Work Group — far (filtered by distance threshold)
    upsertChatVector(seedIds.imsg, CLOSE_VEC)  // iMsg Friend — close

    const result = await handleSemanticFindContacts('old friend', {})
    expect(Array.isArray(result)).toBe(true)
    const results = result as { chat_id: number; name: string; platform: string; distance: number }[]
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(r => r.distance <= 0.7)).toBe(true)
    expect(results.find(r => r.chat_id === seedIds.tony)).toBeDefined()
    expect(results.find(r => r.chat_id === seedIds.work)).toBeUndefined() // filtered by threshold
  })

  it('platform filter returns only matching platform', async () => {
    upsertEmbeddingMeta('chats', Date.now())
    upsertChatVector(seedIds.tony, CLOSE_VEC)
    upsertChatVector(seedIds.imsg, CLOSE_VEC)

    const result = await handleSemanticFindContacts('friend', { platform: 'imessage' })
    expect(Array.isArray(result)).toBe(true)
    const results = result as { chat_id: number; platform: string }[]
    expect(results.every(r => r.platform === 'imessage')).toBe(true)
    expect(results.find(r => r.platform === 'telegram')).toBeUndefined()
  })

  it('result shape includes chat_id, name, platform, distance', async () => {
    upsertEmbeddingMeta('chats', Date.now())
    upsertChatVector(seedIds.tony, CLOSE_VEC)

    const result = await handleSemanticFindContacts('tony', {})
    const results = result as { chat_id: number; name: string; platform: string; distance: number }[]
    const tony = results.find(r => r.chat_id === seedIds.tony)
    expect(tony).toMatchObject({ chat_id: seedIds.tony, name: 'Tony Lin', platform: 'telegram' })
    expect(typeof tony!.distance).toBe('number')
  })
})

// ── account filter via MCP CallTool ──────────────────────────────────────────

type McpCallResult = { content?: Array<{ type: string; text: string }>; error?: unknown }

async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const server = createMcpServer()
  const handler = (server as unknown as {
    _requestHandlers: Map<string, (req: unknown) => Promise<McpCallResult>>
  })._requestHandlers.get('tools/call')!
  const res = await handler({ method: 'tools/call', params: { name, arguments: args } })
  if (!res.content) throw new Error(`Tool error: ${JSON.stringify(res)}`)
  return JSON.parse(res.content[0].text) as unknown
}

describe('account filter via MCP CallTool', () => {
  beforeEach(() => {
    // Add a secondary-account chat so we can verify filtering
    const secondaryId = upsertChat({ external_id: '99', account: 'secondary', name: 'Secondary Chat', type: 'user', username: null, platform: 'telegram' })
    insertMessage(msg('99', secondaryId, 'secondary message', 'text', 100))
    rebuildFtsIndex()
  })

  it('list_chats with account=secondary returns only secondary chats', async () => {
    const results = await callTool('list_chats', { account: 'secondary' }) as Array<{ account: string; name: string }>
    expect(results).toHaveLength(1)
    expect(results[0].name).toBe('Secondary Chat')
    expect(results[0].account).toBe('secondary')
  })

  it('list_chats with account=default excludes secondary chats', async () => {
    const results = await callTool('list_chats', { account: 'default' }) as Array<{ name: string }>
    expect(results.find(r => r.name === 'Secondary Chat')).toBeUndefined()
    expect(results.length).toBeGreaterThanOrEqual(3)
  })

  it('find_chat_by_name with account=secondary filters correctly', async () => {
    const results = await callTool('find_chat_by_name', { name: '', account: 'secondary' }) as Array<{ account: string }>
    expect(results.every(r => r.account === 'secondary')).toBe(true)
    expect(results).toHaveLength(1)
  })

  it('search_messages with account=secondary scopes FTS to that account', async () => {
    const results = await callTool('search_messages', { query: 'secondary', account: 'secondary' }) as Array<{ text: string }>
    expect(results).toHaveLength(1)
    expect(results[0].text).toBe('secondary message')
  })

  it('search_messages with account=default excludes secondary-account messages', async () => {
    const results = await callTool('search_messages', { query: 'secondary', account: 'default' }) as Array<{ text: string }>
    expect(results).toHaveLength(0)
  })
})

// ── semantic_search_messages ──────────────────────────────────────────────────

describe('handleSemanticSearchMessages', () => {
  it('returns error object when messages index is not built', async () => {
    const result = await handleSemanticSearchMessages('hello', {})
    expect(result).toMatchObject({ error: expect.stringContaining('khipu index') })
  })

  it('returns results after index is built and vectors seeded', async () => {
    upsertEmbeddingMeta('messages', Date.now())
    // seed all text messages (IDs 1-3 from Tony Lin, IDs 4-6 from Work Group, ID 7 from iMsg)
    // We don't know exact IDs so seed broadly
    const db = getDb()
    const rows = db.prepare("SELECT id FROM messages WHERE type='text' AND text IS NOT NULL AND text != ''").all() as { id: number }[]
    for (const { id } of rows) upsertMessageVector(id, CLOSE_VEC)

    const result = await handleSemanticSearchMessages('greeting', {})
    expect(Array.isArray(result)).toBe(true)
    const results = result as unknown as { id: number; text: string; distance: number }[]
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(r => r.distance <= 0.7)).toBe(true)
  })

  it('platform filter returns only matching platform messages', async () => {
    upsertEmbeddingMeta('messages', Date.now())
    const db = getDb()
    const rows = db.prepare("SELECT id FROM messages WHERE type='text' AND text IS NOT NULL AND text != ''").all() as { id: number }[]
    for (const { id } of rows) upsertMessageVector(id, CLOSE_VEC)

    const result = await handleSemanticSearchMessages('hey', { platform: 'imessage' })
    const results = result as { platform: string }[]
    expect(results.every(r => r.platform === 'imessage')).toBe(true)
  })

  it('before_timestamp filter excludes later messages', async () => {
    upsertEmbeddingMeta('messages', Date.now())
    const db = getDb()
    const rows = db.prepare("SELECT id FROM messages WHERE type='text' AND text IS NOT NULL AND text != ''").all() as { id: number }[]
    for (const { id } of rows) upsertMessageVector(id, CLOSE_VEC)

    const cutoff = T + 5
    const result = await handleSemanticSearchMessages('message', { before_timestamp: cutoff })
    const results = result as { timestamp: number }[]
    expect(results.every(r => r.timestamp < cutoff)).toBe(true)
  })

  it('result shape includes id, text, platform, timestamp, distance, type', async () => {
    upsertEmbeddingMeta('messages', Date.now())
    const db = getDb()
    const rows = db.prepare("SELECT id FROM messages WHERE type='text' AND text IS NOT NULL AND text != ''").all() as { id: number }[]
    for (const { id } of rows) upsertMessageVector(id, CLOSE_VEC)

    const result = await handleSemanticSearchMessages('hello', {})
    const results = result as { chat_id: number; chat_name: string; text: string; platform: string; timestamp: number; distance: number; type: string }[]
    expect(results.length).toBeGreaterThan(0)
    const r = results[0]
    expect(typeof r.chat_id).toBe('number')
    expect(typeof r.chat_name).toBe('string')
    expect(typeof r.text).toBe('string')
    expect(typeof r.platform).toBe('string')
    expect(typeof r.timestamp).toBe('number')
    expect(typeof r.distance).toBe('number')
    expect(typeof r.type).toBe('string')
  })
})

// ── MCP tool descriptions ─────────────────────────────────────────────────────

type ListToolsResult = { tools: Array<{ name: string; description: string }> }

async function listTools(): Promise<ListToolsResult> {
  const server = createMcpServer()
  const handler = (server as unknown as {
    _requestHandlers: Map<string, (req: unknown) => Promise<ListToolsResult>>
  })._requestHandlers.get('tools/list')!
  return handler({ method: 'tools/list', params: {} })
}

describe('search_messages inputSchema', () => {
  it('does not advertise chat_id (search is cross-archive only)', async () => {
    const { tools } = await listTools()
    const tool = tools.find(t => t.name === 'search_messages') as { inputSchema: { properties: Record<string, unknown> } } | undefined
    expect(tool).toBeDefined()
    expect(tool!.inputSchema.properties).not.toHaveProperty('chat_id')
  })
})

describe('MCP tool descriptions reference khipu index', () => {
  it('semantic_find_contacts description mentions khipu index', async () => {
    const { tools } = await listTools()
    const tool = tools.find(t => t.name === 'semantic_find_contacts')
    expect(tool).toBeDefined()
    expect(tool!.description).toContain('khipu index')
  })

  it('semantic_search_messages description mentions khipu index', async () => {
    const { tools } = await listTools()
    const tool = tools.find(t => t.name === 'semantic_search_messages')
    expect(tool).toBeDefined()
    expect(tool!.description).toContain('khipu index')
  })
})

// ── Task 2.1: MCP filter extensions ──────────────────────────────────────────

describe('list_messages via MCP without chat_id routes to archive handler', () => {
  it('returns archive-wide messages when chat_id is omitted', async () => {
    const result = await callTool('list_messages', {}) as { messages: unknown[]; has_more: boolean }
    expect(result).toHaveProperty('messages')
    expect(Array.isArray(result.messages)).toBe(true)
    expect(result).toHaveProperty('has_more')
  })

  it('filters by since/until when chat_id is omitted', async () => {
    const result = await callTool('list_messages', { since: T + 5, until: T + 15 }) as { messages: { timestamp: number }[] }
    expect(result.messages.every(m => m.timestamp >= T + 5 && m.timestamp <= T + 15)).toBe(true)
  })

  it('filters by platform when chat_id is omitted', async () => {
    const result = await callTool('list_messages', { platform: 'imessage' }) as { messages: { platform: string }[] }
    expect(result.messages.every(m => m.platform === 'imessage')).toBe(true)
    expect(result.messages.length).toBeGreaterThan(0)
  })

  it('with chat_id still routes to per-chat handler (backward compat)', async () => {
    const result = await callTool('list_messages', { chat_id: seedIds.tony }) as { messages: { text: string }[] }
    expect(result).toHaveProperty('messages')
    expect(result.messages.some(m => m.text === 'hello there')).toBe(true)
  })
})

describe('list_messages via MCP: every type and date range (#52, #53)', () => {
  type Row = { id: number; text: string; type: string; timestamp: number; image_available?: boolean }
  const list = async (args: Record<string, unknown>) =>
    (await callTool('list_messages', args)) as { messages: Row[]; has_more: boolean }

  it('shows a placeholder for a message without text, and keeps captions', async () => {
    insertMessage(msg('cap', seedIds.tony, 'the view', 'image', 7))
    insertMessage({ ...msg('oth', seedIds.tony, null, 'notice', 8), type: 'other' })
    const { messages } = await list({ chat_id: seedIds.tony })
    expect(messages.map(m => m.text)).toEqual([
      'hello there', '[voice]', '[empty message]', 'how are you', '[image]', 'doing well', 'the view', '[other]',
    ])
  })

  it('image_available says whether the file is there, and the path is not returned', async () => {
    insertMessage({ ...msg('here', seedIds.work, null, 'image', 30), media_file_path: __filename })
    insertMessage({ ...msg('gone', seedIds.work, null, 'image', 31), media_file_path: '/nonexistent/photo.jpg' })
    for (const args of [{ chat_id: seedIds.work, type: 'image' }, { type: 'image', since: T + 30 }]) {
      const { messages } = await list(args)
      const byTime = new Map(messages.map(m => [m.timestamp - T, m.image_available]))
      expect(byTime).toEqual(new Map([[30, true], [31, false]]))
      expect(JSON.stringify(messages)).not.toContain('photo.jpg')
    }
    const { messages: texts } = await list({ chat_id: seedIds.work, type: 'text' })
    expect(texts.every(m => !('image_available' in m))).toBe(true)
  })

  it('applies since, until and type together with chat_id', async () => {
    const { messages } = await list({ chat_id: seedIds.tony, since: T + 2, until: T + 5, type: 'text' })
    expect(messages.map(m => m.timestamp - T)).toEqual([3, 4])
  })

  it('pages the whole archive with before_timestamp and before_id', async () => {
    const ids: number[] = []
    let page = await list({ limit: 2 })
    for (;;) {
      ids.push(...page.messages.map(m => m.id))
      if (!page.has_more) break
      const oldest = page.messages[page.messages.length - 1]
      page = await list({ limit: 2, before_timestamp: oldest.timestamp, before_id: oldest.id })
    }
    expect(ids).toHaveLength(9)
    expect(new Set(ids).size).toBe(9)
  })

  it('refuses a date it cannot read, and before_id alone', async () => {
    await expect(list({ chat_id: seedIds.tony, since: 'yesterday' })).rejects.toThrow('since must be Unix seconds or an ISO 8601 date')
    await expect(list({ chat_id: seedIds.tony, before_id: 3 })).rejects.toThrow('before_id needs before_timestamp')
  })

  it('shows an iMessage attachment without text as [attachment]', async () => {
    insertMessage(msg('obj', seedIds.imsg, '\uFFFC', 'text', 21, 0, 'Friend', 'imessage'))
    insertMessage(msg('objcap', seedIds.imsg, '\uFFFCour trip', 'text', 22, 0, 'Friend', 'imessage'))
    const { messages } = await list({ chat_id: seedIds.imsg })
    expect(messages.map(m => m.text)).toEqual(['hey from imessage', '[attachment]', '\uFFFCour trip'])
  })

  it('refuses arguments it would otherwise have to ignore', async () => {
    await expect(list({ type: 'photo' })).rejects.toThrow('type must be one of: text')
    await expect(list({ type: ['image'] })).rejects.toThrow('type must be a string')
    await expect(list({ account: 123 })).rejects.toThrow('account must be a string')
    await expect(list({ limit: 0 })).rejects.toThrow('limit must be at least 1')
  })

  it('treats null arguments as absent', async () => {
    const { messages } = await list({ chat_id: seedIds.tony, since: null, until: null, before_timestamp: null, limit: null, platform: null, type: null })
    expect(messages).toHaveLength(6)
  })
})

describe('search_messages via MCP with since/until/type/limit filters', () => {
  it('passes since to handleSearchMessages', async () => {
    // 'hey' is in imessage chat at T+20; 'hello' is in telegram at T+1
    // since=T+15 should only return the imessage message
    const filtered = await callTool('search_messages', { query: 'hey', since: T + 15 }) as { timestamp: number }[]
    expect(filtered.every(m => m.timestamp >= T + 15)).toBe(true)
    expect(filtered.length).toBeGreaterThan(0)
  })

  it('passes limit to handleSearchMessages', async () => {
    // seed has messages for 'hello', 'how', 'doing', 'meeting', 'sounds', 'hey' — use broad term
    const resultNoLimit = await callTool('search_messages', { query: 'meeting' }) as { text: string }[]
    const resultWithLimit = await callTool('search_messages', { query: 'meeting', limit: 1 }) as { text: string }[]
    expect(resultWithLimit.length).toBeLessThanOrEqual(resultNoLimit.length)
  })
})

describe('list_chats via MCP with since/until/type/limit filters', () => {
  it('passes since filter to handleListChats', async () => {
    // iMsg Friend has latest message at T+20; tony at T+6, work at T+11
    // since=T+15 should only include chats with max(message.timestamp) >= T+15
    const result = await callTool('list_chats', { since: T + 15 }) as { name: string }[]
    expect(result.find(c => c.name === 'iMsg Friend')).toBeDefined()
    expect(result.find(c => c.name === 'Tony Lin')).toBeUndefined()
  })

  it('passes limit filter to handleListChats', async () => {
    const result = await callTool('list_chats', { limit: 1 }) as unknown[]
    expect(result).toHaveLength(1)
  })
})

// ── get_image MCP tool: discriminated union serialization ──────────────────────
// Req 4.3: JSON.stringify passthrough — mcp.ts returns handleGetImage result directly

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

describe('get_image MCP tool: discriminated union serialization', () => {
  function insertImageMessage(chatId: number, mediaFilePath: string | null, ocrText: string | null): number {
    const db = getDb()
    const result = db
      .prepare(
        `INSERT INTO messages
           (external_id, chat_id, sender_id, sender_name, text, type, timestamp, is_sender,
            reply_to_external_id, platform, media_file_path, ocr_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `mcp-img-${Date.now()}-${Math.random()}`,
        chatId,
        '1',
        'Alice',
        null,
        'image',
        1700000099,
        0,
        null,
        'telegram',
        mediaFilePath,
        ocrText,
      )
    return result.lastInsertRowid as number
  }

  it('available arm: serializes with file_available:true, content_base64, ocr_text, type', async () => {
    const tmpPath = path.join(os.tmpdir(), `khipuchat-mcp-test-img-${Date.now()}.jpg`)
    fs.writeFileSync(tmpPath, Buffer.from('fakeimagedata'))
    try {
      const msgId = insertImageMessage(seedIds.tony, tmpPath, 'some ocr text')
      const result = await callTool('get_image', { message_id: msgId }) as {
        file_available: boolean
        content_base64: string
        ocr_text: string | null
        type: string
        error?: string
      }
      expect(result.file_available).toBe(true)
      expect(typeof result.content_base64).toBe('string')
      expect(result.content_base64.length).toBeGreaterThan(0)
      expect(result.ocr_text).toBe('some ocr text')
      expect(result.type).toBe('image')
    } finally {
      fs.unlinkSync(tmpPath)
    }
  })

  it('unavailable arm: serializes with file_available:false, error, ocr_text, type', async () => {
    const msgId = insertImageMessage(seedIds.tony, '/nonexistent/path/mcp-image.jpg', 'fallback ocr')
    const result = await callTool('get_image', { message_id: msgId }) as {
      file_available: boolean
      error: string
      ocr_text: string | null
      type: string
      content_base64?: string
    }
    expect(result.file_available).toBe(false)
    expect(typeof result.error).toBe('string')
    expect(result.error).toMatch(/not found on disk/)
    expect(result.ocr_text).toBe('fallback ocr')
    expect(result.type).toBe('image')
    expect(result.content_base64).toBeUndefined()
  })

  it('search_messages response includes type field end-to-end via JSON.stringify passthrough', async () => {
    const results = await callTool('search_messages', { query: 'hello' }) as { type: string }[]
    expect(results.length).toBeGreaterThan(0)
    expect(results.every(r => typeof r.type === 'string')).toBe(true)
  })

  it('semantic_search_messages response includes type field end-to-end', async () => {
    upsertEmbeddingMeta('messages', Date.now())
    const db = getDb()
    const rows = db.prepare("SELECT id FROM messages WHERE type='text' AND text IS NOT NULL AND text != ''").all() as { id: number }[]
    for (const { id } of rows) upsertMessageVector(id, CLOSE_VEC)
    const result = await callTool('semantic_search_messages', { query: 'hello' }) as { type: string }[]
    expect(Array.isArray(result)).toBe(true)
    expect(result.length).toBeGreaterThan(0)
    expect(result.every(r => typeof r.type === 'string')).toBe(true)
  })
})
