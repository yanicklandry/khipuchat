import type { IncomingMessage } from 'node:http'
import express, { type Application, type ErrorRequestHandler, type RequestHandler, type Response } from 'express'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createAuthMiddleware, safeLogPath } from './auth'
import type { IngressConfig, IngressContext, IngressLogger, IngressModule } from './types'

// The ingress HTTP app. Fixed order: security headers, GET /healthz, auth for
// everything else, GET /v1/ping, one router per module, 404, error handler.
// Routing is case-sensitive and strict, matching how auth reads paths.

export class IngressModuleError extends Error {
  constructor(readonly moduleId: string, problem: string) {
    super(`Ingress module ${JSON.stringify(moduleId)}: ${problem}`)
    this.name = 'IngressModuleError'
  }
}

export interface CreateIngressAppInput {
  readonly config: IngressConfig
  readonly modules: readonly IngressModule[]
  readonly db: Database.Database
  /** Unprefixed sink: ingress lines arrive here already carrying their "[ingress...]" prefix. */
  readonly log: IngressLogger
  /** Resolved env, passed to every module context. */
  readonly env: NodeJS.ProcessEnv
  /** Shared by auth and module contexts. */
  readonly now?: () => Date
}

const MODULE_ID = /^[a-z][a-z0-9-]{1,31}$/
const RESERVED_ID = 'ping'
/** RFC 7230 token characters, lowercase only. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/
const CAPABILITY_PREFIX = /^\/[a-z][a-z0-9-]{0,15}$/
const CAPABILITY_METHODS: readonly unknown[] = ['GET', 'POST']
const DEFAULT_BODY_LIMIT = 64 * 1024
const MAX_BODY_LIMIT = 1024 * 1024
const MODULE_LOCAL = 'ingressModuleId'
const ROUTING = { caseSensitive: true, strict: true } as const

/** What is wrong with one declaration, or null. Modules are checked at runtime, whatever their types say. */
function problemOf({ id, tokenHeader, bodyLimitBytes, capabilityPaths }: IngressModule): string | null {
  if (typeof id !== 'string' || !MODULE_ID.test(id)) return 'the id must be 2 to 32 characters of a-z, 0-9 or "-", starting with a letter'
  if (id === RESERVED_ID) return 'the id is reserved'
  if (tokenHeader !== undefined && (!HEADER_NAME.test(tokenHeader) || tokenHeader === 'authorization')) {
    return 'tokenHeader must be a lowercase header name other than "authorization"'
  }
  if (
    bodyLimitBytes !== undefined &&
    !(Number.isInteger(bodyLimitBytes) && bodyLimitBytes >= 1 && bodyLimitBytes <= MAX_BODY_LIMIT)
  ) {
    return `bodyLimitBytes must be an integer from 1 to ${MAX_BODY_LIMIT}`
  }
  if (capabilityPaths === undefined) return null
  if (capabilityPaths === null) return 'capabilityPaths must be an object when present'
  const { prefix, methods } = capabilityPaths
  if (!CAPABILITY_PREFIX.test(prefix)) return `capabilityPaths.prefix must match ${CAPABILITY_PREFIX.source}`
  const valid =
    Array.isArray(methods) &&
    methods.length > 0 &&
    new Set(methods).size === methods.length &&
    methods.every((method) => CAPABILITY_METHODS.includes(method))
  return valid ? null : 'capabilityPaths.methods must be a non-empty list of "GET" and "POST" without duplicates'
}

/** Throws IngressModuleError naming the first offending module. */
export function validateModules(modules: readonly IngressModule[]): void {
  const seen = new Set<string>()
  for (const module of modules) {
    const problem = seen.has(module.id) ? 'the id is registered twice' : problemOf(module)
    // A non-string id may have no string form at all.
    const id = typeof module.id === 'string' ? module.id : `<${typeof module.id}>`
    if (problem !== null) throw new IngressModuleError(id, problem)
    seen.add(module.id)
  }
}

const securityHeaders: RequestHandler = (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
  next()
}

const reply = (res: Response, status: number, error: string): void => void res.status(status).json({ error })

const statusOf = (err: unknown): number | undefined => (err as { status?: number } | null)?.status

/** Answers the parser's own client errors here, so they are never logged (they carry the raw body). */
const parsing = (parser: RequestHandler): RequestHandler => (req, res, next) => {
  void parser(req, res, (err?: unknown) => {
    const status = statusOf(err)
    if (status === 413) reply(res, 413, 'payload_too_large')
    else if (status !== undefined && status < 500) reply(res, 400, 'invalid_body')
    else next(err)
  })
}

/** JSON and form bodies are parsed; any other body is read only to enforce the limit, then dropped. */
function bodyParsers(limit: number): RequestHandler[] {
  const dropRaw: RequestHandler = (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) req.body = undefined
    next()
  }
  return [
    parsing(express.json({ limit })),
    parsing(express.urlencoded({ limit })),
    parsing(express.raw({ limit, type: () => true })),
    dropRaw,
  ]
}

