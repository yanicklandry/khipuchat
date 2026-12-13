// The notifier "Do it" offer seam implementation (Req 3.3 to 3.5, 13.5): yes only for an
// enabled action whose effective policy for this suggestion is ask-first and whose parameters
// would pass validation, while an action runner runs in this process. Read-only; any failure means no offer.
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import type { ApprovalOffer } from '../notify/approval-offer'
import { getDecision } from '../triage/decision-store'
import { buildArgs } from './invocation'
import { validateParams } from './params-schema'
import { effectivePolicy } from './policy'
import type { RegistrySource } from './registry'
import { isRunnerActive } from './runner-state'
import type { DecisionInfo } from './run-context'
import type { DecisionOutcomeRef } from './types'

export interface OfferDeps {
  readonly decisionOutcome?: (decisionId: number) => DecisionOutcomeRef | null
  /** default: an action runner started in this process for this config file */
  readonly runnerActive?: () => boolean
}

const OUTCOMES: readonly string[] = ['rule', 'llm', 'fallback']

/** The decision's outcome and suggested action, read from the triage decision store; null when unknown. */
export function decisionLookup(db: () => Database.Database = getDb): (decisionId: number) => DecisionInfo | null {
  return (decisionId) => {
    const d = getDecision(db(), decisionId)
    if (d === null) return null
    return { outcome: OUTCOMES.includes(d.outcome) ? (d.outcome as DecisionOutcomeRef) : null, action: d.verdict.suggested_action }
  }
}

export function createApprovalOffer(source: RegistrySource, deps: OfferDeps = {}): ApprovalOffer {
  const lookup = decisionLookup()
  const runnerActive = deps.runnerActive ?? ((): boolean => isRunnerActive(source.settings.configPath))
  const outcomeOf = deps.decisionOutcome ?? ((id: number): DecisionOutcomeRef | null => lookup(id)?.outcome ?? null)
  return {
    offer(action, decisionId): boolean {
      try {
        const snap = source.current()
        const def = snap.get(action.id)
        if (def === null || !def.enabled || snap.settings.disabled || !runnerActive()) return false
        const check = validateParams(def.params, action.params)
        if (!check.ok || buildArgs(def.args, check.params).failing.length > 0) return false
        return effectivePolicy(def, snap.settings, outcomeOf(decisionId)) === 'ask-first'
      } catch {
        return false
      }
    },
  }
}
