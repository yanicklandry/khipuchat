// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { DbPathError, LAUNCH_ENV, resolveDbPath } from './db-path'
import 'dotenv/config'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from './db'
import { runAdapterCycle } from './watch-events'
import { runSinglePass, startDaemonServices, stopDaemonServices, type StartedService } from './daemon-services'
import { rebuildEmbeddings } from './index-embeddings'
import { endWhenIdle, releaseNativeResources } from './daemon-exit'
import type { AdapterFactory, BuiltinPlatform, PlatformAdapter } from './platforms/types'
import { getIntervalMs } from './watch-interval'
import { assertDaemonMayStart } from './watch-guard'
import { pluginDaemonAdapters } from './plugins/daemon-adapters'
import { logLoadReport } from './plugins/loader'
import { getPlatformRegistry } from './plugins/platform-registry'
import { loadRegistry } from './account-registry'
import { DeploymentConfigError, logStartupWarnings } from './deployment'
import { describeSkip, gatePlatform } from './platform-capabilities'
import { PLATFORMS } from './sync-all'
import { createDiscordAdapter } from './platforms/discord/sync'
import { createEmailAdapter } from './platforms/email/sync'
import { createIMessageAdapter } from './platforms/imessage/sync'
import { createTelegramAdapter } from './platforms/telegram/sync'
import { createSlackAdapter, reloadSlackFields } from './platforms/slack/sync'
import { createWhatsAppAdapter } from './platforms/whatsapp/sync'
import { resolveSignalFactory } from './platforms/signal/backend'
import { resolveFacebookFactory } from './platforms/facebook/backend'
import { createZaloAdapter } from './platforms/zalo/sync'

// ---- Constants ----

export { DEFAULT_INTERVAL_MS, getIntervalMs } from './watch-interval'

/**
 * Longest wait for in-flight sync cycles on SIGINT/SIGTERM, before the daemon services
 * get their one 25 s shutdown deadline, then at most 2 s to end (src/daemon-exit.ts):
 * 15 + 25 + 2 = 42 s, below the 45 s container stop_grace_period (decision D17).
 */
export const CYCLE_DRAIN_TIMEOUT_MS = 15_000

/** How often the idle timer fires when there is nothing to poll; it does nothing. */
const IDLE_KEEPALIVE_MS = 3_600_000

// ---- DB init ----

function openArchive(): Database.Database {
  try {
    return initDb(resolveDbPath({ env: LAUNCH_ENV }))
  } catch (err) {
    // DbPathError carries its own full message; anything else needs the context.
    const msg = err instanceof Error ? err.message : String(err)
    console.error(err instanceof DbPathError ? msg : `cannot open the archive: ${msg}`)
    process.exit(1)
  }
}

const db: Database.Database = openArchive()

// ---- Helpers ----

export { isConfigured } from './platform-capabilities'

/** Executes one poll cycle for the given adapter; catches and logs all errors. */
export async function pollCycle(
  adapter: PlatformAdapter,
  database: Database.Database
): Promise<void> {
  inFlight++
  try {
    const countBefore = database.prepare('SELECT COUNT(*) FROM messages m JOIN chats c ON m.chat_id = c.id WHERE c.platform = ? AND c.account = ?').pluck().get(adapter.platform, adapter.account) as number
    await runAdapterCycle(adapter, database)
    const countAfter = database.prepare('SELECT COUNT(*) FROM messages m JOIN chats c ON m.chat_id = c.id WHERE c.platform = ? AND c.account = ?').pluck().get(adapter.platform, adapter.account) as number
    const newMessages = countAfter - countBefore
    // Not during shutdown: the archive is about to close and no new ONNX session may start.
    if (newMessages > 0 && !shutdownRequested) {
      try {
        await rebuildEmbeddings(adapter.platform)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[${adapter.platform}/${adapter.account}] index error: ${msg}`)
      }
    }
    if (newMessages > 0) {
      console.log(`[${adapter.platform}/${adapter.account}] synced ${newMessages} new messages`)
    } else {
      console.log(`[${adapter.platform}/${adapter.account}] up to date`)
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[${adapter.platform}/${adapter.account}] error: ${msg}`)
  } finally {
    inFlight--
  }
}

// ---- Watcher state ----

let inFlight = 0
let shutdownRequested = false
const timers: NodeJS.Timeout[] = []
let services: StartedService[] = []
let servicesMode: 'watch' | 'once' = 'watch'

// ---- Shutdown handler ----

async function shutdown(): Promise<void> {
  if (shutdownRequested) return
  shutdownRequested = true
  console.log('Watch daemon shutting down...')
  for (const timer of timers) clearInterval(timer)

  const deadline = Date.now() + CYCLE_DRAIN_TIMEOUT_MS
  while (inFlight > 0 && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 100))
  }
  // A --once run's services drain pending work, which a signal must not start: stop only.
  await stopDaemonServices(services, { drain: servicesMode === 'watch' })

  await finishDaemon()
  console.log('Watch daemon stopped.')
}

