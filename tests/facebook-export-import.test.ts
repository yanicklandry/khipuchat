import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue('ocr text') }))

import { initDb, getDb } from '../src/db'
import * as db from '../src/db'
import { openExport } from '../src/platforms/facebook/export/source'
import { conversationFiles, importExport } from '../src/platforms/facebook/export/importer'
import { exportImportState } from '../src/platforms/facebook/live-links'
import { parseExportArgs, run, summaryLines } from '../src/platforms/facebook/export/cli'

// Synthetic names, ids and texts only. Facebook writes UTF-8 bytes as \u00XX code points:
const mojibake = (s: string): string => Buffer.from(s, 'utf8').toString('latin1')
const ROOT = 'your_facebook_activity/messages'

/** The synthetic export: two DYI threads (one split in two chunks), a profile and a photo. */
function exportFiles(): Record<string, Buffer | string> {
  return {
    'personal_information/profile_information/profile_information.json': JSON.stringify({ profile_v2: { name: { full_name: 'Owner Example' } } }),
    [`${ROOT}/inbox/friendexample_1111111111/message_1.json`]: JSON.stringify({
      participants: [{ name: mojibake('Frédé Example') }, { name: 'Owner Example' }],
      title: mojibake('Frédé Example'),
      thread_path: 'inbox/friendexample_1111111111',
      is_still_participant: true,
      messages: [
        { sender_name: 'Owner Example', timestamp_ms: 1_700_000_003_000, content: mojibake('à bientôt 👋') },
        { sender_name: mojibake('Frédé Example'), timestamp_ms: 1_700_000_002_000, photos: [{ uri: `${ROOT}/inbox/friendexample_1111111111/photos/p1.jpg` }] },
        { sender_name: mojibake('Frédé Example'), timestamp_ms: 1_700_000_001_000, photos: [{ uri: `${ROOT}/inbox/friendexample_1111111111/photos/gone.jpg` }] },
      ],
    }),
    [`${ROOT}/inbox/friendexample_1111111111/message_2.json`]: JSON.stringify({
      participants: [{ name: mojibake('Frédé Example') }, { name: 'Owner Example' }],
      title: mojibake('Frédé Example'),
      thread_path: 'inbox/friendexample_1111111111',
      messages: [
        { sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_000, content: 'same' },
        { sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_000, content: 'same' },
      ],
    }),
    [`${ROOT}/inbox/friendexample_1111111111/photos/p1.jpg`]: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
    [`${ROOT}/archived_threads/groupexample_2222222222/message_1.json`]: JSON.stringify({
      participants: [{ name: 'Owner Example' }, { name: 'A Example' }, { name: 'B Example' }],
      title: 'Group Example',
      thread_path: 'archived_threads/groupexample_2222222222',
      messages: [{ sender_name: 'A Example', timestamp_ms: 1_700_000_100_000, content: 'hello group' }],
    }),
    [`${ROOT}/inbox/broken_3333333333/message_1.json`]: '{ not json',
    'your_facebook_activity/posts/your_posts_1.json': JSON.stringify([{ title: 'not a conversation' }]),
  }
}

function writeFolder(dir: string, files: Record<string, Buffer | string>): void {
  for (const [rel, data] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, data)
  }
}

/** A minimal deflated zip (local headers, central directory, end record). */
function writeZip(file: string, files: Record<string, Buffer | string>, prefix = ''): void {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [rel, raw] of Object.entries(files)) {
    const name = Buffer.from(prefix + rel, 'utf8')
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    const packed = zlib.deflateRawSync(data)
    const crc = zlib.crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8)
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10)
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    locals.push(local, name, packed)
    centrals.push(central, name)
    offset += local.length + name.length + packed.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16)
  fs.writeFileSync(file, Buffer.concat([...locals, cd, end]))
}

let dir: string
let mediaDir: string
beforeEach(() => {
  initDb(':memory:')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-export-'))
  mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-media-'))
  vi.stubEnv('MEDIA_DIR', mediaDir)
})
afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(mediaDir, { recursive: true, force: true })
})

const chats = () => getDb().prepare("SELECT external_id, name, type, account FROM chats WHERE platform = 'facebook' ORDER BY external_id").all()
const messages = () =>
  getDb().prepare("SELECT text, type, is_sender, sender_name, timestamp, media_file_path, ocr_text FROM messages WHERE platform = 'facebook' ORDER BY timestamp, id").all() as Array<Record<string, unknown>>

