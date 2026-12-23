// Shared triage vocabulary (triage-agent design: TriageTypes). Types and constants only.
import type { Platform } from '../platforms/types'
import type { ChatType, MessageType } from '../db'
import type { PresenceView } from '../presence/types'
import type { LlmDestination, LlmProviderKind } from '../llm-types'
import type { LlmErrorKind } from '../llm-errors'

export type Urgency = 'low' | 'normal' | 'high' | 'critical'
export const URGENCIES: readonly Urgency[] = ['low', 'normal', 'high', 'critical']
export type TriagePolicy = 'skip' | 'llm' | 'always-notify'
export const POLICIES: readonly TriagePolicy[] = ['skip', 'llm', 'always-notify']
export type LlmRouting = 'any' | 'local-only'
export const ROUTINGS: readonly LlmRouting[] = ['any', 'local-only']
export type FailureBehavior = 'notify' | 'skip'
export const FAILURE_BEHAVIORS: readonly FailureBehavior[] = ['notify', 'skip']

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue }

export interface SuggestedAction {
  /** an ActionDescriptor.id present at evaluation time */
  readonly id: string
  /** matches that action's params_schema (LLM path) or rule template (rule path) */
  readonly params: Readonly<Record<string, JsonValue>>
}

/** The hand-off contract. Invariant: suggested_action !== null implies important === true. */
export interface TriageVerdict {
  readonly important: boolean
  readonly urgency: Urgency
  /** 1..500 chars, may be multi-sentence */
  readonly reason: string
  /** 0..200 chars, single line; '' only for skipped decisions */
  readonly summary: string
  readonly suggested_action: SuggestedAction | null
  /** exactly the presenceForLlm view used; null when skipped or unavailable */
  readonly presence_snapshot: PresenceView | null
}

export type DecisionKind = 'event' | 'replay'
export type DecisionOutcome = 'skipped' | 'rule' | 'llm' | 'fallback'
export const OUTCOMES: readonly DecisionOutcome[] = ['skipped', 'rule', 'llm', 'fallback']
export type SkipReason = 'rule' | 'default' | 'own_message' | 'too_old' | 'missing_message' | 'internal_error'
export type JudgeFailure = LlmErrorKind | 'budget_exceeded' | 'llm_unavailable'

export interface LlmServedInfo {
  readonly provider: LlmProviderKind
  readonly model: string
  readonly destination: LlmDestination
  /** 0 when the call failed before an answer was accepted */
  readonly attempts: 0 | 1 | 2
  readonly prompt_tokens: number | null
  readonly completion_tokens: number | null
}

export interface DecisionDraft {
  readonly kind: DecisionKind
  /** non-null iff kind === 'event' */
  readonly event_id: number | null
  readonly message_id: number
  /** decision id of the original, replay only */
  readonly replay_of: number | null
  readonly outcome: DecisionOutcome
  /** non-null iff outcome === 'skipped' */
  readonly skip_reason: SkipReason | null
  readonly rule_id: string | null
  /** null when rules were not evaluated (own_message, too_old, missing_message, internal_error) */
  readonly policy: TriagePolicy | null
  readonly verdict: TriageVerdict
  /** set when a model was asked (outcome llm or fallback after a call) */
  readonly llm: LlmServedInfo | null
  /** accepted answer text, max 4000 chars */
  readonly llm_raw: string | null
  /** non-null iff outcome === 'fallback' */
  readonly failure: JudgeFailure | null
  readonly latency_ms: number
  /** 12 hex chars */
  readonly rules_version: string
  /** PROMPT_VERSION when a model was asked */
  readonly prompt_version: string | null
  /** each max 200 chars, max 10 */
  readonly notes: readonly string[]
}

export type FeedbackValue = 'not_important' | 'important'
export type FeedbackSource = 'notifier' | 'cli'

export interface TriageDecision extends DecisionDraft {
  readonly id: number
  /** unix seconds */
  readonly created_at: number
  readonly feedback: FeedbackValue | null
  readonly feedback_source: FeedbackSource | null
  readonly feedback_at: number | null
}

/** Normalized rule model produced by RulesParser. */
export type ChatSelector =
  | { readonly kind: 'archive_id'; readonly id: number }
  | { readonly kind: 'name_or_external'; readonly value: string }

export interface RuleConditions {
  /** Built-in names or plugin platform ids (lowercased); unknown plugin ids are warnings (rules-platforms.ts). */
  readonly platform: readonly Platform[] | null
  readonly account: readonly string[] | null
  readonly chat: readonly ChatSelector[] | null
  readonly chat_type: readonly ChatType[] | null
  /** lowercased names or exact ids */
  readonly sender: readonly string[] | null
  /** lowercased */
  readonly keywords: readonly string[] | null
  readonly regex: RegExp | null
  readonly dm_to_me: boolean | null
  readonly mention: boolean | null
}

export interface RuleActionMapping { readonly id: string; readonly params: Readonly<Record<string, JsonValue>> }

export interface TriageRule {
  readonly id: string
  readonly index: number
  readonly description: string | null
  readonly match: RuleConditions
  readonly policy: TriagePolicy
  readonly urgency: Urgency | null
  readonly hint: string | null
  readonly action: RuleActionMapping | null
  readonly llm: LlmRouting
  /** resolved: explicit, else notify for high/critical, else skip */
  readonly on_failure: FailureBehavior
}

export interface TriageIdentity { readonly names: readonly string[]; readonly ids: readonly string[] }

export interface TriageRuleSet {
  readonly version: 1
  readonly default_policy: TriagePolicy
  readonly default_llm: LlmRouting
  readonly default_on_failure: FailureBehavior
  readonly default_urgency: Urgency
  readonly identity: TriageIdentity
  readonly rules: readonly TriageRule[]
  readonly fingerprint: string
}

export interface ChatInfo {
  readonly id: number
  readonly external_id: string
  readonly name: string
  readonly type: ChatType
  readonly platform: Platform
  readonly account: string
}

export interface MatchInput {
  readonly message: {
    readonly text: string | null
    readonly ocr_text: string | null
    readonly sender_id: string | null
    readonly sender_name: string | null
    readonly is_sender: 0 | 1
    readonly type: MessageType
  }
  readonly chat: ChatInfo
}
