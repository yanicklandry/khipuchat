/**
 * Pure parsing of Facebook's Messenger exports. No I/O.
 *
 * Two shapes are recognised:
 * - "Download Your Information" (DYI) JSON: snake_case, one `message_N.json`
 *   per chunk of a thread: participants[].name, messages[].sender_name,
 *   timestamp_ms, content, photos[].uri, is_unsent, title, thread_path,
 *   thread_type. Text is double-encoded (UTF-8 bytes as \u00XX), see fixMojibake.
 * - Messenger "secure storage" (end-to-end encrypted chats) JSON, not publicly
 *   documented. A real one (December 2026) holds one `<name>_<n>.json` per chat:
 *   participants (strings), threadName (the file's name), messages[] with
 *   messageId, senderName, timestamp, text, type (text, link, media,
 *   placeholder), media[].uri and isUnsent. Text is plain UTF-8, there is no
 *   thread id, and <n> is only a position in that download. Parsing stays
 *   tolerant: snake_case names and participants as objects also work.
 * Anything else returns null and is counted as skipped by the importer.
 */

import { createHash } from 'crypto'

export interface ParsedMessage {
  /** The export's own message id (secure storage only). */
  id: string | null
  senderName: string | null
  timestampMs: number
  text: string | null
  /** Photo paths as written in the export (relative to the export root). */
  photos: string[]
  /** Video, audio, file, sticker, gif or share without text. */
  other: boolean
}

export interface ParsedConversation {
  /** Chat external id. Stable across exports only when `threadKnown`. */
  threadKey: string
  /** False when the export names no thread: the importer then looks for the chat by its messages and person. */
  threadKnown: boolean
  title: string | null
  type: 'private' | 'group'
  participants: string[]
  messages: ParsedMessage[]
  shape: 'dyi' | 'secure'
}

/**
 * Undo Facebook's double encoding: every UTF-8 byte was written as one code
 * point U+0000..U+00FF. Only strings made of such code points that decode to
 * valid UTF-8 are changed, so already-correct text is left alone.
 */
export function fixMojibake(s: string): string {
  if (!/[\u0080-ÿ]/.test(s) || /[^\u0000-ÿ]/.test(s)) return s
  const decoded = Buffer.from(s, 'latin1').toString('utf8')
  return decoded.includes('�') ? s : decoded
}

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null)
type ReadText = (v: unknown) => string | null
const plainText: ReadText = (v) => (typeof v === 'string' && v.length > 0 ? v : null)
const text: ReadText = (v) => { const s = plainText(v); return s === null ? null : fixMojibake(s) }
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined) return o[k]
  return undefined
}

function participantNames(raw: unknown, read: ReadText): string[] {
  if (!Array.isArray(raw)) return []
  const names: string[] = []
  for (const p of raw) {
    const name = read(typeof p === 'string' ? p : obj(p)?.['name'])
    if (name) names.push(name)
  }
  return names
}

function mediaUris(m: Record<string, unknown>, ...keys: string[]): string[] {
  const uris: string[] = []
  for (const key of keys) {
    const list = m[key]
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const uri = obj(item)?.['uri']
      if (typeof uri === 'string' && uri.length > 0) uris.push(uri)
    }
  }
  return uris
}

const IMAGE_EXT = /\.(jpe?g|png|gif|webp)$/i
const OTHER_KEYS = ['videos', 'audio_files', 'files', 'gifs', 'sticker', 'share', 'audioFiles']
const MESSAGE_ID = /^[\w.$-]{1,128}$/

function parseMessage(raw: unknown, read: ReadText, secure: boolean): ParsedMessage | null {
  const m = obj(raw)
  if (!m) return null
  if (pick(m, 'is_unsent', 'isUnsent') === true) return null
  let ts = pick(m, 'timestamp_ms', 'timestampMs', 'timestamp')
  if (typeof ts === 'string' && /^\d+$/.test(ts)) ts = Number(ts)
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  // Seconds (secure storage may use them) => milliseconds.
  const timestampMs = ts < 1e11 ? ts * 1000 : ts
  const body = read(pick(m, 'content', 'text', 'body'))
  // The pictures of a link are its preview, not photos somebody sent.
  const kind = secure && typeof m['type'] === 'string' ? m['type'] : 'text'
  const link = kind === 'link'
  const media = link ? [] : mediaUris(m, 'photos', 'media', 'images')
  const photos = media.filter((u) => IMAGE_EXT.test(u))
  const other = kind !== 'text' || media.length > photos.length || OTHER_KEYS.some((k) => m[k] !== undefined && m[k] !== null)
  if (body === null && photos.length === 0 && !other) return null
  const id = secure ? pick(m, 'messageId', 'message_id') : null
  return { id: typeof id === 'string' && MESSAGE_ID.test(id) ? id : null, senderName: read(pick(m, 'sender_name', 'senderName', 'sender')), timestampMs, text: body, photos, other }
}

