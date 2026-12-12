// User feedback on a decision (Req 11.1 to 11.5). Never throws for invalid input; the
// latest value wins; touches only the feedback columns. Same import isolation as outbox.ts.
import { getDb } from '../db'
import { setFeedback } from './decision-store'
import type { FeedbackSource, FeedbackValue } from './types'

export type FeedbackErrorCode = 'unknown_decision' | 'invalid_value' | 'invalid_source'

export interface FeedbackInput {
  readonly decisionId: number
  /** accepted: 'not_important' | 'important' */
  readonly value: string
  /** accepted: 'notifier' | 'cli' */
  readonly source: string
  /** unix seconds, default now */
  readonly at?: number
}

export type FeedbackResult =
  | { readonly ok: true; readonly decision_id: number; readonly value: FeedbackValue; readonly previous: FeedbackValue | null }
  | { readonly ok: false; readonly error: FeedbackErrorCode; readonly message: string }

const VALUES: readonly FeedbackValue[] = ['not_important', 'important']
const SOURCES: readonly FeedbackSource[] = ['notifier', 'cli']

export function recordFeedback(input: FeedbackInput): FeedbackResult {
  if (!(VALUES as readonly string[]).includes(input.value)) {
    return { ok: false, error: 'invalid_value', message: `feedback value ${JSON.stringify(input.value)} is not one of ${VALUES.join(', ')}` }
  }
  if (!(SOURCES as readonly string[]).includes(input.source)) {
    return { ok: false, error: 'invalid_source', message: `feedback source ${JSON.stringify(input.source)} is not one of ${SOURCES.join(', ')}` }
  }
  const value = input.value as FeedbackValue
  const unknown: FeedbackResult = { ok: false, error: 'unknown_decision', message: `no decision ${String(input.decisionId)}` }
  if (!Number.isSafeInteger(input.decisionId) || input.decisionId < 1) return unknown
  const at = input.at ?? Math.floor(Date.now() / 1000)
  const result = setFeedback(getDb(), input.decisionId, value, input.source as FeedbackSource, at)
  if (result === null) return unknown
  return { ok: true, decision_id: input.decisionId, value, previous: result.previous }
}
