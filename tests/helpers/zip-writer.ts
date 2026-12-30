// A small zip writer for tests: valid checksums, with ways to damage an entry.
import fs from 'node:fs'
import zlib from 'node:zlib'

type ByPath<T> = Readonly<Record<string, T>>

export interface ZipOptions {
  /** Store the entries as they are instead of deflating them. */
  readonly stored?: boolean
  /**
   * Damage entries, by path: the zip holds the returned bytes, while its headers keep
   * the length and checksum of the intact ones. Such an entry still unpacks without an error.
   */
  readonly alter?: ByPath<(intact: Buffer) => Buffer>
  /** Damage the packed bytes of entries, by path. Such an entry may fail to unpack. */
  readonly alterPacked?: ByPath<(packed: Buffer) => Buffer>
  /** State another unpacked length for entries, by path, over intact bytes and checksums. */
  readonly statedLength?: ByPath<number>
}

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_RECORD = 0x06054b50
const VERSION = 20
const UTF8_NAMES = 0x0800
const DEFLATED = 8

/** Apply a change to a copy, which it may edit in place. A change without effect is a mistake in the test. */
export function damage(intact: Buffer | string, change: (data: Buffer) => Buffer): Buffer {
  const damaged = change(Buffer.from(intact))
  if (damaged.equals(Buffer.from(intact))) throw new Error('nothing changed')
  return damaged
}

/** Write a small valid zip, except for the entries that the options damage. */
export function writeZip(file: string, files: ByPath<Buffer | string>, options: ZipOptions = {}): void {
  const { stored = false, alter = {}, alterPacked = {}, statedLength = {} } = options
  const unknown = Object.keys({ ...alter, ...alterPacked, ...statedLength }).filter((name) => !(name in files))
  if (unknown.length > 0) throw new Error(`no such entry to damage: ${unknown.join(', ')}`)

  const method = stored ? 0 : DEFLATED
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [rel, content] of Object.entries(files)) {
    const name = Buffer.from(rel, 'utf8')
    const intact = Buffer.from(content)
    const held = alter[rel] ? damage(intact, alter[rel]) : intact
    const sound = stored ? held : zlib.deflateRawSync(held)
    const packed = alterPacked[rel] ? damage(sound, alterPacked[rel]) : sound
    if (statedLength[rel] === intact.length) throw new Error('nothing changed')

    // The fields both headers share, from "version needed" to the length of the name.
    const shared = Buffer.alloc(24)
    shared.writeUInt16LE(VERSION, 0)
    shared.writeUInt16LE(UTF8_NAMES, 2)
    shared.writeUInt16LE(method, 4)
    shared.writeUInt32LE(zlib.crc32(intact), 10)
    shared.writeUInt32LE(packed.length, 14)
    shared.writeUInt32LE(statedLength[rel] ?? intact.length, 18)
    shared.writeUInt16LE(name.length, 22)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_HEADER, 0)
    shared.copy(local, 4)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_HEADER, 0)
    central.writeUInt16LE(VERSION, 4)
    shared.copy(central, 6)
    central.writeUInt32LE(offset, 42)

    locals.push(local, name, packed)
    centrals.push(central, name)
    offset += local.length + name.length + packed.length
  }

  const directory = Buffer.concat(centrals)
  const count = Object.keys(files).length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_RECORD, 0)
  end.writeUInt16LE(count, 8)
  end.writeUInt16LE(count, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  fs.writeFileSync(file, Buffer.concat([...locals, directory, end]))
}
