/**
 * The public consumer API of the event stream: the single module consumers import.
 * Delivery is at-least-once: read after your position, process idempotently per
 * event id, then ack. Reading never writes.
 *
 *   registerConsumer('triage-agent')
 *   const batch = readEvents('triage-agent', { limit: 100 })
 *   if (batch.ackId === null) await waitForEvents({ timeoutMs: 60_000 })
 *   else { for (const ev of batch.events) await handle(ev); ack('triage-agent', batch.ackId) }
 */
import { getDb } from './db'
import {
  CONSUMER_NAME_PATTERN, EventBusError,
  type ConsumerStatus, type EventBatch, type ReadEventsOptions, type RegisterConsumerOptions,
} from './event-types'
import {
  advanceCursor, deleteCursor, deleteEligibleEvents, getCursor, highestAssignedId,
  insertCursorIfAbsent, listConsumerStatus, selectEventsAfter,
} from './event-store'

export { subscribeEvents, notifyEventsRecorded, waitForEvents } from './event-signal'
export type { EventsListener, WaitForEventsOptions, WaitResult } from './event-signal'
export type {
  MessageEvent, EventBatch, EventOrigin, ReadEventsOptions, RegisterConsumerOptions,
  ConsumerStatus, EventsRecordedSignal,
} from './event-types'
export { EventBusError } from './event-types'

export const DEFAULT_RETENTION_DAYS = 7
const DEFAULT_READ_LIMIT = 100
const MAX_READ_LIMIT = 1000
const SECONDS_PER_DAY = 86_400

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

function validateName(name: string): void {
  if (typeof name !== 'string' || !CONSUMER_NAME_PATTERN.test(name)) {
    throw new EventBusError(
      'invalid_consumer_name',
      `invalid consumer name ${JSON.stringify(name)}: use 1 to 64 lowercase letters, digits, or hyphens, starting with a letter`,
    )
  }
}

function requireCursor(name: string): number {
  validateName(name)
  const position = getCursor(getDb(), name)
  if (position === null) throw new EventBusError('unknown_consumer', `consumer "${name}" is not registered`)
  return position
}

/** Idempotent: an existing consumer keeps its position. Returns the stored position. */
export function registerConsumer(name: string, options: RegisterConsumerOptions = {}): number {
  validateName(name)
  const database = getDb()
  const startId = (options.startFrom ?? 'now') === 'beginning' ? 0 : highestAssignedId(database)
  insertCursorIfAbsent(database, name, startId, nowSeconds())
  return getCursor(database, name) as number
}

/** Deletes the consumer's position so it no longer holds back retention. */
export function removeConsumer(name: string): boolean {
  validateName(name)
  return deleteCursor(getDb(), name)
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_READ_LIMIT
  return Math.min(MAX_READ_LIMIT, Math.max(1, Math.floor(limit)))
}

/** Events after the consumer's position; ackId covers every examined row, skipped backfill included. */
export function readEvents(name: string, options: ReadEventsOptions = {}): EventBatch {
  const position = requireCursor(name)
  const rows = selectEventsAfter(getDb(), position, clampLimit(options.limit))
  const ackId = rows.length > 0 ? rows[rows.length - 1].id : null
  const events = options.includeBackfill === true ? rows : rows.filter(ev => ev.origin === 'live')
  return { events, ackId }
}

/** Moves the position forward to eventId (never back). Returns the new position. */
export function ack(name: string, eventId: number): number {
  const position = requireCursor(name)
  if (!Number.isInteger(eventId) || eventId < 0) {
    throw new EventBusError('invalid_ack', `consumer "${name}": ack id ${String(eventId)} is not a non-negative integer`)
  }
  const database = getDb()
  const highest = highestAssignedId(database)
  if (eventId > highest) {
    throw new EventBusError('ack_out_of_range', `consumer "${name}": ack id ${eventId} is beyond the newest event id ${highest}`)
  }
  if (eventId <= position) return position
  return advanceCursor(database, name, eventId, nowSeconds())
}

export function getConsumerStatus(): ConsumerStatus[] {
  return listConsumerStatus(getDb())
}

/** Deletes events older than the retention period that every consumer has passed. */
export function pruneEvents(options: { retentionDays: number; now?: number }): number {
  const now = options.now ?? nowSeconds()
  return deleteEligibleEvents(getDb(), now - options.retentionDays * SECONDS_PER_DAY)
}

/** EVENT_RETENTION_DAYS: whole days >= 1; default 7, with a warning when present but invalid. */
export function resolveRetentionDays(raw: string | undefined): { days: number; warning: string | null } {
  if (raw === undefined || raw.trim() === '') return { days: DEFAULT_RETENTION_DAYS, warning: null }
  const value = raw.trim()
  if (/^\d+$/.test(value) && Number(value) >= 1 && Number.isSafeInteger(Number(value))) {
    return { days: Number(value), warning: null }
  }
  return {
    days: DEFAULT_RETENTION_DAYS,
    warning: `[events] EVENT_RETENTION_DAYS=${JSON.stringify(raw)} is not a whole number of days >= 1; using ${DEFAULT_RETENTION_DAYS}`,
  }
}
