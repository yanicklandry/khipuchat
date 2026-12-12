import { describe, it, expect } from 'vitest'
import { describeReporterError, isLoopbackHost, runLaptopReport, type ReporterDeps } from '../src/presence/reporter'

const TOKEN = 'tok-0123456789abcdef0123456789abcdef'
const NOW = new Date('2026-11-12T19:05:00Z')
const ENV = { KHIPU_PRESENCE_URL: 'https://khipu.example.com/base', KHIPU_PRESENCE_TOKEN: TOKEN, PATH: '/usr/bin' }

function deps(over: Partial<ReporterDeps> = {}, reply: () => Promise<Response> = async () => Response.json({ ok: true, recorded: true })) {
  const requests: { url: string; init: RequestInit }[] = []
  const located: string[] = []
  const base: ReporterDeps = {
    env: ENV,
    exists: (p) => p === '/opt/homebrew/bin/CoreLocationCLI',
    locate: async (bin) => {
      located.push(bin)
      return { ok: true, fix: { lat: 10.5, lon: 20.25, accuracy_m: 40 } }
    },
    fetch: (async (url: URL | string, init?: RequestInit) => {
      requests.push({ url: String(url), init: init ?? {} })
      return reply()
    }) as typeof fetch,
    now: () => NOW,
    timeZone: () => 'Europe/Paris',
    hostname: () => 'my-mac.local',
    ...over,
  }
  return { deps: base, requests, located }
}

describe('runLaptopReport', () => {
  it('posts a laptop report with accuracy, timezone and the agent source (3.1)', async () => {
    const { deps: d, requests, located } = deps()
    expect(await runLaptopReport(d)).toEqual({ ok: true, recorded: true, at: NOW.getTime() / 1000 })
    expect(located).toEqual(['/opt/homebrew/bin/CoreLocationCLI'])
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://khipu.example.com/base/v1/presence/report')
    expect(requests[0].init.method).toBe('POST')
    expect(requests[0].init.headers).toEqual({ 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` })
    expect(JSON.parse(String(requests[0].init.body))).toEqual({
      device: 'laptop',
      lat: 10.5,
      lon: 20.25,
      accuracy_m: 40,
      at: NOW.getTime() / 1000,
      tz: 'Europe/Paris',
      source: 'laptop-agent',
      device_id: 'my-mac.local',
    })
    expect(requests[0].init.signal).toBeInstanceOf(AbortSignal)
    expect(requests[0].init.redirect).toBe('manual')
  })

  it('uses --corelocation over the settings', async () => {
    const { deps: d, located } = deps({ coreLocationBin: '/custom/CLI', exists: () => true })
    await runLaptopReport(d)
    expect(located).toEqual(['/custom/CLI'])
  })

  it('reports a duplicate as not recorded', async () => {
    const { deps: d } = deps({}, async () => Response.json({ ok: true, recorded: false, reason: 'duplicate' }))
    expect(await runLaptopReport(d)).toMatchObject({ ok: true, recorded: false })
  })

  it('refuses plain HTTP to a non-loopback host and sends nothing (3.5)', async () => {
    const { deps: d, requests, located } = deps({ env: { ...ENV, KHIPU_PRESENCE_URL: 'http://khipu.example.com' } })
    expect(await runLaptopReport(d)).toEqual({ ok: false, error: { kind: 'insecure-url', host: 'khipu.example.com' } })
    expect(requests).toEqual([])
    expect(located).toEqual([])
  })

  it('allows plain HTTP to loopback', async () => {
    for (const url of ['http://127.0.0.1:3334', 'http://localhost:3334', 'http://[::1]:3334']) {
      const { deps: d } = deps({ env: { ...ENV, KHIPU_PRESENCE_URL: url } })
      expect((await runLaptopReport(d)).ok).toBe(true)
    }
    expect(isLoopbackHost('127.1.2.3')).toBe(true)
    expect(isLoopbackHost('128.0.0.1')).toBe(false)
  })

  it('sends nothing when no fix was obtained (3.2)', async () => {
    const { deps: d, requests } = deps({ locate: async () => ({ ok: false, error: { kind: 'denied' } }) })
    expect(await runLaptopReport(d)).toEqual({ ok: false, error: { kind: 'location', error: { kind: 'denied' } } })
    expect(requests).toEqual([])
  })

  it('reports a missing tool with the searched paths', async () => {
    const { deps: d, requests } = deps({ exists: () => false })
    const outcome = await runLaptopReport(d)
    expect(outcome).toMatchObject({ ok: false, error: { kind: 'location', error: { kind: 'not-found' } } })
    expect(requests).toEqual([])
  })

  it('reports missing settings as a config error', async () => {
    const { deps: d } = deps({ env: {} })
    expect(await runLaptopReport(d)).toMatchObject({ ok: false, error: { kind: 'config' } })
  })

  it('never reveals the token when the server is unreachable or rejects (3.3)', async () => {
    const unreachable = deps({}, async () => {
      throw new Error(`connect ECONNREFUSED (sent Bearer ${TOKEN})`)
    })
    const down = await runLaptopReport(unreachable.deps)
    expect(down).toMatchObject({ ok: false, error: { kind: 'unreachable' } })
    expect(!down.ok && describeReporterError(down.error)).not.toContain(TOKEN)

    const rejected = deps({}, async () => Response.json({ error: `bad ${TOKEN}` }, { status: 400 }))
    const no = await runLaptopReport(rejected.deps)
    expect(no).toMatchObject({ ok: false, error: { kind: 'rejected', status: 400 } })
    expect(!no.ok && describeReporterError(no.error)).not.toContain(TOKEN)

    const denied = deps({}, async () => Response.json({ error: 'unauthorized' }, { status: 401 }))
    const res = await runLaptopReport(denied.deps)
    expect(!res.ok && describeReporterError(res.error)).toContain('KHIPU_PRESENCE_TOKEN')
  })

  it('refuses a redirect and a 200 that is not the endpoint reply (3.5)', async () => {
    const moved = deps({}, async () => new Response(null, { status: 307, headers: { location: 'http://elsewhere/' } }))
    expect(await runLaptopReport(moved.deps)).toEqual({ ok: false, error: { kind: 'rejected', status: 307, error: 'redirect refused' } })
    const portal = deps({}, async () => new Response('<html>', { status: 200 }))
    expect(await runLaptopReport(portal.deps)).toMatchObject({ ok: false, error: { kind: 'rejected', error: 'unexpected reply' } })
  })

  it('describes a timeout without the token', async () => {
    const slow = deps({}, async () => {
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    })
    const outcome = await runLaptopReport(slow.deps)
    expect(!outcome.ok && describeReporterError(outcome.error)).toBe('Could not reach the khipuchat server: no answer within 15 s')
  })
})
