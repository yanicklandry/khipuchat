import { connect, type AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import type { RequestHandler } from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createIngressApp, IngressModuleError, validateModules, type CreateIngressAppInput } from '../src/ingress/app'
import { capabilityFromLocals, signCapability } from '../src/ingress/capability'
import type { IngressConfig, IngressContext, IngressLogger, IngressModule } from '../src/ingress/types'
import { initDb } from '../src/db'

const MASTER = 'master-token-0123456789abcdef0123456789'
const NOTIFY_TOKEN = 'notify-token-0123456789abcdef0123456789'
const KEY = 'signing-key-0123456789abcdef012345678901'
const PAYLOAD = 'AbCdEfGhIjKlMnOp_-012345'
const NOW = new Date('2030-01-01T00:00:00.000Z')
const NOW_S = NOW.getTime() / 1000
const CAP = signCapability({ signingKey: KEY, moduleId: 'notify', payload: PAYLOAD, expiresAt: NOW_S + 600 })
const CAP_SIG = CAP.split('.')[2]
const AUTH = { authorization: `Bearer ${MASTER}` }
const KIB = 1024

const CONFIG: IngressConfig = {
  host: '127.0.0.1',
  port: 3334,
  trustProxy: false,
  tokens: { master: MASTER, perModule: new Map([['notify', NOTIFY_TOKEN]]) },
  signingKey: KEY,
}

let db: ReturnType<typeof initDb>
let logs: string[]
let calls: string[]
let contexts: Map<string, IngressContext>

const log: IngressLogger = {
  info: (m) => void logs.push(m),
  warn: (m) => void logs.push(m),
  // Prints the second argument the way console.error would, properties included.
  error: (m, err) => void logs.push(`${m} ${err instanceof Error ? `${err.stack} ${JSON.stringify(err)}` : String(err ?? '')}`),
}

const notify: IngressModule = {
  id: 'notify',
  capabilityPaths: { prefix: '/a', methods: ['GET', 'POST'] },
  mount(router, ctx) {
    contexts.set('notify', ctx)
    const handle: RequestHandler = (req, res) => {
      calls.push('notify')
      res.json({ capability: capabilityFromLocals(res), body: req.body ?? null })
    }
    router.all('/a/:capability', handle)
    router.get('/boom/:capability', async (req) => {
      throw new Error(`failed on ${req.originalUrl} with ${MASTER} and ${NOTIFY_TOKEN} and ${KEY}`)
    })
  },
}

const hook: IngressModule = {
  id: 'hook',
  tokenHeader: 'x-hook-token',
  bodyLimitBytes: 128 * KIB,
  mount(router, ctx) {
    contexts.set('hook', ctx)
    router.post('/echo', (req, res) => {
      calls.push('hook')
      const body: unknown = req.body
      res.json({ type: typeof body, size: JSON.stringify(body ?? null).length, body: body ?? null })
    })
    router.get('/throw', () => {
      calls.push('throw')
      throw Object.assign(new Error('secret database detail'), { status: 400, body: 'raw-request-body' })
    })
    router.get('/half', (_req, res, next) => {
      res.write('partial')
      next(new Error('failed after headers'))
    })
    router.get('/bare', async () => {
      throw Object.create(null)
    })
    router.get('/odd', () => {
      throw Object.assign(new Error('x'), { stack: Object.create(null), message: Object.create(null) })
    })
    router.get('/item/:name', (req, res) => void res.json({ name: req.params['name'] }))
  },
}

const plain: IngressModule = {
  id: 'plain',
  mount(router) {
    router.post('/echo', (req, res) => {
      calls.push('plain')
      res.json({ body: req.body ?? null })
    })
  },
}

const build = (over: Partial<CreateIngressAppInput> = {}) =>
  createIngressApp({
    config: CONFIG,
    modules: [notify, hook, plain],
    db,
    log,
    env: { HOOK_SETTING: 'on' },
    now: () => NOW,
    ...over,
  })

function expectHeaders(headers: Record<string, unknown>): void {
  expect(headers['cache-control']).toBe('no-store')
  expect(headers['x-content-type-options']).toBe('nosniff')
  expect(headers['referrer-policy']).toBe('no-referrer')
  expect(headers['x-powered-by']).toBeUndefined()
}

function expectNoSecretsLogged(): void {
  const all = logs.join('\n')
  for (const secret of [MASTER, NOTIFY_TOKEN, KEY, CAP, CAP_SIG, PAYLOAD]) expect(all).not.toContain(secret)
}

