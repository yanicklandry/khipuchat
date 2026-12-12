// OpenAI-compatible transport: POST <baseUrl>/chat/completions with a per-attempt timeout and a
// bounded retry of rate-limited and server failures (llm-provider Req 1.4, 1.7, 6.2 to 6.4).
// Plain fetch, no SDK. The API key lives only in the Authorization header.
import type { LlmEndpointConfig } from './llm-config'
import { LlmError, isLlmError } from './llm-errors'
import { fromWireResponse, mapHttpError, toWireRequest } from './llm-openai-wire'
import type { LlmCompletionRequest, LlmResponse, LlmTransport } from './llm-types'

export interface OpenAiTransportDeps {
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number         // jitter source
  readonly now?: () => number            // ms clock for HTTP-date Retry-After
}

export const MAX_RETRIES = 2
export const MAX_RETRY_DELAY_MS = 30_000

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Retry-After as seconds or an HTTP date, capped at 30 s; null when absent or unparseable. */
export function retryAfterMs(header: string | null, now: number): number | null {
  if (header === null || header.trim() === '') return null
  const value = header.trim()
  const ms = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  if (!Number.isFinite(ms)) return null
  return Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS)
}

export function createOpenAiCompatibleTransport(config: LlmEndpointConfig, deps: OpenAiTransportDeps = {}): LlmTransport {
  const doFetch = deps.fetch ?? fetch
  const sleep = deps.sleep ?? defaultSleep
  const random = deps.random ?? Math.random
  const now = deps.now ?? Date.now
  const info = config.info
  const url = `${config.baseUrl}/chat/completions`
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (config.apiKey) headers['Authorization'] = `Bearer ${config.apiKey}`

  /** Belt and braces for Req 1.7: a provider could echo the key back in an error body. */
  const scrubText = (text: string): string => (config.apiKey ? text.split(config.apiKey).join('<redacted>') : text)
  const scrub = (err: LlmError): LlmError =>
    scrubText(err.message) === err.message ? err : new LlmError(err.kind, scrubText(err.message), err.details)

  async function attempt(body: string): Promise<{ response: LlmResponse } | { error: LlmError; retryAfter: number | null }> {
    let res: Response
    let text: string
    try {
      // redirect: 'error': a redirect would re-send the content to a host the egress gate never checked.
      res = await doFetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(config.timeoutMs) })
      text = await res.text()
    } catch (err) {
      const name = err instanceof Error ? err.name : ''
      if (name === 'TimeoutError' || name === 'AbortError') {
        return { error: new LlmError('timeout', `no answer within ${config.timeoutMs} ms`, { info }), retryAfter: null }
      }
      const reason = err instanceof Error ? err.message : String(err)
      return { error: scrub(new LlmError('unreachable', `could not reach ${info.endpointHost}: ${reason}`, { info })), retryAfter: null }
    }
    if (!res.ok) {
      // Scrub the body before mapHttpError truncates it, so no key prefix can survive the cut.
      return { error: scrub(mapHttpError(res.status, scrubText(text), info)), retryAfter: retryAfterMs(res.headers.get('retry-after'), now()) }
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { error: new LlmError('invalid_response', 'response body is not JSON', { info }), retryAfter: null }
    }
    try {
      return { response: fromWireResponse(parsed, info) }
    } catch (err) {
      if (isLlmError(err)) return { error: scrub(err), retryAfter: null }
      throw err
    }
  }

  return {
    info,
    async complete(request: LlmCompletionRequest): Promise<LlmResponse> {
      const body = JSON.stringify(toWireRequest(config.model, request))
      for (let n = 0; ; n++) {
        const result = await attempt(body)
        if ('response' in result) return result.response
        const { error, retryAfter } = result
        const transient = error.kind === 'rate_limited' || error.kind === 'server'
        if (!transient || n >= MAX_RETRIES) throw error
        await sleep(retryAfter ?? 1000 * 2 ** n + random() * 250)
      }
    },
  }
}
