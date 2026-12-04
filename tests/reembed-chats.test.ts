import { describe, it, expect, vi, beforeEach } from 'vitest'

// The local embedder is mocked: no model is ever loaded or downloaded.
vi.mock('../src/embeddings', () => ({
  embed: vi.fn(),
  embedOne: vi.fn(),
}))

import { initDb, getDb } from '../src/db'
import { upsertChatVector } from '../src/vec-db'
import { embedOne } from '../src/embeddings'
import { embedNewChats, reembedChats } from '../src/index-embeddings'

const mockEmbedOne = vi.mocked(embedOne)

const vec = (value: number): Float32Array => new Float32Array(384).fill(value)

/** First component of the stored chat vector, or undefined when none is stored. */
function storedValue(chatId: number): number | undefined {
  const blob = getDb()
    .prepare('SELECT embedding FROM vec_chats WHERE rowid = ?')
    .pluck()
    .get(BigInt(chatId)) as Buffer | undefined
  return blob?.readFloatLE(0)
}

function seedChat(id: number, name: string): void {
  getDb()
    .prepare(`INSERT INTO chats(id, name, type, platform) VALUES (?, ?, 'private', 'zalo')`)
    .run(id, name)
}

function seedMessage(chatId: number, externalId: string, text: string, timestamp: number): void {
  getDb()
    .prepare(`
      INSERT INTO messages(external_id, chat_id, sender_name, text, type, timestamp, is_sender, platform)
      VALUES (?, ?, 'x', ?, 'text', ?, 0, 'zalo')
    `)
    .run(externalId, chatId, text, timestamp)
}

describe('reembedChats', () => {
  beforeEach(() => {
    initDb(':memory:')
    mockEmbedOne.mockReset()
    mockEmbedOne.mockResolvedValue(vec(0.5))
  })

  it('replaces an existing vector using the current name and recent snippets', async () => {
    seedChat(1, '1234567890')
    seedMessage(1, 'm1', 'older', 1000)
    seedMessage(1, 'm2', 'newer', 2000)
    upsertChatVector(1, vec(0.25))
    getDb().prepare('UPDATE chats SET name = ? WHERE id = ?').run('Lan Nguyen', 1)

    const result = await reembedChats([1])

    expect(result).toEqual({ reembedded: 1, failed: [] })
    expect(mockEmbedOne.mock.calls).toEqual([['Lan Nguyen. newer. older']])
    expect(storedValue(1)).toBeCloseTo(0.5)
  })

  it('writes a vector for a chat that has none', async () => {
    seedChat(1, 'Minh')

    const result = await reembedChats([1])

    expect(result).toEqual({ reembedded: 1, failed: [] })
    expect(storedValue(1)).toBeCloseTo(0.5)
  })

  it('builds the same input as new chat indexing', async () => {
    seedChat(1, 'Minh')
    seedMessage(1, 'm1', 'xin chao', 1000)

    await embedNewChats([1])
    await reembedChats([1])

    expect(mockEmbedOne).toHaveBeenCalledTimes(2)
    expect(mockEmbedOne.mock.calls[1]).toEqual(mockEmbedOne.mock.calls[0])
  })

  it('keeps the previous vector of a failing chat, reports it and continues', async () => {
    seedChat(1, 'Anh')
    seedChat(2, 'Binh')
    seedChat(3, 'Chi')
    for (const id of [1, 2, 3]) upsertChatVector(id, vec(0.25))
    mockEmbedOne.mockImplementation(async input => {
      if (input === 'Binh') throw new Error('embedder broke')
      return vec(0.5)
    })

    const result = await reembedChats([1, 2, 3])

    expect(result).toEqual({ reembedded: 2, failed: [2] })
    expect(storedValue(1)).toBeCloseTo(0.5)
    expect(storedValue(2)).toBeCloseTo(0.25)
    expect(storedValue(3)).toBeCloseTo(0.5)
  })

  it('keeps the previous vector when storing the new one fails', async () => {
    seedChat(1, 'Anh')
    upsertChatVector(1, vec(0.25))
    mockEmbedOne.mockResolvedValue(new Float32Array(3))

    const result = await reembedChats([1])

    expect(result).toEqual({ reembedded: 0, failed: [1] })
    expect(storedValue(1)).toBeCloseTo(0.25)
  })

  it('touches only the given chats', async () => {
    seedChat(1, 'Anh')
    seedChat(2, 'Binh')
    upsertChatVector(2, vec(0.25))

    const result = await reembedChats([1])

    expect(result).toEqual({ reembedded: 1, failed: [] })
    expect(mockEmbedOne.mock.calls).toEqual([['Anh']])
    expect(storedValue(2)).toBeCloseTo(0.25)
  })

  it('does nothing for no ids or an unknown id', async () => {
    expect(await reembedChats([])).toEqual({ reembedded: 0, failed: [] })
    expect(await reembedChats([99])).toEqual({ reembedded: 0, failed: [] })
    expect(mockEmbedOne).not.toHaveBeenCalled()
  })
})
