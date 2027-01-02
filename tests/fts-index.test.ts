import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { currentDb, initDb, insertMessage, rebuildFtsIndex, searchMessages, upsertChat } from '../src/db'

// Every process that opens the archive runs initDb, and a rebuild of the word index
// locks a large archive for about a minute: only an index that misses messages gets one.

let dir: string
let dbPath: string
let chatId: number

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-fts-index-'))
  dbPath = path.join(dir, 'archive.db')
  vi.stubEnv('DB_KEY', '')
  const db = initDb(dbPath)
  chatId = upsertChat({ external_id: 'c1', account: 'default', name: 'Chat', type: 'user', username: null, platform: 'telegram' })
  store('m1', 'alpha')
  store('m2', 'bravo')
  db.close()
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

function store(externalId: string, text: string): void {
  insertMessage({
    external_id: externalId, chat_id: chatId, sender_id: null, sender_name: null, text, type: 'text',
    timestamp: 1, is_sender: 0, reply_to_external_id: null, platform: 'telegram',
  })
}

/** Opens the archive, runs `use` on it and closes it again. */
function withArchive<T>(use: (db: Database.Database) => T): T {
  const db = initDb(dbPath)
  try {
    return use(db)
  } finally {
    db.close()
  }
}

const found = (word: string): number => searchMessages(word).length

/** No trigger follows `text` (the app never changes it), so only a rebuild finds the new word. */
const PLANT = "UPDATE messages SET text = 'planted' WHERE external_id = 'm1'"

describe('opening an archive whose word index is up to date', () => {
  it('does not rebuild the index', () => {
    withArchive((db) => db.exec(PLANT))

    withArchive(() => {
      expect(found('planted')).toBe(0)
      expect(found('bravo')).toBe(1)
    })
  })

  it('still indexes what is written and deleted afterwards', () => {
    withArchive((db) => {
      store('m3', 'charlie')
      db.exec("DELETE FROM messages WHERE external_id = 'm2'")
      db.exec(PLANT)
    })

    withArchive(() => {
      expect(found('charlie')).toBe(1)
      expect(found('bravo')).toBe(0)
      expect(found('planted')).toBe(0)
    })
  })

  it('leaves the explicit rebuild available', () => {
    withArchive((db) => {
      db.exec(PLANT)
      rebuildFtsIndex()
      expect(found('planted')).toBe(1)
      expect(found('alpha')).toBe(0)
    })
  })
})

describe('opening an archive whose word index misses messages', () => {
  const dropTriggers = ['insert', 'delete', 'update'].map((name) => `DROP TRIGGER messages_fts_${name};`).join('')
  const insertLate = `INSERT INTO messages (external_id, chat_id, text, type, timestamp, is_sender) VALUES ('m3', 1, 'late', 'text', 2, 0);`

  it.each([
    ['was never filled', "INSERT INTO messages_fts(messages_fts) VALUES ('delete-all')"],
    ['was never filled, but got the newest messages',
      `INSERT INTO messages_fts(messages_fts) VALUES ('delete-all'); ${insertLate}`],
    ['does not exist', `${dropTriggers} DROP TABLE messages_fts; ${insertLate}`],
    ['had no triggers for a while', `${dropTriggers} ${insertLate}`],
  ])('fills an index that %s', (_state, damage) => {
    withArchive((db) => db.exec(damage))

    withArchive(() => {
      expect(found('alpha')).toBe(1)
      expect(found('bravo')).toBe(1)
      expect(found('late')).toBe(damage.includes('late') ? 1 : 0)
      store('m4', 'after')
      expect(found('after')).toBe(1)
    })
  })

  it('finds image text stored while the update trigger was missing', () => {
    withArchive((db) => {
      db.exec("DROP TRIGGER messages_fts_update; UPDATE messages SET ocr_text = 'scanned' WHERE external_id = 'm1'")
    })

    withArchive(() => expect(found('scanned')).toBe(1))
  })

  it('tries again at the next open when the process stops before the rebuild ends', () => {
    withArchive((db) => {
      db.exec("DROP TRIGGER messages_fts_update; UPDATE messages SET ocr_text = 'scanned' WHERE external_id = 'm1'")
    })
    const exec = Database.prototype.exec
    const stopped = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, sql) {
      if (sql.includes("'rebuild'")) throw new Error('stopped')
      return exec.call(this, sql)
    })
    try {
      expect(() => initDb(dbPath)).toThrow('stopped')
    } finally {
      stopped.mockRestore()
      currentDb()?.close()
    }

    // The counts are equal here: only the still missing trigger tells that the index is stale.
    withArchive(() => expect(found('scanned')).toBe(1))
  })

  it('drops messages deleted while the index could not follow', () => {
    withArchive((db) => {
      db.exec(`CREATE TEMP TABLE kept AS SELECT sql FROM sqlite_master WHERE name = 'messages_fts_delete';
        DROP TRIGGER messages_fts_delete; DELETE FROM messages WHERE external_id = 'm2';`)
      db.exec(db.prepare('SELECT sql FROM kept').pluck().get() as string)
    })

    withArchive((db) => {
      expect(db.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH 'bravo'").all()).toEqual([])
      expect(found('alpha')).toBe(1)
    })
  })
})
