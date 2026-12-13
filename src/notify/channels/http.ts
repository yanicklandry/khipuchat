// The HTTP port every channel uses: global fetch with a 10 s timeout, HTTPS only (loopback
// allowed for tests), JSON or form bodies, and transient versus permanent classification
// (Req 7.5 to 7.7). Failure details carry only a status or a network code: never a URL,
// header, body, or token (3.5).
export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) =>
  Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>

export interface HttpResult { readonly status: number; readonly json: unknown; readonly retryAfterS: number | null; readonly header: (name: string) => string | null }
export interface HttpFailure { readonly kind: 'transient' | 'permanent'; readonly retryAfterS: number | null; readonly detail: string; readonly status: number | null; readonly json: unknown }
export interface HttpRequest {
  readonly method: 'GET' | 'POST'; readonly url: string; readonly headers?: Record<string, string>
  readonly form?: Record<string, string>; readonly json?: unknown; readonly signal?: AbortSignal; readonly timeoutMs?: number
}
export interface HttpPort { request(input: HttpRequest): Promise<HttpResult | HttpFailure> }

export const HTTP_TIMEOUT_MS = 10_000

export const isFailure = (r: unknown): r is HttpFailure =>
  typeof r === 'object' && r !== null && 'kind' in r && ((r as HttpFailure).kind === 'transient' || (r as HttpFailure).kind === 'permanent')

export function isAllowedUrl(raw: string): boolean {
  let url: URL
  try { url = new URL(raw) } catch { return false }
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

/** Seconds from a Retry-After header (seconds or an HTTP date), capped at one hour. */
export function retryAfterSeconds(value: string | null, nowMs: number = Date.now()): number | null {
  if (value === null || value.trim() === '') return null
  const n = Number(value)
  const s = Number.isFinite(n) ? n : (Date.parse(value) - nowMs) / 1000
  return Number.isFinite(s) && s >= 0 ? Math.min(3600, Math.ceil(s)) : null
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return null }
}

export function createHttpPort(fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike, timeoutMs: number = HTTP_TIMEOUT_MS): HttpPort {
  return {
    async request(input) {
      if (!isAllowedUrl(input.url)) return { kind: 'permanent', retryAfterS: null, detail: 'not https', status: null, json: null }
      const headers: Record<string, string> = { ...(input.headers ?? {}) }
      let body: string | undefined
      if (input.form !== undefined) {
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
        body = new URLSearchParams(input.form).toString()
      } else if (input.json !== undefined) {
        headers['Content-Type'] = 'application/json'
        body = JSON.stringify(input.json)
      }
      const timeout = AbortSignal.timeout(input.timeoutMs ?? timeoutMs)
      const signal = input.signal === undefined ? timeout : AbortSignal.any([timeout, input.signal])
      let res: Awaited<ReturnType<FetchLike>>
      let text: string
      try {
        res = await fetchImpl(input.url, { method: input.method, headers, body, signal })
        text = await res.text()
      } catch (err) {
        const name = (err as Error | null)?.name
        const timedOut = name === 'TimeoutError' || (name === 'AbortError' && timeout.aborted)
        return { kind: 'transient', retryAfterS: null, detail: timedOut ? 'timeout' : name === 'AbortError' ? 'aborted' : 'network', status: null, json: null }
      }
      const json = parseJson(text)
      const retryAfterS = retryAfterSeconds(res.headers.get('retry-after'))
      if (res.status >= 200 && res.status < 300) return { status: res.status, json, retryAfterS, header: (n) => res.headers.get(n) }
      const transient = res.status >= 500 || res.status === 429 || res.status === 408
      return { kind: transient ? 'transient' : 'permanent', retryAfterS, detail: `http ${res.status}`, status: res.status, json }
    },
  }
}
