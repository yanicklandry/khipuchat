import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  readSpool,
  loadPosition,
  savePosition,
  toRecord,
  listSegments,
  segmentPath,
  readSegments,
  pruneSegments,
  pendingBytes,
  SPOOL_VERSION,
} from '../src/platforms/facebook/direct/spool'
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

describe('position store', () => {
  it('round-trips, defaults to the start and reads a pre-segment offset as the legacy file', () => {
    expect(loadPosition(dir)).toEqual({ segment: 0, offset: 0 })
    savePosition(dir, { segment: 3, offset: 1234 })
    expect(loadPosition(dir)).toEqual({ segment: 3, offset: 1234 })
    // A numbered segment's offset is not under "offset": a rolled-back khipuchat reads a legacy file from 0.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'khipu-offset.json'), 'utf8'))).toEqual({ segment: 3, segment_offset: 1234 })
    savePosition(dir, { segment: 0, offset: 55 })
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'khipu-offset.json'), 'utf8'))).toEqual({ segment: 0, offset: 55 })
    expect(fs.statSync(path.join(dir, 'khipu-offset.json')).mode & 0o777).toBe(0o600)
    fs.writeFileSync(path.join(dir, 'khipu-offset.json'), '{"offset":777}')
    expect(loadPosition(dir)).toEqual({ segment: 0, offset: 777 })
    fs.writeFileSync(path.join(dir, 'khipu-offset.json'), '{"offset":-5,"segment":1.5}')
    expect(loadPosition(dir)).toEqual({ segment: 0, offset: 0 })
  })
})

