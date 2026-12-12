import { upsertChat, insertMessage, type Message, type InsertResult } from '../../src/db'
import type { Platform } from '../../src/platforms/types'

export const T = 1_700_000_000

/** Creates (or finds) a chat and returns its archive id. */
export function chat(platform: Platform = 'discord', account = 'default', externalId = 'c1'): number {
  return upsertChat({ external_id: externalId, account, name: `chat ${externalId}`, type: 'group', username: null, platform })
}

export function msg(chatId: number, externalId: string, overrides: Partial<Message> = {}): Message {
  return {
    external_id: externalId,
    chat_id: chatId,
    sender_id: 'u1',
    sender_name: 'User One',
    text: `text ${externalId}`,
    type: 'text',
    timestamp: T,
    is_sender: 0,
    reply_to_external_id: null,
    platform: 'discord',
    ...overrides,
  }
}

export function store(chatId: number, externalId: string, overrides: Partial<Message> = {}): InsertResult {
  return insertMessage(msg(chatId, externalId, overrides))
}
