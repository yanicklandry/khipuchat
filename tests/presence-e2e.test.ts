import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initDb } from '../src/db'
import { createIngressApp } from '../src/ingress/app'
import type { IngressConfig } from '../src/ingress/types'
import { presenceIngressModule } from '../src/presence/ingress-module'
import { handleGetPresence } from '../src/presence/query'
import { dispatchTool } from '../src/tool-registry'
import { createApp } from '../src/web/server'

// Ingest through the ingress, read through the tool dispatcher and the web route (8.1, 8.3, 9.1, 10.1).

const TOKEN = 'presence-token-0123456789abcdef01234567'
const CONFIG: IngressConfig = {
  host: '127.0.0.1',
  port: 3334,
  trustProxy: false,
  tokens: { master: TOKEN, perModule: new Map() },
  signingKey: null,
}
const T0 = new Date('2030-01-01T12:00:00.000Z')
const T0_S = T0.getTime() / 1000
const PLACES = 'base=10,20,500,Europe/Paris'
const SETTINGS = ['KHIPU_PRESENCE_PLACES', 'KHIPU_PRESENCE_LLM_PRECISION', 'WEB_USER', 'WEB_PASS'] as const
const saved: Partial<Record<string, string | undefined>> = {}

let db: ReturnType<typeof initDb>

beforeEach(() => {
  for (const name of SETTINGS) saved[name] = process.env[name]
  for (const name of SETTINGS) delete process.env[name]
  process.env['KHIPU_PRESENCE_PLACES'] = PLACES
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  db = initDb(':memory:')
})

afterEach(() => {
  vi.useRealTimers()
  for (const name of SETTINGS) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
})

const rowCount = () => (db.prepare('SELECT COUNT(*) AS n FROM device_locations').get() as { n: number }).n

describe('presence end to end', () => {
  it('ingests a phone and a laptop fix 50 m apart and every surface reports together at the place', async () => {
    const ingress = createIngressApp({
      config: CONFIG,
      modules: [presenceIngressModule],
      db,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      env: { KHIPU_PRESENCE_PLACES: PLACES },
      now: () => new Date(),
    })
    const basic = `Basic ${Buffer.from(`me:${TOKEN}`).toString('base64')}`
    const phone = await request(ingress)
      .post('/v1/presence/owntracks')
      .set('authorization', basic)
      .send({ _type: 'location', lat: 10.0001, lon: 20.0001, acc: 10, tst: T0_S - 60, tid: 'ph' })
    expect([phone.status, phone.body]).toEqual([200, []])
    const laptop = await request(ingress)
      .post('/v1/presence/report')
      .set('authorization', `Bearer ${TOKEN}`)
      .send({ device: 'laptop', lat: 10.0001 + 50 / 111_195, lon: 20.0001, accuracy_m: 20, tz: 'Europe/Paris', source: 'laptop-agent' })
    expect(laptop.body).toEqual({ ok: true, recorded: true })
    expect(rowCount()).toBe(2)

    const tool = (await dispatchTool('get_presence', {})) as Record<string, unknown>
    expect(tool).toMatchObject({
      precision: 'coarse',
      together: true,
      unknown_reasons: [],
      distance_m: 50,
      place: 'base',
      local_time: { timezone: 'Europe/Paris', source: 'place', display: 'Tue 13:00' },
      phone: { role: 'phone', place: 'base', age_s: 60, stale: false },
      laptop: { role: 'laptop', place: 'base', age_s: 0, stale: false },
      summary: 'Phone and laptop together at base. Local time Tue 13:00 (Europe/Paris).',
    })
    expect(JSON.stringify(tool)).not.toMatch(/10\.000|20\.000|"lat"|"lon"|accuracy/)

    const web = await request(createApp()).get('/api/presence')
    expect([web.status, web.body]).toEqual([200, tool])

    // Past the laptop's 30 minute limit: unknown with the laptop stale reason.
    vi.setSystemTime(new Date(T0.getTime() + 31 * 60_000))
    const later = (await dispatchTool('get_presence', {})) as Record<string, unknown>
    expect(later).toMatchObject({ together: 'unknown', unknown_reasons: ['laptop_stale'], stale: ['laptop'] })
    expect(rowCount()).toBe(2)
  })
})

describe('GET /api/presence', () => {
  it('is coarse by default, precise on request, and rejects other precision values (8.3, 9.5)', async () => {
    const app = createApp()
    const coarse = await request(app).get('/api/presence')
    expect(coarse.status).toBe(200)
    expect(coarse.body).toEqual(handleGetPresence({ surface: 'operator' }))
    expect(coarse.body).toMatchObject({ together: 'unknown', unknown_reasons: ['phone_missing', 'laptop_missing'] })

    // Precise needs the web login to be set: without it anyone on the network could read coordinates.
    const open = await request(app).get('/api/presence?precision=precise')
    expect([open.status, open.body]).toEqual([403, { error: 'precise_requires_auth' }])
    process.env['WEB_USER'] = 'u'
    process.env['WEB_PASS'] = 'p'
    const precise = await request(createApp()).get('/api/presence?precision=precise').auth('u', 'p')
    expect(precise.status).toBe(200)
    expect(precise.body).toEqual(handleGetPresence({ surface: 'operator', precision: 'precise' }))

    const bad = await request(createApp()).get('/api/presence?precision=exact').auth('u', 'p')
    expect([bad.status, bad.body]).toEqual([400, { error: 'invalid_precision' }])
  })

  it('answers 500 with the problem list on an invalid setting', async () => {
    process.env['KHIPU_PRESENCE_LLM_PRECISION'] = 'nope'
    const res = await request(createApp()).get('/api/presence')
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: 'presence_config', problems: ['KHIPU_PRESENCE_LLM_PRECISION must be coarse or precise'] })
  })

  it('stays behind the web basic auth', async () => {
    process.env['WEB_USER'] = 'u'
    process.env['WEB_PASS'] = 'p'
    expect((await request(createApp()).get('/api/presence')).status).toBe(401)
  })
})