beforeEach(() => {
  db = initDb(':memory:')
  logs = []
  calls = []
  contexts = new Map()
})
afterEach(() => {
  if (db.open) db.close()
})

describe('health and ping', () => {
  it('serves health without a token while the archive answers', async () => {
    const reply = await request(build()).get('/healthz')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ status: 'ok' })
    expectHeaders(reply.headers)
  })

  it('reports unavailable when the archive is closed', async () => {
    const app = build()
    db.close()
    const reply = await request(app).get('/healthz')
    expect(reply.status).toBe(503)
    expect(reply.body).toEqual({ status: 'unavailable' })
    expectHeaders(reply.headers)
  })

  it('requires a token for ping', async () => {
    const app = build()
    const denied = await request(app).get('/v1/ping')
    expect(denied.status).toBe(401)
    expect(denied.body).toEqual({ error: 'unauthorized' })
    expectHeaders(denied.headers)
    const allowed = await request(app).get('/v1/ping').set(AUTH)
    expect(allowed.status).toBe(200)
    expect(allowed.body).toEqual({ ok: true })
    expectHeaders(allowed.headers)
  })

  it('logs a rejection with a single [ingress] prefix', async () => {
    await request(build()).get('/v1/ping')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/^\[ingress\] auth rejected GET \/v1\/ping from [0-9a-f.:]+ reason=missing$/)
  })

  it.each(['/nope', '/', '/v1', '/v1/unknown/x', '/healthz/', '/HEALTHZ', '/v1/ping/', '/v1/Ping'])(
    'answers 401 then 404 on the unmatched path %s',
    async (path) => {
      const app = build()
      expect((await request(app).get(path)).status).toBe(401)
      const reply = await request(app).get(path).set(AUTH)
      expect(reply.status).toBe(404)
      expect(reply.body).toEqual({ error: 'not_found' })
      expectHeaders(reply.headers)
    },
  )

  it.each(['head', 'post'] as const)('opens health to GET only, not %s', async (method) => {
    expect((await request(build())[method]('/healthz')).status).toBe(401)
  })

  it('serves only health and ping with an empty registration list', async () => {
    const app = build({ modules: [] })
    expect((await request(app).get('/healthz')).status).toBe(200)
    expect((await request(app).get('/v1/ping').set(AUTH)).status).toBe(200)
    expect((await request(app).post('/v1/notify/a/x').set(AUTH)).status).toBe(404)
    expect((await request(app).get(`/v1/notify/a/${CAP}`)).status).toBe(401)
    expectNoSecretsLogged()
  })
})

describe('module mounting', () => {
  it('gives each module the archive, the injected env, the clock and a prefixed logger', () => {
    const env = { HOOK_SETTING: 'on' }
    build({ env })
    const ctx = contexts.get('hook')!
    expect(ctx.db).toBe(db)
    expect(ctx.env).toBe(env)
    expect(ctx.now()).toBe(NOW)
    ctx.log.info('one')
    ctx.log.warn('two')
    ctx.log.error('three', 'cause')
    expect(logs).toEqual(['[ingress:hook] one', '[ingress:hook] two', '[ingress:hook] three cause'])
  })

  it('defaults the clock to the current time', () => {
    build({ now: undefined })
    expect(Math.abs(contexts.get('hook')!.now().getTime() - Date.now())).toBeLessThan(5000)
  })

  it('parses JSON and form bodies for the module', async () => {
    const app = build()
    const json = await request(app).post('/v1/plain/echo').set(AUTH).send({ a: 1 })
    expect(json.body).toEqual({ body: { a: 1 } })
    const form = await request(app).post('/v1/plain/echo').set(AUTH).type('form').send('a=1&b=two')
    expect(form.body).toEqual({ body: { a: '1', b: 'two' } })
    expectHeaders(form.headers)
  })

  it('matches module paths case-sensitively and strictly', async () => {
    const app = build()
    for (const path of ['/v1/Plain/echo', '/v1/plain/Echo', '/v1/plain/echo/']) {
      expect((await request(app).post(path).set(AUTH)).status).toBe(404)
    }
    expect(calls).toEqual([])
  })

  it('accepts a module token only on its module', async () => {
    const app = build()
    const token = { authorization: `Bearer ${NOTIFY_TOKEN}` }
    expect((await request(app).get('/v1/notify/a/x').set(token)).status).toBe(200)
    expect((await request(app).post('/v1/plain/echo').set(token)).status).toBe(401)
  })

  it('accepts the declared module header', async () => {
    const reply = await request(build()).post('/v1/hook/echo').set('x-hook-token', MASTER).send({})
    expect(reply.status).toBe(200)
  })

  it('uses the forwarded client address only when the proxy is trusted', async () => {
    const forwarded = { 'x-forwarded-for': '203.0.113.9' }
    await request(build()).get('/v1/ping').set(forwarded)
    await request(build({ config: { ...CONFIG, trustProxy: true } })).get('/v1/ping').set(forwarded)
    expect(logs[0]).not.toContain('203.0.113.9')
    expect(logs[1]).toContain(' from 203.0.113.9 ')
  })
})

