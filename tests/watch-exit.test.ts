import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import * as zlib from 'zlib'

// How the sync daemon ends on SIGTERM: it ends its event loop instead of calling
// process.exit(), and forces the exit only when something still holds the loop
// (src/daemon-exit.ts). onnxruntime-node 1.21 aborted on any process.exit() once a session
// existed (SIGABRT, "libc++abi: ... mutex lock failed"); 1.30 does not, and the forced exit
// after the model ran checks that it stays so. Same sandbox as watch-gating.test.ts: a throwaway
// copy of the project, a temporary HOME, working directory and archive, a minimal env, and a
// stubbed Telegram adapter, so no real platform, account or archive is reachable.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const MODEL = path.join('Xenova', 'all-MiniLM-L6-v2')
const REAL_MODEL_CACHE = path.join(os.homedir(), '.cache', 'khipuchat', 'models')
const HAS_MODEL = fs.existsSync(path.join(REAL_MODEL_CACHE, MODEL, 'onnx', 'model.onnx'))
// Tesseract's English data, as `khipu` keeps it in the project folder; a worktree looks in its main checkout too.
const OCR_DATA = [ROOT, path.resolve(ROOT, '..', '..', '..')]
  .map((dir) => path.join(dir, 'eng.traineddata'))
  .find((file) => fs.existsSync(file))
/** A blank 64x64 grayscale PNG, base64: enough for Tesseract to run a recognition. */
function blankPng(size = 64): string {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (buf: Buffer) => {
    let c = 0xffffffff
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(body.length + 8)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), body.length + 4)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8 // bit depth; colour type 0 (grayscale) and the rest stay 0
  const rows = Buffer.alloc(size * (size + 1), 0xff)
  for (let y = 0; y < size; y++) rows[y * (size + 1)] = 0 // filter byte
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}
const START_TIMEOUT_MS = 30_000
const STOP_TIMEOUT_MS = 10_000
const TEST_TIMEOUT_MS = START_TIMEOUT_MS + STOP_TIMEOUT_MS + 10_000
const EXIT_MARKER = 'TEST: process.exit called'
const CYCLE_DONE = '[telegram/default] up to date'

