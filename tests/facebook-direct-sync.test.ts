import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('../src/media-storage', () => ({ storeMedia: vi.fn().mockReturnValue('/media/facebook/stored.jpg') }))
vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue('ocr text') }))

import { initDb, getDb } from '../src/db'
import * as db from '../src/db'
import { storeMedia } from '../src/media-storage'
import { createFacebookDirectAdapter, ingestSpool } from '../src/platforms/facebook/direct/sync'
import * as spoolMod from '../src/platforms/facebook/direct/spool'
import { listSegments, loadPosition, segmentPath } from '../src/platforms/facebook/direct/spool'
import { runIngest } from '../src/ingest-context'

// Synthetic ids, names and texts only.
const line = (o: Record<string, unknown>): string => JSON.stringify({ v: 1, ...o }) + '\n'

let dir: string
let spool: string
beforeEach(() => {
  initDb(':memory:')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-direct-'))
  spool = path.join(dir, 'spool.ndjson')
  fs.writeFileSync(path.join(dir, 'cookies.json'), '{}')
  vi.mocked(storeMedia).mockClear()
})
afterEach(() => {
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

const chats = () => getDb().prepare("SELECT external_id, name, type, account FROM chats WHERE platform = 'facebook' ORDER BY external_id").all()
const messages = () => getDb().prepare("SELECT external_id, text, type, is_sender, sender_name, media_file_path, ocr_text FROM messages WHERE platform = 'facebook' ORDER BY external_id").all() as Array<Record<string, unknown>>

describe('direct Facebook adapter', () => {
  it('ingests threads and messages, then only new lines, with no duplicates', async () => {
    fs.writeFileSync(
      spool,
      line({ kind: 'contact', contact_id: '200', name: 'Example Friend' }) +
        line({ kind: 'thread', thread_id: '200', thread_type: 'private' }) +
        line({ kind: 'thread', thread_id: '900', thread_type: 'group', name: 'Example Group' }) +
        line({ kind: 'message', thread_id: '200', message_id: 'mid.1', sender_id: '200', text: 'hello', timestamp_ms: 1_700_000_000_000 }) +
        line({ kind: 'message', thread_id: '900', message_id: 'mid.2', sender_id: '100', is_from_me: true, text: 'hi all', timestamp_ms: 1_700_000_001_000 }),
    )
    const adapter = createFacebookDirectAdapter('default', { name: 'default', fields: { FB_DIRECT_STATE_DIR: dir } })
    await adapter.syncIncremental!(getDb(), new Date(0))
    expect(chats()).toEqual([
      { external_id: '200', name: 'Example Friend', type: 'private', account: 'default' },
      { external_id: '900', name: 'Example Group', type: 'group', account: 'default' },
    ])
    expect(messages().map((m) => [m['external_id'], m['is_sender'], m['sender_name']])).toEqual([
      ['mid.1', 0, 'Example Friend'],
      ['mid.2', 1, null],
    ])
    expect(loadPosition(dir)).toEqual({ segment: 0, offset: fs.statSync(spool).size })

    // A new E2EE message for the group arrives without thread_type: the stored type is kept.
    fs.appendFileSync(spool, line({ kind: 'message', thread_id: '900', message_id: 'E1', sender_id: '200', text: 'encrypted', timestamp_ms: 1_700_000_002_000, e2ee: true }))
    await adapter.syncIncremental!(getDb(), new Date(0))
    expect(messages()).toHaveLength(3)
    expect(chats()).toContainEqual({ external_id: '900', name: 'Example Group', type: 'group', account: 'default' })

    // Nothing new: no writes. A full re-read (backfill) adds no duplicates.
    await adapter.syncIncremental!(getDb(), new Date(0))
    await adapter.runBackfill(getDb())
    expect(messages()).toHaveLength(3)
    expect(chats()).toHaveLength(2)
  })

  it('never replaces a stored chat name with a bare id', async () => {
    fs.writeFileSync(spool, line({ kind: 'thread', thread_id: '900', thread_type: 'group', name: 'Example Group' }))
    await ingestSpool('default', dir, false)
    fs.appendFileSync(spool, line({ kind: 'thread', thread_id: '900', thread_type: 'group' }) + line({ kind: 'message', thread_id: '900', message_id: 'm', timestamp_ms: 1, text: 'x' }))
    await ingestSpool('default', dir, false)
    expect(chats()).toEqual([{ external_id: '900', name: 'Example Group', type: 'group', account: 'default' }])
  })

  it('keeps the offset when an archive write fails, so the next sync retries', async () => {
    fs.writeFileSync(spool, line({ kind: 'message', thread_id: '200', message_id: 'mid.1', text: 'a', timestamp_ms: 1 }))
    const spy = vi.spyOn(db, 'insertMessage').mockImplementation(() => { throw new Error('disk full') })
    await expect(ingestSpool('default', dir, false)).rejects.toThrow('disk full')
    expect(loadPosition(dir)).toEqual({ segment: 0, offset: 0 })
    spy.mockRestore()
    await ingestSpool('default', dir, false)
    expect(messages()).toHaveLength(1)
  })

  it('stores images found under the state dir and archives the message without one when the file is missing', async () => {
    fs.mkdirSync(path.join(dir, 'media'))
    const img = path.join(dir, 'media', 'mid_1_0.jpg')
    fs.writeFileSync(img, Buffer.from('fake-jpeg'))
    fs.writeFileSync(
      spool,
      line({ kind: 'message', thread_id: '200', message_id: 'mid.1', timestamp_ms: 1, images: [{ path: img, mime: 'image/jpeg', width: 4, height: 3 }] }) +
        line({ kind: 'message', thread_id: '200', message_id: 'mid.2', timestamp_ms: 2, images: [{ path: path.join(dir, 'media', 'gone.jpg') }] }) +
        line({ kind: 'message', thread_id: '200', message_id: 'mid.3', timestamp_ms: 3, images: [{ path: '/etc/hosts' }] }),
    )
    const counts = await ingestSpool('default', dir, false)
    expect(counts).toMatchObject({ messages: 3, imagesStored: 1, imagesMissing: 2 })
    expect(storeMedia).toHaveBeenCalledTimes(1)
    const rows = messages()
    expect(rows[0]).toMatchObject({ external_id: 'mid.1', type: 'image', media_file_path: '/media/facebook/stored.jpg', ocr_text: 'ocr text' })
    expect(rows[1]).toMatchObject({ external_id: 'mid.2', type: 'image', media_file_path: null })
  })

  it('reports a missing sign-in and writes nothing', async () => {
    fs.rmSync(path.join(dir, 'cookies.json'))
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await ingestSpool('work', dir, false)
    expect(log.mock.calls.join(' ')).toContain('khipu facebook login --account work')
    expect(chats()).toHaveLength(0)
  })

  it('warns when the bridge needs the owner but still ingests what it recorded', async () => {
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'checkpoint', updated_at: '2026-12-01T00:00:00Z' }))
    fs.writeFileSync(spool, line({ kind: 'message', thread_id: '200', message_id: 'mid.1', text: 'a', timestamp_ms: 1 }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await ingestSpool('default', dir, false)
    expect(warn.mock.calls.join(' ')).toContain('checkpoint')
    expect(messages()).toHaveLength(1)
  })

  it('keeps accounts apart', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-direct-b-'))
    try {
      fs.writeFileSync(spool, line({ kind: 'message', thread_id: '200', message_id: 'a', text: 'a', timestamp_ms: 1 }))
      fs.writeFileSync(path.join(other, 'spool.ndjson'), line({ kind: 'message', thread_id: '200', message_id: 'b', text: 'b', timestamp_ms: 1 }))
      await ingestSpool('personal', dir, false)
      await ingestSpool('work', other, false)
      expect(chats().map((c) => (c as { account: string }).account).sort()).toEqual(['personal', 'work'])
    } finally {
      fs.rmSync(other, { recursive: true, force: true })
    }
  })

  it('stores the first read as backfill even inside a live sync, later reads as live', async () => {
    const origins = () => (getDb().prepare('SELECT origin FROM message_events ORDER BY id').all() as Array<{ origin: string }>).map((r) => r.origin)
    fs.writeFileSync(spool, line({ kind: 'message', thread_id: '200', message_id: 'old', text: 'a', timestamp_ms: 1 }))
    const first = await runIngest('live', () => ingestSpool('default', dir, false))
    expect(first.ok).toBe(true)
    fs.appendFileSync(spool, line({ kind: 'message', thread_id: '200', message_id: 'new', text: 'b', timestamp_ms: 2 }))
    await runIngest('live', () => ingestSpool('default', dir, false))
    expect(origins()).toEqual(['backfill', 'live'])
  })
})

