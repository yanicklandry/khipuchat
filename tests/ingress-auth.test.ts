import { request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express, { type Request } from 'express'
import { afterAll, beforeAll, beforeEach, describe, it, expect } from 'vitest'
import { createAuthMiddleware, extractCredential, matchCapabilityPath, safeLogPath, tokenMatches } from '../src/ingress/auth'
import { signCapability } from '../src/ingress/capability'
import type { IngressLogger, ModuleAuthInfo, TokenSet } from '../src/ingress/types'

const MASTER = 'master-token-0123456789abcdef0123456789'
const NOTIFY_TOKEN = 'notify-token-0123456789abcdef0123456789'
const HOOK_TOKEN = 'hook-token-0123456789abcdef012345678901'
const WRONG = 'wrong-token-0123456789abcdef0123456789a'
const KEY = 'signing-key-0123456789abcdef012345678901'
const PAYLOAD = 'AbCdEfGhIjKlMnOp_-012345'
const NOW = new Date('2030-01-01T00:00:00.900Z')
const NOW_S = Math.floor(NOW.getTime() / 1000)
const HOOK_HEADER = 'x-telegram-bot-api-secret-token'

const MODULES: readonly ModuleAuthInfo[] = [
  { id: 'notify', capabilityPaths: { prefix: '/a', methods: ['GET', 'POST'] } },
  { id: 'hook', tokenHeader: HOOK_HEADER },
  { id: 'readonly', capabilityPaths: { prefix: '/r', methods: ['GET'] } },
]
const TOKENS: TokenSet = {
  master: MASTER,
  perModule: new Map([['notify', NOTIFY_TOKEN], ['hook', HOOK_TOKEN]]),
}

const sign = (over: Partial<Parameters<typeof signCapability>[0]> = {}): string =>
  signCapability({ signingKey: KEY, moduleId: 'notify', payload: PAYLOAD, expiresAt: NOW_S + 600, ...over })
const CAP = sign()
const [, CAP_EXP, CAP_SIG] = CAP.split('.')

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
const basic = (user: string, pass: string) => ({
  authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
})

let logs: string[] = []
const log: IngressLogger = {
  info: (m) => void logs.push(m),
  warn: (m) => void logs.push(m),
  error: (m, err) => void logs.push(`${m} ${String(err ?? '')}`),
}

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

const servers: Server[] = []
let port = 0
let keylessPort = 0

async function start(signingKey: string | null): Promise<number> {
  const app = express()
  app.set('trust proxy', true)
  app.use(createAuthMiddleware(TOKENS, MODULES, log, { signingKey, now: () => NOW }))
  app.use((_req, res) => {
    res.json({ capability: res.locals.ingressCapability ?? null })
  })
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  servers.push(server)
  return (server.address() as AddressInfo).port
}

/** Sends the request target exactly as written, with no client-side normalisation. */
function send(
  path: string,
  options: { method?: string; headers?: Record<string, string>; port?: number } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: options.port ?? port, path, method: options.method ?? 'GET', headers: options.headers },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

const capabilityOf = (reply: Reply) => JSON.parse(reply.body).capability

function expectRejected(reply: Reply, reason: string, method = 'GET'): void {
  expect(reply.status).toBe(401)
  expect(reply.headers['www-authenticate']).toBe('Bearer realm="khipuchat"')
  if (method !== 'HEAD') expect(JSON.parse(reply.body)).toEqual({ error: 'unauthorized' })
  expect(logs).toHaveLength(1)
  expect(logs[0]).toMatch(new RegExp(`^\\[ingress\\] auth rejected ${method} \\S+ from \\S+ reason=${reason}$`))
}

function expectNoSecretsLogged(): void {
  const all = logs.join('\n')
  for (const secret of [MASTER, NOTIFY_TOKEN, HOOK_TOKEN, WRONG, KEY, CAP, CAP_SIG]) {
    expect(all).not.toContain(secret)
  }
}

beforeAll(async () => {
  port = await start(KEY)
  keylessPort = await start(null)
})
afterAll(() => {
  for (const server of servers) server.close()
})
beforeEach(() => {
  logs = []
})

describe('header token authentication', () => {
  it.each([
    ['bearer', bearer(MASTER)],
    ['lowercase bearer scheme', { authorization: `bearer ${MASTER}` }],
    ['basic password', basic('owntracks', MASTER)],
    ['basic with an empty username', basic('', MASTER)],
  ])('accepts the master token as %s', async (_name, headers) => {
    const reply = await send('/v1/ping', { headers })
    expect(reply.status).toBe(200)
    expect(capabilityOf(reply)).toBeNull()
    expect(logs).toEqual([])
  })

  it('accepts the declared module header on that module only', async () => {
    expect((await send('/v1/hook/update', { headers: { [HOOK_HEADER]: HOOK_TOKEN } })).status).toBe(200)
    expect((await send('/v1/hook', { headers: { [HOOK_HEADER]: MASTER } })).status).toBe(200)
    expect(logs).toEqual([])
    expectRejected(await send('/v1/notify/x', { headers: { [HOOK_HEADER]: MASTER } }), 'missing')
    logs = []
    expectRejected(await send('/v1/ping', { headers: { [HOOK_HEADER]: MASTER } }), 'missing')
  })

  it('lets a present Authorization credential win over the module header', async () => {
    const headers = { ...bearer(WRONG), [HOOK_HEADER]: HOOK_TOKEN }
    expectRejected(await send('/v1/hook/update', { headers }), 'invalid')
    expectNoSecretsLogged()
  })

  it('accepts a module token only under its own base path', async () => {
    expect((await send('/v1/notify', { headers: bearer(NOTIFY_TOKEN) })).status).toBe(200)
    expect((await send('/v1/notify/x?y=1', { headers: bearer(NOTIFY_TOKEN) })).status).toBe(200)
    expect((await send('/v1/notify/x', { headers: bearer(MASTER) })).status).toBe(200)
    for (const path of ['/v1/ping', '/v1/hook/x', '/v1/notifyx', '/v1/Notify/x', '//v1/notify/x', '/v1/%6eotify/x', '/', '/nope']) {
      logs = []
      expectRejected(await send(path, { headers: bearer(NOTIFY_TOKEN) }), 'invalid')
      expectNoSecretsLogged()
    }
  })

  it('logs method, path without query, client address and reason', async () => {
    const reply = await send(`/v1/notify/x?extra=${WRONG}#frag`, { method: 'POST', headers: bearer(WRONG) })
    expectRejected(reply, 'invalid', 'POST')
    expect(logs[0]).toBe('[ingress] auth rejected POST /v1/notify/x from 127.0.0.1 reason=invalid')
  })

  it('rejects a request with no credential', async () => {
    expectRejected(await send('/v1/ping'), 'missing')
  })

  it.each(['token', 'access_token', 'key'])('never accepts a token in the %s query parameter', async (name) => {
    expectRejected(await send(`/v1/ping?${name}=${MASTER}`), 'query-token')
    expectNoSecretsLogged()
  })

  it('reports query-token when the header credential is also invalid', async () => {
    expectRejected(await send(`/v1/ping?token=${MASTER}`, { headers: bearer(WRONG) }), 'query-token')
    expectNoSecretsLogged()
  })

  it.each([
    ['bearer without a token', 'Bearer'],
    ['bearer with two words', `Bearer ${MASTER} extra`],
    ['basic without a value', 'Basic'],
    ['basic that is not base64', 'Basic !!!not-base64!!!'],
    ['basic without a colon', `Basic ${Buffer.from(MASTER).toString('base64')}`],
    ['basic with an empty password', `Basic ${Buffer.from('user:').toString('base64')}`],
    ['an unknown scheme', `Token ${MASTER}`],
  ])('rejects %s as malformed', async (_name, authorization) => {
    expectRejected(await send('/v1/ping', { headers: { authorization } }), 'malformed')
    expectNoSecretsLogged()
  })
})

describe('extractCredential', () => {
  const req = (headers: Record<string, string>) => ({ headers }) as unknown as Request

  it('takes everything after the first colon as the Basic password', () => {
    expect(extractCredential(req(basic('u', 'pa:ss')))).toEqual({ ok: true, token: 'pa:ss' })
  })

  it('reads the module header only when that module is given', () => {
    const headers = { [HOOK_HEADER]: HOOK_TOKEN }
    expect(extractCredential(req(headers), MODULES[1])).toEqual({ ok: true, token: HOOK_TOKEN })
    expect(extractCredential(req(headers))).toEqual({ ok: false, reason: 'missing' })
  })

  it('uses the module header when Authorization carries another scheme', () => {
    const headers = { authorization: 'Digest abc', [HOOK_HEADER]: HOOK_TOKEN }
    expect(extractCredential(req(headers), MODULES[1])).toEqual({ ok: true, token: HOOK_TOKEN })
  })
})

describe('tokenMatches', () => {
  it('matches any accepted token, in any position, and nothing else', () => {
    expect(tokenMatches(MASTER, [MASTER, NOTIFY_TOKEN])).toBe(true)
    expect(tokenMatches(NOTIFY_TOKEN, [MASTER, NOTIFY_TOKEN])).toBe(true)
    expect(tokenMatches(WRONG, [MASTER, NOTIFY_TOKEN])).toBe(false)
    expect(tokenMatches(MASTER.slice(0, -1), [MASTER])).toBe(false)
    expect(tokenMatches(`${MASTER}x`, [MASTER])).toBe(false)
    expect(tokenMatches('', [MASTER])).toBe(false)
    expect(tokenMatches(MASTER, [])).toBe(false)
  })

  it('reads every candidate, without stopping at a match', () => {
    const read: number[] = []
    const accepted = new Proxy([MASTER, NOTIFY_TOKEN, HOOK_TOKEN], {
      get(target, property, receiver) {
        if (typeof property === 'string' && /^\d+$/.test(property)) read.push(Number(property))
        return Reflect.get(target, property, receiver)
      },
    })
    expect(tokenMatches(MASTER, accepted)).toBe(true)
    expect(read).toEqual([0, 1, 2])
  })
})

describe('matchCapabilityPath', () => {
  it.each(['/v1/notify/a/seg', '/v1/notify/a/seg/', '/v1/notify/a/seg/deeper/er'])('matches %s', (path) => {
    expect(matchCapabilityPath('GET', path, MODULES)).toEqual({ moduleId: 'notify', segment: 'seg' })
    expect(matchCapabilityPath('POST', path, MODULES)).toEqual({ moduleId: 'notify', segment: 'seg' })
  })

  it.each([
    ['HEAD', '/v1/notify/a/seg'],
    ['DELETE', '/v1/notify/a/seg'],
    ['OPTIONS', '/v1/notify/a/seg'],
    ['POST', '/v1/readonly/r/seg'],
    ['GET', '/v1/notify/a'],
    ['GET', '/v1/notify/a/'],
    ['GET', '/v1/notify/a//seg'],
    ['GET', '//v1/notify/a/seg'],
    ['GET', '/v1//notify/a/seg'],
    ['GET', '/v1/Notify/A/seg'],
    ['GET', '/V1/notify/a/seg'],
    ['GET', '/v1/notify/%61/seg'],
    ['GET', '/v1/notify/ab/seg'],
    ['GET', '/v1/hook/a/seg'],
    ['GET', '/x/v1/notify/a/seg'],
  ])('does not match %s %s', (method, path) => {
    expect(matchCapabilityPath(method, path, MODULES)).toBeNull()
  })
})

describe('signed capability paths', () => {
  it.each([
    ['GET', `/v1/notify/a/${CAP}`],
    ['POST', `/v1/notify/a/${CAP}`],
    ['POST', `/v1/notify/a/${CAP}/ack?x=1`],
  ])('authenticates %s by a valid capability and exposes it', async (method, path) => {
    const reply = await send(path, { method })
    expect(reply.status).toBe(200)
    expect(capabilityOf(reply)).toEqual({ moduleId: 'notify', payload: PAYLOAD, expiresAt: NOW_S + 600 })
    expect(logs).toEqual([])
  })

  it('falls back to the capability when the header credential is invalid', async () => {
    const reply = await send(`/v1/notify/a/${CAP}`, { headers: bearer(WRONG) })
    expect(reply.status).toBe(200)
    expect(capabilityOf(reply)).not.toBeNull()
  })

  it.each([MASTER, NOTIFY_TOKEN])('lets a valid header credential win and leaves the capability unset', async (token) => {
    for (const segment of [CAP, 'garbage']) {
      const reply = await send(`/v1/notify/a/${segment}`, { headers: bearer(token) })
      expect(reply.status).toBe(200)
      expect(capabilityOf(reply)).toBeNull()
    }
  })

  it.each([
    ['a tampered signature', `${PAYLOAD}.${CAP_EXP}.${CAP_SIG.startsWith('A') ? 'B' : 'A'}${CAP_SIG.slice(1)}`],
    ['a tampered payload', `x${CAP.slice(1)}`],
    ['a tampered expiry', `${PAYLOAD}.${NOW_S + 6000}.${CAP_SIG}`],
    ['another module', sign({ moduleId: 'readonly' })],
    ['another key', sign({ signingKey: `${KEY}x` })],
    ['a malformed segment', 'not-a-capability'],
    ['a percent-encoded capability', CAP.replace(/\./g, '%2E')],
  ])('rejects %s as capability-invalid', async (_name, segment) => {
    expectRejected(await send(`/v1/notify/a/${segment}`), 'capability-invalid')
    expect(logs[0]).toContain(' /v1/notify/a/<capability> ')
    expect(logs[0]).not.toContain(segment)
  })

  it.each([NOW_S, NOW_S - 600])('rejects an expiry of %i as capability-expired', async (expiresAt) => {
    const token = sign({ expiresAt })
    expectRejected(await send(`/v1/notify/a/${token}/ack`), 'capability-expired')
    expect(logs[0]).toContain(' /v1/notify/a/<capability>/ack ')
    expect(logs[0]).not.toContain(token.split('.')[2])
  })

  it.each(['DELETE', 'PUT', 'HEAD', 'OPTIONS'])('does not accept a capability on %s', async (method) => {
    expectRejected(await send(`/v1/notify/a/${CAP}`, { method }), 'missing', method)
    expect(logs[0]).toContain(' /v1/notify/a/<capability> ')
    expectNoSecretsLogged()
  })

  it('authenticates no request by capability without a signing key', async () => {
    expectRejected(await send(`/v1/notify/a/${CAP}`, { port: keylessPort }), 'missing')
    expect(logs[0]).toContain(' /v1/notify/a/<capability> ')
    logs = []
    expectRejected(await send(`/v1/notify/a/${CAP}`, { port: keylessPort, headers: bearer(WRONG) }), 'invalid')
    expectNoSecretsLogged()
    expect((await send(`/v1/notify/a/${CAP}`, { port: keylessPort, headers: bearer(MASTER) })).status).toBe(200)
  })

  it.each([
    [`/v1/notify/a?capability=${CAP}`, 'missing'],
    [`/v1/notify/a/?a=${CAP}`, 'missing'],
    [`/v1/notify/x?capability=${CAP}`, 'missing'],
    [`/v1/notify/a?token=${CAP}`, 'query-token'],
  ])('ignores a capability in the query string: %s', async (path, reason) => {
    expectRejected(await send(path), reason)
    expectNoSecretsLogged()
  })

  it('keeps the capability reason when a capability path also has a query token', async () => {
    expectRejected(await send(`/v1/notify/a/garbage?token=${MASTER}`), 'capability-invalid')
    expectNoSecretsLogged()
  })
})

describe('odd paths carrying a live capability', () => {
  const percentAll = (text: string) =>
    [...text].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')

  it.each([
    ['a doubled leading slash', `//v1/notify/a/${CAP}`],
    ['a doubled slash before the capability', `/v1/notify/a//${CAP}`],
    ['a doubled slash after v1', `/v1//notify/a/${CAP}`],
    ['other letter case', `/v1/Notify/A/${CAP}`],
    ['a percent-encoded prefix', `/v1/notify/%61/${CAP}`],
    ['an encoded slash', `/v1/notify/a%2F${CAP}`],
    ['encoded dots', `//v1/notify/a/${CAP.replace(/\./g, '%2E')}`],
    ['double-encoded dots', `//v1/notify/a/${CAP.replace(/\./g, '%252E')}`],
    ['a fully encoded capability', `//v1/notify/a/${percentAll(CAP)}`],
    ['a deeply re-encoded capability', `//v1/notify/a/${CAP.replace(/\./g, '%25252525252E')}`],
    ['backslashes', `/v1/notify\\a\\${CAP}`],
    ['an absolute-form target', `http://example.test/v1/notify/a/${CAP}`],
    ['no declared prefix', `/v1/notify/${CAP}`],
    ['a module without capability paths', `/v1/hook/a/${CAP}`],
    ['text around the capability', `/x/pre~${CAP}~post`],
  ])('neither authenticates nor logs it: %s', async (_name, path) => {
    expectRejected(await send(path), 'missing')
    expect(logs[0]).toContain('<capability>')
    expect(logs[0]).not.toContain(PAYLOAD)
    expect(logs[0]).not.toContain(CAP_SIG)
    expect(logs[0]).not.toContain(percentAll(CAP_SIG))
  })

  it.each([
    ['a capability', CAP],
    ['a token', MASTER],
    ['free text', 'evil client; reason=ok'],
    ['an overlong value', '1'.repeat(200)],
    ['a zone id', 'fe80::1%en0'],
    ['a 32-character hex string', 'deadbeef'.repeat(4)],
    ['a 45-character hex string', 'a1'.repeat(22) + 'f'],
    ['a dotted number that is no address', '1.2.3.4.5'],
  ])('logs unknown for %s sent as the forwarded client address', async (_name, value) => {
    expectRejected(await send('/v1/ping', { headers: { 'x-forwarded-for': value } }), 'missing')
    expect(logs[0]).toBe('[ingress] auth rejected GET /v1/ping from unknown reason=missing')
  })

  it.each(['203.0.113.9', '2001:DB8::1', '::ffff:192.0.2.1'])('logs the forwarded address %s', async (value) => {
    expectRejected(await send('/v1/ping', { headers: { 'x-forwarded-for': value } }), 'missing')
    expect(logs[0]).toBe(`[ingress] auth rejected GET /v1/ping from ${value} reason=missing`)
  })

  it.each([
    `http://user:${WRONG}@host.test/v1/ping`,
    `HTTPS://${WRONG}.example.test:8443/v1/ping?x=1`,
    `ftp://${WRONG}@host/v1/ping`,
  ])('logs only the path of the absolute-form target %s', async (target) => {
    expectRejected(await send(target), 'missing')
    expect(logs[0]).toMatch(/^\[ingress\] auth rejected GET \/v1\/ping from /)
    expectNoSecretsLogged()
  })
})

describe('safeLogPath', () => {
  it('drops the query and fragment and leaves ordinary paths alone', () => {
    expect(safeLogPath('/v1/hook/update?x=1', MODULES)).toBe('/v1/hook/update')
    expect(safeLogPath('/v1/hook/up%20date#f', MODULES)).toBe('/v1/hook/up%20date')
    expect(safeLogPath('/files/report.2024.final.pdf', MODULES)).toBe('/files/report.2024.final.pdf')
  })

  it('masks the capability segment of a declared path and any token-shaped segment', () => {
    expect(safeLogPath('/v1/notify/a/anything/ack', MODULES)).toBe('/v1/notify/a/<capability>/ack')
    expect(safeLogPath(`//v1/notify/a/${CAP}/ack`, MODULES)).toBe('//v1/notify/a/<capability>/ack')
    expect(safeLogPath(`/v1/notify/a/x/${CAP}`, MODULES)).toBe('/v1/notify/a/<capability>/<capability>')
  })

  it('drops the scheme, authority and userinfo of an absolute-form target', () => {
    expect(safeLogPath('http://user:pa?ss@host/x', MODULES)).toBe('/')
    expect(safeLogPath(`http://user:${WRONG}@host`, MODULES)).toBe('/')
    expect(safeLogPath('http://u:p@host:80/v1/notify/a/anything/ack', MODULES)).toBe('/v1/notify/a/<capability>/ack')
    expect(safeLogPath('/redirect/http://host/x', MODULES)).toBe('/redirect/http://host/x')
  })

  it('stays fast on a very long hostile path', () => {
    const started = Date.now()
    safeLogPath(`/${'a'.repeat(100_000)}/%${'25'.repeat(50_000)}`, MODULES)
    expect(Date.now() - started).toBeLessThan(500)
  })
})
