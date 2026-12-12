// Row mapping for triage_decisions: draft to bind parameters and row back to TriageDecision.
// JSON columns are parsed with type guards; an unreadable column becomes empty plus a note.
import type { PresenceView } from '../presence/types'
import type { LlmDestination, LlmProviderKind } from '../llm-types'
import type {
  DecisionDraft, DecisionKind, DecisionOutcome, FeedbackSource, FeedbackValue, JsonValue, JudgeFailure,
  SkipReason, SuggestedAction, TriageDecision, TriagePolicy, Urgency,
} from './types'

export const LLM_RAW_MAX = 4000
export const NOTE_MAX = 200
export const NOTES_MAX = 10

export interface DecisionRow {
  id: number; kind: string; event_id: number | null; message_id: number; replay_of: number | null
  outcome: string; skip_reason: string | null; rule_id: string | null; policy: string | null
  important: number; urgency: string; reason: string; summary: string
  action_id: string | null; action_params: string | null; presence_json: string | null
  llm_provider: string | null; llm_model: string | null; llm_destination: string | null; llm_attempts: number | null
  prompt_tokens: number | null; completion_tokens: number | null; llm_raw: string | null; failure: string | null
  latency_ms: number; rules_version: string; prompt_version: string | null; notes: string
  feedback: string | null; feedback_source: string | null; feedback_at: number | null; created_at: number
}

export function cleanNotes(notes: readonly string[]): string[] {
  return notes.slice(0, NOTES_MAX).map((n) => n.replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX))
}

/** Bind parameters for the insert statement. */
export function draftParams(draft: DecisionDraft, nowS: number): Record<string, string | number | null> {
  const v = draft.verdict
  const llm = draft.llm
  return {
    kind: draft.kind, event_id: draft.event_id, message_id: draft.message_id, replay_of: draft.replay_of,
    outcome: draft.outcome, skip_reason: draft.skip_reason, rule_id: draft.rule_id, policy: draft.policy,
    important: v.important ? 1 : 0, urgency: v.urgency, reason: v.reason, summary: v.summary,
    action_id: v.suggested_action?.id ?? null,
    action_params: v.suggested_action === null ? null : JSON.stringify(v.suggested_action.params),
    presence_json: v.presence_snapshot === null ? null : JSON.stringify(v.presence_snapshot),
    llm_provider: llm?.provider ?? null, llm_model: llm?.model ?? null, llm_destination: llm?.destination ?? null,
    llm_attempts: llm?.attempts ?? null, prompt_tokens: llm?.prompt_tokens ?? null, completion_tokens: llm?.completion_tokens ?? null,
    llm_raw: draft.llm_raw === null ? null : draft.llm_raw.slice(0, LLM_RAW_MAX),
    failure: draft.failure, latency_ms: Math.max(0, Math.round(draft.latency_ms)),
    rules_version: draft.rules_version, prompt_version: draft.prompt_version,
    notes: JSON.stringify(cleanNotes(draft.notes)), created_at: nowS,
  }
}

function parseJson(text: string | null): { ok: true; value: unknown } | { ok: false } {
  if (text === null) return { ok: true, value: null }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false } // reported by the caller as a note
  }
}

const isRecord = (v: unknown): v is Record<string, JsonValue> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPresence = (v: unknown): v is PresenceView =>
  isRecord(v) && typeof v['summary'] === 'string' && (v['precision'] === 'coarse' || v['precision'] === 'precise')

function readAction(row: DecisionRow, notes: string[]): SuggestedAction | null {
  if (row.action_id === null) return null
  const parsed = parseJson(row.action_params)
  if (parsed.ok && isRecord(parsed.value)) return { id: row.action_id, params: parsed.value }
  notes.push('stored action params could not be read')
  return null
}

function readPresence(row: DecisionRow, notes: string[]): PresenceView | null {
  const parsed = parseJson(row.presence_json)
  if (parsed.ok && (parsed.value === null || isPresence(parsed.value))) return parsed.value
  notes.push('stored presence snapshot could not be read')
  return null
}

function readNotes(row: DecisionRow): string[] {
  const parsed = parseJson(row.notes)
  if (parsed.ok && Array.isArray(parsed.value) && parsed.value.every((n) => typeof n === 'string')) return [...parsed.value as string[]]
  return ['stored notes could not be read']
}

export function rowToDecision(row: DecisionRow): TriageDecision {
  const notes = readNotes(row)
  const suggested = readAction(row, notes)
  const presence = readPresence(row, notes)
  const llm = row.llm_provider === null || row.llm_model === null || row.llm_destination === null ? null : {
    provider: row.llm_provider as LlmProviderKind,
    model: row.llm_model,
    destination: row.llm_destination as LlmDestination,
    attempts: (row.llm_attempts === 1 || row.llm_attempts === 2 ? row.llm_attempts : 0) as 0 | 1 | 2,
    prompt_tokens: row.prompt_tokens,
    completion_tokens: row.completion_tokens,
  }
  return {
    id: row.id, kind: row.kind as DecisionKind, event_id: row.event_id, message_id: row.message_id, replay_of: row.replay_of,
    outcome: row.outcome as DecisionOutcome, skip_reason: row.skip_reason as SkipReason | null, rule_id: row.rule_id,
    policy: row.policy as TriagePolicy | null,
    verdict: {
      important: row.important === 1, urgency: row.urgency as Urgency, reason: row.reason, summary: row.summary,
      suggested_action: suggested, presence_snapshot: presence,
    },
    llm, llm_raw: row.llm_raw, failure: row.failure as JudgeFailure | null, latency_ms: row.latency_ms,
    rules_version: row.rules_version, prompt_version: row.prompt_version, notes,
    created_at: row.created_at, feedback: row.feedback as FeedbackValue | null,
    feedback_source: row.feedback_source as FeedbackSource | null, feedback_at: row.feedback_at,
  }
}
