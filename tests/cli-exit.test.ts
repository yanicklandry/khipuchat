import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

// How one-shot commands end once they used the embedding model. With an onnxruntime session
// loaded, process.exit() aborts the process ("libc++abi: ... mutex lock failed", SIGABRT), so
// these commands must end their event loop instead (src/cli-exit.ts). Each case runs the real
// entry point in a child process on a temporary archive and HOME; the real model is shared
// read-only from the owner's cache, and the cases that need it skip when it is absent.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const MODEL = path.join('Xenova', 'all-MiniLM-L6-v2')
const REAL_MODEL_CACHE = path.join(os.homedir(), '.cache', 'khipuchat', 'models')
const HAS_MODEL = fs.existsSync(path.join(REAL_MODEL_CACHE, MODEL, 'onnx', 'model.onnx'))
const RUN_TIMEOUT_MS = 60_000
const TEST_TIMEOUT_MS = 3 * RUN_TIMEOUT_MS
const EXIT_MARKER = 'TEST: process.exit called'

interface RunResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

let runDir: PluginRunDir | null = null
const servers: http.Server[] = []

afterEach(async () => {
  runDir?.cleanup()
  runDir = null
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))))
})

/** A run directory with the echo-test plugin and, when `realModel`, the real model cache. */
function setup(): PluginRunDir {
  runDir = createPluginRunDir({ plugins: ['echo'], env: { ECHO_TEST_CONFIGURED: '1' } })
  const cache = path.join(runDir.dir, '.cache', 'khipuchat')
  fs.mkdirSync(cache, { recursive: true })
  fs.symlinkSync(REAL_MODEL_CACHE, path.join(cache, 'models'))
  // Reports every process.exit() call on fd 2, synchronously, before the exit runs.
  fs.writeFileSync(path.join(runDir.dir, 'exit-probe.mjs'), `import { writeSync } from 'node:fs'
const exit = process.exit.bind(process)
process.exit = (code) => { writeSync(2, '${EXIT_MARKER} ' + code + '\\n'); return exit(code) }
`)
  return runDir
}

