import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { initDb, insertMessage, searchMessages, setPlatformLastSyncedAt, getDb } from '../src/db'
import { chat, msg } from './helpers/message-events'

let dir: string
let file: string

beforeEach(() => {
  vi.stubEnv('DB_KEY', '')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-events-migration-'))
  file = path.join(dir, 'khipuchat.db')
})

afterEach(() => {
  try { getDb().close() } catch { /* already closed */ }
  fs.rmSync(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

/** Builds an archive as it was before message-events: data, but no event tables. */
function buildLegacyArchive(): Record<string, unknown> {
  const db = initDb(file)
  const chatId = chat('discord', 'default', 'legacy-chat')
  insertMessage(msg(chatId, 'm1', { text: 'hello legacy world' }))
  insertMessage(msg(chatId, 'm2', { text: 'second legacy message', is_sender: 1 }))
  setPlatformLastSyncedAt('discord', 'default', 1_700_000_123)
  db.exec("DROP TABLE message_events; DROP TABLE consumer_cursors; DELETE FROM sqlite_sequence WHERE name = 'message_events'")
  const before = snapshot()
  db.close()
  return before
}

function snapshot(): Record<string, unknown> {
  const db = getDb()
  return {
    chats: db.prepare('SELECT * FROM chats ORDER BY id').all(),
    messages: db.prepare('SELECT * FROM messages ORDER BY id').all(),
    sync: db.prepare('SELECT * FROM sync_state ORDER BY platform, account').all(),
    search: searchMessages('legacy'),
  }
}

describe('event stream migration', () => {
  it('adds the event tables to a legacy archive without touching data or creating events', () => {
    const before = buildLegacyArchive()
    const legacy = initDb(file)
    const tables = legacy.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all()
    expect(tables).toEqual(expect.arrayContaining(['message_events', 'consumer_cursors']))
    const first = snapshot()
    expect(first).toEqual(before)
    expect((first['messages'] as unknown[]).length).toBe(2)
    expect((first['search'] as unknown[]).length).toBe(2)
    expect(first['sync']).toEqual([{ platform: 'discord', account: 'default', last_synced_at: 1_700_000_123 }])
    expect(legacy.prepare('SELECT COUNT(*) FROM message_events').pluck().get()).toBe(0)
    legacy.close()

    const again = initDb(file)
    expect(snapshot()).toEqual(first)
    expect(again.prepare('SELECT COUNT(*) FROM message_events').pluck().get()).toBe(0)
  })
})
