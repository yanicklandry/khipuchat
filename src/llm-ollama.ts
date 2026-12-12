// Ollama transport: neutral requests to the `ollama` package and back (llm-provider Req 2, 3.1, 6.1,
// 6.4). The only importer of `ollama`. Wire mapping only: no gate, no log, no validation.
import { Ollama, type ChatRequest, type ChatResponse, type Message, type Tool } from 'ollama'
import type { LlmEndpointConfig } from './llm-config'
import { LlmError, isLlmError } from './llm-errors'
import type {
  LlmCompletionRequest, LlmFinishReason, LlmMessage, LlmProviderInfo, LlmResponse, LlmTool, LlmToolCall, LlmTransport,
} from './llm-types'

export interface OllamaChatPort {
  chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse>
}

/** Wrap fetch so each request is abandoned after `timeoutMs` (Req 6.4) and never follows a redirect. */
export function withTimeout(base: typeof fetch, timeoutMs: number): typeof fetch {
  return (input, init) => {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    // redirect: 'error' so a local endpoint cannot forward content past the egress gate and call log.
    return base(input, { ...init, signal, redirect: 'error' })
  }
}

function toOllamaMessage(m: LlmMessage): Message {
  switch (m.role) {
    case 'system':
    case 'user':
      return { role: m.role, content: m.content }
    case 'assistant':
      return m.toolCalls && m.toolCalls.length > 0
        ? { role: 'assistant', content: m.content, tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: { ...c.arguments } } })) }
        : { role: 'assistant', content: m.content }
    case 'tool':
      return { role: 'tool', content: m.content, tool_name: m.toolName }
  }
}

function toOllamaTool(t: LlmTool): Tool {
  return {
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters as unknown as Tool['function']['parameters'] },
  }
}

export function toOllamaRequest(model: string, request: LlmCompletionRequest): ChatRequest & { stream: false } {
  const out: ChatRequest & { stream: false } = { model, messages: request.messages.map(toOllamaMessage), stream: false }
  if (request.tools && request.tools.length > 0) out.tools = request.tools.map(toOllamaTool)
  if (request.responseSchema) out.format = { ...request.responseSchema.schema }
  const options: NonNullable<ChatRequest['options']> = {}
  if (request.temperature !== undefined) options.temperature = request.temperature
  if (request.maxOutputTokens !== undefined) options.num_predict = request.maxOutputTokens
  if (Object.keys(options).length > 0) out.options = options
  return out
}

function asArguments(raw: unknown, tool: string, info: LlmProviderInfo): Readonly<Record<string, unknown>> {
  let value = raw
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { value = undefined }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new LlmError('invalid_response', `tool call '${tool}' has arguments that are not a key/value object`, { info })
  }
  return value as Record<string, unknown>
}

const numberOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

export function fromOllamaResponse(res: ChatResponse, info: LlmProviderInfo): LlmResponse {
  const calls: LlmToolCall[] = (res.message?.tool_calls ?? []).map((c, i) => ({
    id: `call_${i}`,
    name: c.function.name,
    arguments: asArguments(c.function.arguments, c.function.name, info),
  }))
  const finishReason: LlmFinishReason = calls.length > 0 ? 'tool_calls' : res.done_reason === 'length' ? 'length' : 'stop'
  const content = res.message?.content ?? ''
  return {
    message: calls.length > 0 ? { role: 'assistant', content, toolCalls: calls } : { role: 'assistant', content },
    finishReason,
    usage: { promptTokens: numberOrNull(res.prompt_eval_count), completionTokens: numberOrNull(res.eval_count) },
    servedBy: info,
  }
}

const CONNECTION_MARKERS = ['econnrefused', 'fetch failed', 'enotfound', 'econnreset', 'unable to connect', 'eai_again', 'ehostunreach']
const MISSING_MODEL_MARKERS = ['not found', 'try pulling', 'no such model']

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = err.cause instanceof Error ? ` ${err.cause.message} ${(err.cause as { code?: unknown }).code ?? ''}` : ''
  return `${err.message}${cause}`
}

/** Generalizes the former ask.ts classifyOllamaError into the neutral categories. */
export function mapOllamaError(err: unknown, info: LlmProviderInfo): LlmError {
  if (isLlmError(err)) return err
  const text = errorText(err)
  const lower = text.toLowerCase()
  const name = err instanceof Error ? err.name : ''
  if (name === 'AbortError' || name === 'TimeoutError' || lower.includes('aborted') || lower.includes('timed out')) {
    return new LlmError('timeout', `no answer within the timeout (${text})`, { info })
  }
  const status = (err as { status_code?: unknown } | null)?.status_code
  if (name === 'ResponseError' && typeof status === 'number') {
    if (status === 404 || MISSING_MODEL_MARKERS.some((m) => lower.includes(m))) {
      return new LlmError('model_not_found', `model "${info.model}" is not available on the Ollama server (${text})`, { status, info })
    }
    return new LlmError('server', text, { status, info })
  }
  if (CONNECTION_MARKERS.some((m) => lower.includes(m))) {
    return new LlmError('unreachable', `could not reach Ollama at ${info.endpointHost} (${text})`, { info })
  }
  if (MISSING_MODEL_MARKERS.some((m) => lower.includes(m))) {
    return new LlmError('model_not_found', `model "${info.model}" is not available on the Ollama server (${text})`, { info })
  }
  return new LlmError('server', text, { info })
}

export function createOllamaTransport(
  config: LlmEndpointConfig,
  deps: { client?: OllamaChatPort; fetch?: typeof fetch } = {},
): LlmTransport {
  const client: OllamaChatPort = deps.client ??
    new Ollama({ host: config.baseUrl, fetch: withTimeout(deps.fetch ?? fetch, config.timeoutMs) })
  const info = config.info
  return {
    info,
    async complete(request: LlmCompletionRequest): Promise<LlmResponse> {
      let res: ChatResponse
      try {
        res = await client.chat(toOllamaRequest(config.model, request))
      } catch (err) {
        throw mapOllamaError(err, info)
      }
      return fromOllamaResponse(res, info)
    },
  }
}