describe('body limits', () => {
  const big = (bytes: number) => JSON.stringify({ a: 'x'.repeat(bytes) })
  const post = (path: string, type: string, body: string) =>
    request(build()).post(path).set(AUTH).set('content-type', type).send(body)

  it.each([
    ['application/json', big(64 * KIB)],
    ['application/x-www-form-urlencoded', `a=${'x'.repeat(64 * KIB)}`],
    ['application/octet-stream', 'x'.repeat(64 * KIB + 1)],
    ['text/plain', 'x'.repeat(64 * KIB + 1)],
  ])('rejects an oversized %s body with 413 before the handler', async (type, body) => {
    const reply = await post('/v1/plain/echo', type, body)
    expect(reply.status).toBe(413)
    expect(reply.body).toEqual({ error: 'payload_too_large' })
    expect(calls).toEqual([])
    expectHeaders(reply.headers)
  })

  it('applies the 64 KiB default, and a declared limit to its module only', async () => {
    expect((await post('/v1/plain/echo', 'application/json', big(63 * KIB))).status).toBe(200)
    expect((await post('/v1/hook/echo', 'application/json', big(100 * KIB))).status).toBe(200)
    expect((await post('/v1/hook/echo', 'application/json', big(128 * KIB))).status).toBe(413)
  })

  it('applies the limit to the inflated size', async () => {
    const reply = await request(build())
      .post('/v1/plain/echo')
      .set(AUTH)
      .set('content-type', 'application/json')
      .set('content-encoding', 'gzip')
      .serialize((body) => body)
      .send(gzipSync(big(100 * KIB)) as unknown as string)
    expect(reply.status).toBe(413)
    expect(calls).toEqual([])
  })

  it('leaves the body unset for other content types within the limit', async () => {
    const reply = await post('/v1/plain/echo', 'text/plain', 'hello')
    expect(reply.status).toBe(200)
    expect(reply.body).toEqual({ body: null })
  })

  it.each([
    ['unparsable JSON', 'application/json', '{"a":'],
    ['an unsupported charset', 'application/json; charset=latin9', '{}'],
  ])('answers %s with invalid_body before the handler', async (_name, type, body) => {
    const reply = await post('/v1/plain/echo', type, body)
    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({ error: 'invalid_body' })
    expect(calls).toEqual([])
    expect(logs).toEqual([])
    expectHeaders(reply.headers)
  })

  it('does not parse a body before authentication', async () => {
    const reply = await request(build()).post('/v1/plain/echo').set('content-type', 'application/json').send('{"a":')
    expect(reply.status).toBe(401)
  })
})

