// Admission guards, identical for every source (Req 2.4, 2.5, 2.7, 4.7, 4.9, 5.5, 6.1, 6.2, 6.4).
// Pure: the limit lookups are injected.
import { buildArgs } from './invocation'
import { paramsHash, validateParams } from './params-schema'
import type { ActionDefinition, Params, RunReason } from './types'

export interface AdmissionInput {
  readonly definition: ActionDefinition | null
  readonly rawParams: unknown
  readonly nowS: number
  /** approval time; null for auto and command-line runs */
  readonly approvedAt: number | null
  /** verdict time, checked for auto suggestions only */
  readonly suggestedAt: number | null
  readonly checkApprovalAge: boolean
  readonly checkSuggestionAge?: boolean
  readonly recentQueuedCount: (actionId: string, sinceS: number) => number
  readonly recentSame: (actionId: string, paramsHash: string, sinceS: number) => boolean
}
export type AdmissionResult =
  | { readonly status: 'queued'; readonly params: Params; readonly paramsHash: string }
  | { readonly status: 'rejected' | 'skipped' | 'expired'; readonly reason: RunReason; readonly detail: string | null }

const HOUR_S = 3600

export function formatAge(s: number): string {
  if (s < 120) return `${Math.max(0, Math.round(s))} s`
  if (s < 7200) return `${Math.round(s / 60)} min`
  return `${Math.round(s / 3600)} h`
}

/**
 * Order: unknown or disabled action, approval age, stale auto suggestion, parameter validation,
 * option-like values, duplicate window, hourly limit.
 */
export function admit(input: AdmissionInput): AdmissionResult {
  const def = input.definition
  if (def === null) return { status: 'rejected', reason: 'unknown_action', detail: null }
  if (!def.enabled) return { status: 'rejected', reason: 'disabled', detail: null }
  if (input.checkApprovalAge) {
    const age = input.approvedAt === null ? Infinity : input.nowS - input.approvedAt
    if (age > def.approvalMaxAgeS) return { status: 'expired', reason: 'approval_expired', detail: `approved ${formatAge(age)} ago, limit ${formatAge(def.approvalMaxAgeS)}` }
  }
  if (input.checkSuggestionAge === true && input.suggestedAt !== null && input.nowS - input.suggestedAt > def.approvalMaxAgeS) {
    return { status: 'expired', reason: 'stale_suggestion', detail: `suggested ${formatAge(input.nowS - input.suggestedAt)} ago` }
  }
  const check = validateParams(def.params, input.rawParams)
  if (!check.ok) return { status: 'rejected', reason: 'invalid_params', detail: check.failing.join(', ') }
  const optionLike = buildArgs(def.args, check.params).failing
  if (optionLike.length > 0) return { status: 'rejected', reason: 'option_like_value', detail: optionLike.join(', ') }
  const hash = paramsHash(check.params)
  if (def.dedupeWindowS > 0 && input.recentSame(def.id, hash, input.nowS - def.dedupeWindowS)) return { status: 'skipped', reason: 'duplicate', detail: null }
  if (input.recentQueuedCount(def.id, input.nowS - HOUR_S) >= def.maxRunsPerHour) return { status: 'rejected', reason: 'rate_limited', detail: `limit ${def.maxRunsPerHour} per hour` }
  return { status: 'queued', params: check.params, paramsHash: hash }
}
