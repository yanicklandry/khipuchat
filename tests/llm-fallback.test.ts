import { describe, it, expect } from 'vitest'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import { createLlmClient } from '../src/llm-client'
import { LlmError } from '../src/llm-errors'
import { withFallback } from '../src/llm-fallback'
import type { LlmProviderInfo } from '../src/llm-types'
import { CLOUD_INFO, FakeLlmTransport, LOCAL_INFO, textResponse } from './fixtures/fake-llm-transport'

class MemorySink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

const messages = [{ role: 'user' as const, content: 'hello' }]
const schema = { name: 'v', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } }

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected an LlmError')
}

function setup(primarySteps: ConstructorParameters<typeof FakeLlmTransport>[0], fallbackSteps: ConstructorParameters<typeof FakeLlmTransport>[0], fallbackInfo: LlmProviderInfo = LOCAL_INFO) {
  const sink = new MemorySink()
  const notices: string[] = []
  const primaryT = new FakeLlmTransport(primarySteps, CLOUD_INFO)
  const fallbackT = new FakeLlmTransport(fallbackSteps, fallbackInfo)
  const options = { allowCloud: true, sink, includeContent: false }
  const client = withFallback(createLlmClient(primaryT, options), createLlmClient(fallbackT, { ...options, allowCloud: false }), { writeStderr: (l) => notices.push(l) })
  return { client, primaryT, fallbackT, sink, notices }
}

describe('withFallback (Req 7.1 to 7.5)', () => {
  it('serves an unreachable primary from the fallback and reports who served it', async () => {
    const { client, fallbackT, notices } = setup([new LlmError('unreachable', 'down')], [textResponse('local answer')])
    const res = await client.chat({ messages })
    expect(res.message.content).toBe('local answer')
    expect(res.servedBy).toEqual(LOCAL_INFO)
    expect(client.info).toEqual(CLOUD_INFO)
    expect(fallbackT.requests[0].messages).toEqual(messages)
    expect(notices).toEqual(['khipu: llm primary unreachable, using fallback 127.0.0.1:11434 qwen2.5\n'])
  })

  it.each(['timeout', 'server', 'rate_limited', 'auth', 'permission_denied'] as const)('falls back on %s', async (kind) => {
    const { client } = setup([new LlmError(kind, 'x')], [textResponse('{"ok":true}')])
    const res = await client.chatStructured({ messages, schema })
    expect(res.value).toEqual({ ok: true })
    expect(res.servedBy).toEqual(LOCAL_INFO)
  })

  it.each(['bad_request', 'config', 'invalid_response', 'model_not_found'] as const)('does not fall back on %s', async (kind) => {
    const { client, fallbackT, notices } = setup([new LlmError(kind, 'x')], [textResponse('unused')])
    expect((await failure(client.chat({ messages }))).kind).toBe(kind)
    expect(fallbackT.callCount).toBe(0)
    expect(notices).toEqual([])
  })

  it('does not fall back on schema or structured-output failures', async () => {
    const bad = setup([], [textResponse('{"ok":true}')])
    expect((await failure(bad.client.chatStructured({ messages, schema: { name: 'bad name', schema: schema.schema } }))).kind).toBe('schema_invalid')
    const invalid = setup([textResponse('x', CLOUD_INFO), textResponse('y', CLOUD_INFO)], [textResponse('{"ok":true}')])
    expect((await failure(invalid.client.chatStructured({ messages, schema }))).kind).toBe('structured_output_invalid')
    expect(invalid.fallbackT.callCount).toBe(0)
  })

  it('reports the fallback failure together with the primary category', async () => {
    const { client } = setup([new LlmError('server', 'busy')], [new LlmError('unreachable', 'ollama down')])
    const err = await failure(client.chat({ messages }))
    expect(err.kind).toBe('unreachable')
    expect(err.details.primaryKind).toBe('server')
    expect(err.message).toContain('fallback failed')
    expect(err.message).toContain('primary failed: server')
  })

  it('applies the egress gate to a remote fallback host', async () => {
    const remote: LlmProviderInfo = { ...LOCAL_INFO, endpointHost: 'gpu-box:11434', destination: 'cloud' }
    const { client, fallbackT } = setup([new LlmError('unreachable', 'down')], [textResponse('x', remote)], remote)
    const err = await failure(client.chat({ messages }))
    expect(err.kind).toBe('cloud_not_allowed')
    expect(err.details.primaryKind).toBe('unreachable')
    expect(fallbackT.callCount).toBe(0)
  })
})