describe('handler errors', () => {
  it('answers 500 without details, logs the module id and keeps serving', async () => {
    const app = build()
    const reply = await request(app).get('/v1/hook/throw?x=1').set(AUTH)
    expect(reply.status).toBe(500)
    expect(reply.body).toEqual({ error: 'internal_error' })
    expect(reply.text).not.toContain('secret database detail')
    expectHeaders(reply.headers)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/^\[ingress:hook\] request failed: GET \/v1\/hook\/throw Error: secret database detail\n\s+at /)
    expect(logs[0]).not.toContain('raw-request-body')
    expect((await request(app).get('/v1/ping').set(AUTH)).status).toBe(200)
  })

  it('redacts the capability and configured secrets from error logs', async () => {
    const reply = await request(build()).get(`/v1/notify/boom/${CAP}?token=${MASTER}`).set(AUTH)
    expect(reply.status).toBe(500)
    expect(logs[0]).toContain('[ingress:notify] request failed: GET /v1/notify/boom/<capability>')
    expectNoSecretsLogged()
  })

  it('drops the connection, without printing the stack elsewhere, when headers were sent', async () => {
    const app = build()
    await expect(request(app).get('/v1/hook/half').set(AUTH)).rejects.toThrow()
    expect(logs[0]).toContain('[ingress:hook] request failed: GET /v1/hook/half')
    expect((await request(app).get('/v1/ping').set(AUTH)).status).toBe(200)
  })

  it('answers a thrown value without a string form with the fixed 500, logged once', async () => {
    const app = build()
    const reply = await request(app).get('/v1/hook/bare').set(AUTH)
    expect(reply.status).toBe(500)
    expect(reply.text).toBe('{"error":"internal_error"}')
    expectHeaders(reply.headers)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/^\[ingress:hook\] request failed/)
    expect((await request(app).get('/v1/ping').set(AUTH)).status).toBe(200)
  })

  it('answers an error with a non-string stack and message with the fixed 500', async () => {
    const reply = await request(build()).get('/v1/hook/odd').set(AUTH)
    expect(reply.status).toBe(500)
    expect(reply.text).toBe('{"error":"internal_error"}')
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/^\[ingress:hook\] request failed/)
  })

  it('answers the fixed 500 when the logger throws', async () => {
    const broken: IngressLogger = {
      ...log,
      error: () => {
        throw new Error('log sink is gone')
      },
    }
    const reply = await request(build({ log: broken })).get('/v1/hook/throw').set(AUTH)
    expect(reply.status).toBe(500)
    expect(reply.text).toBe('{"error":"internal_error"}')
  })

  it('runs Express in production mode, whatever NODE_ENV says', () => {
    expect(build().get('env')).toBe('production')
  })

  it('answers an undecodable path parameter with 400 and logs nothing', async () => {
    const reply = await request(build()).get('/v1/hook/item/%E0%A4%A').set(AUTH)
    expect(reply.status).toBe(400)
    expect(reply.body).toEqual({ error: 'bad_request' })
    expect(logs).toEqual([])
  })
})

describe('signed capability paths', () => {
  it.each(['get', 'post'] as const)('lets a handler read the verified capability on %s', async (method) => {
    const reply = await request(build())[method](`/v1/notify/a/${CAP}`)
    expect(reply.status).toBe(200)
    expect(reply.body.capability).toEqual({ moduleId: 'notify', payload: PAYLOAD, expiresAt: NOW_S + 600 })
    expectHeaders(reply.headers)
  })

  it('leaves the capability unset for a header token', async () => {
    const reply = await request(build()).get(`/v1/notify/a/${CAP}`).set(AUTH)
    expect(reply.body.capability).toBeNull()
  })

  it('verifies with the shared clock', async () => {
    const app = build({ now: () => new Date((NOW_S + 600) * 1000) })
    expect((await request(app).get(`/v1/notify/a/${CAP}`)).status).toBe(401)
    expect(logs[0]).toContain('reason=capability-expired')
  })

  it('answers 401, not 413, to an oversized body with a bad capability', async () => {
    const reply = await request(build())
      .post(`/v1/notify/a/${CAP.slice(0, -2)}`)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ a: 'x'.repeat(100 * KIB) }))
    expect(reply.status).toBe(401)
    expect(calls).toEqual([])
    expect(logs[0]).toContain('/v1/notify/a/<capability> ')
    expectNoSecretsLogged()
    expectHeaders(reply.headers)
  })

  it('authenticates nothing by capability without a signing key', async () => {
    const app = build({ config: { ...CONFIG, signingKey: null } })
    expect((await request(app).get(`/v1/notify/a/${CAP}`)).status).toBe(401)
    expectNoSecretsLogged()
  })

  it('answers an absolute-form target without logging its authority', async () => {
    const reply = await sendRaw(`http://user:${MASTER}@host.test/v1/ping`)
    expect(reply).toContain('401 Unauthorized')
    expect(logs[0]).toContain('auth rejected GET /v1/ping from ')
    expectNoSecretsLogged()
  })
})

/** Sends the request target exactly as written and returns the whole response. */
async function sendRaw(target: string, headers: Record<string, string> = {}): Promise<string> {
  const server = build().listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const lines = Object.entries({ Host: 'a', Connection: 'close', ...headers }).map(([k, v]) => `${k}: ${v}\r\n`)
  const reply = await new Promise<string>((resolve) => {
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1', () =>
      socket.end(`GET ${target} HTTP/1.1\r\n${lines.join('')}\r\n`))
    let data = ''
    socket.on('data', (chunk) => (data += chunk))
    socket.on('close', () => resolve(data))
  })
  server.close()
  return reply
}

