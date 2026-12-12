import request from 'supertest'
import { beforeEach, describe, expect, it } from 'vitest'
import { createIngressApp } from '../src/ingress/app'
import { INGRESS_MODULES } from '../src/ingress/modules'
import type { IngressConfig, IngressLogger } from '../src/ingress/types'
import { initDb } from '../src/db'
import { presenceIngressModule } from '../src/presence/ingress-module'
import { countFixes, latestFixes } from '../src/presence/store'
import { PresenceConfigError } from '../src/presence/types'

const MASTER = 'master-token-0123456789abcdef0123456789'
const PRESENCE_TOKEN = 'presence-token-0123456789abcdef01234567'
const NOW = new Date('2030-01-01T00:00:00.000Z')
const NOW_S = NOW.getTime() / 1000
const CONFIG: IngressConfig = {
  host: '127.0.0.1',
  port: 3334,
  trustProxy: false,
  tokens: { master: MASTER, perModule: new Map([['presence', PRESENCE_TOKEN]]) },
  signingKey: null,
}
// Distinctive digits, so a leak into a log line is easy to spot.
const LAT = 12.345678
const LON = 23.456789

let db: ReturnType<typeof initDb>
let logs: string[]
const log: IngressLogger = {
  info: (m) => void logs.push(m),
  warn: (m) => void logs.push(m),
  error: (m, err) => void logs.push(`${m} ${String(err ?? '')}`),
}

const app = (env: NodeJS.ProcessEnv = {}) =>
  createIngressApp({ config: CONFIG, modules: [presenceIngressModule], db, log, env, now: () => NOW })
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
const location = (extra: Record<string, unknown> = {}) => ({
  _type: 'location',
  lat: LAT,
  lon: LON,
  acc: 15,
  tst: NOW_S - 30,
  tid: 'ph',
  batt: 77,
  SSID: 'net',
  ...extra,
})

beforeEach(() => {
  db = initDb(':memory:')
  logs = []
})

describe('registration', () => {
  it('is in the ingress module list with id presence and a 16 KiB body limit', () => {
    expect(INGRESS_MODULES).toContain(presenceIngressModule)
    expect(presenceIngressModule).toMatchObject({ id: 'presence', bodyLimitBytes: 16_384 })
    expect(presenceIngressModule.tokenHeader).toBeUndefined()
  })
})

describe('POST /v1/presence/owntracks', () => {
  it('records a fix for Basic auth with any username and the token as password (1.1, 1.2)', async () => {
    const res = await request(app())
      .post('/v1/presence/owntracks')
      .set('authorization', basic('anyone', PRESENCE_TOKEN))
      .set('x-limit-d', 'phone1')
      .send(location())
    expect([res.status, res.body]).toEqual([200, []])
    expect(latestFixes(db).phone).toMatchObject({
      lat: LAT,
      lon: LON,
      accuracy_m: 15,
      at: NOW_S - 30,
      received_at: NOW_S,
      source: 'owntracks',
      source_device: 'phone1',
    })
  })

  it('accepts the master token too, as Bearer', async () => {
    const res = await request(app()).post('/v1/presence/owntracks').set('authorization', `Bearer ${MASTER}`).send(location())
    expect(res.status).toBe(200)
  })

  it('leaves a wrong password to the ingress: 401 and nothing stored', async () => {
    const res = await request(app()).post('/v1/presence/owntracks').set('authorization', basic('u', 'wrong')).send(location())
    expect(res.status).toBe(401)
    expect(countFixes(db)).toEqual({ phone: 0, laptop: 0 })
  })

  it('acknowledges a transition and an empty body with [] and stores nothing (1.3)', async () => {
    const a = app()
    const auth = basic('u', PRESENCE_TOKEN)
    expect((await request(a).post('/v1/presence/owntracks').set('authorization', auth).send({ _type: 'transition', event: 'enter' })).body).toEqual([])
    const empty = await request(a).post('/v1/presence/owntracks').set('authorization', auth)
    expect([empty.status, empty.body]).toEqual([200, []])
    expect(countFixes(db)).toEqual({ phone: 0, laptop: 0 })
    expect(logs).toContain('[ingress:presence] ignored owntracks type=transition reason=not-location')
  })

  it('answers 400 naming the invalid field (1.4)', async () => {
    const res = await request(app()).post('/v1/presence/owntracks').set('authorization', basic('u', PRESENCE_TOKEN)).send(location({ lat: 95 }))
    expect([res.status, res.body]).toEqual([400, { error: 'invalid_location', field: 'lat' }])
    expect(countFixes(db).phone).toBe(0)
  })

  it('is silent about a duplicate (1.5)', async () => {
    const a = app()
    const auth = basic('u', PRESENCE_TOKEN)
    await request(a).post('/v1/presence/owntracks').set('authorization', auth).send(location())
    const again = await request(a).post('/v1/presence/owntracks').set('authorization', auth).send(location({ lat: 13 }))
    expect([again.status, again.body]).toEqual([200, []])
    expect(countFixes(db).phone).toBe(1)
  })

  it('ignores an unconfigured device and logs a warning naming it (1.7)', async () => {
    const res = await request(app({ KHIPU_PRESENCE_PHONE_DEVICE: 'phone1' }))
      .post('/v1/presence/owntracks?d=tablet')
      .set('authorization', basic('u', PRESENCE_TOKEN))
      .send(location())
    expect([res.status, res.body]).toEqual([200, []])
    expect(countFixes(db).phone).toBe(0)
    expect(logs.some((l) => l.includes('reason=unknown-device') && l.includes('device=tablet'))).toBe(true)
  })

  it('rejects a body over 16 KiB at the ingress', async () => {
    const res = await request(app())
      .post('/v1/presence/owntracks')
      .set('authorization', basic('u', PRESENCE_TOKEN))
      .send(location({ pad: 'x'.repeat(17 * 1024) }))
    expect(res.status).toBe(413)
  })
})

