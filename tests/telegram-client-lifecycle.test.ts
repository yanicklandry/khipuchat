import { describe, it, expect, vi } from 'vitest'
import type { TelegramClient } from 'telegram'

vi.mock('../src/platforms/telegram/image-sync', () => ({ processImageMessages: vi.fn() }))

import { createTelegramAdapter, withTelegramClient } from '../src/platforms/telegram/sync'

function fakeClient(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    getDialogs: vi.fn().mockResolvedValue([]),
    getMessages: vi.fn().mockResolvedValue([]),
    ...overrides,
  }
}

const creds = { name: 'default', fields: { TELEGRAM_SESSION_STRING: 's', TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'h' } }
const db = {} as never

describe('Telegram client lifecycle', () => {
  it('destroys the client after a sync, so the GramJS update loop stops', async () => {
    const client = fakeClient({ getDialogs: vi.fn().mockRejectedValue(new Error('stop early')) })
    const adapter = createTelegramAdapter('default', creds, () => client as unknown as TelegramClient)
    await expect(adapter.syncIncremental!(db, new Date(0))).rejects.toThrow('stop early')
    expect(client.connect).toHaveBeenCalledTimes(1)
    expect(client.destroy).toHaveBeenCalledTimes(1)
  })

  it('destroys the client after a backfill that fails', async () => {
    const client = fakeClient({ getDialogs: vi.fn().mockRejectedValue(new Error('boom')) })
    const adapter = createTelegramAdapter('default', creds, () => client as unknown as TelegramClient)
    await expect(adapter.runBackfill!(db)).rejects.toThrow('boom')
    expect(client.destroy).toHaveBeenCalledTimes(1)
  })

  it('passes the account credentials to the client factory', async () => {
    const make = vi.fn(() => fakeClient({ getDialogs: vi.fn().mockRejectedValue(new Error('x')) }) as unknown as TelegramClient)
    await createTelegramAdapter('work', { name: 'work', fields: { TELEGRAM_SESSION_STRING: 'sess', TELEGRAM_API_ID: '42', TELEGRAM_API_HASH: 'hash' } }, make)
      .syncIncremental!(db, new Date(0)).catch(() => {})
    expect(make).toHaveBeenCalledWith('sess', 42, 'hash')
  })

  it('adds the unhandledRejection guard once, not once per sync cycle', async () => {
    const before = process.listenerCount('unhandledRejection')
    for (let i = 0; i < 5; i++) {
      await withTelegramClient(fakeClient() as unknown as TelegramClient, async () => undefined)
    }
    expect(process.listenerCount('unhandledRejection') - before).toBeLessThanOrEqual(1)
  })

  it('returns the callback result and destroys the client', async () => {
    const client = fakeClient()
    await expect(withTelegramClient(client as unknown as TelegramClient, async () => 7)).resolves.toBe(7)
    expect(client.destroy).toHaveBeenCalledTimes(1)
    expect(client.disconnect).not.toHaveBeenCalled()
  })
})
