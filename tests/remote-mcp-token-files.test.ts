import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SpawnOptions } from 'node:child_process'
import type { Request, Response } from 'express'
import { main as khipuMain } from '../src/khipu'
import { main as mcpMain, type McpMainDeps } from '../src/mcp'
import { createRemoteMcpAuth } from '../src/remote-mcp/auth'
import { parseRemoteMcpConfig, formatConfigError, type RemoteMcpConfig } from '../src/remote-mcp/config'
import { TOOL_DEFINITIONS } from '../src/tool-registry'

// remote-mcp task 7 (Req 2.5): `khipu mcp --http` with only MCP_TOKEN_<CLIENT>_FILE set. Through
// the CLI router the file's token reaches the endpoint config and the client authenticates;
// a direct start (no router, so no secret-file loader) fails naming the unresolved setting.
// The router's spawn is recorded instead of launching, and the endpoint's config and auth are
// driven in process, so no port is bound. Tokens are made at run time.

const { capture } = vi.hoisted(() => ({
  capture: { spawns: [] as { args: string[]; env?: NodeJS.ProcessEnv }[] },
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter } = await import('events')
  const spawn = (_command: string, args: readonly string[], options: SpawnOptions) => {
    capture.spawns.push({ args: args.slice(1), env: options.env })
    const child = new EventEmitter()
    process.nextTick(() => child.emit('close', 0))
    return child
  }
  return { ...actual, spawn, default: { ...actual, spawn } }
})

const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name)
const noEnvFiles = (): string | null => null
const SETTING = 'MCP_TOKEN_MUSE'

let dir: string
let token: string
let tokenFile: string

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-token-files-'))
})

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  capture.spawns.length = 0
  token = randomBytes(24).toString('hex')
  tokenFile = path.join(dir, 'muse-token')
  fs.writeFileSync(tokenFile, `${token}\n`)
})

afterEach(() => {
  vi.restoreAllMocks()
})

function endpointConfig(env: NodeJS.ProcessEnv): RemoteMcpConfig {
  const parsed = parseRemoteMcpConfig(env, TOOL_NAMES)
  if (!parsed.ok) throw new Error(formatConfigError(parsed.error))
  return parsed.config
}

/** Sends one request through the endpoint's auth middleware: the client it admitted, else the status. */
function authenticate(config: RemoteMcpConfig, presented: string): { client?: string; status?: number } {
  const handler = createRemoteMcpAuth({ config, audit: { record: () => {} } })
  const result: { client?: string; status?: number } = {}
  const res = {
    locals: {} as Record<string, unknown>,
    status(code: number) { result.status = code; return res },
    set() { return res },
    json() { return res },
  }
  const req = { headers: { authorization: `Bearer ${presented}` }, originalUrl: '/mcp', method: 'POST', ip: '127.0.0.1' }
  handler(req as unknown as Request, res as unknown as Response, () => {
    result.client = (res.locals['remoteClient'] as { name: string }).name
  })
  return result
}

describe('khipu mcp --http with only MCP_TOKEN_<CLIENT>_FILE set (through the router)', () => {
  it('hands the endpoint the file token, and that client authenticates', async () => {
    expect(await khipuMain(['mcp', '--http'], { [`${SETTING}_FILE`]: tokenFile }, noEnvFiles)).toBe(0)

    expect(capture.spawns).toHaveLength(1)
    expect(capture.spawns[0].args).toEqual([path.join(__dirname, '..', 'src', 'mcp.ts'), '--http'])
    const childEnv = capture.spawns[0].env as NodeJS.ProcessEnv
    expect(childEnv[SETTING]).toBe(token)
    expect(childEnv[`${SETTING}_FILE`]).toBeUndefined()

    const config = endpointConfig(childEnv)
    expect(config.clients.map((c) => c.name)).toEqual(['muse'])
    expect(authenticate(config, token)).toEqual({ client: 'muse' })
    expect(authenticate(config, `${token}x`)).toEqual({ status: 401 })
  })

  it('resolves a _FILE setting written in the .env of the current directory too', async () => {
    // A cwd other than the project root, so only the current-directory .env can supply it.
    const cwd = fs.mkdtempSync(path.join(dir, 'cwd-'))
    fs.writeFileSync(path.join(cwd, '.env'), `${SETTING}_FILE=${tokenFile}\n`)
    const previousCwd = process.cwd()
    process.chdir(cwd)
    try {
      expect(await khipuMain(['mcp', '--http'], {}, (file) =>
        file.startsWith(fs.realpathSync(cwd)) || file.startsWith(cwd) ? fs.readFileSync(file, 'utf8') : null)).toBe(0)
    } finally {
      process.chdir(previousCwd)
    }

    const childEnv = capture.spawns[0].env as NodeJS.ProcessEnv
    expect(childEnv[SETTING]).toBe(token)
    expect(authenticate(endpointConfig(childEnv), token)).toEqual({ client: 'muse' })
  })

  it('stops with a message naming the setting when the token file is empty, without starting the endpoint', async () => {
    fs.writeFileSync(tokenFile, '\n')
    const errors: string[] = []
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { errors.push(String(line)) })

    expect(await khipuMain(['mcp', '--http'], { [`${SETTING}_FILE`]: tokenFile }, noEnvFiles)).toBe(1)

    expect(capture.spawns).toHaveLength(0)
    expect(errors.join('\n')).toBe(`${SETTING}_FILE: the file "${tokenFile}" is empty`)
  })
})

describe('khipu mcp --http started directly (no secret-file loader)', () => {
  it('fails at startup naming the unresolved setting, never reading the file', async () => {
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    })
    const deps: McpMainDeps = {
      argv: ['--http'],
      env: { [`${SETTING}_FILE`]: tokenFile, KHIPU_DB_PATH: path.join(dir, 'never-opened.db') },
      loadRunner: () => import('../src/remote-mcp/runner'),
      runStdio: vi.fn().mockResolvedValue(undefined),
      loadEnvFile: vi.fn(),
    }
    const previous = process.exitCode
    try {
      await mcpMain(deps)
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = previous
    }

    const output = written.join('')
    expect(output).toContain(`Remote MCP: ${SETTING}_FILE is set but its token was not loaded; start through the khipu CLI so secret files are resolved.`)
    expect(output).not.toContain(token)
    expect(fs.existsSync(path.join(dir, 'never-opened.db'))).toBe(false)
  })

  it('names the setting in the config error', () => {
    const parsed = parseRemoteMcpConfig({ [`${SETTING}_FILE`]: tokenFile }, TOOL_NAMES)
    expect(parsed).toEqual({ ok: false, error: { kind: 'unresolved-secret-file', setting: `${SETTING}_FILE` } })
  })
})
