// The counts the delivery gate needs, computed exactly as the design defines them (Req 6.1 to
// 6.4). Read-only.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { CollapseConfig, NotificationRow } from './types'

export interface GateCounts {
  /** same collapse_key and dedupe_hash, an earlier row not suppressed, created within the dedupe window */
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
  const duplicate = cfg.dedupe_window_s > 0 && db.prepare(`SELECT 1 FROM notifications
    WHERE collapse_key = ? AND dedupe_hash = ? AND id < ? AND status <> 'suppressed' AND created_at >= ? LIMIT 1`)
    .get(row.collapse_key, row.dedupe_hash, row.id, nowS - cfg.dedupe_window_s) !== undefined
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
