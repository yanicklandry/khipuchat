/**
 * The hand-off feed of important event verdicts for notifier and action-runner
 * (Req 10.1 to 10.9): per-consumer cursors, ordered by decision id, at-least-once.
 *
 *   registerVerdictConsumer('notifier')
 *   const batch = readVerdicts('notifier', { limit: 100 })
 *   for (const record of batch.records) await deliver(record)
 *   if (batch.ackId !== null) ackVerdicts('notifier', batch.ackId)
 *
 * Import isolation (Req 10.9): only db.ts, event-types.ts and triage data modules, so
 * any process that opens the archive (the ingress callbacks) can import it.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb, type ChatType, type Platform } from '../db'
import { CONSUMER_NAME_PATTERN } from '../event-types'
import { rowToDecision, type DecisionRow } from './decision-rows'
import { highestDecisionId } from './decision-store'
import type { TriageVerdict } from './types'

export interface VerdictSource {
  readonly platform: Platform
  readonly account: string
  readonly chat_id: number
  readonly chat_name: string
  readonly chat_type: ChatType
  readonly sender_name: string | null
  /** unix seconds */
  readonly message_timestamp: number
  /** text (or OCR text) first 280 chars, single line */
  readonly excerpt: string
}

export interface VerdictRecord {
  readonly decision_id: number
  readonly event_id: number
  readonly message_id: number
  /** unix seconds */
  readonly created_at: number
  readonly rule_id: string | null
  readonly outcome: 'rule' | 'llm' | 'fallback'
  /** important === true always */
  readonly verdict: TriageVerdict
  /** null when the message row no longer exists */
  readonly source: VerdictSource | null
}

export interface VerdictBatch {
  /** ascending decision_id */
  readonly records: readonly VerdictRecord[]
  /** last examined decision id (including skipped rows), null when none examined */
  readonly ackId: number | null
}

export interface VerdictConsumerStatus {
  readonly consumer: string
  readonly last_decision_id: number
  readonly pending_important: number
  readonly updated_at: number
}

export type VerdictFeedErrorCode = 'invalid_consumer_name' | 'unknown_consumer' | 'invalid_ack' | 'ack_out_of_range'

export class VerdictFeedError extends Error {
  constructor(readonly code: VerdictFeedErrorCode, message: string) {
    super(message)
    this.name = 'VerdictFeedError'
  }
}

export const EXCERPT_MAX = 280
const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

function validateName(name: string): void {
  if (typeof name !== 'string' || !CONSUMER_NAME_PATTERN.test(name)) {
    throw new VerdictFeedError('invalid_consumer_name', `invalid verdict consumer name ${JSON.stringify(name)}: use 1 to 64 lowercase letters, digits, or hyphens, starting with a letter`)
  }
}

function position(database: Database.Database, name: string): number | null {
  const row = database.prepare('SELECT last_decision_id FROM triage_verdict_cursors WHERE consumer = ?').get(name) as { last_decision_id: number } | undefined
  return row?.last_decision_id ?? null
}

function requirePosition(database: Database.Database, name: string): number {
  validateName(name)
  const pos = position(database, name)
  if (pos === null) throw new VerdictFeedError('unknown_consumer', `verdict consumer "${name}" is not registered`)
  return pos
}

/** Idempotent: an existing consumer keeps its position. Returns the stored position. */
export function registerVerdictConsumer(name: string, options: { readonly startFrom?: 'now' | 'beginning' } = {}): number {
  validateName(name)
  const database = getDb()
  const start = (options.startFrom ?? 'now') === 'beginning' ? 0 : highestDecisionId(database)
  const now = nowSeconds()
  database.prepare(`INSERT INTO triage_verdict_cursors (consumer, last_decision_id, created_at, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(consumer) DO NOTHING`).run(name, start, now, now)
  return position(database, name) as number
}

export function removeVerdictConsumer(name: string): boolean {
  validateName(name)
  return getDb().prepare('DELETE FROM triage_verdict_cursors WHERE consumer = ?').run(name).changes > 0
}

