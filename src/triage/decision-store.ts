// Every SQL statement on triage_decisions (Req 1.6, 2.8, 9.1 to 9.6, 11.2, 11.3).
// The tables are created by applyTriageSchema through the schema registry (D6).
import type Database from 'better-sqlite3-multiple-ciphers'
import { draftParams, rowToDecision, type DecisionRow } from './decision-rows'
import { OUTCOMES, type DecisionDraft, type DecisionOutcome, type FeedbackSource, type FeedbackValue, type TriageDecision } from './types'

const COLUMNS = [
  'kind', 'event_id', 'message_id', 'replay_of', 'outcome', 'skip_reason', 'rule_id', 'policy', 'important', 'urgency',
  'reason', 'summary', 'action_id', 'action_params', 'presence_json', 'llm_provider', 'llm_model', 'llm_destination',
  'llm_attempts', 'prompt_tokens', 'completion_tokens', 'llm_raw', 'failure', 'latency_ms', 'rules_version',
  'prompt_version', 'notes', 'created_at',
]
const INSERT_SQL = `INSERT INTO triage_decisions (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((c) => `@${c}`).join(', ')})
  ON CONFLICT DO NOTHING RETURNING id`

/** Returns the new decision id, or null when an event decision for the same event already exists. */
export function insertDecision(database: Database.Database, draft: DecisionDraft, nowS: number): number | null {
  return database.transaction(() => {
    // Checked first so a duplicate does not consume an id; the unique index still guards the insert.
    if (draft.kind === 'event' && draft.event_id !== null && hasDecisionForEvent(database, draft.event_id)) return null
    const row = database.prepare(INSERT_SQL).get(draftParams(draft, nowS)) as { id: number } | undefined
    return row?.id ?? null
  })()
}

export function hasDecisionForEvent(database: Database.Database, eventId: number): boolean {
  return database.prepare("SELECT 1 FROM triage_decisions WHERE kind = 'event' AND event_id = ?").get(eventId) !== undefined
}

export function getDecision(database: Database.Database, id: number): TriageDecision | null {
  const row = database.prepare('SELECT * FROM triage_decisions WHERE id = ?').get(id) as DecisionRow | undefined
  return row === undefined ? null : rowToDecision(row)
}

export function latestEventDecisionForMessage(database: Database.Database, messageId: number): TriageDecision | null {
  const row = database.prepare(
    "SELECT * FROM triage_decisions WHERE message_id = ? AND kind = 'event' ORDER BY id DESC LIMIT 1",
  ).get(messageId) as DecisionRow | undefined
  return row === undefined ? null : rowToDecision(row)
}

export interface DecisionFilter { readonly importantOnly?: boolean; readonly ruleId?: string; readonly limit: number }

/** Newest first. */
export function listDecisions(database: Database.Database, filter: DecisionFilter): TriageDecision[] {
  const where: string[] = []
  const params: Record<string, string | number> = { limit: Math.max(1, Math.floor(filter.limit)) }
  if (filter.importantOnly === true) where.push('important = 1')
  if (filter.ruleId !== undefined) {
    where.push('rule_id = @rule')
    params['rule'] = filter.ruleId
  }
  const sql = `SELECT * FROM triage_decisions ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT @limit`
  return (database.prepare(sql).all(params) as DecisionRow[]).map(rowToDecision)
}

export function countDecisionsSince(database: Database.Database, sinceS: number): Readonly<Record<DecisionOutcome, number>> {
  const counts = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<DecisionOutcome, number>
  const rows = database.prepare(
    'SELECT outcome, COUNT(*) AS n FROM triage_decisions WHERE created_at >= ? GROUP BY outcome',
  ).all(sinceS) as { outcome: DecisionOutcome; n: number }[]
  for (const r of rows) counts[r.outcome] = r.n
  return counts
}

/** The highest id ever assigned (sqlite_sequence), 0 when none; survives deletion. */
export function highestDecisionId(database: Database.Database): number {
  const row = database.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'triage_decisions'").get() as { seq: number } | undefined
  return row?.seq ?? 0
}

/**
 * Deletes decisions created before the cutoff, except important event decisions that a
 * registered downstream consumer has not yet passed.
 */
export function pruneDecisions(database: Database.Database, cutoffS: number): number {
  return database.prepare(`DELETE FROM triage_decisions WHERE created_at < @cutoff AND (
    important = 0 OR kind = 'replay'
    OR id <= COALESCE((SELECT MIN(last_decision_id) FROM triage_verdict_cursors), 9223372036854775807))`).run({ cutoff: cutoffS }).changes
}

/** Stores the latest feedback; null when the decision does not exist. Touches only the feedback columns. */
export function setFeedback(
  database: Database.Database, id: number, value: FeedbackValue, source: FeedbackSource, atS: number,
): { readonly previous: FeedbackValue | null } | null {
  return database.transaction(() => {
    const row = database.prepare('SELECT feedback FROM triage_decisions WHERE id = ?').get(id) as { feedback: FeedbackValue | null } | undefined
    if (row === undefined) return null
    database.prepare('UPDATE triage_decisions SET feedback = ?, feedback_source = ?, feedback_at = ? WHERE id = ?').run(value, source, atS, id)
    return { previous: row.feedback }
  })()
}
