import { describe, it, expect } from 'vitest'
import type { ChatRequest, ChatResponse } from 'ollama'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import { LlmError } from '../src/llm-errors'
import { createLlmClientFromEnv } from '../src/llm-factory'
import type { OllamaChatPort } from '../src/llm-ollama'
import type { LlmEnv } from '../src/llm-config'

// End-to-end scenarios of llm-provider task 5.1: the client is always built by the factory from an
// environment, with injected fake fetch, no-op sleep, fake Ollama port, and an in-memory sink.
// No network, no real provider.

class MemorySink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

class FakeOllama implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  constructor(private readonly answer: string) {}
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    return {
      model: request.model, created_at: new Date(0), message: { role: 'assistant', content: this.answer }, done: true, done_reason: 'stop',
      total_duration: 0, load_duration: 0, prompt_eval_count: 3, prompt_eval_duration: 0, eval_count: 2, eval_duration: 0,
    }
  }
}

function fakeFetch(responses: Array<() => Response>): { fetch: typeof fetch; calls: () => number } {
  let n = 0
  return {
    fetch: async () => {
      const make = responses[n]
      n += 1
      if (!make) throw new Error('unexpected fetch')
      return make()
    },
    calls: () => n,
  }
}

const KEY = 'sk-e2e-secret'
const MESSAGE_TEXT = 'Your invoice INV-2207 is overdue, please call me'
const museEnv: LlmEnv = {
  KHIPU_LLM_PROVIDER: 'openai-compatible',
  KHIPU_LLM_BASE_URL: 'https://api.meta.ai/v1',
  KHIPU_LLM_MODEL: 'muse-spark-1.3',
  KHIPU_LLM_API_KEY: KEY,
}

interface Verdict { important: boolean; reason: string }
const verdictSchema = {
  name: 'triage_verdict',
  schema: { type: 'object', properties: { important: { type: 'boolean' }, reason: { type: 'string' } }, required: ['important', 'reason'], additionalProperties: false },
}
const request = {
  messages: [{ role: 'system' as const, content: 'Decide if this message matters.' }, { role: 'user' as const, content: MESSAGE_TEXT }],
  schema: verdictSchema,
  purpose: 'triage',
}

const completion = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }), { status: 200 })

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected an LlmError')
}

describe('llm-provider end-to-end scenarios (task 5.1)', () => {
  it('A: opt-in on, invalid then valid verdict yields the typed value in two attempts with two content-free log lines', async () => {
    const sink = new MemorySink()
    const { fetch, calls } = fakeFetch([() => completion('I think it is important!'), () => completion('{"important":true,"reason":"overdue invoice"}')])
    const client = createLlmClientFromEnv({ ...museEnv, KHIPU_LLM_ALLOW_CLOUD: '1' }, { fetch, sleep: async () => {}, ollamaClient: new FakeOllama('unused'), sink })
    const result = await client.chatStructured<Verdict>(request)
    expect(result.value).toEqual({ important: true, reason: 'overdue invoice' })
    expect(result.attempts).toBe(2)
    expect(result.servedBy.provider).toBe('openai-compatible')
    expect(calls()).toBe(2)
    expect(sink.entries.map((e) => [e.attempt, e.outcome, e.operation, e.purpose])).toEqual([[1, 'ok', 'structured', 'triage'], [2, 'ok', 'structured', 'triage']])
    const logged = JSON.stringify(sink.entries)
    expect(logged).not.toContain('INV-2207')
    expect(logged).not.toContain('overdue invoice')
    expect(logged).not.toContain(KEY)
  })

  it('B: opt-in and fallback on, 503 three times then served by local Ollama with one cloud log line', async () => {
    const sink = new MemorySink()
    const busy = (): Response => new Response('{"error":{"message":"overloaded"}}', { status: 503 })
    const { fetch, calls } = fakeFetch([busy, busy, busy])
    const ollama = new FakeOllama('{"important":false,"reason":"routine"}')
    const notices: string[] = []
    const client = createLlmClientFromEnv(
      { ...museEnv, KHIPU_LLM_ALLOW_CLOUD: '1', KHIPU_LLM_FALLBACK: 'ollama' },
      { fetch, sleep: async () => {}, ollamaClient: ollama, sink, writeStderr: (l) => notices.push(l) },
    )
    const result = await client.chatStructured<Verdict>(request)
    expect(calls()).toBe(3)
    expect(sink.entries).toHaveLength(1)
    expect(sink.entries[0]).toMatchObject({ outcome: 'error', errorKind: 'server', endpointHost: 'api.meta.ai' })
    expect(result.value).toEqual({ important: false, reason: 'routine' })
    expect(result.servedBy).toEqual({ provider: 'ollama', model: 'qwen2.5', endpointHost: '127.0.0.1:11434', destination: 'local' })
    expect(ollama.requests).toHaveLength(1)
    expect(notices).toEqual(['khipu: llm primary server, using fallback 127.0.0.1:11434 qwen2.5\n'])
  })

  it('C: without the opt-in the call fails with cloud_not_allowed and zero fetch calls', async () => {
    const sink = new MemorySink()
    const { fetch, calls } = fakeFetch([() => completion('{"important":true,"reason":"x"}')])
    const client = createLlmClientFromEnv(museEnv, { fetch, sleep: async () => {}, ollamaClient: new FakeOllama('unused'), sink })
    const err = await failure(client.chatStructured<Verdict>(request))
    expect(err.kind).toBe('cloud_not_allowed')
    expect(calls()).toBe(0)
    expect(sink.entries).toHaveLength(0)
  })

  it('D: a compose sibling Ollama listed in KHIPU_LLM_LOCAL_HOSTS answers without the opt-in, no log, one notice', async () => {
    const sink = new MemorySink()
    const ollama = new FakeOllama('{"important":true,"reason":"boss"}')
    const notices: string[] = []
    const { fetch, calls } = fakeFetch([])
    const client = createLlmClientFromEnv(
      { KHIPU_LLM_PROVIDER: 'ollama', OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' },
      { fetch, sleep: async () => {}, ollamaClient: ollama, sink, writeStderr: (l) => notices.push(l) },
    )
    const result = await client.chatStructured<Verdict>(request)
    expect(result.value).toEqual({ important: true, reason: 'boss' })
    expect(result.servedBy.destination).toBe('local')
    expect(ollama.requests[0].format).toEqual(verdictSchema.schema)
    expect(sink.entries).toHaveLength(0)
    expect(calls()).toBe(0)
    expect(notices).toEqual(['khipu: llm endpoint ollama:11434 treated as local via KHIPU_LLM_LOCAL_HOSTS (no cloud opt-in, no call log)\n'])
  })
})
