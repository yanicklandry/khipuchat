/**
 * Joins live capture to what the export import already stored.
 *
 * Threads: Facebook names a 1:1 conversation differently in the two sources
 * (live: the other person's id, export: a conversation id). The only thing both
 * share is the person's name, so a thread is linked only when that name leaves
 * no doubt. In every unclear case the chats stay separate: two chats of one
 * person are a nuisance, one chat of two people is a mistake.
 *
 * Messages: Messenger replays recent messages when fbbridge connects. One the
 * export holds is not stored again; each exported message stands for one live
 * message only, so two equal messages in the same second are both kept.
 *
 * Links live in the archive, in the same transaction as the messages.
 */

import { randomUUID } from 'crypto'
import { getDb } from '../../db'
import type { Message } from '../../db'
import { isRealName } from './direct/mapping'

type Kind = 'thread' | 'message'

export const nameKey = (name: string): string => name.trim().normalize('NFC')

/** Facebook gives every deleted account the same name ("Facebook user"). */
const isGenericName = (name: string): boolean => /facebook|messenger/i.test(name)

function linkOf(account: string, kind: Kind, liveId: string): string | null {
  const id = getDb()
    .prepare('SELECT export_id FROM facebook_live_links WHERE account = ? AND kind = ? AND live_id = ?')
    .pluck()
    .get(account, kind, liveId)
  return typeof id === 'string' ? id : null
}

function saveLink(account: string, kind: Kind, liveId: string, exportId: string): void {
  getDb().prepare('INSERT INTO facebook_live_links (account, kind, live_id, export_id) VALUES (?, ?, ?, ?)').run(account, kind, liveId, exportId)
}

// ── Import marker ─────────────────────────────────────────────────────────────

export type ImportState = 'none' | 'running' | 'interrupted'

const BEAT_EVERY_MS = 20_000
/** Nine missed beats: the import is gone (stopped, crashed, or the Mac slept). */
const BEAT_STALE_SECONDS = 180

const nowSeconds = (): number => Math.floor(Date.now() / 1000)

export interface ExportImportRun {
  /** Only after a complete import: an interrupted one keeps its marker until it is run again. */
  finish(): void
  /** Stops the heartbeat, whatever happened. */
  stop(): void
}

/** A heartbeat rather than a process id: ids are reused, and mean nothing across containers. */
export function beginExportImport(account: string): ExportImportRun {
  const runId = randomUUID()
  getDb().prepare('INSERT OR REPLACE INTO facebook_imports (account, run_id, beat_at) VALUES (?, ?, ?)').run(account, runId, nowSeconds())
  const timer = setInterval(() => {
    try {
      getDb().prepare('UPDATE facebook_imports SET beat_at = ? WHERE account = ? AND run_id = ?').run(nowSeconds(), account, runId)
    } catch {
      // The archive is busy: the next beat will do.
    }
  }, BEAT_EVERY_MS)
  timer.unref()
  return {
    finish: () => void getDb().prepare('DELETE FROM facebook_imports WHERE account = ? AND run_id = ?').run(account, runId),
    stop: () => clearInterval(timer),
  }
}

export function exportImportState(account: string): ImportState {
  const beat = getDb().prepare('SELECT beat_at FROM facebook_imports WHERE account = ?').pluck().get(account)
  if (typeof beat !== 'number') return 'none'
  return Math.abs(nowSeconds() - beat) <= BEAT_STALE_SECONDS ? 'running' : 'interrupted'
}

// ── Chats by name ─────────────────────────────────────────────────────────────

function privateChatsNamed(account: string, name: string): Array<{ id: number; external_id: string; name: string }> {
  const key = nameKey(name)
  return (getDb()
    .prepare("SELECT id, external_id, name FROM chats WHERE platform = 'facebook' AND account = ? AND type = 'private'")
    .all(account) as Array<{ id: number; external_id: string; name: string }>).filter((c) => nameKey(c.name) === key)
}

