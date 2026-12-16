/**
 * Pure parsing of Facebook's Messenger exports. No I/O.
 *
 * Two shapes are recognised:
 * - "Download Your Information" (DYI) JSON: snake_case, one `message_N.json`
 *   per chunk of a thread: participants[].name, messages[].sender_name,
 *   timestamp_ms, content, photos[].uri, is_unsent, title, thread_path,
 *   thread_type. Text is double-encoded (UTF-8 bytes as \u00XX), see fixMojibake.
 * - Messenger "secure storage" (end-to-end encrypted chats) JSON. Its field
 *   names are not publicly documented, so parsing is tolerant: camelCase
 *   (threadName, senderName, text, timestamp, media[].uri, isUnsent) or the
 *   snake_case names above, and participants as strings or objects.
 * Anything else returns null and is counted as skipped by the importer.
 */

import { createHash } from 'crypto'

export interface ParsedMessage {
  senderName: string | null
  timestampMs: number
  text: string | null
  /** Photo paths as written in the export (relative to the export root). */
  photos: string[]
  /** Video, audio, file, sticker, gif or share without text. */
  other: boolean
}

export interface ParsedConversation {
  /** Stable chat external id. */
  threadKey: string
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
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? fixMojibake(v) : null)
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined) return o[k]
  return undefined
}

function participantNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const names: string[] = []
  for (const p of raw) {
    const name = typeof p === 'string' ? text(p) : text(obj(p)?.['name'])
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

function parseMessage(raw: unknown): ParsedMessage | null {
  const m = obj(raw)
  if (!m) return null
  if (pick(m, 'is_unsent', 'isUnsent') === true) return null
  let ts = pick(m, 'timestamp_ms', 'timestampMs', 'timestamp')
  if (typeof ts === 'string' && /^\d+$/.test(ts)) ts = Number(ts)
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  // Seconds (secure storage may use them) => milliseconds.
  const timestampMs = ts < 1e11 ? ts * 1000 : ts
  const body = text(pick(m, 'content', 'text', 'body'))
  const media = mediaUris(m, 'photos', 'media', 'images')
  const photos = media.filter((u) => IMAGE_EXT.test(u))
  const other = media.length > photos.length || OTHER_KEYS.some((k) => m[k] !== undefined && m[k] !== null)
  if (body === null && photos.length === 0 && !other) return null
  return { senderName: text(pick(m, 'sender_name', 'senderName', 'sender')), timestampMs, text: body, photos, other }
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
  const participants = participantNames(o['participants'])
  const isDyi = typeof o['thread_path'] === 'string' || typeof o['is_still_participant'] === 'boolean'
  const messages = (o['messages'] as unknown[]).map(parseMessage).filter((m): m is ParsedMessage => m !== null)
  if (participants.length === 0 && messages.length === 0) return null

  const folder = relPath.split('/').slice(0, -1).join('/')
  const threadPath = typeof o['thread_path'] === 'string' ? o['thread_path'] : null
  const explicitId = pick(o, 'threadId', 'thread_id')
  const threadKey =
    typeof explicitId === 'string' && explicitId.length > 0
      ? explicitId
      : typeof explicitId === 'number'
        ? String(explicitId)
        : threadKeyFrom(threadPath, folder || relPath)
  const threadType = pick(o, 'thread_type', 'threadType')
  const group = typeof threadType === 'string' ? /group/i.test(threadType) : participants.length > 2
  return {
    threadKey,
    title: text(pick(o, 'title', 'threadName', 'thread_name', 'name')),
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
 * Stable message id: exports carry none. Same thread, sender, time and content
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
