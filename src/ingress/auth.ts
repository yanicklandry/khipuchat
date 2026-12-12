import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { Request, RequestHandler } from 'express'
import { redactCapabilityPath, verifyCapability } from './capability'
import { INGRESS_CAPABILITY_LOCAL, type IngressLogger, type ModuleAuthInfo, type TokenSet } from './types'

// Authentication for every non-health ingress request: a header token, or a
// signed capability on a declared capability path. Every failure gets the same
// 401; only the log line says why, and it never carries a credential.
// All path matching is exact and case-sensitive on the raw request target, so
// an odd spelling of a path grants less (master token only), never more.

export type AuthFailureReason =
  | 'missing' | 'invalid' | 'query-token' | 'malformed'
  | 'capability-invalid' | 'capability-expired'

export interface AuthMiddlewareOptions {
  /** IngressConfig.signingKey; null turns capability authentication off. */
  readonly signingKey: string | null
  /** Clock seam; the same clock as IngressContext.now. */
  readonly now: () => Date
}

type Credential =
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly reason: AuthFailureReason }

const UNAUTHORIZED_BODY = { error: 'unauthorized' } as const
const CHALLENGE = 'Bearer realm="khipuchat"'
const QUERY_TOKEN_KEYS: readonly string[] = ['token', 'access_token', 'key']
const KNOWN_SCHEME = /^(bearer|basic)(?:\s|$)/i
const BEARER = /^bearer +(\S+)$/i
const BASIC = /^basic +([A-Za-z0-9+/]+={0,2})$/i

/** "<payload>.<exp>.<sig>"; the lookbehind keeps the scan linear on long input. */
const CAPABILITY_SHAPE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}\.[0-9]+\.[A-Za-z0-9_-]/
const PERCENT_ESCAPE = /%([0-9A-Fa-f]{2})/g
const PERCENT_ESCAPE_LEFT = /%[0-9A-Fa-f]{2}/
const MAX_DECODE_PASSES = 4
const MASK = '<capability>'
/** Scheme and authority (with any userinfo) of an absolute-form request target. */
const ABSOLUTE_ORIGIN = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/

const found = (token: string): Credential => ({ ok: true, token })
const failed = (reason: AuthFailureReason): Credential => ({ ok: false, reason })

/** The password of "user:password"; the username is ignored. */
function basicPassword(authorization: string): Credential {
  const encoded = BASIC.exec(authorization)?.[1]
  if (encoded === undefined) return failed('malformed')
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  const password = colon === -1 ? '' : decoded.slice(colon + 1)
  return password === '' ? failed('malformed') : found(password)
}

/**
 * The first credential present wins: Bearer, then Basic, then the module's
 * token header. Pass `module` only when the request path is under it.
 */
export function extractCredential(req: Request, module?: ModuleAuthInfo): Credential {
  const authorization = req.headers.authorization
  if (authorization && KNOWN_SCHEME.test(authorization)) {
    const bearer = BEARER.exec(authorization)?.[1]
    if (bearer !== undefined) return found(bearer)
    return basicPassword(authorization)
  }
  const header = module?.tokenHeader ? req.headers[module.tokenHeader] : undefined
  if (typeof header === 'string' && header !== '') return found(header)
  return failed(authorization ? 'malformed' : 'missing')
}

/** A zone id is free text, so an address carrying one does not count. */
const isClientAddress = (text: string): boolean => isIP(text) !== 0 && !text.includes('%')

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest()

/** Compares fixed-length digests in constant time against every candidate. */
export function tokenMatches(presented: string, accepted: readonly string[]): boolean {
  const presentedDigest = digest(presented)
  let matched = false
  for (const candidate of accepted) {
    if (timingSafeEqual(digest(candidate), presentedDigest)) matched = true
  }
  return matched
}

