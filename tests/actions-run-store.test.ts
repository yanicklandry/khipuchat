import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import {
  claimNextQueued, countQueuedSince, findRecentSame, hasLocalRunning, listByStatus, listPendingReports, listRuns, markReported, pruneRuns,
} from '../src/actions/run-queries'
import { complete, findVerdictRun, getRun, insertRun, transition, type NewRun, type Transition } from '../src/actions/run-store'
import { NOW_S, openArchive } from './fixtures/actions-fixtures'

let db: Database.Database
beforeEach(() => { db = openArchive() })

const base = (over: Partial<NewRun> = {}): NewRun => ({
  action_id: 'example-report', params: { transaction_id: 'T-1' }, params_hash: 'h1', source: 'cli', decision_id: null, decision_outcome: null,
  approval_id: null, notification_id: null, suggested_at: null, target_host: 'server', timeout_s: 60, config_version: 'abc', ...over,
})
const queued = (t: number = NOW_S): Transition => ({ status: 'queued', approved_by: 'cli', approved_at: t, queued_at: t, policy: 'ask-first' })
const done = { status: 'succeeded', reason: null, detail: null, exit_code: 0, duration_ms: 5, stdout_tail: 'x'.repeat(3000), stderr_tail: '', result_url: null, result_summary: 's'.repeat(300), report_state: 'pending' } as const

describe('run table (Req 8.1, 8.2; D6)', () => {
  it('exists after plain archive init, with no action-runner call', () => {
    const cols = (db.prepare('PRAGMA table_info(action_runs)').all() as { name: string }[]).map((c) => c.name)
    expect(cols).toContain('params_hash')
    expect(cols).toContain('report_notification_id')
  })

  it('refuses a second row for the same approval or the same verdict decision and action (Req 4.10, 5.6)', () => {
    expect(insertRun(db, base({ approval_id: 9, source: 'approval' }), queued(), NOW_S)).toBeTypeOf('number')
    expect(insertRun(db, base({ approval_id: 9, source: 'approval' }), queued(), NOW_S)).toBeNull()
    const v = base({ source: 'verdict', decision_id: 4 })
    expect(insertRun(db, v, { status: 'awaiting_approval', policy: 'ask-first' }, NOW_S)).toBeTypeOf('number')
    expect(insertRun(db, v, { status: 'awaiting_approval', policy: 'ask-first' }, NOW_S)).toBeNull()
    expect(insertRun(db, base({ source: 'approval', decision_id: 4, approval_id: 10 }), queued(), NOW_S)).toBeTypeOf('number')
    expect(findVerdictRun(db, 4, 'example-report')?.source).toBe('verdict')
  })

  it('throws on a CHECK violation instead of dropping the row', () => {
    expect(() => insertRun(db, base(), { status: 'bogus' as never }, NOW_S)).toThrow()
  })

  it('refuses transitions from a final status and completions by another executor', () => {
    const id = insertRun(db, base(), queued(), NOW_S) as number
    expect(transition(db, id, ['awaiting_approval'], { status: 'cancelled' }, NOW_S)).toBe(false)
    expect(claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)?.id).toBe(id)
    expect(complete(db, id, 'daemon:2', done, NOW_S)).toBe(false)
    expect(complete(db, id, 'daemon:1', done, NOW_S + 1)).toBe(true)
    expect(transition(db, id, ['running', 'queued'], { status: 'cancelled' }, NOW_S)).toBe(false)
    expect(complete(db, id, 'daemon:1', { ...done, status: 'failed' }, NOW_S)).toBe(false)
    const run = getRun(db, id)
    expect(run).toMatchObject({ status: 'succeeded', finished_at: NOW_S + 1, report_state: 'pending' })
    expect(run?.stdout_tail).toHaveLength(2000)
    expect(run?.result_summary).toHaveLength(200)
  })

  it('stores oversized params as a marker and truncates detail', () => {
    const id = insertRun(db, base({ params: { big: 'x'.repeat(17_000) } }), { status: 'rejected', reason: 'invalid_params', detail: 'd'.repeat(300) }, NOW_S) as number
    expect(getRun(db, id)).toMatchObject({ params: { '(truncated)': true }, status_detail: 'd'.repeat(200), finished_at: NOW_S })
  })
})

