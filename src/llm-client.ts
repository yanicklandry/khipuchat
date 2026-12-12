// The single policy owner of the LLM layer: cloud egress gate, cloud call log, free-text chat, and
// structured chat with one corrective retry (llm-provider Req 3, 4.2 to 4.4, 5.1, 5.6).
// Never imports a transport; transports never import this module.
import type { CallLogEntry, CallLogSink } from './llm-call-log'
import { LlmError, isLlmError } from './llm-errors'
import { compileResponseSchema, correctiveTurn } from './llm-structured'
import type {
  LlmChatRequest, LlmClient, LlmCompletionRequest, LlmMessage, LlmResponse, LlmStructuredRequest, LlmStructuredResult,
  LlmTransport, LlmUsage,
} from './llm-types'

export interface LlmClientOptions {
  readonly allowCloud: boolean
  readonly sink: CallLogSink
  readonly includeContent: boolean
  readonly now?: () => number            // ms clock, injectable for tests
}

interface CallMeta {
  readonly operation: 'chat' | 'structured'
  readonly purpose: string | null
  readonly attempt: number
}

function sumUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  const add = (x: number | null, y: number | null): number | null => (x === null || y === null ? null : x + y)
  return { promptTokens: add(a.promptTokens, b.promptTokens), completionTokens: add(a.completionTokens, b.completionTokens) }
}

export function createLlmClient(transport: LlmTransport, options: LlmClientOptions): LlmClient {
  const info = transport.info
  const now = options.now ?? Date.now
  const cloud = info.destination === 'cloud'

  /** Req 4.2 to 4.4: refuse a cloud destination before any network request unless opted in. */
  function gate(): void {
    if (cloud && !options.allowCloud) {
      throw new LlmError('cloud_not_allowed', `sending content to ${info.endpointHost} requires KHIPU_LLM_ALLOW_CLOUD=1`, { info })
    }
  }

  /** One transport call: at most one call-log entry, and only for a cloud destination (Req 5.1, 5.6). */
  async function call(request: LlmCompletionRequest, meta: CallMeta): Promise<LlmResponse> {
    gate()
    const started = now()
    const log = (outcome: 'ok' | 'error', res: LlmResponse | null, err: LlmError | null): void => {
      if (!cloud) return
      const entry: CallLogEntry = {
        ts: new Date(started).toISOString(),
        event: 'llm_call',
        provider: info.provider,
        endpointHost: info.endpointHost,
        model: info.model,
        operation: meta.operation,
        purpose: meta.purpose,
        outcome,
        errorKind: err?.kind ?? null,
        durationMs: Math.max(0, now() - started),
        attempt: meta.attempt,
        promptTokens: res?.usage.promptTokens ?? null,
        completionTokens: res?.usage.completionTokens ?? null,
        ...(options.includeContent ? { content: { request: request.messages, answer: res?.message.content ?? null } } : {}),
      }
      try {
        options.sink.write(entry)
      } catch {
        // Req 5.5: a logging failure never changes the call result (createCallLogSink reports its own failures)
      }
    }
    try {
      const res = await transport.complete(request)
      log('ok', res, null)
      return res
    } catch (err) {
      const llmErr = isLlmError(err) ? err : new LlmError('server', err instanceof Error ? err.message : String(err), { info })
      log('error', null, llmErr)
      throw llmErr
    }
  }

  function completion(messages: readonly LlmMessage[], extra: Omit<LlmCompletionRequest, 'messages'>): LlmCompletionRequest {
    const out: { -readonly [K in keyof LlmCompletionRequest]: LlmCompletionRequest[K] } = { messages }
    if (extra.tools && extra.tools.length > 0) out.tools = extra.tools
    if (extra.responseSchema) out.responseSchema = extra.responseSchema
    if (extra.temperature !== undefined) out.temperature = extra.temperature
    if (extra.maxOutputTokens !== undefined) out.maxOutputTokens = extra.maxOutputTokens
    return out
  }

  return {
    info,

    async chat(request: LlmChatRequest): Promise<LlmResponse> {
      const req = completion(request.messages, request)
      return call(req, { operation: 'chat', purpose: request.purpose ?? null, attempt: 1 })
    },

    async chatStructured<T>(request: LlmStructuredRequest<T>): Promise<LlmStructuredResult<T>> {
      const compiled = compileResponseSchema(request.schema) // Req 3.5: before the gate and any network
      gate()
      const extra = { responseSchema: request.schema as LlmStructuredRequest<unknown>['schema'], temperature: request.temperature, maxOutputTokens: request.maxOutputTokens }
      const purpose = request.purpose ?? null
      const first = await call(completion(request.messages, extra), { operation: 'structured', purpose, attempt: 1 })
      const firstCheck = compiled.validate(first.message.content)
      if (firstCheck.ok) {
        return { value: firstCheck.value, raw: first.message.content, attempts: 1, usage: first.usage, servedBy: first.servedBy }
      }
      const retryMessages: LlmMessage[] = [
        ...request.messages,
        { role: 'assistant', content: first.message.content },
        correctiveTurn(compiled.name, firstCheck.problems),
      ]
      const second = await call(completion(retryMessages, extra), { operation: 'structured', purpose, attempt: 2 })
      const secondCheck = compiled.validate(second.message.content)
      if (secondCheck.ok) {
        return { value: secondCheck.value, raw: second.message.content, attempts: 2, usage: sumUsage(first.usage, second.usage), servedBy: second.servedBy }
      }
      throw new LlmError(
        'structured_output_invalid',
        `answer did not match schema '${compiled.name}' after 2 attempts: ${secondCheck.problems.join('; ')}`,
        { problems: secondCheck.problems, attempts: 2, info },
      )
    },
  }
}