function expectImported(): void {
  expect(chats()).toEqual([
    { external_id: '1111111111', name: 'Frédé Example', type: 'private', account: 'default' },
    { external_id: '2222222222', name: 'Group Example', type: 'group', account: 'default' },
  ])
  const rows = messages()
  expect(rows.map((m) => [m['text'], m['type'], m['is_sender']])).toEqual([
    ['same', 'text', 1],
    ['same', 'text', 1],
    [null, 'other', 0],
    [null, 'image', 0],
    ['à bientôt 👋', 'text', 1],
    ['hello group', 'text', 0],
  ])
  expect(rows[3]).toMatchObject({ media_file_path: expect.stringContaining(mediaDir), ocr_text: 'ocr text', sender_name: 'Frédé Example' })
}

describe('facebook export import', () => {
  it('lists only conversation files', () => {
    expect(conversationFiles(Object.keys(exportFiles()))).toEqual([
      `${ROOT}/archived_threads/groupexample_2222222222/message_1.json`,
      `${ROOT}/inbox/broken_3333333333/message_1.json`,
      `${ROOT}/inbox/friendexample_1111111111/message_1.json`,
      `${ROOT}/inbox/friendexample_1111111111/message_2.json`,
    ])
    expect(conversationFiles(['a/thread.json', 'b/other.json', 'c/photo.jpg'])).toEqual(['a/thread.json', 'b/other.json'])
  })

  it('imports a folder twice with no duplicates and correct counts', async () => {
    writeFolder(dir, exportFiles())
    const first = await importExport(await openExport([dir]), { account: 'default', me: null })
    expect(first).toEqual({
      conversations: 2, messagesAdded: 6, messagesPresent: 0,
      photosStored: 1, photosMissing: 1, photosFailed: 0, skippedFiles: 1, ownerSource: 'profile', ownerMessages: 3, alreadyLive: 0,
    })
    expectImported()
    const second = await importExport(await openExport([dir]), { account: 'default', me: null })
    expect(second).toMatchObject({ conversations: 2, messagesAdded: 0, messagesPresent: 6, photosStored: 0 })
    expectImported()
  })

  it('imports a zip under a top folder, split in two parts, twice with no duplicates', async () => {
    const files = exportFiles()
    const names = Object.keys(files)
    const part1 = Object.fromEntries(names.slice(0, 3).map((n) => [n, files[n]!]))
    const part2 = Object.fromEntries(names.slice(3).map((n) => [n, files[n]!]))
    writeZip(path.join(dir, 'part1.zip'), part1, 'facebook-export/')
    writeZip(path.join(dir, 'part2.zip'), part2, 'facebook-export/')
    const zips = [path.join(dir, 'part1.zip'), path.join(dir, 'part2.zip')]
    const first = await importExport(await openExport(zips), { account: 'default', me: null })
    expect(first).toMatchObject({ conversations: 2, messagesAdded: 6, photosStored: 1, skippedFiles: 1, ownerSource: 'profile' })
    expectImported()
    const second = await importExport(await openExport(zips), { account: 'default', me: null })
    expect(second).toMatchObject({ messagesAdded: 0, messagesPresent: 6 })
  })

  it('finds the owner from participants, honours --me and the account, and upgrades is_sender on re-run', async () => {
    const files = exportFiles()
    delete files['personal_information/profile_information/profile_information.json']
    writeFolder(dir, files)
    const auto = await importExport(await openExport([dir]), { account: 'work', me: null })
    expect(auto.ownerSource).toBe('participants')
    expect((chats() as Array<{ account: string }>).every((c) => c.account === 'work')).toBe(true)

    initDb(':memory:')
    const none = await importExport(await openExport([dir]), { account: 'default', me: 'Nobody Example' })
    expect(none.ownerSource).toBe('me')
    expect(messages().every((m) => m['is_sender'] === 0)).toBe(true)
    await importExport(await openExport([dir]), { account: 'default', me: 'owner example' })
    expect(messages().filter((m) => m['is_sender'] === 1)).toHaveLength(3)
  })

  it('imports a secure-storage export on its own', async () => {
    writeFolder(dir, {
      'secure_storage/thread_a/messages.json': JSON.stringify({
        participants: ['Owner Example', 'Friend Example'],
        threadName: 'Friend Example',
        messages: [{ senderName: 'Friend Example', timestamp: 1_700_000_000_000, text: 'encrypted hello' }],
      }),
      'secure_storage/thread_b/messages.json': JSON.stringify({
        participants: ['Owner Example', 'Other Example'],
        messages: [{ senderName: 'Owner Example', timestamp: 1_700_000_000_500, text: 'reply' }],
      }),
    })
    const s = await importExport(await openExport([dir]), { account: 'default', me: null })
    expect(s).toMatchObject({ conversations: 2, messagesAdded: 2, ownerSource: 'participants', skippedFiles: 0 })
    expect(chats()).toEqual([
      { external_id: 'export:secure_storage/thread_a', name: 'Friend Example', type: 'private', account: 'default' },
      { external_id: 'export:secure_storage/thread_b', name: 'Other Example', type: 'private', account: 'default' },
    ])
  })
})

