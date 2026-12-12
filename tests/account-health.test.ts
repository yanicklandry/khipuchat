import { describe, it, expect, beforeEach } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { recordAccountHealth, getAccountHealth, listAccountHealth } from '../src/account-health'
import { SCHEMA_MODULES } from '../src/schema-registry'

let db: Database.Database
beforeEach(() => { db = initDb(':memory:') })

describe('account health store', () => {
  it('creates the table on archive open through the schema registry', () => {
    const names = SCHEMA_MODULES.map((m) => m.name)
    // D15: right after message-events, before every later Phase 5 module.
    expect(names.slice(0, 3)).toEqual(['message-events', 'slack-all-workspaces:account-health', 'slack-all-workspaces:slack'])
    if (names.includes('presence-context')) expect(names.indexOf('presence-context')).toBeGreaterThan(2)
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'account_health'").pluck().get()
    expect(table).toBe('account_health')
  })

  it('bumps a global monotonic sequence only on status or reason changes', () => {
    const a1 = recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'ok', now: 1000 })
    const b1 = recordAccountHealth(db, { platform: 'slack', account: 'b', status: 'ok', now: 1001 })
    const a2 = recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'ok', now: 1002 })
    const a3 = recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'needs_reauth', reason: 'invalid_auth', now: 1003 })
    const a4 = recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'needs_reauth', reason: 'token_revoked', now: 1004 })
    expect([a1.changed, b1.changed, a2.changed, a3.changed, a4.changed]).toEqual([true, true, false, true, true])
    expect(a1.health.seq).toBe(1)
    expect(b1.health.seq).toBe(2)
    expect(a2.health.seq).toBe(1)
    expect(a3.health.seq).toBe(3)
    expect(a4.health.seq).toBe(4)
    expect(a2.health.checkedAt).toBe(1002)
    expect(a2.health.changedAt).toBe(1000)
  })

  it('stores times in unix seconds and keeps the sequence on a fingerprint-only change', () => {
    recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'ok', fingerprint: 'f1', now: 1_700_000_000.7 })
    const w = recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'ok', fingerprint: 'f2', detail: 'x'.repeat(500), now: 1_700_000_060 })
    expect(w.changed).toBe(false)
    expect(w.health).toMatchObject({ seq: 1, fingerprint: 'f2', changedAt: 1_700_000_000, checkedAt: 1_700_000_060 })
    expect(w.health.detail).toHaveLength(200)
    const raw = db.prepare('SELECT changed_at, checked_at FROM account_health').get() as { changed_at: number; checked_at: number }
    expect(raw.changed_at).toBeLessThan(10_000_000_000)
  })

  it('reads one record and filters the list by seq, platform and status in ascending order', () => {
    recordAccountHealth(db, { platform: 'slack', account: 'a', status: 'ok', now: 1 })
    recordAccountHealth(db, { platform: 'telegram', account: 'b', status: 'degraded', now: 2 })
    recordAccountHealth(db, { platform: 'slack', account: 'c', status: 'restricted', reason: 'team_access_not_granted', now: 3 })
    expect(getAccountHealth(db, 'slack', 'c')?.status).toBe('restricted')
    expect(getAccountHealth(db, 'slack', 'zzz')).toBeNull()
    expect(listAccountHealth(db).map((h) => h.seq)).toEqual([1, 2, 3])
    expect(listAccountHealth(db, { afterSeq: 1 }).map((h) => h.account)).toEqual(['b', 'c'])
    expect(listAccountHealth(db, { platform: 'slack' }).map((h) => h.account)).toEqual(['a', 'c'])
    expect(listAccountHealth(db, { statuses: ['degraded', 'restricted'] }).map((h) => h.account)).toEqual(['b', 'c'])
    expect(listAccountHealth(db, { statuses: [] })).toEqual([])
  })
})
