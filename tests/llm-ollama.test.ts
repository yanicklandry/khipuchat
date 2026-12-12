import { describe, it, expect } from 'vitest'
import type { ChatRequest, ChatResponse } from 'ollama'
import { resolveLlmConfig } from '../src/llm-config'
import { LlmError } from '../src/llm-errors'
import { createOllamaTransport, mapOllamaError, type OllamaChatPort } from '../src/llm-ollama'
import type { LlmCompletionRequest } from '../src/llm-types'

const config = resolveLlmConfig({})
const info = config.primary.info

function reply(partial: Partial<ChatResponse> & { message: ChatResponse['message'] }): ChatResponse {
  return {
    model: 'qwen2.5', created_at: new Date(0), done: true, done_reason: 'stop', total_duration: 0, load_duration: 0,
    prompt_eval_count: 11, prompt_eval_duration: 0, eval_count: 7, eval_duration: 0, ...partial,
  }
}

class Port implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  constructor(private readonly out: ChatResponse | Error) {}
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    if (this.out instanceof Error) throw this.out
    return this.out
  }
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

const toolRoundTrip: LlmCompletionRequest = {
  messages: [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'who?' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'list_chats', arguments: { limit: 3 } }] },
    { role: 'tool', toolCallId: 'call_0', toolName: 'list_chats', content: '[]' },
  ],
  tools: [{ name: 'list_chats', description: 'List chats', parameters: { type: 'object', properties: {} } }],
  temperature: 0,
  maxOutputTokens: 64,
}

describe('Ollama request mapping (Req 2.1, 2.4, 3.1)', () => {
  it('maps turns, tools, and options', async () => {
    const port = new Port(reply({ message: { role: 'assistant', content: 'ok' } }))
    await createOllamaTransport(config.primary, { client: port }).complete(toolRoundTrip)
    const req = port.requests[0]
    expect(req.model).toBe('qwen2.5')
    expect(req.stream).toBe(false)
    expect(req.messages?.[2]).toEqual({ role: 'assistant', content: '', tool_calls: [{ function: { name: 'list_chats', arguments: { limit: 3 } } }] })
    expect(req.messages?.[3]).toEqual({ role: 'tool', content: '[]', tool_name: 'list_chats' })
    expect(req.tools?.[0]).toEqual({ type: 'function', function: { name: 'list_chats', description: 'List chats', parameters: { type: 'object', properties: {} } } })
    expect(req.options).toEqual({ temperature: 0, num_predict: 64 })
    expect(req.format).toBeUndefined()
  })

  it('passes the response schema as the output format', async () => {
    const port = new Port(reply({ message: { role: 'assistant', content: '{}' } }))
    const schema = { type: 'object', properties: { a: { type: 'string' } } }
    await createOllamaTransport(config.primary, { client: port }).complete({ messages: [{ role: 'user', content: 'x' }], responseSchema: { name: 'v', schema } })
    expect(port.requests[0].format).toEqual(schema)
    expect(port.requests[0].tools).toBeUndefined()
  })
})

describe('Ollama response mapping (Req 2.2, 2.3, 2.5, 2.6)', () => {
  it('synthesizes call ids and maps usage', async () => {
    const port = new Port(reply({ message: { role: 'assistant', content: '', tool_calls: [
      { function: { name: 'list_chats', arguments: {} } },
      { function: { name: 'search_messages', arguments: { query: 'x' } } },
    ] } }))
    const res = await createOllamaTransport(config.primary, { client: port }).complete({ messages: [] })
    expect(res.finishReason).toBe('tool_calls')
    expect(res.message.toolCalls).toEqual([
      { id: 'call_0', name: 'list_chats', arguments: {} },
      { id: 'call_1', name: 'search_messages', arguments: { query: 'x' } },
    ])
    expect(res.usage).toEqual({ promptTokens: 11, completionTokens: 7 })
    expect(res.servedBy).toEqual(info)
  })

  it('reports length and unknown usage', async () => {
    const raw = reply({ message: { role: 'assistant', content: 'cut' }, done_reason: 'length' }) as unknown as Record<string, unknown>
    delete raw['prompt_eval_count']
    delete raw['eval_count']
    const res = await createOllamaTransport(config.primary, { client: new Port(raw as unknown as ChatResponse) }).complete({ messages: [] })
    expect(res.finishReason).toBe('length')
    expect(res.message).toEqual({ role: 'assistant', content: 'cut' })
    expect(res.usage).toEqual({ promptTokens: null, completionTokens: null })
  })

  it('rejects non-object tool arguments naming the tool', async () => {
    const bad = reply({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_image', arguments: [1] as unknown as Record<string, unknown> } }] } })
    const err = await failure(createOllamaTransport(config.primary, { client: new Port(bad) }).complete({ messages: [] }))
    expect(err.kind).toBe('invalid_response')
    expect(err.message).toContain('get_image')
  })
})

describe('Ollama error mapping (Req 6.1, 6.4)', () => {
  it('maps a refused connection through the real client to unreachable', async () => {
    const refused: typeof fetch = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:11434'), { code: 'ECONNREFUSED' }) }) }
    const err = await failure(createOllamaTransport(config.primary, { fetch: refused }).complete({ messages: [] }))
    expect(err.kind).toBe('unreachable')
    expect(err.message).toContain('127.0.0.1:11434')
  })

  it('maps a missing model through the real client to model_not_found', async () => {
    const missing: typeof fetch = async () => new Response(JSON.stringify({ error: 'model "qwen2.5" not found, try pulling it first' }), { status: 404 })
    const err = await failure(createOllamaTransport(config.primary, { fetch: missing }).complete({ messages: [] }))
    expect(err.kind).toBe('model_not_found')
    expect(err.details.status).toBe(404)
  })

  it('maps other server failures to server', async () => {
    const broken: typeof fetch = async () => new Response(JSON.stringify({ error: 'out of memory' }), { status: 500 })
    expect((await failure(createOllamaTransport(config.primary, { fetch: broken }).complete({ messages: [] }))).kind).toBe('server')
  })

  it('abandons a hanging request after the timeout', async () => {
    const short = resolveLlmConfig({ KHIPU_LLM_TIMEOUT_MS: '30' }).primary
    const hanging: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
    })
    const err = await failure(createOllamaTransport(short, { fetch: hanging }).complete({ messages: [] }))
    expect(err.kind).toBe('timeout')
  })

  it('never follows a redirect on the default client (review finding 2)', async () => {
    const seen: RequestInit[] = []
    const capture: typeof fetch = async (_input, init) => { seen.push(init ?? {}); return new Response(JSON.stringify(reply({ message: { role: 'assistant', content: 'ok' } })), { status: 200 }) }
    await createOllamaTransport(config.primary, { fetch: capture }).complete({ messages: [] })
    expect(seen[0].redirect).toBe('error')
  })

  it('classifies raw errors by marker', () => {
    expect(mapOllamaError(new Error('getaddrinfo ENOTFOUND box'), info).kind).toBe('unreachable')
    expect(mapOllamaError(new Error('model "x" not found'), info).kind).toBe('model_not_found')
    expect(mapOllamaError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }), info).kind).toBe('timeout')
    expect(mapOllamaError('weird', info).kind).toBe('server')
    const already = new LlmError('invalid_response', 'x')
    expect(mapOllamaError(already, info)).toBe(already)
  })
})
