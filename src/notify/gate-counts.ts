// The counts the delivery gate needs, computed exactly as the design defines them (Req 6.1 to
// 6.4). Read-only.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { CollapseConfig, NotificationRow } from './types'

export interface GateCounts {
  /** an earlier non-suppressed row of the collapse_key within the dedupe window has the same dedupe_hash (health: the latest such row) */
  readonly duplicateWithinWindow: boolean
  /** same collapse_key, status in (queued, sending, sent), due_at within the burst window */
  readonly burstCount: number
  /** min due_at among those */
  readonly burstWindowStart: number | null
  /** non-critical, kind != test, status in (queued, sending, sent), due_at within 3600 s */
  readonly hourlyCount: number
  readonly hourlyOldest: number | null
}

const ACTIVE = `status IN ('queued','sending','sent')`

export function gateCounts(db: Database.Database, row: NotificationRow, cfg: CollapseConfig, nowS: number): GateCounts {
  // Messages: any earlier row with the same text in the window. Health: only the latest
  // earlier row counts, so "broken again" after a "resolved" alert is news, not a duplicate.
  const window = nowS - cfg.dedupe_window_s
  const duplicate = cfg.dedupe_window_s <= 0 ? false : row.kind === 'health'
    ? db.prepare(`SELECT dedupe_hash FROM notifications
        WHERE collapse_key = ? AND id < ? AND status <> 'suppressed' AND created_at >= ? ORDER BY id DESC LIMIT 1`)
      .pluck().get(row.collapse_key, row.id, window) === row.dedupe_hash
    : db.prepare(`SELECT 1 FROM notifications
        WHERE collapse_key = ? AND dedupe_hash = ? AND id < ? AND status <> 'suppressed' AND created_at >= ? LIMIT 1`)
      .get(row.collapse_key, row.dedupe_hash, row.id, window) !== undefined
  const burst = cfg.burst_window_s > 0
    ? db.prepare(`SELECT COUNT(*) AS n, MIN(due_at) AS oldest FROM notifications WHERE collapse_key = ? AND id <> ? AND ${ACTIVE} AND due_at >= ?`)
      .get(row.collapse_key, row.id, nowS - cfg.burst_window_s) as { n: number; oldest: number | null }
    : { n: 0, oldest: null }
  const hourly = db.prepare(`SELECT COUNT(*) AS n, MIN(due_at) AS oldest FROM notifications
    WHERE urgency <> 'critical' AND kind <> 'test' AND id <> ? AND ${ACTIVE} AND due_at >= ?`)
    .get(row.id, nowS - 3600) as { n: number; oldest: number | null }
  return {
    duplicateWithinWindow: duplicate,
    burstCount: burst.n,
    burstWindowStart: burst.oldest,
    hourlyCount: hourly.n,
    hourlyOldest: hourly.oldest,
  }
}
