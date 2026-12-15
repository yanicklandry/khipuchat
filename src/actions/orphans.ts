// Commands left behind by a daemon that died while running them (crash, SIGKILL, OOM, supervisor
// restart). At startup, and for overdue rows later, the run's recorded process group is stopped
// only when its leader is still the very process the run started (same pid and start identity),
// then the row gets a final state. Never re-runs a command. Rows of other hosts are never
// touched here: their pids mean nothing on this host. A container sharing this hostname is
// treated as this host, but its identities (pid namespace) never match, so nothing is signalled.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ProcessTable } from './proc'
import { isReportable } from './report-content'
import { formatRunLogLine, parseDaemonExecutor } from './run-context'
import { listByStatus } from './run-queries'
import { complete, getRun, takeOverRunning } from './run-store'
import type { RegistrySource } from './registry'
import type { ActionRun, RunReason } from './types'

export type OrphanOutcome = 'stopped' | 'killed' | 'survived' | 'ended' | 'pid_reused' | 'leaderless' | 'not_recorded'
/** Stored in status_detail and shown in reports: fixed words only, never values. */
export const ORPHAN_DETAIL: Readonly<Record<OrphanOutcome, string>> = {
  stopped: 'command stopped',
  killed: 'command killed after the grace period',
  survived: 'command still running after kill',
  ended: 'command had already ended',
  pid_reused: 'process id reused, nothing stopped',
  leaderless: 'command group left without its leader, not stopped',
  not_recorded: 'no process recorded',
}

export interface OrphanReaper {
  /** startup: running rows of an earlier life of this daemon or of a dead daemon on this host => interrupted daemon_restart */
  reapStartup(): Promise<number>
  /** running rows of another daemon on this host past timeout + 60 s (its pid may have been reused) => interrupted lost */
  reapOverdue(): Promise<number>
}
export interface OrphanReaperDeps {
  readonly db: Database.Database
  readonly registry: RegistrySource
  readonly nowS: () => number
  readonly log: (line: string) => void
  /** this process's `daemon:<host>:<pid>:<nonce>` */
  readonly executor: string
  readonly table: ProcessTable
  /** whether a daemon pid belongs to a live process */
  readonly isAlive: (pid: number) => boolean
  /** SIGTERM to SIGKILL, default 5000 */
  readonly graceMs?: number
  readonly nowMs?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

const SCAN = 500
export const LOST_GRACE_S = 60
const POLL_MS = 100
const AFTER_KILL_MS = 2000

/** A running row of another daemon process on this host (same pid namespace), or false. */
export function isLocalDaemonRow(run: Pick<ActionRun, 'executor'>, ownExecutor: string): boolean {
  const own = parseDaemonExecutor(ownExecutor)
  const other = parseDaemonExecutor(run.executor)
  return own !== null && other !== null && other.host === own.host && other.nonce !== own.nonce
}

export function createOrphanReaper(deps: OrphanReaperDeps): OrphanReaper {
  const { db, table, log } = deps
  const nowMs = deps.nowMs ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms) }))
  const graceMs = deps.graceMs ?? 5000
  const own = parseDaemonExecutor(deps.executor)
  let busy = false

  async function waitGone(pgid: number, ms: number): Promise<boolean> {
    const until = nowMs() + ms
    for (;;) {
      if (!table.groupExists(pgid)) return true
      if (nowMs() >= until) return false
      await sleep(POLL_MS)
    }
  }

  async function stopIfOurs(run: ActionRun): Promise<OrphanOutcome> {
    const pgid = run.proc_pgid
    if (pgid === null || run.proc_start === null) return 'not_recorded'
    const leader = await table.identify(pgid)
    // No leader: either the command ended (a run that finished just before the crash) or only
    // children it started remain; without the leader nothing proves the group is still ours.
    if (leader === null) return table.groupExists(pgid) ? 'leaderless' : 'ended'
    if (leader.start !== run.proc_start) return 'pid_reused'
    // While the leader lives, no other process can hold this group id.
    table.signalGroup(pgid, 'SIGTERM')
    if (await waitGone(pgid, graceMs)) return 'stopped'
    const still = await table.identify(pgid)
    // The leader may have exited on SIGTERM while a child ignoring it remains: the group was
    // seen every 100 ms since, so the id cannot have been handed to another process meanwhile.
    if (still !== null && still.start !== run.proc_start) return 'stopped'
    table.signalGroup(pgid, 'SIGKILL')
    return (await waitGone(pgid, AFTER_KILL_MS)) ? 'killed' : 'survived'
  }

  /** Rows this process took over but could not record yet (database busy): retried on every pass. */
  const pending = new Map<number, { readonly reason: RunReason; outcome: OrphanOutcome | null }>()

  async function reap(run: ActionRun, reason: RunReason): Promise<boolean> {
    // Exactly one process takes the row over; a second daemon starting at the same time skips it.
    if (!pending.has(run.id) && (run.executor === null || !takeOverRunning(db, run.id, run.executor, deps.executor, deps.nowS()))) return false
    const entry = pending.get(run.id) ?? { reason, outcome: null }
    pending.set(run.id, entry)
    if (entry.outcome === null) {
      try { entry.outcome = await stopIfOurs(run) } catch { entry.outcome = 'survived' }
    }
    const outcome = entry.outcome
    try {
      const reportable = isReportable({ status: 'interrupted', approved_by: run.approved_by }, deps.registry.current().get(run.action_id))
      const recorded = complete(db, run.id, deps.executor, {
        status: 'interrupted', reason: entry.reason, detail: ORPHAN_DETAIL[outcome], exit_code: null, duration_ms: null,
        stdout_tail: null, stderr_tail: null, result_url: null, result_summary: null, report_state: reportable ? 'pending' : 'none',
      }, deps.nowS())
      pending.delete(run.id)
      const done = getRun(db, run.id)
      if (recorded && done !== null) log(formatRunLogLine(done))
      log(`[actions] run ${run.id} left running by an earlier daemon: ${ORPHAN_DETAIL[outcome]}`)
      return recorded
    } catch (err) {
      // Still running under this daemon, which holds the one-run guard: retried on the next pass.
      log(`[actions] run ${run.id} could not be recorded yet: ${err instanceof Error ? err.name : 'error'}`)
      return false
    }
  }

  async function pass(select: (r: ActionRun) => boolean, reason: RunReason): Promise<number> {
    if (busy || own === null) return 0
    busy = true
    try {
      let n = 0
      const rows = listByStatus(db, 'running', SCAN).filter((r) =>
        (r.executor === deps.executor && pending.has(r.id)) || (isLocalDaemonRow(r, deps.executor) && select(r)))
      for (const r of rows) {
        if (await reap(r, reason)) n += 1
      }
      for (const id of pending.keys()) if (!rows.some((r) => r.id === id) && getRun(db, id)?.status !== 'running') pending.delete(id)
      return n
    } finally { busy = false }
  }

  return {
    reapStartup: () => pass((r) => {
      const other = parseDaemonExecutor(r.executor)
      // Our own pid is a previous life of this daemon (nothing has started yet); a dead pid a crashed one.
      return other !== null && own !== null && (other.pid === own.pid || !deps.isAlive(other.pid))
    }, 'daemon_restart'),
    reapOverdue: () => {
      const now = deps.nowS()
      return pass((r) => (r.started_at ?? r.created_at) + r.timeout_s + LOST_GRACE_S < now, 'lost')
    },
  }
}