/** Runs `script` under tsx in the run directory. `realModel` drops the embedding mock. */
function run(r: PluginRunDir, script: string, args: readonly string[], options: { realModel?: boolean; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<RunResult> {
  const env: NodeJS.ProcessEnv = { ...r.env, ...options.env }
  if (options.realModel === true) delete env['KHIPUCHAT_EMBED_MOCK']
  const probe = pathToFileURL(path.join(r.dir, 'exit-probe.mjs')).href
  const child = spawn(process.execPath, ['--import', TSX_LOADER, '--import', probe, script, ...args], {
    cwd: options.cwd ?? r.dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${path.basename(script)} still running after ${RUN_TIMEOUT_MS} ms:\n${stdout}\n${stderr}`))
    }, RUN_TIMEOUT_MS)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

const SRC = (...parts: string[]) => path.join(ROOT, 'src', ...parts)

/** The echo-test plugin writes its three messages; the mock embedder indexes them when `index`. */
async function seedArchive(r: PluginRunDir, options: { index: boolean }): Promise<void> {
  const synced = await run(r, SRC('plugins', 'sync-entry.ts'), ['echo-test'])
  expect(synced.code, synced.stderr).toBe(0)
  if (!options.index) return
  const indexed = await run(r, SRC('cli.ts'), ['index'])
  expect(indexed.code, indexed.stderr).toBe(0)
}

function expectCleanExit(result: RunResult, code = 0): void {
  expect({ code: result.code, signal: result.signal }, result.stderr).toEqual({ code, signal: null })
  expect(result.stderr).not.toContain('mutex lock failed')
  expect(result.stderr).not.toContain(EXIT_MARKER)
  expect(result.stderr).not.toContain('forcing exit')
}

describe.skipIf(!HAS_MODEL)('one-shot commands that used the embedding model end without the onnxruntime abort', () => {
  it('khipu sync <plugin> --force (src/plugins/sync-entry.ts)', async () => {
    const r = setup()
    const result = await run(r, SRC('plugins', 'sync-entry.ts'), ['echo-test', '--force'], { realModel: true })
    expectCleanExit(result)
    expect(result.stdout).toContain('Done. Indexed 3 messages')
  }, TEST_TIMEOUT_MS)

  it('khipu index through the query CLI (src/cli.ts index)', async () => {
    const r = setup()
    await seedArchive(r, { index: false })
    const result = await run(r, SRC('cli.ts'), ['index'], { realModel: true })
    expectCleanExit(result)
    expect(result.stdout).toContain('Done. Indexed 3 messages')
  }, TEST_TIMEOUT_MS)

  it('khipu index (src/index-embeddings.ts)', async () => {
    const r = setup()
    await seedArchive(r, { index: false })
    const result = await run(r, SRC('index-embeddings.ts'), [], { realModel: true })
    expectCleanExit(result)
    expect(result.stdout).toContain('Done. Indexed 3 messages')
  }, TEST_TIMEOUT_MS)

  it('khipu semantic-search (src/cli.ts)', async () => {
    const r = setup()
    await seedArchive(r, { index: true })
    const result = await run(r, SRC('cli.ts'), ['semantic-search', 'marmalade'], { realModel: true })
    expectCleanExit(result)
    expect(result.stdout).toContain('echo reply marmalade')
  }, TEST_TIMEOUT_MS)

  it('khipu ask, when the model calls a semantic search tool (src/ask.ts)', async () => {
    const r = setup()
    await seedArchive(r, { index: true })
    const ollama = await fakeOllama([
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'semantic_search_messages', arguments: { query: 'marmalade' } } }] },
      { role: 'assistant', content: 'TEST ANSWER: marmalade found' },
    ])
    const result = await run(r, SRC('ask.ts'), ['what about marmalade?'], {
      realModel: true,
      env: { KHIPU_LLM_PROVIDER: 'ollama', OLLAMA_HOST: ollama.url, OLLAMA_MODEL: 'test-model' },
    })
    expectCleanExit(result)
    expect(result.stdout).toContain('TEST ANSWER: marmalade found')
    expect(ollama.requests()).toBe(2)
  }, TEST_TIMEOUT_MS)

  it('khipu sync discord --force (a built-in platform entry point, src/platforms/discord/sync.ts)', async () => {
    const r = setup()
    const project = sandboxWithStubDiscord(r)
    const result = await run(r, path.join(project, 'src', 'platforms', 'discord', 'sync.ts'), ['--force'], {
      realModel: true,
      env: { DISCORD_TOKEN: 'stub' },
    })
    expectCleanExit(result)
    expect(result.stdout).toContain('[discord] Sync complete: 1 channels, 1 messages imported.')
    expect(result.stdout).toContain('Done. Indexed 1 messages')
  }, TEST_TIMEOUT_MS)
})

describe('output to a slow reader', () => {
  it('is written whole before the command ends, the forced exit never cuts it short', async () => {
    const r = setup()
    // 2 MB of results through runCli, as `khipu search ... | less` with a reader that waits.
    const script = path.join(r.dir, 'big-output.ts')
    fs.writeFileSync(script, `import { runCli } from ${JSON.stringify(SRC('cli-exit'))}
void runCli(async () => { for (let i = 0; i < 20_000; i++) console.log('result line '.padEnd(99, 'x')); return 0 })
`)
    const probe = pathToFileURL(path.join(r.dir, 'exit-probe.mjs')).href
    const child = spawn(process.execPath, ['--import', TSX_LOADER, '--import', probe, script], { cwd: r.dir, env: r.env, stdio: ['ignore', 'pipe', 'pipe'] })
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.on('close', (c, s) => resolve([c, s])))
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.stdout.pause()
    await new Promise((resolve) => setTimeout(resolve, 2_500)) // longer than the 1 s forced-exit grace
    let bytes = 0
    child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length })
    child.stdout.resume()
    const [code, signal] = await closed
    expect({ code, signal }, stderr).toEqual({ code: 0, signal: null })
    expect(bytes).toBe(2_000_000)
    expect(stderr).not.toContain('forcing exit')
    expect(stderr).not.toContain(EXIT_MARKER)
  }, TEST_TIMEOUT_MS)
})

describe('a built-in platform entry point with a missing credential', () => {
  it('exits 1 with the one-line message, not a stack trace (src/platforms/discord/sync.ts)', async () => {
    const r = setup()
    const result = await run(r, SRC('platforms', 'discord', 'sync.ts'), [], { env: { DISCORD_TOKEN: '' } })
    expect({ code: result.code, signal: result.signal }, result.stderr).toEqual({ code: 1, signal: null })
    expect(result.stderr).toContain('[discord] DISCORD_TOKEN is not set. Export it and re-run.')
    expect(result.stderr).not.toMatch(/\n\s+at /)
    expect(result.stderr).not.toContain(EXIT_MARKER)
  }, TEST_TIMEOUT_MS)
})

// ── Stubs ────────────────────────────────────────────────────────────────────

/** A throwaway copy of src/ whose Discord client serves one DM with one message, offline. */
function sandboxWithStubDiscord(r: PluginRunDir): string {
  const project = path.join(r.dir, 'project')
  fs.mkdirSync(project)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  const client = path.join(project, 'src', 'platforms', 'discord', 'client.ts')
  const original = fs.readFileSync(client, 'utf8')
  const start = original.indexOf('export function createDiscordClient')
  fs.writeFileSync(client, `${original.slice(0, start)}export function createDiscordClient(_token: string): DiscordClient {
  return {
    getGuilds: async () => [],
    getGuildChannels: async () => [],
    getDirectMessageChannels: async () => [{ id: 'dm-1', type: 1, name: null, recipients: [{ id: 'u1', username: 'stub friend' }] }],
    getMessages: async (_channelId, before) => before !== undefined ? [] : [
      { id: 'm-1', content: 'stub hello about marmalade', author: { id: 'u1', username: 'stub friend' }, timestamp: '2026-01-01T00:00:00.000Z', type: 0 },
    ],
  }
}
`)
  return project
}

/** An Ollama /api/chat endpoint on 127.0.0.1 that answers with `replies` in order. */
async function fakeOllama(replies: readonly object[]): Promise<{ url: string; requests: () => number }> {
  let count = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk: Buffer) => { body += chunk.toString() })
    req.on('end', () => {
      const message = replies[Math.min(count, replies.length - 1)]
      count++
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ model: 'test-model', created_at: new Date().toISOString(), message, done: true, done_reason: 'stop' }))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { url: `http://127.0.0.1:${port}`, requests: () => count }
}
