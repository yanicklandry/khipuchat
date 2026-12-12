import { describe, it, expect } from 'vitest'
import type { LlmClient, LlmMessage, LlmStructuredResult } from '../src/llm-types'
import { CLOUD_INFO, FakeLlmTransport, LOCAL_INFO, textResponse, toolCallResponse } from './fixtures/fake-llm-transport'

describe('neutral types (task 1.1)', () => {
  it('compile and describe a tool round trip without any provider type', () => {
    const turns: LlmMessage[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'u' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'call_0', name: 'list_chats', arguments: {} }] },
      { role: 'tool', toolCallId: 'call_0', toolName: 'list_chats', content: '[]' },
    ]
    const result: LlmStructuredResult<{ ok: boolean }> = {
      value: { ok: true }, raw: '{"ok":true}', attempts: 1, usage: { promptTokens: null, completionTokens: null }, servedBy: LOCAL_INFO,
    }
    const client: Pick<LlmClient, 'info'> = { info: CLOUD_INFO }
    expect(turns).toHaveLength(4)
    expect(result.value.ok).toBe(true)
    expect(client.info.destination).toBe('cloud')
  })
})

describe('FakeLlmTransport (task 1.4)', () => {
  it('returns scripted responses in order and records requests', async () => {
    const fake = new FakeLlmTransport([
      toolCallResponse([{ id: 'call_0', name: 'list_chats', arguments: {} }]),
      textResponse('done'),
    ])
    const first = await fake.complete({ messages: [{ role: 'user', content: 'hi' }] })
    const second = await fake.complete({ messages: [{ role: 'user', content: 'again' }] })
    expect(first.finishReason).toBe('tool_calls')
    expect(second.message.content).toBe('done')
    expect(fake.callCount).toBe(2)
    expect(fake.requests[1].messages[0]).toEqual({ role: 'user', content: 'again' })
  })

  it('throws scripted errors, supports builders, and exposes its info', async () => {
    const fake = new FakeLlmTransport([new Error('boom'), (req) => textResponse(`echo ${req.messages.length}`, CLOUD_INFO)], CLOUD_INFO)
    await expect(fake.complete({ messages: [] })).rejects.toThrow('boom')
    expect((await fake.complete({ messages: [{ role: 'user', content: 'x' }] })).message.content).toBe('echo 1')
    expect(fake.info).toBe(CLOUD_INFO)
    await expect(fake.complete({ messages: [] })).rejects.toThrow(/no scripted step/)
  })
})