describe('facebook export import: review fixes', () => {
  const secure = {
    'thread_a/messages.json': JSON.stringify({
      participants: ['Owner Example', 'Friend Example'],
      threadName: 'Friend Example',
      messages: [{ senderName: 'Friend Example', timestamp: 1_700_000_000_000, text: 'encrypted hello' }],
    }),
  }

  it('imports a secure-storage folder passed next to a DYI export', async () => {
    writeFolder(path.join(dir, 'dyi'), exportFiles())
    writeFolder(path.join(dir, 'e2ee'), secure)
    const s = await importExport(await openExport([path.join(dir, 'dyi'), path.join(dir, 'e2ee')]), { account: 'default', me: null })
    expect(s).toMatchObject({ conversations: 3, messagesAdded: 7 })
  })

  it('keeps message ids when a newer export moves its top folders', async () => {
    writeFolder(path.join(dir, 'old'), exportFiles())
    const moved = Object.fromEntries(Object.entries(exportFiles()).map(([k, v]) => [k.replace('your_facebook_activity/', ''), typeof v === 'string' ? v.replaceAll('your_facebook_activity/', '') : v]))
    writeFolder(path.join(dir, 'new'), moved)
    await importExport(await openExport([path.join(dir, 'old')]), { account: 'default', me: null })
    const again = await importExport(await openExport([path.join(dir, 'new')]), { account: 'default', me: null })
    expect(again).toMatchObject({ messagesAdded: 0, messagesPresent: 6 })
  })

  it('skips a message live capture already stored in the same chat', async () => {
    writeFolder(dir, exportFiles())
    const chatId = db.upsertChat({ external_id: '2222222222', account: 'default', name: 'Group Example', type: 'group', username: null, platform: 'facebook' })
    db.insertMessage({ external_id: 'mid.live', chat_id: chatId, sender_id: '1', sender_name: null, text: 'hello group', type: 'text', timestamp: 1_700_000_100, is_sender: 0, reply_to_external_id: null, platform: 'facebook' })
    const s = await importExport(await openExport([dir]), { account: 'default', me: null })
    expect(s).toMatchObject({ messagesAdded: 5, alreadyLive: 1 })
    expect(summaryLines(s).join('\n')).toContain('already stored by live capture')
  })

  it('drops one exported message per live one: an equal message in the same second is kept', async () => {
    const at = 1_700_000_100_000
    writeFolder(dir, {
      [`${ROOT}/inbox/pair_5555555555/message_1.json`]: JSON.stringify({
        participants: [{ name: 'Friend Example' }, { name: 'Owner Example' }],
        title: 'Friend Example',
        thread_path: 'inbox/pair_5555555555',
        messages: ['Owner Example', 'Friend Example', 'Friend Example'].map((sender_name) => ({ sender_name, timestamp_ms: at, content: 'haha' })),
      }),
    })
    const chatId = db.upsertChat({ external_id: '5555555555', account: 'default', name: 'Friend Example', type: 'private', username: null, platform: 'facebook' })
    db.insertMessage({ external_id: 'mid.live', chat_id: chatId, sender_id: '1', sender_name: null, text: 'haha', type: 'text', timestamp: at / 1000, is_sender: 0, reply_to_external_id: null, platform: 'facebook' })
    const sides = (): unknown => getDb().prepare('SELECT is_sender, count(*) n FROM messages WHERE chat_id = ? GROUP BY is_sender ORDER BY is_sender').all(chatId)
    const load = async () => importExport(await openExport([dir]), { account: 'default', me: 'Owner Example' })
    expect(await load()).toMatchObject({ messagesAdded: 2, alreadyLive: 1 })
    expect(sides()).toEqual([{ is_sender: 0, n: 2 }, { is_sender: 1, n: 1 }])
    expect(await load()).toMatchObject({ messagesAdded: 0, messagesPresent: 2, alreadyLive: 1 })
    expect(sides()).toEqual([{ is_sender: 0, n: 2 }, { is_sender: 1, n: 1 }])
  })

  it('warns when the owner name matches no message', async () => {
    writeFolder(dir, exportFiles())
    const s = await importExport(await openExport([dir]), { account: 'default', me: 'Renamed Example' })
    expect(s.ownerMessages).toBe(0)
    expect(summaryLines(s).join('\n')).toContain('No message matched your name')
  })
})

