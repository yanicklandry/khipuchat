// Releases due deferral buckets (Req 5.4, 6.2 to 6.6): a single member returns to pending as
// released; two or more become one summary row (pending, released) and the members are marked
// merged with its id, in one transaction guarded by the summary's unique source reference.
import type Database from 'better-sqlite3-multiple-ciphers'
import { buildSummaryContent } from './content'
import { CRITICAL_MEMBERS, isApprovalRequest } from './gate'
import { getNotification, insertNotification, listDueBuckets, transition } from './store'
import { URGENCY_RANK, type DeferBucket, type NotificationRow } from './types'
import type { Urgency } from '../triage/types'

export interface ReleaseResult { readonly released: number; readonly summaries: readonly number[] }

function summaryUrgency(rows: readonly NotificationRow[]): Urgency {
  const top = rows.reduce<Urgency>((best, r) => (URGENCY_RANK[r.urgency] > URGENCY_RANK[best] ? r.urgency : best), 'low')
  return top === 'critical' ? 'high' : top
}

function sharedOpenUrl(rows: readonly NotificationRow[]): string | null {
  const first = rows[0]?.open_url ?? null
  return first !== null && rows.every((r) => r.open_url === first) ? first : null
}

function releaseOne(db: Database.Database, bucket: DeferBucket, ids: readonly number[], nowS: number, log: (line: string) => void): { released: number; summary: number | null } {
  return db.transaction(() => {
    const deferred = ids.map((id) => getNotification(db, id)).filter((r): r is NotificationRow => r !== null && r.status === 'deferred')
    // Approval requests go out on their own: a summary has no Do it button.
    const alone = deferred.filter(isApprovalRequest)
    let rows = deferred.filter((r) => !isApprovalRequest(r))
    if (rows.length === 1) { alone.push(rows[0]); rows = [] }
    for (const r of alone) transition(db, r.id, { status: 'pending', bucket: null, release_at: null, released: true }, nowS)
    if (rows.length === 0) return { released: alone.length, summary: null }
    const releaseAt = Math.max(...rows.map((r) => r.release_at ?? nowS))
    // The first member id keeps the reference unique per member set and idempotent for a repeat.
    const ref = `summary:${bucket}:${releaseAt}:${rows[0].id}`
    const out = insertNotification(db, {
      kind: 'summary', source_ref: ref, decision_id: null, origin: null, urgency: summaryUrgency(rows), collapse_key: ref,
      content: buildSummaryContent(bucket, rows), approval: null, open_url: sharedOpenUrl(rows),
      status: 'pending', status_reason: rows.some((r) => r.urgency === 'critical') ? CRITICAL_MEMBERS : null, now: nowS, released: true,
    })
    if (!out.created) return { released: alone.length, summary: null }
    for (const r of rows) transition(db, r.id, { status: 'merged', status_reason: bucket, summary_id: out.id }, nowS)
    log(`[notify] summary #${out.id} bucket=${bucket} members=${rows.length}`)
    return { released: alone.length + rows.length, summary: out.id }
  }).immediate()
}

export function releaseBuckets(db: Database.Database, nowS: number, log: (line: string) => void = () => {}): ReleaseResult {
  let released = 0
  const summaries: number[] = []
  for (const { bucket, ids } of listDueBuckets(db, nowS)) {
    const r = releaseOne(db, bucket, ids, nowS, log)
    released += r.released
    if (r.summary !== null) summaries.push(r.summary)
  }
  return { released, summaries }
}
