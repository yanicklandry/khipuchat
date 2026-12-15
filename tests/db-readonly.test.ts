import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { initDb, upsertChat, insertMessage, setPlatformLastSyncedAt, type Platform } from '../src/db'
import { openArchiveReadOnly, ArchiveReadError, type ArchiveReadFailure } from '../src/db-readonly'

const isRoot = process.getuid?.() === 0

let dir: string
let dbPath: string
let savedKey: string | undefined

beforeEach(() => {
  savedKey = process.env['DB_KEY']
  delete process.env['DB_KEY']
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-ro-'))
  dbPath = path.join(dir, 'archive.db')
})

afterEach(() => {
  if (savedKey === undefined) delete process.env['DB_KEY']
  else process.env['DB_KEY'] = savedKey
  fs.chmodSync(dir, 0o700)
  fs.rmSync(dir, { recursive: true, force: true })
})

function addChat(platform: Platform, account: string, externalId: string, timestamps: number[]): void {
  const chatId = upsertChat({
    external_id: externalId, account, name: externalId, type: 'user', username: null, platform,
  })
  for (const timestamp of timestamps) {
    insertMessage({
      external_id: `${externalId}-${timestamp}`, chat_id: chatId, sender_id: null, sender_name: null,
      text: 'hello', type: 'text', timestamp, is_sender: 0, reply_to_external_id: null, platform,
    })
  }
}

/** Build a closed (checkpointed) archive with the real schema. */
function buildArchive(key?: string): void {
  if (key !== undefined) process.env['DB_KEY'] = key
  const database = initDb(dbPath)
  addChat('slack', 'default', 'a', [100, 300])
  addChat('slack', 'default', 'b', [200])
  addChat('slack', 'work', 'c', [900])
  addChat('telegram', 'default', 'd', [500])
  setPlatformLastSyncedAt('slack', 'default', 1000)
  setPlatformLastSyncedAt('telegram', 'work', 2000)
  database.close()
  delete process.env['DB_KEY']
}

function expectFailure(target: string, key: string | undefined, reason: ArchiveReadFailure): ArchiveReadError {
  try {
    openArchiveReadOnly(target, key).close()
  } catch (err) {
    expect(err).toBeInstanceOf(ArchiveReadError)
    const failure = err as ArchiveReadError
    expect(failure.reason).toBe(reason)
    return failure
  }
  throw new Error(`expected ArchiveReadError ${reason}, but the open succeeded`)
}

function fileHash(): string {
  return crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex')
}

function snapshot(): { hash: string; schema: unknown[] } {
  const hash = fileHash()
  const database = new Database(dbPath, { readonly: true })
  const schema = database.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name').all()
  database.close()
  return { hash, schema }
}

