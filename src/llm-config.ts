// Settings resolution and destination classification for the LLM layer (llm-provider Req 1, 4.1,
// 4.5 to 4.7, 7.5). Never reads process.env: callers pass the env. Problem strings name the setting
// and never echo the API key or a URL (which could carry credentials).
import { isIP } from 'node:net'
import { LlmError } from './llm-errors'
import type { LlmDestination, LlmProviderInfo, LlmProviderKind } from './llm-types'

export type LlmEnv = Readonly<Record<string, string | undefined>>

export interface LlmEndpointConfig {
  readonly provider: LlmProviderKind
  readonly baseUrl: string               // normalized, no trailing slash
  readonly model: string
  readonly apiKey: string | null
  readonly timeoutMs: number
  readonly info: LlmProviderInfo
  readonly localByOperator: boolean     // true only when local solely because the host is in KHIPU_LLM_LOCAL_HOSTS
}

export interface LlmConfig {
  readonly primary: LlmEndpointConfig
  readonly fallback: LlmEndpointConfig | null
  readonly allowCloud: boolean
  readonly localHosts: readonly string[]  // lowercased, deduplicated KHIPU_LLM_LOCAL_HOSTS entries
  readonly callLog: { readonly filePath: string | null; readonly includeContent: boolean }
}

export const LLM_PROVIDERS: readonly LlmProviderKind[] = ['ollama', 'openai-compatible']
export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434'
export const DEFAULT_OLLAMA_MODEL = 'qwen2.5'
export const DEFAULT_TIMEOUT_MS = 60_000

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// A last label of digits or 0x-hex makes URL parsing read the name as an IPv4 address (127, 0x7f.1).
const NUMERIC_LAST_LABEL = /^(?:0x[0-9a-f]*|\d+)$/

function isPlainHostname(entry: string): boolean {
  if (entry.length < 1 || entry.length > 253 || isIP(entry) !== 0) return false
  const labels = entry.split('.')
  return labels.every((label) => LABEL.test(label)) && !NUMERIC_LAST_LABEL.test(labels[labels.length - 1])
}

/** Parse KHIPU_LLM_LOCAL_HOSTS: trim, drop empties, lowercase, dedupe; one problem per invalid entry (Req 4.7). */
export function parseLocalHosts(raw: string | undefined): { hosts: readonly string[]; problems: readonly string[] } {
  const hosts: string[] = []
  const problems: string[] = []
  for (const part of (raw ?? '').split(',')) {
    const entry = part.trim().toLowerCase()
    if (entry === '') continue
    if (!isPlainHostname(entry)) {
      problems.push(`KHIPU_LLM_LOCAL_HOSTS: invalid entry '${entry}' (hostnames only, no wildcards, IPs, ports, or schemes)`)
    } else if (!hosts.includes(entry)) {
      hosts.push(entry)
    }
  }
  return { hosts, problems }
}

function classify(baseUrl: string, localHosts: readonly string[]): { destination: LlmDestination; byOperator: boolean } {
  const hostname = new URL(baseUrl).hostname.toLowerCase()
  if (hostname === 'localhost' || hostname === '[::1]' || hostname === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) {
    return { destination: 'local', byOperator: false }
  }
  if (localHosts.includes(hostname)) return { destination: 'local', byOperator: true }
  return { destination: 'cloud', byOperator: false }
}

/** Loopback and `localhost` are local; so are exact KHIPU_LLM_LOCAL_HOSTS matches; everything else is cloud (Req 4.1, 4.6). */
export function classifyDestination(baseUrl: string, localHosts: readonly string[] = []): LlmDestination {
  return classify(baseUrl, localHosts).destination
}

/** hostname[:port] only: never path, query, or credentials. */
export function endpointHost(baseUrl: string): string {
  return new URL(baseUrl).host
}

function setting(env: LlmEnv, name: string): string | undefined {
  const value = env[name]?.trim()
  return value === undefined || value === '' ? undefined : value
}

/** Ollama hosts follow the ollama client's own rules: ':port' means loopback, no scheme means http with port 11434. */
function normalizeOllamaHost(raw: string): string {
  if (raw.startsWith(':')) return `http://127.0.0.1${raw}`
  if (raw.includes('://')) return raw
  const withScheme = `http://${raw}`
  try {
    const url = new URL(withScheme)
    if (url.port === '') url.port = '11434'
    return url.toString()
  } catch {
    return withScheme
  }
}

/** Validate and normalize a base URL; returns null and records a problem when unusable. */
function checkUrl(raw: string, source: string, problems: string[]): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    problems.push(`${source}: not a valid absolute URL`)
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    problems.push(`${source}: must use http or https`)
    return null
  }
  if (url.username !== '' || url.password !== '') {
    problems.push(`${source}: must not contain credentials (use KHIPU_LLM_API_KEY)`)
    return null
  }
  if (url.search !== '' || url.hash !== '') {
    problems.push(`${source}: must not contain a query string or fragment`)
    return null
  }
  return url.toString().replace(/\/+$/, '')
}

