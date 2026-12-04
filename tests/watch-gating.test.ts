import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { PLATFORMS } from '../src/sync-all'

// The daemon is spawned from a throwaway copy of the project, in a temporary
// working directory, with a minimal env and a temporary archive: no real .env,
// account registry, archive, or credential is reachable.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const NO_ADAPTERS = 'Watch daemon started with no active adapters.'
const START_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 5_000
const TEST_TIMEOUT_MS = START_TIMEOUT_MS + 15_000

let tmp: string
let project: string
let runDir: string
let daemon: ChildProcess | null = null

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-gating-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  for (const dir of [project, runDir]) fs.mkdirSync(dir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  // These platforms have a registry account without any credential. A daemon
  // that wrongly starts one must not reach a desktop app or a real session.
  stubAdapter('imessage', 'createIMessageAdapter')
  stubAdapter('whatsapp', 'createWhatsAppAdapter')
  stubAdapter('zalo', 'createZaloAdapter')
})

afterEach(async () => {
  if (daemon !== null && daemon.exitCode === null && daemon.signalCode === null) {
    const gone = new Promise((resolve) => daemon?.once('exit', resolve))
    daemon.kill('SIGKILL')
    await gone
  }
  daemon = null
  fs.rmSync(tmp, { recursive: true, force: true })
})

function stubAdapter(platform: string, factory: string): void {
  fs.writeFileSync(
    path.join(project, 'src', 'platforms', platform, 'sync.ts'),
    `export function ${factory}(account: string) {
  return { platform: '${platform}', account, runBackfill: async () => {}, startListener() {} }
}\n`,
  )
}

interface Daemon {
  readonly child: ChildProcess
  readonly stdout: () => string
  readonly stderr: () => string
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

/** One node process (no tsx wrapper), so signals reach the daemon itself. */
function startDaemon(args: readonly string[] = [], env: NodeJS.ProcessEnv = {}): Daemon {
  const child = spawn(process.execPath, ['--import', TSX_LOADER, path.join(project, 'src', 'watch.ts'), ...args], {
    cwd: runDir,
    env: {
      PATH: process.env['PATH'],
      HOME: tmp,
      KHIPU_DEPLOYMENT: 'server',
      KHIPU_DB_PATH: path.join(tmp, 'data', 'archive.db'),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  daemon = child
  let out = ''
  let err = ''
  child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString() })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  return { child, stdout: () => out, stderr: () => err, exit }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitForOutput(run: Daemon, text: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (!run.stdout().includes(text)) {
    if (run.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`daemon never printed "${text}":\n${run.stdout()}\n${run.stderr()}`)
    }
    await delay(50)
  }
}

const unsupported = (platform: string, requirement: string) =>
  `[${platform}] skipped: requires ${requirement} (host: ${process.platform}, deployment: server)`
const notConfigured = (platform: string) => `[${platform}] skipped: not configured (missing credentials)`

const EXPECTED_SKIPS: Record<(typeof PLATFORMS)[number], string> = {
  telegram: notConfigured('telegram'),
  discord: notConfigured('discord'),
  slack: notConfigured('slack'),
  email: notConfigured('email'),
  imessage: unsupported('imessage', 'macos'),
  whatsapp: unsupported('whatsapp', 'local-session'),
  signal: unsupported('signal', 'local-session'),
  facebook: unsupported('facebook', 'local-session'),
  zalo: unsupported('zalo', 'local-session'),
}

describe('sync daemon on a server host with nothing to poll', () => {
  it('logs one skip line per platform, stays up, and exits 0 on a stop signal (4.2, 4.3, 5.2)', async () => {
    const run = startDaemon()
    await waitForOutput(run, NO_ADAPTERS)
    await delay(2_000)

    expect(run.child.exitCode).toBeNull()
    expect(run.child.signalCode).toBeNull()
    const lines = run.stdout().split('\n')
    expect(lines.filter((line) => line.includes('skipped:')))
      .toEqual(PLATFORMS.map((platform) => EXPECTED_SKIPS[platform]))
    expect(run.stdout()).not.toContain('polling every')

    run.child.kill('SIGTERM')
    const result = await Promise.race([run.exit, delay(STOP_TIMEOUT_MS).then(() => 'still running' as const)])

    expect(result).toEqual({ code: 0, signal: null })
    expect(run.stdout()).toContain('Watch daemon stopped.')
  }, TEST_TIMEOUT_MS)

  it('warns once that the archive is stored unencrypted (6.5)', async () => {
    const run = startDaemon(['--once'])

    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.stderr().split('\n').filter((line) => line.includes('warning:')))
      .toEqual(['[sync] warning: archive stored unencrypted (DB_KEY is not set)'])
  }, TEST_TIMEOUT_MS)

  it('still exits 0 after a single pass', async () => {
    const run = startDaemon(['--once'])

    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.stdout()).toContain('Watch daemon: single-pass complete.')
  }, TEST_TIMEOUT_MS)

  it('refuses an unknown deployment profile on one line and exits 1', async () => {
    const run = startDaemon(['--once'], { KHIPU_DEPLOYMENT: 'cloud' })

    expect(await run.exit).toEqual({ code: 1, signal: null })
    expect(run.stderr().trim()).toBe('KHIPU_DEPLOYMENT "cloud" is not recognized; use "local" or "server"')
  }, TEST_TIMEOUT_MS)
})
