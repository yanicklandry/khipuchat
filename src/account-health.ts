/**
 * Platform-agnostic credential health per account, with a global sequence number so
 * pollers (notifier) can read only what changed. No DDL here: the table comes from
 * src/account-health-schema.ts through the schema registry (D6). Imports no Slack code.
 *
 * Consumer contract: keep the highest seq seen, call listAccountHealth(db, { afterSeq })
 * on each poll, act on rows whose status is not 'ok'; a later 'ok' row means resolved.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Platform } from './platforms/types'

export type AccountHealthStatus = 'ok' | 'degraded' | 'needs_reauth' | 'restricted' | 'misconfigured'

export const ACCOUNT_HEALTH_STATUSES: readonly AccountHealthStatus[] = ['ok', 'degraded', 'needs_reauth', 'restricted', 'misconfigured']

export interface AccountHealth {
  readonly platform: Platform
  readonly account: string
  readonly status: AccountHealthStatus
  /** machine code, e.g. 'invalid_auth', 'missing_cookie' */
  readonly reason: string | null
  /** short human text, at most 200 chars, never secrets */
  readonly detail: string | null
  /** credential fingerprint the state applies to */
  readonly fingerprint: string | null
  /** unix seconds of the last status or reason change (D8) */
  readonly changedAt: number
  /** unix seconds of the last report (D8) */
  readonly checkedAt: number
  /** bumped on every status or reason change: global max + 1 */
  readonly seq: number
}

export interface HealthReport {
  readonly platform: Platform
  readonly account: string
  readonly status: AccountHealthStatus
  readonly reason?: string | null
  readonly detail?: string | null
  readonly fingerprint?: string | null
  /** unix seconds */
  readonly now: number
}

export interface HealthWrite {
  readonly changed: boolean
  readonly health: AccountHealth
}

export const MAX_DETAIL_LENGTH = 200

interface HealthRow {
  platform: string
  account: string
  status: string
  reason: string | null
  detail: string | null
  fingerprint: string | null
  changed_at: number
  checked_at: number
  seq: number
}

function toHealth(row: HealthRow): AccountHealth {
  return {
    platform: row.platform as Platform,
    account: row.account,
    status: row.status as AccountHealthStatus,
    reason: row.reason,
    detail: row.detail,
    fingerprint: row.fingerprint,
    changedAt: row.changed_at,
    checkedAt: row.checked_at,
    seq: row.seq,
  }
}

const SELECT_ONE = 'SELECT * FROM account_health WHERE platform = ? AND account = ?'

export function getAccountHealth(db: Database.Database, platform: Platform, account: string): AccountHealth | null {
  const row = db.prepare(SELECT_ONE).get(platform, account) as HealthRow | undefined
  return row === undefined ? null : toHealth(row)
}

/**
 * Records one report in a single transaction. The sequence and changed time move only
 * when the status or reason differs from the stored row (or there is none); the checked
 * time, fingerprint and detail are always updated.
 */
export function recordAccountHealth(db: Database.Database, report: HealthReport): HealthWrite {
  const reason = report.reason ?? null
  const detail = report.detail == null ? null : report.detail.slice(0, MAX_DETAIL_LENGTH)
  const fingerprint = report.fingerprint ?? null
  const now = Math.floor(report.now)
  return db.transaction((): HealthWrite => {
    const current = db.prepare(SELECT_ONE).get(report.platform, report.account) as HealthRow | undefined
    const changed = current === undefined || current.status !== report.status || current.reason !== reason
    if (changed) {
      const next = (db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 FROM account_health').pluck().get() as number)
      db.prepare(`
        INSERT INTO account_health (platform, account, status, reason, detail, fingerprint, changed_at, checked_at, seq)
        VALUES (@platform, @account, @status, @reason, @detail, @fingerprint, @now, @now, @seq)
        ON CONFLICT(platform, account) DO UPDATE SET
          status = excluded.status, reason = excluded.reason, detail = excluded.detail,
          fingerprint = excluded.fingerprint, changed_at = excluded.changed_at,
          checked_at = excluded.checked_at, seq = excluded.seq
      `).run({ platform: report.platform, account: report.account, status: report.status, reason, detail, fingerprint, now, seq: next })
    } else {
      db.prepare(`
        UPDATE account_health SET checked_at = ?, fingerprint = ?, detail = ?
        WHERE platform = ? AND account = ?
      `).run(now, fingerprint, detail, report.platform, report.account)
    }
    const row = db.prepare(SELECT_ONE).get(report.platform, report.account) as HealthRow
    return { changed, health: toHealth(row) }
  })()
}

/** Current records in ascending seq order, optionally only those after a seq, of a platform, or with given statuses. */
export function listAccountHealth(
  db: Database.Database,
  filter: { readonly afterSeq?: number; readonly platform?: Platform; readonly statuses?: readonly AccountHealthStatus[] } = {},
): readonly AccountHealth[] {
  const where: string[] = []
  const params: Array<string | number> = []
  if (filter.afterSeq !== undefined) { where.push('seq > ?'); params.push(filter.afterSeq) }
  if (filter.platform !== undefined) { where.push('platform = ?'); params.push(filter.platform) }
  if (filter.statuses !== undefined) {
    if (filter.statuses.length === 0) return []
    where.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
    params.push(...filter.statuses)
  }
  const sql = `SELECT * FROM account_health${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY seq ASC`
  return (db.prepare(sql).all(...params) as HealthRow[]).map(toHealth)
}