interface EndpointInput {
  readonly provider: LlmProviderKind
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string | null
}

function buildEndpoint(input: EndpointInput, timeoutMs: number, localHosts: readonly string[]): LlmEndpointConfig {
  const { destination, byOperator } = classify(input.baseUrl, localHosts)
  return {
    ...input,
    timeoutMs,
    localByOperator: byOperator,
    info: { provider: input.provider, model: input.model, endpointHost: endpointHost(input.baseUrl), destination },
  }
}

/** Resolve every LLM setting; collects all problems and throws one LlmError('config') (Req 1.5, 1.6, 4.7). */
export function resolveLlmConfig(env: LlmEnv): LlmConfig {
  const problems: string[] = []
  const rawProvider = setting(env, 'KHIPU_LLM_PROVIDER') ?? 'ollama'
  const provider = LLM_PROVIDERS.find((p) => p === rawProvider)
  if (!provider) problems.push(`KHIPU_LLM_PROVIDER: unknown provider '${rawProvider}' (accepted: ${LLM_PROVIDERS.join(', ')})`)

  const { hosts: localHosts, problems: hostProblems } = parseLocalHosts(env['KHIPU_LLM_LOCAL_HOSTS'])
  problems.push(...hostProblems)

  const rawTimeout = setting(env, 'KHIPU_LLM_TIMEOUT_MS')
  const timeoutMs = rawTimeout === undefined ? DEFAULT_TIMEOUT_MS : Number(rawTimeout)
  if (!/^\d+$/.test(rawTimeout ?? '1') || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    problems.push('KHIPU_LLM_TIMEOUT_MS: must be a positive integer (milliseconds)')
  }

  const ollamaHost = setting(env, 'OLLAMA_HOST')
  const ollamaModel = setting(env, 'OLLAMA_MODEL') ?? DEFAULT_OLLAMA_MODEL
  const genericUrl = setting(env, 'KHIPU_LLM_BASE_URL')
  const genericModel = setting(env, 'KHIPU_LLM_MODEL')

  let primary: EndpointInput | null = null
  if (provider === 'ollama') {
    const source = genericUrl !== undefined ? 'KHIPU_LLM_BASE_URL' : 'OLLAMA_HOST'
    const raw = genericUrl ?? ollamaHost ?? DEFAULT_OLLAMA_URL
    const baseUrl = checkUrl(normalizeOllamaHost(raw), source, problems)
    if (baseUrl) primary = { provider, baseUrl, model: genericModel ?? ollamaModel, apiKey: null }
  } else if (provider === 'openai-compatible') {
    if (genericUrl === undefined) problems.push('KHIPU_LLM_BASE_URL: required for the openai-compatible provider')
    if (genericModel === undefined) problems.push('KHIPU_LLM_MODEL: required for the openai-compatible provider')
    const baseUrl = genericUrl === undefined ? null : checkUrl(genericUrl, 'KHIPU_LLM_BASE_URL', problems)
    if (baseUrl && genericModel !== undefined) {
      primary = { provider, baseUrl, model: genericModel, apiKey: setting(env, 'KHIPU_LLM_API_KEY') ?? null }
    }
  }

  let fallback: EndpointInput | null = null
  const rawFallback = setting(env, 'KHIPU_LLM_FALLBACK')
  if (rawFallback !== undefined && rawFallback !== 'ollama') {
    problems.push(`KHIPU_LLM_FALLBACK: unknown value '${rawFallback}' (accepted: ollama)`)
  } else if (rawFallback === 'ollama' && provider === 'ollama') {
    problems.push('KHIPU_LLM_FALLBACK: only valid with KHIPU_LLM_PROVIDER=openai-compatible')
  } else if (rawFallback === 'ollama') {
    const baseUrl = checkUrl(normalizeOllamaHost(ollamaHost ?? DEFAULT_OLLAMA_URL), 'OLLAMA_HOST', problems)
    if (baseUrl) fallback = { provider: 'ollama', baseUrl, model: ollamaModel, apiKey: null }
  }

  if (problems.length > 0 || primary === null) {
    throw new LlmError('config', `invalid LLM settings: ${problems.join('; ')}`, { problems })
  }
  return {
    primary: buildEndpoint(primary, timeoutMs, localHosts),
    fallback: fallback ? buildEndpoint(fallback, timeoutMs, localHosts) : null,
    allowCloud: env['KHIPU_LLM_ALLOW_CLOUD'] === '1',
    localHosts,
    callLog: {
      filePath: setting(env, 'KHIPU_LLM_CALL_LOG') ?? null,
      includeContent: env['KHIPU_LLM_LOG_CONTENT'] === '1',
    },
  }
}
