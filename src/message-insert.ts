/**
 * Stores a message with the archive's existing semantics, reports whether it was
 * new, and appends exactly one event for a new message in the same transaction
 * (transactional outbox). Any error rolls back both and propagates unchanged.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Message } from './db'
import type { EventOrigin, InsertResult } from './event-types'
import { appendEvent } from './event-store'
import { currentOrigin, recordInsert } from './ingest-context'

function messageParams(msg: Message): Record<string, unknown> {
  return {
    external_id: msg.external_id,
    chat_id: msg.chat_id,
    sender_id: msg.sender_id,
    sender_name: msg.sender_name,
    text: msg.text,
    type: msg.type,
    timestamp: msg.timestamp,
    is_sender: msg.is_sender,
    reply_to_external_id: msg.reply_to_external_id,
    platform: msg.platform,
    media_file_path: msg.media_file_path ?? null,
    media_url: msg.media_url ?? null,
    media_width: msg.media_width ?? null,
    media_height: msg.media_height ?? null,
    ocr_text: msg.ocr_text ?? null,
  }
}

const INSERT_SQL = `
  INSERT INTO messages
    (external_id, chat_id, sender_id, sender_name, text, type, timestamp,
     is_sender, reply_to_external_id, platform,
     media_file_path, media_url, media_width, media_height, ocr_text)
  VALUES
    (@external_id, @chat_id, @sender_id, @sender_name, @text, @type, @timestamp,
     @is_sender, @reply_to_external_id, @platform,
     @media_file_path, @media_url, @media_width, @media_height, @ocr_text)
  ON CONFLICT(external_id, chat_id) DO NOTHING
  RETURNING id`

/** Same conflict rule as before: an existing row only ever gains is_sender = 1. */
const UPGRADE_SENDER_SQL = `
  UPDATE messages SET is_sender = 1
  WHERE external_id = ? AND chat_id = ? AND is_sender = 0
  RETURNING id`

const SELECT_ID_SQL = 'SELECT id FROM messages WHERE external_id = ? AND chat_id = ?'

export function insertMessageWithEvent(database: Database.Database, msg: Message): InsertResult {
  let origin: EventOrigin = 'backfill'
  const result = database.transaction((): InsertResult => {
    const inserted = database.prepare(INSERT_SQL).get(messageParams(msg)) as { id: number } | undefined
    if (inserted !== undefined) {
      origin = currentOrigin()
      const eventId = appendEvent(database, {
        messageId: inserted.id,
        chatId: msg.chat_id,
        platform: msg.platform,
        messageTimestamp: msg.timestamp,
        origin,
        now: Math.floor(Date.now() / 1000),
      })
      return { outcome: 'inserted', messageId: inserted.id, eventId }
    }
    if (msg.is_sender === 1) {
      const upgraded = database.prepare(UPGRADE_SENDER_SQL).get(msg.external_id, msg.chat_id) as { id: number } | undefined
      if (upgraded !== undefined) return { outcome: 'updated', messageId: upgraded.id, eventId: null }
    }
    const existing = database.prepare(SELECT_ID_SQL).get(msg.external_id, msg.chat_id) as { id: number }
    return { outcome: 'unchanged', messageId: existing.id, eventId: null }
  })()
  // Inside a caller's own transaction this commit is only a savepoint: if the caller
  // rolls back, the stats (and so the wake-up signal) may count an event that never
  // committed. The signal is only a hint and reads are authoritative, so this is safe.
  recordInsert(result, origin)
  return result
}
