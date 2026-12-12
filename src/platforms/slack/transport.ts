/**
 * Slack HTTP transport for both backends. Session (xoxc): form body with the token
 * plus the d cookie header. App (xoxp): form body with a Bearer header. Tokens never
 * appear in URLs, and every failure detail is redacted.
 */
import type { SlackCredentials } from './auth'
import { classifySlackError } from './auth'
import type { Clock, RateLimiter, SlackMethod } from './rate-limiter'
import { redactSecrets } from './redact'
import type { SlackFailure, SlackResult } from './types'

export interface TransportDeps {
  readonly fetch: typeof globalThis.fetch
  readonly clock: Clock
  readonly limiter: RateLimiter
  /** default https://slack.com/api */
  readonly baseUrl?: string
}

export interface CallOptions {
  readonly deadline: number | null
}

export interface SlackTransport {
  call<T extends { ok: boolean; error?: string }>(
    method: SlackMethod,
    params: Readonly<Record<string, string>>,
    options: CallOptions,
  ): Promise<SlackResult<T>>
}

export const MAX_ATTEMPTS = 3
const BACKOFF_MS = [1_000, 2_000, 4_000]
const DEFAULT_RETRY_AFTER_MS = 30_000

function retryAfterMs(header: string | null): number {
  const seconds = header === null ? NaN : Number(header)
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : DEFAULT_RETRY_AFTER_MS
}

type Attempt<T> =
  | { readonly kind: 'done'; readonly result: SlackResult<T> }
  | { readonly kind: 'rate_limited'; readonly waitMs: number }
  | { readonly kind: 'transient'; readonly detail: string }

export function createSlackTransport(credentials: SlackCredentials, deps: TransportDeps): SlackTransport {
  const base = (deps.baseUrl ?? 'https://slack.com/api').replace(/\/$/, '')
  const secrets = [credentials.token, ...(credentials.cookie === null ? [] : [credentials.cookie])]
  const redact = (text: string): string => redactSecrets(text, secrets)

  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' }
  if (credentials.backend === 'session') headers['Cookie'] = `d=${credentials.cookie ?? ''}`
  else headers['Authorization'] = `Bearer ${credentials.token}`

  async function attempt<T extends { ok: boolean; error?: string }>(
    method: SlackMethod, params: Readonly<Record<string, string>>,
  ): Promise<Attempt<T>> {
    const body = new URLSearchParams(params)
    if (credentials.backend === 'session') body.set('token', credentials.token)
    let res: Response
    try {
      res = await deps.fetch(`${base}/${method}`, { method: 'POST', headers, body: body.toString() })
    } catch (err) {
      return { kind: 'transient', detail: redact(`network error: ${err instanceof Error ? err.message : String(err)}`) }
    }
    if (res.status === 429) return { kind: 'rate_limited', waitMs: retryAfterMs(res.headers.get('Retry-After')) }
    if (res.status >= 500) return { kind: 'transient', detail: `HTTP ${res.status}` }
    let data: T
    try {
      data = (await res.json()) as T
    } catch {
      return res.status >= 400
        ? { kind: 'done', result: { ok: false, failure: { kind: 'api', code: `http_${res.status}` } } }
        : { kind: 'transient', detail: 'unreadable response body' }
    }
    if (data.ok) return { kind: 'done', result: { ok: true, value: data } }
    const code = typeof data.error === 'string' && data.error !== '' ? redact(data.error) : `http_${res.status}`
    if (code === 'ratelimited') return { kind: 'rate_limited', waitMs: retryAfterMs(res.headers.get('Retry-After')) }
    const failure: SlackFailure = { kind: classifySlackError(code), code }
    return { kind: 'done', result: { ok: false, failure } }
  }

  return {
    async call<T extends { ok: boolean; error?: string }>(
      method: SlackMethod, params: Readonly<Record<string, string>>, options: CallOptions,
    ): Promise<SlackResult<T>> {
      const { deadline } = options
      let last: SlackFailure = { kind: 'transient', detail: 'no attempt made' }
      for (let i = 0; i < MAX_ATTEMPTS; i++) {
        if ((await deps.limiter.acquire(method, deadline)) === 'deadline') return { ok: false, failure: { kind: 'deadline' } }
        const outcome = await attempt<T>(method, params)
        if (outcome.kind === 'done') return outcome.result
        if (outcome.kind === 'rate_limited') {
          deps.limiter.penalize(method, outcome.waitMs)
          last = { kind: 'rate_limited', retryAfterMs: outcome.waitMs }
          // The next acquire waits out the penalty, unless that passes the deadline.
          if (deadline !== null && deps.clock.now() + outcome.waitMs > deadline) return { ok: false, failure: last }
          continue
        }
        last = { kind: 'transient', detail: outcome.detail }
        if (i === MAX_ATTEMPTS - 1) break
        const wait = BACKOFF_MS[i] ?? BACKOFF_MS[BACKOFF_MS.length - 1]
        if (deadline !== null && deps.clock.now() + wait > deadline) return { ok: false, failure: { kind: 'deadline' } }
        await deps.clock.sleep(wait)
      }
      return { ok: false, failure: last }
    },
  }
}
