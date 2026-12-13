// Typed archive reads for the judgment context (Req 5.1 to 5.3). Read-only.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { MessageRow } from '../db'
import type { ChatInfo } from './types'

/** A stored message by its archive id, or null. */
export function getMessage(database: Database.Database, id: number): MessageRow | null {
  const row = database.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined
  return row ?? null
}

export function getChatInfo(database: Database.Database, chatId: number): ChatInfo | null {
  const row = database.prepare(
    'SELECT id, external_id, name, type, platform, account FROM chats WHERE id = ?',
  ).get(chatId) as ChatInfo | undefined
  return row ?? null
}

/** The newest `limit` messages of the chat strictly before `before`, returned oldest first. */
export function getRecentMessages(
  database: Database.Database, chatId: number, before: { readonly timestamp: number; readonly id: number }, limit: number,
): MessageRow[] {
  if (limit <= 0) return []
  const rows = database.prepare(`
    SELECT * FROM messages
    WHERE chat_id = @chat AND (timestamp < @ts OR (timestamp = @ts AND id < @id))
    ORDER BY timestamp DESC, id DESC LIMIT @limit`).all({ chat: chatId, ts: before.timestamp, id: before.id, limit }) as MessageRow[]
  return rows.reverse()
}

/** The stored message this one replies to (same chat), or null. */
export function getParentMessage(database: Database.Database, message: MessageRow): MessageRow | null {
  if (message.reply_to_external_id === null || message.reply_to_external_id === '') return null
  const row = database.prepare(
    'SELECT * FROM messages WHERE chat_id = ? AND external_id = ? LIMIT 1',
  ).get(message.chat_id, message.reply_to_external_id) as MessageRow | undefined
  return row ?? null
}
