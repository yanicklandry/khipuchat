// The shared reader of export files: folders and zips, with and without checksum verification.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { parse } from 'csv-parse/sync'
import { openExport } from '../src/export-source'
import {
  MESSAGE_COLUMNS, cutAfter, messagesCsv, profileCsv, replaceText, writeFolder, writeZip,
} from './helpers/linkedin-export'

const TABLE = 'part/messages.csv'
const FILES: Record<string, Buffer> = {
  [TABLE]: Buffer.from('FROM,CONTENT\nJane Example,"héllo, 👋"\n'.repeat(50), 'utf8'),
  'note.txt': Buffer.from('a'),
  'photo.bin': Buffer.from([0, 255, 128, 10, 13, 0]),
  'empty.csv': Buffer.alloc(0),
}
const NAMES = Object.keys(FILES).sort()

const MODES = [
  { mode: 'with the check', options: { verify: true } },
  { mode: 'without the check', options: undefined },
]
const PACKINGS = [
  { packing: 'deflated', stored: false },
  { packing: 'stored', stored: true },
]
const DAMAGES = [
  { damage: 'one changed byte', alter: (b: Buffer) => { b[20] ^= 1; return b } },
  { damage: 'a missing end', alter: (b: Buffer) => b.subarray(0, -1) },
  { damage: 'an added end', alter: (b: Buffer) => Buffer.concat([b, Buffer.from('x')]) },
]

let dir: string
let zip: string
let folder: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-source-'))
  zip = path.join(dir, 'export.zip')
  folder = path.join(dir, 'export')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

/** Name, change time and bytes of everything under the test folder. */
function snapshot(): unknown[] {
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort().map((rel) => {
    const full = path.join(dir, rel)
    const st = fs.statSync(full)
    return [rel, st.mtimeMs, st.isFile() ? fs.readFileSync(full, 'hex') : null]
  })
}

describe.each(MODES)('openExport $mode', ({ options }) => {
  it.each(PACKINGS)('reads every file of an intact zip ($packing)', async ({ stored }) => {
    writeZip(zip, FILES, { stored })
    const before = snapshot()
    const source = await openExport([zip], options)
    expect(source.files()).toEqual(NAMES)
    for (const name of NAMES) expect(await source.read(name)).toEqual(FILES[name])
    expect(snapshot()).toEqual(before)
  })

  it('reads every file of a folder', async () => {
    writeFolder(folder, FILES)
    const before = snapshot()
    const source = await openExport([folder], options)
    expect(source.files()).toEqual(NAMES)
    for (const name of NAMES) expect(await source.read(name)).toEqual(FILES[name])
    expect(snapshot()).toEqual(before)
  })

  it('refuses an input that is missing or is not a zip', async () => {
    const text = path.join(dir, 'notes.zip')
    fs.writeFileSync(text, 'not a zip at all')
    await expect(openExport([path.join(dir, 'gone.zip')], options)).rejects.toThrow(/ENOENT/)
    await expect(openExport([text], options)).rejects.toThrow()
  })
})

describe.each(PACKINGS)('a zip entry with altered bytes ($packing)', ({ stored }) => {
  it.each(DAMAGES)('$damage: refused with the check, read as before without it', async ({ alter }) => {
    writeZip(zip, FILES, { stored, alter: { [TABLE]: alter } })
    const before = snapshot()

    const checked = await openExport([zip], { verify: true })
    await expect(checked.read(TABLE)).rejects.toThrow('damaged zip entry')
    expect(await checked.read('note.txt')).toEqual(FILES['note.txt'])

    const altered = alter(Buffer.from(FILES[TABLE]))
    for (const options of [undefined, {}, { verify: false }]) {
      expect(await (await openExport([zip], options)).read(TABLE)).toEqual(altered)
    }
    expect(snapshot()).toEqual(before)
  })
})

it('checks every zip of a split export', async () => {
  const second = path.join(dir, 'second.zip')
  writeZip(zip, { 'one.csv': 'one' })
  writeZip(second, { 'two.csv': 'two' }, { alter: { 'two.csv': () => Buffer.from('owt') } })
  const source = await openExport([zip, second], { verify: true })
  expect((await source.read('one.csv')).toString()).toBe('one')
  await expect(source.read('two.csv')).rejects.toThrow('damaged zip entry')
})

it('accepts checksums on both sides of the sign bit', async () => {
  const contents = Array.from({ length: 16 }, (_, i) => `content ${i}`)
  const high = contents.filter((c) => zlib.crc32(c) > 0x7fffffff)
  expect(high.length).toBeGreaterThan(0)
  expect(high.length).toBeLessThan(contents.length)
  writeZip(zip, Object.fromEntries(contents.map((c, i) => [`${i}.txt`, c])))
  const source = await openExport([zip], { verify: true })
  for (const [i, c] of contents.entries()) expect((await source.read(`${i}.txt`)).toString()).toBe(c)
})

it('refuses a wrong length in the zip directory with the check, over intact bytes', async () => {
  const stated = FILES[TABLE].length + 1
  writeZip(zip, FILES, { statedLength: { [TABLE]: stated } })
  await expect((await openExport([zip], { verify: true })).read(TABLE)).rejects.toThrow('damaged zip entry')
  expect(await (await openExport([zip])).read(TABLE)).toEqual(FILES[TABLE])
})

it.each(PACKINGS)('refuses a changed byte in the packed data with the check ($packing)', async ({ stored }) => {
  writeZip(zip, FILES, { stored, alterPacked: { [TABLE]: (b) => { b[b.length >> 1] ^= 1; return b } } })
  const source = await openExport([zip], { verify: true })
  await expect(source.read(TABLE)).rejects.toThrow()
  expect(await source.read('note.txt')).toEqual(FILES['note.txt'])
})

