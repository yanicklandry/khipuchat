// Scripted LlmTransport for tests (llm-provider task 1.4; reusable by triage-agent).
// Returns scripted responses or throws scripted errors in order and records every request.
import type {
  LlmAssistantMessage, LlmCompletionRequest, LlmProviderInfo, LlmResponse, LlmToolCall, LlmTransport, LlmUsage,
} from '../../src/llm-types'

export const LOCAL_INFO: LlmProviderInfo = { provider: 'ollama', model: 'qwen2.5', endpointHost: '127.0.0.1:11434', destination: 'local' }
export const CLOUD_INFO: LlmProviderInfo = { provider: 'openai-compatible', model: 'muse-spark-1.3', endpointHost: 'api.meta.ai', destination: 'cloud' }

/** One scripted step: a response, an Error to throw, or a reply builder. */
export type FakeStep = LlmResponse | Error | ((request: LlmCompletionRequest) => LlmResponse)

export class FakeLlmTransport implements LlmTransport {
  readonly requests: LlmCompletionRequest[] = []
  private index = 0

  constructor(private readonly steps: FakeStep[], readonly info: LlmProviderInfo = LOCAL_INFO) {}

  async complete(request: LlmCompletionRequest): Promise<LlmResponse> {
    this.requests.push(structuredClone(request))
    const step = this.steps[this.index]
    this.index += 1
    if (step === undefined) throw new Error(`FakeLlmTransport: no scripted step ${this.index}`)
    if (step instanceof Error) throw step
    return typeof step === 'function' ? step(request) : step
  }

  get callCount(): number {
    return this.requests.length
  }
}

const UNKNOWN_USAGE: LlmUsage = { promptTokens: null, completionTokens: null }

/** A plain text answer served by `info`. */
export function textResponse(content: string, info: LlmProviderInfo = LOCAL_INFO, usage: LlmUsage = UNKNOWN_USAGE): LlmResponse {
  const message: LlmAssistantMessage = { role: 'assistant', content }
  return { message, finishReason: 'stop', usage, servedBy: info }
}

/** An answer that requests tool calls. */
export function toolCallResponse(calls: LlmToolCall[], info: LlmProviderInfo = LOCAL_INFO, usage: LlmUsage = UNKNOWN_USAGE): LlmResponse {
  const message: LlmAssistantMessage = { role: 'assistant', content: '', toolCalls: calls }
  return { message, finishReason: 'tool_calls', usage, servedBy: info }
}