describe('facebook export import: photos', () => {
  const THREAD = `${ROOT}/inbox/album_4444444444`
  const jpg = (n: number): Buffer => Buffer.from([0xff, 0xd8, 0xff, 0xe0, n])

  function writeAlbum(to: string, names: string[], present: Record<string, Buffer>): void {
    writeFolder(to, {
      [`${THREAD}/message_1.json`]: JSON.stringify({
        participants: [{ name: 'Owner Example' }, { name: 'Friend Example' }],
        title: 'Friend Example',
        thread_path: 'inbox/album_4444444444',
        messages: [{ sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_000, content: 'our trip', photos: names.map((n) => ({ uri: `${THREAD}/photos/${n}` })) }],
      }),
      ...Object.fromEntries(Object.entries(present).map(([n, data]) => [`${THREAD}/photos/${n}`, data])),
    })
  }
  const load = async (from: string, me = 'Owner Example') => importExport(await openExport([from]), { account: 'default', me })
  const storedBytes = () => messages().map((m) => [m['text'], m['type'], m['is_sender'], m['media_file_path'] ? fs.readFileSync(m['media_file_path'] as string)[4] : null])

  it('stores every photo of a message, one row each, once', async () => {
    writeAlbum(dir, ['a.jpg', 'b.jpg', 'c.jpg'], { 'a.jpg': jpg(1), 'b.jpg': jpg(2), 'c.jpg': jpg(3) })
    expect(await load(dir)).toMatchObject({ messagesAdded: 1, photosStored: 3, photosMissing: 0 })
    const expected = [['our trip', 'image', 1, 1], [null, 'image', 1, 2], [null, 'image', 1, 3]]
    expect(storedBytes()).toEqual(expected)
    expect(new Set(messages().map((m) => m['timestamp'])).size).toBe(1)
    expect(await load(dir)).toMatchObject({ messagesAdded: 0, messagesPresent: 1, photosStored: 0 })
    expect(storedBytes()).toEqual(expected)
  })

  it('adds the further photos to an archive that only kept the first one', async () => {
    writeAlbum(dir, ['a.jpg', 'b.jpg'], { 'a.jpg': jpg(1), 'b.jpg': jpg(2) })
    await load(dir)
    getDb().prepare("DELETE FROM messages WHERE external_id LIKE '%:p2'").run()
    expect(await load(dir)).toMatchObject({ messagesAdded: 0, photosStored: 1 })
    expect(storedBytes()).toEqual([['our trip', 'image', 1, 1], [null, 'image', 1, 2]])
  })

  it('counts each photo the export does not hold and adds no row for it', async () => {
    writeAlbum(dir, ['a.jpg', 'gone1.jpg', 'gone2.jpg'], { 'a.jpg': jpg(1) })
    expect(await load(dir)).toMatchObject({ photosStored: 1, photosMissing: 2 })
    expect(messages()).toHaveLength(1)
  })

  it('marks itself as running until it is complete, so live capture waits', async () => {
    writeAlbum(dir, ['a.jpg'], { 'a.jpg': jpg(1) })
    const real = db.upsertChat
    const spy = vi.spyOn(db, 'upsertChat').mockImplementation((c) => { expect(exportImportState('default')).toBe('running'); return real(c) })
    await load(dir)
    expect(spy).toHaveBeenCalled()
    expect(exportImportState('default')).toBe('none')
    spy.mockImplementation(() => { throw new Error('disk full') })
    await expect(load(dir)).rejects.toThrow('disk full')
    expect(exportImportState('default')).not.toBe('none')
    spy.mockRestore()
    await load(dir)
    expect(exportImportState('default')).toBe('none')
  })

  it('puts the first photo the export holds on the message itself', async () => {
    writeAlbum(dir, ['gone.jpg', 'b.jpg', 'c.jpg'], { 'b.jpg': jpg(2), 'c.jpg': jpg(3) })
    expect(await load(dir)).toMatchObject({ photosStored: 2, photosMissing: 1 })
    const expected = [['our trip', 'image', 1, 2], [null, 'image', 1, 3]]
    expect(storedBytes()).toEqual(expected)
    getDb().prepare("UPDATE messages SET media_file_path = '/moved/away.jpg'").run()
    expect(await load(dir)).toMatchObject({ photosStored: 2 })
    expect(storedBytes()).toEqual(expected)
  })

  it('makes a message an image once a later export holds its photo, and replaces an empty file', async () => {
    writeAlbum(path.join(dir, 'old'), ['a.jpg'], {})
    writeAlbum(path.join(dir, 'new'), ['a.jpg'], { 'a.jpg': jpg(1) })
    await load(path.join(dir, 'old'))
    expect(storedBytes()).toEqual([['our trip', 'text', 1, null]])
    await load(path.join(dir, 'new'))
    expect(storedBytes()).toEqual([['our trip', 'image', 1, 1]])
    fs.writeFileSync(messages()[0]!['media_file_path'] as string, '')
    await load(path.join(dir, 'new'))
    expect(storedBytes()).toEqual([['our trip', 'image', 1, 1]])
  })

  it('still restores an imported photo when live capture also stored the message', async () => {
    writeAlbum(dir, ['a.jpg', 'b.jpg'], { 'a.jpg': jpg(1), 'b.jpg': jpg(2) })
    await load(dir)
    const { chat_id } = getDb().prepare('SELECT chat_id FROM messages LIMIT 1').get() as { chat_id: number }
    db.insertMessage({ external_id: 'mid.live', chat_id, sender_id: '1', sender_name: null, text: 'our trip', type: 'image', timestamp: 1_700_000_000, is_sender: 1, reply_to_external_id: null, platform: 'facebook' })
    getDb().prepare("UPDATE messages SET media_file_path = '/moved/away.jpg' WHERE external_id LIKE 'export:%'").run()
    expect(await load(dir)).toMatchObject({ photosStored: 2, alreadyLive: 0 })
  })

  it('names no person or chat when a photo cannot be stored', async () => {
    writeAlbum(dir, ['a.jpg'], { 'a.jpg': jpg(1) })
    fs.writeFileSync(path.join(mediaDir, 'facebook'), 'a file where the folder should be')
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await load(dir)).toMatchObject({ photosFailed: 1 })
    expect(err.mock.calls.flat().join(' ')).toMatch(/one photo failed: E[A-Z]+$/)
    err.mockRestore()
  })

  it('stores a photo again when its file is gone, and keeps its OCR text', async () => {
    writeAlbum(dir, ['a.jpg'], { 'a.jpg': jpg(1) })
    await load(dir)
    getDb().prepare("UPDATE messages SET media_file_path = '/moved/away.jpg', ocr_text = 'kept'").run()
    expect(await load(dir)).toMatchObject({ photosStored: 1 })
    expect(storedBytes()).toEqual([['our trip', 'image', 1, 1]])
    expect(messages()[0]).toMatchObject({ ocr_text: 'kept' })
  })
})