let tmp: string
let project: string
let runDir: string
let daemon: ChildProcess | null = null

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-exit-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  for (const dir of [project, runDir]) fs.mkdirSync(dir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  // Reports every process.exit() call on fd 2, synchronously, before the exit runs.
  fs.writeFileSync(path.join(tmp, 'exit-probe.mjs'), `import { writeSync } from 'node:fs'
const exit = process.exit.bind(process)
process.exit = (code) => { writeSync(2, '${EXIT_MARKER} ' + code + '\\n'); return exit(code) }
`)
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

/** The Telegram adapter becomes `cycle`: one stubbed backfill, no network, no session. */
function stubTelegram(cycle: string): void {
  fs.writeFileSync(
    path.join(project, 'src', 'platforms', 'telegram', 'sync.ts'),
    `export function createTelegramAdapter(account: string) {
  return { platform: 'telegram', account, async runBackfill() { ${cycle} }, startListener() {} }
}\n`,
  )
}

/** Shares the real embedding model read-only, so the stubbed cycle loads onnxruntime offline. */
function shareModelCache(): void {
  const cache = path.join(tmp, '.cache', 'khipuchat')
  fs.mkdirSync(cache, { recursive: true })
  fs.symlinkSync(REAL_MODEL_CACHE, path.join(cache, 'models'))
}

interface Daemon {
  readonly child: ChildProcess
  readonly stdout: () => string
  readonly stderr: () => string
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

/** Copies the Tesseract data into a temporary OCR cache, so the OCR worker starts offline. */
function shareOcrData(): string {
  const cache = path.join(tmp, 'ocr-cache')
  fs.mkdirSync(cache)
  fs.copyFileSync(OCR_DATA as string, path.join(cache, 'eng.traineddata'))
  return cache
}

function startDaemon(args: readonly string[] = [], env: NodeJS.ProcessEnv = {}): Daemon {
  const probe = pathToFileURL(path.join(tmp, 'exit-probe.mjs')).href
  const child = spawn(process.execPath, ['--import', TSX_LOADER, '--import', probe, path.join(project, 'src', 'watch.ts'), ...args], {
    cwd: runDir,
    env: {
      PATH: process.env['PATH'],
      HOME: tmp,
      KHIPU_DEPLOYMENT: 'server',
      KHIPU_DB_PATH: path.join(tmp, 'data', 'archive.db'),
      TELEGRAM_API_ID: '1',
      TELEGRAM_API_HASH: 'stub',
      TELEGRAM_PHONE_NUMBER: '+10000000000',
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
    if (run.child.exitCode !== null || run.child.signalCode !== null || Date.now() > deadline) {
      throw new Error(`daemon never printed "${text}":\n${run.stdout()}\n${run.stderr()}`)
    }
    await delay(50)
  }
}

async function stop(run: Daemon): Promise<{ code: number | null; signal: NodeJS.Signals | null } | 'still running'> {
  run.child.kill('SIGTERM')
  return Promise.race([run.exit, delay(STOP_TIMEOUT_MS).then(() => 'still running' as const)])
}

describe('sync daemon exit on SIGTERM', () => {
  it('ends its event loop instead of calling process.exit()', async () => {
    stubTelegram('')
    const run = startDaemon()
    await waitForOutput(run, CYCLE_DONE)

    expect(await stop(run)).toEqual({ code: 0, signal: null })
    expect(run.stdout()).toContain('Watch daemon stopped.')
    expect(run.stderr()).not.toContain(EXIT_MARKER)
    expect(run.stderr()).not.toContain('forcing exit')
  }, TEST_TIMEOUT_MS)

  it('ends a --once run the same way', async () => {
    stubTelegram('')
    const run = startDaemon(['--once'])

    expect(await run.exit).toEqual({ code: 0, signal: null })
    expect(run.stdout()).toContain('Watch daemon: single-pass complete.')
    expect(run.stderr()).not.toContain(EXIT_MARKER)
  }, TEST_TIMEOUT_MS)

  it('forces the exit, with code 0, when a cycle never ends', async () => {
    // A cycle that never settles and holds the event loop (a ref'd timer, like a stuck socket).
    stubTelegram(`console.log('${CYCLE_DONE}'); await new Promise(() => { setInterval(() => undefined, 1_000) })`)
    const run = startDaemon()
    await waitForOutput(run, CYCLE_DONE)

    // 15 s cycle drain, then the forced exit.
    const result = await Promise.race([(run.child.kill('SIGTERM'), run.exit), delay(30_000).then(() => 'still running' as const)])
    expect(result).toEqual({ code: 0, signal: null })
    expect(run.stderr()).toContain('forcing exit')
    expect(run.stderr()).toContain(`${EXIT_MARKER} 0`)
  }, 60_000)

  it.skipIf(!HAS_MODEL)('forces the exit through process.exit(), code 0 and no abort, after a cycle used the embedding model', async () => {
    // onnxruntime-node 1.21 killed this exit with SIGABRT ("mutex lock failed"); 1.30 does not.
    shareModelCache()
    stubTelegram(`const { embed } = await import('../../embeddings'); await embed(['hello'])
    console.log('${CYCLE_DONE}'); await new Promise(() => { setInterval(() => undefined, 1_000) })`)
    const run = startDaemon()
    await waitForOutput(run, CYCLE_DONE)

    // 15 s cycle drain, then the forced exit.
    const result = await Promise.race([(run.child.kill('SIGTERM'), run.exit), delay(30_000).then(() => 'still running' as const)])
    expect(result).toEqual({ code: 0, signal: null })
    expect(run.stderr()).toContain('forcing exit')
    expect(run.stderr()).toContain(`${EXIT_MARKER} 0`)
    expect(run.stderr()).not.toContain('mutex lock failed')
  }, 60_000)

  it.skipIf(!HAS_MODEL)('exits 0 without the onnxruntime abort after a cycle used the embedding model', async () => {
    shareModelCache()
    stubTelegram(`const { embed } = await import('../../embeddings'); await embed(['hello'])`)
    const run = startDaemon()
    await waitForOutput(run, CYCLE_DONE)

    expect(await stop(run)).toEqual({ code: 0, signal: null })
    expect(run.stderr()).not.toContain('mutex lock failed')
  }, TEST_TIMEOUT_MS)

  it.skipIf(OCR_DATA === undefined)('stops the OCR worker thread, which would otherwise hold the process', async () => {
    const cache = shareOcrData()
    // Starts the OCR worker (a worker thread) as an image sync does, on a blank PNG.
    stubTelegram(`const { extractText } = await import('../../ocr'); await extractText(Buffer.from('${blankPng()}', 'base64'))`)
    const run = startDaemon([], { KHIPU_OCR_CACHE_DIR: cache })
    await waitForOutput(run, CYCLE_DONE)

    expect(await stop(run)).toEqual({ code: 0, signal: null })
    expect(run.stderr()).not.toContain(EXIT_MARKER)
    expect(run.stderr()).not.toContain('forcing exit')
  }, TEST_TIMEOUT_MS)

  it.skipIf(!HAS_MODEL)('refuses a new embedding run once shutdown began, so a late cycle cannot load the model again', async () => {
    shareModelCache()
    // The cycle outlives the 15 s drain, then embeds: embed() must refuse, not load a session.
    // Its wait starts at SIGTERM, as the drain does, and the import comes before it, so the
    // refusal lands after the drain and before the forced exit (1 s grace) on a busy machine too.
    stubTelegram(`const { embed } = await import('../../embeddings')
    const stopping = new Promise((r) => process.once('SIGTERM', r))
    console.log('${CYCLE_DONE}'); await stopping; await new Promise((r) => setTimeout(r, 15_500))
    try { await embed(['late']); console.log('TEST: late embed ran') } catch (err) { console.log('TEST: late embed refused: ' + (err as Error).name) }`)
    const run = startDaemon()
    await waitForOutput(run, CYCLE_DONE)

    run.child.kill('SIGTERM')
    const result = await Promise.race([run.exit, delay(30_000).then(() => 'still running' as const)])
    expect(result).toEqual({ code: 0, signal: null })
    expect(run.stdout()).toContain('TEST: late embed refused: EmbeddingsClosedError')
    expect(run.stderr()).not.toContain('mutex lock failed')
  }, 60_000)
})
