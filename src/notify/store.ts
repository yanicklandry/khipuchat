// The notifications table: inserts, reads, status transitions, startup requeue, retention
// (Req 1.4, 6.5, 12.1, 12.4). Times are unix seconds.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Urgency } from '../triage/types'
import type {
  ApprovalSubject, DeferBucket, NotificationContent, NotificationKind, NotificationRow, NotificationStatus,
} from './types'

export interface NewNotification {
  readonly kind: NotificationKind; readonly source_ref: string; readonly decision_id: number | null; readonly origin: string | null
  readonly urgency: Urgency; readonly collapse_key: string; readonly content: NotificationContent
  readonly approval: ApprovalSubject | null; readonly open_url: string | null
  readonly status: 'pending' | 'suppressed' | 'queued'; readonly status_reason: string | null; readonly now: number
  readonly released?: boolean
}

type DbRow = Record<string, unknown>

export function dedupeHashOf(content: NotificationContent): string {
  const basis = content.summary.trim() !== '' ? content.summary : content.headline
  return createHash('sha256').update(basis.toLowerCase().replace(/\s+/g, ' ').trim()).digest('hex')
}

const json = <T>(v: unknown): T | null => (typeof v === 'string' ? JSON.parse(v) as T : null)
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))

export function toRow(r: DbRow): NotificationRow {
  return {
    id: Number(r['id']), kind: r['kind'] as NotificationKind, source_ref: String(r['source_ref']),
    decision_id: num(r['decision_id']), origin: (r['origin'] as string | null) ?? null, urgency: r['urgency'] as Urgency,
    collapse_key: String(r['collapse_key']), dedupe_hash: String(r['dedupe_hash']),
    content: json<NotificationContent>(r['content_json']) as NotificationContent,
    approval: json<ApprovalSubject>(r['approval_json']), open_url: (r['open_url'] as string | null) ?? null,
    status: r['status'] as NotificationStatus, status_reason: (r['status_reason'] as string | null) ?? null,
    bucket: (r['bucket'] as DeferBucket | null) ?? null, release_at: num(r['release_at']), released: r['released'] === 1,
    summary_id: num(r['summary_id']), presence_state: (r['presence_state'] as NotificationRow['presence_state']) ?? null,
    route: json<string[]>(r['route_json']), route_pos: Number(r['route_pos']),
    target_id: (r['target_id'] as string | null) ?? null, channel: (r['channel'] as NotificationRow['channel']) ?? null,
    attempts: Number(r['attempts']), target_attempts: Number(r['target_attempts']), next_attempt_at: num(r['next_attempt_at']),
    provider_ref: (r['provider_ref'] as string | null) ?? null, rendered_title: (r['rendered_title'] as string | null) ?? null,
    rendered_body: (r['rendered_body'] as string | null) ?? null, action_taken: (r['action_taken'] as NotificationRow['action_taken']) ?? null,
    acked_at: num(r['acked_at']), ack_via: (r['ack_via'] as NotificationRow['ack_via']) ?? null,
    followup: (r['followup'] as NotificationRow['followup']) ?? null,
    created_at: Number(r['created_at']), due_at: Number(r['due_at']), sent_at: num(r['sent_at']), updated_at: Number(r['updated_at']),
  }
}

/** ON CONFLICT(source_ref) DO NOTHING: a repeated source creates nothing; other constraint
 *  violations still throw (OR IGNORE would silently drop a CHECK failure). */
export function insertNotification(db: Database.Database, n: NewNotification): { readonly id: number; readonly created: boolean } {
  const info = db.prepare(`INSERT INTO notifications
    (kind, source_ref, decision_id, origin, urgency, collapse_key, dedupe_hash, content_json, approval_json, open_url,
     status, status_reason, released, created_at, due_at, updated_at)
    VALUES (@kind, @source_ref, @decision_id, @origin, @urgency, @collapse_key, @dedupe_hash, @content_json, @approval_json, @open_url,
     @status, @status_reason, @released, @now, @now, @now)
    ON CONFLICT(source_ref) DO NOTHING`).run({
    kind: n.kind, source_ref: n.source_ref, decision_id: n.decision_id, origin: n.origin, urgency: n.urgency,
    collapse_key: n.collapse_key, dedupe_hash: dedupeHashOf(n.content), content_json: JSON.stringify(n.content),
    approval_json: n.approval === null ? null : JSON.stringify(n.approval), open_url: n.open_url,
    status: n.status, status_reason: n.status_reason, released: n.released === true ? 1 : 0, now: n.now,
  })
  if (info.changes > 0) return { id: Number(info.lastInsertRowid), created: true }
  const existing = db.prepare('SELECT id FROM notifications WHERE source_ref = ?').get(n.source_ref) as { id: number }
  return { id: existing.id, created: false }
}