export function excerptOf(text: string | null, ocr: string | null): string {
  const raw = text !== null && text.trim() !== '' ? text : (ocr ?? '')
  return raw.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_MAX)
}

type JoinedRow = DecisionRow & {
  m_id: number | null; m_text: string | null; m_ocr: string | null; m_sender: string | null; m_ts: number | null
  c_platform: Platform | null; c_account: string | null; c_id: number | null; c_name: string | null; c_type: ChatType | null
}

function toRecord(row: JoinedRow): VerdictRecord {
  const d = rowToDecision(row)
  const source: VerdictSource | null = row.m_id === null || row.c_id === null ? null : {
    platform: row.c_platform as Platform, account: row.c_account as string, chat_id: row.c_id,
    chat_name: row.c_name as string, chat_type: row.c_type as ChatType, sender_name: row.m_sender,
    message_timestamp: row.m_ts as number, excerpt: excerptOf(row.m_text, row.m_ocr),
  }
  return {
    decision_id: d.id, event_id: d.event_id as number, message_id: d.message_id, created_at: d.created_at,
    rule_id: d.rule_id, outcome: d.outcome as VerdictRecord['outcome'], verdict: d.verdict, source,
  }
}

/** Reads after the consumer's position; never writes. `limit` = rows examined, default 100, clamped 1..1000. */
export function readVerdicts(name: string, options: { readonly limit?: number } = {}): VerdictBatch {
  const database = getDb()
  const pos = requirePosition(database, name)
  const raw = options.limit
  const limit = raw === undefined || !Number.isFinite(raw) ? DEFAULT_LIMIT : Math.min(MAX_LIMIT, Math.max(1, Math.floor(raw)))
  const rows = database.prepare(`
    SELECT d.*, m.id AS m_id, m.text AS m_text, m.ocr_text AS m_ocr, m.sender_name AS m_sender, m.timestamp AS m_ts,
           c.platform AS c_platform, c.account AS c_account, c.id AS c_id, c.name AS c_name, c.type AS c_type
    FROM (SELECT * FROM triage_decisions WHERE id > ? ORDER BY id LIMIT ?) d
    LEFT JOIN messages m ON m.id = d.message_id
    LEFT JOIN chats c ON c.id = m.chat_id
    ORDER BY d.id`).all(pos, limit) as JoinedRow[]
  const ackId = rows.length > 0 ? rows[rows.length - 1].id : null
  const records = rows.filter((r) => r.kind === 'event' && r.important === 1).map(toRecord)
  return { records, ackId }
}

/** Moves the position forward (never back). Returns the new position. */
export function ackVerdicts(name: string, decisionId: number): number {
  const database = getDb()
  const pos = requirePosition(database, name)
  if (!Number.isInteger(decisionId) || decisionId < 0) {
    throw new VerdictFeedError('invalid_ack', `verdict consumer "${name}": ack id ${String(decisionId)} is not a non-negative integer`)
  }
  const highest = highestDecisionId(database)
  if (decisionId > highest) {
    throw new VerdictFeedError('ack_out_of_range', `verdict consumer "${name}": ack id ${decisionId} is beyond the newest decision id ${highest}`)
  }
  if (decisionId <= pos) return pos
  database.prepare('UPDATE triage_verdict_cursors SET last_decision_id = ?, updated_at = ? WHERE consumer = ?').run(decisionId, nowSeconds(), name)
  return decisionId
}

export function getVerdictConsumerStatus(): readonly VerdictConsumerStatus[] {
  return getDb().prepare(`
    SELECT c.consumer, c.last_decision_id, c.updated_at,
      (SELECT COUNT(*) FROM triage_decisions d WHERE d.id > c.last_decision_id AND d.kind = 'event' AND d.important = 1) AS pending_important
    FROM triage_verdict_cursors c ORDER BY c.consumer`).all() as VerdictConsumerStatus[]
}
