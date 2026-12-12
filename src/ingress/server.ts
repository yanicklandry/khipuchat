// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { DbPathError, LAUNCH_ENV, resolveDbPath } from '../db-path'
import * as dotenv from 'dotenv'
import { createServer, type Server } from 'node:http'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../db'
import { DeploymentConfigError, logStartupWarnings } from '../deployment'
import { formatSecretFileError, isSecretName, resolveSecretFiles } from '../secret-files'
import { createIngressApp, IngressModuleError, validateModules } from './app'
import { formatIngressConfigError, loadIngressConfig } from './config'
import { INGRESS_MODULES } from './modules'
import type { IngressConfig, IngressLogger, IngressModule } from './types'

// The ingress process (`khipu ingress`): env and secret files, configuration,
// archive, app, listen, shutdown. This is the one ingress file that touches the
// process env; everything it builds receives the resolved env instead.

/** How long requests in flight get after a stop signal. */
const DRAIN_MS = 10_000

/** A startup failure whose message is already complete and free of secrets. */
class StartupError extends Error {}

/** Control characters and the Unicode line and paragraph separators. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g
const SHORT_ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }

const oneLine = (text: string): string =>
  text.replace(UNPRINTABLE, (char) => SHORT_ESCAPES[char] ?? `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * A logged or thrown value as text. An Error gives the first readable one of the
 * named properties; no other property of any object is read, and nothing throws.
 */
function textOf(value: unknown, keys: readonly ('stack' | 'message')[] = ['stack', 'message']): string {
  try {
    if (value instanceof Error) {
      for (const key of keys) {
        try {
          const text: unknown = value[key]
          if (typeof text === 'string') return text
        } catch {
          // A throwing getter: try the next property.
        }
      }
      return '<unreadable>'
    }
    if (typeof value === 'function') return '<function>'
    return typeof value === 'object' && value !== null ? '<object>' : String(value)
  } catch {
    return '<unreadable>'
  }
}

const messageOf = (err: unknown): string => textOf(err, ['message'])

/** For text of unknown origin, which may quote a setting it was given. */
function withoutSecrets(text: string, env: NodeJS.ProcessEnv): string {
  const secrets = Object.entries(env)
    .flatMap(([name, value]) => (value && isSecretName(name) ? [value] : []))
    // Longest first: a secret inside another one must not leave the rest of it behind.
    .sort((a, b) => b.length - a.length)
  return secrets.reduce((clean, secret) => clean.split(secret).join('<redacted>'), text)
}

/**
 * The console sink: one line per entry, without secret values. Lines arrive
 * already carrying their "[ingress...]" prefix.
 */
function consoleLogger(env: NodeJS.ProcessEnv): IngressLogger {
  const entry = (...parts: unknown[]): string =>
    oneLine(withoutSecrets(parts.map((part) => textOf(part)).join(' '), env))
  return {
    info: (message) => console.log(entry(message)),
    warn: (message) => console.warn(entry(message)),
    error: (message, err) => console.error(entry(...(err === undefined ? [message] : [message, err]))),
  }
}

function fail(message: string): never {
  process.stderr.write(`${oneLine(message)}\n`)
  process.exit(1)
}

/**
 * Loads the run-directory .env and the secret files into the process env, which
 * is where the archive layer reads DB_KEY. Returns the resolved copy.
 */
function loadEnv(): NodeJS.ProcessEnv {
  dotenv.config()
  const secrets = resolveSecretFiles(process.env)
  if (!secrets.ok) throw new StartupError(formatSecretFileError(secrets.error))
  Object.assign(process.env, secrets.env)
  return secrets.env
}

function openArchive(dbPath: string): Database.Database {
  try {
    return initDb(dbPath)
  } catch (err) {
    throw new StartupError(`Ingress: cannot open the archive: ${messageOf(err)}`)
  }
}

function warnSignedLinksDisabled(log: IngressLogger, config: IngressConfig, modules: readonly IngressModule[]): void {
  const ids = modules.filter((module) => module.capabilityPaths).map((module) => module.id)
  if (config.signingKey !== null || ids.length === 0) return
  log.warn(`[ingress] warning: signed links disabled: INGRESS_SIGNING_KEY not set (modules: ${ids.join(', ')})`)
}

function logListening(log: IngressLogger, { host, port }: IngressConfig, modules: readonly IngressModule[]): void {
  log.info(`KhipuChat ingress listening on http://${host}:${port}`)
  if (modules.length === 0) log.info('no route modules registered')
  for (const { id } of modules) log.info(`module ${id} at /v1/${id}`)
}

/** Stops accepting connections, gives open ones DRAIN_MS, closes the archive, exits 0. */
function stopOnSignal(server: Server, db: Database.Database): void {
  let stopping = false
  const stop = (): void => {
    // A terminal and a wrapper process can both deliver the same signal.
    if (stopping) return
    stopping = true
    const deadline = setTimeout(() => server.closeAllConnections(), DRAIN_MS)
    // The callback also runs, with an error, when the server never listened.
    server.close(() => {
      clearTimeout(deadline)
      db.close()
      process.exit(0)
    })
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

function start(modules: readonly IngressModule[], env: NodeJS.ProcessEnv): void {
  validateModules(modules)
  const loaded = loadIngressConfig(env, modules.map((module) => module.id))
  if (!loaded.ok) throw new StartupError(formatIngressConfigError(loaded.error))
  const { config } = loaded

  const dbPath = resolveDbPath({ env: LAUNCH_ENV })
  const db = openArchive(dbPath)
  logStartupWarnings('ingress', env)
  const log = consoleLogger(env)
  warnSignedLinksDisabled(log, config, modules)

  // Modules locate data files from the archive that was opened, not from a
  // KHIPU_DB_PATH that only the run-directory .env holds.
  const moduleEnv = { ...env, KHIPU_DB_PATH: dbPath }
  const server = createServer(createIngressApp({ config, modules, db, log, env: moduleEnv }))
  server.on('error', (err: NodeJS.ErrnoException) => {
    fail(
      err.code === 'EADDRINUSE'
        ? `Port ${config.port} is already in use. Stop the existing process and try again.`
        : `Ingress: cannot listen on ${config.host}:${config.port} (${err.code ?? err.message})`,
    )
  })
  stopOnSignal(server, db)
  server.listen(config.port, config.host, () => logListening(log, config, modules))
}

/**
 * Runs the ingress until a stop signal. Any startup failure prints one
 * secret-free line and exits 1. Tests pass their own module list.
 */
export function startIngress(modules: readonly IngressModule[] = INGRESS_MODULES): void {
  let env: NodeJS.ProcessEnv = process.env
  try {
    env = loadEnv()
    start(modules, env)
  } catch (err) {
    // These carry their own complete message.
    const known = [StartupError, IngressModuleError, DbPathError, DeploymentConfigError]
      .some((type) => err instanceof type)
    fail(known ? messageOf(err) : `Ingress: startup failed: ${withoutSecrets(messageOf(err), env)}`)
  }
}

if (require.main === module) startIngress()
