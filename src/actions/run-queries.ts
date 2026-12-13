// Claims, limit queries, listings, report marking, and retention on action_runs (Req 6.1 to
// 6.3, 8.5, 9.7). Split from run-store.ts to keep files small; same table, same rules.
import type Database from 'better-sqlite3-multiple-ciphers'
import { toRun, type RunRow } from './run-store'
import type { ActionRun, RunStatus, RunsOn } from './types'

/** Executors that run on this host's daemon or CLI (laptop agents are separate machines). */
const LOCAL_EXECUTOR = "(executor = 'cli' OR executor LIKE 'daemon:%')"

/**
 * Atomically moves the oldest queued run for `host` to running under `executor`, but only while
 * no other daemon or CLI run is running on that host (one run at a time per host, Req 6.3).
 */
export function claimNextQueued(db: Database.Database, host: RunsOn, executor: string, actionIds: readonly string[] | null, nowS: number): ActionRun | null {
  if (actionIds !== null && actionIds.length === 0) return null
  const filter = actionIds === null ? '' : `AND action_id IN (${actionIds.map(() => '?').join(', ')})`
  const serial = executor.startsWith('laptop:') ? '' : `AND NOT EXISTS (SELECT 1 FROM action_runs r WHERE r.status = 'running' AND r.target_host = ? AND ${LOCAL_EXECUTOR.replace(/executor/g, 'r.executor')})`
  const args: unknown[] = [executor, nowS, nowS, host, ...(actionIds ?? [])]
  if (serial !== '') args.push(host)
  const row = db.prepare(`UPDATE action_runs SET status = 'running', executor = ?, started_at = ?, updated_at = ?
    WHERE id = (SELECT id FROM action_runs WHERE status = 'queued' AND target_host = ? ${filter} ORDER BY queued_at, id LIMIT 1)
      AND status = 'queued' ${serial}
    RETURNING *`).get(...args) as RunRow | undefined
  return row === undefined ? null : toRun(row)
}

/** Runs of an action admitted (queued) since `sinceS`, whatever their status now (hourly limit, Req 6.1). */
export function countQueuedSince(db: Database.Database, actionId: string, sinceS: number): number {
  return db.prepare('SELECT COUNT(*) FROM action_runs WHERE action_id = ? AND queued_at IS NOT NULL AND queued_at >= ?').pluck().get(actionId, sinceS) as number
}

/** A queued or running run with the same params, or one that succeeded within the window (Req 6.2). */
export function findRecentSame(db: Database.Database, actionId: string, paramsHash: string, sinceS: number, excludeId: number | null): ActionRun | null {
  const row = db.prepare(`SELECT * FROM action_runs WHERE action_id = ? AND params_hash = ? AND id != ?
      AND (status IN ('queued', 'running') OR (status = 'succeeded' AND queued_at >= ?))
    ORDER BY id DESC LIMIT 1`).get(actionId, paramsHash, excludeId ?? -1, sinceS) as RunRow | undefined
  return row === undefined ? null : toRun(row)
}

export function hasLocalRunning(db: Database.Database, host: RunsOn): boolean {
  return db.prepare(`SELECT 1 FROM action_runs WHERE status = 'running' AND target_host = ? AND ${LOCAL_EXECUTOR} LIMIT 1`).get(host) !== undefined
}

export interface RunFilter { readonly actionId?: string; readonly status?: RunStatus; readonly limit: number }
/** Newest first. */
export function listRuns(db: Database.Database, filter: RunFilter): ActionRun[] {
  const where: string[] = []
  const args: unknown[] = []
  if (filter.actionId !== undefined) { where.push('action_id = ?'); args.push(filter.actionId) }
  if (filter.status !== undefined) { where.push('status = ?'); args.push(filter.status) }
  const sql = `SELECT * FROM action_runs ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`
  return (db.prepare(sql).all(...args, filter.limit) as RunRow[]).map(toRun)
}

/** Oldest first. */
export function listByStatus(db: Database.Database, status: RunStatus, limit: number): ActionRun[] {
  return (db.prepare('SELECT * FROM action_runs WHERE status = ? ORDER BY id LIMIT ?').all(status, limit) as RunRow[]).map(toRun)
}

/** Awaiting rows past their offer age: the limit per action id, `defaultLimitS` for any other action. Oldest first. */
export function listStaleOffers(db: Database.Database, limits: ReadonlyMap<string, number>, defaultLimitS: number, nowS: number, limit: number): ActionRun[] {
  const cases = [...limits.keys()].map(() => 'WHEN ? THEN ?').join(' ')
  const age = limits.size === 0 ? '?' : `CASE action_id ${cases} ELSE ? END`
  const args = [...[...limits].flat(), defaultLimitS]
  const sql = `SELECT * FROM action_runs WHERE status = 'awaiting_approval' AND COALESCE(suggested_at, created_at) + ${age} < ? ORDER BY id LIMIT ?`
  return (db.prepare(sql).all(...args, nowS, limit) as RunRow[]).map(toRun)
}

export function listPendingReports(db: Database.Database, limit: number): ActionRun[] {
  return (db.prepare("SELECT * FROM action_runs WHERE report_state = 'pending' ORDER BY id LIMIT ?").all(limit) as RunRow[]).map(toRun)
}

export function markReported(db: Database.Database, id: number, notificationId: number | null, nowS: number): void {
  db.prepare("UPDATE action_runs SET report_state = 'sent', report_notification_id = ?, updated_at = ? WHERE id = ? AND report_state = 'pending'")
    .run(notificationId, nowS, id)
}

/** Deletes final rows older than the cutoff whose report is not pending (Req 8.5). */
export function pruneRuns(db: Database.Database, cutoffS: number): number {
  return db.prepare(`DELETE FROM action_runs WHERE created_at < ? AND report_state != 'pending'
    AND status IN ('succeeded', 'failed', 'timed_out', 'interrupted', 'rejected', 'skipped', 'expired', 'cancelled')`).run(cutoffS).changes
}
