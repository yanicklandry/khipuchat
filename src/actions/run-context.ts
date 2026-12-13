// Helpers shared by the run service operations: limit lookups, admission to transition, the
// run log line. Internal to src/actions.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { AdmissionResult } from './admission'
import { isReportable } from './report-content'
import type { RegistrySource } from './registry'
import { countQueuedSince, findRecentSame } from './run-queries'
import type { Transition } from './run-store'
import type { ActionDefinition, ActionRun, ApprovedBy, DecisionOutcomeRef } from './types'
import type { SuggestedAction } from '../triage/types'

/** What the run service needs to know about a triage decision; null when unknown or pruned. */
export interface DecisionInfo { readonly outcome: DecisionOutcomeRef | null; readonly action: SuggestedAction | null }

export interface RunServiceDeps {
  readonly db: Database.Database
  readonly registry: RegistrySource
  readonly nowS: () => number
  readonly log: (line: string) => void
  /** default: no decision is known */
  readonly lookupDecision?: (decisionId: number) => DecisionInfo | null
}

export type RunServiceErrorCode = 'unknown_run' | 'not_awaiting' | 'not_cancellable' | 'unknown_action' | 'busy'
export class RunServiceError extends Error {
  constructor(readonly code: RunServiceErrorCode, message: string) {
    super(message)
    this.name = 'RunServiceError'
  }
}

export function limitLookups(db: Database.Database, excludeId: number | null): {
  readonly recentQueuedCount: (actionId: string, sinceS: number) => number
  readonly recentSame: (actionId: string, hash: string, sinceS: number) => boolean
} {
  return {
    recentQueuedCount: (id, since) => countQueuedSince(db, id, since),
    recentSame: (id, hash, since) => findRecentSame(db, id, hash, since, excludeId) !== null,
  }
}

export interface Approver { readonly approved_by: ApprovedBy; readonly approved_at: number; readonly approval_id?: number; readonly notification_id?: number }

/** The row change for an admission result; final rows get a pending report when reportable. */
export function admittedTransition(a: AdmissionResult, who: Approver | null, nowS: number, def: ActionDefinition | null): Transition {
  const by = who === null ? {} : { approved_by: who.approved_by, approved_at: who.approved_at, approval_id: who.approval_id, notification_id: who.notification_id }
  if (a.status === 'queued') return { status: 'queued', params: a.params, queued_at: nowS, ...by }
  const reportable = isReportable({ status: a.status, approved_by: who?.approved_by ?? null }, def)
  return { status: a.status, reason: a.reason, detail: a.detail, ...by, report_state: reportable ? 'pending' : 'none' }
}

/** An awaiting suggestion past its action's offer age limit (Req 4.8). */
export function offerExpired(run: Pick<ActionRun, 'suggested_at' | 'created_at'>, def: Pick<ActionDefinition, 'offerMaxAgeS'>, nowS: number): boolean {
  return (run.suggested_at ?? run.created_at) + def.offerMaxAgeS < nowS
}

/** `daemon:<host>:<pid>:<boot nonce>`: unique per daemon process, even across containers with the same pids. */
export function daemonExecutor(host: string, pid: number, nonce: string): string {
  return `daemon:${host}:${pid}:${nonce}`
}
export function parseDaemonExecutor(executor: string | null): { readonly host: string; readonly pid: number; readonly nonce: string } | null {
  const m = /^daemon:(.*):(\d+):([0-9a-f]+)$/.exec(executor ?? '')
  return m === null ? null : { host: m[1], pid: Number(m[2]), nonce: m[3] }
}

export const configVersion = (registry: RegistrySource): string => registry.current().fingerprint ?? 'none'

/** `[actions] run <id> <action> <status> reason=... source=... host=... duration=...`: never params, output, or secrets (Req 8.6). */
export function formatRunLogLine(run: ActionRun): string {
  return `[actions] run ${run.id} ${run.action_id} ${run.status} reason=${run.status_reason ?? 'none'} source=${run.source} host=${run.target_host} duration=${run.duration_ms === null ? 'none' : `${run.duration_ms}ms`}`
}
