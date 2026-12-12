import { describe, it, expect } from 'vitest'
import { LlmError } from '../src/llm-errors'
import { fromWireResponse, mapHttpError, toWireRequest } from '../src/llm-openai-wire'
import type { LlmProviderInfo } from '../src/llm-types'

const info: LlmProviderInfo = { provider: 'openai-compatible', model: 'muse-spark-1.3', endpointHost: 'api.meta.ai', destination: 'cloud' }

function invalid(body: unknown): LlmError {
  try {
    fromWireResponse(body, info)
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected invalid_response')
}

describe('toWireRequest (Req 2.1, 2.4, 3.1)', () => {
  it('replays assistant tool calls in full and keys tool results by call id', () => {
    const req = toWireRequest('muse-spark-1.3', {
      messages: [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'call_abc', name: 'list_chats', arguments: { limit: 2 } }] },
        { role: 'tool', toolCallId: 'call_abc', toolName: 'list_chats', content: '[]' },
        { role: 'assistant', content: 'done' },
      ],
      tools: [{ name: 'list_chats', description: 'd', parameters: { type: 'object', properties: {} } }],
    })
    expect(req.model).toBe('muse-spark-1.3')
    expect(req.stream).toBe(false)
    expect(req.messages[2]).toEqual({ role: 'assistant', content: null, tool_calls: [{ id: 'call_abc', type: 'function', function: { name: 'list_chats', arguments: '{"limit":2}' } }] })
    expect(req.messages[3]).toEqual({ role: 'tool', tool_call_id: 'call_abc', content: '[]' })
    expect(req.messages[4]).toEqual({ role: 'assistant', content: 'done' })
    expect(req.tools).toEqual([{ type: 'function', function: { name: 'list_chats', description: 'd', parameters: { type: 'object', properties: {} } } }])
    expect(req).not.toHaveProperty('tool_choice')
    expect(req).not.toHaveProperty('response_format')
    expect(req).not.toHaveProperty('max_tokens')
  })

  it('emits a strict json_schema response format and optional limits', () => {
    const schema = { type: 'object', properties: {} }
    const req = toWireRequest('m', { messages: [], responseSchema: { name: 'v', schema }, temperature: 0.2, maxOutputTokens: 100 })
    expect(req.response_format).toEqual({ type: 'json_schema', json_schema: { name: 'v', schema, strict: true } })
    expect(req.temperature).toBe(0.2)
    expect(req.max_tokens).toBe(100)
    expect(req.tools).toBeUndefined()
    expect(toWireRequest('m', { messages: [], responseSchema: { name: 'v', schema, strict: false } }).response_format?.json_schema.strict).toBe(false)
  })
})

describe('fromWireResponse (Req 2.2, 2.3, 2.5, 2.6)', () => {
  it('parses text answers with usage', () => {
    const res = fromWireResponse({ choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2 } }, info)
    expect(res).toEqual({ message: { role: 'assistant', content: 'hi' }, finishReason: 'stop', usage: { promptTokens: 9, completionTokens: 2 }, servedBy: info })
  })

  it('parses tool calls and maps null content to empty', () => {
    const res = fromWireResponse({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_messages', arguments: '{"query":"x"}' } }] }, finish_reason: 'tool_calls' }] }, info)
    expect(res.message).toEqual({ role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'search_messages', arguments: { query: 'x' } }] })
    expect(res.finishReason).toBe('tool_calls')
    expect(res.usage).toEqual({ promptTokens: null, completionTokens: null })
  })

  it.each([
    ['length', 'length'], ['content_filter', 'content_filter'], ['eos', 'other'],
  ])('maps finish_reason %s to %s', (wire, neutral) => {
    expect(fromWireResponse({ choices: [{ message: { content: 'x' }, finish_reason: wire }] }, info).finishReason).toBe(neutral)
  })

  it('rejects malformed tool arguments naming the tool', () => {
    const notJson = invalid({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', function: { name: 'get_image', arguments: '{oops' } }] } }] })
    expect(notJson.kind).toBe('invalid_response')
    expect(notJson.message).toContain('get_image')
    const notObject = invalid({ choices: [{ message: { content: null, tool_calls: [{ id: 'c', function: { name: 'list_chats', arguments: '[1,2]' } }] } }] })
    expect(notObject.message).toContain('list_chats')
  })

  it('rejects bodies without a message', () => {
    expect(invalid({}).kind).toBe('invalid_response')
    expect(invalid({ choices: [] }).kind).toBe('invalid_response')
    expect(invalid(null).kind).toBe('invalid_response')
    expect(invalid({ choices: [{ message: { content: 5 } }] }).kind).toBe('invalid_response')
  })
})

describe('mapHttpError (Req 6.1)', () => {
  const json = JSON.stringify({ error: { message: 'details here' } })
  it.each([
    [400, 'bad_request'], [413, 'bad_request'], [422, 'bad_request'], [401, 'auth'], [402, 'auth'],
    [403, 'permission_denied'], [408, 'timeout'], [429, 'rate_limited'], [500, 'server'], [502, 'server'],
    [503, 'server'], [504, 'server'], [599, 'server'], [409, 'bad_request'],
  ])('%i => %s', (status, kind) => {
    const err = mapHttpError(status, json, info)
    expect(err.kind).toBe(kind)
    expect(err.details.status).toBe(status)
    expect(err.message).toContain('details here')
  })

  it('404 with a JSON error body is model_not_found, without one it is a base URL problem', () => {
    expect(mapHttpError(404, json, info).kind).toBe('model_not_found')
    const cfg = mapHttpError(404, '<html>Not Found</html>', info)
    expect(cfg.kind).toBe('config')
    expect(cfg.message).toContain('/v1')
    expect(mapHttpError(404, '', info).kind).toBe('config')
  })

  it('truncates long provider messages to 300 characters', () => {
    const err = mapHttpError(400, JSON.stringify({ error: { message: 'x'.repeat(1000) } }), info)
    expect(err.message.length).toBeLessThan(320)
  })
})
