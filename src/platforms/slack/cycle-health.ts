/** Health recording and the one-line health transition log of the Slack cycle (3.9). */
import type Database from 'better-sqlite3-multiple-ciphers'
import { getAccountHealth, recordAccountHealth, type AccountHealthStatus, type HealthWrite } from '../../account-health'

export function reauthCommand(account: string): string {
  return `khipu slack login --account ${account}`
}

/** The log line for a health change, or null when nothing should be logged. */
export function describeHealthChange(
  account: string, previous: AccountHealthStatus | null, write: HealthWrite,
): string | null {
  if (!write.changed) return null
  const { status, reason } = write.health
  const prefix = `[slack/${account}]`
  if (status === 'ok') return previous !== null && previous !== 'ok' ? `${prefix} auth healthy again` : null
  const why = reason === null ? '' : ` (${reason})`
  if (status === 'degraded') return `${prefix} degraded${why}: ${write.health.detail ?? 'history reads are rate limited'}`
  return `${prefix} ${status}${why}: run "${reauthCommand(account)}"`
}

export interface HealthRecorder {
  record(status: AccountHealthStatus, reason: string | null, detail: string | null, fingerprint: string | null): HealthWrite
}

export function createHealthRecorder(
  db: Database.Database, account: string, nowSec: () => number, log: (line: string) => void,
): HealthRecorder {
  return {
    record(status, reason, detail, fingerprint) {
      const previous = getAccountHealth(db, 'slack', account)?.status ?? null
      const write = recordAccountHealth(db, { platform: 'slack', account, status, reason, detail, fingerprint, now: nowSec() })
      const line = describeHealthChange(account, previous, write)
      if (line !== null) log(line)
      return write
    },
  }
}
