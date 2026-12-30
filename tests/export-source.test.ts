// The shared reader of export files: folders and zips, with and without checksum verification.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { openExport } from '../src/export-source'
import { writeZip } from './helpers/linkedin-export'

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
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-source-'))
  zip = path.join(dir, 'export.zip')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function writeFolder(): string {
  const root = path.join(dir, 'export')
  for (const [rel, data] of Object.entries(FILES)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, data)
  }
  return root
}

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
    const root = writeFolder()
    const before = snapshot()
    const source = await openExport([root], options)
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
