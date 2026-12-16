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
import { loadOffset } from '../src/platforms/facebook/direct/spool'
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
    const offset = loadOffset(dir)
    expect(offset).toBe(fs.statSync(spool).size)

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
    expect(loadOffset(dir)).toBe(0)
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
