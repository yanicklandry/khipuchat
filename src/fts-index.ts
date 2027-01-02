/**
 * Keeps the word-search index (`messages_fts`) complete without rebuilding it each time
 * a process opens the archive: a rebuild reads every message and holds the write lock
 * all along (about a minute for a million messages), longer than other processes wait.
 *
 * Triggers index each message as it is stored or deleted and follow its `ocr_text`, so the
 * index can only be wrong about messages written while the table or a trigger did not exist.
 * This relies on `messages.text` never changing after the insert: no trigger follows it, and
 * the check below cannot see it. Code that edits `text` must first add a trigger for it.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { columnExists } from './db-migrations'

const SCHEMA_SQL = `
  SELECT COUNT(*) FROM sqlite_master
  WHERE (type = 'table' AND name = 'messages_fts')
     OR (type = 'trigger' AND name IN ('messages_fts_insert', 'messages_fts_delete', 'messages_fts_update'))`
const SCHEMA_OBJECTS = 4

/**
 * messages_fts_docsize is FTS5's own table, with one row for each indexed message.
 * (Counting messages_fts itself would count `messages`, where its content lives.)
 * One statement, so that both counts see the same moment while others write.
 */
const COVERS_SQL = 'SELECT (SELECT COUNT(*) FROM messages) = (SELECT COUNT(*) FROM messages_fts_docsize)'

/** Whether the current index table and its triggers all exist; ask before creating the schema. */
export function hasFtsSchema(db: Database.Database): boolean {
  return db.prepare(SCHEMA_SQL).pluck().get() === SCHEMA_OBJECTS && columnExists(db, 'messages_fts', 'ocr_text')
}

function coversMessages(db: Database.Database): boolean {
  return db.prepare(COVERS_SQL).pluck().get() === 1
}

export function rebuildFts(db: Database.Database): void {
  db.exec("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')")
}

/** Rebuilds an index that misses messages; takes the write lock only then. */
export function repairFtsIndex(db: Database.Database): void {
  if (coversMessages(db)) return
  db.transaction(() => {
    // Another process may have repaired it while this one waited for the lock.
    if (!coversMessages(db)) rebuildFts(db)
  }).immediate()
}
