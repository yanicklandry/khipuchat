import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { getAccountHealth } from '../src/account-health'
import { runLogin, parsePastedWorkspaces, type LoginOptions } from '../src/platforms/slack/login/flow'
import { nodeWriterFs } from '../src/platforms/slack/login/credential-writer'
import type { LoginIO } from '../src/platforms/slack/login/prompt'
import type { DesktopDeps } from '../src/platforms/slack/login/desktop-types'
import { createSlackClient } from '../src/platforms/slack/client'
import { createSlackTransport } from '../src/platforms/slack/transport'
import { createRateLimiter } from '../src/platforms/slack/rate-limiter'
import { createSlackStateStore } from '../src/platforms/slack/state-store'
import { FakeClock, FakeSlack, workspace } from './helpers/fake-slack'

const T_ACME = 'xoxc-111-acme-loginfake'
const T_BETA = 'xoxc-222-beta-loginfake'
const T_DEAD = 'xoxc-333-dead-loginfake'
const COOKIE = 'xoxd-login/cookie=='
const ENC = encodeURIComponent(COOKIE)

interface FakeIO extends LoginIO { out: string[]; err: string[]; secrets: string[]; asks: string[] }

function fakeIO(secretAnswers: string[], askAnswers: string[] = ['y']): FakeIO {
  const io: FakeIO = {
    out: [], err: [], secrets: [], asks: [],
    print: (t) => { io.out.push(t) },
    printErr: (t) => { io.err.push(t) },
    ask: async (q) => { io.asks.push(q); return askAnswers.shift() ?? '' },
    secret: async (q) => { io.secrets.push(q); return secretAnswers.shift() ?? '' },
  }
  return io
}

const linuxDesktop = (): DesktopDeps => ({
  platform: 'linux', homeDir: '/nonexistent', tmpDir: os.tmpdir(), fs,
  keychainPassword: async () => null, openSqlite: () => { throw new Error('unused') },
})

let dir: string
let db: Database.Database
let slack: FakeSlack

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-login-'))
  db = initDb(':memory:')
  slack = new FakeSlack(
    workspace({ token: T_ACME, cookie: ENC, teamId: 'TACME', teamName: 'Acme', url: 'https://acme.slack.com/' }),
    workspace({ token: T_BETA, cookie: ENC, teamId: 'TBETA', teamName: 'Beta', url: 'https://beta-corp.slack.com/' }),
  )
})

function options(extra: Partial<LoginOptions> = {}): LoginOptions {
  return { account: null, fromDesktop: false, printOnly: false, envPath: path.join(dir, '.env'), configPath: path.join(dir, 'khipu.config.json'), ...extra }
}

function login(io: LoginIO, opts: LoginOptions, desktop: DesktopDeps = linuxDesktop()) {
  const clock = new FakeClock()
  return runLogin(opts, {
    io, db, desktop, writerFs: nodeWriterFs, now: () => clock.now(),
    makeClient: (c) => createSlackClient(createSlackTransport(c, { fetch: slack.fetch, clock, limiter: createRateLimiter(clock) })),
  })
}

const snippet = (...tokens: string[]): string => JSON.stringify(tokens.map((token, i) => ({ id: `T${i}`, name: `W${i}`, url: `https://w${i}.slack.com/`, token })))

describe('parsePastedWorkspaces', () => {
  it('reads the console snippet output and a bare token', () => {
    expect(parsePastedWorkspaces(snippet(T_ACME, T_BETA)).map((c) => c.token)).toEqual([T_ACME, T_BETA])
    expect(parsePastedWorkspaces(` ${T_ACME}\n`)).toEqual([{ token: T_ACME, hintName: null, hintUrl: null }])
    expect(parsePastedWorkspaces('nothing here')).toEqual([])
  })
})