describe('khipu import facebook-export CLI', () => {
  it('parses paths and options', () => {
    expect(parseExportArgs(['a.zip', 'b.zip', '--account', 'work', '--me=Some Name'])).toEqual({ paths: ['a.zip', 'b.zip'], account: 'work', me: 'Some Name', help: false })
    expect(parseExportArgs([])).toEqual({ error: expect.stringContaining('export folder') })
    expect(parseExportArgs(['x', '--account', '../bad'])).toEqual({ error: expect.stringContaining('--account') })
    expect(parseExportArgs(['x', '--bogus'])).toEqual({ error: 'Unknown option: --bogus' })
  })

  it('prints counts only, never names or text', async () => {
    writeFolder(dir, exportFiles())
    const out: string[] = []
    const err: string[] = []
    const code = await run([dir], {
      out: (l) => out.push(l), err: (l) => err.push(l), exists: fs.existsSync,
      openArchive: () => {}, open: openExport, importExport,
    })
    expect(code).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('2 conversations, 6 messages added')
    expect(text).not.toMatch(/Example|bientôt|hello|same/)
    expect(err).toEqual([])
  })

  it('fails clearly on a missing path and hints --me when the owner is unknown', async () => {
    const err: string[] = []
    const io = { out: () => {}, err: (l: string) => err.push(l), exists: () => false, openArchive: () => {}, open: openExport, importExport }
    expect(await run(['/nope'], io)).toBe(1)
    expect(err[0]).toContain('Not found')
    expect(summaryLines({ conversations: 1, messagesAdded: 1, messagesPresent: 0, photosStored: 0, photosMissing: 0, photosFailed: 0, skippedFiles: 0, ownerSource: 'none', ownerMessages: 0, alreadyLive: 0 }).join('\n')).toContain('--me')
  })
})

