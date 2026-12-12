/**
 * Every data statement (DML) on message_events and consumer_cursors. Table creation
 * lives in event-schema.ts. Each function takes the database handle first (no
 * singleton). Not imported by adapters and not re-exported from db.ts (Req 2.7).
 * Every `now`, `cutoff`, `created_at`, and `updated_at` is unix seconds.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Platform } from './platforms/types'
import type { ConsumerStatus, EventOrigin, MessageEvent } from './event-types'

export interface AppendEventInput {
  messageId: number
  chatId: number
  platform: Platform
  messageTimestamp: number
  origin: EventOrigin
  now: number
}

/** Appends one event; platform and account come from the chat row, so a missing chat never fails. */
export function appendEvent(database: Database.Database, input: AppendEventInput): number {
  const row = database.prepare(`
    INSERT INTO message_events (message_id, platform, account, chat_id, message_timestamp, origin, created_at)
    VALUES (
      @messageId,
      COALESCE((SELECT platform FROM chats WHERE id = @chatId), @platform),
      COALESCE((SELECT account FROM chats WHERE id = @chatId), 'default'),
      @chatId, @messageTimestamp, @origin, @now
    )
    RETURNING id
  `).get(input) as { id: number }
  return row.id
}

export function selectEventsAfter(database: Database.Database, afterId: number, limit: number): MessageEvent[] {
  return database.prepare(`
    SELECT id, message_id, platform, account, chat_id, message_timestamp, origin, created_at
    FROM message_events WHERE id > ? ORDER BY id ASC LIMIT ?
  `).all(afterId, limit) as MessageEvent[]
}

/** The highest event id ever assigned (survives pruning), or 0. */
export function highestAssignedId(database: Database.Database): number {
  const seq = database.prepare(
    "SELECT seq FROM sqlite_sequence WHERE name = 'message_events'",
  ).pluck().get() as number | undefined
  return seq ?? 0
}

export function getCursor(database: Database.Database, consumer: string): number | null {
  const id = database.prepare(
    'SELECT last_event_id FROM consumer_cursors WHERE consumer = ?',
  ).pluck().get(consumer) as number | undefined
  return id ?? null
}

export function insertCursorIfAbsent(database: Database.Database, consumer: string, startId: number, now: number): void {
  database.prepare(`
    INSERT INTO consumer_cursors (consumer, last_event_id, created_at, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(consumer) DO NOTHING
  `).run(consumer, startId, now, now)
}

/** Moves the position forward only (never back); returns the stored position. */
export function advanceCursor(database: Database.Database, consumer: string, id: number, now: number): number {
  const row = database.prepare(`
    UPDATE consumer_cursors SET last_event_id = MAX(last_event_id, @id), updated_at = @now
    WHERE consumer = @consumer RETURNING last_event_id
  `).get({ consumer, id, now }) as { last_event_id: number } | undefined
  if (row === undefined) throw new Error(`consumer "${consumer}" has no position`)
  return row.last_event_id
}

export function deleteCursor(database: Database.Database, consumer: string): boolean {
  return database.prepare('DELETE FROM consumer_cursors WHERE consumer = ?').run(consumer).changes > 0
}

export function listConsumerStatus(database: Database.Database): ConsumerStatus[] {
  return database.prepare(`
    SELECT c.consumer, c.last_event_id, c.updated_at,
      (SELECT COUNT(*) FROM message_events e WHERE e.id > c.last_event_id AND e.origin = 'live') AS pending_live
    FROM consumer_cursors c ORDER BY c.consumer
  `).all() as ConsumerStatus[]
}

/** Deletes events older than `cutoff` that every registered consumer has passed; returns the count. */
export function deleteEligibleEvents(database: Database.Database, cutoff: number): number {
  return database.prepare(`
    DELETE FROM message_events
    WHERE created_at < ?
      AND id <= COALESCE((SELECT MIN(last_event_id) FROM consumer_cursors), 9223372036854775807)
  `).run(cutoff).changes
}
