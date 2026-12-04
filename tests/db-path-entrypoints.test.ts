import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Every entrypoint here is spawned from a throwaway copy of the project, so the
// project root, its .env, and the default archive are all temporary files. The
// real project .env, account registry, and archive are never reachable.

const ROOT = path.join(__dirname, '..')
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const TIMEOUT_MS = 20_000

let tmp: string
let project: string
let runDir: string
let occupied: string // an existing directory, never a valid archive location

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-entry-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  occupied = path.join(tmp, 'occupied')
  for (const dir of [project, runDir, occupied]) fs.mkdirSync(dir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** The daemon would otherwise start real platform syncs: give it a registry with no accounts. */
function removeAllAccounts(): void {
  fs.writeFileSync(
    path.join(project, 'src', 'account-registry.ts'),
    'export function loadRegistry() { return { listAccounts: () => [], credentialsFor: () => ({}) } }\n',
  )
}

function run(script: string, args: readonly string[] = [], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [TSX_BIN, path.join(project, 'src', script), ...args], {
    cwd: runDir,
    env: { PATH: process.env['PATH'], HOME: tmp, OLLAMA_HOST: 'http://127.0.0.1:1', ...env },
    input: '',
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  })
}

const directoryMessage = (dir: string): string =>
  `KHIPU_DB_PATH "${dir}" is a directory; set it to a file path such as ${path.join(dir, 'khipuchat.db')}`

function expectDirectoryRefusal(result: ReturnType<typeof run>, dir: string): void {
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(directoryMessage(dir))
  expect(result.stderr).not.toMatch(/DbPathError|\n\s+at /)
  expect(fs.readdirSync(dir)).toEqual([])
}

describe('entrypoints with the archive setting pointing at a directory (2.3)', () => {
  it.each([
    ['sync daemon', 'watch.ts', ['--once']],
    ['web UI', 'web/server.ts', []],
    ['MCP server (stdio)', 'mcp.ts', []],
    ['MCP server (http)', 'mcp.ts', ['--http']],
    ['CLI queries', 'cli.ts', ['list-chats']],
    ['ask', 'ask.ts', ['anything new?']],
    ['list', 'khipu-list.ts', ['chats']],
    ['sync status listing', 'khipu-sync-status.ts', []],
    ['index rebuild', 'index-embeddings.ts', []],
  ])('%s prints the resolver message and exits 1', (_name, script, args) => {
    removeAllAccounts()
    expectDirectoryRefusal(run(script, args, { KHIPU_DB_PATH: occupied }), occupied)
  }, TIMEOUT_MS + 5_000)
})

describe('entrypoints open the resolved archive (2.1, 2.2)', () => {
  const writers: [string, string, string[]][] = [
    ['sync daemon', 'watch.ts', ['--once']],
    ['MCP server (stdio)', 'mcp.ts', []],
    ['CLI queries', 'cli.ts', ['list-chats']],
    ['list', 'khipu-list.ts', ['chats']],
    ['index rebuild', 'index-embeddings.ts', []],
  ]

  it.each(writers)('%s uses the setting, creating its directory', (_name, script, args) => {
    removeAllAccounts()
    const target = path.join(tmp, 'data', 'archive.db')

    const result = run(script, args, { KHIPU_DB_PATH: target })

    expect(result.status).toBe(0)
    expect(fs.existsSync(target)).toBe(true)
    expect(fs.existsSync(path.join(runDir, 'khipuchat.db'))).toBe(false)
    expect(fs.existsSync(path.join(project, 'khipuchat.db'))).toBe(false)
  }, TIMEOUT_MS + 5_000)

  it.each(writers)('%s without a setting uses the project root, not the run directory', (_name, script, args) => {
    removeAllAccounts()

    const result = run(script, args)

    expect(result.status).toBe(0)
    expect(fs.existsSync(path.join(project, 'khipuchat.db'))).toBe(true)
    expect(fs.existsSync(path.join(runDir, 'khipuchat.db'))).toBe(false)
  }, TIMEOUT_MS + 5_000)
})

describe('index rebuild --db (2.5)', () => {
  it('takes precedence over the setting', () => {
    const result = run('index-embeddings.ts', ['--db', 'chosen.db'], { KHIPU_DB_PATH: occupied })

    expect(result.status).toBe(0)
    expect(fs.existsSync(path.join(runDir, 'chosen.db'))).toBe(true)
    expect(fs.readdirSync(occupied)).toEqual([])
  }, TIMEOUT_MS + 5_000)

  it('still requires a path argument', () => {
    const result = run('index-embeddings.ts', ['--db'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--db requires a path argument')
    expect(fs.existsSync(path.join(project, 'khipuchat.db'))).toBe(false)
  }, TIMEOUT_MS + 5_000)
})

describe('sync status listing with a missing archive (2.6)', () => {
  it('reports its result and leaves the file system unchanged', () => {
    const target = path.join(tmp, 'missing', 'deeper', 'archive.db')
    const snapshot = () => [tmp, project, runDir].map((dir) => fs.readdirSync(dir).sort())
    const before = snapshot()

    const result = run('khipu-sync-status.ts', [], { KHIPU_DB_PATH: target })

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('imessage:\n  default: never')
    expect(fs.existsSync(path.join(tmp, 'missing'))).toBe(false)
    // tsx keeps its own cache under HOME or TMPDIR; nothing else may appear.
    expect(snapshot().map((names) => names.filter((n) => !n.startsWith('tsx-') && n !== '.cache')))
      .toEqual(before)
  }, TIMEOUT_MS + 5_000)
})

describe('daemon and a .env in the run directory (2.7)', () => {
  const writeEnv = (dir: string, dbPath: string) =>
    fs.writeFileSync(path.join(dir, '.env'), `KHIPU_DB_PATH=${dbPath}\n`)

  beforeEach(removeAllAccounts)

  it('honors the project .env over the run directory .env', () => {
    const fromProject = path.join(tmp, 'from-project.db')
    const fromRunDir = path.join(tmp, 'from-run-dir.db')
    writeEnv(project, fromProject)
    writeEnv(runDir, fromRunDir)

    expect(run('watch.ts', ['--once']).status).toBe(0)
    expect(fs.existsSync(fromProject)).toBe(true)
    expect(fs.existsSync(fromRunDir)).toBe(false)
  }, TIMEOUT_MS + 5_000)

  it('lets a process value win over both files', () => {
    const fromProcess = path.join(tmp, 'from-process.db')
    writeEnv(project, path.join(tmp, 'from-project.db'))
    writeEnv(runDir, path.join(tmp, 'from-run-dir.db'))

    expect(run('watch.ts', ['--once'], { KHIPU_DB_PATH: fromProcess }).status).toBe(0)
    expect(fs.existsSync(fromProcess)).toBe(true)
    expect(fs.existsSync(path.join(tmp, 'from-project.db'))).toBe(false)
    expect(fs.existsSync(path.join(tmp, 'from-run-dir.db'))).toBe(false)
  }, TIMEOUT_MS + 5_000)
})

describe('daemon archive open failures', () => {
  it('reports any other open failure on one line and exits 1', () => {
    removeAllAccounts()
    const notADatabase = path.join(tmp, 'not-a-database.db')
    fs.writeFileSync(notADatabase, 'plain text, not an archive\n'.repeat(200))

    const result = run('watch.ts', ['--once'], { KHIPU_DB_PATH: notADatabase })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cannot open the archive: ')
    expect(result.stderr).not.toMatch(/\n\s+at /)
  }, TIMEOUT_MS + 5_000)
})
