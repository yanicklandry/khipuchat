// Result notifications for finished runs (Req 9.1, 9.6, 9.7). The notifier keys requests by
// (origin, key) = ('action-runner', 'run:<id>'), so a retry after a crash never sends twice.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { NotificationRequest, RequestResult } from '../notify/requests'
import { buildResultRequest, isReportable } from './report-content'
import { listPendingReports, markReported } from './run-queries'
import type { RegistrySource } from './registry'

export interface Reporter { tick(): number }
export interface ReporterDeps {
  readonly db: Database.Database
  readonly registry: RegistrySource
  readonly queue: (request: NotificationRequest) => RequestResult
  readonly nowS: () => number
  readonly log: (line: string) => void
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error')

export function createReporter(deps: ReporterDeps): Reporter {
  return {
    tick(): number {
      let sent = 0
      for (const run of listPendingReports(deps.db, 20)) {
        // The current report level applies, including to rows finalized elsewhere.
        if (!isReportable(run, deps.registry.current().get(run.action_id))) { markReported(deps.db, run.id, null, deps.nowS()); continue }
        let result: RequestResult
        try {
          result = deps.queue(buildResultRequest(run))
        } catch (err) {
          deps.log(`[actions] report for run ${run.id} failed: ${errName(err)}; retrying next tick`)
          return sent
        }
        if (result.ok) { markReported(deps.db, run.id, result.notification_id, deps.nowS()); sent += 1; continue }
        deps.log(`[actions] report for run ${run.id} rejected: ${result.error}`)
        markReported(deps.db, run.id, null, deps.nowS())
      }
      return sent
    },
  }
}
