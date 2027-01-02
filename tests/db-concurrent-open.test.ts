import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { initDb } from '../src/db'
import { columnExists } from '../src/db-migrations'
import { loadVecExtension } from '../src/vec-db'

// The compose services open the same archive at the same moment. Several warm
// processes are released on one file, over several rounds, to hit that window.

const ROOT = path.join(__dirname, '..')
const CHILD = path.join(__dirname, 'fixtures', 'open-archive-child.ts')
const KEY = 'test-key'
const OPENERS = 3
const ROUNDS = 20

interface Opener {
  process: ChildProcess
  nextLine: () => Promise<string>
}

let dir: string
let openers: Opener[] = []

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-concurrent-open-'))
  vi.stubEnv('DB_KEY', '')
})

afterEach(() => {
  for (const opener of openers) opener.process.kill()
  openers = []
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function startOpener(dbKey: string): Opener {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD], {
    cwd: ROOT,
    env: { ...process.env, DB_KEY: dbKey },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const lines = readline.createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
  const nextLine = async (): Promise<string> => {
    const { value, done } = await lines.next()
    return done ? 'error opener exited early' : value
  }
  return { process: child, nextLine }
}

/** Releases all openers on a new path each round; returns every failed open. */
async function openTogether(dbKey: string, prepare: (dbPath: string) => void): Promise<string[]> {
  openers = Array.from({ length: OPENERS }, () => startOpener(dbKey))
  expect(await Promise.all(openers.map((o) => o.nextLine()))).toEqual(Array(OPENERS).fill('ready'))

  const failures: string[] = []
  for (let round = 0; round < ROUNDS; round++) {
    const dbPath = path.join(dir, `round-${round}.db`)
    prepare(dbPath)
    for (const opener of openers) opener.process.stdin!.write(`${dbPath}\n`)
    const replies = await Promise.all(openers.map((o) => o.nextLine()))
    failures.push(...replies.filter((reply) => reply !== 'ok').map((reply) => `round ${round}: ${reply}`))
  }
  return failures
}

function inspect<T>(dbPath: string, dbKey: string, read: (db: Database.Database) => T): T {
  const db = new Database(dbPath)
  try {
    if (dbKey) db.pragma(`key="${dbKey}"`)
    loadVecExtension(db)
    return read(db)
  } finally {
    db.close()
  }
}

function expectSoundArchives(dbKey: string, check: (db: Database.Database) => void = () => undefined): void {
  for (let round = 0; round < ROUNDS; round++) {
    inspect(path.join(dir, `round-${round}.db`), dbKey, (db) => {
      expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
      expect(columnExists(db, 'chats', 'external_id')).toBe(true)
      expect(columnExists(db, 'messages_fts', 'ocr_text')).toBe(true)
      expect(columnExists(db, 'sync_state', 'account')).toBe(true)
      check(db)
    })
  }
}

/** An archive from before the platform, account, media, and OCR columns. */
function createOlderArchive(dbPath: string): void {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE chats (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, username TEXT,
      last_synced_at INTEGER, message_count INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, external_id TEXT NOT NULL, chat_id INTEGER NOT NULL,
      sender_id TEXT, sender_name TEXT, text TEXT, type TEXT NOT NULL, timestamp INTEGER NOT NULL,
      is_sender INTEGER NOT NULL, reply_to_external_id TEXT, UNIQUE(external_id, chat_id)
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(text, content='messages', content_rowid='id');
    CREATE TABLE sync_state (platform TEXT NOT NULL PRIMARY KEY, last_synced_at INTEGER NOT NULL);
    INSERT INTO chats (id, name, type) VALUES (7, 'kept chat', 'user');
    INSERT INTO messages (external_id, chat_id, text, type, timestamp, is_sender)
      VALUES ('m1', 7, 'kept message', 'text', 1, 0);
    INSERT INTO sync_state VALUES ('telegram', 42);
  `)
  db.close()
}

describe('initDb from several processes at once', () => {
  it('creates a new archive', async () => {
    expect(await openTogether('', () => undefined)).toEqual([])
    expectSoundArchives('')
  }, 60_000)

  it('creates a new encrypted archive', async () => {
    expect(await openTogether(KEY, () => undefined)).toEqual([])
    expectSoundArchives(KEY)
  }, 60_000)

  it('migrates an older archive and keeps its rows', async () => {
    expect(await openTogether('', createOlderArchive)).toEqual([])
    expectSoundArchives('', (db) => {
      expect(db.prepare('SELECT name, external_id FROM chats').all()).toEqual([
        { name: 'kept chat', external_id: '7' },
      ])
      expect(db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'kept'").all()).toHaveLength(1)
      expect(db.prepare('SELECT account, last_synced_at FROM sync_state').all()).toEqual([
        { account: 'default', last_synced_at: 42 },
      ])
    })
  }, 60_000)
})

/** An archive of this version with two messages, changed by `change` after they were indexed. */
function createCurrentArchive(dbPath: string, change: string): void {
  const db = initDb(dbPath)
  db.exec(`
    INSERT INTO chats (id, name, type, external_id) VALUES (7, 'chat', 'user', '7');
    INSERT INTO messages (external_id, chat_id, text, type, timestamp, is_sender)
      VALUES ('m1', 7, 'first', 'text', 1, 0), ('m2', 7, 'second', 'text', 2, 0);
    ${change}
  `)
  db.close()
}

const matches = (db: Database.Database, word: string): number =>
  db.prepare('SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?').all(word).length

describe('initDb from several processes at once on an archive of this version', () => {
  it('opens an up-to-date archive without rebuilding its word index', async () => {
    // No trigger follows `text`: only a rebuild would index the new word.
    const change = "UPDATE messages SET text = 'planted' WHERE external_id = 'm1';"
    expect(await openTogether('', (dbPath) => createCurrentArchive(dbPath, change))).toEqual([])
    expectSoundArchives('', (db) => {
      expect(matches(db, 'planted')).toBe(0)
      expect(matches(db, 'second')).toBe(1)
    })
  }, 60_000)

  it('repairs an index that was never filled', async () => {
    const change = "INSERT INTO messages_fts(messages_fts) VALUES ('delete-all');"
    expect(await openTogether('', (dbPath) => createCurrentArchive(dbPath, change))).toEqual([])
    expectSoundArchives('', (db) => {
      expect(matches(db, 'first')).toBe(1)
      expect(matches(db, 'second')).toBe(1)
    })
  }, 60_000)
})

describe('initDb with a key that does not match an existing archive', () => {
  it('fails at once, without retrying, and leaves the archive intact', () => {
    const dbPath = path.join(dir, 'archive.db')
    vi.stubEnv('DB_KEY', KEY)
    initDb(dbPath).close()
    const before = fs.readFileSync(dbPath)

    vi.stubEnv('DB_KEY', 'another-key')
    const started = Date.now()
    expect(() => initDb(dbPath)).toThrow('file is not a database')

    expect(Date.now() - started).toBeLessThan(2000)
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true)
  })
})
