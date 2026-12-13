import { describe, expect, it } from 'vitest'
import { createHttpPort, isAllowedUrl, isFailure, retryAfterSeconds } from '../src/notify/channels/http'
import { fakeFetch } from './fixtures/notify-fixtures'

describe('notify HTTP port (Req 3.5, 7.5 to 7.7)', () => {
  it('sends JSON and form bodies and returns parsed JSON', async () => {
    const f = fakeFetch(() => ({ json: { id: 'x' } }))
    const http = createHttpPort(f)
    const res = await http.request({ method: 'POST', url: 'https://a.test/', json: { a: 1 }, headers: { Authorization: 'Bearer t' } })
    expect(res).toMatchObject({ status: 200, json: { id: 'x' } })
    await http.request({ method: 'POST', url: 'https://a.test/f', form: { a: 'b c', d: 'é' } })
    expect(f.requests[0]).toMatchObject({ method: 'POST', body: '{"a":1}', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' } })
    expect(f.requests[1]).toMatchObject({ body: 'a=b+c&d=%C3%A9', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
  })

  it('classifies network errors, timeouts, 5xx, 429 with retry-after and 4xx', async () => {
    const cases: Array<[Parameters<typeof fakeFetch>[0], Record<string, unknown>]> = [
      [() => ({ error: 'network' }), { kind: 'transient', detail: 'network', status: null }],
      [() => ({ error: 'timeout' }), { kind: 'transient', detail: 'timeout' }],
      [() => ({ status: 503 }), { kind: 'transient', detail: 'http 503', status: 503 }],
      [() => ({ status: 429, headers: { 'Retry-After': '30' } }), { kind: 'transient', detail: 'http 429', retryAfterS: 30 }],
      [() => ({ status: 400, json: { error: 'secret body text' } }), { kind: 'permanent', detail: 'http 400' }],
      [() => ({ status: 401 }), { kind: 'permanent', detail: 'http 401' }],
    ]
    for (const [route, expected] of cases) {
      const res = await createHttpPort(fakeFetch(route)).request({ method: 'POST', url: 'https://a.test/?token=SECRET', headers: { Authorization: 'Bearer SECRET' } })
      expect(isFailure(res)).toBe(true)
      expect(res).toMatchObject(expected)
      expect((res as { detail: string }).detail).not.toMatch(/SECRET|secret body/)
    }
  })

  it('times out a hanging request', async () => {
    const hang = Object.assign(async (_u: string, init: { signal: AbortSignal }) => new Promise<never>((_r, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason as Error))
    }), { requests: [] })
    const res = await createHttpPort(hang as never, 20).request({ method: 'GET', url: 'https://a.test/' })
    expect(res).toMatchObject({ kind: 'transient', detail: 'timeout' })
  })

  it('rejects non-HTTPS URLs without a request, allowing loopback', async () => {
    const f = fakeFetch()
    const res = await createHttpPort(f).request({ method: 'GET', url: 'http://example.test/' })
    expect(res).toMatchObject({ kind: 'permanent', detail: 'not https' })
    expect(f.requests).toHaveLength(0)
    expect(isAllowedUrl('http://127.0.0.1:8080/')).toBe(true)
    expect(isAllowedUrl('http://localhost/')).toBe(true)
    expect(isAllowedUrl('ftp://x.test/')).toBe(false)
  })

  it('reads Retry-After seconds and dates, capped at one hour', () => {
    expect(retryAfterSeconds('12')).toBe(12)
    expect(retryAfterSeconds('99999')).toBe(3600)
    expect(retryAfterSeconds(new Date(60_000).toUTCString(), 0)).toBe(60)
    expect(retryAfterSeconds(null)).toBeNull()
    expect(retryAfterSeconds('soon')).toBeNull()
  })
})
