import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { lookup } from 'dns/promises'
import * as fs from 'fs'
import { createServer, type AddressInfo } from 'net'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isLoopbackHost } from '../src/loopback'
import { isLoopbackHost as remoteMcpIsLoopbackHost } from '../src/remote-mcp/config'
import { resolveWebBind, type WebBindResult } from '../src/web/bind'

const CREDENTIALS = { WEB_USER: 'operator', WEB_PASS: 'throwaway-web-password' }
const REQUIRED = /basic-auth credentials are required.*WEB_USER and WEB_PASS/

const bound = (host: string, port: number): WebBindResult => ({ ok: true, host, port })

function refusal(env: NodeJS.ProcessEnv): string {
  const result = resolveWebBind(env)
  if (result.ok) throw new Error(`expected a refusal, got ${result.host}:${result.port}`)
  return result.message
}

describe('LoopbackHelper', () => {
  it('is the same function the remote MCP configuration exports', () => {
    expect(remoteMcpIsLoopbackHost).toBe(isLoopbackHost)
  })
})

describe('resolveWebBind (11.1, 11.2)', () => {
  it('keeps listening on 127.0.0.1:3333 without settings', () => {
    expect(resolveWebBind({})).toEqual(bound('127.0.0.1', 3333))
  })

  it('treats empty and blank settings as unset', () => {
    expect(resolveWebBind({ WEB_HOST: '', WEB_PORT: '' })).toEqual(bound('127.0.0.1', 3333))
    expect(resolveWebBind({ WEB_HOST: '  ', WEB_PORT: '  ' })).toEqual(bound('127.0.0.1', 3333))
  })

  it('reads the process env by default', () => {
    const saved = process.env['WEB_PORT']
    process.env['WEB_PORT'] = '4545'
    try {
      expect(resolveWebBind()).toMatchObject({ ok: true, port: 4545 })
    } finally {
      if (saved === undefined) delete process.env['WEB_PORT']
      else process.env['WEB_PORT'] = saved
    }
  })

  it.each(['localhost', '127.0.0.2', '::1'])('accepts loopback host %s without credentials', (host) => {
    expect(resolveWebBind({ WEB_HOST: host, WEB_PORT: '8080' })).toEqual(bound(host, 8080))
  })

  it.each(['0.0.0.0', '::', '192.168.1.10', 'example.com'])('refuses %s without credentials', (host) => {
    expect(refusal({ WEB_HOST: host })).toMatch(REQUIRED)
  })

  it.each([
    ['only the user', { WEB_USER: CREDENTIALS.WEB_USER }],
    ['only the password', { WEB_PASS: CREDENTIALS.WEB_PASS }],
    ['an empty password', { WEB_USER: CREDENTIALS.WEB_USER, WEB_PASS: '' }],
    ['an empty user', { WEB_USER: '', WEB_PASS: CREDENTIALS.WEB_PASS }],
  ])('refuses a non-loopback host with %s, without echoing it', (_name, credentials) => {
    const message = refusal({ WEB_HOST: '0.0.0.0', ...credentials })
    expect(message).toMatch(REQUIRED)
    expect(message).not.toContain(CREDENTIALS.WEB_USER)
    expect(message).not.toContain(CREDENTIALS.WEB_PASS)
  })

  it('accepts a non-loopback host when both credentials are set', () => {
    expect(resolveWebBind({ WEB_HOST: '0.0.0.0', ...CREDENTIALS })).toEqual(bound('0.0.0.0', 3333))
  })

  it.each(['abc', '0', '65536', '-1', '80.5', '0x50'])('refuses port %s, naming the setting', (port) => {
    expect(refusal({ WEB_PORT: port })).toContain('WEB_PORT')
  })
})

// The entrypoint is spawned from a throwaway copy of the project, with a minimal
// env, a temporary HOME and archive, and only ever binds loopback.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const START_TIMEOUT_MS = 20_000
const TEST_TIMEOUT_MS = START_TIMEOUT_MS + 10_000

describe('web UI entrypoint (6.5, 11.1, 11.2)', () => {
  let tmp: string
  let entry: string
  let archive: string
  let child: ChildProcess | undefined

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-web-')))
    const project = path.join(tmp, 'project')
    fs.mkdirSync(project)
    fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) {
      fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
    entry = path.join(project, 'src', 'web', 'server.ts')
    archive = path.join(tmp, 'data', 'archive.db')
  })

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((resolve) => child?.once('exit', resolve))
      child.kill('SIGKILL')
      await gone
    }
    child = undefined
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const childEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
    ({ PATH: process.env['PATH'], HOME: tmp, KHIPU_DB_PATH: archive, ...env })

  const freePort = (): Promise<number> =>
    new Promise((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port } = probe.address() as AddressInfo
        probe.close(() => resolve(port))
      })
    })

  /** A start that must fail: exit 1, one stderr line, no archive opened. */
  async function expectRefusal(env: NodeJS.ProcessEnv): Promise<string> {
    // The port is a free one, so a start that wrongly succeeds touches nothing real.
    const result = spawnSync(process.execPath, ['--import', TSX_LOADER, entry], {
      cwd: tmp,
      env: childEnv({ WEB_PORT: String(await freePort()), ...env }),
      encoding: 'utf8',
      timeout: START_TIMEOUT_MS,
    })
    expect(result.status).toBe(1)
    expect(result.stdout).not.toContain('running at')
    expect(fs.existsSync(archive)).toBe(false)
    const lines = result.stderr.trim().split('\n')
    expect(lines).toHaveLength(1)
    return lines[0] as string
  }

  it('refuses a non-loopback host without credentials', async () => {
    expect(await expectRefusal({ WEB_HOST: '0.0.0.0' })).toMatch(REQUIRED)
  }, TEST_TIMEOUT_MS)

  it('refuses an unknown deployment profile', async () => {
    expect(await expectRefusal({ KHIPU_DEPLOYMENT: 'cloud' })).toContain('KHIPU_DEPLOYMENT')
  }, TEST_TIMEOUT_MS)

  it('listens on the configured port and warns about an unencrypted server archive', async () => {
    const port = await freePort()
    const running = spawn(process.execPath, ['--import', TSX_LOADER, entry], {
      cwd: tmp,
      env: childEnv({ WEB_HOST: 'localhost', WEB_PORT: String(port), KHIPU_DEPLOYMENT: 'server' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child = running
    let output = ''
    running.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
    running.stderr.on('data', (chunk: Buffer) => { output += chunk.toString() })

    const deadline = Date.now() + START_TIMEOUT_MS
    while (!output.includes('running at')) {
      if (running.exitCode !== null || Date.now() > deadline) throw new Error(`never listened:\n${output}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }

    expect(output).toContain(`running at http://localhost:${port}`)
    expect(output).toContain('[web] warning: archive stored unencrypted')
    // The hosts file decides whether localhost is 127.0.0.1 or ::1. The server binds the
    // first address of this lookup, so request that address rather than the name.
    const { address, family } = await lookup('localhost')
    const target = family === 6 ? `[${address}]` : address
    expect((await fetch(`http://${target}:${port}/api/chats`)).status).toBe(200)
  }, TEST_TIMEOUT_MS)
})
