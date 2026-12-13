/**
 * Daemon-side wiring of the event stream, so watch.ts stays thin: the cycle runner
 * (origin scope, sync time write, event report and signal) and the event retention
 * service (first DAEMON_SERVICES entry).
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import type { PlatformAdapter } from './platforms/types'
import type { IngestStats } from './event-types'
import type { DaemonService, DaemonServiceContext, ServiceHandle } from './daemon-services'
import { getPlatformLastSyncedAt, setPlatformLastSyncedAt } from './db'
import { runIngest } from './ingest-context'
import { notifyEventsRecorded, pruneEvents, resolveRetentionDays } from './event-bus'

export const RETENTION_INTERVAL_MS = 3_600_000

const defaultNowSeconds = (): number => Math.floor(Date.now() / 1000)

/**
 * Runs one daemon sync cycle for an adapter: incremental (`live`) when the adapter
 * has syncIncremental and the account has a sync time, else full re-read
 * (`backfill`). When the adapter call resolves, records the cycle start time as the
 * account's sync time (decision D1; the only daemon-side writer); when it rejects,
 * leaves it unchanged. Reports and signals recorded events (even if the sync time
 * write fails), then rethrows a failure.
 */
export async function runAdapterCycle(
  adapter: PlatformAdapter,
  database: Database.Database,
  options: { nowSeconds?: () => number } = {},
): Promise<IngestStats> {
  const since = getPlatformLastSyncedAt(adapter.platform, adapter.account)
  const startedAt = (options.nowSeconds ?? defaultNowSeconds)()
  const syncIncremental = adapter.syncIncremental
  const useIncremental = syncIncremental !== undefined && since !== null
  const outcome = await runIngest(useIncremental ? 'live' : 'backfill', () =>
    useIncremental
      ? syncIncremental.call(adapter, database, new Date(since * 1000))
      : adapter.runBackfill(database))
  try {
    if (outcome.ok) setPlatformLastSyncedAt(adapter.platform, adapter.account, startedAt)
  } finally {
    reportCycleEvents(adapter, outcome.stats)
  }
  if (!outcome.ok) throw outcome.error
  return outcome.stats
}

/** Logs and signals a cycle's events; does nothing when the cycle recorded none. */
export function reportCycleEvents(adapter: PlatformAdapter, stats: IngestStats): void {
  const total = stats.liveEvents + stats.backfillEvents
  if (total === 0 || stats.maxEventId === null) return
  console.log(`[${adapter.platform}/${adapter.account}] recorded ${stats.liveEvents} live, ${stats.backfillEvents} backfill events`)
  notifyEventsRecorded({
    platform: adapter.platform,
    account: adapter.account,
    live: stats.liveEvents,
    backfill: stats.backfillEvents,
    maxEventId: stats.maxEventId,
  })
}

/** One retention run; never throws (returns 0 after logging an error). */
export function runRetention(env: NodeJS.ProcessEnv = process.env, now?: number): number {
  try {
    const { days, warning } = resolveRetentionDays(env['EVENT_RETENTION_DAYS'])
    if (warning !== null) console.warn(warning)
    const deleted = pruneEvents({ retentionDays: days, now })
    if (deleted > 0) console.log(`[events] pruned ${deleted} events older than ${days} days`)
    return deleted
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[events] retention error: ${message}`)
    return 0
  }
}

/**
 * Runs retention at start, hourly in watch mode. Drain: in watch mode (signal
 * shutdown) starts no new run and resolves at once (runRetention is synchronous, so
 * nothing is ever in flight); in once mode runs retention once. Never declines.
 */
export const eventRetentionService: DaemonService = {
  name: 'event-retention',
  start(ctx: DaemonServiceContext): ServiceHandle {
    runRetention(ctx.env)
    const timer = ctx.mode === 'watch'
      ? setInterval(() => { runRetention(ctx.env) }, RETENTION_INTERVAL_MS)
      : null
    return {
      drain: async () => {
        if (ctx.mode === 'once') runRetention(ctx.env)
      },
      stop: () => {
        if (timer !== null) clearInterval(timer)
      },
    }
  },
}