describe('openArchiveReadOnly: lookups', () => {
  it('answers only from the same platform and account', () => {
    buildArchive()
    const reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.recordedSyncAt('slack', 'default')).toBe(1000)
    expect(reader.newestMessageAt('slack', 'default')).toBe(300)
    expect(reader.recordedSyncAt('slack', 'work')).toBeNull()
    expect(reader.newestMessageAt('slack', 'work')).toBe(900)
    expect(reader.recordedSyncAt('telegram', 'default')).toBeNull()
    expect(reader.newestMessageAt('telegram', 'default')).toBe(500)
    expect(reader.recordedSyncAt('telegram', 'work')).toBe(2000)
    expect(reader.newestMessageAt('telegram', 'work')).toBeNull()
    expect(reader.newestMessageAt('zalo', 'default')).toBeNull()
    reader.close()
  })

  it('reads the chat failure records of exactly one account, and none from an archive without the table', () => {
    buildArchive()
    const db = new Database(dbPath)
    db.prepare(`INSERT INTO chat_sync_failures (platform, account, chat_external_id, chat_label, consecutive_failures,
      first_failed_at, last_attempt_at, last_error, since_at, quarantined_at, updated_at)
      VALUES ('signal', 'default', 'c1', 'Gone', 5, 10, 20, 'gone', 5, 20, 20)`).run()
    db.close()
    let reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.chatFailures?.('signal', 'default')).toMatchObject([{ chatExternalId: 'c1', chatLabel: 'Gone', sinceAt: 5, quarantinedAt: 20 }])
    expect(reader.chatFailures?.('signal', 'work')).toEqual([])
    reader.close()

    const old = new Database(dbPath)
    old.exec('DROP TABLE chat_sync_failures')
    old.close()
    reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.chatFailures?.('signal', 'default')).toEqual([])
    reader.close()
  })

  it('leaves the archive content and schema unchanged', () => {
    buildArchive()
    const before = snapshot()
    const reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.recordedSyncAt('slack', 'default')).toBe(1000)
    expect(reader.newestMessageAt('slack', 'default')).toBe(300)
    reader.close()
    expect(snapshot()).toEqual(before)
  })

  it('does not checkpoint a pending WAL into the archive file', () => {
    // Copy a live archive whose latest commit exists only in the WAL. A writable
    // connection would checkpoint it into the main file when it closes.
    const sourcePath = path.join(dir, 'source.db')
    const writer = initDb(sourcePath)
    writer.pragma('wal_checkpoint(TRUNCATE)')
    setPlatformLastSyncedAt('slack', 'default', 1000)
    fs.copyFileSync(sourcePath, dbPath)
    fs.copyFileSync(`${sourcePath}-wal`, `${dbPath}-wal`)
    writer.close()
    const before = fileHash()
    const reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.recordedSyncAt('slack', 'default')).toBe(1000)
    reader.close()
    expect(fileHash()).toBe(before)
  })

  it('returns nulls for a missing archive and creates no file', () => {
    const reader = openArchiveReadOnly(dbPath, 'somekey')
    expect(reader.recordedSyncAt('slack', 'default')).toBeNull()
    expect(reader.newestMessageAt('slack', 'default')).toBeNull()
    reader.close()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('returns committed values while a write transaction is open', () => {
    buildArchive()
    const writer = new Database(dbPath)
    writer.exec('BEGIN IMMEDIATE')
    writer.exec("UPDATE sync_state SET last_synced_at = 5000 WHERE platform = 'slack'")
    writer.exec('UPDATE messages SET timestamp = timestamp + 10000')
    const reader = openArchiveReadOnly(dbPath, undefined)
    expect(reader.recordedSyncAt('slack', 'default')).toBe(1000)
    expect(reader.newestMessageAt('slack', 'default')).toBe(300)
    writer.exec('COMMIT')
    expect(reader.recordedSyncAt('slack', 'default')).toBe(5000)
    expect(reader.newestMessageAt('slack', 'default')).toBe(10300)
    reader.close()
    writer.close()
  })

  it('reports a failing lookup as query_failed', () => {
    buildArchive()
    const reader = openArchiveReadOnly(dbPath, undefined)
    reader.close()
    for (const lookup of [reader.recordedSyncAt, reader.newestMessageAt]) {
      expect(() => lookup('slack', 'default')).toThrow(
        expect.objectContaining({ name: 'ArchiveReadError', reason: 'query_failed' }),
      )
    }
  })

  it('reads an encrypted archive with the right key, quotes stripped as in initDb', () => {
    buildArchive('right"key')
    const reader = openArchiveReadOnly(dbPath, 'right"key')
    expect(reader.recordedSyncAt('slack', 'default')).toBe(1000)
    expect(reader.newestMessageAt('slack', 'work')).toBe(900)
    reader.close()
  })
})

describe('openArchiveReadOnly: unreadable archives', () => {
  it('rejects a file that is not a database, with a value-free message', () => {
    fs.writeFileSync(dbPath, 'FAKEfilecontent'.repeat(500))
    const failure = expectFailure(dbPath, 'FAKEsecretkey', 'not_database_or_key')
    expect(failure.message).toBe('not a database, or DB_KEY is missing or wrong')
    expect(`${failure.stack}${JSON.stringify(failure)}`).not.toMatch(/FAKEfilecontent|FAKEsecretkey/)
  })

  it('rejects an encrypted archive with a wrong or missing key', () => {
    buildArchive('rightkey')
    const failure = expectFailure(dbPath, 'FAKEwrongkey', 'not_database_or_key')
    expect(`${failure.message}${failure.stack}`).not.toContain('FAKEwrongkey')
    expectFailure(dbPath, undefined, 'not_database_or_key')
    expectFailure(dbPath, '', 'not_database_or_key')
  })

  it('rejects an empty database as schema_outdated', () => {
    fs.writeFileSync(dbPath, '')
    expectFailure(dbPath, undefined, 'schema_outdated')
  })

  it('rejects a schema without the account column as schema_outdated', () => {
    const database = new Database(dbPath)
    database.exec('CREATE TABLE sync_state (platform TEXT, last_synced_at INTEGER)')
    database.close()
    expectFailure(dbPath, undefined, 'schema_outdated')
  })

  it('treats a stat error other than a nonexistent file as unreadable', () => {
    fs.writeFileSync(dbPath, '')
    expectFailure(path.join(dbPath, 'child.db'), undefined, 'unreadable_file')
  })

  it.skipIf(isRoot)('rejects a file without read permission', () => {
    buildArchive()
    fs.chmodSync(dbPath, 0o000)
    expectFailure(dbPath, undefined, 'unreadable_file')
  })

  it.skipIf(isRoot)('rejects a WAL archive in a directory that is not writable', () => {
    buildArchive()
    fs.chmodSync(dir, 0o500)
    expectFailure(dbPath, undefined, 'readonly_directory')
  })
})
