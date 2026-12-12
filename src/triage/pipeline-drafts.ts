// Draft builders for the pipeline: one function per outcome shape. Pure.
import type { MessageRow } from '../db'
import type { PresenceView } from '../presence/types'
import type { JudgeOutcome } from './judge'
import type { MatchResult } from './rules-match'
import type { DecisionDraft, DecisionKind, JudgeFailure, SkipReason, SuggestedAction } from './types'
import { SUMMARY_MAX } from './verdict-schema'

export interface DraftBase {
  readonly kind: DecisionKind
  readonly event_id: number | null
  readonly message_id: number
  readonly replay_of: number | null
  readonly rules_version: string
  readonly latency_ms: number
}

export const ruleLabel = (match: MatchResult): string => (match.rule === null ? 'default policy' : `rule ${match.rule.id}`)

/** `<sender>: <first line of text>`, at most 200 characters. */
export function summaryOf(message: MessageRow): string {
  const sender = message.sender_name ?? message.sender_id ?? 'unknown'
  const source = message.text !== null && message.text.trim() !== '' ? message.text : (message.ocr_text ?? '')
  const first = source.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? `[${message.type}]`
  return `${sender}: ${first}`.replace(/\s+/g, ' ').slice(0, SUMMARY_MAX)
}

export function skippedDraft(
  base: DraftBase, reason: SkipReason, text: string, match: MatchResult | null, notes: readonly string[] = [],
): DecisionDraft {
  return {
    ...base,
    outcome: 'skipped',
    skip_reason: reason,
    rule_id: match?.rule?.id ?? null,
    policy: match?.policy ?? null,
    verdict: { important: false, urgency: 'low', reason: text, summary: '', suggested_action: null, presence_snapshot: null },
    llm: null, llm_raw: null, failure: null, prompt_version: null, notes,
  }
}

export function ruleDraft(
  base: DraftBase, match: MatchResult, message: MessageRow, presence: PresenceView | null,
  action: SuggestedAction | null, notes: readonly string[],
): DecisionDraft {
  const who = match.rule === null ? 'Default policy always notifies' : `Rule ${match.rule.id} always notifies`
  return {
    ...base,
    outcome: 'rule', skip_reason: null, rule_id: match.rule?.id ?? null, policy: match.policy,
    verdict: { important: true, urgency: match.urgency, reason: who, summary: summaryOf(message), suggested_action: action, presence_snapshot: presence },
    llm: null, llm_raw: null, failure: null, prompt_version: null, notes,
  }
}

export interface FallbackInput {
  readonly match: MatchResult
  readonly message: MessageRow
  readonly presence: PresenceView | null
  readonly failure: JudgeFailure
  readonly outcome: Extract<JudgeOutcome, { ok: false }>
  readonly action: SuggestedAction | null
  readonly promptVersion: string
  readonly notes: readonly string[]
}

/** Req 8.1, 8.2: notify => important "Could not triage", skip => not important; both marked fallback. */
export function fallbackDraft(base: DraftBase, f: FallbackInput): DecisionDraft {
  const notify = f.match.on_failure === 'notify'
  const reason = notify
    ? `Could not triage (${f.failure}): ${ruleLabel(f.match)} matched`
    : `Could not triage (${f.failure}); skipped by failure policy (${ruleLabel(f.match)})`
  return {
    ...base,
    outcome: 'fallback', skip_reason: null, rule_id: f.match.rule?.id ?? null, policy: f.match.policy,
    verdict: {
      important: notify,
      urgency: notify ? f.match.urgency : 'low',
      reason,
      summary: summaryOf(f.message),
      suggested_action: notify ? f.action : null,
      presence_snapshot: f.presence,
    },
    llm: f.outcome.served, llm_raw: null, failure: f.failure, prompt_version: f.promptVersion, notes: f.notes,
  }
}
