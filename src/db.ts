import * as fs from 'node:fs'
import Database from 'better-sqlite3-multiple-ciphers'
import type { Platform } from './platforms/types'
import { loadVecExtension, createVecSchema } from './vec-db'
import { runMigrations, applyFtsSchema } from './db-migrations'
import { hasFtsSchema, rebuildFts, repairFtsIndex } from './fts-index'
import { ensureArchiveDir } from './db-path'
import { resolveArchiveKey } from './archive-key'
import { applySchemaRegistry } from './schema-registry'
import { insertMessageWithEvent } from './message-insert'
import type { InsertResult } from './event-types'

export type { Platform }
export type { InsertResult, InsertOutcome } from './event-types'
export type ChatType = 'user' | 'group' | 'channel' | 'private'
export type MessageType = 'text' | 'voice' | 'video' | 'image' | 'sticker' | 'reaction' | 'notice' | 'other'

export interface Chat {
  id?: number
  external_id: string
  account: string
  name: string
  type: ChatType
  username: string | null
  platform: Platform
  last_synced_at?: number | null
  message_count?: number
}

export interface Message {
  external_id: string
  chat_id: number
  sender_id: string | null
  sender_name: string | null
  text: string | null
  type: MessageType
  timestamp: number
  is_sender: 0 | 1
  reply_to_external_id: string | null
  platform: Platform
  media_file_path?: string | null
  media_url?: string | null
  media_width?: number | null
  media_height?: number | null
  ocr_text?: string | null
}

export interface MediaUpdate {
  media_file_path?: string | null
  media_width?: number | null
  media_height?: number | null
  ocr_text?: string | null
}

export interface MessageRow extends Message { id: number }

export interface SearchResult {
  chat_id: number
  chat_name: string
  sender_name: string | null
  text: string | null
  type: MessageType
  timestamp: number
  platform: Platform
  account: string
}

export interface DbSearchFilters {
  chatId?: number
  platform?: Platform
  account?: string
  since?: number
  until?: number
  type?: MessageType
  limit?: number
}

export interface DbMessageListFilters extends DbSearchFilters {
  /** Only messages older than this second; with `beforeId`, also the ones in it with a lower id. */
  before?: number
  beforeId?: number
}

export interface MessageResult {
  id: number
  chat_id: number
  chat_name: string
  sender_name: string | null
  text: string | null
  type: string
  timestamp: number
  is_sender: number
  platform: Platform
  account: string
}

/** A listed message as stored; the path stays inside the process (see query-handlers). */
export interface MessageListRow extends MessageResult {
  media_file_path: string | null
}

let _db: Database.Database | null = null

function db(): Database.Database {
  if (!_db) throw new Error('DB not initialized — call initDb(path) first')
  return _db
}

// First opens of one archive can collide (compose starts several services at
// once), and SQLite reports some of those collisions without waiting on the lock.
// The open is retried within the same 5 seconds as the lock wait.
const LOCK_WAIT_MS = 5000
const OPEN_RETRY_PAUSE_MS = 25

export function initDb(path: string): Database.Database {
  // Before the file exists: a bad key setting must not leave an empty archive behind.
  const dbKey = path === ':memory:' ? undefined : resolveArchiveKey()
  ensureArchiveDir(path)
  const startedEmpty = path !== ':memory:' && !fs.statSync(path, { throwIfNoEntry: false })?.size
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    const database = new Database(path)
    _db = database
    try {
      prepareArchive(database, path, dbKey)
      return database
    } catch (err) {
      if (Date.now() >= deadline || !isOpenCollision(err, startedEmpty)) throw err
      database.close()
      pause(OPEN_RETRY_PAUSE_MS * (1 + Math.random()))
    }
  }
}

function prepareArchive(database: Database.Database, path: string, dbKey: string | undefined): void {
  if (dbKey && path !== ':memory:') {
    try {
      database.pragma(`key="${dbKey.replace(/"/g, '')}"`)
    } catch (err) {
      throw new Error('DB_KEY is set but the database could not be opened — key may be incorrect')
    }
  }
  database.pragma(`busy_timeout = ${LOCK_WAIT_MS}`)
  database.pragma('journal_mode = WAL')
  database.pragma('foreign_keys = ON')
  loadVecExtension(database)
  // One writer at a time: the migrations check for a column and then add it.
  database.transaction(() => {
    const indexed = hasFtsSchema(database)
    createSchema(database)
    runMigrations(database)
    applySchemaRegistry(database)
    createVecSchema(database)
    // In the same transaction: a stopped process never leaves a new index unfilled.
    if (!indexed) rebuildFts(database)
  }).immediate()
  repairFtsIndex(database)
}

