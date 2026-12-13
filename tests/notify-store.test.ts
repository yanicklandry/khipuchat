import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { applyNotifySchema } from '../src/notify/schema'
import { SCHEMA_MODULES } from '../src/schema-registry'
import {
  claimForSend, dedupeHashOf, getNotification, insertNotification, listByStatus, listDue, listDueBuckets, pruneNotify,
  resetInterruptedSends, transition, type NewNotification,
} from '../src/notify/store'
import { gateCounts } from '../src/notify/gate-counts'
import { deleteCallbacksFor, findCallbackByHash, insertCallback, markCallbackUsed } from '../src/notify/callback-store'
import { deleteState, getState, setState } from '../src/notify/state'
import type { CollapseConfig, NotificationContent } from '../src/notify/types'
import { NOW_S, openArchive } from './fixtures/notify-fixtures'

const content = (summary: string): NotificationContent => ({ headline: 'h', summary, reason: null, excerpt: null, sender: null, platform: 'slack', footer: null, suggested_action: null, items: [], total: null })
const base = (over: Partial<NewNotification> = {}): NewNotification => ({
  kind: 'verdict', source_ref: `verdict:${Math.random()}`, decision_id: 1, origin: null, urgency: 'normal', collapse_key: 'chat:1',
  content: content('Sam: new transaction'), approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S, ...over,
})
const CFG: CollapseConfig = { dedupe_window_s: 600, burst_window_s: 300, burst_max: 2, hourly_limit: 20 }

let db: Database.Database
beforeEach(() => { db = openArchive() })

