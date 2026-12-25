import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { createSlackStateStore, type SlackStateStore } from '../src/platforms/slack/state-store'

let db: Database.Database
let store: SlackStateStore
beforeEach(() => { db = initDb(':memory:'); store = createSlackStateStore(db) })

describe('Slack schema module', () => {
  it('creates the Slack tables on archive open', () => {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'slack_%' ORDER BY name").pluck().all()
    expect(tables).toEqual(['slack_accounts', 'slack_channel_state', 'slack_skips', 'slack_thread_scan', 'slack_threads'])
  })

  it('imports only types', () => {
    for (const file of ['src/platforms/slack/schema.ts', 'src/account-health-schema.ts']) {
      const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
      const imports = text.split('\n').filter((l) => /^import\s/.test(l))
      expect(imports.length).toBeGreaterThan(0)
      for (const line of imports) expect(line).toMatch(/^import type /)
    }
  })
})

describe('SlackStateStore', () => {
  it('saves identities and finds an account by workspace ID', () => {
    store.saveIdentity({ account: 'acme', teamId: 'T1', teamName: 'Acme', url: 'https://acme.slack.com/', userId: 'U1', userName: 'me', enterpriseId: null, backend: 'session', fingerprint: 'abc', verifiedAt: 5 })
    expect(store.getIdentity('acme')).toMatchObject({ teamId: 'T1', backend: 'session', verifiedAt: 5 })
    expect(store.findAccountByTeam('T1')).toBe('acme')
    expect(store.findAccountByTeam('T2')).toBeNull()
  })

  it('never moves a cursor backwards', () => {
    store.upsertChannel('a', 'C1', 1, {})
    store.setCursor('a', 'C1', '1700000000.000200', 10)
    store.setCursor('a', 'C1', '1700000000.000100', 20)
    expect(store.getChannel('a', 'C1')).toMatchObject({ cursorTs: '1700000000.000200', lastActivityTs: '1700000000.000200', lastPolledAt: 20 })
  })

  it('flags vanished conversations as non-members and restores them on upsert', () => {
    store.upsertChannel('a', 'C1', 1, {})
    store.upsertChannel('a', 'C2', 2, {})
    store.markMembership('a', ['C1'])
    expect(store.listChannels('a').map((c) => [c.channelId, c.member])).toEqual([['C1', true], ['C2', false]])
    store.upsertChannel('a', 'C2', 2, {})
    expect(store.getChannel('a', 'C2')?.member).toBe(true)
  })

  it('tracks and resets history import progress', () => {
    store.upsertChannel('a', 'C1', 1, { cursorTs: '5.000000', backfillDone: true })
    expect(store.getChannel('a', 'C1')).toMatchObject({ backfillDone: true, cursorTs: '5.000000' })
    store.setBackfill('a', 'C1', '1.000000', false)
    expect(store.getChannel('a', 'C1')).toMatchObject({ backfillDone: false, backfillBeforeTs: '1.000000' })
    store.resetHistoryImport('a')
    expect(store.getChannel('a', 'C1')).toMatchObject({ backfillDone: false, backfillBeforeTs: null })
  })

  it('lists active threads within the window, most recent first, up to the limit', () => {
    for (const [ts, at] of [['1.0', 100], ['2.0', 300], ['3.0', 200], ['4.0', 50]] as const) {
      store.upsertThread({ account: 'a', channelId: 'C1', threadTs: ts, latestReplyTs: null, fetchedReplyTs: null, lastActivityAt: at })
    }
    expect(store.listActiveThreads('a', 'C1', 100, 10).map((t) => t.threadTs)).toEqual(['2.0', '3.0', '1.0'])
    expect(store.listActiveThreads('a', 'C1', 0, 2).map((t) => t.threadTs)).toEqual(['2.0', '3.0'])
  })

  it('keeps thread positions from moving backwards', () => {
    store.upsertThread({ account: 'a', channelId: 'C1', threadTs: '1.0', latestReplyTs: '9.0', fetchedReplyTs: '9.0', lastActivityAt: 9 })
    store.upsertThread({ account: 'a', channelId: 'C1', threadTs: '1.0', latestReplyTs: '8.0', fetchedReplyTs: null, lastActivityAt: 8 })
    expect(store.getThread('a', 'C1', '1.0')).toMatchObject({ latestReplyTs: '9.0', fetchedReplyTs: '9.0', lastActivityAt: 9 })
  })
})
