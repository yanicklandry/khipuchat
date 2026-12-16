import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  DbPathError,
  DEFAULT_DB_PATH,
  KNOWN_DATA_FILES,
  PROJECT_ROOT,
  ensureArchiveDir,
  resolveDataFile,
  resolveDbPath,
} from '../src/db-path'

// The default project env reader is exercised against this stand-in, so the
// developer's real project-root .env is never read by these tests.
const projectEnvFile = vi.hoisted(() => ({
  read: (): string => '',
  paths: [] as string[],
}))
const mkdirCalls = vi.hoisted((): string[] => [])
const accessedPaths = vi.hoisted((): string[] => [])

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const recording =
    (fn: unknown) =>
    (file: unknown, ...rest: unknown[]): unknown => {
      accessedPaths.push(String(file))
      return (fn as (...args: unknown[]) => unknown)(file, ...rest)
    }
  const readFileSync = (file: unknown, ...rest: unknown[]): unknown => {
    accessedPaths.push(String(file))
    if (!String(file).endsWith('/.env')) {
      return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest)
    }
    projectEnvFile.paths.push(String(file))
    return projectEnvFile.read()
  }
  const mkdirSync = (dir: string, options?: Parameters<typeof actual.mkdirSync>[1]) => {
    mkdirCalls.push(dir)
    return actual.mkdirSync(dir, options)
  }
  return {
    ...actual,
    readFileSync,
    mkdirSync,
    statSync: recording(actual.statSync),
    lstatSync: recording(actual.lstatSync),
    existsSync: recording(actual.existsSync),
    accessSync: recording(actual.accessSync),
    openSync: recording(actual.openSync),
    writeFileSync: recording(actual.writeFileSync),
  }
})

const noProjectEnv = (): null => null
const projectEnv = (text: string) => (): string => text

let tmp: string

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-db-path-'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('resolveDbPath: default location', () => {
  it('is the project-root archive file', () => {
    expect(PROJECT_ROOT).toBe(path.resolve(__dirname, '..'))
    expect(DEFAULT_DB_PATH).toBe(path.join(PROJECT_ROOT, 'khipuchat.db'))
    expect(resolveDbPath({ env: {}, readProjectEnv: noProjectEnv })).toBe(DEFAULT_DB_PATH)
  })

  it('does not depend on the working directory', () => {
    const resolved = resolveDbPath({ env: {}, cwd: tmp, readProjectEnv: noProjectEnv })
    expect(resolved).toBe(DEFAULT_DB_PATH)
  })

  it('treats an empty setting as not set', () => {
    const resolved = resolveDbPath({
      env: { KHIPU_DB_PATH: '' },
      readProjectEnv: projectEnv('KHIPU_DB_PATH=\n'),
    })
    expect(resolved).toBe(DEFAULT_DB_PATH)
  })
})

