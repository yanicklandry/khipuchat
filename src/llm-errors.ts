// Error vocabulary for the LLM layer: one error class with a closed set of kinds, human-readable
// messages with a next step, and fallback eligibility (llm-provider Req 1.7, 6.1, 6.5, 7.1, 7.2).
import type { LlmProviderInfo } from './llm-types'

export type LlmErrorKind =
  | 'config' | 'cloud_not_allowed' | 'unreachable' | 'auth' | 'permission_denied'
  | 'model_not_found' | 'rate_limited' | 'bad_request' | 'server' | 'timeout'
  | 'invalid_response' | 'schema_invalid' | 'structured_output_invalid'

export const LLM_ERROR_KINDS: readonly LlmErrorKind[] = [
  'config', 'cloud_not_allowed', 'unreachable', 'auth', 'permission_denied',
  'model_not_found', 'rate_limited', 'bad_request', 'server', 'timeout',
  'invalid_response', 'schema_invalid', 'structured_output_invalid',
]

export interface LlmErrorDetails {
  readonly status?: number                 // HTTP status when applicable
  readonly problems?: readonly string[]    // config problems or schema validation messages
  readonly attempts?: number               // structured attempts made
  readonly primaryKind?: LlmErrorKind      // set on a fallback failure
  readonly info?: LlmProviderInfo
}

export class LlmError extends Error {
  readonly kind: LlmErrorKind
  readonly details: LlmErrorDetails

  constructor(kind: LlmErrorKind, message: string, details: LlmErrorDetails = {}) {
    super(message)
    this.name = 'LlmError'
    this.kind = kind
    this.details = details
  }
}

export function isLlmError(err: unknown): err is LlmError {
  return err instanceof LlmError
}

const FALLBACK_ELIGIBLE: ReadonlySet<LlmErrorKind> = new Set<LlmErrorKind>([
  'unreachable', 'timeout', 'server', 'rate_limited', 'auth', 'permission_denied',
])

/** True for the provider-availability kinds that a local fallback may absorb (Req 7.1, 7.2). */
export function isFallbackEligible(kind: LlmErrorKind): boolean {
  return FALLBACK_ELIGIBLE.has(kind)
}

const KIND_LABEL: Record<LlmErrorKind, string> = {
  config: 'configuration error',
  cloud_not_allowed: 'cloud use not allowed',
  unreachable: 'provider unreachable',
  auth: 'authentication failed',
  permission_denied: 'permission or region denied',
  model_not_found: 'model not found',
  rate_limited: 'rate limited',
  bad_request: 'invalid request',
  server: 'provider server error',
  timeout: 'request timed out',
  invalid_response: 'invalid response from provider',
  schema_invalid: 'invalid response schema',
  structured_output_invalid: 'answer did not match the schema',
}

function nextStep(err: LlmError, info: LlmProviderInfo): string | null {
  const ollama = info.provider === 'ollama'
  switch (err.kind) {
    case 'config':
      return null // the problems list already names each setting
    case 'cloud_not_allowed': {
      const base = `Set KHIPU_LLM_ALLOW_CLOUD=1 to allow sending content to ${info.endpointHost}`
      if (!ollama) return base
      const hostname = info.endpointHost.replace(/:\d+$/, '').replace(/^\[|\]$/g, '')
      const isAddress = /^[\d.]+$/.test(hostname) || hostname.includes(':')
      return `${base}. A non-local OLLAMA_HOST now requires this opt-in; ` + (isAddress
        ? 'if Ollama runs on this machine use OLLAMA_HOST=http://127.0.0.1:11434, or give a private server a hostname and list it in KHIPU_LLM_LOCAL_HOSTS (IP addresses cannot be listed)'
        : 'if that host is a private server you control, list it in KHIPU_LLM_LOCAL_HOSTS instead')
    }
    case 'unreachable':
      return ollama
        ? "Start 'ollama serve' or fix OLLAMA_HOST / KHIPU_LLM_BASE_URL"
        : 'Check KHIPU_LLM_BASE_URL and the network'
    case 'auth':
      return 'Check KHIPU_LLM_API_KEY (missing, invalid, revoked, or billing)'
    case 'permission_denied':
      return 'The key lacks access or the model is not available in this region; ' +
        'see Meta geographic use policy or set KHIPU_LLM_FALLBACK=ollama'
    case 'model_not_found':
      return ollama ? `Pull it first with: ollama pull ${info.model}` : 'Check KHIPU_LLM_MODEL'
    default:
      return null
  }
}

/**
 * Human-readable message for any failure: always names provider, endpoint host, and model (Req 6.5).
 * Non-LlmError inputs are wrapped as `server`. Built only from `info` (host only) and the error, so
 * it never contains the API key (Req 1.7).
 */
export function describeLlmError(err: unknown, clientInfo: LlmProviderInfo): string {
  const llmErr = isLlmError(err)
    ? err
    : new LlmError('server', err instanceof Error ? err.message : String(err))
  // The provider that actually failed (a fallback failure carries the fallback's info).
  const info = llmErr.details.info ?? clientInfo
  const parts = [`LLM ${KIND_LABEL[llmErr.kind]} (${info.provider} at ${info.endpointHost}, model ${info.model}): ${llmErr.message}`]
  const problems = llmErr.details.problems ?? []
  if (problems.length > 0 && !problems.every((p) => llmErr.message.includes(p))) {
    parts.push(...problems.map((p) => `  - ${p}`))
  }
  if (llmErr.details.primaryKind) parts.push(`Primary provider failed first: ${KIND_LABEL[llmErr.details.primaryKind]}.`)
  const step = nextStep(llmErr, info)
  if (step) parts.push(`Next step: ${step}.`)
  return parts.join('\n')
}
