/**
 * Reader for fbbridge's spool (NDJSON, version 1; format in
 * tools/fbbridge/README.md) and the per-account read position.
 *
 * The spool is a series of segments: <stateDir>/spool/00000001.ndjson, ...
 * fbbridge appends to the newest one and starts the next past a size limit; it
 * never writes to a segment once a newer one exists, and never deletes one.
 * The single file older bridges wrote (<stateDir>/spool.ndjson) reads as
 * segment 0, before every numbered segment.
 *
 * Only complete lines are read: a line still being written stays for the next
 * read. The caller saves the position only after the archive writes succeed,
 * then prunes: a segment is deleted only once the saved position has moved
 * past it, so a crash at any point re-reads (dedup keeps that safe) and never
 * skips a record.
 */

import fs from 'fs'
import path from 'path'
import { stateFiles } from './paths'

export const SPOOL_VERSION = 1

export interface SpoolImage {
  path: string
  mime?: string
  width?: number
  height?: number
}

export interface ThreadRecord {
  kind: 'thread'
  thread_id: string
  thread_type?: 'private' | 'group'
  name?: string
}

export interface ContactRecord {
  kind: 'contact'
  contact_id: string
  name: string
}

export interface MessageRecord {
  kind: 'message'
  thread_id: string
  thread_type?: 'private' | 'group'
  message_id: string
  sender_id?: string
  sender_name?: string
  is_from_me?: boolean
  text?: string
  timestamp_ms: number
  reply_to?: string
  e2ee?: boolean
  images?: SpoolImage[]
  /** Images still downloading: a media record with the same ids follows. */
  images_pending?: number
  other?: string
}

/** The images of a message written earlier, once fbbridge downloaded them. */
export interface MediaRecord {
  kind: 'media'
  thread_id: string
  message_id: string
  images: SpoolImage[]
}

export type SpoolRecord = ThreadRecord | ContactRecord | MessageRecord | MediaRecord

export interface SpoolRead {
  records: SpoolRecord[]
  /** Byte offset just after the last complete line read. */
  nextOffset: number
  /** Lines that were not valid JSON, had an unknown version or kind, or lacked fields. */
  skipped: number
  /** True when the file was shorter than the offset and was read from the start. */
  restarted: boolean
  /** True when more complete lines may follow (the read stopped at maxBytes). */
  more: boolean
  /** File size when read (0 when missing). */
  size: number
}

/** Bytes read per call, so a large spool is ingested in bounded chunks. */
export const MAX_READ_BYTES = 16 * 1024 * 1024

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0

/** Image entries that have a path; undefined when there are none. */
function imagesOf(v: unknown): SpoolImage[] | undefined {
  if (!Array.isArray(v)) return undefined
  const images = (v as unknown[]).filter((i): i is SpoolImage => typeof i === 'object' && i !== null && str((i as Record<string, unknown>)['path']))
  return images.length > 0 ? images : undefined
}

/** Validate one parsed line; null when it is not a usable version-1 record. */
export function toRecord(raw: unknown): SpoolRecord | null {
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (o['v'] !== SPOOL_VERSION) return null
  const threadType = o['thread_type'] === 'private' || o['thread_type'] === 'group' ? o['thread_type'] : undefined
  switch (o['kind']) {
    case 'thread':
      if (!str(o['thread_id'])) return null
      return { kind: 'thread', thread_id: o['thread_id'], thread_type: threadType, name: str(o['name']) ? o['name'] : undefined }
    case 'contact':
      if (!str(o['contact_id']) || !str(o['name'])) return null
      return { kind: 'contact', contact_id: o['contact_id'], name: o['name'] }
    case 'media': {
      const images = imagesOf(o['images'])
      if (!str(o['thread_id']) || !str(o['message_id']) || !images) return null
      return { kind: 'media', thread_id: o['thread_id'], message_id: o['message_id'], images }
    }
    case 'message': {
      if (!str(o['thread_id']) || !str(o['message_id']) || typeof o['timestamp_ms'] !== 'number') return null
      const images = imagesOf(o['images'])
      const pending = o['images_pending']
      return {
        kind: 'message',
        thread_id: o['thread_id'],
        thread_type: threadType,
        message_id: o['message_id'],
        sender_id: str(o['sender_id']) ? o['sender_id'] : undefined,
        sender_name: str(o['sender_name']) ? o['sender_name'] : undefined,
        is_from_me: o['is_from_me'] === true,
        text: typeof o['text'] === 'string' ? o['text'] : undefined,
        timestamp_ms: o['timestamp_ms'],
        reply_to: str(o['reply_to']) ? o['reply_to'] : undefined,
        e2ee: o['e2ee'] === true,
        images,
        images_pending: typeof pending === 'number' && Number.isInteger(pending) && pending > 0 ? pending : undefined,
        other: str(o['other']) ? o['other'] : undefined,
      }
    }
    default:
      return null
  }
}

