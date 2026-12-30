/**
 * Imports a Facebook Messenger export (DYI JSON and/or the secure-storage
 * export) into the archive through the shared helpers. It contacts no Facebook
 * or Meta server: it only reads the files it is given.
 *
 * Idempotent: chats are keyed by thread, messages by a stable content hash
 * (exportMessageId), so a second run of the same export adds nothing. A photo
 * whose stored file has gone missing is stored again.
 *
 * The secure-storage export names no thread, so its chat is found by a message
 * already stored, else by the person's name when only one chat can be meant.
 *
 * A row holds one photo, so a message with several photos becomes several rows:
 * the message itself with the first photo the export holds, then one image row per
 * further photo.
 */

import fs from 'fs'
import path from 'path'
import { beginExportImport, isLiveMessage, liveInstead, nameKey, onlyChatWith, type ExportImportRun } from '../live-links'
import { getChatName, getDb, insertMessage, updateMessageMedia, upsertChat } from '../../../db'
import type { Message, MessageType, Platform } from '../../../db'
import { storeMedia } from '../../../media-storage'
import { extractText } from '../../../ocr'
import { isIndexed } from '../../../vec-db'
import { embedNewChats, embedNewMessages } from '../../../index-embeddings'
import {
  exportMessageId,
  ownerFromParticipants,
  ownerFromProfile,
  parseConversation,
  type ParsedConversation,
  type ParsedMessage,
} from './parse'
import type { ExportSource } from '../../../export-source'

const FACEBOOK: Platform = 'facebook'
const PROFILE_PATHS = [
  'personal_information/profile_information/profile_information.json',
  'profile_information/profile_information.json',
]

export type OwnerSource = 'me' | 'profile' | 'participants' | 'none'

export interface ImportSummary {
  conversations: number
  messagesAdded: number
  messagesPresent: number
  photosStored: number
  photosMissing: number
  photosFailed: number
  skippedFiles: number
  ownerSource: OwnerSource
  /** Messages marked as sent by the owner (0 with a known owner means the name did not match). */
  ownerMessages: number
  /** Messages skipped because live capture already stored them (same time and text). */
  alreadyLive: number
}

export interface ImportOptions {
  account: string
  /** The owner's display name as it appears in the export (`--me`). */
  me: string | null
  /** Names of the account's Messenger contacts, when live capture knows them: a name two of them share says nothing. */
  contactNames?: readonly string[]
  /** Progress lines; never given names, ids or message text. */
  log?: (line: string) => void
}

const CHUNK = /(^|\/)message_\d+\.json$/
const SECURE_SEGMENT = /secure|encrypted/i
/** Counts Facebook adds to a secure-storage export; not a conversation. */
const REPORT = /(^|[/:])export_report\.json$/

/**
 * Files that should hold a conversation, for the files of one input (folder or
 * zip); anything else in the export is ignored, not counted.
 */
export function conversationFiles(files: readonly string[]): string[] {
  const chunks = files.filter((f) => CHUNK.test(f))
  const json = files.filter((f) => f.toLowerCase().endsWith('.json') && !CHUNK.test(f) && !REPORT.test(f))
  // A secure-storage export on its own has no DYI chunks: every JSON file is a candidate.
  const secure = chunks.length === 0 ? json : json.filter((f) => f.split('/').slice(0, -1).some((s) => SECURE_SEGMENT.test(s)))
  return [...chunks, ...secure].sort()
}

const sameName = (a: string, b: string): boolean => a.normalize('NFC').trim().toLowerCase() === b.normalize('NFC').trim().toLowerCase()

async function readJson(source: ExportSource, rel: string): Promise<unknown> {
  return JSON.parse((await source.read(rel)).toString('utf8'))
}

async function resolveOwner(source: ExportSource, files: readonly string[], me: string | null): Promise<{ owner: string | null; from: OwnerSource }> {
  if (me && me.trim()) return { owner: me.trim(), from: 'me' }
  for (const p of PROFILE_PATHS) {
    const rel = source.resolve(p)
    if (!rel) continue
    try {
      const name = ownerFromProfile(await readJson(source, rel))
      if (name) return { owner: name, from: 'profile' }
    } catch {
      // unreadable profile: fall through to the participant rule
    }
  }
  // Participants only (messages are dropped right away) to keep memory flat.
  const people: ParsedConversation[] = []
  for (const rel of files) {
    try {
      const conv = parseConversation(await readJson(source, rel), rel)
      if (conv) people.push({ ...conv, messages: [] })
    } catch {
      // counted as skipped during the import pass
    }
  }
  const owner = ownerFromParticipants(people)
  return owner ? { owner, from: 'participants' } : { owner: null, from: 'none' }
}

