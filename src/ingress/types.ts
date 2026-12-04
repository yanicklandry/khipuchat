// The ingress contracts downstream modules implement, plus the ingress
// configuration types. Types layer: nothing here reads settings or does work.
// Changing a contract here means presence-context, notifier, and action-runner
// must re-check.
import type { Router } from 'express'
import type Database from 'better-sqlite3-multiple-ciphers'

export interface IngressLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string, err?: unknown): void
}

export interface IngressContext {
  /** The shared archive handle opened by the ingress process. Write via src/db.ts exports or module-owned statements. */
  readonly db: Database.Database
  /** Logger whose entries are prefixed with "[ingress:<module id>]". */
  readonly log: IngressLogger
  /** Clock seam for tests. */
  readonly now: () => Date
  /** Process environment after secret-file resolution. Modules read settings here, never from the global one. */
  readonly env: NodeJS.ProcessEnv
}

/** Capability path declaration. prefix /^\/[a-z][a-z0-9-]{0,15}$/; methods non-empty, no duplicates, only GET and POST. */
export interface CapabilityPathSpec {
  readonly prefix: string
  readonly methods: readonly ('GET' | 'POST')[]
}

/** Stored in res.locals.ingressCapability after a capability authenticated the request. */
export interface VerifiedCapability {
  readonly moduleId: string
  readonly payload: string
  /** Unix seconds. */
  readonly expiresAt: number
}

export interface IngressModule {
  /** Lowercase id, /^[a-z][a-z0-9-]{1,31}$/. Mounted at /v1/<id>. Also selects INGRESS_TOKEN_<ID> (uppercased, '-' to '_'). */
  readonly id: string
  /** Optional extra header carrying the token (e.g. 'x-telegram-bot-api-secret-token'). RFC 7230 token chars, lowercase, not 'authorization'. */
  readonly tokenHeader?: string
  /** Max JSON or urlencoded body size in bytes; default 65536, max 1048576. */
  readonly bodyLimitBytes?: number
  /** Optional signed capability paths, e.g. { prefix: '/a', methods: ['GET', 'POST'] } for /v1/<id>/a/<capability>[/...]. */
  readonly capabilityPaths?: CapabilityPathSpec
  /** Register handlers on a router already mounted at /v1/<id> and already authenticated. Paths are relative ('/owntracks'). */
  mount(router: Router, ctx: IngressContext): void
}

export interface TokenSet {
  readonly master: string
  /** Module id to token. */
  readonly perModule: ReadonlyMap<string, string>
}

export interface ModuleAuthInfo {
  readonly id: string
  /** Lowercase header name. */
  readonly tokenHeader?: string
  readonly capabilityPaths?: CapabilityPathSpec
}

export interface IngressConfig {
  /** INGRESS_HOST, default '127.0.0.1'. */
  readonly host: string
  /** INGRESS_PORT, default 3334. */
  readonly port: number
  /** INGRESS_TRUST_PROXY ('1' or 'true'); enables the X-Forwarded-For client address. */
  readonly trustProxy: boolean
  readonly tokens: TokenSet
  /** INGRESS_SIGNING_KEY; null when unset or empty; at least 32 characters when set. */
  readonly signingKey: string | null
}

/** Key in res.locals under which the verified capability is stored. */
export const INGRESS_CAPABILITY_LOCAL = 'ingressCapability'
