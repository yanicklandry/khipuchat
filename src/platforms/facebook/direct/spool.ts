/**
 * Reader for fbbridge's spool file (NDJSON, version 1; format in
 * tools/fbbridge/README.md) and the per-account read offset.
 *
 * Only complete lines are read: a line still being written stays for the next
 * read. The offset is saved by the caller only after the archive writes
 * succeed, so a failed sync re-reads the same lines (dedup keeps that safe).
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
  other?: string
}

export type SpoolRecord = ThreadRecord | ContactRecord | MessageRecord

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
}

/** Bytes read per call, so a large spool is ingested in bounded chunks. */
export const MAX_READ_BYTES = 16 * 1024 * 1024

const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0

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
    case 'message': {
      if (!str(o['thread_id']) || !str(o['message_id']) || typeof o['timestamp_ms'] !== 'number') return null
      const images = Array.isArray(o['images'])
        ? (o['images'] as unknown[]).filter((i): i is SpoolImage => typeof i === 'object' && i !== null && str((i as Record<string, unknown>)['path']))
        : undefined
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
        images: images && images.length > 0 ? images : undefined,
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
    return { records: [], nextOffset: 0, skipped: 0, restarted: offset > 0, more: false }
  }
  const restarted = size < offset
  const start = restarted ? 0 : Math.max(0, offset)
  if (size === start) return { records: [], nextOffset: start, skipped: 0, restarted, more: false }

  const length = Math.min(size - start, maxBytes)
  const more = start + length < size
  const buf = Buffer.alloc(length)
  const fd = fs.openSync(file, 'r')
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
    if (more) return { records: [], nextOffset: start + length, skipped: 1, restarted, more }
    return { records: [], nextOffset: start, skipped: 0, restarted, more: false }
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
  return { records, nextOffset: start + lastNewline + 1, skipped, restarted, more }
}

export function loadOffset(stateDir: string): number {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFiles(stateDir).offset, 'utf8')) as { offset?: unknown }
    return typeof raw.offset === 'number' && Number.isFinite(raw.offset) && raw.offset >= 0 ? raw.offset : 0
  } catch {
    return 0
  }
}

/** Atomic write (temp file + rename), owner-only. */
export function saveOffset(stateDir: string, offset: number): void {
  const target = stateFiles(stateDir).offset
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify({ offset }), { mode: 0o600 })
  fs.renameSync(tmp, target)
}
