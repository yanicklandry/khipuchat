// What every doctor check returns. Checks are pure: they receive facts and
// return findings, so the report and exit status are decided in one place.
import type { JobInfo } from '../sync-agent/launchctl'

export type Status = 'ok' | 'info' | 'warn' | 'error'

export interface Finding {
  readonly status: Status
  /** The check group, for example 'sync agent' or 'freshness'. */
  readonly check: string
  /** What the finding is about, for example 'zalo/default'. */
  readonly subject?: string
  readonly message: string
  /** A command or concrete step that fixes it. */
  readonly fix?: string
}

/** What the doctor learned about one launch agent. */
export interface AgentFacts {
  /** The definition's XML; null when it does not exist. */
  readonly plistXml: string | null
  /** Null when launchd has not loaded the job. */
  readonly job: JobInfo | null
  /** The daemon under the sync agent's supervisor; always null for other agents. */
  readonly daemonPid: number | null
  readonly exists: (absolutePath: string) => boolean
}
