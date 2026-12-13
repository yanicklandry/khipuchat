// Verdict feed => notification rows (Req 1.1, 1.2, 1.4 to 1.7). Reads as consumer 'notifier';
// acks only after the inserts commit; an error leaves the batch unacknowledged for the next tick.
import type Database from 'better-sqlite3-multiple-ciphers'
import { ackVerdicts, readVerdicts, type VerdictRecord } from '../triage/outbox'
import { buildVerdictContent } from './content'
import { resolveOpenUrl } from './open-links'
import { insertNotification } from './store'
import type { NotifyFileConfig } from './types'

export const NOTIFIER_CONSUMER = 'notifier'
export const VERDICT_BATCH = 100

export interface VerdictIntakeDeps {
  readonly db: Database.Database
  readonly file: NotifyFileConfig
  readonly nowS: () => number
  readonly log: (line: string) => void
  /** test seam: the insert step */
  readonly insert?: typeof insertNotification
}

/** advanced: the feed position moved (some rows may have been not-important ones) */
export interface IntakeResult { readonly examined: number; readonly inserted: number; readonly advanced: boolean }

function rowFor(record: VerdictRecord, deps: VerdictIntakeDeps, now: number): Parameters<typeof insertNotification>[1] {
  const stale = record.created_at < now - deps.file.stale_after_s
  const action = record.verdict.suggested_action
  return {
    kind: 'verdict', source_ref: `decision:${record.decision_id}`, decision_id: record.decision_id, origin: null,
    urgency: record.verdict.urgency,
    collapse_key: record.source === null ? `decision:${record.decision_id}` : `chat:${record.source.chat_id}`,
    content: buildVerdictContent(record),
    approval: action === null ? null : { action_id: action.id, params: action.params, decision_id: record.decision_id },
    open_url: stale ? null : resolveOpenUrl({ db: deps.db, templates: deps.file.open_links }, record.message_id, record.source),
    status: stale ? 'suppressed' : 'pending', status_reason: stale ? 'stale' : null, now,
  }
}

export function intakeVerdicts(deps: VerdictIntakeDeps): IntakeResult {
  const batch = readVerdicts(NOTIFIER_CONSUMER, { limit: VERDICT_BATCH })
  if (batch.ackId === null) return { examined: 0, inserted: 0, advanced: false }
  const now = deps.nowS()
  const insert = deps.insert ?? insertNotification
  const created: Array<{ id: number; record: VerdictRecord; stale: boolean }> = []
  deps.db.transaction(() => {
    for (const record of batch.records) {
      const input = rowFor(record, deps, now)
      const out = insert(deps.db, input)
      if (out.created) created.push({ id: out.id, record, stale: input.status === 'suppressed' })
    }
  }).immediate()
  ackVerdicts(NOTIFIER_CONSUMER, batch.ackId)
  for (const c of created) {
    deps.log(c.stale
      ? `[notify] suppressed #${c.id} stale`
      : `[notify] queued #${c.id} verdict decision=${c.record.decision_id} urgency=${c.record.verdict.urgency}`)
  }
  return { examined: batch.records.length, inserted: created.length, advanced: true }
}
