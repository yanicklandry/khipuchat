// The strict structured-output schema for a verdict and the normalization of an accepted
// answer (Req 6.2, 6.4 to 6.7). Pure.
import type { LlmResponseSchema } from '../llm-types'
import type { PresenceView } from '../presence/types'
import type { ActionDescriptor } from './action-catalog'
import { URGENCIES, type JsonValue, type TriageVerdict, type Urgency } from './types'

export interface LlmVerdictAnswer {
  readonly important: boolean
  readonly urgency: Urgency
  readonly reason: string
  readonly summary: string
  readonly suggested_action: { readonly id: string; readonly params: Readonly<Record<string, JsonValue>> } | null
}

export const VERDICT_SCHEMA_NAME = 'triage_verdict'
export const REASON_MAX = 500
export const SUMMARY_MAX = 200

const memo = new Map<string, LlmResponseSchema<LlmVerdictAnswer>>()
const MEMO_MAX = 32

function actionSchema(actions: readonly ActionDescriptor[]): Record<string, unknown> {
  if (actions.length === 0) return { type: 'null' }
  return {
    anyOf: [
      { type: 'null' },
      ...actions.map((a) => ({
        type: 'object',
        additionalProperties: false,
        required: ['id', 'params'],
        properties: { id: { type: 'string', enum: [a.id] }, params: a.params_schema },
      })),
    ],
  }
}

/** Every object closed, every property required; memoized by catalog content. */
export function buildVerdictSchema(actions: readonly ActionDescriptor[]): LlmResponseSchema<LlmVerdictAnswer> {
  const key = JSON.stringify(actions)
  const cached = memo.get(key)
  if (cached !== undefined) return cached
  const schema: LlmResponseSchema<LlmVerdictAnswer> = {
    name: VERDICT_SCHEMA_NAME,
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['important', 'urgency', 'reason', 'summary', 'suggested_action'],
      properties: {
        important: { type: 'boolean' },
        urgency: { type: 'string', enum: [...URGENCIES] },
        reason: { type: 'string' },
        summary: { type: 'string' },
        suggested_action: actionSchema(actions),
      },
    },
  }
  if (memo.size >= MEMO_MAX) memo.clear()
  memo.set(key, schema)
  return schema
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()

export function normalizeAnswer(
  answer: LlmVerdictAnswer,
  actions: readonly ActionDescriptor[],
  presence: PresenceView | null,
): { readonly verdict: TriageVerdict; readonly notes: readonly string[] } {
  const notes: string[] = []
  let action = answer.suggested_action
  if (action !== null && !actions.some((a) => a.id === action?.id)) {
    notes.push(`model proposed action "${action.id}", which is not in the available action list; discarded`)
    action = null
  }
  if (action !== null && !answer.important) {
    notes.push(`model proposed action "${action.id}" for a not-important verdict; discarded`)
    action = null
  }
  let reason = answer.reason.trim()
  if (reason === '') reason = 'No reason given'
  if (reason.length > REASON_MAX) {
    reason = reason.slice(0, REASON_MAX)
    notes.push(`reason shortened to ${REASON_MAX} characters`)
  }
  let summary = oneLine(answer.summary)
  if (summary !== answer.summary.trim()) notes.push('summary collapsed to one line')
  if (summary.length > SUMMARY_MAX) {
    summary = summary.slice(0, SUMMARY_MAX)
    notes.push(`summary shortened to ${SUMMARY_MAX} characters`)
  }
  return {
    verdict: {
      important: answer.important,
      urgency: answer.urgency,
      reason,
      summary,
      suggested_action: action === null ? null : { id: action.id, params: action.params },
      presence_snapshot: presence,
    },
    notes,
  }
}
