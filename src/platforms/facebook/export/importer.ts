/**
 * Imports a Facebook Messenger export (DYI JSON and/or the secure-storage
 * export) into the archive through the shared helpers. It contacts no Facebook
 * or Meta server: it only reads the files it is given.
 *
 * Idempotent: chats are keyed by thread, messages by a stable content hash
 * (exportMessageId), so a second run of the same export adds nothing.
 */

import path from 'path'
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
import type { ExportSource } from './source'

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
  /** Progress lines; never given names, ids or message text. */
  log?: (line: string) => void
}

const CHUNK = /(^|\/)message_\d+\.json$/
const SECURE_SEGMENT = /secure|encrypted/i

/**
 * Files that should hold a conversation, for the files of one input (folder or
 * zip); anything else in the export is ignored, not counted.
 */
export function conversationFiles(files: readonly string[]): string[] {
  const chunks = files.filter((f) => CHUNK.test(f))
  const json = files.filter((f) => f.toLowerCase().endsWith('.json') && !CHUNK.test(f))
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

function extOf(rel: string): string {
  const ext = path.extname(rel).slice(1).toLowerCase()
  return ext === 'jpeg' ? 'jpg' : ext || 'jpg'
}

interface Pending { photo: string; externalId: string }

export async function importExport(source: ExportSource, opts: ImportOptions): Promise<ImportSummary> {
  const log = opts.log ?? (() => {})
  // Per input: a secure-storage export passed next to DYI zips keeps all its JSON files.
  const files = [...new Set(source.groups().flatMap(conversationFiles))].sort()
  const { owner, from } = await resolveOwner(source, files, opts.me)
  const summary: ImportSummary = {
    conversations: 0, messagesAdded: 0, messagesPresent: 0,
    photosStored: 0, photosMissing: 0, photosFailed: 0, skippedFiles: 0, ownerSource: from,
    ownerMessages: 0, alreadyLive: 0,
  }
  // A message live capture (fbbridge) already stored in this chat: same second, same text.
  const liveCopy = getDb().prepare(
    "SELECT 1 FROM messages WHERE chat_id = ? AND timestamp = ? AND external_id NOT LIKE 'export:%' AND IFNULL(text, '') = IFNULL(?, '') LIMIT 1",
  )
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

    if (!seenThreads.has(conv.threadKey)) { seenThreads.add(conv.threadKey); summary.conversations++ }
    const stored = getChatName(FACEBOOK, opts.account, conv.threadKey)
    const chatId = upsertChat({
      external_id: conv.threadKey,
      account: opts.account,
      name: chatName(conv, owner, stored),
      type: conv.type,
      username: null,
      platform: FACEBOOK,
    })
    touched.add(chatId)

    const rows: Message[] = []
    const photos: Pending[] = []
    for (const m of conv.messages) {
      const id = messageIdFor(conv.threadKey, m, occurrences)
      const timestamp = Math.floor(m.timestampMs / 1000)
      if (liveCopy.get(chatId, timestamp, m.text) !== undefined) { summary.alreadyLive++; continue }
      const mine = owner !== null && m.senderName !== null && sameName(m.senderName, owner)
      if (mine) summary.ownerMessages++
      const photo = m.photos.map((p) => source.resolve(p)).find((p): p is string => p !== null) ?? null
      if (m.photos.length > 0 && photo === null) summary.photosMissing++
      const type: MessageType = photo ? 'image' : m.text !== null ? 'text' : 'other'
      rows.push({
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
      })
      if (photo) photos.push({ photo, externalId: id })
    }
    getDb().transaction(() => {
      for (const row of rows) {
        if (insertMessage(row).outcome === 'inserted') summary.messagesAdded++
        else summary.messagesPresent++
      }
    })()
    for (const p of photos) await storePhoto(source, chatId, p, summary)
    if ((i + 1) % 50 === 0) log(`  ${i + 1}/${files.length} files read`)
  }

  const ids = [...touched]
  if (ids.length > 0) {
    if (isIndexed('messages')) await embedNewMessages(ids)
    if (isIndexed('chats')) await embedNewChats(ids)
  }
  return summary
}

function messageIdFor(threadKey: string, m: ParsedMessage, occurrences: Map<string, number>): string {
  const base = exportMessageId(threadKey, m, 0)
  const n = occurrences.get(base) ?? 0
  occurrences.set(base, n + 1)
  return n === 0 ? base : exportMessageId(threadKey, m, n)
}

async function storePhoto(source: ExportSource, chatId: number, p: Pending, summary: ImportSummary): Promise<void> {
  try {
    const row = getDb()
      .prepare('SELECT id, media_file_path FROM messages WHERE chat_id = ? AND external_id = ?')
      .get(chatId, p.externalId) as { id: number; media_file_path: string | null } | undefined
    if (!row || row.media_file_path) return
    const data = await source.read(p.photo)
    if (data.length === 0) { summary.photosMissing++; return }
    const file = storeMedia({ platform: FACEBOOK, chatId, externalId: p.externalId.replace(/:/g, '_'), ext: extOf(p.photo), data })
    updateMessageMedia(row.id, { media_file_path: file, ocr_text: await extractText(data) })
    summary.photosStored++
  } catch (err) {
    console.error(`[facebook-export] one photo failed: ${err instanceof Error ? err.message : String(err)}`)
    summary.photosFailed++
  }
}