describe('POST /v1/presence/report', () => {
  const auth = { authorization: `Bearer ${PRESENCE_TOKEN}` }
  const report = (extra: Record<string, unknown> = {}) => ({ device: 'laptop', lat: LAT, lon: LON, accuracy_m: 50, tz: 'Europe/Paris', ...extra })

  it('records, then reports a duplicate (2.1, 2.5)', async () => {
    const a = app()
    const first = await request(a).post('/v1/presence/report').set(auth).send(report({ at: NOW_S - 5 }))
    expect([first.status, first.body]).toEqual([200, { ok: true, recorded: true }])
    const second = await request(a).post('/v1/presence/report').set(auth).send(report({ at: NOW_S - 5 }))
    expect(second.body).toEqual({ ok: true, recorded: false, reason: 'duplicate' })
    expect(latestFixes(db).laptop).toMatchObject({ source: 'report', tz: 'Europe/Paris', at: NOW_S - 5 })
  })

  it('uses the receive time when at is omitted (2.2)', async () => {
    await request(app()).post('/v1/presence/report').set(auth).send(report())
    expect(latestFixes(db).laptop?.at).toBe(NOW_S)
  })

  it('reports a too-old fix without storing it (2.4)', async () => {
    const res = await request(app()).post('/v1/presence/report').set(auth).send(report({ at: NOW_S - 8 * 86_400 }))
    expect(res.body).toEqual({ ok: true, recorded: false, reason: 'too_old' })
    expect(countFixes(db).laptop).toBe(0)
  })

  it('answers 400 naming the invalid field (2.3)', async () => {
    const res = await request(app()).post('/v1/presence/report').set(auth).send(report({ device: 'watch' }))
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ error: 'invalid_report', field: 'device' })
  })
})

describe('privacy and settings', () => {
  it('never logs coordinates (5.6)', async () => {
    const a = app()
    await request(a).post('/v1/presence/owntracks').set('authorization', basic('u', PRESENCE_TOKEN)).send(location())
    await request(a).post('/v1/presence/owntracks').set('authorization', basic('u', PRESENCE_TOKEN)).send(location())
    await request(a).post('/v1/presence/owntracks').set('authorization', basic('u', PRESENCE_TOKEN)).send(location({ lon: 999 }))
    await request(a).post('/v1/presence/report').set('authorization', `Bearer ${PRESENCE_TOKEN}`).send({ device: 'laptop', lat: LAT, lon: LON })
    expect(logs.length).toBeGreaterThanOrEqual(4)
    const text = logs.join('\n')
    expect(text).not.toMatch(/12\.34|23\.45|345678|456789/)
    expect(logs).toContain(`[ingress:presence] fix phone owntracks device=ph at=${new Date((NOW_S - 30) * 1000).toISOString()}`)
  })

  it('reads settings from the context env, never the process env (D4)', () => {
    const before = process.env['KHIPU_PRESENCE_TOGETHER_M']
    process.env['KHIPU_PRESENCE_TOGETHER_M'] = 'not-a-number'
    try {
      expect(() => app({})).not.toThrow()
    } finally {
      if (before === undefined) delete process.env['KHIPU_PRESENCE_TOGETHER_M']
      else process.env['KHIPU_PRESENCE_TOGETHER_M'] = before
    }
    let error: unknown
    try {
      app({ KHIPU_PRESENCE_TOGETHER_M: 'not-a-number' })
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(PresenceConfigError)
    expect((error as PresenceConfigError).problems).toEqual(['KHIPU_PRESENCE_TOGETHER_M must be an integer from 1 to 100000'])
  })

  it('honours a valid setting from the context env', async () => {
    const res = await request(app({ KHIPU_PRESENCE_RETENTION_DAYS: '1' }))
      .post('/v1/presence/report')
      .set('authorization', `Bearer ${PRESENCE_TOKEN}`)
      .send({ device: 'phone', lat: LAT, lon: LON, at: NOW_S - 2 * 86_400 })
    expect(res.body).toEqual({ ok: true, recorded: false, reason: 'too_old' })
  })
})