describe('unusual request targets', () => {
  function expectRawHeaders(reply: string): void {
    expect(reply).toMatch(/\r\nCache-Control: no-store\r\n/i)
    expect(reply).toMatch(/\r\nX-Content-Type-Options: nosniff\r\n/i)
    expect(reply).toMatch(/\r\nReferrer-Policy: no-referrer\r\n/i)
    expect(reply).not.toMatch(/x-powered-by/i)
  }

  it.each(['foo://host', 'mailto://a@b', 'http://[', '*'])(
    'puts the target %s through authentication, then 404',
    async (target) => {
      const denied = await sendRaw(target)
      expect(denied).toMatch(/^HTTP\/1\.1 401 /)
      expect(denied.endsWith('{"error":"unauthorized"}')).toBe(true)
      expectRawHeaders(denied)
      const allowed = await sendRaw(target, AUTH)
      expect(allowed).toMatch(/^HTTP\/1\.1 404 /)
      expect(allowed.endsWith('{"error":"not_found"}')).toBe(true)
      expectRawHeaders(allowed)
      expectNoSecretsLogged()
    },
  )

  it('serves health on an absolute-form target', async () => {
    const reply = await sendRaw('http://h/healthz')
    expect(reply).toMatch(/^HTTP\/1\.1 200 /)
    expectRawHeaders(reply)
  })
})

describe('validateModules', () => {
  const mod = (over: Record<string, unknown>): IngressModule =>
    ({ id: 'good', mount: () => {}, ...over }) as unknown as IngressModule

  const refused = (modules: IngressModule[], moduleId: string): void => {
    for (const run of [() => validateModules(modules), () => build({ modules })]) {
      let caught: unknown
      try {
        run()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(IngressModuleError)
      expect((caught as IngressModuleError).moduleId).toBe(moduleId)
      expect((caught as IngressModuleError).message).toContain(JSON.stringify(moduleId))
    }
  }

  it.each(['', 'a', 'Upper', '1abc', '-abc', 'under_score', 'with/slash', 'a'.repeat(33), 'ping'])(
    'refuses the id %j',
    (id) => refused([mod({ id })], id),
  )

  it.each([
    ['a number', 12],
    ['an array', ['good']],
    ['undefined', undefined],
    ['an object without a string form', Object.create(null)],
  ])('refuses %s as the id', (_name, id) => {
    expect(() => validateModules([mod({ id })])).toThrow(IngressModuleError)
  })

  it('refuses a null capability declaration', () => refused([mod({ capabilityPaths: null })], 'good'))

  it('refuses a duplicate id', () => refused([mod({}), mod({})], 'good'))

  it.each(['', 'X-Token', 'authorization', 'bad header', 'colon:', 'é'])('refuses the token header %j', (tokenHeader) =>
    refused([mod({ tokenHeader })], 'good'))

  it.each([0, -1, 1.5, Number.NaN, 1048577, Number.POSITIVE_INFINITY, '100'])(
    'refuses the body limit %j',
    (bodyLimitBytes) => refused([mod({ bodyLimitBytes })], 'good'),
  )

  it.each([
    ['no leading slash', { prefix: 'a', methods: ['GET'] }],
    ['an empty prefix', { prefix: '/', methods: ['GET'] }],
    ['two segments', { prefix: '/a/b', methods: ['GET'] }],
    ['a path parameter', { prefix: '/:a', methods: ['GET'] }],
    ['a long prefix', { prefix: `/${'a'.repeat(17)}`, methods: ['GET'] }],
    ['no methods', { prefix: '/a', methods: [] }],
    ['a missing method list', { prefix: '/a' }],
    ['PUT', { prefix: '/a', methods: ['GET', 'PUT'] }],
    ['a lowercase method', { prefix: '/a', methods: ['get'] }],
    ['a duplicate method', { prefix: '/a', methods: ['GET', 'GET'] }],
  ])('refuses a capability declaration with %s', (_name, capabilityPaths) =>
    refused([mod({ capabilityPaths })], 'good'))

  it('accepts the boundary values', () => {
    expect(() =>
      validateModules([
        mod({ id: 'ab' }),
        mod({ id: `a${'-'.repeat(31)}`, bodyLimitBytes: 1 }),
        mod({
          id: 'full',
          tokenHeader: 'x-telegram-bot-api-secret-token',
          bodyLimitBytes: 1048576,
          capabilityPaths: { prefix: `/${'a'.repeat(16)}`, methods: ['POST', 'GET'] },
        }),
      ]),
    ).not.toThrow()
  })
})