describe('facebook export import: encrypted chats as Facebook writes them', () => {
  type Raw = Record<string, unknown>
  const OWNER = 'Owner Example'
  const msg = (n: number, senderName: string, text: string, over: Raw = {}): Raw => ({
    isUnsent: false, media: [], reactions: [], senderName, text, timestamp: 1_700_000_000_000 + n * 1000, type: 'text', messageId: `70000000000000000${10 + n}`, ...over,
  })
  const failed = { uri: 'Failed to download media' }
  /** `{ 'Friend Example_0': [...] }`: the file name, thread name and position go together. */
  const write = (to: string, threads: Record<string, Raw[]>): void => {
    fs.rmSync(to, { recursive: true, force: true })
    writeFolder(to, {
      'export_report.json': JSON.stringify({ attachments: { total: 0 }, messages: { written: 1 }, threads: { total: 1 } }),
      ...Object.fromEntries(Object.entries(threads).map(([threadName, list]) => [
        `${threadName}.json`, JSON.stringify({ participants: [threadName.replace(/_\d+$/, ''), OWNER], threadName, messages: list }),
      ])),
    })
  }
  const load = async (from = dir) => importExport(await openExport([from]), { account: 'default', me: null })
  const chat = (external_id: string, name: string) => db.upsertChat({ external_id, account: 'default', name, type: 'private', username: null, platform: 'facebook' })
  const rows = () => getDb().prepare('SELECT chat_id, external_id, text, type, is_sender FROM messages ORDER BY timestamp, id').all() as Raw[]
  const other = { 'Other Example_1': [msg(50, 'Other Example', 'other')] }

  it('names chats after the person, keeps links, and skips unsent messages and empty chats', async () => {
    write(dir, {
      'Zoë Example_0': [
        msg(0, 'Zoë Example', 'Ã© stays as typed'),
        msg(1, OWNER, '', { type: 'link' }),
        msg(2, OWNER, 'https://example.com', { type: 'link', media: [{ uri: 'preview.jpg' }] }),
        msg(3, 'Zoë Example', '', { type: 'media', media: [failed, failed] }),
        msg(4, OWNER, 'User unsent a message', { type: 'placeholder', isUnsent: true }),
      ],
      ...other,
      'Silent Example_2': [],
    })
    expect(await load()).toMatchObject({ conversations: 2, messagesAdded: 5, skippedFiles: 0, ownerSource: 'participants', ownerMessages: 2 })
    expect((chats() as Raw[]).map((c) => c['name']).sort()).toEqual(['Other Example', 'Zoë Example'])
    expect(rows().slice(0, 4).map((r) => [r['text'], r['type'], r['is_sender']])).toEqual([
      ['Ã© stays as typed', 'text', 0], [null, 'other', 1], ['https://example.com', 'text', 1], [null, 'other', 0],
    ])
  })

  it('finds its chats again in a later download with other positions, even after a rename', async () => {
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', 'one'), msg(1, OWNER, 'two')], ...other })
    await load()
    write(dir, { 'Renamed Example_7': [msg(1, OWNER, 'two'), msg(2, 'Renamed Example', 'three')], 'Other Example_0': other['Other Example_1'] })
    expect(await load()).toMatchObject({ messagesAdded: 1, messagesPresent: 2 })
    expect(chats()).toHaveLength(2)
  })

  it('adds the photos of a later download with media to the messages already stored', async () => {
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', '', { type: 'media', media: [failed, failed] })], ...other })
    await load()
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', '', { type: 'media', media: [{ uri: './media/a.jpg' }, { uri: './media/b.jpg' }] })], ...other })
    writeFolder(dir, { 'media/a.jpg': Buffer.from([0xff, 0xd8, 1]), 'media/b.jpg': Buffer.from([0xff, 0xd8, 2]) })
    expect(await load()).toMatchObject({ messagesAdded: 0, photosStored: 2 })
    expect(rows().filter((r) => r['type'] === 'image').map((r) => r['external_id'])).toEqual(['export:7000000000000000010', 'export:7000000000000000010:p2'])
  })

  it('continues the one chat with that person, under its own id', async () => {
    const id = chat('1111111111', 'Friend Example')
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', 'encrypted')], ...other })
    await load()
    expect(rows()[0]).toMatchObject({ chat_id: id, text: 'encrypted' })
    expect((chats() as Raw[]).filter((c) => c['name'] === 'Friend Example')).toMatchObject([{ external_id: '1111111111' }])
  })

  it('does not store again what live capture stored in that chat', async () => {
    const id = chat('1111111111', 'Friend Example')
    db.insertMessage({ external_id: 'mid.live', chat_id: id, sender_id: '1', sender_name: null, text: 'hi', type: 'text', timestamp: 1_700_000_000, is_sender: 0, reply_to_external_id: null, platform: 'facebook' })
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', 'hi')], ...other })
    expect(await load()).toMatchObject({ messagesAdded: 1, alreadyLive: 1 })
  })

  it('keeps chats apart when a name could mean two people', async () => {
    chat('1111111111', 'Friend Example'); chat('2222222222', 'Friend Example')
    chat('3333333333', 'Twin Example'); chat('4444444444', 'Facebook user')
    write(dir, {
      'Friend Example_0': [msg(0, 'Friend Example', 'a')],
      'Twin Example_1': [msg(1, 'Twin Example', 'b')],
      'Twin Example_2': [msg(2, 'Twin Example', 'c')],
      'Facebook user_3': [msg(3, 'Facebook user', 'd')],
    })
    expect(await load()).toMatchObject({ conversations: 4, messagesAdded: 4 })
    const used = getDb().prepare('SELECT DISTINCT c.external_id FROM messages m JOIN chats c ON c.id = m.chat_id ORDER BY 1').pluck().all()
    expect(used).toEqual([10, 11, 12, 13].map((n) => `export:e2ee/70000000000000000${n}`))
  })

  const liveRow = (chat_id: number, text: string | null, type: 'text' | 'image') =>
    db.insertMessage({ external_id: 'mid.live', chat_id, sender_id: '1', sender_name: null, text, type, timestamp: 1_700_000_000, is_sender: 0, reply_to_external_id: null, platform: 'facebook' })
  const jpg = Buffer.from([0xff, 0xd8, 1])

  it('imports the main export first when both are given together', async () => {
    writeFolder(path.join(dir, 'main'), exportFiles())
    write(path.join(dir, 'e2ee'), { 'Frédé Example_0': [msg(900, 'Frédé Example', 'encrypted')], ...other })
    await importExport(await openExport([path.join(dir, 'e2ee'), path.join(dir, 'main')]), { account: 'default', me: null })
    expect((chats() as Raw[]).filter((c) => c['name'] === 'Frédé Example')).toMatchObject([{ external_id: '1111111111' }])
  })

  it('reads two downloads given together, whatever the file names and positions', async () => {
    const id = chat('1111111111', 'Friend Example')
    const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')]
    const one = msg(0, 'Friend Example', 'one')
    for (const name of ['Friend Example_0', 'Friend Example_3']) {
      getDb().prepare('DELETE FROM messages').run()
      write(a, { 'Friend Example_0': [one], ...other })
      write(b, { [name]: [one, msg(1, 'Friend Example', 'two')], ...other })
      const s = await importExport(await openExport([a, b]), { account: 'default', me: null })
      expect(s).toMatchObject({ messagesAdded: 3, skippedFiles: 0 })
      expect(rows().filter((r) => r['chat_id'] === id).map((r) => r['text'])).toEqual(['one', 'two'])
    }
  })

  it('finds a chat whose messages live capture had stored, even after a rename', async () => {
    const id = chat('1111111111', 'Friend Example')
    liveRow(id, 'hi', 'text')
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', 'hi')], ...other })
    await load()
    write(dir, { 'Renamed Example_0': [msg(0, 'Renamed Example', 'hi'), msg(1, 'Renamed Example', 'new')], ...other })
    expect(await load()).toMatchObject({ messagesAdded: 1, alreadyLive: 1 })
    expect(rows().filter((r) => r['chat_id'] === id).map((r) => r['text'])).toEqual(['hi', 'new'])
    expect(chats()).toHaveLength(2)
  })

  it('gives a live message without its picture the one from the download', async () => {
    const id = chat('1111111111', 'Friend Example')
    liveRow(id, null, 'image')
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', '', { type: 'media', media: [{ uri: 'media/a.jpg' }] })], ...other })
    writeFolder(dir, { 'media/a.jpg': jpg })
    expect(await load()).toMatchObject({ alreadyLive: 1, photosStored: 1 })
    expect(await load()).toMatchObject({ alreadyLive: 1, photosStored: 0 })
    expect(getDb().prepare('SELECT count(*) FROM messages WHERE chat_id = ? AND media_file_path IS NOT NULL').pluck().get(id)).toBe(1)
  })

  it('keeps the further photos of a message live capture stored', async () => {
    const id = chat('1111111111', 'Friend Example')
    liveRow(id, null, 'image')
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', '', { type: 'media', media: [{ uri: 'media/a.jpg' }, { uri: 'media/b.jpg' }] })], ...other })
    writeFolder(dir, { 'media/a.jpg': jpg, 'media/b.jpg': jpg })
    expect(await load()).toMatchObject({ alreadyLive: 1, photosStored: 2 })
    expect(await load()).toMatchObject({ alreadyLive: 1, photosStored: 0 })
    expect(rows().filter((r) => r['chat_id'] === id).map((r) => r['external_id'])).toEqual(['mid.live', 'export:7000000000000000010:p2'])
  })

  it('takes a photo from the download its message is in', async () => {
    const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')]
    const photo = (n: number, who: string) => [msg(n, who, '', { type: 'media', media: [{ uri: './media/1.jpg' }] })]
    write(a, { 'Aa Example_0': photo(0, 'Aa Example') })
    write(b, { 'Bb Example_0': photo(1, 'Bb Example') })
    writeFolder(a, { 'media/1.jpg': 'picture a' }); writeFolder(b, { 'media/1.jpg': 'picture b' })
    await importExport(await openExport([a, b]), { account: 'default', me: null })
    const files = getDb().prepare('SELECT media_file_path FROM messages ORDER BY timestamp').pluck().all() as string[]
    expect(files.map((f) => fs.readFileSync(f, 'utf8'))).toEqual(['picture a', 'picture b'])
  })

  it('keeps equal file names without message ids in separate chats', async () => {
    const [a, b] = [path.join(dir, 'a'), path.join(dir, 'b')]
    const bare = (n: number, who: string) => [{ senderName: who, timestamp: 1_700_000_000_000 + n, text: `from ${who}` }]
    for (const to of [a, b]) write(to, { 'Aa Example_0': bare(to === a ? 1 : 2, 'Aa Example'), 'Bb Example_1': bare(3, 'Bb Example') })
    await importExport(await openExport([a, b]), { account: 'default', me: null })
    const mixed = getDb().prepare("SELECT count(*) FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.text <> 'from ' || c.name").pluck().get()
    expect(mixed).toBe(0)
  })

  it('keeps media entries that name no file', async () => {
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', '', { type: 'media' })], ...other })
    expect(await load()).toMatchObject({ messagesAdded: 2 })
  })

  it('does not trust a name two Messenger contacts share', async () => {
    chat('1111111111', 'Friend Example')
    write(dir, { 'Friend Example_0': [msg(0, 'Friend Example', 'a')], ...other })
    await importExport(await openExport([dir]), { account: 'default', me: null, contactNames: ['Friend Example', 'Friend Example '] })
    expect((chats() as Raw[]).filter((c) => c['name'] === 'Friend Example')).toHaveLength(2)
  })
})