let finishing: Promise<void> | null = null

/**
 * Releases native resources and lets the event loop end, never process.exit() (see
 * src/daemon-exit.ts). Once only: a signal during a --once pass reaches it twice.
 */
function finishDaemon(): Promise<void> {
  finishing ??= releaseNativeResources(db).then(() => { endWhenIdle(0) })
  return finishing
}

process.on('SIGINT', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })

// ---- Startup ----

const ADAPTER_FACTORIES: Record<BuiltinPlatform, AdapterFactory> = {
  telegram: createTelegramAdapter,
  discord: createDiscordAdapter,
  slack: (account, credentials) => createSlackAdapter(account, credentials, { deps: { reload: () => reloadSlackFields(account) } }),
  email: createEmailAdapter,
  imessage: createIMessageAdapter,
  whatsapp: createWhatsAppAdapter,
  // Resolve the Signal factory via the backend selector (beeper default | cli).
  // A thunk, not a called value: every other entry here is a plain function
  // reference needing no env read; this keeps the table's shape consistent
  // and resolves SIGNAL_BACKEND at adapter-construction time, same as every
  // other platform's credentials (loadRegistry() in main(), not per-poll).
  signal: (account, credentials) => resolveSignalFactory()(account, credentials),
  // FACEBOOK_BACKEND: beeper (default) or direct (fbbridge spool), resolved like signal.
  facebook: (account, credentials) => resolveFacebookFactory()(account, credentials),
  zalo: createZaloAdapter,
}

/** Logs the deployment warnings; an unknown deployment profile ends the daemon. */
function logStartupWarningsOrExit(): void {
  try {
    logStartupWarnings('sync')
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    console.error(err.message)
    process.exit(1)
  }
}

async function main(): Promise<void> {
  logStartupWarningsOrExit()
  const registry = loadRegistry()
  const adapters: PlatformAdapter[] = []

  for (const platform of PLATFORMS) {
    const decision = gatePlatform(platform, { registry })
    if (decision.kind !== 'run') {
      console.log(describeSkip(platform, decision))
      continue
    }
    const accounts = registry.listAccounts(platform)
    if (accounts.length === 0) {
      console.log(describeSkip(platform, { kind: 'not-configured' }))
      continue
    }
    const factory = ADAPTER_FACTORIES[platform]
    for (const account of accounts) {
      const credentials = registry.credentialsFor(platform, account)
      const adapter = factory(account, credentials)
      adapters.push(adapter)
    }
  }

  // Plugin platforms after the built-ins; a broken plugin is logged and skipped.
  const platforms = getPlatformRegistry()
  logLoadReport(platforms.report, (line) => console.warn(line))
  adapters.push(...pluginDaemonAdapters({
    platforms,
    accounts: registry,
    env: process.env,
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  }))

  const onceMode = process.argv.includes('--once')
  servicesMode = onceMode ? 'once' : 'watch'
  services = startDaemonServices({ db, env: process.env, mode: servicesMode })

  if (onceMode) {
    await Promise.all(adapters.map(async (adapter) => {
      try {
        await pollCycle(adapter, db)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error(`[${adapter.platform}] once-pass error: ${msg}`)
      }
    }))
    if (shutdownRequested) return
    await runSinglePass(services)
    await finishDaemon()
    console.log('Watch daemon: single-pass complete.')
    return
  }

  for (const adapter of adapters) {
    const intervalMs = getIntervalMs(adapter.platform, adapter.pollIntervalMs)
    console.log(`[${adapter.platform}/${adapter.account}] polling every ${intervalMs}ms`)

    void pollCycle(adapter, db)
    const timer = setInterval(() => { void pollCycle(adapter, db) }, intervalMs)
    timers.push(timer)
  }

  if (adapters.length === 0) {
    console.log('Watch daemon started with no active adapters.')
    // Without a timer the process would end here and be restarted in a loop.
    timers.push(setInterval(() => undefined, IDLE_KEEPALIVE_MS))
  }
}

// Importing this file starts the daemon; see src/watch-guard.ts for the test rule.
assertDaemonMayStart()
void main()
