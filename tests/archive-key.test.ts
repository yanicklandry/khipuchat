import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { archiveKeyConfigured, resolveArchiveKey } from '../src/archive-key'

let dir: string
let keyFile: string
const NO_ENV_FILE = (): string | null => null

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-archive-key-'))
  keyFile = path.join(dir, 'db-key')
  fs.writeFileSync(keyFile, 'file-key\r\n')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('resolveArchiveKey', () => {
  it('returns DB_KEY from the env', () => {
    expect(resolveArchiveKey({ DB_KEY: 'env-key' }, NO_ENV_FILE)).toBe('env-key')
  })

  it('reads DB_KEY_FILE from the env, minus one trailing newline', () => {
    expect(resolveArchiveKey({ DB_KEY_FILE: keyFile }, NO_ENV_FILE)).toBe('file-key')
  })

  it('lets a set DB_KEY win over DB_KEY_FILE', () => {
    expect(resolveArchiveKey({ DB_KEY: 'env-key', DB_KEY_FILE: path.join(dir, 'missing') }, NO_ENV_FILE)).toBe('env-key')
  })

  it('falls back to the project .env when the env has neither setting (direct starts)', () => {
    expect(resolveArchiveKey({}, () => `DB_KEY_FILE=${keyFile}\n`)).toBe('file-key')
    expect(resolveArchiveKey({ DB_KEY: '' }, () => 'DB_KEY=project-key\n')).toBe('project-key')
  })

  it('takes nothing from the project .env when the env sets a key', () => {
    expect(resolveArchiveKey({ DB_KEY_FILE: keyFile }, () => 'DB_KEY=project-key\n')).toBe('file-key')
  })

  it('returns undefined when no key is configured anywhere', () => {
    expect(resolveArchiveKey({}, NO_ENV_FILE)).toBeUndefined()
    expect(resolveArchiveKey({}, () => 'OTHER=1\n')).toBeUndefined()
  })

  it('throws a message naming the setting and path, never the key, for an unreadable or empty file', () => {
    const missing = path.join(dir, 'missing')
    expect(() => resolveArchiveKey({}, () => `DB_KEY_FILE=${missing}\n`)).toThrow(`DB_KEY_FILE: cannot read the file "${missing}"`)
    fs.writeFileSync(keyFile, '\n')
    expect(() => resolveArchiveKey({ DB_KEY_FILE: keyFile }, NO_ENV_FILE)).toThrow(`DB_KEY_FILE: the file "${keyFile}" is empty`)
  })
})

describe('archiveKeyConfigured', () => {
  it('sees a key or key file in the env or the project .env without reading the file', () => {
    expect(archiveKeyConfigured({ DB_KEY_FILE: path.join(dir, 'missing') }, NO_ENV_FILE)).toBe(true)
    expect(archiveKeyConfigured({}, () => 'DB_KEY_FILE=/nowhere\n')).toBe(true)
    expect(archiveKeyConfigured({ DB_KEY: '' }, NO_ENV_FILE)).toBe(false)
  })
})