export function getNotification(db: Database.Database, id: number): NotificationRow | null {
  const r = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) as DbRow | undefined
  return r === undefined ? null : toRow(r)
}

/** Ascending id. */
export function listByStatus(db: Database.Database, status: NotificationStatus, limit: number): readonly NotificationRow[] {
  return (db.prepare('SELECT * FROM notifications WHERE status = ? ORDER BY id LIMIT ?').all(status, limit) as DbRow[]).map(toRow)
}

/** Queued rows whose next attempt is due: critical first, then id. */
export function listDue(db: Database.Database, nowS: number, limit: number): readonly NotificationRow[] {
  return (db.prepare(`SELECT * FROM notifications WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
    ORDER BY CASE urgency WHEN 'critical' THEN 0 ELSE 1 END, id LIMIT ?`).all(nowS, limit) as DbRow[]).map(toRow)
}

/** Deferred buckets with at least one member due, each with every deferred member id (ascending). */
export function listDueBuckets(db: Database.Database, nowS: number): readonly { readonly bucket: DeferBucket; readonly ids: readonly number[] }[] {
  const due = db.prepare(`SELECT DISTINCT bucket FROM notifications WHERE status = 'deferred' AND release_at <= ? ORDER BY bucket`).pluck().all(nowS) as DeferBucket[]
  return due.map((bucket) => ({
    bucket,
    ids: db.prepare(`SELECT id FROM notifications WHERE status = 'deferred' AND bucket = ? AND release_at <= ? ORDER BY id`).pluck().all(bucket, nowS) as number[],
  }))
}

type Patch = Partial<Omit<NotificationRow, 'id' | 'kind' | 'source_ref' | 'created_at' | 'updated_at'>>

const COLUMN: Readonly<Record<string, string>> = { content: 'content_json', approval: 'approval_json', route: 'route_json' }

export function transition(db: Database.Database, id: number, patch: Patch, nowS: number): void {
  const sets: string[] = []
  const values: unknown[] = []
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    const column = COLUMN[key] ?? key
    if (!/^[a-z_]+$/.test(column)) throw new Error(`notify store: bad column ${column}`)
    sets.push(`${column} = ?`)
    if (key === 'released') values.push(value === true ? 1 : 0)
    else if (key in COLUMN) values.push(value === null ? null : JSON.stringify(value))
    else values.push(value)
  }
  values.push(nowS, id)
  db.prepare(`UPDATE notifications SET ${sets.length > 0 ? `${sets.join(', ')}, ` : ''}updated_at = ? WHERE id = ?`).run(...values)
}

/** A send never takes this long (10 s HTTP timeout); an older 'sending' row was interrupted. */
export const STALE_SEND_S = 120

/** 'sending' rows untouched for STALE_SEND_S => queued (at startup and every tick); returns the ids.
 *  A fresh 'sending' row belongs to a dispatcher that is still running, maybe in another process. */
export function resetInterruptedSends(db: Database.Database, nowS: number): readonly number[] {
  return db.transaction(() => {
    const ids = db.prepare(`SELECT id FROM notifications WHERE status = 'sending' AND updated_at <= ? ORDER BY id`).pluck().all(nowS - STALE_SEND_S) as number[]
    db.prepare(`UPDATE notifications SET status = 'queued', next_attempt_at = NULL, updated_at = ? WHERE status = 'sending' AND updated_at <= ?`).run(nowS, nowS - STALE_SEND_S)
    return ids
  }).immediate()
}

/** queued => sending for one attempt; false when another dispatcher claimed the row first. */
export function claimForSend(db: Database.Database, id: number, patch: { readonly target_id: string; readonly attempts: number; readonly target_attempts: number }, nowS: number): boolean {
  return db.prepare(`UPDATE notifications SET status = 'sending', target_id = ?, attempts = ?, target_attempts = ?, updated_at = ?
    WHERE id = ? AND status = 'queued'`).run(patch.target_id, patch.attempts, patch.target_attempts, nowS, id).changes > 0
}

/** Deletes finished rows (callbacks cascade) and approvals older than the retention period. */
export function pruneNotify(db: Database.Database, retentionDays: number, nowS: number): { readonly notifications: number; readonly approvals: number } {
  const cutoff = nowS - retentionDays * 86_400
  return db.transaction(() => ({
    notifications: db.prepare(`DELETE FROM notifications WHERE created_at < ? AND status NOT IN ('pending','deferred','queued','sending')`).run(cutoff).changes,
    approvals: db.prepare('DELETE FROM notify_approvals WHERE approved_at < ?').run(cutoff).changes,
  })).immediate()
}
