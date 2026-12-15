// Every write and lookup on action_runs (Req 4.10, 5.6, 8.1, 8.2). Transitions and completions
// are guarded on the current status (and executor), so a final row never changes again.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { JsonValue } from '../triage/types'
import { isFinalStatus } from './types'
import type {
  ActionPolicy, ActionRun, ApprovedBy, DecisionOutcomeRef, Params, ReportState, RunReason, RunSource, RunStatus, RunsOn,
} from './types'

export interface NewRun {
  readonly action_id: string; readonly params: unknown; readonly params_hash: string
  readonly source: RunSource; readonly decision_id: number | null; readonly decision_outcome: DecisionOutcomeRef | null
  readonly approval_id: number | null; readonly notification_id: number | null; readonly suggested_at: number | null
  readonly target_host: RunsOn; readonly timeout_s: number; readonly config_version: string
}
export interface Transition {
  readonly status: RunStatus; readonly reason?: RunReason | null; readonly detail?: string | null
  readonly policy?: ActionPolicy; readonly approved_by?: ApprovedBy; readonly approved_at?: number
  readonly approval_id?: number; readonly notification_id?: number; readonly params?: Params; readonly queued_at?: number
  readonly executor?: string; readonly started_at?: number
  readonly report_state?: ReportState
}
export interface Completion {
  readonly status: 'succeeded' | 'failed' | 'timed_out' | 'interrupted'; readonly reason: RunReason | null; readonly detail: string | null
  readonly exit_code: number | null; readonly duration_ms: number | null; readonly stdout_tail: string | null; readonly stderr_tail: string | null
  readonly result_url: string | null; readonly result_summary: string | null; readonly report_state: ReportState
}

export const TAIL_MAX = 2000
/** Validated params are at most about 5.5k JSON characters (10 values of 256, escaped); untrusted input can be larger. */
const PARAMS_MAX = 16_000
const tail = (s: string | null): string | null => (s === null ? null : s.slice(-TAIL_MAX))
const clip = (s: string | null | undefined, n: number): string | null => (s === null || s === undefined ? null : s.slice(0, n))

/** Stored params: JSON up to PARAMS_MAX characters, else a marker (untrusted input can be large). */
export function paramsJson(params: unknown): string {
  let text: string | undefined
  try { text = JSON.stringify(params) } catch { text = undefined }
  if (text === undefined) return '{"(unserializable)":true}'
  return text.length <= PARAMS_MAX ? text : '{"(truncated)":true}'
}

type Row = Omit<ActionRun, 'params'> & { params_json: string }
const toRun = (r: Row): ActionRun => {
  const { params_json: json, ...rest } = r
  let params: Record<string, JsonValue> = {}
  try { params = JSON.parse(json) as Record<string, JsonValue> } catch { params = {} }
  return { ...rest, params }
}

export function insertRun(db: Database.Database, run: NewRun, initial: Transition, nowS: number): number | null {
  const info = db.prepare(`INSERT INTO action_runs (action_id, params_json, params_hash, source, decision_id, decision_outcome, approval_id,
      notification_id, policy, approved_by, approved_at, suggested_at, target_host, executor, status, status_reason, status_detail,
      timeout_s, queued_at, started_at, finished_at, config_version, report_state, created_at, updated_at)
    VALUES (@action_id, @params_json, @params_hash, @source, @decision_id, @decision_outcome, @approval_id, @notification_id, @policy,
      @approved_by, @approved_at, @suggested_at, @target_host, @executor, @status, @status_reason, @status_detail, @timeout_s, @queued_at,
      @started_at, @finished_at, @config_version, @report_state, @now, @now)
    ON CONFLICT DO NOTHING`).run({
    action_id: run.action_id.slice(0, 64), params_json: paramsJson(initial.params ?? run.params), params_hash: run.params_hash, source: run.source,
    decision_id: run.decision_id, decision_outcome: run.decision_outcome, approval_id: initial.approval_id ?? run.approval_id,
    notification_id: initial.notification_id ?? run.notification_id, policy: initial.policy ?? null, approved_by: initial.approved_by ?? null,
    approved_at: initial.approved_at ?? null, suggested_at: run.suggested_at, target_host: run.target_host, executor: initial.executor ?? null,
    status: initial.status, status_reason: initial.reason ?? null, status_detail: clip(initial.detail, 200), timeout_s: run.timeout_s,
    queued_at: initial.queued_at ?? null, started_at: initial.started_at ?? null,
    finished_at: isFinalStatus(initial.status) ? nowS : null, config_version: run.config_version,
    report_state: initial.report_state ?? 'none', now: nowS,
  })
  return info.changes === 0 ? null : Number(info.lastInsertRowid)
}

