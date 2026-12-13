// PUBLIC: the approval hand-off feed for action-runner (Req 9.3, 11.5, 11.6). Durable,
// ordered by approval id, per-consumer positions, at-least-once: same register, read, ack
// pattern and error codes as the triage verdict feed. Imports no channel, presence, triage
// runtime, or LLM module, so any process can read it.
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { CONSUMER_NAME_PATTERN } from '../event-types'
import type { JsonValue } from '../triage/types'
import type { CallbackVia } from './types'

export interface ApprovalRecord {
  /** strictly increasing */
  readonly approval_id: number
  readonly notification_id: number
  /** triage decision when the notification was a verdict */
  readonly decision_id: number | null
  /** set when the notification was a request */
  readonly request_origin: string | null
  readonly request_key: string | null
  readonly action_id: string
  readonly params: Readonly<Record<string, JsonValue>>
  /** unix seconds */
  readonly approved_at: number
  readonly approved_via: CallbackVia
}
export interface ApprovalBatch { readonly records: readonly ApprovalRecord[]; readonly ackId: number | null }
export interface ApprovalConsumerStatus { readonly consumer: string; readonly last_approval_id: number; readonly pending: number; readonly updated_at: number }
export type ApprovalFeedErrorCode = 'invalid_consumer_name' | 'unknown_consumer' | 'invalid_ack' | 'ack_out_of_range'

export class ApprovalFeedError extends Error {
  constructor(readonly code: ApprovalFeedErrorCode, message: string) {
    super(message)
    this.name = 'ApprovalFeedError'
  }
}

const nowSeconds = (): number => Math.floor(Date.now() / 1000)
const highest = (db: Database.Database): number => db.prepare('SELECT COALESCE(MAX(id), 0) FROM notify_approvals').pluck().get() as number

function validateName(name: string): void {
  if (typeof name !== 'string' || !CONSUMER_NAME_PATTERN.test(name)) {
    throw new ApprovalFeedError('invalid_consumer_name', `invalid approval consumer name ${JSON.stringify(name)}: use 1 to 64 lowercase letters, digits, or hyphens, starting with a letter`)
  }
}

function position(db: Database.Database, name: string): number | null {
  const v = db.prepare('SELECT last_approval_id FROM notify_approval_cursors WHERE consumer = ?').pluck().get(name) as number | undefined
  return v ?? null
}

function requirePosition(db: Database.Database, name: string): number {
  validateName(name)
  const pos = position(db, name)
  if (pos === null) throw new ApprovalFeedError('unknown_consumer', `approval consumer "${name}" is not registered`)
  return pos
}

/** Idempotent: an existing consumer keeps its position. 'now' (default) starts after the newest approval. */
export function registerApprovalConsumer(name: string, options: { readonly startFrom?: 'now' | 'beginning' } = {}, db: Database.Database = getDb()): number {
  validateName(name)
  const start = (options.startFrom ?? 'now') === 'beginning' ? 0 : highest(db)
  const now = nowSeconds()
  db.prepare(`INSERT INTO notify_approval_cursors (consumer, last_approval_id, created_at, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(consumer) DO NOTHING`).run(name, start, now, now)
  return position(db, name) as number
}

export function removeApprovalConsumer(name: string, db: Database.Database = getDb()): boolean {
  validateName(name)
  return db.prepare('DELETE FROM notify_approval_cursors WHERE consumer = ?').run(name).changes > 0
}

interface DbApproval {
  id: number; notification_id: number; decision_id: number | null; request_origin: string | null; request_key: string | null
  action_id: string; params_json: string; approved_at: number; approved_via: CallbackVia
}

/** Reads after the consumer's position; never writes. Default 100, clamped 1..1000. */
export function readApprovals(name: string, options: { readonly limit?: number } = {}, db: Database.Database = getDb()): ApprovalBatch {
  const pos = requirePosition(db, name)
  const raw = options.limit
  const limit = raw === undefined || !Number.isFinite(raw) ? 100 : Math.min(1000, Math.max(1, Math.floor(raw)))
  const rows = db.prepare('SELECT * FROM notify_approvals WHERE id > ? ORDER BY id LIMIT ?').all(pos, limit) as DbApproval[]
  const records = rows.map((r): ApprovalRecord => ({
    approval_id: r.id, notification_id: r.notification_id, decision_id: r.decision_id, request_origin: r.request_origin,
    request_key: r.request_key, action_id: r.action_id, params: JSON.parse(r.params_json) as Record<string, JsonValue>,
    approved_at: r.approved_at, approved_via: r.approved_via,
  }))
  return { records, ackId: records.length > 0 ? records[records.length - 1].approval_id : null }
}

/** Moves the position forward (never back). Returns the new position. */
export function ackApprovals(name: string, approvalId: number, db: Database.Database = getDb()): number {
  const pos = requirePosition(db, name)
  if (!Number.isInteger(approvalId) || approvalId < 0) {
    throw new ApprovalFeedError('invalid_ack', `approval consumer "${name}": ack id ${String(approvalId)} is not a non-negative integer`)
  }
  const top = highest(db)
  if (approvalId > top) throw new ApprovalFeedError('ack_out_of_range', `approval consumer "${name}": ack id ${approvalId} is beyond the newest approval id ${top}`)
  if (approvalId <= pos) return pos
  db.prepare('UPDATE notify_approval_cursors SET last_approval_id = ?, updated_at = ? WHERE consumer = ?').run(approvalId, nowSeconds(), name)
  return approvalId
}

export function getApprovalConsumerStatus(db: Database.Database = getDb()): readonly ApprovalConsumerStatus[] {
  return db.prepare(`SELECT c.consumer, c.last_approval_id, c.updated_at,
    (SELECT COUNT(*) FROM notify_approvals a WHERE a.id > c.last_approval_id) AS pending
    FROM notify_approval_cursors c ORDER BY c.consumer`).all() as ApprovalConsumerStatus[]
}

/** Internal to the redeemer; at most one per notification (unique index). */
export function insertApproval(db: Database.Database, input: Omit<ApprovalRecord, 'approval_id'>): number {
  return Number(db.prepare(`INSERT INTO notify_approvals (notification_id, decision_id, request_origin, request_key, action_id, params_json, approved_at, approved_via)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.notification_id, input.decision_id, input.request_origin, input.request_key,
    input.action_id, JSON.stringify(input.params), input.approved_at, input.approved_via).lastInsertRowid)
}