describe('segments', () => {
  const seg = (n: number, body: string): void => {
    fs.mkdirSync(path.join(dir, 'spool'), { recursive: true })
    fs.writeFileSync(segmentPath(dir, n), body)
  }
  const ids = (r: { records: Array<{ kind: string }> }): string[] =>
    r.records.map((x) => ((x as { message_id?: string }).message_id ?? x.kind))

  it('lists the legacy file as 0 and numbered segments in order, ignoring other files', () => {
    expect(listSegments(dir)).toEqual([])
    seg(10, '')
    seg(2, '')
    fs.writeFileSync(path.join(dir, 'spool', '00000000.ndjson'), '')
    fs.writeFileSync(path.join(dir, 'spool', '3.ndjson'), '')
    fs.writeFileSync(path.join(dir, 'spool', '00000004.ndjson.tmp'), '')
    fs.mkdirSync(path.join(dir, 'spool', '00000005.ndjson'))
    fs.writeFileSync(file, '')
    expect(listSegments(dir)).toEqual([0, 2, 10])
    expect(segmentPath(dir, 0)).toBe(file)
    expect(segmentPath(dir, 7)).toBe(path.join(dir, 'spool', '00000007.ndjson'))
  })

  it('stays in the newest segment, and moves on only once a newer one exists', () => {
    seg(1, msg('a'))
    const r1 = readSegments(dir, { segment: 0, offset: 0 })
    expect(ids(r1)).toEqual(['a'])
    expect(r1.next).toEqual({ segment: 1, offset: Buffer.byteLength(msg('a')) })
    expect(r1.more).toBe(false)
    // The bridge rotates: segment 1 is complete, the reader moves to the start of 2.
    seg(2, msg('b'))
    const r2 = readSegments(dir, r1.next)
    expect(ids(r2)).toEqual([])
    expect(r2.next).toEqual({ segment: 2, offset: 0 })
    expect(r2.more).toBe(true)
    const r3 = readSegments(dir, r2.next)
    expect(ids(r3)).toEqual(['b'])
    expect(r3.more).toBe(false)
  })

  it('keeps half a line of the newest segment for later, but skips it in a complete segment', () => {
    seg(1, msg('a') + '{"v":1,"kind":"mess')
    const r1 = readSegments(dir, { segment: 1, offset: 0 })
    expect(ids(r1)).toEqual(['a'])
    expect(r1.skipped).toBe(0)
    expect(r1.next.segment).toBe(1)
    seg(2, msg('b'))
    const r2 = readSegments(dir, r1.next)
    expect(r2.skipped).toBe(1)
    expect(r2.next).toEqual({ segment: 2, offset: 0 })
  })

  it('reads the legacy file before the segments', () => {
    fs.writeFileSync(file, msg('old'))
    seg(1, msg('new'))
    const r1 = readSegments(dir, { segment: 0, offset: 0 })
    expect(ids(r1)).toEqual(['old'])
    expect(r1.next).toEqual({ segment: 1, offset: 0 })
    expect(ids(readSegments(dir, r1.next))).toEqual(['new'])
  })

  it('skips to the next segment when the saved one is gone, and starts over when the spool was replaced', () => {
    seg(4, msg('d'))
    expect(readSegments(dir, { segment: 2, offset: 99 })).toMatchObject({ next: { segment: 4, offset: Buffer.byteLength(msg('d')) }, restarted: false })
    const replaced = readSegments(dir, { segment: 9, offset: 50 })
    expect(replaced.restarted).toBe(true)
    expect(ids(replaced)).toEqual(['d'])
    expect(readSegments(path.join(dir, 'none'), { segment: 3, offset: 5 })).toMatchObject({ records: [], next: { segment: 3, offset: 5 }, more: false })
  })

  it('prunes only the segments before the position, and nothing when the spool was replaced', () => {
    fs.writeFileSync(file, msg('old'))
    seg(1, msg('a'))
    seg(2, msg('b'))
    seg(3, msg('c'))
    expect(pruneSegments(dir, { segment: 9, offset: 0 })).toBe(0)
    expect(listSegments(dir)).toEqual([0, 1, 2, 3])
    // The legacy file goes only when this read moved past it.
    expect(pruneSegments(dir, { segment: 2, offset: 10 })).toBe(1)
    expect(listSegments(dir)).toEqual([0, 2, 3])
    expect(pruneSegments(dir, { segment: 2, offset: 10 }, 1)).toBe(0) // grew since it was read: kept
    expect(pruneSegments(dir, { segment: 2, offset: 10 }, Buffer.byteLength(msg('old')))).toBe(1)
    expect(listSegments(dir)).toEqual([2, 3])
    expect(pruneSegments(dir, { segment: 2, offset: 10 })).toBe(0)
  })

  it('counts pending bytes across segments', () => {
    seg(1, msg('a'))
    seg(2, msg('b'))
    const one = Buffer.byteLength(msg('a'))
    expect(pendingBytes(dir)).toBe(2 * one)
    savePosition(dir, { segment: 2, offset: 10 })
    expect(pendingBytes(dir)).toBe(one - 10)
    savePosition(dir, { segment: 9, offset: 10 })
    expect(pendingBytes(dir)).toBe(2 * one)
    // A legacy file behind the position is unread data: it counts in full.
    savePosition(dir, { segment: 2, offset: one })
    fs.writeFileSync(file, msg('late'))
    expect(pendingBytes(dir)).toBe(Buffer.byteLength(msg('late')))
  })

  it('fails the read on an unreadable segment instead of skipping it, but reads a pruned one as empty', () => {
    seg(1, msg('a'))
    seg(2, msg('b'))
    const open = vi.spyOn(fs, 'openSync')
    open.mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    })
    expect(() => readSegments(dir, { segment: 1, offset: 0 })).toThrow('permission denied')
    open.mockImplementationOnce(() => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' })
    })
    expect(readSegments(dir, { segment: 1, offset: 0 })).toMatchObject({ records: [], next: { segment: 2, offset: 0 } })
    open.mockRestore()
  })

  it('accepts media records with images and message records with pending images', () => {
    expect(toRecord({ v: 1, kind: 'media', thread_id: 't', message_id: 'm', images: [{ path: '/x.jpg', mime: 'image/jpeg' }] })).toEqual({
      kind: 'media',
      thread_id: 't',
      message_id: 'm',
      images: [{ path: '/x.jpg', mime: 'image/jpeg' }],
    })
    expect(toRecord({ v: 1, kind: 'media', thread_id: 't', message_id: 'm', images: [] })).toBeNull()
    expect(toRecord({ v: 1, kind: 'media', thread_id: 't', images: [{ path: '/x' }] })).toBeNull()
    expect(toRecord({ v: 1, kind: 'message', thread_id: 't', message_id: 'm', timestamp_ms: 1, images_pending: 2 })).toMatchObject({ images_pending: 2 })
    expect(toRecord({ v: 1, kind: 'message', thread_id: 't', message_id: 'm', timestamp_ms: 1, images_pending: -1 })).toMatchObject({ images_pending: undefined })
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