function prefixed(log: IngressLogger, prefix: string): IngressLogger {
  return {
    info: (message) => log.info(`${prefix} ${message}`),
    warn: (message) => log.warn(`${prefix} ${message}`),
    error: (message, err) => log.error(`${prefix} ${message}`, err),
  }
}

/** Error text with configured secrets and anything shaped like a capability removed. */
function scrub(text: string, { tokens, signingKey }: IngressConfig): string {
  let clean = text
  for (const secret of [tokens.master, ...tokens.perModule.values(), signingKey]) {
    if (secret) clean = clean.split(secret).join('<redacted>')
  }
  // Chunks hold no "/" or "?", so safeLogPath only decides whether to mask each one.
  return clean.replace(/[A-Za-z0-9_.%-]+/g, (chunk) => safeLogPath(chunk, []))
}

/** Only the stack or message text: the error object may carry request data in its properties. */
function detailOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  return [err.stack, err.message].find((text) => typeof text === 'string') ?? 'error without text'
}

/**
 * Never throws: Express's own fallback would answer with, and print, the
 * unredacted stack. Whatever was thrown, the client gets a fixed reply.
 */
function errorHandler({ config, modules, log }: CreateIngressAppInput): ErrorRequestHandler {
  return (err: unknown, req, res, _next) => {
    const moduleId: unknown = res.locals[MODULE_LOCAL]
    const prefix = typeof moduleId === 'string' ? `[ingress:${moduleId}]` : '[ingress]'
    try {
      // A path parameter the router could not decode; its message repeats the raw segment.
      if (err instanceof URIError && statusOf(err) === 400) return reply(res, 400, 'bad_request')
      log.error(
        `${prefix} request failed: ${req.method} ${safeLogPath(req.originalUrl, modules)}`,
        scrub(detailOf(err), config),
      )
    } catch {
      try {
        log.error(`${prefix} request failed: the error could not be described`)
      } catch {
        // The logger itself is broken; the reply below still has to go out.
      }
    }
    if (res.headersSent) return void res.destroy()
    reply(res, 500, 'internal_error')
  }
}

/** Express's own `req.path`: undefined, null or a throw means the router would skip every middleware. */
const readPath = Object.getOwnPropertyDescriptor(express.request, 'path')!.get!

function hasPathname(req: IncomingMessage): boolean {
  try {
    return typeof readPath.call(req) === 'string'
  } catch {
    return false
  }
}

/**
 * Targets such as "foo://host" or "http://[" have no pathname, so the router
 * would answer them without security headers or authentication. They are
 * treated as "/", which no route serves.
 */
function routeEveryTarget(app: Application): void {
  const target = app as Application & { handle(req: IncomingMessage, ...rest: unknown[]): void }
  const handle = target.handle
  target.handle = function (this: unknown, req, ...rest) {
    if (!hasPathname(req)) req.url = '/'
    handle.call(this, req, ...rest)
  }
}

/** Validates the modules, then builds the app. Does not listen. */
export function createIngressApp(input: CreateIngressAppInput): Application {
  const { config, modules, db, log, env, now = () => new Date() } = input
  validateModules(modules)

  const app = express()
  routeEveryTarget(app)
  // Whatever NODE_ENV says: should Express's fallback ever answer, it must not send a stack.
  app.set('env', 'production')
  app.disable('x-powered-by')
  // Must be set before the first route or middleware creates the router.
  app.set('case sensitive routing', ROUTING.caseSensitive)
  app.set('strict routing', ROUTING.strict)
  app.set('trust proxy', config.trustProxy)
  app.use(securityHeaders)

  app.get('/healthz', (req, res, next) => {
    // Only GET is open: HEAD falls through to authentication.
    if (req.method !== 'GET') return next()
    try {
      db.prepare('SELECT 1').get()
      res.json({ status: 'ok' })
    } catch {
      res.status(503).json({ status: 'unavailable' })
    }
  })

  // Before every other route and any body parser.
  app.use(createAuthMiddleware(config.tokens, modules, log, { signingKey: config.signingKey, now }))

  app.get('/v1/ping', (_req, res) => void res.json({ ok: true }))

  for (const module of modules) {
    const router = express.Router(ROUTING)
    const identify: RequestHandler = (_req, res, next) => {
      res.locals[MODULE_LOCAL] = module.id
      next()
    }
    router.use(identify, ...bodyParsers(module.bodyLimitBytes ?? DEFAULT_BODY_LIMIT))
    const context: IngressContext = { db, log: prefixed(log, `[ingress:${module.id}]`), now, env }
    module.mount(router, context)
    app.use(`/v1/${module.id}`, router)
  }

  app.use((_req, res) => reply(res, 404, 'not_found'))
  app.use(errorHandler(input))
  return app
}
