// Local fallback: repeat a fallback-eligible primary failure once on the local Ollama client
// (llm-provider Req 7.1 to 7.4). The fallback client is a full createLlmClient, so the same egress
// gate and call log apply to it (Req 7.5).
import { LlmError, isFallbackEligible, isLlmError } from './llm-errors'
import type { LlmChatRequest, LlmClient, LlmResponse, LlmStructuredRequest, LlmStructuredResult } from './llm-types'

export function withFallback(
  primary: LlmClient,
  fallback: LlmClient,
  deps: { writeStderr?: (line: string) => void } = {},
): LlmClient {
  const writeStderr = deps.writeStderr ?? ((line: string) => { process.stderr.write(line) })

  async function run<R>(op: (client: LlmClient) => Promise<R>): Promise<R> {
    try {
      return await op(primary)
    } catch (primaryErr) {
      if (!isLlmError(primaryErr) || !isFallbackEligible(primaryErr.kind)) throw primaryErr
      const target = fallback.info
      writeStderr(`khipu: llm primary ${primaryErr.kind}, using fallback ${target.endpointHost} ${target.model}\n`)
      try {
        return await op(fallback)
      } catch (fallbackErr) {
        const kind = isLlmError(fallbackErr) ? fallbackErr.kind : 'server'
        const details = isLlmError(fallbackErr) ? fallbackErr.details : { info: target }
        const message = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
        throw new LlmError(kind, `fallback failed: ${message}; primary failed: ${primaryErr.kind}`, { ...details, primaryKind: primaryErr.kind })
      }
    }
  }

  return {
    info: primary.info,
    chat(request: LlmChatRequest): Promise<LlmResponse> {
      return run((client) => client.chat(request))
    },
    chatStructured<T>(request: LlmStructuredRequest<T>): Promise<LlmStructuredResult<T>> {
      return run((client) => client.chatStructured(request))
    },
  }
}
