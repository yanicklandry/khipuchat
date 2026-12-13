// One dispatcher tick (Req 1.3, 4.1, 5.2, 5.4, 6.1 to 6.3, 11.4): verdict intake, one presence
// read, bucket release, gating of pending rows, then sequential delivery of up to 10 due rows,
// critical first. Request rows queued by other processes are plain pending rows here.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { PresenceSnapshot } from '../presence/types'
import { releaseBuckets } from './collapse'
import { deliverRow, type DeliverDeps } from './deliver'
import { decideGate } from './gate'
import { gateCounts } from './gate-counts'
import { intakeVerdicts } from './intake-verdicts'
import { quietState, resolveZone } from './quiet-hours'
import { readPresenceSafely } from './routing'
import { listByStatus, listDue, resetInterruptedSends, transition } from './store'
import type { NotificationRow } from './types'

export const GATE_BATCH = 200
export const DELIVER_BATCH = 10

export interface DispatcherDeps extends Omit<DeliverDeps, 'presence'> {
  /** the presence reader; read once per tick */
  readonly readPresence: () => PresenceSnapshot | null
  readonly serverZone: string
}

export interface TickResult { readonly intake: number; readonly released: number; readonly gated: number; readonly delivered: number }

export const tickHadWork = (r: TickResult): boolean => r.intake > 0 || r.released > 0 || r.gated > 0 || r.delivered > 0

function gatePending(deps: DispatcherDeps, db: Database.Database, snapshot: PresenceSnapshot | null, now: number): number {
  const pending = listByStatus(db, 'pending', GATE_BATCH)
  if (pending.length === 0) return 0
  const file = deps.config.file
  const quiet = file.quiet_hours === null ? { active: false, endsAt: null }
    : quietState(file.quiet_hours, resolveZone(file.quiet_hours, snapshot, file.default_timezone, deps.serverZone), now)
  for (const row of pending) {
    const decision = decideGate(row, gateCounts(db, row, file.collapse, now), quiet, file.collapse, now)
    if (decision.kind === 'queue') {
      transition(db, row.id, { status: 'queued', due_at: now, bucket: null, release_at: null, next_attempt_at: null }, now)
    } else if (decision.kind === 'suppress') {
      transition(db, row.id, { status: 'suppressed', status_reason: decision.reason }, now)
      deps.log(`[notify] suppressed #${row.id} ${decision.reason}`)
    } else {
      transition(db, row.id, { status: 'deferred', status_reason: decision.bucket.startsWith('burst:') ? 'burst' : decision.bucket, bucket: decision.bucket, release_at: decision.releaseAt }, now)
      deps.log(`[notify] deferred #${row.id} bucket=${decision.bucket} until=${new Date(decision.releaseAt * 1000).toISOString()}`)
    }
  }
  return pending.length
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error')

/** One step's failure is logged and does not stop the others (critical deliveries included). */
function step<T>(deps: DispatcherDeps, name: string, fallback: T, fn: () => T): T {
  try {
    return fn()
  } catch (err) {
    deps.log(`[notify] ${name} error: ${errName(err)}`)
    return fallback
  }
}

export async function runTick(deps: DispatcherDeps): Promise<TickResult> {
  const { db } = deps
  const intake = step(deps, 'intake', { examined: 0, inserted: 0, advanced: false }, () => intakeVerdicts({ db, file: deps.config.file, nowS: deps.nowS, log: deps.log }))
  const snapshot = readPresenceSafely(deps.readPresence)
  const now = deps.nowS()
  for (const id of step(deps, 'requeue', [] as readonly number[], () => resetInterruptedSends(db, now))) deps.log(`[notify] resend after interrupted send #${id}`)
  const released = step(deps, 'release', { released: 0, summaries: [] as readonly number[] }, () => releaseBuckets(db, now, deps.log))
  const gated = step(deps, 'gate', 0, () => gatePending(deps, db, snapshot, now))
  const due = step(deps, 'due', [] as readonly NotificationRow[], () => listDue(db, deps.nowS(), DELIVER_BATCH))
  const deliverDeps: DeliverDeps = { ...deps, presence: () => snapshot }
  for (const row of due) {
    try {
      await deliverRow(deliverDeps, row)
    } catch (err) {
      // A row that throws must not block every later delivery: it fails, the rest go on.
      deps.log(`[notify] failed #${row.id} internal error: ${errName(err)}`)
      try { transition(db, row.id, { status: 'failed', status_reason: 'internal_error', next_attempt_at: null }, deps.nowS()) } catch { /* logged above */ }
    }
  }
  return { intake: intake.advanced ? Math.max(1, intake.examined) : 0, released: released.released, gated, delivered: due.length }
}
