/**
 * The name step inside a capture run: resolution, re-indexing and reporting.
 * Simulated client and mocked embedder; zca-js and the model are never loaded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

vi.mock('../src/embeddings', () => ({ embed: vi.fn(), embedOne: vi.fn() }))
// Real database layer, with the uid-named query wrapped so a test can make it fail.
vi.mock('../src/db', async (importActual) => {
  const actual = await importActual<typeof import('../src/db')>()
  return { ...actual, listChatsNamedByExternalId: vi.fn(actual.listChatsNamedByExternalId) }
})

import { initDb, getDb, upsertChat, getChatName, listChatsNamedByExternalId } from '../src/db'
import { upsertChatVector, upsertEmbeddingMeta } from '../src/vec-db'
import { embedOne } from '../src/embeddings'
import { mapChat, runBackfillImpl, runIncrementalImpl } from '../src/platforms/zalo/sync'
import type { ZaloClient, ZaloThread } from '../src/platforms/zalo/client'
import type { ZaloUserProfile } from '../src/platforms/zalo/user-info'

const UID_A = '1000000000000000001'
const UID_B = '1000000000000000002'
const NAMES: Record<string, string> = { [UID_A]: 'Khánh An', [UID_B]: 'Minh Chau' }

const profile = (uid: string): ZaloUserProfile => ({ uid, displayName: NAMES[uid] ?? null, zaloName: null })

function makeClient(known: string[], friends: ZaloThread[] = []) {
  return {
    getFriends: async () => friends,
    getNicknames: async () => new Map(),
    lookupProfiles: vi.fn(async (uids: readonly string[]) => uids.filter((u) => known.includes(u)).map(profile)),
    onMessage: () => {},
    start: () => {},
    stop: async () => {},
  } satisfies ZaloClient
}

const seed = (uid: string) => upsertChat(mapChat({ threadId: uid, name: uid }, 'default'))
const storedName = (uid: string) => getChatName('zalo', 'default', uid)
const noPause = { sleep: async () => {} }
const incremental = (client: ZaloClient) => runIncrementalImpl(client, new Date(), 'default', 0, noPause)

let logs: string[]
const nameLines = () => logs.filter((l) => l.includes('Chat names:'))

beforeEach(() => {
  initDb(':memory:')
  logs = []
  const record = (...args: unknown[]) => { logs.push(args.join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
  vi.mocked(embedOne).mockReset().mockResolvedValue(new Float32Array(384).fill(0.5))
})
afterEach(() => { vi.restoreAllMocks() })

describe('name resolution inside a sync', () => {
  it('renames a uid-named chat that received no message and logs the counts', async () => {
    seed(UID_A)
    seed(UID_B)
    const sleep = vi.fn(async () => {})

    await runIncrementalImpl(makeClient([UID_A]), new Date(), 'default', 0, { batchSize: 1, sleep })

    expect(storedName(UID_A)).toBe('Khánh An')
    expect(storedName(UID_B)).toBe(UID_B)
    expect(sleep).toHaveBeenCalledTimes(1)
    expect(nameLines()).toEqual(['[zalo] Chat names: 1 renamed, 1 still named by uid.'])
    expect(logs.join('\n')).not.toMatch(/Khánh|1000000000000000/)
  })

  it('runs during a full sync too', async () => {
    seed(UID_A)
    await runBackfillImpl(makeClient([UID_A]), 'default', 0, noPause)
    expect(storedName(UID_A)).toBe('Khánh An')
  })

  it('counts a chat named by capture without looking it up', async () => {
    seed(UID_A)
    seed(UID_B)
    const client = makeClient([UID_B], [{ threadId: UID_A, name: 'Friend Name' }])

    await incremental(client)

    expect(client.lookupProfiles.mock.calls).toEqual([[[UID_B]]])
    expect(nameLines()).toEqual(['[zalo] Chat names: 2 renamed, 0 still named by uid.'])
  })

  it('does not count chats as named by capture when the check after capture fails', async () => {
    seed(UID_A)
    const query = vi.mocked(listChatsNamedByExternalId)
    const real = query.getMockImplementation()!
    // First call notes the chats before capture, the second is the check after it.
    query.mockImplementationOnce(real).mockImplementationOnce(() => { throw new Error('database is locked') })

    await incremental(makeClient([]))

    expect(nameLines()).toEqual(['[zalo] Chat names: 0 renamed, 1 still named by uid.'])
  })

  it('completes the sync when every lookup fails', async () => {
    seed(UID_A)
    const client = makeClient([])
    client.lookupProfiles.mockRejectedValue(new Error('offline'))

    await expect(incremental(client)).resolves.toBeUndefined()

    expect(storedName(UID_A)).toBe(UID_A)
    expect(nameLines()).toEqual(['[zalo] Chat names: 0 renamed, 1 still named by uid (1 of 1 lookups failed).'])
  })

  it('logs no name report when no chat is uid-named', async () => {
    await incremental(makeClient([]))
    expect(nameLines()).toEqual([])
  })
})

describe('search index after a rename', () => {
  it('re-embeds chats renamed by capture and by lookup', async () => {
    for (const id of [seed(UID_A), seed(UID_B)]) upsertChatVector(id, new Float32Array(384).fill(0.25))
    upsertEmbeddingMeta('chats', 1)

    await incremental(makeClient([UID_B], [{ threadId: UID_A, name: 'Friend Name' }]))

    expect(vi.mocked(embedOne).mock.calls).toEqual([['Friend Name'], ['Minh Chau']])
  })

  it('keeps the new name, logs the chat id and completes when embedding fails', async () => {
    const id = seed(UID_A)
    upsertEmbeddingMeta('chats', 1)
    vi.mocked(embedOne).mockRejectedValue(new Error('embedder broke'))

    await expect(incremental(makeClient([UID_A]))).resolves.toBeUndefined()

    expect(storedName(UID_A)).toBe('Khánh An')
    expect(logs).toContain(`[zalo] Search index update failed for chat ${id}`)
    expect(nameLines()).toEqual(['[zalo] Chat names: 1 renamed, 0 still named by uid.'])
  })

  it('does not embed when the chat index is not enabled', async () => {
    seed(UID_A)
    await incremental(makeClient([UID_A]))
    expect(embedOne).not.toHaveBeenCalled()
    expect(getDb().prepare('SELECT COUNT(*) FROM vec_chats').pluck().get()).toBe(0)
  })
})