/** The raw request target without its query string or fragment. */
function pathOf(url: string): string {
  const end = url.search(/[?#]/)
  return end === -1 ? url : url.slice(0, end)
}

const moduleAt = (path: string, modules: readonly ModuleAuthInfo[]): ModuleAuthInfo | undefined =>
  modules.find(({ id }) => path === `/v1/${id}` || path.startsWith(`/v1/${id}/`))

/** The module and segment when the request targets a declared capability path with an allowed method. */
export function matchCapabilityPath(method: string, path: string, modules: readonly ModuleAuthInfo[]):
  | { readonly moduleId: string; readonly segment: string }
  | null {
  for (const { id, capabilityPaths } of modules) {
    if (!capabilityPaths || !(capabilityPaths.methods as readonly string[]).includes(method)) continue
    const base = `/v1/${id}${capabilityPaths.prefix}/`
    if (!path.startsWith(base)) continue
    const segment = path.slice(base.length).split('/', 1)[0]
    if (segment) return { moduleId: id, segment }
  }
  return null
}

/** True when the text holds something shaped like a capability, percent-encoded or not. */
function holdsCapability(text: string): boolean {
  let decoded = text
  for (let pass = 0; pass <= MAX_DECODE_PASSES; pass++) {
    if (CAPABILITY_SHAPE.test(decoded)) return true
    if (!PERCENT_ESCAPE_LEFT.test(decoded)) return false
    decoded = decoded.replace(PERCENT_ESCAPE, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  }
  // Encoded deeper than any real client does: do not print it.
  return true
}

const mask = (text: string): string => (holdsCapability(text) ? MASK : text)

/** For logs only. The query goes first, so a "?" or "#" never exposes what follows it. */
const loggedPathOf = (url: string): string => pathOf(url).replace(ABSOLUTE_ORIGIN, '') || '/'

/**
 * The only form of a request path that may be logged: no scheme or authority,
 * no query or fragment, the capability segment of declared paths redacted, and any other segment that
 * looks like a capability masked (doubled slashes, other letter case, or
 * percent-encoding would otherwise slip a live one past the exact redaction).
 */
export function safeLogPath(url: string, modules: readonly ModuleAuthInfo[]): string {
  return redactCapabilityPath(loggedPathOf(url), modules).split('/').map(mask).join('/')
}

function hasQueryToken(url: string): boolean {
  const start = url.indexOf('?')
  if (start === -1) return false
  const params = new URLSearchParams(url.slice(start + 1).split('#', 1)[0])
  return QUERY_TOKEN_KEYS.some((key) => params.has(key))
}

/** Must run before any body parser and router. */
export function createAuthMiddleware(
  tokens: TokenSet,
  modules: readonly ModuleAuthInfo[],
  log: IngressLogger,
  options: AuthMiddlewareOptions,
): RequestHandler {
  const { signingKey, now } = options

  return (req, res, next) => {
    const path = pathOf(req.originalUrl)
    const module = moduleAt(path, modules)
    const moduleToken = module && tokens.perModule.get(module.id)
    const accepted = moduleToken ? [tokens.master, moduleToken] : [tokens.master]

    const credential = extractCredential(req, module)
    if (credential.ok && tokenMatches(credential.token, accepted)) {
      next()
      return
    }

    const reject = (reason: AuthFailureReason): void => {
      // With a trusted proxy the address is client-supplied text.
      const claimed = req.ip || req.socket?.remoteAddress || ''
      const address = isClientAddress(claimed) ? claimed : 'unknown'
      log.warn(
        `[ingress] auth rejected ${req.method} ${safeLogPath(req.originalUrl, modules)} from ${address} reason=${reason}`,
      )
      res.status(401).set('WWW-Authenticate', CHALLENGE).json(UNAUTHORIZED_BODY)
    }
    const headerReason = credential.ok ? 'invalid' : credential.reason

    const target = matchCapabilityPath(req.method, path, modules)
    if (target === null) {
      reject(hasQueryToken(req.originalUrl) ? 'query-token' : headerReason)
      return
    }
    if (signingKey === null) {
      reject(headerReason)
      return
    }

    const result = verifyCapability({
      signingKey,
      moduleId: target.moduleId,
      token: target.segment,
      nowS: Math.floor(now().getTime() / 1000),
    })
    if (!result.ok) {
      reject(result.reason === 'expired' ? 'capability-expired' : 'capability-invalid')
      return
    }
    res.locals[INGRESS_CAPABILITY_LOCAL] = result.capability
    next()
  }
}
