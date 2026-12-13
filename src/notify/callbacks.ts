// Applies one button press exactly once (Req 9.1 to 9.5, 9.7, 11.6, 13.4). Shared by the ingress
// module and the Telegram poller. Rejections write nothing. Feedback goes to triage after the
// transaction commits.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { FeedbackInput, FeedbackResult } from '../triage/feedback'
import { insertApproval } from './approvals'
import { findCallbackByHash, markCallbackUsed } from './callback-store'
import { nonceHash } from './callback-tokens'
import { getNotification } from './store'
import type { CallbackAction, CallbackVia, NotificationRow } from './types'

export type RedeemOutcome = 'feedback_recorded' | 'feedback_unavailable' | 'approval_recorded' | 'test_acknowledged' | 'acknowledged'
export type RedeemError = 'unknown' | 'expired' | 'not_offered' | 'already_handled'
export type RedeemResult =
  | { readonly ok: true; readonly notificationId: number; readonly action: CallbackAction; readonly outcome: RedeemOutcome }
  | { readonly ok: false; readonly error: RedeemError; readonly taken: CallbackAction | null; readonly notificationId: number | null }
export interface RedeemDeps {
  readonly db: Database.Database
  /** triage-agent recordFeedback */
  readonly recordFeedback: (input: FeedbackInput) => FeedbackResult
  readonly nowS: () => number
}

const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const viaKind = (via: CallbackVia): 'link' | 'telegram' => (via === 'telegram' ? 'telegram' : 'link')

export function redeemCallback(deps: RedeemDeps, input: { readonly nonce: string; readonly action: CallbackAction; readonly via: CallbackVia }): RedeemResult {
  const { db } = deps
  const now = deps.nowS()
  if (!NONCE.test(input.nonce)) return { ok: false, error: 'unknown', taken: null, notificationId: null }
  const result = db.transaction((): RedeemResult | { readonly ok: true; readonly row: NotificationRow } => {
    const cb = findCallbackByHash(db, nonceHash(input.nonce))
    if (cb === null || cb.via !== viaKind(input.via)) return { ok: false, error: 'unknown', taken: null, notificationId: null }
    if (cb.expires_at <= now) return { ok: false, error: 'expired', taken: null, notificationId: cb.notification_id }
    if (!cb.actions.includes(input.action)) return { ok: false, error: 'not_offered', taken: null, notificationId: cb.notification_id }
    const changed = db.prepare(`UPDATE notifications SET action_taken = ?, acked_at = ?, ack_via = ?, updated_at = ?,
      followup = CASE WHEN followup = 'receipt' THEN 'cancel' ELSE followup END WHERE id = ? AND action_taken IS NULL`)
      .run(input.action, now, input.via, now, cb.notification_id).changes
    const row = getNotification(db, cb.notification_id)
    if (changed === 0 || row === null) return { ok: false, error: 'already_handled', taken: row?.action_taken ?? null, notificationId: cb.notification_id }
    markCallbackUsed(db, cb.id, input.action, now)
    if (input.action === 'do_it' && row.kind !== 'test' && row.approval !== null) {
      insertApproval(db, {
        notification_id: row.id, decision_id: row.decision_id,
        request_origin: row.kind === 'request' ? row.origin : null,
        request_key: row.kind === 'request' ? row.source_ref.slice(`request:${row.origin ?? ''}:`.length) : null,
        action_id: row.approval.action_id, params: row.approval.params, approved_at: now, approved_via: input.via,
      })
    }
    return { ok: true, row }
  }).immediate()
  if (!result.ok) return result
  if (!('row' in result)) return result
  const row = result.row
  const base = { ok: true as const, notificationId: row.id, action: input.action }
  if (row.kind === 'test') return { ...base, outcome: 'test_acknowledged' }
  if (input.action === 'do_it') return { ...base, outcome: 'approval_recorded' }
  if (row.kind === 'verdict' && row.decision_id !== null) {
    const fb = deps.recordFeedback({ decisionId: row.decision_id, value: 'not_important', source: 'notifier', at: now })
    return { ...base, outcome: fb.ok ? 'feedback_recorded' : 'feedback_unavailable' }
  }
  return { ...base, outcome: 'acknowledged' }
}

/** Read-only lookup for the response pages. */
export function peekCallback(db: Database.Database, nonce: string, nowS: number):
  | { readonly row: NotificationRow; readonly offered: readonly CallbackAction[] }
  | { readonly error: 'unknown' | 'expired' } {
  if (!NONCE.test(nonce)) return { error: 'unknown' }
  const cb = findCallbackByHash(db, nonceHash(nonce))
  if (cb === null || cb.via !== 'link') return { error: 'unknown' }
  if (cb.expires_at <= nowS) return { error: 'expired' }
  const row = getNotification(db, cb.notification_id)
  return row === null ? { error: 'unknown' } : { row, offered: cb.actions }
}
