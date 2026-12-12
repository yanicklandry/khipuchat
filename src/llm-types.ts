// Provider-neutral LLM vocabulary (llm-provider spec). Types only: no runtime code and no
// provider package import, so every caller (khipu ask, triage-agent) stays provider-agnostic.

export type LlmProviderKind = 'ollama' | 'openai-compatible'
export type LlmDestination = 'local' | 'cloud'

export interface LlmProviderInfo {
  readonly provider: LlmProviderKind
  readonly model: string
  readonly endpointHost: string        // hostname[:port] only, never path, query, or credentials
  readonly destination: LlmDestination
}

export type JsonSchemaObject = Readonly<Record<string, unknown>>

export interface LlmTool {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchemaObject  // JSON Schema object, e.g. ToolDefinition.inputSchema
}

export interface LlmToolCall {
  readonly id: string                    // provider id, or synthesized `call_<index>` for Ollama
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
}

export interface LlmSystemMessage { readonly role: 'system'; readonly content: string }
export interface LlmUserMessage { readonly role: 'user'; readonly content: string }
export interface LlmAssistantMessage {
  readonly role: 'assistant'
  readonly content: string               // '' when the provider returned null
  readonly toolCalls?: readonly LlmToolCall[]
}
export interface LlmToolResultMessage {
  readonly role: 'tool'
  readonly toolCallId: string
  readonly toolName: string
  readonly content: string
}
export type LlmMessage = LlmSystemMessage | LlmUserMessage | LlmAssistantMessage | LlmToolResultMessage

export type LlmFinishReason = 'stop' | 'tool_calls' | 'length' | 'content_filter' | 'other'

export interface LlmUsage {
  readonly promptTokens: number | null   // null = provider did not report
  readonly completionTokens: number | null
}

export interface LlmChatRequest {
  readonly messages: readonly LlmMessage[]
  readonly tools?: readonly LlmTool[]
  readonly temperature?: number
  readonly maxOutputTokens?: number
  readonly purpose?: string              // caller tag for the call log, e.g. 'ask', 'triage'
}

export interface LlmResponse {
  readonly message: LlmAssistantMessage
  readonly finishReason: LlmFinishReason
  readonly usage: LlmUsage
  readonly servedBy: LlmProviderInfo
}

/** T is the caller's static view of the schema; runtime conformance is enforced by validation. */
export interface LlmResponseSchema<T> {
  readonly name: string                  // ^[A-Za-z0-9_-]{1,64}$
  readonly schema: JsonSchemaObject      // root must be type 'object'
  readonly strict?: boolean              // default true: schema must satisfy the strict subset
  readonly __type?: T                    // phantom, never set at runtime
}

export interface LlmStructuredRequest<T> {
  readonly messages: readonly LlmMessage[]
  readonly schema: LlmResponseSchema<T>
  readonly temperature?: number
  readonly maxOutputTokens?: number
  readonly purpose?: string
}

export interface LlmStructuredResult<T> {
  readonly value: T
  readonly raw: string                   // the accepted answer text
  readonly attempts: 1 | 2
  readonly usage: LlmUsage               // summed over attempts; a field is null if any attempt reported null
  readonly servedBy: LlmProviderInfo
}

export interface LlmClient {
  readonly info: LlmProviderInfo
  chat(request: LlmChatRequest): Promise<LlmResponse>
  chatStructured<T>(request: LlmStructuredRequest<T>): Promise<LlmStructuredResult<T>>
}

/** Port implemented by provider adapters. Wire mapping only: no gate, no log, no validation. */
export interface LlmCompletionRequest {
  readonly messages: readonly LlmMessage[]
  readonly tools?: readonly LlmTool[]
  readonly responseSchema?: LlmResponseSchema<unknown>
  readonly temperature?: number
  readonly maxOutputTokens?: number
}

export interface LlmTransport {
  readonly info: LlmProviderInfo
  complete(request: LlmCompletionRequest): Promise<LlmResponse>   // rejects only with LlmError
}
