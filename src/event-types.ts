/**
 * Shared contracts of the durable "new message" event stream (message-events spec).
 * Every time value is unix seconds (decision D8).
 */
import type { Platform } from './platforms/types'

export type EventOrigin = 'live' | 'backfill'
export type InsertOutcome = 'inserted' | 'updated' | 'unchanged'

export interface InsertResult {
  outcome: InsertOutcome
  /** messages.id of the stored or existing row */
  messageId: number
  /** message_events.id when outcome === 'inserted', else null */
  eventId: number | null
}

/** One row of message_events, exactly as returned to consumers. All times are unix seconds. */
export interface MessageEvent {
  /** strictly increasing, never reused */
  id: number
  /** messages.id; resolve with getMessageById */
  message_id: number
  /** from the chat row (falls back to the message's platform) */
  platform: Platform
  /** from the chat row (falls back to 'default') */
  account: string
  chat_id: number
  /** copy of messages.timestamp */
  message_timestamp: number
  origin: EventOrigin
  /** when the event was recorded */
  created_at: number
}

export interface ReadEventsOptions {
  /** rows examined; default 100, clamped to 1..1000 */
  limit?: number
  /** default false */
  includeBackfill?: boolean
}

export interface EventBatch {
  /** ascending id, filtered by origin option */
  events: MessageEvent[]
  /** id of the last examined row (including skipped backfill), null when none examined */
  ackId: number | null
}

export interface RegisterConsumerOptions {
  /** default 'now' */
  startFrom?: 'now' | 'beginning'
}

export interface ConsumerStatus {
  consumer: string
  last_event_id: number
  /** retained live events with id > last_event_id */
  pending_live: number
  /** last ack (or registration) time */
  updated_at: number
}

export interface EventsRecordedSignal {
  platform: Platform
  account: string
  live: number
  backfill: number
  maxEventId: number
}

export interface IngestStats {
  inserted: number
  updated: number
  unchanged: number
  liveEvents: number
  backfillEvents: number
  maxEventId: number | null
}

export type IngestOutcome<T> =
  | { ok: true; result: T; stats: IngestStats }
  | { ok: false; error: unknown; stats: IngestStats }

export type EventBusErrorCode = 'invalid_consumer_name' | 'unknown_consumer' | 'invalid_ack' | 'ack_out_of_range'

export class EventBusError extends Error {
  constructor(readonly code: EventBusErrorCode, message: string) {
    super(message)
    this.name = 'EventBusError'
  }
}

/** Lowercase kebab case, 1 to 64 characters, starting with a letter (e.g. `triage-agent`). */
export const CONSUMER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