/** Read every complete line after `offset`. A missing file reads as empty. */
export function readSpool(file: string, offset: number, maxBytes: number = MAX_READ_BYTES): SpoolRead {
  let size: number
  try {
    size = fs.statSync(file).size
  } catch {
    return { records: [], nextOffset: 0, skipped: 0, restarted: offset > 0, more: false, size: 0 }
  }
  const restarted = size < offset
  const start = restarted ? 0 : Math.max(0, offset)
  if (size === start) return { records: [], nextOffset: start, skipped: 0, restarted, more: false, size }

  const length = Math.min(size - start, maxBytes)
  const more = start + length < size
  const buf = Buffer.alloc(length)
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch (err) {
    // Deleted since the stat (another sync pruned it): nothing to read here.
    // Any other error fails the sync, which retries: an unreadable segment is never skipped.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    return { records: [], nextOffset: start, skipped: 0, restarted, more: false, size: 0 }
  }
  try {
    let read = 0
    while (read < length) {
      const n = fs.readSync(fd, buf, read, length - read, start + read)
      if (n === 0) break
      read += n
    }
  } finally {
    fs.closeSync(fd)
  }
  const lastNewline = buf.lastIndexOf(0x0a)
  if (lastNewline < 0) {
    // One line longer than maxBytes cannot be read in chunks: skip past it.
    if (more) return { records: [], nextOffset: start + length, skipped: 1, restarted, more, size }
    return { records: [], nextOffset: start, skipped: 0, restarted, more: false, size }
  }

  const records: SpoolRecord[] = []
  let skipped = 0
  for (const line of buf.subarray(0, lastNewline).toString('utf8').split('\n')) {
    if (line.trim() === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      skipped++
      continue
    }
    const rec = toRecord(parsed)
    if (rec) records.push(rec)
    else skipped++
  }
  return { records, nextOffset: start + lastNewline + 1, skipped, restarted, more, size }
}

/** Where the next read starts: a segment (0 = the legacy single file) and a byte offset in it. */
export interface SpoolPosition {
  segment: number
  offset: number
}

const SEGMENT_NAME = /^(\d{8})\.ndjson$/

/** The file of segment n: the legacy spool.ndjson for 0, spool/0000000n.ndjson otherwise. */
export function segmentPath(stateDir: string, n: number): string {
  const files = stateFiles(stateDir)
  return n === 0 ? files.spool : path.join(files.spoolDir, `${String(n).padStart(8, '0')}.ndjson`)
}

/** Segment numbers present, lowest first; 0 is the legacy single file. */
export function listSegments(stateDir: string): number[] {
  const files = stateFiles(stateDir)
  const out: number[] = []
  try {
    if (fs.statSync(files.spool).isFile()) out.push(0)
  } catch {
    // no legacy file
  }
  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(files.spoolDir, { withFileTypes: true })
  } catch {
    // no segment folder yet
  }
  for (const e of entries) {
    const m = SEGMENT_NAME.exec(e.name)
    if (!m || !e.isFile()) continue
    const n = Number(m[1])
    if (n > 0) out.push(n)
  }
  return out.sort((a, b) => a - b)
}

export interface SegmentRead {
  records: SpoolRecord[]
  /** Position after what was read: save it once the records are archived. */
  next: SpoolPosition
  skipped: number
  /** True when the spool was replaced and reading started over. */
  restarted: boolean
  /** True when the caller should read again (more in this segment, or a following one). */
  more: boolean
  /** The complete segment this read finished, with its size when read (set when `next` moved past it). */
  completed?: { segment: number; size: number }
}

/**
 * Read complete lines from `pos`, within one segment per call. A segment is
 * complete once a newer one exists (checked before reading, so a line written
 * after the check is never lost): when a complete segment is read to its end,
 * `next` is the start of the following segment. Half a line at the end of a
 * complete segment (a bridge crash) can never be finished: it counts as skipped.
 *
 * A saved segment that no longer exists moves to the next one present; when
 * no segment at or after it exists, the spool was replaced and reading starts
 * over from the lowest (dedup keeps that safe).
 */
