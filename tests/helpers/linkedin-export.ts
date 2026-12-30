// Synthetic LinkedIn exports for tests. Invented data only: never a real export.
import fs from 'node:fs'
import zlib from 'node:zlib'

export interface ZipOptions {
  /** Store the entries as they are instead of deflating them. */
  readonly stored?: boolean
  /**
   * Damage entries, by path: the zip holds the returned bytes, while its headers keep
   * the length and checksum of the intact ones. Such an entry still unpacks without an error.
   */
  readonly alter?: Readonly<Record<string, (intact: Buffer) => Buffer>>
}

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_RECORD = 0x06054b50
const VERSION = 20
const UTF8_NAMES = 0x0800
const DEFLATED = 8

/** Write a small zip whose checksums are valid, except for the entries named in `alter`. */
export function writeZip(file: string, files: Readonly<Record<string, Buffer | string>>, options: ZipOptions = {}): void {
  const { stored = false, alter = {} } = options
  const unknown = Object.keys(alter).filter((name) => !(name in files))
  if (unknown.length > 0) throw new Error(`no such entry to alter: ${unknown.join(', ')}`)

  const method = stored ? 0 : DEFLATED
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [rel, content] of Object.entries(files)) {
    const name = Buffer.from(rel, 'utf8')
    const intact = Buffer.from(content)
    const held = alter[rel]?.(Buffer.from(intact)) ?? intact
    const packed = stored ? held : zlib.deflateRawSync(held)

    // The fields both headers share, from "version needed" to the length of the name.
    const shared = Buffer.alloc(24)
    shared.writeUInt16LE(VERSION, 0)
    shared.writeUInt16LE(UTF8_NAMES, 2)
    shared.writeUInt16LE(method, 4)
    shared.writeUInt32LE(zlib.crc32(intact), 10)
    shared.writeUInt32LE(packed.length, 14)
    shared.writeUInt32LE(intact.length, 18)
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
