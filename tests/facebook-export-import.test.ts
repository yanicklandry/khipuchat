import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

vi.mock('../src/media-storage', () => ({ storeMedia: vi.fn().mockReturnValue('/media/facebook/stored.jpg') }))
vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue('ocr text') }))

import { initDb, getDb } from '../src/db'
import * as db from '../src/db'
import { storeMedia } from '../src/media-storage'
import { openExport } from '../src/platforms/facebook/export/source'
import { conversationFiles, importExport } from '../src/platforms/facebook/export/importer'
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
beforeEach(() => {
  initDb(':memory:')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-export-'))
  vi.mocked(storeMedia).mockClear()
})
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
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
  expect(rows[3]).toMatchObject({ media_file_path: '/media/facebook/stored.jpg', ocr_text: 'ocr text', sender_name: 'Frédé Example' })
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
    expect(storeMedia).toHaveBeenCalledTimes(1)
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

  it('warns when the owner name matches no message', async () => {
    writeFolder(dir, exportFiles())
    const s = await importExport(await openExport([dir]), { account: 'default', me: 'Renamed Example' })
    expect(s.ownerMessages).toBe(0)
    expect(summaryLines(s).join('\n')).toContain('No message matched your name')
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
