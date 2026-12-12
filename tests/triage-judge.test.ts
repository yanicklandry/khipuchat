import { describe, it, expect } from 'vitest'
import type { ChatRequest, ChatResponse } from 'ollama'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import type { LlmEnv } from '../src/llm-config'
import type { OllamaChatPort } from '../src/llm-ollama'
import type { TriageConfig } from '../src/triage/config'
import type { TriageContext } from '../src/triage/context'
import { createJudgeClients, createLlmJudge } from '../src/triage/judge'
import { BUDGET_WINDOW_MS, createLlmBudget } from '../src/triage/llm-budget'
import { ADV_REPORT } from './fixtures/triage-fixtures'

describe('llm budget (Req 7.6)', () => {
  it('refuses at the cap and recovers after one hour', () => {
    const b = createLlmBudget(2)
    expect(b.tryConsume(0)).toBe(true)
    expect(b.tryConsume(1000)).toBe(true)
    expect(b.tryConsume(2000)).toBe(false)
    expect(b.used(2000)).toBe(2)
    expect(b.tryConsume(BUDGET_WINDOW_MS)).toBe(true)
    expect(b.tryConsume(BUDGET_WINDOW_MS + 500)).toBe(false)
    expect(b.tryConsume(BUDGET_WINDOW_MS + 1000)).toBe(true)
  })

  it('refuses every call at cap 0', () => {
    const b = createLlmBudget(0)
    expect(b.tryConsume(0)).toBe(false)
    expect(b.tryConsume(10 * BUDGET_WINDOW_MS)).toBe(false)
  })
})

const VERDICT = { important: true, urgency: 'high', reason: 'New transaction', summary: 'Sam: T-1', suggested_action: { id: 'adv-report', params: { transaction: 'T-1' } } }

class Port implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  constructor(private readonly replies: Array<string | Error>) {}
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    const reply = this.replies[Math.min(this.requests.length - 1, this.replies.length - 1)]
    if (reply instanceof Error) throw reply
    return {
      model: request.model, created_at: new Date(0), message: { role: 'assistant', content: reply }, done: true, done_reason: 'stop',
      total_duration: 0, load_duration: 0, prompt_eval_count: 7, prompt_eval_duration: 0, eval_count: 3, eval_duration: 0,
    }
  }
}

class Sink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

const muse: LlmEnv = { KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_BASE_URL: 'https://api.example.test/v1', KHIPU_LLM_MODEL: 'cloud-1', KHIPU_LLM_API_KEY: 'sk-test-secret' }
const config = (over: Partial<TriageConfig> = {}): TriageConfig => ({
  disabled: false, rulesPath: '/x', pollMs: 30_000, maxAgeS: 86_400, contextMessages: 10, maxLlmPerHour: 120, localOnly: false, retentionDays: 90, ...over,
})

const CTX: TriageContext = {
  message: { sender: 'Sam', time: '2027-01-15 08:00 UTC', type: 'text', text: 'New transaction T-1', platform: 'slack', account: 'work', chat_name: '08-expedition', chat_type: 'channel', ocr_text: null },
  parent: null, recent: [], rule: null, presence: null, actions: [ADV_REPORT],
}