describe('claims, limits, listings, retention (Req 6.1 to 6.3, 8.5)', () => {
  it('claims in queue order, never twice, one at a time per host, with action filters', () => {
    const a = insertRun(db, base(), queued(NOW_S + 2), NOW_S) as number
    const b = insertRun(db, base({ params_hash: 'h2' }), queued(NOW_S + 1), NOW_S) as number
    const lap = insertRun(db, base({ target_host: 'laptop', action_id: 'mac-only' }), queued(NOW_S), NOW_S) as number
    expect(claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)?.id).toBe(b)
    expect(hasLocalRunning(db, 'server')).toBe(true)
    expect(claimNextQueued(db, 'server', 'cli', null, NOW_S)).toBeNull()
    expect(claimNextQueued(db, 'laptop', 'laptop:mac', ['other'], NOW_S)).toBeNull()
    expect(claimNextQueued(db, 'laptop', 'laptop:mac', [], NOW_S)).toBeNull()
    expect(claimNextQueued(db, 'laptop', 'laptop:mac', ['mac-only'], NOW_S)?.id).toBe(lap)
    complete(db, b, 'daemon:1', done, NOW_S)
    expect(claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)?.id).toBe(a)
    expect(claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)).toBeNull()
  })

  it('counts admitted runs and finds duplicates within their windows', () => {
    const old = insertRun(db, base(), queued(NOW_S - 4000), NOW_S - 4000) as number
    insertRun(db, base({ params_hash: 'h2' }), queued(NOW_S - 100), NOW_S - 100)
    insertRun(db, base({ params_hash: 'h3' }), { status: 'rejected', reason: 'invalid_params' }, NOW_S)
    expect(countQueuedSince(db, 'example-report', NOW_S - 3600)).toBe(1)
    expect(findRecentSame(db, 'example-report', 'h1', NOW_S - 600, null)?.id).toBe(old)
    claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)
    complete(db, old, 'daemon:1', done, NOW_S)
    expect(findRecentSame(db, 'example-report', 'h1', NOW_S - 600, null)).toBeNull()
    expect(findRecentSame(db, 'example-report', 'h2', NOW_S - 600, null)).not.toBeNull()
    expect(findRecentSame(db, 'example-report', 'h2', NOW_S - 600, 2)).toBeNull()
  })

  it('lists, marks reports, and prunes only finished rows without a pending report', () => {
    const fin = insertRun(db, base(), { status: 'rejected', reason: 'duplicate', report_state: 'pending' }, NOW_S - 10_000) as number
    const old = insertRun(db, base(), { status: 'expired', reason: 'offer_expired' }, NOW_S - 10_000) as number
    insertRun(db, base({ source: 'verdict', decision_id: 1 }), { status: 'awaiting_approval' }, NOW_S - 10_000)
    insertRun(db, base(), queued(NOW_S - 10_000), NOW_S - 10_000)
    expect(listRuns(db, { limit: 10 }).map((r) => r.id)).toEqual([4, 3, old, fin])
    expect(listRuns(db, { status: 'expired', limit: 10 }).map((r) => r.id)).toEqual([old])
    expect(listByStatus(db, 'awaiting_approval', 10)).toHaveLength(1)
    expect(listPendingReports(db, 10).map((r) => r.id)).toEqual([fin])
    expect(pruneRuns(db, NOW_S)).toBe(1)
    markReported(db, fin, 77, NOW_S)
    expect(getRun(db, fin)).toMatchObject({ report_state: 'sent', report_notification_id: 77 })
    expect(pruneRuns(db, NOW_S)).toBe(1)
    expect(listRuns(db, { limit: 10 }).map((r) => r.status).sort()).toEqual(['awaiting_approval', 'queued'])
  })
})