/**
 * Errors that another opener of the same archive causes. When the file started
 * empty, openers of an encrypted archive can each pick their own salt; all but
 * the first writer then see "not a database" until they open the file again.
 * On an existing archive that error means a wrong key and is never retried.
 */
function isOpenCollision(err: unknown, startedEmpty: boolean): boolean {
  const code = (err as { code?: unknown }).code
  if (typeof code !== 'string') return false
  return code.startsWith('SQLITE_BUSY') || (startedEmpty && code === 'SQLITE_NOTADB')
}

function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function createSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      id               INTEGER PRIMARY KEY,
      name             TEXT    NOT NULL,
      type             TEXT    NOT NULL,
      username         TEXT,
      platform         TEXT    NOT NULL DEFAULT 'telegram',
      last_synced_at   INTEGER,
      message_count    INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      id                   INTEGER PRIMARY KEY AUTOINCREMENT,
      external_id          TEXT    NOT NULL,
      chat_id              INTEGER NOT NULL,
      sender_id            TEXT,
      sender_name          TEXT,
      text                 TEXT,
      type                 TEXT    NOT NULL,
      timestamp            INTEGER NOT NULL,
      is_sender            INTEGER NOT NULL,
      reply_to_external_id TEXT,
      platform             TEXT    NOT NULL DEFAULT 'telegram',
      media_file_path      TEXT,
      media_url            TEXT,
      media_width          INTEGER,
      media_height         INTEGER,
      ocr_text             TEXT,
      UNIQUE(external_id, chat_id)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat_timestamp
      ON messages(chat_id, timestamp);

    CREATE INDEX IF NOT EXISTS idx_messages_chat_type
      ON messages(chat_id, type);

    CREATE TABLE IF NOT EXISTS sync_state (
      platform       TEXT    NOT NULL PRIMARY KEY,
      last_synced_at INTEGER NOT NULL
    );
  `)
  applyFtsSchema(database)
}

export function upsertChat(chat: Chat): number {
  const row = db().prepare(`
    INSERT INTO chats (name, type, username, platform, account, external_id, last_synced_at, message_count)
    VALUES (@name, @type, @username, @platform, @account, @external_id, @last_synced_at, @message_count)
    ON CONFLICT(platform, account, external_id) DO UPDATE SET
      name           = excluded.name,
      type           = excluded.type,
      username       = excluded.username,
      last_synced_at = COALESCE(excluded.last_synced_at, last_synced_at),
      message_count  = COALESCE(excluded.message_count, message_count)
    RETURNING id
  `).get({
    name: chat.name, type: chat.type, username: chat.username ?? null,
    platform: chat.platform, account: chat.account,
    external_id: chat.external_id,
    last_synced_at: chat.last_synced_at ?? null,
    message_count: chat.message_count ?? 0,
  }) as { id: number }
  return row.id
}

export function getChatName(platform: Platform, account: string, externalId: string): string | null {
  const row = db().prepare(
    'SELECT name FROM chats WHERE platform = ? AND account = ? AND external_id = ?'
  ).get(platform, account, externalId) as { name: string } | undefined
  return row?.name ?? null
}

/** Row number, name and type of a stored chat, or null when this account has no such chat. */
export function getStoredChat(
  platform: Platform,
  account: string,
  externalId: string,
): { id: number; name: string; type: ChatType } | null {
  const row = db().prepare(
    'SELECT id, name, type FROM chats WHERE platform = ? AND account = ? AND external_id = ?'
  ).get(platform, account, externalId) as { id: number; name: string; type: ChatType } | undefined
  return row ?? null
}

export function listChatsNamedByExternalId(
  platform: Platform,
  account: string,
  type: Chat['type'],
): Array<{ id: number; external_id: string }> {
  return db().prepare(`
    SELECT id, external_id FROM chats
    WHERE platform = ? AND account = ? AND type = ? AND name = external_id
    ORDER BY id
  `).all(platform, account, type) as Array<{ id: number; external_id: string }>
}

/** Updates only chats.name; id, account, external_id, message_count and messages are untouched. */
export function renameChat(chatId: number, name: string): void {
  db().prepare('UPDATE chats SET name = ? WHERE id = ?').run(name, chatId)
}

/**
 * Inserts every message or none: one transaction around `insertMessage` (each call
 * becomes a savepoint). For a chat's first fetch, so a failure leaves the chat without
 * messages and the next run fetches its first-time history again, rather than
 * treating a partly stored chat as already synced.
 */
export function insertMessagesAtomically(msgs: readonly Message[]): void {
  db().transaction(() => { for (const msg of msgs) insertMessage(msg) })()
}

/**
 * Stores a message (same data and conflict rules as always) and reports whether it
 * was inserted, updated, or unchanged. A new message gets exactly one durable event,
 * written in the same transaction (message-events spec).
 */
export function insertMessage(msg: Message): InsertResult {
  return insertMessageWithEvent(db(), msg)
}

/** A stored message by its archive id, or null. */
export function getMessageById(id: number): MessageRow | null {
  const row = db().prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow | undefined
  return row ?? null
}

const ALLOWED_MEDIA_KEYS = new Set(['media_file_path', 'media_width', 'media_height', 'ocr_text'])

export function updateMessageMedia(id: number, fields: MediaUpdate): void {
  const entries = Object.entries(fields).filter(([k]) => ALLOWED_MEDIA_KEYS.has(k))
  if (entries.length === 0) return
  const setClauses = entries.map(([k]) => `${k} = @${k}`).join(', ')
  const params = Object.fromEntries(entries) as Record<string, unknown>
  params['id'] = id
  db().prepare(`UPDATE messages SET ${setClauses} WHERE id = @id`).run(params)
}

export function getMessageIdByExternalId(chatId: number, externalId: string): number | null {
  const row = db().prepare(
    'SELECT id FROM messages WHERE chat_id = ? AND external_id = ?'
  ).get(chatId, externalId) as { id: number } | undefined
  return row?.id ?? null
}

export function getChats(): Chat[] {
  return db().prepare('SELECT * FROM chats').all() as Chat[]
}

export function getMessages(chatId: number, limit: number, beforeTimestamp?: number): MessageRow[] {
  if (beforeTimestamp !== undefined) {
    return db().prepare(`
      SELECT * FROM messages WHERE chat_id = ? AND timestamp < ?
      ORDER BY timestamp ASC LIMIT ?
    `).all(chatId, beforeTimestamp, limit) as MessageRow[]
  }
  return db().prepare(`
    SELECT * FROM messages WHERE chat_id = ? ORDER BY timestamp ASC LIMIT ?
  `).all(chatId, limit) as MessageRow[]
}

type FtsPart = { readonly kind: 'term' | 'operator', readonly text: string }

const FTS_OPERATORS = new Set(['AND', 'OR', 'NOT'])
const SEARCHABLE = /[\p{L}\p{N}]/u
/** A "..." phrase that opens and closes on word edges, with an optional prefix `*`; or a bare word. */
const QUERY_PART = /(?<=^|\s)"([^"]*)"(\*?)(?=\s|$)|\S+/g

const quoted = (text: string): string => `"${text.replace(/"/g, '""')}"`