describe('the synthetic LinkedIn export', () => {
  const HEADER = 'CONVERSATION ID,CONVERSATION TITLE,FROM,SENDER PROFILE URL,TO,RECIPIENT PROFILE URLS,'
    + 'DATE,SUBJECT,CONTENT,FOLDER,ATTACHMENTS,IS MESSAGE DRAFT'
  const TRICKY = 'one, "two"\r\nthree\nfour 👋'

  it('gives the same bytes from a folder and a zip, with the check', async () => {
    const files = {
      'messages.csv': messagesCsv([{ content: TRICKY }, { from: 'Zoë Sample, PhD' }]),
      'deuxième partie/deep/Messages.csv': messagesCsv([{ conversationId: 'conversation-2' }], { eol: '\r\n' }),
      'Profile.csv': profileCsv([{}]),
      'learning_coach_messages.csv': 'unrelated\n',
    }
    writeFolder(folder, files)
    writeZip(zip, files)
    const sources = [await openExport([folder], { verify: true }), await openExport([zip], { verify: true })]
    for (const source of sources) {
      expect(source.files()).toEqual(Object.keys(files).sort())
      for (const [name, text] of Object.entries(files)) expect(await source.read(name)).toEqual(Buffer.from(text))
    }
  })

  // `unzipper` reads every name as UTF-8 and ignores the flag, so its bytes are checked here.
  it('marks entry names as UTF-8 in both headers of a zip', () => {
    writeZip(zip, { 'deuxième partie/messages.csv': messagesCsv([{}]) })
    const bytes = fs.readFileSync(zip)
    const directory = bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]))
    expect(bytes.readUInt16LE(6)).toBe(0x0800)
    expect(bytes.readUInt16LE(directory + 8)).toBe(0x0800)
  })

  it('writes the confirmed columns in order, with defaults for the cells left out', () => {
    const [header, row, end] = messagesCsv([{ subject: 'Lunch' }]).split('\n')
    expect(header).toBe(HEADER)
    expect(row).toBe('conversation-1,,Jane Example,https://www.linkedin.com/in/jane-example,Sam Sample,'
      + 'https://www.linkedin.com/in/sam-sample,2024-01-02 03:04:05 UTC,Lunch,Hello,INBOX,,No')
    expect(end).toBe('')
    expect(profileCsv([{ lastName: 'Other' }])).toBe('First Name,Last Name,Headline\nSam,Other,Tester of samples\n')
  })

  it('quotes cells so that a strict parser gives them back', () => {
    const contents = [TRICKY, '"', ',', '\r', '', ' spaced ', '<p>x</p>']
    const rows: string[][] = parse(messagesCsv(contents.map((content) => ({ content }))), { record_delimiter: '\n' })
    expect(rows.slice(1).map((cells) => cells[MESSAGE_COLUMNS.indexOf('content')])).toEqual(contents)
  })

  it('quotes a cell that ends in a lone CR, also at the end of a line', () => {
    const text = messagesCsv([{ content: 'one\r' }, { content: 'two' }], { columns: ['from', 'content'] })
    const rows: string[][] = parse(text, { record_delimiter: ['\r\n', '\n'] })
    expect(rows.slice(1)).toEqual([['Jane Example', 'one\r'], ['Jane Example', 'two']])
  })

  it('leaves out, renames and reorders columns, below other lines', () => {
    const text = messagesCsv([{ content: 'a\nb' }], {
      columns: ['content', 'recipientProfiles', 'conversationId'],
      headers: { recipientProfiles: 'RECIPIENT PROFILE URL' },
      preamble: ['Notes: a stray " here', ''],
      eol: '\r\n',
    })
    expect(text).toBe('Notes: a stray " here\r\n\r\nCONTENT,RECIPIENT PROFILE URL,CONVERSATION ID\r\n'
      + '"a\nb",https://www.linkedin.com/in/sam-sample,conversation-1\r\n')
  })

  it('changes one letter under the old checksum and keeps the table valid', async () => {
    const files = { 'messages.csv': messagesCsv([{ content: 'Good morning' }]) }
    writeZip(zip, files, { alter: { 'messages.csv': replaceText('morning', 'moaning') } })
    await expect((await openExport([zip], { verify: true })).read('messages.csv')).rejects.toThrow('damaged zip entry')
    const read = await (await openExport([zip])).read('messages.csv')
    expect(read.toString()).toBe(messagesCsv([{ content: 'Good moaning' }]))
  })

  it('cuts a file after a text', () => {
    const csv = messagesCsv([{ content: 'first, second' }])
    expect(cutAfter('first')(csv).toString()).toBe(csv.slice(0, csv.indexOf('first') + 5))
  })

  it('refuses a damage that finds nothing or changes nothing', () => {
    const files = { 'a.csv': 'first, second' }
    const same = (b: Buffer): Buffer => b
    expect(() => cutAfter('absent')(files['a.csv'])).toThrow('no such text')
    expect(() => replaceText('absent', 'x')(files['a.csv'])).toThrow('no such text')
    expect(() => cutAfter('second')(files['a.csv'])).toThrow('nothing changed')
    expect(() => replaceText('first', 'first')(files['a.csv'])).toThrow('nothing changed')
    expect(() => writeZip(zip, files, { statedLength: { 'b.csv': 1 } })).toThrow('no such entry')
    expect(() => writeZip(zip, files, { alter: { 'a.csv': same } })).toThrow('nothing changed')
    expect(() => writeZip(zip, files, { alterPacked: { 'a.csv': same } })).toThrow('nothing changed')
    expect(() => writeZip(zip, files, { statedLength: { 'a.csv': 13 } })).toThrow('nothing changed')
    expect(fs.existsSync(zip)).toBe(false)
  })
})