function chatName(conv: ParsedConversation, owner: string | null, stored: string | null): string {
  if (conv.title) return conv.title
  const others = conv.participants.filter((p) => !(owner && sameName(p, owner)))
  if (others.length > 0) return others.join(', ')
  return stored ?? conv.threadKey
}

/**
 * How many people of each name the conversations without a thread id are with.
 * Files that share a message are one chat, from two downloads.
 */
async function countPeople(source: ExportSource, files: readonly string[], contactNames: readonly string[]): Promise<Map<string, number>> {
  const chats = new Map<string, Array<Set<string>>>()
  for (const rel of files) {
    if (CHUNK.test(rel)) continue
    try {
      const conv = parseConversation(await readJson(source, rel), rel)
      if (!conv?.title || conv.shape !== 'secure') continue
      const ids = new Set(conv.messages.flatMap((m) => (m.id === null ? [] : [m.id])))
      const same = chats.get(nameKey(conv.title)) ?? []
      const shared = same.filter((s) => [...ids].some((id) => s.has(id)))
      for (const s of shared) for (const id of s) ids.add(id)
      chats.set(nameKey(conv.title), [...same.filter((s) => !shared.includes(s)), ids])
    } catch {
      // counted as skipped during the import pass
    }
  }
  const contacts = new Map<string, number>()
  for (const n of contactNames) contacts.set(nameKey(n), (contacts.get(nameKey(n)) ?? 0) + 1)
  return new Map([...chats].map(([name, list]) => [name, Math.max(list.length, contacts.get(name) ?? 0)]))
}

/** The stored chat a conversation without a thread id belongs to, or null for a new one. */
function findChat(account: string, conv: ParsedConversation, people: ReadonlyMap<string, number>): { id: number; external_id: string } | null {
  const byMessage = getDb().prepare(
    "SELECT c.id, c.external_id FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.external_id = ? AND c.platform = 'facebook' AND c.account = ?",
  )
  for (const m of conv.messages) {
    if (m.id === null) continue
    const chat = byMessage.get(`export:${m.id}`, account) as { id: number; external_id: string } | undefined
    if (chat) return chat
    const live = liveInstead(account, `export:${m.id}`)
    if (live) return live
  }
  if (conv.type !== 'private' || !conv.title || people.get(nameKey(conv.title)) !== 1) return null
  return onlyChatWith(account, conv.title)
}

function extOf(rel: string): string {
  const ext = path.extname(rel).slice(1).toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext || 'jpg'
}

interface Pending { photo: string; externalId: string }

/** True when a stored photo is still there; an empty file counts as missing. */
function fileIsThere(file: string): boolean {
  try {
    return fs.statSync(file).size > 0
  } catch {
    return false
  }
}

export async function importExport(source: ExportSource, opts: ImportOptions): Promise<ImportSummary> {
  // Live capture waits meanwhile: names are only certain once every chat is in.
  const run = beginExportImport(opts.account)
  try {
    return await importAll(source, opts, run)
  } finally {
    run.stop()
  }
}