/**
 * Turns user input into an FTS5 query that cannot be a syntax error. Every word becomes a
 * quoted phrase (all required, in any order) and keeps a trailing `*` as a prefix search; a
 * balanced "..." stays one phrase; an uppercase AND, OR or NOT is an operator only with a
 * search term on both sides, and a plain word otherwise. Parts with no letter or digit are
 * dropped. NUL counts as whitespace: FTS5 would stop reading the query there. Returns '' when
 * nothing searchable is left.
 */
export function toFtsQuery(query: string): string {
  const parts: FtsPart[] = []
  for (const match of query.replace(/\0/g, ' ').matchAll(QUERY_PART)) {
    const [whole, phrase, prefix] = match
    if (phrase !== undefined) {
      if (SEARCHABLE.test(phrase)) parts.push({ kind: 'term', text: `"${phrase}"${prefix}` })
      continue
    }
    if (FTS_OPERATORS.has(whole)) { parts.push({ kind: 'operator', text: whole }); continue }
    const text = whole.replace(/\*+$/, '')
    if (SEARCHABLE.test(text)) parts.push({ kind: 'term', text: `${quoted(text)}${whole.endsWith('*') ? '*' : ''}` })
  }
  return parts.map((part, i) => {
    if (part.kind === 'term') return part.text
    const between = parts[i - 1]?.kind === 'term' && parts[i + 1]?.kind === 'term'
    return between ? part.text : quoted(part.text)
  }).join(' ')
}