/** `inbox/examplefriend_1234567890` => `1234567890`; otherwise `export:<path>`. */
export function threadKeyFrom(threadPath: string | null, fallback: string): string {
  const p = threadPath ?? fallback
  const m = /_(\d{6,})$/.exec(p.replace(/\/+$/, ''))
  return m ? m[1]! : `export:${p}`
}

/** Parse one conversation file; `relPath` is the file's path inside the export. */
export function parseConversation(json: unknown, relPath: string): ParsedConversation | null {
  const o = obj(json)
  if (!o || !Array.isArray(o['messages'])) return null
  // Only secure storage has threadName, and it is not double-encoded.
  const read = typeof o['threadName'] === 'string' ? plainText : text
  const participants = participantNames(o['participants'], read)
  const isDyi = typeof o['thread_path'] === 'string' || typeof o['is_still_participant'] === 'boolean'
  const messages = (o['messages'] as unknown[]).map((m) => parseMessage(m, read, !isDyi)).filter((m): m is ParsedMessage => m !== null)
  if (participants.length === 0 && messages.length === 0) return null

  const folder = relPath.split('/').slice(0, -1).join('/')
  const threadPath = typeof o['thread_path'] === 'string' ? o['thread_path'] : null
  const explicitId = pick(o, 'threadId', 'thread_id')
  const first = messages.reduce<ParsedMessage | null>((a, m) => (m.id !== null && (a === null || m.timestampMs < a.timestampMs) ? m : a), null)
  let threadKnown = true
  let threadKey: string
  if (typeof explicitId === 'string' && explicitId.length > 0) threadKey = explicitId
  else if (typeof explicitId === 'number') threadKey = String(explicitId)
  else if (!isDyi && first !== null) { threadKey = `export:e2ee/${first.id}`; threadKnown = false }
  else threadKey = threadKeyFrom(threadPath, folder || relPath)
  const threadType = pick(o, 'thread_type', 'threadType')
  const group = typeof threadType === 'string' ? /group/i.test(threadType) : participants.length > 2
  const title = read(pick(o, 'title', 'threadName', 'thread_name', 'name'))
  // "Friend Example_12" => "Friend Example", only when that is a participant.
  const person = isDyi ? undefined : title?.replace(/_\d+$/, '')
  return {
    threadKey,
    threadKnown,
    title: person !== undefined && participants.some((p) => p.normalize('NFC') === person.normalize('NFC')) ? person : title,
    type: group ? 'group' : 'private',
    participants,
    messages,
    shape: isDyi ? 'dyi' : 'secure',
  }
}

/** The owner's name from DYI's profile_information.json, or null. */
export function ownerFromProfile(json: unknown): string | null {
  const profile = obj(obj(json)?.['profile_v2'])
  return text(obj(profile?.['name'])?.['full_name'])
}

/** The one participant present in every conversation (two or more needed), or null. */
export function ownerFromParticipants(conversations: readonly ParsedConversation[]): string | null {
  const withPeople = conversations.filter((c) => c.participants.length > 0)
  if (withPeople.length < 2) return null
  let common = new Set(withPeople[0]!.participants)
  for (const c of withPeople.slice(1)) common = new Set(c.participants.filter((p) => common.has(p)))
  return common.size === 1 ? [...common][0]! : null
}

/**
 * Stable message id for exports that carry none. Same thread, sender, time and content
 * (photos by file name) give the same id on every import, also from a newer
 * export with another folder layout; `occurrence` separates true repeats.
 */
export function exportMessageId(threadKey: string, m: ParsedMessage, occurrence: number): string {
  const h = createHash('sha1')
  // Photo file names only: Facebook has moved the export's top folders between versions.
  const photos = m.photos.map((p) => p.split('/').pop() ?? p).join('|')
  h.update([threadKey, m.senderName ?? '', String(m.timestampMs), m.text ?? '', photos, String(occurrence)].join('\u0000'))
  return `export:${h.digest('hex').slice(0, 32)}`
}
