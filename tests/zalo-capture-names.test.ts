/**
 * Chat names written by live capture: a real name is never replaced by a uid or
 * by the logged-in user's name. Simulated client only; zca-js is never loaded.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb, upsertChat, getChatName } from '../src/db'
import { mapChat, runBackfillImpl, runIncrementalImpl } from '../src/platforms/zalo/sync'
import {
  ZaloThreadType,
  type ZaloClient,
  type ZaloThread,
  type ZaloMessage,
} from '../src/platforms/zalo/client'

const UID = '1000000000000000001'

function makeClient(friends: ZaloThread[] = [], events: ZaloMessage[] = []): ZaloClient {
  let handler: ((m: ZaloMessage) => void) | null = null
  return {
    getFriends: async () => friends,
    getNicknames: async () => new Map(),
    lookupProfiles: async () => [],
    onMessage(h) { handler = h },
    start() { for (const e of events) handler?.(e) },
    stop: async () => {},
  }
}

function incoming(o: Partial<ZaloMessage> = {}): ZaloMessage {
  return {
    msgId: 'm-1',
    threadId: UID,
    threadType: ZaloThreadType.User,
    isSelf: false,
    senderId: UID,
    senderName: 'Linh',
    content: 'Hello',
    ts: 1_700_000_000_000,
    ...o,
  }
}

const outgoing = (o: Partial<ZaloMessage> = {}): ZaloMessage =>
  incoming({ isSelf: true, senderId: 'me', senderName: 'Me', ...o })

function seed(name: string, account = 'default'): void {
  upsertChat(mapChat({ threadId: UID, name }, account))
}

const storedName = (account = 'default') => getChatName('zalo', account, UID)

beforeEach(() => {
  initDb(':memory:')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})
afterEach(() => { vi.restoreAllMocks() })

describe('friend seeding names', () => {
  it.each([UID, '', '   '])('keeps a stored real name when the friend entry is named %j', async (name) => {
    seed('Khánh An')
    await runBackfillImpl(makeClient([{ threadId: UID, name }]), 'default', 0)
    expect(storedName()).toBe('Khánh An')
  })

  it('keeps the stored real name of the synced account during an incremental run', async () => {
    seed('Work Linh', 'work')
    seed('Home Linh')
    await runIncrementalImpl(makeClient([{ threadId: UID, name: UID }]), new Date(0), 'work', 0)
    expect(storedName('work')).toBe('Work Linh')
    expect(storedName()).toBe('Home Linh')
  })

  it('uses the uid as placeholder for a new contact without a real name', async () => {
    await runBackfillImpl(makeClient([{ threadId: UID, name: '   ' }]), 'default', 0)
    expect(storedName()).toBe(UID)
  })

  it('takes a real friend name over the stored one', async () => {
    seed('Old Name')
    await runBackfillImpl(makeClient([{ threadId: UID, name: 'New Name' }]), 'default', 0)
    expect(storedName()).toBe('New Name')
  })
})

describe('first message of an unseen thread', () => {
  it('creates the chat under the uid when the message is outgoing', async () => {
    await runBackfillImpl(makeClient([], [outgoing()]), 'default', 0)
    expect(storedName()).toBe(UID)
  })

  it('keeps a stored real name when the message is outgoing', async () => {
    seed('Khánh An')
    await runBackfillImpl(makeClient([], [outgoing()]), 'default', 0)
    expect(storedName()).toBe('Khánh An')
  })

  it('names a new chat from an incoming sender name', async () => {
    await runBackfillImpl(makeClient([], [incoming()]), 'default', 0)
    expect(storedName()).toBe('Linh')
  })

  it.each([null, UID, '  '])('keeps a stored real name when the incoming sender name is %j', async (senderName) => {
    seed('Khánh An')
    await runBackfillImpl(makeClient([], [incoming({ senderName })]), 'default', 0)
    expect(storedName()).toBe('Khánh An')
  })

  it('creates the chat under the uid when an incoming message has no sender name', async () => {
    await runBackfillImpl(makeClient([], [incoming({ senderName: null })]), 'default', 0)
    expect(storedName()).toBe(UID)
  })
})