describe('resolveDbPath: process setting', () => {
  it('uses an absolute value as is', () => {
    const target = path.join(tmp, 'archive.db')
    const resolved = resolveDbPath({ env: { KHIPU_DB_PATH: target }, readProjectEnv: noProjectEnv })
    expect(resolved).toBe(target)
  })

  it('resolves a relative value against the working directory', () => {
    const resolved = resolveDbPath({
      env: { KHIPU_DB_PATH: 'data/archive.db' },
      cwd: tmp,
      readProjectEnv: noProjectEnv,
    })
    expect(resolved).toBe(path.join(tmp, 'data', 'archive.db'))
  })

  it('defaults the working directory and env to those of the process', () => {
    vi.stubEnv('KHIPU_DB_PATH', 'relative.db')
    try {
      expect(resolveDbPath()).toBe(path.join(process.cwd(), 'relative.db'))
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('resolveDbPath: explicit argument', () => {
  it('wins over the process setting and the project .env', () => {
    const resolved = resolveDbPath({
      explicit: 'explicit.db',
      env: { KHIPU_DB_PATH: '/from/process.db' },
      cwd: tmp,
      readProjectEnv: projectEnv('KHIPU_DB_PATH=/from/file.db\n'),
    })
    expect(resolved).toBe(path.join(tmp, 'explicit.db'))
  })
})

describe('resolveDbPath: project-root .env', () => {
  it('uses the value when the process env lacks it', () => {
    const resolved = resolveDbPath({
      env: {},
      readProjectEnv: projectEnv('OTHER=1\nKHIPU_DB_PATH="/from/file.db"\n'),
    })
    expect(resolved).toBe('/from/file.db')
  })

  it('resolves a relative file value against the working directory', () => {
    const resolved = resolveDbPath({
      env: {},
      cwd: tmp,
      readProjectEnv: projectEnv('KHIPU_DB_PATH=from-file.db\n'),
    })
    expect(resolved).toBe(path.join(tmp, 'from-file.db'))
  })

  it('loses to the process value', () => {
    const resolved = resolveDbPath({
      env: { KHIPU_DB_PATH: '/from/process.db' },
      readProjectEnv: projectEnv('KHIPU_DB_PATH=/from/file.db\n'),
    })
    expect(resolved).toBe('/from/process.db')
  })

  it('takes only that key and never mutates the env', () => {
    const env: NodeJS.ProcessEnv = {}
    resolveDbPath({ env, readProjectEnv: projectEnv('DB_KEY=k\nKHIPU_DB_PATH=/from/file.db\n') })
    expect(env).toEqual({})
  })

  it('reads <PROJECT_ROOT>/.env by default, from any working directory', () => {
    projectEnvFile.read = () => 'KHIPU_DB_PATH=/from/root-env.db\n'
    projectEnvFile.paths.length = 0
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmp)
    try {
      expect(resolveDbPath({ env: {} })).toBe('/from/root-env.db')
    } finally {
      cwd.mockRestore()
    }
    expect(projectEnvFile.paths).toEqual([path.join(PROJECT_ROOT, '.env')])
  })

  it.each(['ENOENT', 'EACCES'])('treats a %s .env file as not set', (code) => {
    projectEnvFile.read = () => {
      throw Object.assign(new Error(code), { code })
    }
    expect(resolveDbPath({ env: {} })).toBe(DEFAULT_DB_PATH)
  })
})

describe('resolveDbPath: directory guard', () => {
  const capture = (run: () => unknown): unknown => {
    try {
      run()
    } catch (error) {
      return error
    }
    return undefined
  }

  it.each([
    ['explicit argument', (dir: string) => ({ explicit: dir, env: {} })],
    ['process setting', (dir: string) => ({ env: { KHIPU_DB_PATH: dir } })],
    ['project .env', (dir: string) => ({ env: {}, readProjectEnv: projectEnv(`KHIPU_DB_PATH=${dir}\n`) })],
  ])('refuses an existing directory from the %s', (_source, options) => {
    const error = capture(() => resolveDbPath({ readProjectEnv: noProjectEnv, ...options(tmp) }))
    expect(error).toBeInstanceOf(DbPathError)
    expect((error as DbPathError).dbPath).toBe(tmp)
    expect((error as DbPathError).message).toBe(
      `KHIPU_DB_PATH "${tmp}" is a directory; set it to a file path such as ${path.join(tmp, 'khipuchat.db')}`,
    )
  })
})

describe('resolveDbPath: side effects', () => {
  it('creates neither the file nor a missing parent directory', () => {
    const target = path.join(tmp, 'missing', 'deeper', 'archive.db')
    const resolved = resolveDbPath({ env: { KHIPU_DB_PATH: target }, readProjectEnv: noProjectEnv })
    expect(resolved).toBe(target)
    expect(fs.readdirSync(tmp)).toEqual([])
  })

  it('passes the in-memory path through unchanged', () => {
    const resolved = resolveDbPath({
      env: { KHIPU_DB_PATH: ':memory:' },
      cwd: tmp,
      readProjectEnv: noProjectEnv,
    })
    expect(resolved).toBe(':memory:')
    expect(resolveDbPath({ explicit: ':memory:', env: {}, cwd: tmp })).toBe(':memory:')
  })
})

describe('ensureArchiveDir', () => {
  it('creates the missing parent directory but not the file', () => {
    const target = path.join(tmp, 'missing', 'deeper', 'archive.db')
    ensureArchiveDir(target)
    expect(fs.statSync(path.dirname(target)).isDirectory()).toBe(true)
    expect(fs.existsSync(target)).toBe(false)
  })

  it('accepts a parent that already exists', () => {
    expect(() => ensureArchiveDir(path.join(tmp, 'archive.db'))).not.toThrow()
  })

  it('does nothing for the in-memory path', () => {
    mkdirCalls.length = 0
    ensureArchiveDir(':memory:')
    expect(mkdirCalls).toEqual([])
  })
})

describe('resolveDataFile', () => {
  const NAME = 'khipu.triage.json'
  const SETTING = 'KHIPU_TRIAGE_CONFIG'

  // resolveDataFile has no project .env seam, so the stand-in file is emptied.
  beforeEach(() => {
    projectEnvFile.read = () => ''
  })

  const resolve = (env: NodeJS.ProcessEnv, cwd: string = tmp): string =>
    resolveDataFile(NAME, SETTING, { env, cwd })

  it('uses an absolute dedicated setting as is, over the archive location', () => {
    const target = path.join(tmp, 'elsewhere', 'rules.json')
    const env = { [SETTING]: target, KHIPU_DB_PATH: '/data/khipuchat.db' }
    expect(resolve(env)).toBe(target)
  })

  it('resolves a relative dedicated setting against the working directory', () => {
    expect(resolve({ [SETTING]: 'conf/rules.json' })).toBe(path.join(tmp, 'conf', 'rules.json'))
  })

  it('does not consult the archive location when the dedicated setting is provided', () => {
    // tmp as KHIPU_DB_PATH is a directory, which resolving the archive would refuse
    expect(resolve({ [SETTING]: '/rules.json', KHIPU_DB_PATH: tmp })).toBe('/rules.json')
  })

  it('defaults to the directory of an overridden archive, also when the setting is empty', () => {
    const env = { KHIPU_DB_PATH: path.join(tmp, 'data', 'archive.db'), [SETTING]: '' }
    expect(resolve(env)).toBe(path.join(tmp, 'data', NAME))
  })

  it('follows an archive location set only in the project-root .env', () => {
    projectEnvFile.read = () => 'KHIPU_DB_PATH=/from/root-env/archive.db\n'
    expect(resolve({})).toBe(path.join('/from/root-env', NAME))
  })

  it('defaults to the project root from any working directory', () => {
    const expected = path.join(PROJECT_ROOT, NAME)
    expect(resolve({}, tmp)).toBe(expected)
    expect(resolve({}, os.homedir())).toBe(expected)
  })

  it('defaults the env and working directory to those of the process', () => {
    vi.stubEnv(SETTING, 'relative.json')
    try {
      expect(resolveDataFile(NAME, SETTING)).toBe(path.join(process.cwd(), 'relative.json'))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('falls back to the default archive directory for an in-memory archive', () => {
    expect(resolve({ KHIPU_DB_PATH: ':memory:' })).toBe(path.join(path.dirname(DEFAULT_DB_PATH), NAME))
  })

  it('propagates the directory error of the archive location', () => {
    expect(() => resolve({ KHIPU_DB_PATH: tmp })).toThrow(DbPathError)
  })

  it.each(['sub/rules.json', '../rules.json', '/etc/rules.json', 'sub\\rules.json', '.', '..', ''])(
    'rejects the name %j, with or without the dedicated setting',
    (name) => {
      for (const env of [{}, { [SETTING]: '/rules.json' }]) {
        expect(() => resolveDataFile(name, SETTING, { env, cwd: tmp })).toThrow(TypeError)
      }
    },
  )

  it('never creates, reads, or inspects the data file', () => {
    const byDefault = path.join(tmp, 'missing', NAME)
    const bySetting = path.join(tmp, 'other', 'rules.json')
    accessedPaths.length = 0
    mkdirCalls.length = 0

    expect(resolve({ KHIPU_DB_PATH: path.join(tmp, 'missing', 'archive.db') })).toBe(byDefault)
    expect(resolve({ [SETTING]: bySetting })).toBe(bySetting)

    expect(accessedPaths).not.toContain(byDefault)
    expect(accessedPaths).not.toContain(bySetting)
    expect(mkdirCalls).toEqual([])
    expect(fs.readdirSync(tmp)).toEqual([])
  })

  it('returns an invalid data file location without judging it', () => {
    expect(resolve({ [SETTING]: tmp })).toBe(tmp)
  })
})

describe('KNOWN_DATA_FILES', () => {
  it('lists the four data files with their setting and owner, and not the account registry', () => {
    expect(KNOWN_DATA_FILES).toEqual([
      { name: 'khipu.triage.json', envVar: 'KHIPU_TRIAGE_CONFIG', owner: 'triage-agent' },
      { name: 'khipu.notify.json', envVar: 'KHIPU_NOTIFY_CONFIG', owner: 'notifier' },
      { name: 'khipu.actions.json', envVar: 'KHIPU_ACTIONS_CONFIG', owner: 'action-runner' },
      { name: 'khipu.plugins.json', envVar: 'KHIPU_PLUGINS_CONFIG', owner: 'plugin-system' },
    ])
  })
})
