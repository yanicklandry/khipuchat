// The effective policy of a suggestion (Req 3.3, 3.4, 5.1 to 5.4). Pure.
import type { ActionsSettings } from './settings'
import type { ActionDefinition, ActionPolicy, DecisionOutcomeRef } from './types'

/**
 * auto only when the action opts in, the global auto switch is on, and the suggestion is
 * rule-sourced (rule or fallback, both from a triage rule mapping) or the action accepts any
 * source. Everything else, including an unknown decision, is ask-first.
 */
export function effectivePolicy(
  definition: Pick<ActionDefinition, 'policy' | 'autoFrom'>,
  settings: Pick<ActionsSettings, 'autoEnabled'>,
  outcome: DecisionOutcomeRef | null,
): ActionPolicy {
  if (definition.policy !== 'auto' || !settings.autoEnabled || outcome === null) return 'ask-first'
  if (definition.autoFrom === 'any') return 'auto'
  return outcome === 'rule' || outcome === 'fallback' ? 'auto' : 'ask-first'
}
