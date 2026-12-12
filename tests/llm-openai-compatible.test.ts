import { describe, it, expect } from 'vitest'
import { resolveLlmConfig } from '../src/llm-config'
import { LlmError } from '../src/llm-errors'
import { createOpenAiCompatibleTransport, retryAfterMs } from '../src/llm-openai-compatible'

const KEY = 'sk-live-secret-abc123'
const config = resolveLlmConfig({
  KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_BASE_URL: 'https://api.meta.ai/v1', KHIPU_LLM_MODEL: 'muse-spark-1.3', KHIPU_LLM_API_KEY: KEY,
}).primary

const okBody = JSON.stringify({ choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } })

interface Call { url: string; init: RequestInit }

function scripted(responses: Array<Response | Error>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = []
  let i = 0
  const fn: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    const next = responses[i++]
    if (next === undefined) throw new Error('no scripted response')
    if (next instanceof Error) throw next
    return next
  }
  return { fetch: fn, calls }
}

function noSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = []
  return { sleep: async (ms) => { delays.push(ms) }, delays }
}

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected an LlmError')
}

const req = { messages: [{ role: 'user' as const, content: 'hello' }] }

describe('OpenAI-compatible transport (Req 1.4, 6.2 to 6.4)', () => {
  it('posts to <baseUrl>/chat/completions with JSON and the bearer key', async () => {
    const { fetch, calls } = scripted([new Response(okBody, { status: 200 })])
    const res = await createOpenAiCompatibleTransport(config, { fetch }).complete(req)
    expect(res.message.content).toBe('hi')
    expect(calls[0].url).toBe('https://api.meta.ai/v1/chat/completions')
    expect(calls[0].init.method).toBe('POST')
    const headers = calls[0].init.headers as Record<string, string>
    expect(headers['Authorization']).toBe(`Bearer ${KEY}`)
    expect(headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(String(calls[0].init.body)).model).toBe('muse-spark-1.3')
  })

  it('omits the Authorization header without a key', async () => {
    const noKey = resolveLlmConfig({ KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_BASE_URL: 'http://localhost:8000/v1', KHIPU_LLM_MODEL: 'm' }).primary
    const { fetch, calls } = scripted([new Response(okBody, { status: 200 })])
    await createOpenAiCompatibleTransport(noKey, { fetch }).complete(req)
    expect(calls[0].init.headers as Record<string, string>).not.toHaveProperty('Authorization')
  })

  it('honors Retry-After on 429 and then succeeds', async () => {
    const { fetch, calls } = scripted([new Response('{}', { status: 429, headers: { 'Retry-After': '2' } }), new Response(okBody, { status: 200 })])
    const { sleep, delays } = noSleep()
    await createOpenAiCompatibleTransport(config, { fetch, sleep }).complete(req)
    expect(calls).toHaveLength(2)
    expect(delays).toEqual([2000])
  })

  it('caps the advised delay at 30 seconds', async () => {
    const { fetch } = scripted([new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }), new Response(okBody, { status: 200 })])
    const { sleep, delays } = noSleep()
    await createOpenAiCompatibleTransport(config, { fetch, sleep }).complete(req)
    expect(delays).toEqual([30_000])
  })

  it('gives up with server after three attempts using increasing delays', async () => {
    const { fetch, calls } = scripted([503, 503, 503].map((s) => new Response('{"error":{"message":"busy"}}', { status: s })))
    const { sleep, delays } = noSleep()
    const err = await failure(createOpenAiCompatibleTransport(config, { fetch, sleep, random: () => 0 }).complete(req))
    expect(err.kind).toBe('server')
    expect(calls).toHaveLength(3)
    expect(delays).toEqual([1000, 2000])
  })

  it.each([[400, 'bad_request'], [401, 'auth'], [403, 'permission_denied'], [404, 'model_not_found']])('does not retry %i', async (status, kind) => {
    const { fetch, calls } = scripted([new Response('{"error":{"message":"no"}}', { status }), new Response(okBody, { status: 200 })])
    const err = await failure(createOpenAiCompatibleTransport(config, { fetch, sleep: noSleep().sleep }).complete(req))
    expect(err.kind).toBe(kind)
    expect(calls).toHaveLength(1)
  })

  it('reports a network failure as unreachable without retrying', async () => {
    const { fetch, calls } = scripted([new TypeError('fetch failed')])
    const err = await failure(createOpenAiCompatibleTransport(config, { fetch }).complete(req))
    expect(err.kind).toBe('unreachable')
    expect(calls).toHaveLength(1)
  })

  it('abandons a hanging request after the timeout', async () => {
    const short = { ...config, timeoutMs: 30 }
    const hanging: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })
    const err = await failure(createOpenAiCompatibleTransport(short, { fetch: hanging }).complete(req))
    expect(err.kind).toBe('timeout')
  })

  it('reports a non-JSON success body as invalid_response', async () => {
    const { fetch } = scripted([new Response('<html>', { status: 200 })])
    expect((await failure(createOpenAiCompatibleTransport(config, { fetch }).complete(req))).kind).toBe('invalid_response')
  })

  it('never puts the API key in a thrown message, even when the provider echoes it', async () => {
    const echo = JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } })
    const { fetch } = scripted([new Response(echo, { status: 401 }), new TypeError(`bad ${KEY}`)])
    const t = createOpenAiCompatibleTransport(config, { fetch })
    const first = await failure(t.complete(req))
    const second = await failure(t.complete(req))
    for (const err of [first, second]) {
      expect(err.message).not.toContain(KEY)
      expect(JSON.stringify(err.details)).not.toContain(KEY)
    }
    expect(first.message).toContain('<redacted>')
  })
})

describe('review fixes', () => {
  it('refuses to follow redirects (finding 2)', async () => {
    const { fetch, calls } = scripted([new Response(okBody, { status: 200 })])
    await createOpenAiCompatibleTransport(config, { fetch }).complete(req)
    expect(calls[0].init.redirect).toBe('error')
  })

  it('scrubs the key before truncating a long provider message (finding 4)', async () => {
    const long = JSON.stringify({ error: { message: `${'x'.repeat(280)} invalid key ${KEY}` } })
    const { fetch } = scripted([new Response(long, { status: 401 })])
    const err = await failure(createOpenAiCompatibleTransport(config, { fetch }).complete(req))
    expect(err.message).not.toContain('sk-live')
  })
})

describe('retryAfterMs', () => {
  it('parses seconds and HTTP dates, caps, and ignores junk', () => {
    expect(retryAfterMs('3', 0)).toBe(3000)
    expect(retryAfterMs(null, 0)).toBeNull()
    expect(retryAfterMs('soon', 0)).toBeNull()
    const now = Date.parse('2026-12-12T10:00:00Z')
    expect(retryAfterMs('Sat, 12 Dec 2026 10:00:05 GMT', now)).toBe(5000)
    expect(retryAfterMs('Sat, 12 Dec 2026 11:00:00 GMT', now)).toBe(30_000)
  })
})