describe('notify schema (Req 12.1)', () => {
  it('is registered once in SCHEMA_MODULES after triage-agent, and is idempotent', () => {
    const names = SCHEMA_MODULES.map((m) => m.name)
    expect(names.filter((n) => n === 'notifier')).toHaveLength(1)
    expect(names.indexOf('notifier')).toBeGreaterThan(names.indexOf('triage-agent'))
    applyNotifySchema(db)
    applyNotifySchema(db)
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'notif%'`).pluck().all()
    expect(tables).toEqual(expect.arrayContaining(['notifications', 'notify_callbacks', 'notify_approvals', 'notify_approval_cursors', 'notify_state']))
  })

  it('enforces the CHECK constraints', () => {
    expect(() => insertNotification(db, base({ kind: 'bogus' as 'verdict' }))).toThrow(/CHECK/)
    expect(() => insertNotification(db, base({ status: 'nope' as 'pending' }))).toThrow(/CHECK/)
  })
})

describe('notify store (Req 1.4, 6.5, 12.1, 12.4)', () => {
  it('inserts once per source_ref', () => {
    const a = insertNotification(db, base({ source_ref: 'verdict:7' }))
    const b = insertNotification(db, base({ source_ref: 'verdict:7' }))
    expect(a.created).toBe(true)
    expect(b).toEqual({ id: a.id, created: false })
    const row = getNotification(db, a.id)!
    expect(row.content.summary).toBe('Sam: new transaction')
    expect(row.dedupe_hash).toBe(dedupeHashOf(content('  sam:   NEW transaction ')))
  })

  it('transitions map JSON and boolean columns, and bump updated_at', () => {
    const { id } = insertNotification(db, base())
    transition(db, id, { status: 'queued', route: ['laptop', 'tg'], released: true, approval: { action_id: 'reply', params: { a: 1 }, decision_id: null } }, NOW_S + 5)
    const row = getNotification(db, id)!
    expect(row).toMatchObject({ status: 'queued', route: ['laptop', 'tg'], released: true, approval: { action_id: 'reply', params: { a: 1 } }, updated_at: NOW_S + 5 })
    transition(db, id, { status: 'merged', summary_id: 42 }, NOW_S + 6)
    expect(getNotification(db, id)).toMatchObject({ status: 'merged', summary_id: 42 })
    expect(() => transition(db, id, { ['bad column; drop' as 'status']: 'x' as 'queued' }, NOW_S)).toThrow(/bad column/)
  })

  it('lists due rows critical first, and due buckets with every member', () => {
    const a = insertNotification(db, base({ urgency: 'normal' })).id
    const b = insertNotification(db, base({ urgency: 'critical' })).id
    const c = insertNotification(db, base()).id
    transition(db, a, { status: 'queued' }, NOW_S)
    transition(db, b, { status: 'queued' }, NOW_S)
    transition(db, c, { status: 'queued', next_attempt_at: NOW_S + 60 }, NOW_S)
    expect(listDue(db, NOW_S, 10).map((r) => r.id)).toEqual([b, a])
    const d1 = insertNotification(db, base()).id
    const d2 = insertNotification(db, base()).id
    transition(db, d1, { status: 'deferred', bucket: 'quiet', release_at: NOW_S - 1 }, NOW_S)
    transition(db, d2, { status: 'deferred', bucket: 'quiet', release_at: NOW_S - 1 }, NOW_S)
    expect(listDueBuckets(db, NOW_S)).toEqual([{ bucket: 'quiet', ids: [d1, d2] }])
    expect(listByStatus(db, 'deferred', 10).map((r) => r.id)).toEqual([d1, d2])
  })

  it('requeues only stale interrupted sends, leaving another dispatcher\'s fresh send alone', () => {
    const { id } = insertNotification(db, base())
    transition(db, id, { status: 'sending', next_attempt_at: NOW_S + 99 }, NOW_S)
    expect(resetInterruptedSends(db, NOW_S + 60)).toEqual([])
    expect(getNotification(db, id)!.status).toBe('sending')
    expect(resetInterruptedSends(db, NOW_S + 120)).toEqual([id])
    expect(getNotification(db, id)).toMatchObject({ status: 'queued', next_attempt_at: null })
  })

  it('claims a queued row once', () => {
    const { id } = insertNotification(db, base())
    transition(db, id, { status: 'queued' }, NOW_S)
    expect(claimForSend(db, id, { target_id: 'phone', attempts: 1, target_attempts: 1 }, NOW_S)).toBe(true)
    expect(claimForSend(db, id, { target_id: 'phone', attempts: 1, target_attempts: 1 }, NOW_S)).toBe(false)
    expect(getNotification(db, id)).toMatchObject({ status: 'sending', target_id: 'phone', attempts: 1 })
  })

  it('prunes finished rows and their callbacks, keeping active ones', () => {
    const old = NOW_S - 40 * 86_400
    const sent = insertNotification(db, base({ now: old })).id
    const queued = insertNotification(db, base({ now: old })).id
    transition(db, sent, { status: 'sent' }, old)
    transition(db, queued, { status: 'queued' }, old)
    insertCallback(db, { notificationId: sent, nonceHash: 'h1', via: 'link', actions: ['not_important'], expiresAt: NOW_S, now: old })
    db.prepare(`INSERT INTO notify_approvals (notification_id, action_id, params_json, approved_at, approved_via) VALUES (?, 'x', '{}', ?, 'page')`).run(sent, old)
    expect(pruneNotify(db, 30, NOW_S)).toEqual({ notifications: 1, approvals: 1 })
    expect(getNotification(db, sent)).toBeNull()
    expect(getNotification(db, queued)).not.toBeNull()
    expect(findCallbackByHash(db, 'h1')).toBeNull()
  })

  it('stores callbacks and state', () => {
    const { id } = insertNotification(db, base())
    const cbId = insertCallback(db, { notificationId: id, nonceHash: 'abc', via: 'telegram', actions: ['not_important', 'do_it'], expiresAt: NOW_S + 10, now: NOW_S })
    expect(findCallbackByHash(db, 'abc')).toMatchObject({ id: cbId, via: 'telegram', actions: ['not_important', 'do_it'], used_at: null })
    markCallbackUsed(db, cbId, 'do_it', NOW_S + 1)
    expect(findCallbackByHash(db, 'abc')).toMatchObject({ used_at: NOW_S + 1, used_action: 'do_it' })
    deleteCallbacksFor(db, id)
    expect(findCallbackByHash(db, 'abc')).toBeNull()
    insertCallback(db, { notificationId: id, nonceHash: 'cascade', via: 'link', actions: [], expiresAt: NOW_S, now: NOW_S })
    db.prepare('DELETE FROM notifications WHERE id = ?').run(id)
    expect(findCallbackByHash(db, 'cascade')).toBeNull()
    expect(getState(db, 'k')).toBeNull()
    setState(db, 'k', '1', NOW_S)
    setState(db, 'k', '2', NOW_S)
    expect(getState(db, 'k')).toBe('2')
    deleteState(db, 'k')
    expect(getState(db, 'k')).toBeNull()
  })
})

describe('gate counts (Req 6.1 to 6.4)', () => {
  it('counts an earlier duplicate, the burst and the hourly volume, excluding self', () => {
    const first = insertNotification(db, base()).id
    transition(db, first, { status: 'sent' }, NOW_S)
    const second = insertNotification(db, base()).id
    const row = getNotification(db, second)!
    expect(gateCounts(db, row, CFG, NOW_S)).toEqual({ duplicateWithinWindow: true, burstCount: 1, burstWindowStart: NOW_S, hourlyCount: 1, hourlyOldest: NOW_S })
    // the earlier row does not see the later one as its duplicate
    expect(gateCounts(db, getNotification(db, first)!, CFG, NOW_S).duplicateWithinWindow).toBe(false)
  })

  it('ignores suppressed duplicates, critical and test rows in the hourly count, and disabled windows', () => {
    const a = insertNotification(db, base()).id
    transition(db, a, { status: 'suppressed' }, NOW_S)
    const crit = insertNotification(db, base({ urgency: 'critical', collapse_key: 'x' })).id
    transition(db, crit, { status: 'sent' }, NOW_S)
    const test = insertNotification(db, base({ kind: 'test', collapse_key: 'y' })).id
    transition(db, test, { status: 'sent' }, NOW_S)
    const row = getNotification(db, insertNotification(db, base()).id)!
    expect(gateCounts(db, row, CFG, NOW_S)).toMatchObject({ duplicateWithinWindow: false, burstCount: 0, hourlyCount: 0 })
    expect(gateCounts(db, row, { ...CFG, dedupe_window_s: 0, burst_window_s: 0 }, NOW_S)).toMatchObject({ duplicateWithinWindow: false, burstCount: 0, burstWindowStart: null })
  })
})
