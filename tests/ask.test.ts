import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb, upsertChat, insertMessage } from '../src/db'
import { TOOL_DEFINITIONS, dispatchTool } from '../src/tool-registry'
import { toLlmTools, runAskLoop, main, ASK_USAGE, type AskClient } from '../src/ask'
import { LlmError } from '../src/llm-errors'
import type { LlmChatRequest, LlmClient, LlmResponse, LlmToolCall } from '../src/llm-types'
import { CLOUD_INFO, LOCAL_INFO, textResponse, toolCallResponse } from './fixtures/fake-llm-transport'

// ── Mock neutral client ───────────────────────────────────────────────────────

class MockClient implements AskClient {
  public calls: LlmChatRequest[] = []
  private index = 0
  /** If loopForever is set, always returns that tool-call response. */
  constructor(private responses: Array<LlmResponse | Error>, private loopForever?: LlmResponse) {}
  async chat(request: LlmChatRequest): Promise<LlmResponse> {
    this.calls.push(structuredClone(request))
    if (this.loopForever) return this.loopForever
    const res = this.responses[this.index]
    this.index += 1
    if (res instanceof Error) throw res
    return res
  }
}

function toolCall(name: string, args: Record<string, unknown>, id = 'call_0'): LlmResponse {
  const call: LlmToolCall = { id, name, arguments: args }
  return toolCallResponse([call])
}

const finalAnswer = (content: string): LlmResponse => textResponse(content)

function seedDb(): void {
  initDb(':memory:')
  const chat = upsertChat({ external_id: 'c1', account: 'default', name: 'Alice', type: 'user', username: null, platform: 'telegram' })
  insertMessage({ external_id: 'm1', chat_id: chat, sender_id: '1', sender_name: 'Alice', text: 'hi', type: 'text', timestamp: 1700000000, is_sender: 0, reply_to_external_id: null, platform: 'telegram' })
}

// ── toLlmTools ────────────────────────────────────────────────────────────────

describe('toLlmTools', () => {
  it('maps every registry definition 1:1 preserving names, descriptions, and schemas (Req 8.5)', () => {
    const tools = toLlmTools()
    expect(tools).toHaveLength(TOOL_DEFINITIONS.length)
    tools.forEach((tool, i) => {
      const def = TOOL_DEFINITIONS[i]
      expect(tool.name).toBe(def.name)
      expect(tool.description).toBe(def.description)
      expect(tool.parameters).toBe(def.inputSchema)
    })
  })
})

// ── dispatchTool unknown ──────────────────────────────────────────────────────

describe('dispatchTool unknown tool', () => {
  it('throws an unknown-tool error naming the tool', async () => {
    seedDb()
    await expect(dispatchTool('bogus_tool', {})).rejects.toThrow('Unknown tool: bogus_tool')
  })
})

// ── runAskLoop ────────────────────────────────────────────────────────────────

describe('runAskLoop (Req 8.1)', () => {
  beforeEach(() => seedDb())

  it('dispatches one tool call, appends a tool message, and returns the final content', async () => {
    const mock = new MockClient([toolCall('list_chats', {}, 'call_xyz'), finalAnswer('Here is your answer.')])
    const result = await runAskLoop(mock, 'who did I talk to?')
    expect(result).toBe('Here is your answer.')
    expect(mock.calls).toHaveLength(2)
    expect(mock.calls[0].purpose).toBe('ask')
    expect(mock.calls[0].tools).toEqual(toLlmTools())
    expect(mock.calls[0].messages[0].role).toBe('system')
    expect(mock.calls[0].messages[1]).toEqual({ role: 'user', content: 'who did I talk to?' })
    // The second chat call must replay the assistant turn and carry a tool result keyed by call id.
    const second = mock.calls[1].messages
    expect(second[2]).toEqual({ role: 'assistant', content: '', toolCalls: [{ id: 'call_xyz', name: 'list_chats', arguments: {} }] })
    const toolMsg = second.find((m) => m.role === 'tool')
    expect(toolMsg).toMatchObject({ role: 'tool', toolCallId: 'call_xyz', toolName: 'list_chats' })
    expect(toolMsg!.content).toContain('Alice')
  })

  it('stops at the iteration cap when the model loops forever and returns a best-available answer', async () => {
    const mock = new MockClient([], toolCall('list_chats', {}))
    const result = await runAskLoop(mock, 'loop please')
    expect(result).toMatch(/no final answer/i)
    expect(mock.calls).toHaveLength(8)
  })

  it('serializes a dispatch failure back to the model and continues the loop', async () => {
    const mock = new MockClient([toolCall('nonexistent_tool', {}), finalAnswer('Recovered.')])
    const result = await runAskLoop(mock, 'trigger a bad tool')
    expect(result).toBe('Recovered.')
    const toolMsg = mock.calls[1].messages.find((m) => m.role === 'tool')
    expect(toolMsg!.content).toContain('Unknown tool: nonexistent_tool')
  })

  it('bounds each tool result to 8000 characters', async () => {
    for (let i = 0; i < 300; i++) {
      insertMessage({ external_id: `big${i}`, chat_id: 1, sender_id: '1', sender_name: 'Alice', text: 'x'.repeat(100), type: 'text', timestamp: 1700000001 + i, is_sender: 0, reply_to_external_id: null, platform: 'telegram' })
    }
    const mock = new MockClient([toolCall('list_messages', { chat_id: 1, limit: 300 }), finalAnswer('ok')])
    await runAskLoop(mock, 'everything')
    const toolMsg = mock.calls[1].messages.find((m) => m.role === 'tool')
    expect(toolMsg!.content).toMatch(/…\[truncated \d+ chars\]$/)
    expect(toolMsg!.content.length).toBeLessThan(8100)
  })

  it('returns immediately when the first response has no tool calls', async () => {
    const mock = new MockClient([finalAnswer('Direct answer.')])
    const result = await runAskLoop(mock, 'simple')
    expect(result).toBe('Direct answer.')
    expect(mock.calls).toHaveLength(1)
  })
})

