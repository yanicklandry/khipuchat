// Creates and moves run rows (Req 4.3 to 4.12, 5.1, 5.5, 5.6, 6.4, 8.2, 10.4, 10.6). Every
// creation runs in one IMMEDIATE transaction, so the limit checks and the insert see the same
// state across the daemon and CLI processes. Only this module creates rows from feeds and CLI.
import type { ApprovalRecord } from '../notify/approvals'
import type { VerdictRecord } from '../triage/outbox'
import { admit } from './admission'
import { buildArgs } from './invocation'
import { paramsHash, validateParams } from './params-schema'
import { effectivePolicy } from './policy'
import {
  admittedTransition, configVersion, limitLookups, offerExpired, RunServiceError, type DecisionInfo, type RunServiceDeps,
} from './run-context'
import { createRunOps, type RunOps } from './run-ops'
import { findVerdictRun, getRun, getRunByApproval, insertRun, transition, type NewRun, type Transition } from './run-store'
import type { ActionRun, RunReason } from './types'

export { RunServiceError, type RunServiceDeps } from './run-context'

export interface RunService extends RunOps {
  /** null when the verdict has no suggested action or a row exists for its decision and action */
  createFromVerdict(record: VerdictRecord): ActionRun | null
  /** always the one row of the approval (existing or new) */
  createFromApproval(record: ApprovalRecord): ActionRun
}

export function createRunService(deps: RunServiceDeps): RunService {
  const { db, registry } = deps
  const lookup = deps.lookupDecision ?? ((): DecisionInfo | null => null)
  const tx = <T>(fn: () => T): T => db.transaction(fn).immediate()
  const mustGet = (id: number | null): ActionRun => {
    const run = id === null ? null : getRun(db, id)
    if (run === null) throw new Error('run row vanished')
    return run
  }

  function fromVerdict(record: VerdictRecord): ActionRun | null {
    const sa = record.verdict.suggested_action
    if (sa === null || findVerdictRun(db, record.decision_id, sa.id) !== null) return null
    const snap = registry.current()
    const def = snap.get(sa.id)
    const now = deps.nowS()
    const row = (to: Transition, hash = paramsHash(sa.params)): ActionRun | null => {
      const nr: NewRun = {
        action_id: sa.id, params: sa.params, params_hash: hash, source: 'verdict', decision_id: record.decision_id, decision_outcome: record.outcome,
        approval_id: null, notification_id: null, suggested_at: record.created_at, target_host: def?.runsOn ?? 'server', timeout_s: def?.timeoutS ?? 0,
        config_version: configVersion(registry),
      }
      const id = insertRun(db, nr, to, now)
      return id === null ? null : mustGet(id)
    }
    if (def === null || !def.enabled) return row({ status: 'rejected', reason: def === null ? 'unknown_action' : 'disabled' })
    const policy = effectivePolicy(def, snap.settings, record.outcome)
    if (policy === 'ask-first') {
      // Rejected before any approval: recorded, never reported (Req 9.8).
      const check = validateParams(def.params, sa.params)
      if (!check.ok) return row({ status: 'rejected', reason: 'invalid_params', detail: check.failing.join(', '), policy })
      const optionLike = buildArgs(def.args, check.params).failing
      if (optionLike.length > 0) return row({ status: 'rejected', reason: 'option_like_value', detail: optionLike.join(', '), policy })
      return row({ status: 'awaiting_approval', policy, params: check.params }, paramsHash(check.params))
    }
    const a = admit({
      definition: def, rawParams: sa.params, nowS: now, approvedAt: null, suggestedAt: record.created_at, checkApprovalAge: false,
      checkSuggestionAge: true, ...limitLookups(db, null),
    })
    // A stale auto suggestion is expired without an approver, so it is not reported (Req 5.5).
    const who = a.status === 'expired' ? null : { approved_by: 'auto' as const, approved_at: now }
    return row({ ...admittedTransition(a, who, now, def), policy }, a.status === 'queued' ? a.paramsHash : undefined)
  }

  function fromApproval(record: ApprovalRecord): ActionRun {
    const existing = getRunByApproval(db, record.approval_id)
    if (existing !== null) return existing
    const def = registry.current().get(record.action_id)
    const now = deps.nowS()
    const decision = record.decision_id === null ? null : lookup(record.decision_id)
    const who = { approved_by: record.approved_via, approved_at: record.approved_at, approval_id: record.approval_id, notification_id: record.notification_id }
    const insert = (to: Transition, hash = paramsHash(record.params)): ActionRun => mustGet(insertRun(db, {
      action_id: record.action_id, params: record.params, params_hash: hash, source: 'approval', decision_id: record.decision_id,
      decision_outcome: decision?.outcome ?? null, approval_id: record.approval_id, notification_id: record.notification_id, suggested_at: null,
      target_host: def?.runsOn ?? 'server', timeout_s: def?.timeoutS ?? 0, config_version: configVersion(registry),
    }, { ...to, policy: 'ask-first' }, now))
    const refuse = (reason: RunReason, detail: string | null = null): ActionRun =>
      insert(admittedTransition({ status: 'rejected', reason, detail }, who, now, def))
    // Any approval that names a decision (from a verdict or a request notification) must match
    // that decision's suggestion, so it can never run other params or run the suggestion twice.
    if (record.decision_id !== null) {
      const found = findVerdictRun(db, record.decision_id, record.action_id)
      if (found !== null && found.status !== 'awaiting_approval') return refuse(found.status === 'expired' ? 'offer_expired' : 'already_handled')
      if (found !== null) {
        // The approval must be for exactly the suggestion that is waiting (Req 4.5).
        if (found.params_hash !== paramsHash(record.params)) return refuse('approval_mismatch')
        // The offer age is enforced here too, not only by the sweeper (Req 4.8).
        if (def !== null && offerExpired(found, def, now)) {
          transition(db, found.id, ['awaiting_approval'], { status: 'expired', reason: 'offer_expired', report_state: 'none' }, now)
          return refuse('offer_expired')
        }
        const a = admit({ definition: def, rawParams: found.params, nowS: now, approvedAt: record.approved_at, suggestedAt: null, checkApprovalAge: true, ...limitLookups(db, found.id) })
        if (!transition(db, found.id, ['awaiting_approval'], admittedTransition(a, who, now, def), now)) return refuse('already_handled')
        return mustGet(found.id)
      }
      // No waiting row: the decision itself must be known and suggest exactly this action and params.
      const suggested = decision?.action ?? null
      if (decision === null) return refuse('approval_mismatch', 'decision unknown')
      if (suggested === null || suggested.id !== record.action_id || paramsHash(suggested.params) !== paramsHash(record.params)) return refuse('approval_mismatch')
    }
    const a = admit({ definition: def, rawParams: record.params, nowS: now, approvedAt: record.approved_at, suggestedAt: null, checkApprovalAge: true, ...limitLookups(db, null) })
    return insert(admittedTransition(a, who, now, def), a.status === 'queued' ? a.paramsHash : undefined)
  }

  return {
    createFromVerdict: (record) => tx(() => fromVerdict(record)),
    createFromApproval: (record) => tx(() => fromApproval(record)),
    ...createRunOps(deps, tx),
  }
}

