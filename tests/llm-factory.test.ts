import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ChatRequest, ChatResponse } from 'ollama'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import { LlmError, describeLlmError } from '../src/llm-errors'
import { createLlmClientFromEnv, localOnlyLlmEnv } from '../src/llm-factory'
import type { OllamaChatPort } from '../src/llm-ollama'
import type { LlmEnv } from '../src/llm-config'

class MemorySink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

class Port implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    return {
      model: request.model, created_at: new Date(0), message: { role: 'assistant', content: 'from ollama' }, done: true, done_reason: 'stop',
      total_duration: 0, load_duration: 0, prompt_eval_count: 1, prompt_eval_duration: 0, eval_count: 1, eval_duration: 0,
    }
  }
}

const KEY = 'sk-factory-secret'
const muse: LlmEnv = {
  KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_BASE_URL: 'https://api.meta.ai/v1', KHIPU_LLM_MODEL: 'muse-spark-1.3', KHIPU_LLM_API_KEY: KEY,
}
const okBody = JSON.stringify({ choices: [{ message: { content: 'from muse' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } })
const messages = [{ role: 'user' as const, content: 'hello' }]

function fetchReturning(...responses: Array<() => Response>): { fetch: typeof fetch; count: () => number } {
  let i = 0
  return { fetch: async () => responses[Math.min(i++, responses.length - 1)](), count: () => i }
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

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('createLlmClientFromEnv (Req 1.1 to 1.6, 4.5, 4.6, 4.8, 5.4, 7.5)', () => {
  it('builds a local Ollama client from an empty env', async () => {
    const port = new Port()
    const sink = new MemorySink()
    const notices: string[] = []
    const client = createLlmClientFromEnv({}, { ollamaClient: port, sink, writeStderr: (l) => notices.push(l) })
    expect(client.info).toEqual({ provider: 'ollama', model: 'qwen2.5', endpointHost: '127.0.0.1:11434', destination: 'local' })
    expect((await client.chat({ messages })).message.content).toBe('from ollama')
    expect(port.requests[0].model).toBe('qwen2.5')
    expect(sink.entries).toHaveLength(0)
    expect(notices).toEqual([])
  })

  it('builds a cloud openai-compatible client with host-only info', async () => {
    const { fetch } = fetchReturning(() => new Response(okBody, { status: 200 }))
    const sink = new MemorySink()
    const client = createLlmClientFromEnv({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1' }, { fetch, sink })
    expect(client.info).toEqual({ provider: 'openai-compatible', model: 'muse-spark-1.3', endpointHost: 'api.meta.ai', destination: 'cloud' })
    expect((await client.chat({ messages, purpose: 'ask' })).message.content).toBe('from muse')
    expect(sink.entries).toHaveLength(1)
    expect(JSON.stringify(sink.entries)).not.toContain(KEY)
  })

  it('throws configuration errors at construction', () => {
    expect(() => createLlmClientFromEnv({ KHIPU_LLM_PROVIDER: 'openai-compatible' })).toThrow(LlmError)
    expect(() => createLlmClientFromEnv({ KHIPU_LLM_PROVIDER: 'nope' })).toThrow(/accepted/)
  })

  it('wires the local fallback', async () => {
    const port = new Port()
    const { fetch } = fetchReturning(() => new Response('{"error":{"message":"bad key"}}', { status: 401 }))
    const notices: string[] = []
    const client = createLlmClientFromEnv({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1', KHIPU_LLM_FALLBACK: 'ollama' }, { fetch, ollamaClient: port, sink: new MemorySink(), writeStderr: (l) => notices.push(l) })
    const res = await client.chat({ messages })
    expect(res.message.content).toBe('from ollama')
    expect(res.servedBy.provider).toBe('ollama')
    expect(notices).toEqual(['khipu: llm primary auth, using fallback 127.0.0.1:11434 qwen2.5\n'])
  })

  it('appends JSON lines to the KHIPU_LLM_CALL_LOG file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-factory-'))
    dirs.push(dir)
    const file = path.join(dir, 'llm-calls.jsonl')
    const { fetch } = fetchReturning(() => new Response(okBody, { status: 200 }))
    const client = createLlmClientFromEnv({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1', KHIPU_LLM_CALL_LOG: file }, { fetch })
    await client.chat({ messages, purpose: 'ask' })
    await client.chat({ messages, purpose: 'ask' })
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as CallLogEntry)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ event: 'llm_call', endpointHost: 'api.meta.ai', purpose: 'ask', outcome: 'ok', promptTokens: 2 })
    expect(fs.readFileSync(file, 'utf8')).not.toContain('hello')
  })

  it('refuses a remote OLLAMA_HOST without the opt-in at call time, with the migration hint', async () => {
    const port = new Port()
    const notices: string[] = []
    const client = createLlmClientFromEnv({ OLLAMA_HOST: 'http://ollama:11434' }, { ollamaClient: port, sink: new MemorySink(), writeStderr: (l) => notices.push(l) })
    const err = await failure(client.chat({ messages }))
    expect(err.kind).toBe('cloud_not_allowed')
    expect(port.requests).toHaveLength(0)
    expect(notices).toEqual([])
    const message = describeLlmError(err, client.info)
    expect(message).toContain('KHIPU_LLM_ALLOW_CLOUD=1')
    expect(message).toContain('OLLAMA_HOST')
  })

  it('treats a KHIPU_LLM_LOCAL_HOSTS host as local: no opt-in, no call log, one notice', async () => {
    const port = new Port()
    const sink = new MemorySink()
    const notices: string[] = []
    const client = createLlmClientFromEnv(
      { KHIPU_LLM_PROVIDER: 'ollama', OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' },
      { ollamaClient: port, sink, writeStderr: (l) => notices.push(l) },
    )
    expect((await client.chat({ messages })).message.content).toBe('from ollama')
    expect(sink.entries).toHaveLength(0)
    expect(notices).toEqual(['khipu: llm endpoint ollama:11434 treated as local via KHIPU_LLM_LOCAL_HOSTS (no cloud opt-in, no call log)\n'])
  })

  it('announces a listed fallback host too', () => {
    const notices: string[] = []
    createLlmClientFromEnv({ ...muse, KHIPU_LLM_FALLBACK: 'ollama', OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' }, { writeStderr: (l) => notices.push(l) })
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('ollama:11434')
  })
})

describe('localOnlyLlmEnv (review finding 1)', () => {
  it('never reaches the cloud model even when the base env points at it with the opt-in on', async () => {
    const port = new Port()
    const { fetch, count } = fetchReturning(() => new Response(okBody, { status: 200 }))
    const base: LlmEnv = { ...muse, KHIPU_LLM_ALLOW_CLOUD: '1', KHIPU_LLM_FALLBACK: 'ollama', OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' }
    const client = createLlmClientFromEnv(localOnlyLlmEnv(base), { fetch, ollamaClient: port, sink: new MemorySink(), writeStderr: () => {} })
    expect(client.info).toEqual({ provider: 'ollama', model: 'qwen2.5', endpointHost: 'ollama:11434', destination: 'local' })
    expect((await client.chat({ messages })).message.content).toBe('from ollama')
    expect(count()).toBe(0)
  })

  it('drops the opt-in, so a remote unlisted OLLAMA_HOST is refused', async () => {
    const port = new Port()
    const client = createLlmClientFromEnv(localOnlyLlmEnv({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1', OLLAMA_HOST: 'http://gpu-box:11434' }), { ollamaClient: port, sink: new MemorySink() })
    expect((await failure(client.chat({ messages }))).kind).toBe('cloud_not_allowed')
    expect(port.requests).toHaveLength(0)
  })
})
