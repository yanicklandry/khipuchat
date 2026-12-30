import { describe, it, expect, beforeEach } from 'vitest'
import {
  initDb,
  getDb,
  upsertChat,
  insertMessage,
  getChats,
  getMessages,
  getChatName,
  getStoredChat,
  listChatsNamedByExternalId,
  renameChat,
  type Chat,
} from '../src/db'

function seedChat(overrides: Partial<Chat> = {}): number {
  const externalId = overrides.external_id ?? '1001'
  return upsertChat({
    external_id: externalId,
    account: 'default',
    name: externalId,
    type: 'private',
    username: null,
    platform: 'zalo',
    ...overrides,
  })
}

function chatRow(id: number): Chat | undefined {
  return getChats().find(c => c.id === id)
}

beforeEach(() => {
  initDb(':memory:')
})

describe('getChatName', () => {
  it('returns the stored name of the chat', () => {
    seedChat({ external_id: '1001', name: 'Alice' })
    expect(getChatName('zalo', 'default', '1001')).toBe('Alice')
  })

  it('returns null when no chat matches', () => {
    seedChat({ external_id: '1001', name: 'Alice' })
    expect(getChatName('zalo', 'default', '9999')).toBeNull()
  })

  it('identifies the chat by platform, account and external id together', () => {
    seedChat({ name: 'Zalo default' })
    seedChat({ name: 'Zalo work', account: 'work' })
    seedChat({ name: 'Telegram default', platform: 'telegram' })

    expect(getChatName('zalo', 'default', '1001')).toBe('Zalo default')
    expect(getChatName('zalo', 'work', '1001')).toBe('Zalo work')
    expect(getChatName('telegram', 'default', '1001')).toBe('Telegram default')
    expect(getChatName('signal', 'default', '1001')).toBeNull()
  })
})

describe('getStoredChat', () => {
  it('returns the row number, name and type of the stored chat', () => {
    seedChat({ external_id: '1000', name: 'Bob' })
    const id = seedChat({ external_id: '1001', name: 'Reading group', type: 'group' })

    expect(getStoredChat('zalo', 'default', '1001')).toEqual({ id, name: 'Reading group', type: 'group' })
  })

  it('returns null for another account, another platform or an unknown external id', () => {
    seedChat({ external_id: '1001', name: 'Alice' })

    expect(getStoredChat('zalo', 'work', '1001')).toBeNull()
    expect(getStoredChat('telegram', 'default', '1001')).toBeNull()
    expect(getStoredChat('zalo', 'default', '9999')).toBeNull()
  })

  it('tells chats with the same external id apart by account', () => {
    const personal = seedChat({ name: 'Alice' })
    const work = seedChat({ name: 'Alice at work', account: 'work' })

    expect(getStoredChat('zalo', 'default', '1001')).toEqual({ id: personal, name: 'Alice', type: 'private' })
    expect(getStoredChat('zalo', 'work', '1001')).toEqual({ id: work, name: 'Alice at work', type: 'private' })
  })
})

describe('listChatsNamedByExternalId', () => {
  it('lists only chats of the platform, account and type named by their external id', () => {
    const wanted = seedChat({ external_id: '1001' })
    seedChat({ external_id: '1002', name: 'Alice' })
    seedChat({ external_id: '1003', account: 'work' })
    seedChat({ external_id: '1004', platform: 'telegram' })
    seedChat({ external_id: '1005', type: 'group' })
    // named by another chat's uid, not its own
    seedChat({ external_id: '1006', name: '1001' })

    expect(listChatsNamedByExternalId('zalo', 'default', 'private'))
      .toEqual([{ id: wanted, external_id: '1001' }])
  })

  it('requires the name to equal the external id exactly', () => {
    seedChat({ external_id: '1001', name: ' 1001 ' })
    expect(listChatsNamedByExternalId('zalo', 'default', 'private')).toEqual([])
  })

  it('returns chats ordered by id, not by external id or insertion of names', () => {
    const first = seedChat({ external_id: '3000' })
    const second = seedChat({ external_id: '1000' })
    const third = seedChat({ external_id: '2000' })

    expect(listChatsNamedByExternalId('zalo', 'default', 'private')).toEqual([
      { id: first, external_id: '3000' },
      { id: second, external_id: '1000' },
      { id: third, external_id: '2000' },
    ])
  })

  it('returns an empty list when nothing matches', () => {
    expect(listChatsNamedByExternalId('zalo', 'default', 'private')).toEqual([])
  })
})

describe('renameChat', () => {
  it('changes the name and nothing else on the chat and its messages', () => {
    const id = seedChat({ username: 'handle', last_synced_at: 1700000500, message_count: 7 })
    insertMessage({
      external_id: 'm1',
      chat_id: id,
      sender_id: '1001',
      sender_name: '1001',
      text: 'hello',
      type: 'text',
      timestamp: 1700000000,
      is_sender: 0,
      reply_to_external_id: null,
      platform: 'zalo',
    })
    const chatBefore = chatRow(id)
    const messagesBefore = getMessages(id, 10)

    renameChat(id, 'Alice')

    expect(chatRow(id)).toEqual({ ...chatBefore, name: 'Alice' })
    expect(getMessages(id, 10)).toEqual(messagesBefore)
    expect(getDb().prepare('SELECT COUNT(*) FROM chats').pluck().get()).toBe(1)
  })

  it('renames only the chat with the given id', () => {
    const target = seedChat()
    const sameUidOtherAccount = seedChat({ account: 'work' })

    renameChat(target, 'Alice')

    expect(chatRow(target)?.name).toBe('Alice')
    expect(chatRow(sameUidOtherAccount)?.name).toBe('1001')
  })

  it('makes the new name readable and drops the chat from the uid-named list', () => {
    const id = seedChat()

    renameChat(id, "O'Brien; DROP TABLE chats")

    expect(getChatName('zalo', 'default', '1001')).toBe("O'Brien; DROP TABLE chats")
    expect(listChatsNamedByExternalId('zalo', 'default', 'private')).toEqual([])
  })
})