/** The one 1:1 chat with this person, or null when the name leaves any doubt. */
export function onlyChatWith(account: string, name: string): { id: number; external_id: string; name: string } | null {
  if (isGenericName(name)) return null
  const same = privateChatsNamed(account, name)
  return same.length === 1 ? same[0]! : null
}

/** The live message stored in place of this exported one, with its chat, or null. */
export function liveInstead(account: string, exportId: string): { id: number; external_id: string; message: string } | null {
  const live = getDb().prepare("SELECT live_id FROM facebook_live_links WHERE account = ? AND kind = 'message' AND export_id = ?").pluck().get(account, exportId)
  if (typeof live !== 'string') return null
  const find = getDb().prepare(
    "SELECT c.id, c.external_id, m.external_id AS message FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.external_id = ? AND c.platform = 'facebook' AND c.account = ? AND c.external_id = ?",
  )
  // Both halves of "<thread id>/<message id>" may hold a slash: take the split that names a stored message.
  for (let i = live.indexOf('/'); i >= 0; i = live.indexOf('/', i + 1)) {
    const thread = live.slice(0, i)
    const row = find.get(live.slice(i + 1), account, linkedChat(account, thread) ?? thread) as { id: number; external_id: string; message: string } | undefined
    if (row) return row
  }
  return null
}

// ── Threads ───────────────────────────────────────────────────────────────────

/** External id of the exported chat a live thread is already linked to, or null. */
export function linkedChat(account: string, threadId: string): string | null {
  return linkOf(account, 'thread', threadId)
}

/**
 * Links a live thread to the exported 1:1 chat of the same person and returns
 * that chat's external id, or null. All must hold: every conversation of the
 * export is imported, the thread id is a contact with a real name no other
 * contact has, exactly one private chat of the account has that name, that chat
 * holds imported messages, belongs to no other contact, and is not linked yet.
 */
export function linkExportedChat(account: string, threadId: string, contacts: ReadonlyMap<string, string>): string | null {
  if (exportImportState(account) !== 'none') return null
  const name = contacts.get(threadId)
  if (!isRealName(name, threadId) || isGenericName(name)) return null
  const key = nameKey(name)
  for (const [id, other] of contacts) if (id !== threadId && nameKey(other) === key) return null
  const chat = onlyChatWith(account, name)
  if (chat === null) return null
  if (contacts.has(chat.external_id)) return null
  const linked = getDb().prepare("SELECT 1 FROM facebook_live_links WHERE account = ? AND kind = 'thread' AND export_id = ?").get(account, chat.external_id)
  if (linked !== undefined) return null
  const imported = getDb().prepare("SELECT 1 FROM messages WHERE chat_id = ? AND external_id LIKE 'export:%' LIMIT 1").get(chat.id)
  if (imported === undefined) return null
  saveLink(account, 'thread', threadId, chat.external_id)
  return chat.external_id
}

// ── Messages ──────────────────────────────────────────────────────────────────

const messageKey = (threadId: string, messageId: string): string => `${threadId}/${messageId}`

/** External id of the exported message stored in place of a live one, or null. */
export function importedInstead(account: string, threadId: string, chatId: number, messageId: string): string | null {
  const id = linkOf(account, 'message', messageKey(threadId, messageId))
  if (id === null) return null
  // The link also exists when the live message is the stored one (see isLiveMessage).
  return getDb().prepare('SELECT 1 FROM messages WHERE chat_id = ? AND external_id = ?').get(chatId, id) === undefined ? null : id
}

function takeOverEntry(account: string, threadId: string, live: Message): void {
  const db = getDb()
  // Message ids of encrypted chats are short numbers; the ids made for the main export are 32 hex digits.
  const entry = db
    .prepare(
      `SELECT id, external_id FROM messages m
       WHERE chat_id = ? AND timestamp = ? AND is_sender = ? AND IFNULL(text, '') = IFNULL(?, '')
         AND type = 'other' AND media_file_path IS NULL
         AND external_id GLOB 'export:[0-9]*' AND external_id NOT GLOB 'export:*[^0-9]*' AND length(external_id) < 32
         AND NOT EXISTS (SELECT 1 FROM facebook_live_links l WHERE l.account = ? AND l.kind = 'message' AND l.export_id = m.external_id)
       ORDER BY id LIMIT 1`,
    )
    .get(live.chat_id, live.timestamp, live.is_sender, live.text, account) as { id: number; external_id: string } | undefined
  if (entry === undefined) return
  db.prepare("UPDATE messages SET external_id = ?, type = 'image' WHERE id = ?").run(live.external_id, entry.id)
  saveLink(account, 'message', messageKey(threadId, live.external_id), entry.external_id)
}

