// The laptop reporter: one CoreLocationCLI fix posted as a laptop report. Messages never
// contain the token; logs never contain coordinates (3.3, 5.6).
import * as os from 'node:os'
import { resolveReporterConfig } from './config'
import {
  coreLocationSearchPaths,
  findCoreLocationCli,
  runCoreLocation,
  describeCoreLocationError,
  type CoreLocationError,
} from './corelocation'
import { PresenceConfigError } from './types'

export type ReporterError =
  | { readonly kind: 'config'; readonly problems: readonly string[] }
  | { readonly kind: 'insecure-url'; readonly host: string }
  | { readonly kind: 'location'; readonly error: CoreLocationError }
  | { readonly kind: 'unreachable'; readonly message: string }
  | { readonly kind: 'rejected'; readonly status: number; readonly error?: string }

export interface ReporterDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly fetch?: typeof fetch
  readonly locate?: (bin: string) => ReturnType<typeof runCoreLocation>
  readonly now?: () => Date
  readonly timeZone?: () => string
  /** --corelocation <path>; wins over KHIPU_CORELOCATIONCLI */
  readonly coreLocationBin?: string
  /** binary lookup seam for tests */
  readonly exists?: (p: string) => boolean
  readonly hostname?: () => string
}

export type ReportOutcome =
  | { readonly ok: true; readonly recorded: boolean; readonly at: number }
  | { readonly ok: false; readonly error: ReporterError }

export const REPORT_PATH = '/v1/presence/report'
export const REPORT_TIMEOUT_MS = 15_000
const DEVICE_ID_MAX = 64

/** 127.0.0.0/8, ::1 and localhost may use plain HTTP (3.5). */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

const scrub = (text: string, token: string): string => (token ? text.split(token).join('<token>') : text)

export async function runLaptopReport(deps: ReporterDeps = {}): Promise<ReportOutcome> {
  const env = deps.env ?? process.env
  let cfg
  try {
    cfg = resolveReporterConfig(env)
  } catch (err) {
    if (err instanceof PresenceConfigError) return { ok: false, error: { kind: 'config', problems: err.problems } }
    throw err
  }
  // Keep a path prefix of the base URL (a reverse proxy at /khipu, for example).
  const endpoint = new URL(cfg.url)
  endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, '')}${REPORT_PATH}`
  endpoint.search = ''
  endpoint.hash = ''
  if (endpoint.protocol === 'http:' && !isLoopbackHost(endpoint.hostname)) {
    return { ok: false, error: { kind: 'insecure-url', host: endpoint.hostname } }
  }

  const explicit = deps.coreLocationBin ?? cfg.coreLocationBin
  const bin = findCoreLocationCli(explicit, deps.exists, env['PATH'])
  if (bin === null) {
    return { ok: false, error: { kind: 'location', error: { kind: 'not-found', searched: coreLocationSearchPaths(explicit, env['PATH']) } } }
  }
  const located = await (deps.locate ?? ((b: string) => runCoreLocation(b)))(bin)
  if (!located.ok) return { ok: false, error: { kind: 'location', error: located.error } }

  const at = Math.floor((deps.now ?? (() => new Date()))().getTime() / 1000)
  const body = {
    device: 'laptop',
    lat: located.fix.lat,
    lon: located.fix.lon,
    accuracy_m: located.fix.accuracy_m,
    at,
    tz: (deps.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone))(),
    source: 'laptop-agent',
    device_id: (deps.hostname ?? os.hostname)().slice(0, DEVICE_ID_MAX),
  }

  let response: Response
  try {
    response = await (deps.fetch ?? fetch)(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify(body),
      // A redirect could lead to plain HTTP elsewhere (3.5): never follow one.
      redirect: 'manual',
      signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
    })
  } catch (err) {
    const message = err instanceof Error ? (err.name === 'TimeoutError' ? `no answer within ${REPORT_TIMEOUT_MS / 1000} s` : err.message) : String(err)
    return { ok: false, error: { kind: 'unreachable', message: scrub(message, cfg.token).slice(0, 200) } }
  }

  let reply: unknown = null
  try {
    reply = await response.json()
  } catch {
    reply = null
  }
  const obj = typeof reply === 'object' && reply !== null ? (reply as Record<string, unknown>) : {}
  if (!response.ok) {
    const error =
      response.status >= 300 && response.status < 400
        ? 'redirect refused'
        : typeof obj['error'] === 'string'
          ? scrub(obj['error'], cfg.token).slice(0, 80)
          : undefined
    return { ok: false, error: { kind: 'rejected', status: response.status, error } }
  }
  // A proxy or captive portal answering 200 with a page is not the presence endpoint.
  if (obj['ok'] !== true) return { ok: false, error: { kind: 'rejected', status: response.status, error: 'unexpected reply' } }
  return { ok: true, recorded: obj['recorded'] === true, at }
}

/** Never contains the token. */
export function describeReporterError(e: ReporterError): string {
  switch (e.kind) {
    case 'config':
      return `Presence reporter is not configured:\n${e.problems.map((p) => `  - ${p}`).join('\n')}`
    case 'insecure-url':
      return `Refusing to send the location over plain HTTP to ${e.host}. Use an https:// KHIPU_PRESENCE_URL (plain http is allowed only for localhost).`
    case 'location':
      return describeCoreLocationError(e.error)
    case 'unreachable':
      return `Could not reach the khipuchat server: ${e.message}`
    case 'rejected':
      return e.status === 401
        ? 'The server rejected the token (401). Check KHIPU_PRESENCE_TOKEN.'
        : `The server rejected the report (HTTP ${e.status}${e.error ? `, ${e.error}` : ''}).`
  }
}