describe('runLogin', () => {
  it('validates a mixed paste, saves only the valid workspaces and sets them healthy', async () => {
    fs.writeFileSync(path.join(dir, 'khipu.config.json'), JSON.stringify({ telegram: [{ name: 'default', TELEGRAM_API_ID: '$TELEGRAM_API_ID' }] }))
    const io = fakeIO([snippet(T_ACME, T_DEAD, T_BETA), COOKIE])
    expect(await login(io, options())).toBe(0)
    expect(io.secrets).toHaveLength(2)
    expect(io.out.join('\n')).toMatch(/Acme.*ok/)
    expect(io.out.join('\n')).toMatch(/failed: auth: invalid_auth/)
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'khipu.config.json'), 'utf8'))
    expect(config.telegram).toHaveLength(1)
    expect(config.slack.map((e: { name: string }) => e.name)).toEqual(['acme', 'beta-corp'])
    const env = fs.readFileSync(path.join(dir, '.env'), 'utf8')
    expect(env).toContain(`SLACK_TOKEN_ACME=${T_ACME}`)
    expect(env).not.toContain(T_DEAD)
    expect(getAccountHealth(db, 'slack', 'acme')?.status).toBe('ok')
    expect(createSlackStateStore(db).getIdentity('beta-corp')?.teamId).toBe('TBETA')
    expect([...io.out, ...io.err].join('\n')).not.toContain(T_ACME)
  })

  it('re-authenticates an existing account matched by workspace ID', async () => {
    fs.writeFileSync(path.join(dir, 'khipu.config.json'), JSON.stringify({ slack: [{ name: 'work', SLACK_USER_TOKEN: '$OLD', SLACK_WATCH_CHANNELS: 'ops' }] }))
    createSlackStateStore(db).saveIdentity({ account: 'work', teamId: 'TACME', teamName: 'Acme', url: '', userId: 'U', userName: 'me', enterpriseId: null, backend: 'session', fingerprint: 'old', verifiedAt: 1 })
    expect(await login(fakeIO([T_ACME, COOKIE]), options())).toBe(0)
    const config = JSON.parse(fs.readFileSync(path.join(dir, 'khipu.config.json'), 'utf8'))
    expect(config.slack).toEqual([{ name: 'work', SLACK_USER_TOKEN: '$SLACK_TOKEN_WORK', SLACK_WATCH_CHANNELS: 'ops', SLACK_COOKIE: '$SLACK_COOKIE_WORK' }])
    expect(getAccountHealth(db, 'slack', 'work')?.status).toBe('ok')
  })

  it('falls back to the browser steps when desktop import is unsupported', async () => {
    const io = fakeIO([T_ACME, COOKIE])
    expect(await login(io, options({ fromDesktop: true }))).toBe(0)
    expect(io.err.join('\n')).toMatch(/Desktop import failed/)
    expect(io.out.join('\n')).toContain('localConfig_v2')
    expect(fs.readFileSync(path.join(dir, '.env'), 'utf8')).toContain(`SLACK_USER_TOKEN=${T_ACME}`)
    expect(getAccountHealth(db, 'slack', 'default')?.status).toBe('ok')
  })

  it('prints in print mode, writes no file and records no health', async () => {
    const io = fakeIO([T_ACME, COOKIE])
    expect(await login(io, options({ printOnly: true }))).toBe(0)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(io.out.join('\n')).toContain(T_ACME)
    expect(io.err.join('\n')).toMatch(/secret/i)
    expect(getAccountHealth(db, 'slack', 'acme')).toBeNull()
  })

  it('saves nothing when every workspace fails or the user declines', async () => {
    expect(await login(fakeIO([T_DEAD, COOKIE]), options())).toBe(1)
    expect(await login(fakeIO([T_ACME, COOKIE], ['n']), options())).toBe(1)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('keeps the legacy default account when a different workspace logs in without a config file (review finding 5)', async () => {
    fs.writeFileSync(path.join(dir, '.env'), `SLACK_USER_TOKEN=${T_ACME}\nSLACK_COOKIE=${COOKIE}\n`)
    createSlackStateStore(db).saveIdentity({ account: 'default', teamId: 'TACME', teamName: 'Acme', url: '', userId: 'U', userName: 'me', enterpriseId: null, backend: 'session', fingerprint: 'f', verifiedAt: 1 })
    const io = fakeIO([T_BETA, COOKIE])
    expect(await login(io, options())).toBe(0)
    const env = fs.readFileSync(path.join(dir, '.env'), 'utf8')
    expect(env).toContain(`SLACK_USER_TOKEN=${T_ACME}`)
    expect(env).toContain(`SLACK_TOKEN_BETA_CORP=${T_BETA}`)
    expect(fs.existsSync(path.join(dir, 'khipu.config.json'))).toBe(false)
    expect(io.out.join('\n')).toContain('"beta-corp"')
    expect(createSlackStateStore(db).getIdentity('default')?.teamId).toBe('TACME')
    expect(getAccountHealth(db, 'slack', 'beta-corp')?.status).toBe('ok')
  })
})
