/**
 * Chats carry the nickname the user gave a contact in Zalo, as the Zalo app shows it.
 * Simulated client and list only; zca-js is never loaded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const embed = vi.hoisted(() => ({ reembed: vi.fn(async (_ids: readonly number[]) => ({ reembedded: 1, failed: [] })) }))
vi.mock('../src/index-embeddings', async (original) => ({
  ...(await original<typeof import('../src/index-embeddings')>()),
  embedNewMessages: async () => {},
  embedNewChats: async () => {},
  reembedChats: embed.reembed,
}))
vi.mock('../src/vec-db', async (original) => ({
  ...(await original<typeof import('../src/vec-db')>()),
  isIndexed: () => true,
}))

import { getDb, initDb, upsertChat, getChatName } from '../src/db'
import { mapChat, runIncrementalImpl } from '../src/platforms/zalo/sync'
import { fetchNicknames, type Nicknames } from '../src/platforms/zalo/nicknames'
import { ZaloThreadType, type ZaloClient, type ZaloMessage, type ZaloThread } from '../src/platforms/zalo/client'

const FRIEND = '1000000000000000001'
const OTHER = '1000000000000000002'

interface Setup {
  nicknames: Nicknames | null
  friends?: ZaloThread[]
  events?: ZaloMessage[]
  failure?: Error
}

function makeClient({ nicknames, friends = [], events = [], failure }: Setup): ZaloClient {
  let handler: ((m: ZaloMessage) => void) | null = null
  return {
    getFriends: async () => friends,
    getNicknames: async () => nicknames,
    lookupProfiles: async () => [],
    onMessage(h) { handler = h },
    start() { for (const e of events) handler?.(e) },
    stop: async () => { if (failure) throw failure },
  }
}

const message = (threadId: string, isSelf = false): ZaloMessage => ({
  msgId: `m-${threadId}`, threadId, isSelf,
  threadType: ZaloThreadType.User,
  senderId: isSelf ? 'me' : threadId,
  senderName: isSelf ? 'Me' : 'Own Name',
  content: 'Hello',
  ts: 1_700_000_000_000,
})

const sync = (setup: Setup) => runIncrementalImpl(makeClient(setup), new Date(0), 'default', 0, { sleep: async () => {} })
const seed = (uid: string, name: string) => upsertChat(mapChat({ threadId: uid, name }, 'default'))
const storedName = (uid: string) => getChatName('zalo', 'default', uid)
const andy = { threadId: FRIEND, name: 'Andy' }
const nicknamed = (uid: string) => new Map([[uid, 'Thái Ng (An)']])

let errors: string[]
beforeEach(() => {
  initDb(':memory:')
  errors = []
  embed.reembed.mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.join(' ')) })
})
afterEach(() => { vi.restoreAllMocks() })

describe('chat names with Zalo nicknames', () => {
  it('names a friend by nickname, and re-indexes the renamed chat once', async () => {
    const id = seed(FRIEND, 'Andy')
    await sync({ nicknames: nicknamed(FRIEND), friends: [andy] })
    expect(storedName(FRIEND)).toBe('Thái Ng (An)')
    await sync({ nicknames: nicknamed(FRIEND), friends: [andy] })
    expect(embed.reembed.mock.calls).toEqual([[[id]]])
  })

  it('keeps the stored name when the nickname list could not be read', async () => {
    seed(FRIEND, 'Thái Ng (An)')
    await sync({ nicknames: null, friends: [andy], events: [message(FRIEND)] })
    expect(storedName(FRIEND)).toBe('Thái Ng (An)')
  })

  it('still names a new or uid-named contact when the nickname list could not be read', async () => {
    seed(OTHER, OTHER)
    await sync({ nicknames: null, friends: [andy], events: [message(OTHER)] })
    expect([storedName(FRIEND), storedName(OTHER)]).toEqual(['Andy', 'Own Name'])
  })

  it('goes back to the own name once the nickname is removed in Zalo', async () => {
    seed(FRIEND, 'Thái Ng (An)')
    await sync({ nicknames: new Map(), friends: [andy] })
    expect(storedName(FRIEND)).toBe('Andy')
  })

  it.each(['', '   ', FRIEND])('ignores the unusable nickname %j', async (nickname) => {
    await sync({ nicknames: new Map([[FRIEND, nickname]]), friends: [andy] })
    expect(storedName(FRIEND)).toBe('Andy')
  })

  it.each([[false], [true]])('names the new chat of a contact who is not a friend (own message: %s)', async (isSelf) => {
    await sync({ nicknames: nicknamed(OTHER), events: [message(OTHER, isSelf)] })
    expect(storedName(OTHER)).toBe('Thái Ng (An)')
  })

  it('renames the existing chat of a contact who is not a friend, without creating empty chats', async () => {
    seed(OTHER, 'Own Name')
    await sync({ nicknames: new Map([[OTHER, 'Thái Ng (An)'], ['1000000000000000003', 'Nobody']]) })
    expect(getDb().prepare('SELECT name FROM chats').pluck().all()).toEqual(['Thái Ng (An)'])
  })

  it('re-indexes a renamed chat even when the connection then fails', async () => {
    const id = seed(FRIEND, 'Andy')
    await expect(sync({ nicknames: nicknamed(FRIEND), friends: [andy], failure: new Error('dropped') })).rejects.toThrow('dropped')
    expect(embed.reembed.mock.calls).toEqual([[[id]]])
  })
})

describe('fetchNicknames', () => {
  const items = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ userId: `u${from + i}`, alias: `n${from + i}` }))

  it('reads page after page until a page is not full', async () => {
    const getAliasList = vi.fn(async (_count?: number, page = 1) => ({ items: page === 1 ? items(100) : items(3, 100) }))
    expect((await fetchNicknames({ getAliasList }))?.size).toBe(103)
    expect(getAliasList.mock.calls).toEqual([[100, 1], [100, 2]])
  })

  it.each([[null], [{}], [{ userId: 'u1' }], [{ userId: 'u2', alias: 5 }], [{ userId: 3, alias: 'x' }]])(
    'returns null when an entry is unreadable (%j), so that its chat keeps its nickname',
    async (entry) => {
      const items = [{ userId: 'u3', alias: 'ok' }, entry]
      expect(await fetchNicknames({ getAliasList: async () => ({ items }) })).toBeNull()
    },
  )

  it('stops at the first repeated page when Zalo ignores the page number', async () => {
    const getAliasList = vi.fn(async () => ({ items: items(100) }))
    expect(await fetchNicknames({ getAliasList })).toBeNull()
    expect(getAliasList).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['the request fails', async () => { throw new Error('failed for contact 1000000000000000001') }],
    ['the answer has no list', async () => ({})],
    ['the answer is empty', async () => null],
    ['a later page fails', async (_c?: number, page = 1) => { if (page > 1) throw new Error('x'); return { items: items(100) } }],
  ])('returns null, not an empty or partial list, when %s', async (_label, getAliasList) => {
    expect(await fetchNicknames({ getAliasList })).toBeNull()
    expect(errors).toEqual(['[zalo] Could not read the nickname list; chats keep their current names.'])
  })
})