// ── main ──────────────────────────────────────────────────────────────────────

describe('main (Req 8.2 to 8.4)', () => {
  const saved = process.env['KHIPU_DB_PATH']
  let out: string[]
  let err: string[]

  beforeEach(() => {
    process.env['KHIPU_DB_PATH'] = ':memory:'
    out = []
    err = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { out.push(String(chunk)); return true })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { err.push(String(chunk)); return true })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (saved === undefined) delete process.env['KHIPU_DB_PATH']; else process.env['KHIPU_DB_PATH'] = saved
  })

  function fakeClient(responses: Array<LlmResponse | Error>, info = CLOUD_INFO): LlmClient & { mock: MockClient } {
    const mock = new MockClient(responses)
    return { info, mock, chat: (r) => mock.chat(r), chatStructured: () => Promise.reject(new Error('unused')) }
  }

  it.each([[[]], [['']], [['--help']]])('prints usage listing every LLM setting for %j', async (argv) => {
    expect(await main(argv)).toBe(0)
    const text = out.join('')
    expect(text).toBe(`${ASK_USAGE}\n`)
    for (const name of ['KHIPU_LLM_PROVIDER', 'KHIPU_LLM_BASE_URL', 'KHIPU_LLM_MODEL', 'KHIPU_LLM_API_KEY', 'KHIPU_LLM_ALLOW_CLOUD',
      'KHIPU_LLM_FALLBACK', 'KHIPU_LLM_CALL_LOG', 'KHIPU_LLM_LOG_CONTENT', 'KHIPU_LLM_TIMEOUT_MS', 'KHIPU_LLM_LOCAL_HOSTS']) {
      expect(text).toContain(name)
    }
  })

  it('answers through the configured provider', async () => {
    const client = fakeClient([finalAnswer('From Muse.')])
    expect(await main(['what is new?'], { createClient: () => client })).toBe(0)
    expect(out.join('')).toBe('From Muse.\n')
    expect(client.mock.calls[0].messages[1]).toEqual({ role: 'user', content: 'what is new?' })
  })

  it('prints the categorized message and exits 1 on a provider failure', async () => {
    const client = fakeClient([new LlmError('cloud_not_allowed', 'blocked')])
    expect(await main(['q'], { createClient: () => client })).toBe(1)
    const text = err.join('')
    expect(text).toContain('api.meta.ai')
    expect(text).toContain('muse-spark-1.3')
    expect(text).toContain('KHIPU_LLM_ALLOW_CLOUD=1')
    expect(out).toEqual([])
  })

  it('prints configuration problems and exits 1 when the client cannot be built', async () => {
    const failing = (): LlmClient => { throw new LlmError('config', 'invalid', { problems: ['KHIPU_LLM_MODEL: required for the openai-compatible provider'] }) }
    expect(await main(['q'], { createClient: failing })).toBe(1)
    expect(err.join('')).toContain('KHIPU_LLM_MODEL: required')
  })

  it('builds the client from the environment by default (config error path, no network)', async () => {
    const saved = { p: process.env['KHIPU_LLM_PROVIDER'], u: process.env['KHIPU_LLM_BASE_URL'], m: process.env['KHIPU_LLM_MODEL'] }
    process.env['KHIPU_LLM_PROVIDER'] = 'openai-compatible'
    delete process.env['KHIPU_LLM_BASE_URL']
    delete process.env['KHIPU_LLM_MODEL']
    try {
      expect(await main(['q'])).toBe(1)
      expect(err.join('')).toContain('KHIPU_LLM_BASE_URL: required')
    } finally {
      for (const [k, v] of [['KHIPU_LLM_PROVIDER', saved.p], ['KHIPU_LLM_BASE_URL', saved.u], ['KHIPU_LLM_MODEL', saved.m]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v
      }
    }
  })

  it('reports an unreachable local Ollama with the ollama serve hint', async () => {
    const client = fakeClient([new LlmError('unreachable', 'could not reach Ollama')], LOCAL_INFO)
    expect(await main(['q'], { createClient: () => client })).toBe(1)
    expect(err.join('')).toContain('ollama serve')
  })
})