export function getRun(db: Database.Database, id: number): ActionRun | null {
  const r = db.prepare('SELECT * FROM action_runs WHERE id = ?').get(id) as Row | undefined
  return r === undefined ? null : toRun(r)
}

export function getRunByApproval(db: Database.Database, approvalId: number): ActionRun | null {
  const r = db.prepare('SELECT * FROM action_runs WHERE approval_id = ?').get(approvalId) as Row | undefined
  return r === undefined ? null : toRun(r)
}

/** The first row of any source for a decision and action (the verdict row when present). */
export function findVerdictRun(db: Database.Database, decisionId: number, actionId: string): ActionRun | null {
  const r = db.prepare(`SELECT * FROM action_runs WHERE decision_id = ? AND action_id = ?
    ORDER BY CASE source WHEN 'verdict' THEN 0 ELSE 1 END, id LIMIT 1`).get(decisionId, actionId) as Row | undefined
  return r === undefined ? null : toRun(r)
}

const COLUMNS: ReadonlyArray<[keyof Transition, string]> = [
  ['reason', 'status_reason'], ['detail', 'status_detail'], ['policy', 'policy'], ['approved_by', 'approved_by'], ['approved_at', 'approved_at'],
  ['approval_id', 'approval_id'], ['notification_id', 'notification_id'], ['params', 'params_json'], ['queued_at', 'queued_at'],
  ['executor', 'executor'], ['started_at', 'started_at'], ['report_state', 'report_state'],
]

/** Moves a row from one of `from` to `to.status`; false when the row is not in `from` (or the update conflicts). */
export function transition(db: Database.Database, id: number, from: readonly RunStatus[], to: Transition, nowS: number): boolean {
  const sets = ['status = @status', 'updated_at = @now']
  const values: Record<string, unknown> = { id, status: to.status, now: nowS }
  for (const [key, column] of COLUMNS) {
    const v = to[key]
    if (v === undefined) continue
    sets.push(`${column} = @${column}`)
    values[column] = key === 'params' ? paramsJson(v) : key === 'detail' ? clip(v as string | null, 200) : v
  }
  if (isFinalStatus(to.status)) sets.push('finished_at = COALESCE(finished_at, @now)')
  const placeholders = from.map((_, i) => `@from${i}`)
  from.forEach((s, i) => { values[`from${i}`] = s })
  try {
    return db.prepare(`UPDATE action_runs SET ${sets.join(', ')} WHERE id = @id AND status IN (${placeholders.join(', ')})`).run(values).changes > 0
  } catch (err) {
    if ((err as { code?: string }).code === 'SQLITE_CONSTRAINT_UNIQUE') return false
    throw err
  }
}

/** Final status of an executing run; only from running and only by the executor that claimed it. */
export function complete(db: Database.Database, id: number, executor: string, done: Completion, nowS: number): boolean {
  return db.prepare(`UPDATE action_runs SET status = @status, status_reason = @reason, status_detail = @detail, exit_code = @exit_code,
      duration_ms = @duration_ms, stdout_tail = @stdout_tail, stderr_tail = @stderr_tail, result_url = @result_url,
      result_summary = @result_summary, report_state = @report_state, finished_at = @now, updated_at = @now
    WHERE id = @id AND status = 'running' AND executor = @executor`).run({
    id, executor, status: done.status, reason: done.reason, detail: clip(done.detail, 200), exit_code: done.exit_code, duration_ms: done.duration_ms,
    stdout_tail: tail(done.stdout_tail), stderr_tail: tail(done.stderr_tail), result_url: clip(done.result_url, 500),
    result_summary: clip(done.result_summary, 200), report_state: done.report_state, now: nowS,
  }).changes > 0
}

export { toRun, type Row as RunRow }

/** Records the process group and leader identity of a run this executor is running (orphans.ts). */
export function recordProcess(db: Database.Database, id: number, executor: string, pgid: number, start: string, nowS: number): boolean {
  return db.prepare(`UPDATE action_runs SET proc_pgid = ?, proc_start = ?, updated_at = ?
    WHERE id = ? AND status = 'running' AND executor = ?`).run(pgid, start.slice(0, 200), nowS, id, executor).changes > 0
}

/**
 * Takes over a running row left by another executor, so exactly one process stops its command
 * and records it; false when the row is no longer running under `fromExecutor`.
 */
export function takeOverRunning(db: Database.Database, id: number, fromExecutor: string, toExecutor: string, nowS: number): boolean {
  return db.prepare(`UPDATE action_runs SET executor = ?, updated_at = ? WHERE id = ? AND status = 'running' AND executor = ?`)
    .run(toExecutor, nowS, id, fromExecutor).changes > 0
}