function cloudFetch(body: string): { fetch: typeof fetch; calls: () => number; bodies: string[] } {
  const bodies: string[] = []
  return {
    bodies,
    calls: () => bodies.length,
    fetch: async (_input, init) => {
      bodies.push(String(init?.body ?? ''))
      return new Response(JSON.stringify({ choices: [{ message: { content: body }, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 4 } }), { status: 200 })
    },
  }
}

describe('judge routing and error mapping (Req 5.9, 6.3, 7.2 to 7.7, 8.4, 8.5)', () => {
  it('sends local-only judgments to Ollama only, never the OpenAI-compatible endpoint', async () => {
    const port = new Port([JSON.stringify(VERDICT)])
    const cloud = cloudFetch(JSON.stringify(VERDICT))
    const clients = createJudgeClients({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1' }, config(), { ollamaClient: port, fetch: cloud.fetch, sink: new Sink(), writeStderr: () => {} })
    const out = await createLlmJudge(clients, createLlmBudget(10)).judge(CTX, 'local-only', 0)
    expect(out).toMatchObject({ ok: true, answer: VERDICT, served: { provider: 'ollama', destination: 'local', attempts: 1, prompt_tokens: 7, completion_tokens: 3 } })
    expect(cloud.calls()).toBe(0)
    expect(port.requests).toHaveLength(1)
    expect(port.requests[0].tools).toBeUndefined()
    expect(port.requests[0].options?.temperature).toBe(0)
    expect(port.requests[0].format).toMatchObject({ type: 'object', required: ['important', 'urgency', 'reason', 'summary', 'suggested_action'] })
  })

  it('builds no default client under global local-only and routes every judgment locally', async () => {
    const port = new Port([JSON.stringify(VERDICT)])
    const clients = createJudgeClients({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1' }, config({ localOnly: true }), { ollamaClient: port, sink: new Sink(), writeStderr: () => {} })
    expect(clients.default).toBeNull()
    expect(clients.problems).toEqual([])
    const out = await createLlmJudge(clients, createLlmBudget(10)).judge(CTX, 'any', 0)
    expect(out.ok && out.served.destination).toBe('local')
  })

  it('accepts a non-loopback Ollama host listed in KHIPU_LLM_LOCAL_HOSTS without the cloud opt-in', async () => {
    const port = new Port([JSON.stringify(VERDICT)])
    const clients = createJudgeClients({ OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' }, config(), { ollamaClient: port, sink: new Sink(), writeStderr: () => {} })
    const out = await createLlmJudge(clients, createLlmBudget(10)).judge(CTX, 'local-only', 0)
    expect(out).toMatchObject({ ok: true, served: { destination: 'local' } })
  })

  it('tags the call with purpose triage and records cloud served info', async () => {
    const sink = new Sink()
    const cloud = cloudFetch(JSON.stringify(VERDICT))
    const clients = createJudgeClients({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1' }, config(), { fetch: cloud.fetch, sink, writeStderr: () => {} })
    const out = await createLlmJudge(clients, createLlmBudget(10)).judge(CTX, 'any', 0)
    expect(out).toMatchObject({ ok: true, served: { provider: 'openai-compatible', model: 'cloud-1', destination: 'cloud', attempts: 1, prompt_tokens: 11 } })
    expect(sink.entries.map((e) => e.purpose)).toEqual(['triage'])
    expect(JSON.parse(cloud.bodies[0])).not.toHaveProperty('tools')
  })

  it('maps cloud not allowed, invalid structured output, timeout, budget, and construction failure', async () => {
    const opts = { sink: new Sink(), writeStderr: (): void => {} }
    const noOptIn = createJudgeClients(muse, config(), { ...opts, ollamaClient: new Port(['{}']) })
    expect(await createLlmJudge(noOptIn, createLlmBudget(10)).judge(CTX, 'any', 0)).toMatchObject({ ok: false, failure: 'cloud_not_allowed', served: { destination: 'cloud', attempts: 0 } })

    const garbage = createJudgeClients({}, config(), { ...opts, ollamaClient: new Port(['not json']) })
    expect(await createLlmJudge(garbage, createLlmBudget(10)).judge(CTX, 'any', 0)).toMatchObject({ ok: false, failure: 'structured_output_invalid' })

    const slow = createJudgeClients({}, config(), { ...opts, ollamaClient: new Port([Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })]) })
    expect(await createLlmJudge(slow, createLlmBudget(10)).judge(CTX, 'any', 0)).toMatchObject({ ok: false, failure: 'timeout', served: { provider: 'ollama' } })

    const port = new Port([JSON.stringify(VERDICT)])
    const capped = createJudgeClients({}, config(), { ...opts, ollamaClient: port })
    expect(await createLlmJudge(capped, createLlmBudget(0)).judge(CTX, 'any', 0)).toEqual({ ok: false, failure: 'budget_exceeded', served: null })
    expect(port.requests).toHaveLength(0)

    const broken = createJudgeClients({ KHIPU_LLM_PROVIDER: 'nope' }, config(), opts)
    expect(broken.default).toBeNull()
    expect(broken.problems).toHaveLength(1)
    expect(broken.problems[0]).toMatch(/^default model client: /)
    expect(await createLlmJudge(broken, createLlmBudget(10)).judge(CTX, 'any', 0)).toEqual({ ok: false, failure: 'llm_unavailable', served: null })
  })

  it('never puts the API key in construction problems', () => {
    const clients = createJudgeClients({ ...muse, KHIPU_LLM_BASE_URL: 'not a url' }, config(), { sink: new Sink(), writeStderr: () => {} })
    expect(JSON.stringify(clients.problems)).not.toContain('sk-test-secret')
  })
})
