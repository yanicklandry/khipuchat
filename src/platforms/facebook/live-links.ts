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

import { getDb } from '../../db'
import type { Message } from '../../db'
import { isRealName } from './direct/mapping'

type Kind = 'thread' | 'message'

const nameKey = (name: string): string => name.trim().normalize('NFC')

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

export function beginExportImport(account: string): void {
  getDb()
    .prepare('INSERT OR REPLACE INTO facebook_imports (account, pid, started_at) VALUES (?, ?, ?)')
    .run(account, process.pid, Math.floor(Date.now() / 1000))
}

/** Only after a complete import: an interrupted one keeps its marker until it is run again. */
export function finishExportImport(account: string): void {
  getDb().prepare('DELETE FROM facebook_imports WHERE account = ?').run(account)
}

export function exportImportState(account: string): ImportState {
  const pid = getDb().prepare('SELECT pid FROM facebook_imports WHERE account = ?').pluck().get(account)
  if (typeof pid !== 'number') return 'none'
  try {
    process.kill(pid, 0) // signal 0 only asks whether the process exists
    return 'running'
  } catch (err) {
    return (err as { code?: string }).code === 'EPERM' ? 'running' : 'interrupted'
  }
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
  const same = (getDb()
    .prepare("SELECT id, external_id, name FROM chats WHERE platform = 'facebook' AND account = ? AND type = 'private'")
    .all(account) as Array<{ id: number; external_id: string; name: string }>).filter((c) => nameKey(c.name) === key)
  if (same.length !== 1) return null
  const chat = same[0]!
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

/** External id of the exported message a live message is linked to, or null. */
export function linkedMessage(account: string, threadId: string, messageId: string): string | null {
  return linkOf(account, 'message', messageKey(threadId, messageId))
}

/**
 * True when the export import already stored this live message: same chat,
 * second, side and text, both with a picture or both without (the export only
 * mentions stickers and GIFs, so a live picture of one is kept). The further
 * photos of an exported message (`:p2`) are not messages of their own.
 */
export function isImportedMessage(account: string, threadId: string, live: Message): boolean {
  if (linkedMessage(account, threadId, live.external_id) !== null) return true
  const db = getDb()
  if (db.prepare('SELECT 1 FROM messages WHERE chat_id = ? AND external_id = ?').get(live.chat_id, live.external_id) !== undefined) return false
  const exportId = db
    .prepare(
      `SELECT external_id FROM messages
       WHERE chat_id = ? AND timestamp = ? AND is_sender = ? AND IFNULL(text, '') = IFNULL(?, '')
         AND (type = 'image') = (? = 'image')
         AND external_id LIKE 'export:%' AND external_id NOT LIKE 'export:%:p%'
         AND external_id NOT IN (SELECT export_id FROM facebook_live_links WHERE account = ? AND kind = 'message')
       ORDER BY id LIMIT 1`,
    )
    .pluck()
    .get(live.chat_id, live.timestamp, live.is_sender, live.text, live.type, account)
  if (typeof exportId !== 'string') return false
  saveLink(account, 'message', messageKey(threadId, live.external_id), exportId)
  return true
}