export function searchMessages(query: string, filters?: DbSearchFilters): SearchResult[] {
  const ftsQuery = toFtsQuery(query)
  if (!ftsQuery) return []

  const { chatId, platform, account, since, until, type, limit = 100 } = filters ?? {}
  const args: unknown[] = [ftsQuery]
  let extra = ''
  if (chatId !== undefined) { extra += ' AND m.chat_id = ?'; args.push(chatId) }
  if (platform !== undefined) { extra += ' AND m.platform = ?'; args.push(platform) }
  if (account !== undefined) { extra += ' AND c.account = ?'; args.push(account) }
  if (since !== undefined) { extra += ' AND m.timestamp >= ?'; args.push(since) }
  if (until !== undefined) { extra += ' AND m.timestamp <= ?'; args.push(until) }
  if (type !== undefined) { extra += ' AND m.type = ?'; args.push(type) }
  args.push(limit)
  return db().prepare(`
    SELECT m.chat_id, c.name AS chat_name, m.sender_name, m.text, m.type, m.timestamp, m.platform, c.account
    FROM messages_fts f
    JOIN messages m ON m.id = f.rowid
    JOIN chats c ON c.id = m.chat_id
    WHERE messages_fts MATCH ?${extra}
    ORDER BY m.timestamp ASC LIMIT ?
  `).all(...args) as SearchResult[]
}

/** Lists messages of every type, newest first, within one chat or across the archive. */
export function listArchiveMessages(filters?: DbMessageListFilters): { messages: MessageListRow[], has_more: boolean } {
  const { chatId, platform, account, since, until, before, beforeId, type, limit = 50 } = filters ?? {}
  // SQLite reads a negative LIMIT as "no limit" and rejects a fractional one.
  const cap = Math.max(0, Math.min(Math.trunc(limit), 200))
  const args: unknown[] = []
  const conditions: string[] = []
  if (chatId !== undefined) { conditions.push('m.chat_id = ?'); args.push(chatId) }
  if (type !== undefined) { conditions.push('m.type = ?'); args.push(type) }
  if (platform !== undefined) { conditions.push('m.platform = ?'); args.push(platform) }
  if (account !== undefined) { conditions.push('c.account = ?'); args.push(account) }
  if (since !== undefined) { conditions.push('m.timestamp >= ?'); args.push(since) }
  if (until !== undefined) { conditions.push('m.timestamp <= ?'); args.push(until) }
  if (before !== undefined && beforeId !== undefined) {
    conditions.push('(m.timestamp, m.id) < (?, ?)'); args.push(before, beforeId)
  } else if (before !== undefined) { conditions.push('m.timestamp < ?'); args.push(before) }
  args.push(cap + 1)
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  const rows = db().prepare(`
    SELECT m.id, m.chat_id, c.name AS chat_name, m.sender_name, m.text, m.type, m.timestamp, m.is_sender, m.platform, c.account,
           m.media_file_path
    FROM messages m
    JOIN chats c ON c.id = m.chat_id
    ${where}
    ORDER BY m.timestamp DESC, m.id DESC LIMIT ?
  `).all(...args) as MessageListRow[]
  return { messages: rows.slice(0, cap), has_more: rows.length > cap }
}

export function setLastSyncedAt(chatId: number, timestamp: number): void {
  db().prepare('UPDATE chats SET last_synced_at = ? WHERE id = ?').run(timestamp, chatId)
}

export function rebuildFtsIndex(): void {
  rebuildFts(db())
}

export function getDb(): Database.Database { return db() }

/** The archive initDb() last opened, or null when none was; for closing it at exit (src/cli-exit.ts). */
export function currentDb(): Database.Database | null { return _db }

export function getLastSyncedId(chatId: number): string | null {
  const row = db().prepare(`
    SELECT external_id FROM messages WHERE chat_id = ? ORDER BY timestamp DESC LIMIT 1
  `).get(chatId) as { external_id: string } | undefined
  return row?.external_id ?? null
}

export function getPlatformLastSyncedAt(platform: Platform, account: string): number | null {
  const row = db().prepare(
    'SELECT last_synced_at FROM sync_state WHERE platform = ? AND account = ?'
  ).get(platform, account) as { last_synced_at: number } | undefined
  return row?.last_synced_at ?? null
}

export function setPlatformLastSyncedAt(platform: Platform, account: string, ts: number): void {
  db().prepare(
    'INSERT OR REPLACE INTO sync_state (platform, account, last_synced_at) VALUES (?, ?, ?)'
  ).run(platform, account, ts)
}
