import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

// A new entrypoint must not bring its own archive location: only the resolver
// may name the archive file (2.1, 2.2).

const SRC = path.join(__dirname, '..', 'src')
const RESOLVER = 'db-path.ts'
const ARCHIVE_NAME = 'khipuchat.db'

const sourceFiles = fs
  .readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.ts'))

const namesTheArchive = (file: string): boolean =>
  fs.readFileSync(path.join(SRC, file), 'utf8').includes(ARCHIVE_NAME)

describe('archive location literals', () => {
  it('scans the whole source tree, nested directories included', () => {
    expect(sourceFiles).toContain(RESOLVER)
    expect(sourceFiles).toContain(path.join('platforms', 'zalo', 'history', 'cli.ts'))
    expect(namesTheArchive(RESOLVER)).toBe(true)
  })

  it('names the archive file only in the resolver', () => {
    const offenders = sourceFiles.filter((file) => file !== RESOLVER && namesTheArchive(file))

    expect(offenders).toEqual([])
  })
})