export function readSegments(stateDir: string, pos: SpoolPosition, maxBytes: number = MAX_READ_BYTES): SegmentRead {
  const segs = listSegments(stateDir)
  if (segs.length === 0) return { records: [], next: pos, skipped: 0, restarted: false, more: false }
  let cur = pos
  let restarted = false
  if (!segs.includes(cur.segment)) {
    const later = segs.find((n) => n > cur.segment)
    if (later !== undefined) cur = { segment: later, offset: 0 }
    else {
      cur = { segment: segs[0]!, offset: 0 }
      restarted = true
    }
  }
  const following = segs.find((n) => n > cur.segment)
  const r = readSpool(segmentPath(stateDir, cur.segment), cur.offset, maxBytes)
  restarted = restarted || r.restarted
  if (r.more || following === undefined) {
    return { records: r.records, next: { segment: cur.segment, offset: r.nextOffset }, skipped: r.skipped, restarted, more: r.more }
  }
  const halfLine = r.size > r.nextOffset ? 1 : 0
  return {
    records: r.records,
    next: { segment: following, offset: 0 },
    skipped: r.skipped + halfLine,
    restarted,
    more: true,
    completed: { segment: cur.segment, size: r.size },
  }
}

/**
 * Delete the segments before `pos` (the caller saved `pos` first, so they are
 * archived). Nothing is deleted when no segment at or after `pos` exists: the
 * spool was replaced and those segments are unread.
 *
 * The legacy file (segment 0) is deleted only when `legacyReadSize` says this
 * read finished it, and only if it still has that size: a spool.ndjson that
 * appears later, or grows after the read (an older fbbridge started again),
 * was not fully read and is kept.
 */
export function pruneSegments(stateDir: string, pos: SpoolPosition, legacyReadSize?: number): number {
  const segs = listSegments(stateDir)
  if (!segs.some((n) => n >= pos.segment)) return 0
  let removed = 0
  for (const n of segs) {
    if (n >= pos.segment) break
    if (n === 0) {
      let size: number | undefined
      try {
        size = fs.statSync(segmentPath(stateDir, 0)).size
      } catch {
        size = undefined
      }
      if (legacyReadSize === undefined || size !== legacyReadSize) continue
    }
    try {
      fs.unlinkSync(segmentPath(stateDir, n))
      removed++
    } catch {
      // already gone (another sync pruned it)
    }
  }
  return removed
}

/** True when a legacy spool.ndjson exists behind the saved position: unread (an older fbbridge wrote it) or left by a crash. */
export function strayLegacy(stateDir: string, pos: SpoolPosition): boolean {
  return pos.segment > 0 && listSegments(stateDir).includes(0)
}

/** Bytes written but not yet read, across segments (a stray legacy file counts in full). */
export function pendingBytes(stateDir: string): number {
  const pos = loadPosition(stateDir)
  const segs = listSegments(stateDir)
  const restarted = !segs.some((n) => n >= pos.segment)
  let total = 0
  for (const n of segs) {
    if (!restarted && n < pos.segment && n !== 0) continue
    let size = 0
    try {
      size = fs.statSync(segmentPath(stateDir, n)).size
    } catch {
      continue
    }
    total += !restarted && n === pos.segment ? Math.max(0, size - pos.offset) : size
  }
  return total
}

const validCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

/**
 * The saved position, { segment: 0, offset: 0 } when absent or unreadable.
 *
 * File shape: `{"segment":0,"offset":N}` in the legacy file, and
 * `{"segment":N,"segment_offset":M}` in a numbered segment. A file from
 * before segments holds only `offset`: an offset into the legacy file. A
 * numbered segment's offset is kept out of `offset` on purpose: an older
 * khipuchat (rolled back) then reads its legacy file from the start, which
 * dedup makes safe, instead of skipping bytes of a new file.
 */
export function loadPosition(stateDir: string): SpoolPosition {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFiles(stateDir).offset, 'utf8')) as {
      segment?: unknown
      offset?: unknown
      segment_offset?: unknown
    }
    const segment = validCount(raw.segment) ? raw.segment : 0
    const offset = segment === 0 ? raw.offset : raw.segment_offset
    return { segment, offset: validCount(offset) ? offset : 0 }
  } catch {
    return { segment: 0, offset: 0 }
  }
}

/** Atomic write (temp file + rename), owner-only. */
export function savePosition(stateDir: string, pos: SpoolPosition): void {
  const target = stateFiles(stateDir).offset
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.${process.pid}.tmp`
  const body = pos.segment === 0 ? { segment: 0, offset: pos.offset } : { segment: pos.segment, segment_offset: pos.offset }
  fs.writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 })
  fs.renameSync(tmp, target)
}
