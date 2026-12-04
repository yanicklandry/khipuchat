import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Every script is spawned from a throwaway copy of the project in which syncing
// an adapter and importing Zalo history only leave a marker file. No spawn can
// reach a platform, a desktop app, real credentials, or the real archive, even
// when the host check under test is missing.

const ROOT = path.join(__dirname, '..')
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = TIMEOUT_MS + 5_000
const ZALO_HISTORY = 'platforms/zalo/history/cli.ts'

let tmp: string
let project: string
let runDir: string
let archive: string // in a directory that does not exist yet
let reached: string // written by the stubs: platform work started

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-gate-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  archive = path.join(tmp, 'data', 'archive.db')
  reached = path.join(tmp, 'reached')
  for (const dir of [project, runDir]) fs.mkdirSync(dir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  stubPlatformWork()
})

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

function stubPlatformWork(): void {
  const mark = `require('fs').writeFileSync(${JSON.stringify(reached)}, '')`
  const stub = (file: string, lines: string[]) =>
    fs.writeFileSync(path.join(project, 'src', file), `${lines.join('\n')}\n`)
  stub('sync-runner.ts', [
    'export function parseSyncArgs() { return { force: false } }',
    "export function parseAccountArg(argv: string[]) { return argv.includes('--account') ? 'default' : null }",
    `export async function runPlatformSync() { ${mark} }`,
    `export async function runSyncEntrypoint() { ${mark}; return [] }`,
    `export async function runAllAccountsSync() { ${mark}; return [] }`,
  ])
  stub('platforms/zalo/history/importer.ts', [
    'export async function runImport() {',
    `  ${mark}`,
    '  return { ok: true, value: { conversations: 0, added: 0, alreadyPresent: 0, skipped: 0, failed: [] } }',
    '}',
  ])
}

function run(script: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [TSX_BIN, path.join(project, 'src', script), ...args], {
    cwd: runDir,
    env: {
      PATH: process.env['PATH'], HOME: tmp, OLLAMA_HOST: 'http://127.0.0.1:1',
      KHIPU_DB_PATH: archive, ...env,
    },
    input: '',
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  })
}

const SERVER = { KHIPU_DEPLOYMENT: 'server' }

const refusalFor = (platform: string, requirement: string): string =>
  `khipu sync ${platform}: ${platform} requires ${requirement}, which this host does not provide (deployment: server)`

function expectUntouched(result: ReturnType<typeof run>): void {
  expect(result.status).toBe(1)
  expect(result.stderr).not.toMatch(/\n\s+at /)
  expect(fs.existsSync(reached)).toBe(false)
  expect(fs.existsSync(path.dirname(archive))).toBe(false)
  expect(fs.existsSync(path.join(project, 'khipuchat.db'))).toBe(false)
  expect(fs.existsSync(path.join(runDir, 'khipuchat.db'))).toBe(false)
}

const sync = (platform: string): string => `platforms/${platform}/sync.ts`

describe('one-shot platform syncs on a server host (5.6)', () => {
  it.each([
    ['imessage', 'macos'],
    ['whatsapp', 'local-session'],
    ['zalo', 'local-session'],
    ['facebook', 'local-session'],
    ['signal', 'local-session'], // Beeper backend, the default
  ])('%s refuses, naming %s, before the archive is opened', (platform, requirement) => {
    const result = run(sync(platform), [], SERVER)

    expect(result.stderr).toContain(refusalFor(platform, requirement))
    expectUntouched(result)
  }, TEST_TIMEOUT_MS)

  it.each([
    ['telegram', {}],
    ['discord', {}],
    ['slack', {}],
    ['email', {}],
    ['signal', { SIGNAL_BACKEND: 'cli' }],
  ])('%s needing only the network still syncs (%o)', (platform, env) => {
    // With --account the Telegram script skips its login wizard and listener.
    const result = run(sync(platform), ['--account', 'default'], { ...SERVER, ...env })

    expect(result.status).toBe(0)
    expect(fs.existsSync(reached)).toBe(true)
    expect(fs.existsSync(archive)).toBe(true)
  }, TEST_TIMEOUT_MS)

  it.each([['whatsapp'], ['whatsapp@default']])('khipu sync %s refuses too', (target) => {
    const result = run('khipu.ts', ['sync', target], SERVER)

    expect(result.stderr).toContain(refusalFor('whatsapp', 'local-session'))
    expectUntouched(result)
  }, TEST_TIMEOUT_MS)

  // Discord covers the common shape, Slack and Telegram the ones loading .env.
  it.each([['discord'], ['slack'], ['telegram'], ['email'], ['imessage']])(
    '%s reports an unknown deployment profile on one line',
    (platform) => {
      const result = run(sync(platform), ['--account', 'default'], { KHIPU_DEPLOYMENT: 'sever' })

      expect(result.stderr.trim()).toBe('KHIPU_DEPLOYMENT "sever" is not recognized; use "local" or "server"')
      expectUntouched(result)
    }, TEST_TIMEOUT_MS)
})

describe('Zalo history import on a server host (5.9)', () => {
  it('refuses, naming the platform and requirement, without creating the archive', () => {
    const result = run(ZALO_HISTORY, [], SERVER)

    expect(result.stderr.trim()).toBe(refusalFor('zalo', 'local-session'))
    expect(result.stdout).toBe('')
    expectUntouched(result)
  }, TEST_TIMEOUT_MS)

  it('leaves an existing archive unmodified', () => {
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, 'existing archive bytes')

    const result = run(ZALO_HISTORY, [], SERVER)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(refusalFor('zalo', 'local-session'))
    expect(fs.readFileSync(archive, 'utf8')).toBe('existing archive bytes')
    expect(fs.readdirSync(path.dirname(archive))).toEqual(['archive.db'])
  }, TEST_TIMEOUT_MS)

  it('reports an unknown deployment profile on one line', () => {
    const result = run(ZALO_HISTORY, [], { KHIPU_DEPLOYMENT: 'sever' })

    expect(result.stderr.trim()).toBe('KHIPU_DEPLOYMENT "sever" is not recognized; use "local" or "server"')
    expectUntouched(result)
  }, TEST_TIMEOUT_MS)
})
