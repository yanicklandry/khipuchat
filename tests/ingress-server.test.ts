import { spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import { createServer, type AddressInfo, type Server } from 'net'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { INGRESS_MODULES } from '../src/ingress/modules'

// The ingress is spawned from a throwaway copy of the project, in a temporary
// working directory, with a temporary HOME, a minimal env, a temporary archive,
// a free loopback port, and throwaway tokens.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const TOKEN = 'throwaway-master-token-0123456789abcdef'
const KEY = 'throwaway-signing-key-0123456789abcdefg'
const START_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 5_000
const TEST_TIMEOUT_MS = START_TIMEOUT_MS + 25_000
const LISTENING = 'KhipuChat ingress listening on'
const DISABLED = 'signed links disabled'

let tmp: string
let project: string
let runDir: string
let archive: string // in a directory that does not exist yet
let port: number
let children: ChildProcess[]

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as AddressInfo
      probe.close(() => resolve(free))
    })
  })

beforeEach(async () => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-ingress-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  archive = path.join(tmp, 'data', 'archive.db')
  children = []
  for (const dir of [project, runDir]) fs.mkdirSync(dir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  port = await freePort()
})

afterEach(async () => {
  for (const child of children) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const gone = new Promise((resolve) => child.once('exit', resolve))
    child.kill('SIGKILL')
    await gone
  }
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** An entrypoint that starts the ingress with fake modules, given as source text. */
function runnerWith(modules: string): string {
  const file = path.join(project, 'runner.ts')
  fs.writeFileSync(file, `import { startIngress } from './src/ingress/server'\nstartIngress(${modules})\n`)
  return file
}

const SIGNED_MODULE = `[{ id: 'fake', capabilityPaths: { prefix: '/a', methods: ['GET'] }, mount() {} }]`

interface Ingress {
  readonly child: ChildProcess
  readonly stdout: () => string
  readonly stderr: () => string
  readonly output: () => string
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

/** One node process (no tsx wrapper), so signals reach the ingress itself. */
function start(env: NodeJS.ProcessEnv = {}, entry = path.join(project, 'src', 'ingress', 'server.ts')): Ingress {
  const child = spawn(process.execPath, ['--import', TSX_LOADER, entry], {
    cwd: runDir,
    env: {
      PATH: process.env['PATH'],
      HOME: tmp,
      KHIPU_DB_PATH: archive,
      INGRESS_PORT: String(port),
      INGRESS_TOKEN: TOKEN,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(child)
  let out = ''
  let err = ''
  child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString() })
  child.stderr?.on('data', (chunk: Buffer) => { err += chunk.toString() })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('close', (code, signal) => resolve({ code, signal }))
  })
  return { child, stdout: () => out, stderr: () => err, output: () => out + err, exit }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor(run: Ingress, text: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (!run.output().includes(text)) {
    if (run.child.exitCode !== null || Date.now() > deadline) {
      throw new Error(`ingress never printed "${text}" (exit ${run.child.exitCode}):\n${run.output()}`)
    }
    await delay(50)
  }
}

/** Waits for the listen address and the module lines that follow it. */
async function waitUntilUp(run: Ingress): Promise<void> {
  await waitFor(run, LISTENING)
  await delay(200)
}

const url = (route: string) => `http://127.0.0.1:${port}${route}`

const get = (route: string, token?: string) =>
  fetch(url(route), { headers: token ? { authorization: `Bearer ${token}` } : {} })

async function stop(run: Ingress, signal: NodeJS.Signals = 'SIGTERM', within = STOP_TIMEOUT_MS) {
  run.child.kill(signal)
  return Promise.race([run.exit, delay(within).then(() => 'still running' as const)])
}

/** A start that must fail: the exit status and the lines printed to stderr. */
async function refused(run: Ingress): Promise<string[]> {
  const result = await Promise.race([run.exit, delay(START_TIMEOUT_MS).then(() => 'still running' as const)])
  expect(result).toEqual({ code: 1, signal: null })
  expect(run.stdout()).not.toContain(LISTENING)
  return run.stderr().trim().split('\n')
}

const linesWith = (text: string, needle: string) => text.split('\n').filter((line) => line.includes(needle))

describe('module registration list', () => {
  it('lists exactly the registered feature modules (9.1, 9.6)', () => {
    expect(INGRESS_MODULES.map((m) => m.id)).toEqual(['presence', 'notify'])
  })
})

describe('ingress process lifecycle', () => {
  it('serves health on the configured port and exits 0 on SIGTERM (7.1, 7.6, 7.7, 9.6)', async () => {
    const run = start()
    await waitUntilUp(run)

    expect(run.stdout()).toContain(`${LISTENING} http://127.0.0.1:${port}`)
    expect(linesWith(run.stdout(), 'module ')).toEqual(['module presence at /v1/presence', 'module notify at /v1/notify'])
    const health = await get('/healthz')
    expect([health.status, await health.json()]).toEqual([200, { status: 'ok' }])
    expect((await get('/v1/ping')).status).toBe(401)
    expect((await get('/v1/ping', TOKEN)).status).toBe(200)
    expect(fs.existsSync(archive)).toBe(true)

    expect(await stop(run)).toEqual({ code: 0, signal: null })
    await expect(get('/healthz')).rejects.toThrow()
    expect(run.output()).not.toContain(TOKEN)
  }, TEST_TIMEOUT_MS)

  it('exits 0 on SIGINT, even when the signal arrives twice (7.7)', async () => {
    const run = start()
    await waitUntilUp(run)

    run.child.kill('SIGINT')
    expect(await stop(run, 'SIGINT')).toEqual({ code: 0, signal: null })
  }, TEST_TIMEOUT_MS)

  it('lists each mounted module with its base path (7.6)', async () => {
    const run = start({ INGRESS_SIGNING_KEY: KEY }, runnerWith(`[{ id: 'fake', mount() {} }, { id: 'other', mount() {} }]`))
    await waitUntilUp(run)

    expect(linesWith(run.stdout(), 'module ')).toEqual(['module fake at /v1/fake', 'module other at /v1/other'])
    expect(run.stdout()).not.toContain('no route modules registered')
  }, TEST_TIMEOUT_MS)

  it('gives modules the resolved env, with the path of the archive it opened (9.5)', async () => {
    const secret = path.join(tmp, 'webhook')
    fs.writeFileSync(secret, 'from-a-file\n')
    fs.writeFileSync(path.join(runDir, '.env'), `KHIPU_DB_PATH=${path.join(tmp, 'cwd-env.db')}\nFAKE_SETTING=from-dotenv\n`)
    const echo = `[{ id: 'echo', mount(router, ctx) { router.get('/env', (_q, res) => res.json({
      secret: ctx.env.NTFY_TOKEN, setting: ctx.env.FAKE_SETTING, db: ctx.env.KHIPU_DB_PATH })) } }]`
    const run = start({ NTFY_TOKEN_FILE: secret }, runnerWith(echo))
    await waitUntilUp(run)

    expect(await (await get('/v1/echo/env', TOKEN)).json())
      .toEqual({ secret: 'from-a-file', setting: 'from-dotenv', db: archive })
    // A run-directory .env does not move the archive.
    expect(fs.existsSync(path.join(tmp, 'cwd-env.db'))).toBe(false)
  }, TEST_TIMEOUT_MS)

  it('loads the token from a secret file and the database key from another (6.2 via 7.1)', async () => {
    const tokenFile = path.join(tmp, 'token')
    const keyFile = path.join(tmp, 'dbkey')
    fs.writeFileSync(tokenFile, `${TOKEN}\n`)
    fs.writeFileSync(keyFile, 'throwaway-db-key\n')
    const run = start({ INGRESS_TOKEN: '', INGRESS_TOKEN_FILE: tokenFile, DB_KEY_FILE: keyFile })
    await waitUntilUp(run)
    expect((await get('/v1/ping', TOKEN)).status).toBe(200)
    expect(await stop(run)).toEqual({ code: 0, signal: null })

    const plain = new Database(archive, { readonly: true })
    expect(() => plain.prepare('SELECT count(*) FROM messages').get()).toThrow()
    plain.close()
    expect(run.output()).not.toContain('throwaway-db-key')
  }, TEST_TIMEOUT_MS)
})

describe('startup warnings', () => {
  it('warns exactly once when a module declares capability paths and no signing key is set (15.7)', async () => {
    const two = `[
      { id: 'fake', capabilityPaths: { prefix: '/a', methods: ['GET'] }, mount() {} },
      { id: 'plain', mount() {} },
      { id: 'second', capabilityPaths: { prefix: '/b', methods: ['POST'] }, mount() {} },
    ]`
    const run = start({}, runnerWith(two))
    await waitUntilUp(run)

    expect(linesWith(run.output(), DISABLED))
      .toEqual(['[ingress] warning: signed links disabled: INGRESS_SIGNING_KEY not set (modules: fake, second)'])
  }, TEST_TIMEOUT_MS)

  it.each([
    ['a signing key is set', { INGRESS_SIGNING_KEY: KEY }, SIGNED_MODULE],
    ['no module declares capability paths', {}, `[{ id: 'plain', mount() {} }]`],
  ])('does not warn about signed links when %s (15.7)', async (_when, env, modules) => {
    const run = start(env, runnerWith(modules))
    await waitUntilUp(run)

    expect(run.output()).not.toContain(DISABLED)
  }, TEST_TIMEOUT_MS)

  it('warns once that a server archive is stored unencrypted (6.5)', async () => {
    const run = start({ KHIPU_DEPLOYMENT: 'server' })
    await waitUntilUp(run)

    expect(linesWith(run.output(), 'unencrypted'))
      .toEqual(['[ingress] warning: archive stored unencrypted (DB_KEY is not set)'])
  }, TEST_TIMEOUT_MS)
})

describe('log entries', () => {
  // NTFY_TOKEN is the start of PUSHOVER_APP_TOKEN: the longer one must not leave its tail behind.
  const SECRETS = { NTFY_TOKEN: 'throwaway-ntfy', PUSHOVER_APP_TOKEN: 'throwaway-ntfy-pushover-tail' }
  const PROPERTY_ONLY = 'value-known-only-to-the-error-object'
  const NOISY = `[{ id: 'fake', mount(router, ctx) {
    router.get('/log', (_q, res) => {
      const token = ctx.env.NTFY_TOKEN
      const failure = new Error('push failed for ' + token)
      failure.config = { auth: token, other: '${PROPERTY_ONLY}' }
      ctx.log.info('info ' + token + '\\nsecond')
      ctx.log.warn('warn ' + ctx.env.PUSHOVER_APP_TOKEN + '\\r\\nsecond\\u2028third\\u001bfourth')
      ctx.log.error('send failed', failure)
      ctx.log.error('text detail', 'with ' + ctx.env.INGRESS_TOKEN + '\\nsecond')
      ctx.log.error('object detail', { auth: token, other: '${PROPERTY_ONLY}', toString: () => token })
      ctx.log.error('bare detail', Object.create(null))
      const unreadable = new Error('unused')
      for (const key of ['stack', 'message']) {
        Object.defineProperty(unreadable, key, { get() { throw new Error(token) } })
      }
      ctx.log.error('unreadable detail', unreadable)
      ctx.log.error('proxy detail', new Proxy({}, { getPrototypeOf() { throw new Error(token) } }))
      res.json({ logged: true })
    })
    router.get('/boom', () => { throw new Error('first line\\nforged line') })
  } }]`

  it('are one line each, without secret values or error properties (6.6)', async () => {
    const run = start(SECRETS, runnerWith(NOISY))
    await waitUntilUp(run)

    expect((await get('/v1/fake/log', TOKEN)).status).toBe(200)
    expect((await get('/v1/fake/boom', TOKEN)).status).toBe(500)
    expect(await stop(run)).toEqual({ code: 0, signal: null })

    for (const secret of [TOKEN, SECRETS.NTFY_TOKEN, 'pushover-tail', PROPERTY_ONLY]) {
      expect(run.output()).not.toContain(secret)
    }
    expect(linesWith(run.stdout(), 'info ')).toEqual(['[ingress:fake] info <redacted>\\nsecond'])
    const errors = run.stderr().trimEnd().split('\n')
    expect(errors.filter((line) => !line.startsWith('[ingress:fake] '))).toEqual([])
    expect(errors).toEqual([
      '[ingress:fake] warn <redacted>\\r\\nsecond\\u2028third\\u001bfourth',
      expect.stringMatching(/^\[ingress:fake\] send failed Error: push failed for <redacted>\\n {4}at /),
      '[ingress:fake] text detail with <redacted>\\nsecond',
      '[ingress:fake] object detail <object>',
      '[ingress:fake] bare detail <object>',
      '[ingress:fake] unreadable detail <unreadable>',
      '[ingress:fake] proxy detail <unreadable>',
      expect.stringMatching(/^\[ingress:fake\] request failed: GET \/v1\/fake\/boom Error: first line\\nforged line\\n/),
    ])
  }, TEST_TIMEOUT_MS)
})

describe('startup refusals', () => {
  it('exits 1 without a token and creates no archive (7.7)', async () => {
    const run = start({ INGRESS_TOKEN: '' })

    expect(await refused(run)).toEqual(['Ingress: INGRESS_TOKEN is required (at least 32 characters).'])
    expect(fs.existsSync(path.dirname(archive))).toBe(false)
  }, TEST_TIMEOUT_MS)

  it('names a short signing key without printing it (15.8)', async () => {
    const run = start({ INGRESS_SIGNING_KEY: 'short-key-value' })

    expect(await refused(run)).toEqual(['Ingress: INGRESS_SIGNING_KEY must be at least 32 characters long.'])
  }, TEST_TIMEOUT_MS)

  it('names an invalid module', async () => {
    const run = start({}, runnerWith(`[{ id: 'ping', mount() {} }]`))

    expect(await refused(run)).toEqual(['Ingress module "ping": the id is reserved'])
  }, TEST_TIMEOUT_MS)

  it('reports a secret file conflict naming the setting only (6.3 via 7.1)', async () => {
    const lines = await refused(start({ INGRESS_TOKEN_FILE: path.join(tmp, 'token') }))

    expect(lines).toEqual(['INGRESS_TOKEN and INGRESS_TOKEN_FILE are both set; set only one of them'])
  }, TEST_TIMEOUT_MS)

  it('refuses an unknown deployment profile on one line', async () => {
    const lines = await refused(start({ KHIPU_DEPLOYMENT: 'cloud' }))

    expect(lines).toEqual(['KHIPU_DEPLOYMENT "cloud" is not recognized; use "local" or "server"'])
  }, TEST_TIMEOUT_MS)

  it('refuses an archive location that is a directory', async () => {
    const lines = await refused(start({ KHIPU_DB_PATH: runDir }))

    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(`KHIPU_DB_PATH "${runDir}" is a directory`)
  }, TEST_TIMEOUT_MS)

  it('reports an archive it cannot open on one line', async () => {
    fs.mkdirSync(path.dirname(archive))
    fs.writeFileSync(archive, 'not a database '.repeat(500))
    const lines = await refused(start())

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/^Ingress: cannot open the archive: /)
  }, TEST_TIMEOUT_MS)

  it('redacts secrets from a module that fails to mount', async () => {
    const failing = `[{ id: 'broken', mount(_r, ctx) { throw new Error('bad setting ' + ctx.env.NTFY_TOKEN + ' ' + ctx.env.INGRESS_TOKEN) } }]`
    const run = start({ NTFY_TOKEN: 'throwaway-ntfy-secret' }, runnerWith(failing))

    expect(await refused(run)).toEqual(['Ingress: startup failed: bad setting <redacted> <redacted>'])
  }, TEST_TIMEOUT_MS)

  it('keeps an unknown startup failure on one line', async () => {
    const failing = `[{ id: 'broken', mount(_r, ctx) { throw new Error('first\\nsecond\\r\\n' + ctx.env.INGRESS_TOKEN) } }]`

    expect(await refused(start({}, runnerWith(failing))))
      .toEqual(['Ingress: startup failed: first\\nsecond\\r\\n<redacted>'])
  }, TEST_TIMEOUT_MS)

  it('reports a thrown value that has no text', async () => {
    const failing = `[{ id: 'broken', mount() { throw Object.create(null) } }]`

    expect(await refused(start({}, runnerWith(failing)))).toEqual(['Ingress: startup failed: <object>'])
  }, TEST_TIMEOUT_MS)

  describe('with the port taken', () => {
    let holder: Server

    beforeEach(async () => {
      holder = createServer()
      await new Promise<void>((resolve) => holder.listen(port, '127.0.0.1', resolve))
    })
    afterEach(async () => {
      await new Promise((resolve) => holder.close(resolve))
    })

    it('exits 1 with the port message', async () => {
      const lines = await refused(start())

      // The notify module declares signed links; without INGRESS_SIGNING_KEY the ingress warns first.
      expect(lines.filter((l) => !l.startsWith('[ingress] warning: signed links disabled'))).toEqual([`Port ${port} is already in use. Stop the existing process and try again.`])
    }, TEST_TIMEOUT_MS)
  })
})

describe('stopping with requests in flight', () => {
  const SLOW = `[{ id: 'slow', mount(router) {
    router.get('/soon', (_q, res) => { console.log('soon started'); setTimeout(() => res.json({ done: true }), 1000) })
    router.get('/never', () => { console.log('never started') })
  } }]`

  it('lets a request finish while refusing new connections (7.7)', async () => {
    const run = start({}, runnerWith(SLOW))
    await waitUntilUp(run)
    const pending = get('/v1/slow/soon', TOKEN)
    await waitFor(run, 'soon started')

    run.child.kill('SIGTERM')
    await delay(200)
    await expect(fetch(url('/healthz'), { headers: { connection: 'close' } })).rejects.toThrow()

    expect(await (await pending).json()).toEqual({ done: true })
    const result = await Promise.race([run.exit, delay(8_000).then(() => 'still running' as const)])
    expect(result).toEqual({ code: 0, signal: null })
  }, TEST_TIMEOUT_MS)

  it('closes what is still open after 10 seconds and exits 0 (7.7)', async () => {
    const run = start({}, runnerWith(SLOW))
    await waitUntilUp(run)
    const pending = get('/v1/slow/never', TOKEN).then(() => 'answered', () => 'closed')
    await waitFor(run, 'never started')

    const sentAt = Date.now()
    expect(await stop(run, 'SIGTERM', 15_000)).toEqual({ code: 0, signal: null })

    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(9_500)
    expect(await pending).toBe('closed')
  }, TEST_TIMEOUT_MS)
})
