import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { readSpool, loadOffset, saveOffset, toRecord, SPOOL_VERSION } from '../src/platforms/facebook/direct/spool'
import { stateDirFor, safeSegment, readBridgeStatus, readContacts, needsOwner } from '../src/platforms/facebook/direct/paths'

// Synthetic records only.
const line = (o: Record<string, unknown>): string => JSON.stringify({ v: SPOOL_VERSION, ...o }) + '\n'
const msg = (id: string, text = 'hello'): string =>
  line({ kind: 'message', thread_id: '200', message_id: id, sender_id: '200', text, timestamp_ms: 1_700_000_000_000 })

let dir: string
let file: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-spool-'))
  file = path.join(dir, 'spool.ndjson')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('readSpool', () => {
  it('reads complete lines and leaves a partial last line for later', () => {
    const full = msg('m1') + msg('m2')
    fs.writeFileSync(file, full + '{"v":1,"kind":"mess')
    const r = readSpool(file, 0)
    expect(r.records.map((x) => (x.kind === 'message' ? x.message_id : ''))).toEqual(['m1', 'm2'])
    expect(r.nextOffset).toBe(Buffer.byteLength(full))
    expect(r.skipped).toBe(0)
    // The writer finishes the line: the next read picks it up from the offset.
    fs.writeFileSync(file, full + msg('m3'))
    const r2 = readSpool(file, r.nextOffset)
    expect(r2.records).toHaveLength(1)
  })

  it('skips invalid JSON, unknown versions, unknown kinds and incomplete records', () => {
    fs.writeFileSync(
      file,
      'not json\n' +
        JSON.stringify({ v: 99, kind: 'message' }) + '\n' +
        line({ kind: 'reaction' }) +
        line({ kind: 'message', thread_id: '1' }) +
        msg('ok'),
    )
    const r = readSpool(file, 0)
    expect(r.records).toHaveLength(1)
    expect(r.skipped).toBe(4)
  })

  it('handles multi-byte text and reads from 0 when the file shrank', () => {
    fs.writeFileSync(file, msg('m1', 'café 🎉'))
    const r = readSpool(file, 0)
    expect(r.records[0]).toMatchObject({ text: 'café 🎉' })
    const shrunk = readSpool(file, r.nextOffset + 500)
    expect(shrunk.restarted).toBe(true)
    expect(shrunk.records).toHaveLength(1)
  })

  it('reads a large spool in bounded chunks', () => {
    fs.writeFileSync(file, msg('a') + msg('b') + msg('c'))
    const one = Buffer.byteLength(msg('a'))
    const first = readSpool(file, 0, one + 5)
    expect(first.records).toHaveLength(1)
    expect(first.more).toBe(true)
    const second = readSpool(file, first.nextOffset, 10_000)
    expect(second.records).toHaveLength(2)
    expect(second.more).toBe(false)
  })

  it('reads a missing file as empty', () => {
    expect(readSpool(path.join(dir, 'none'), 0)).toMatchObject({ records: [], nextOffset: 0 })
  })

  it('keeps only image entries that have a path', () => {
    const rec = toRecord({ v: 1, kind: 'message', thread_id: 't', message_id: 'm', timestamp_ms: 1, images: [{ path: '/x.jpg' }, { mime: 'image/png' }] })
    expect(rec).toMatchObject({ images: [{ path: '/x.jpg' }] })
  })
})

describe('offset store', () => {
  it('round-trips and defaults to 0', () => {
    expect(loadOffset(dir)).toBe(0)
    saveOffset(dir, 1234)
    expect(loadOffset(dir)).toBe(1234)
    expect(fs.statSync(path.join(dir, 'khipu-offset.json')).mode & 0o777).toBe(0o600)
    fs.writeFileSync(path.join(dir, 'khipu-offset.json'), '{"offset":-5}')
    expect(loadOffset(dir)).toBe(0)
  })
})

describe('paths', () => {
  it('derives a per-account state dir that cannot escape its base', () => {
    expect(stateDirFor('work', {}, {}, '/home/u')).toBe('/home/u/.local/share/khipuchat/facebook/work')
    expect(stateDirFor('../x', {}, { FB_DIRECT_STATE_DIR: '/srv/fb' })).toBe('/srv/fb/.._x')
    expect(stateDirFor('a', { FB_DIRECT_STATE_DIR: '/own/dir' })).toBe('/own/dir')
    expect(safeSegment('..')).toBe('_')
  })

  it('reads status and contacts tolerantly', () => {
    expect(readBridgeStatus(dir)).toBeNull()
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'checkpoint', updated_at: '2026-12-01T00:00:00Z', e2ee: true }))
    const s = readBridgeStatus(dir)
    expect(s).toMatchObject({ state: 'checkpoint', e2ee: true })
    expect(s?.updatedAt?.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(needsOwner('checkpoint')).toBe(true)
    expect(needsOwner('running')).toBe(false)
    fs.writeFileSync(path.join(dir, 'contacts.json'), JSON.stringify({ '200': 'Example Friend', bad: 3 }))
    expect([...readContacts(dir)]).toEqual([['200', 'Example Friend']])
  })
})