describe('direct Facebook adapter: spool segments', () => {
  const seg = (n: number, body: string): void => {
    fs.mkdirSync(path.join(dir, 'spool'), { recursive: true, mode: 0o700 })
    fs.writeFileSync(segmentPath(dir, n), body)
  }
  const add = (n: number, body: string): void => fs.appendFileSync(segmentPath(dir, n), body)
  const m = (id: string, extra: Record<string, unknown> = {}): string =>
    line({ kind: 'message', thread_id: '200', message_id: id, text: `text ${id}`, timestamp_ms: 1_700_000_000_000, ...extra })
  const ids = (): unknown[] => messages().map((r) => r['external_id'])
  const events = (): number => (getDb().prepare('SELECT COUNT(*) AS n FROM message_events').get() as { n: number }).n

  it('ingests across rotations with no loss and no duplicates, and deletes only segments it has moved past', async () => {
    seg(1, line({ kind: 'thread', thread_id: '200', thread_type: 'private', name: 'Example Friend' }) + m('a') + m('b'))
    seg(2, m('c'))
    await ingestSpool('default', dir, false)
    expect(ids()).toEqual(['a', 'b', 'c'])
    expect(listSegments(dir)).toEqual([2]) // the newest segment is never deleted
    expect(loadPosition(dir)).toEqual({ segment: 2, offset: fs.statSync(segmentPath(dir, 2)).size })

    // The bridge appends to 2, then rotates to 3 and 4 between two syncs.
    add(2, m('d'))
    seg(3, m('e') + m('f'))
    seg(4, m('g'))
    await ingestSpool('default', dir, false)
    expect(ids()).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g'])
    expect(listSegments(dir)).toEqual([4])
    expect(events()).toBe(7)

    // Nothing new, then a full re-read of what is left: no duplicates.
    await ingestSpool('default', dir, false)
    await ingestSpool('default', dir, true)
    expect(ids()).toHaveLength(7)
    expect(events()).toBe(7)
  })

  it('re-reads without loss or duplicates after a crash between the archive writes and saving the position', async () => {
    seg(1, m('a'))
    seg(2, m('b'))
    await ingestSpool('default', dir, false)
    add(2, m('c'))
    seg(3, m('d'))
    const crash = vi.spyOn(spoolMod, 'savePosition').mockImplementationOnce(() => {
      throw new Error('killed')
    })
    await expect(ingestSpool('default', dir, false)).rejects.toThrow('killed')
    crash.mockRestore()
    // The rows written before the crash are there, the position is not: segment 2 must not be gone.
    expect(listSegments(dir)).toEqual([2, 3])
    await ingestSpool('default', dir, false)
    expect(ids()).toEqual(['a', 'b', 'c', 'd'])
    expect(events()).toBe(4)
    expect(listSegments(dir)).toEqual([3])
  })

  it('finishes a prune a crash interrupted, on the next sync', async () => {
    seg(1, m('a'))
    seg(2, m('b'))
    const crash = vi.spyOn(spoolMod, 'pruneSegments').mockImplementationOnce(() => {
      throw new Error('killed')
    })
    await expect(ingestSpool('default', dir, false)).rejects.toThrow('killed')
    crash.mockRestore()
    expect(loadPosition(dir)).toEqual({ segment: 2, offset: 0 })
    expect(listSegments(dir)).toEqual([1, 2])
    await ingestSpool('default', dir, false)
    expect(listSegments(dir)).toEqual([2])
    expect(ids()).toEqual(['a', 'b'])
    expect(events()).toBe(2)
  })

  it('still reads a legacy single-file spool, then the segments of an upgraded bridge, and deletes the legacy file once read', async () => {
    // Before the upgrade: the old bridge wrote spool.ndjson and the old adapter saved a bare offset.
    fs.writeFileSync(spool, m('a') + m('b'))
    fs.writeFileSync(path.join(dir, 'khipu-offset.json'), JSON.stringify({ offset: Buffer.byteLength(m('a')) }))
    insertSeen('a')
    // Old bridge still running, new adapter: the legacy file is read and kept.
    await ingestSpool('default', dir, false)
    expect(ids()).toEqual(['a', 'b'])
    expect(fs.existsSync(spool)).toBe(true)
    // The bridge is upgraded: it leaves spool.ndjson alone and writes segments.
    fs.appendFileSync(spool, m('c'))
    seg(1, m('d'))
    await ingestSpool('default', dir, false)
    expect(ids()).toEqual(['a', 'b', 'c', 'd'])
    expect(fs.existsSync(spool)).toBe(false)
    expect(listSegments(dir)).toEqual([1])
    expect(events()).toBe(4)
  })

  it('never deletes a legacy file that appears after the segments, unread', async () => {
    seg(1, m('a'))
    seg(2, m('b'))
    await ingestSpool('default', dir, false)
    // An older fbbridge is started again and writes spool.ndjson.
    fs.writeFileSync(spool, m('late'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await ingestSpool('default', dir, false)
    expect(fs.readFileSync(spool, 'utf8')).toBe(m('late'))
    expect(warn.mock.calls.join(' ')).toContain('older fbbridge may be running')
    // A full re-read picks it up, then it may go.
    await ingestSpool('default', dir, true)
    expect(ids()).toEqual(['a', 'b', 'late'])
    expect(fs.existsSync(spool)).toBe(false)
  })

  it('attaches images a media record brings after its message, even from a later segment', async () => {
    fs.mkdirSync(path.join(dir, 'media'))
    const img = path.join(dir, 'media', 'mid_slow_0.jpg')
    fs.writeFileSync(img, Buffer.from('fake-jpeg'))
    seg(1, m('slow', { text: '', images_pending: 1 }) + m('next'))
    await ingestSpool('default', dir, false)
    expect(messages()[1]).toMatchObject({ external_id: 'slow', type: 'image', media_file_path: null })
    seg(2, line({ kind: 'media', thread_id: '200', message_id: 'slow', images: [{ path: img, mime: 'image/jpeg', width: 4, height: 3 }] }))
    const counts = await ingestSpool('default', dir, false)
    expect(counts).toMatchObject({ messages: 0, imagesStored: 1 })
    expect(messages().find((r) => r['external_id'] === 'slow')).toMatchObject({ type: 'image', media_file_path: '/media/facebook/stored.jpg', ocr_text: 'ocr text' })
    // A media record for a chat the archive does not hold stores nothing.
    add(2, line({ kind: 'media', thread_id: '999', message_id: 'x', images: [{ path: img }] }))
    expect(await ingestSpool('default', dir, false)).toMatchObject({ imagesStored: 0, imagesMissing: 1 })
    // A media record whose message is not archived is counted, not stored.
    add(2, line({ kind: 'media', thread_id: '200', message_id: 'never-written', images: [{ path: img }] }))
    expect(await ingestSpool('default', dir, false)).toMatchObject({ imagesStored: 0, imagesMissing: 1 })
    expect(storeMedia).toHaveBeenCalledTimes(1)
  })
})

/** A message the old adapter had already archived before the upgrade. */
function insertSeen(id: string): void {
  const chatId = db.upsertChat({ external_id: '200', account: 'default', name: 'Example Friend', type: 'private', username: null, platform: 'facebook' })
  db.insertMessage({
    external_id: id, chat_id: chatId, sender_id: null, sender_name: null, text: `text ${id}`, type: 'text', timestamp: 1_700_000_000,
    is_sender: 0, reply_to_external_id: null, platform: 'facebook', media_file_path: null, media_url: null, media_width: null, media_height: null, ocr_text: null,
  })
}

