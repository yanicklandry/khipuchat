// Command-line creation, operator approve and cancel, and finalization of executed runs
// (Req 4.12, 6.4, 8.6, 10.4, 10.6). Part of the run service (run-service.ts).
import { admit } from './admission'
import { toCompletion, type ExecOutcome } from './executor'
import { isReportable } from './report-content'
import { admittedTransition, configVersion, formatRunLogLine, limitLookups, offerExpired, RunServiceError, type RunServiceDeps } from './run-context'
import { hasLocalRunning } from './run-queries'
import { complete, getRun, insertRun, transition, type Completion } from './run-store'
import { executesHere } from './settings'
import { paramsHash } from './params-schema'
import type { ActionRun, RunReason } from './types'

export interface RunOps {
  /** foreground: inserted as running with executor 'cli' (the caller executes it); queue: queued for the daemon */
  createFromCli(actionId: string, rawParams: unknown, mode: 'foreground' | 'queue'): ActionRun
  approveAwaiting(runId: number): ActionRun
  cancel(runId: number): ActionRun
  /** records the outcome of a run this executor claimed; null when it no longer owns the run */
  finalize(runId: number, executor: string, outcome: ExecOutcome): ActionRun | null
  /** fails a claimed run without executing it (definition gone, params no longer valid) */
  failClaimed(runId: number, executor: string, reason: RunReason, detail: string | null): ActionRun | null
}

export function createRunOps(deps: RunServiceDeps, tx: <T>(fn: () => T) => T): RunOps {
  const { db, registry, log } = deps
  const get = (id: number): ActionRun => {
    const run = getRun(db, id)
    if (run === null) throw new RunServiceError('unknown_run', `run ${id} does not exist`)
    return run
  }
  const finish = (runId: number, executor: string, c: Omit<Completion, 'report_state'>): ActionRun | null => {
    const run = getRun(db, runId)
    if (run === null) return null
    const report = isReportable({ status: c.status, approved_by: run.approved_by }, registry.current().get(run.action_id)) ? 'pending' : 'none'
    if (!complete(db, runId, executor, { ...c, report_state: report }, deps.nowS())) return null
    const done = getRun(db, runId)
    if (done !== null) log(formatRunLogLine(done))
    return done
  }

  return {
    createFromCli: (actionId, rawParams, mode) => tx(() => {
      const snap = registry.current()
      const def = snap.get(actionId)
      if (def === null) throw new RunServiceError('unknown_action', `no action "${actionId}" in ${snap.settings.configPath}`)
      const now = deps.nowS()
      const a = admit({ definition: def, rawParams, nowS: now, approvedAt: null, suggestedAt: null, checkApprovalAge: false, ...limitLookups(db, null) })
      const who = { approved_by: 'cli' as const, approved_at: now }
      const foreground = mode === 'foreground' && a.status === 'queued' && executesHere(def.runsOn, snap.settings)
      if (foreground && hasLocalRunning(db, def.runsOn)) throw new RunServiceError('busy', 'another run is in progress on this host; try again later or use --queue')
      const t = admittedTransition(a, who, now, def)
      const id = insertRun(db, {
        action_id: def.id, params: rawParams, params_hash: a.status === 'queued' ? a.paramsHash : paramsHash(rawParams), source: 'cli', decision_id: null,
        decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: def.runsOn, timeout_s: def.timeoutS,
        config_version: configVersion(registry),
      }, foreground ? { ...t, status: 'running', executor: 'cli', started_at: now, policy: 'ask-first' } : { ...t, policy: 'ask-first' }, now)
      if (id === null) throw new Error('could not record the run')
      const run = get(id)
      if (run.status !== 'running') log(formatRunLogLine(run))
      return run
    }),

    approveAwaiting: (runId) => tx(() => {
      const run = get(runId)
      if (run.status !== 'awaiting_approval') throw new RunServiceError('not_awaiting', `run ${runId} is ${run.status}, not awaiting approval`)
      const def = registry.current().get(run.action_id)
      const now = deps.nowS()
      if (def !== null && offerExpired(run, def, now)) {
        // Expired, not approved: returned (not thrown) so the transaction keeps the change.
        transition(db, run.id, ['awaiting_approval'], { status: 'expired', reason: 'offer_expired', report_state: 'none' }, now)
        const expired = get(run.id)
        log(formatRunLogLine(expired))
        return expired
      }
      const a = admit({ definition: def, rawParams: run.params, nowS: now, approvedAt: now, suggestedAt: null, checkApprovalAge: true, ...limitLookups(db, run.id) })
      if (!transition(db, run.id, ['awaiting_approval'], admittedTransition(a, { approved_by: 'cli', approved_at: now }, now, def), now)) {
        throw new RunServiceError('not_awaiting', `run ${runId} is no longer awaiting approval`)
      }
      const done = get(run.id)
      log(formatRunLogLine(done))
      return done
    }),

    cancel: (runId) => tx(() => {
      const run = get(runId)
      if (!transition(db, run.id, ['awaiting_approval', 'queued'], { status: 'cancelled', reason: 'cancelled_by_operator', report_state: 'none' }, deps.nowS())) {
        throw new RunServiceError('not_cancellable', `run ${runId} is ${run.status}; only runs awaiting approval or queued can be cancelled`)
      }
      const done = get(run.id)
      log(formatRunLogLine(done))
      return done
    }),

    finalize: (runId, executor, outcome) => finish(runId, executor, toCompletion(outcome)),

    failClaimed: (runId, executor, reason, detail) => finish(runId, executor, {
      status: 'failed', reason, detail, exit_code: null, duration_ms: null, stdout_tail: null, stderr_tail: null, result_url: null, result_summary: null,
    }),
  }
}