/**
 * True when the export import already stored this live message: same chat,
 * second, side and text, both with a picture or both without (the export only
 * mentions stickers and GIFs, so a live picture of one is kept). The further
 * photos of an exported message (`:p2`) are not messages of their own.
 *
 * An encrypted chats download without media holds a photo as an empty entry. The
 * live picture takes that entry over, under its live id, and is then stored on it.
 */
export function isImportedMessage(account: string, threadId: string, live: Message): boolean {
  if (importedInstead(account, threadId, live.chat_id, live.external_id) !== null) return true
  const db = getDb()
  if (db.prepare('SELECT 1 FROM messages WHERE chat_id = ? AND external_id = ?').get(live.chat_id, live.external_id) !== undefined) return false
  const exportId = db
    .prepare(
      `SELECT external_id FROM messages m
       WHERE chat_id = ? AND timestamp = ? AND is_sender = ? AND IFNULL(text, '') = IFNULL(?, '')
         AND (type = 'image') = (? = 'image')
         AND external_id LIKE 'export:%' AND external_id NOT LIKE 'export:%:p%'
         AND NOT EXISTS (SELECT 1 FROM facebook_live_links l WHERE l.account = ? AND l.kind = 'message' AND l.export_id = m.external_id)
       ORDER BY id LIMIT 1`,
    )
    .pluck()
    .get(live.chat_id, live.timestamp, live.is_sender, live.text, live.type, account)
  if (typeof exportId !== 'string') {
    if (live.type === 'image') takeOverEntry(account, threadId, live)
    return false
  }
  saveLink(account, 'message', messageKey(threadId, live.external_id), exportId)
  return true
}

/**
 * The other direction: true when live capture already stored this exported
 * message. Same rules, except that a live picture also stands for an exported
 * message without one (a sticker). `sideKnown` is false when the import could
 * not tell which participant is the owner.
 */
export function isLiveMessage(account: string, chatExternalId: string, exported: Message, sideKnown: boolean): boolean {
  const db = getDb()
  if (db.prepare('SELECT 1 FROM messages WHERE chat_id = ? AND external_id = ?').get(exported.chat_id, exported.external_id) !== undefined) return false
  const linked = db
    .prepare("SELECT live_id FROM facebook_live_links WHERE account = ? AND kind = 'message' AND export_id = ?")
    .get(account, exported.external_id)
  if (linked !== undefined) return true
  const live = db.prepare("SELECT live_id FROM facebook_live_links WHERE account = ? AND kind = 'thread' AND export_id = ?").pluck().get(account, chatExternalId)
  const threadId = typeof live === 'string' ? live : chatExternalId
  const messageId = db
    .prepare(
      `SELECT external_id FROM messages m
       WHERE chat_id = ? AND timestamp = ? AND (? = 0 OR is_sender = ?) AND IFNULL(text, '') = IFNULL(?, '')
         AND (type = 'image' OR ? <> 'image')
         AND external_id NOT LIKE 'export:%'
         AND NOT EXISTS (SELECT 1 FROM facebook_live_links l WHERE l.account = ? AND l.kind = 'message' AND l.live_id = ? || '/' || m.external_id)
       ORDER BY (type = 'image') = (? = 'image') DESC, id LIMIT 1`,
    )
    .pluck()
    .get(exported.chat_id, exported.timestamp, sideKnown ? 1 : 0, exported.is_sender, exported.text, exported.type, account, threadId, exported.type)
  if (typeof messageId !== 'string') return false
  saveLink(account, 'message', messageKey(threadId, messageId), exported.external_id)
  return true
}