async function importAll(source: ExportSource, opts: ImportOptions, run: ExportImportRun): Promise<ImportSummary> {
  const log = opts.log ?? (() => {})
  // Per input: a secure-storage export passed next to DYI zips keeps all its JSON files.
  const sorted = [...new Set(source.groups().flatMap(conversationFiles))].sort()
  // The main export first: encrypted chats continue its chats.
  const files = [...sorted.filter((f) => CHUNK.test(f)), ...sorted.filter((f) => !CHUNK.test(f))]
  const { owner, from } = await resolveOwner(source, files, opts.me)
  const summary: ImportSummary = {
    conversations: 0, messagesAdded: 0, messagesPresent: 0,
    photosStored: 0, photosMissing: 0, photosFailed: 0, skippedFiles: 0, ownerSource: from,
    ownerMessages: 0, alreadyLive: 0,
  }
  const people = await countPeople(source, files, opts.contactNames ?? [])
  const seenThreads = new Set<string>()
  const touched = new Set<number>()
  // Repeat counters live per folder: all chunks of one DYI thread share a folder.
  let folder: string | null = null
  let occurrences = new Map<string, number>()

  for (const [i, rel] of files.entries()) {
    const dir = rel.split('/').slice(0, -1).join('/')
    if (dir !== folder) { folder = dir; occurrences = new Map() }
    let conv: ParsedConversation | null
    try {
      conv = parseConversation(await readJson(source, rel), rel)
    } catch {
      conv = null
    }
    if (!conv) { summary.skippedFiles++; continue }
    // Facebook lists encrypted chats that hold nothing (any more): no chat for those.
    if (conv.shape === 'secure' && conv.messages.length === 0) continue

    if (!seenThreads.has(conv.threadKey)) { seenThreads.add(conv.threadKey); summary.conversations++ }
    const joined = conv.threadKnown ? null : findChat(opts.account, conv, people)
    const chatKey = joined?.external_id ?? conv.threadKey
    const stored = getChatName(FACEBOOK, opts.account, conv.threadKey)
    const chatId = joined?.id ?? upsertChat({
      external_id: conv.threadKey,
      account: opts.account,
      name: chatName(conv, owner, stored),
      type: conv.type,
      username: null,
      platform: FACEBOOK,
    })
    touched.add(chatId)

    const rows: Message[] = []
    const photoRows: Message[] = []
    const photos: Pending[] = []
    for (const m of conv.messages) {
      const id = messageIdFor(conv.threadKey, m, occurrences)
      const timestamp = Math.floor(m.timestampMs / 1000)
      const mine = owner !== null && m.senderName !== null && sameName(m.senderName, owner)
      const found = m.photos.map((p) => source.resolve(p, rel))
      const first = found.findIndex((p) => p !== null)
      const type: MessageType = first >= 0 ? 'image' : m.text !== null ? 'text' : 'other'
      const row: Message = {
        external_id: id,
        chat_id: chatId,
        sender_id: null,
        sender_name: m.senderName,
        text: m.text,
        type,
        timestamp,
        is_sender: mine ? 1 : 0,
        reply_to_external_id: null,
        platform: FACEBOOK,
      }
      /** The first photo goes on the message's own row, each further one on a row of its own. */
      const addPhotos = (ownRow: string): void => {
        for (const [n, photo] of found.entries()) {
          if (photo === null) continue
          const externalId = n === first ? ownRow : `${id}:p${n + 1}`
          if (n !== first) photoRows.push({ ...row, external_id: externalId, text: null, type: 'image' })
          photos.push({ photo, externalId })
        }
      }
      if (isLiveMessage(opts.account, chatKey, row, owner !== null)) {
        summary.alreadyLive++
        // Live capture stores one picture of a message, and may have missed it;
        // storePhoto leaves a stored one alone.
        const live = first >= 0 ? liveInstead(opts.account, id) : null
        if (live?.id === chatId) addPhotos(live.message)
        continue
      }
      if (mine) summary.ownerMessages++
      summary.photosMissing += found.filter((p) => p === null).length
      rows.push(row)
      addPhotos(id)
    }
    getDb().transaction(() => {
      for (const row of rows) {
        if (insertMessage(row).outcome === 'inserted') summary.messagesAdded++
        else summary.messagesPresent++
      }
      for (const row of photoRows) insertMessage(row)
    })()
    for (const p of photos) await storePhoto(source, chatId, p, summary)
    if ((i + 1) % 50 === 0) log(`  ${i + 1}/${files.length} files read`)
  }

  run.finish()

  const ids = [...touched]
  if (ids.length > 0) {
    if (isIndexed('messages')) await embedNewMessages(ids)
    if (isIndexed('chats')) await embedNewChats(ids)
  }
  return summary
}

function messageIdFor(threadKey: string, m: ParsedMessage, occurrences: Map<string, number>): string {
  if (m.id !== null) return `export:${m.id}`
  const base = exportMessageId(threadKey, m, 0)
  const n = occurrences.get(base) ?? 0
  occurrences.set(base, n + 1)
  return n === 0 ? base : exportMessageId(threadKey, m, n)
}

async function storePhoto(source: ExportSource, chatId: number, p: Pending, summary: ImportSummary): Promise<void> {
  try {
    const row = getDb()
      .prepare('SELECT id, media_file_path, ocr_text FROM messages WHERE chat_id = ? AND external_id = ?')
      .get(chatId, p.externalId) as { id: number; media_file_path: string | null; ocr_text: string | null } | undefined
    if (!row || (row.media_file_path && fileIsThere(row.media_file_path))) return
    const data = await source.read(p.photo)
    if (data.length === 0) { summary.photosMissing++; return }
    const file = storeMedia({ platform: FACEBOOK, chatId, externalId: p.externalId.replace(/:/g, '_'), ext: extOf(p.photo), data })
    updateMessageMedia(row.id, { media_file_path: file })
    // A message first imported without its photo was not stored as an image.
    getDb().prepare("UPDATE messages SET type = 'image' WHERE id = ? AND type <> 'image'").run(row.id)
    summary.photosStored++
    if (row.ocr_text === null) updateMessageMedia(row.id, { ocr_text: await extractText(data) })
  } catch (err) {
    // The message of a file error holds its path, and so a name and a thread id.
    console.error(`[facebook-export] one photo failed: ${(err as { code?: string } | null)?.code ?? 'unreadable'}`)
    summary.photosFailed++
  }
}
