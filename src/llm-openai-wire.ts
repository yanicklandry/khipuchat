// Chat Completions wire types and pure mapping functions for OpenAI-compatible endpoints such as
// Muse Spark on the Meta Model API (llm-provider Req 2, 3.1, 6.1). Responses are parsed from
// `unknown` with type guards only.
import { LlmError, type LlmErrorKind } from './llm-errors'
import type {
  JsonSchemaObject, LlmCompletionRequest, LlmFinishReason, LlmMessage, LlmProviderInfo, LlmResponse, LlmToolCall,
} from './llm-types'

export interface WireToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export type WireMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }
export interface WireRequest {
  model: string
  messages: WireMessage[]
  tools?: { type: 'function'; function: { name: string; description: string; parameters: JsonSchemaObject } }[]
  response_format?: { type: 'json_schema'; json_schema: { name: string; schema: JsonSchemaObject; strict: boolean } }
  temperature?: number
  max_tokens?: number
  stream: false
}

function toWireMessage(m: LlmMessage): WireMessage {
  switch (m.role) {
    case 'system':
    case 'user':
      return { role: m.role, content: m.content }
    case 'assistant':
      // Assistant turns with tool calls are replayed in full (Meta returns 400 otherwise).
      return m.toolCalls && m.toolCalls.length > 0
        ? {
            role: 'assistant',
            content: m.content === '' ? null : m.content,
            tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
          }
        : { role: 'assistant', content: m.content }
    case 'tool':
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content }
  }
}

/** Never emits tool_choice (Meta accepts only the default `auto`) and never streams. */
export function toWireRequest(model: string, request: LlmCompletionRequest): WireRequest {
  const out: WireRequest = { model, messages: request.messages.map(toWireMessage), stream: false }
  if (request.tools && request.tools.length > 0) {
    out.tools = request.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }))
  }
  if (request.responseSchema) {
    const { name, schema, strict } = request.responseSchema
    out.response_format = { type: 'json_schema', json_schema: { name, schema, strict: strict ?? true } }
  }
  if (request.temperature !== undefined) out.temperature = request.temperature
  if (request.maxOutputTokens !== undefined) out.max_tokens = request.maxOutputTokens
  return out
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const numberOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

function invalid(message: string, info: LlmProviderInfo): LlmError {
  return new LlmError('invalid_response', message, { info })
}

function parseToolCall(raw: unknown, index: number, info: LlmProviderInfo): LlmToolCall {
  const fn = isRecord(raw) ? raw['function'] : undefined
  if (!isRecord(raw) || !isRecord(fn) || typeof fn['name'] !== 'string') {
    throw invalid(`tool call ${index} is malformed`, info)
  }
  const name = fn['name']
  const id = typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : `call_${index}`
  let args: unknown = fn['arguments']
  if (typeof args === 'string') {
    try {
      args = args.trim() === '' ? {} : JSON.parse(args)
    } catch {
      throw invalid(`tool call '${name}' has arguments that are not valid JSON`, info)
    }
  }
  if (!isRecord(args)) throw invalid(`tool call '${name}' has arguments that are not a key/value object`, info)
  return { id, name, arguments: args }
}

const FINISH: Readonly<Record<string, LlmFinishReason>> = { stop: 'stop', tool_calls: 'tool_calls', length: 'length', content_filter: 'content_filter' }

export function fromWireResponse(body: unknown, info: LlmProviderInfo): LlmResponse {
  const choices = isRecord(body) ? body['choices'] : undefined
  const choice: unknown = Array.isArray(choices) ? choices[0] : undefined
  const message = isRecord(choice) ? choice['message'] : undefined
  if (!isRecord(choice) || !isRecord(message)) throw invalid('response has no choices[0].message', info)
  const rawContent = message['content']
  if (rawContent !== null && rawContent !== undefined && typeof rawContent !== 'string') {
    throw invalid('response message content is not text', info)
  }
  const content = typeof rawContent === 'string' ? rawContent : ''
  const rawCalls = message['tool_calls']
  if (rawCalls !== undefined && rawCalls !== null && !Array.isArray(rawCalls)) throw invalid('response tool_calls is not a list', info)
  const calls = (rawCalls ?? []).map((c: unknown, i: number) => parseToolCall(c, i, info))
  const reason = choice['finish_reason']
  const finishReason: LlmFinishReason = typeof reason === 'string' ? (FINISH[reason] ?? 'other') : calls.length > 0 ? 'tool_calls' : 'other'
  const usage = isRecord(body) && isRecord(body['usage']) ? body['usage'] : {}
  return {
    message: calls.length > 0 ? { role: 'assistant', content, toolCalls: calls } : { role: 'assistant', content },
    finishReason,
    usage: { promptTokens: numberOrNull(usage['prompt_tokens']), completionTokens: numberOrNull(usage['completion_tokens']) },
    servedBy: info,
  }
}

function errorBody(bodyText: string): { hasJsonError: boolean; message: string | null } {
  try {
    const parsed: unknown = JSON.parse(bodyText)
    if (!isRecord(parsed) || parsed['error'] === undefined) return { hasJsonError: false, message: null }
    const err = parsed['error']
    const message = isRecord(err) && typeof err['message'] === 'string' ? err['message'] : typeof err === 'string' ? err : null
    return { hasJsonError: true, message }
  } catch {
    return { hasJsonError: false, message: null }
  }
}

function kindForStatus(status: number, hasJsonError: boolean): LlmErrorKind {
  if (status === 400 || status === 413 || status === 422) return 'bad_request'
  if (status === 401 || status === 402) return 'auth'
  if (status === 403) return 'permission_denied'
  if (status === 404) return hasJsonError ? 'model_not_found' : 'config'
  if (status === 408) return 'timeout'
  if (status === 429) return 'rate_limited'
  if (status >= 500 && status <= 599) return 'server'
  return 'bad_request'
}

/** Map an HTTP failure to one category; the message uses the provider's error.message (300 chars max). */
export function mapHttpError(status: number, bodyText: string, info: LlmProviderInfo): LlmError {
  const { hasJsonError, message } = errorBody(bodyText)
  const kind = kindForStatus(status, hasJsonError)
  if (kind === 'config') {
    const problem = 'KHIPU_LLM_BASE_URL: endpoint path not found, check that KHIPU_LLM_BASE_URL ends with /v1'
    return new LlmError('config', `HTTP 404: ${problem}`, { status, info, problems: [problem] })
  }
  const detail = message === null ? '' : `: ${message.slice(0, 300)}`
  return new LlmError(kind, `HTTP ${status}${detail}`, { status, info })
}
