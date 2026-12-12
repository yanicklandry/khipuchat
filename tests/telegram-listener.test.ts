import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { TelegramClient } from 'telegram'

vi.mock('../src/platforms/telegram/image-sync', () => ({
  processImageMessages: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('../src/index-embeddings', () => ({
  embedNewMessages: vi.fn().mockResolvedValue(undefined),
  embedNewChats: vi.fn().mockResolvedValue(undefined),
  rebuildEmbeddings: vi.fn().mockResolvedValue(undefined),
}))

import { startListener } from '../src/platforms/telegram/sync'
import { initDb, getDb, upsertChat } from '../src/db'

type Handler = (event: { message: unknown }) => Promise<void>

function captureHandler(): Handler {
  let captured: Handler | null = null
  const client = { addEventHandler: vi.fn((fn: Handler) => { captured = fn }) }
  startListener(client as unknown as TelegramClient)
  if (captured === null) throw new Error('no handler registered')
  return captured
}

const textMessage = (id: number) => ({
  className: 'Message', id, message: `live ${id}`, date: 1_700_000_100,
  peerId: { className: 'PeerUser', userId: 1n }, fromId: { className: 'PeerUser', userId: 999n }, out: false,
})

beforeEach(() => {
  initDb(':memory:')
  upsertChat({ external_id: '1', account: 'default', name: 'Tony', type: 'user', username: null, platform: 'telegram' })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('telegram standalone listener', () => {
  it('stores a received message with exactly one live event', async () => {
    const handler = captureHandler()
    await handler({ message: textMessage(42) })
    const events = getDb().prepare('SELECT origin, chat_id, platform FROM message_events').all()
    expect(events).toEqual([{ origin: 'live', chat_id: 1, platform: 'telegram' }])
  })

  it('records no second event when the same message arrives twice', async () => {
    const handler = captureHandler()
    await handler({ message: textMessage(43) })
    await handler({ message: textMessage(43) })
    expect(getDb().prepare('SELECT COUNT(*) FROM message_events').pluck().get()).toBe(1)
  })

  it('still rejects when storing fails, as before', async () => {
    const handler = captureHandler()
    getDb().exec('DROP TABLE message_events')
    await expect(handler({ message: textMessage(44) })).rejects.toThrow(/message_events/)
  })
})
