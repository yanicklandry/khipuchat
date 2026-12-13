// Expiry, interruption, and retention (Req 4.8, 8.3, 8.5, 12.6, 12.7). Only the sweeper expires,
// interrupts, and prunes rows.
import type Database from 'better-sqlite3-multiple-ciphers'
import { isReportable } from './report-content'
import { formatRunLogLine, parseDaemonExecutor } from './run-context'
import { listByStatus, listStaleOffers, pruneRuns } from './run-queries'
import { getRun, transition, type Transition } from './run-store'
import type { RegistrySource } from './registry'
import type { ActionRun, RunReason } from './types'

export interface Sweeper {
  /** startup: this daemon's earlier running rows (crash or restart) => interrupted, never re-executed (Req 8.3) */
  interruptOwnRunning(): number
  /** awaiting rows past their offer age limit => expired offer_expired, not reported (Req 4.8) */
  expireOffers(): number
  /** server: queued laptop rows past the claim limit => expired not_claimed (Req 12.6) */
  expireUnclaimedLaptop(): number
  /** running rows of other executors (a crashed CLI, another daemon, a laptop) past timeout + 60 s => interrupted lost (Req 12.7) */
  interruptOverdue(): number
  /** retention, at most hourly (Req 8.5) */
  prune(): number
}
export interface SweeperDeps {
  readonly db: Database.Database
  readonly registry: RegistrySource
  readonly nowS: () => number
  readonly log: (line: string) => void
  /** this process's `daemon:<host>:<pid>:<nonce>` (daemonExecutor) */
  readonly executor: string
  /** whether a pid belongs to a live process; default process.kill(pid, 0) */
  readonly isAlive?: (pid: number) => boolean
}

const SCAN = 500
const LOST_GRACE_S = 60
const PRUNE_EVERY_S = 3600

const defaultAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM' }
}

export function createSweeper(deps: SweeperDeps): Sweeper {
  const { db, registry, log } = deps
  const isAlive = deps.isAlive ?? defaultAlive
  let lastPrune = -Infinity
  const move = (run: ActionRun, from: ActionRun['status'], status: 'expired' | 'interrupted', reason: RunReason): boolean => {
    const reportable = isReportable({ status, approved_by: run.approved_by }, registry.current().get(run.action_id))
    const to: Transition = { status, reason, report_state: reportable ? 'pending' : 'none' }
    if (!transition(db, run.id, [from], to, deps.nowS())) return false
    const done = getRun(db, run.id)
    if (done !== null) log(formatRunLogLine(done))
    return true
  }
  const count = (rows: readonly ActionRun[], fn: (r: ActionRun) => boolean): number => rows.filter(fn).length

  return {
    interruptOwnRunning: () => {
      const own = parseDaemonExecutor(deps.executor)
      if (own === null) return 0
      return count(listByStatus(db, 'running', SCAN), (r) => {
        const other = parseDaemonExecutor(r.executor)
        // Only rows of daemons on this host (same pid namespace): our own pid is a previous life of
        // this daemon (nothing has started yet), a dead pid a crashed one. Rows of other hosts or
        // containers are left to interruptOverdue, since their pids mean nothing here.
        if (other === null || other.host !== own.host || other.nonce === own.nonce) return false
        if (other.pid !== own.pid && isAlive(other.pid)) return false
        return move(r, 'running', 'interrupted', 'daemon_restart')
      })
    },
    expireOffers: () => {
      const snap = registry.current()
      const limits = new Map(snap.actions.map((a) => [a.id, a.offerMaxAgeS]))
      return count(listStaleOffers(db, limits, 86_400, deps.nowS(), SCAN), (r) => move(r, 'awaiting_approval', 'expired', 'offer_expired'))
    },
    expireUnclaimedLaptop: () => {
      if (registry.settings.profile !== 'server') return 0
      const now = deps.nowS()
      return count(listByStatus(db, 'queued', SCAN), (r) =>
        r.target_host === 'laptop' && (r.queued_at ?? r.created_at) + registry.settings.laptopClaimTtlS < now && move(r, 'queued', 'expired', 'not_claimed'))
    },
    interruptOverdue: () => {
      const now = deps.nowS()
      return count(listByStatus(db, 'running', SCAN), (r) =>
        r.executor !== deps.executor && (r.started_at ?? r.created_at) + r.timeout_s + LOST_GRACE_S < now && move(r, 'running', 'interrupted', 'lost'))
    },
    prune: () => {
      const now = deps.nowS()
      if (now - lastPrune < PRUNE_EVERY_S) return 0
      lastPrune = now
      const n = pruneRuns(db, now - registry.settings.retentionDays * 86_400)
      if (n > 0) log(`[actions] pruned ${n} runs older than ${registry.settings.retentionDays} days`)
      return n
    },
  }
}
