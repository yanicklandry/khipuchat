/**
 * The one ordered registry of in-daemon services (decisions D7, D13, D17).
 * watch.ts calls startDaemonServices once, stopDaemonServices on SIGINT/SIGTERM and
 * runSinglePass at the end of a --once pass; no feature edits watch.ts to start or
 * stop its work.
 *
 * Convention for other specs (one import + one entry):
 * - Fixed order: event-retention (message-events), triage-agent, notifier, action-runner.
 *   Signal shutdown and the final stop walk the reverse; runSinglePass drains forward
 *   (producers before consumers).
 * - `start` must not block: it launches its own loops and returns a handle, or null when
 *   not configured. Each `drain` branches on ctx.mode as documented on ServiceHandle.
 * - Services read configuration from ctx.env (not process.env), use ctx.db, and read the
 *   shared collaborators they need from ctx.shared themselves (decision D12). A feature
 *   that provides a collaborator only fills composeSharedWiring in daemon-wiring.ts and
 *   adds its own entry; it never edits another feature's entry.
 * - Shutdown arithmetic: watch.ts waits at most CYCLE_DRAIN_TIMEOUT_MS (15 s) for in-flight
 *   sync cycles, then all services share ONE SERVICE_SHUTDOWN_DEADLINE_MS (25 s) budget:
 *   15 + 25 = 40 s, below cloud-deployment's 45 s stop_grace_period.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { composeSharedWiring, type DaemonSharedWiring } from './daemon-wiring'
import { eventRetentionService } from './watch-events'
import { TRIAGE_SERVICE } from './triage/service'
import { notifierService } from './notify/service'
import { actionRunnerService } from './actions/service'

export type { DaemonSharedWiring } from './daemon-wiring'

export type DaemonMode = 'watch' | 'once'

export interface ServiceHandle {
  /**
   * Behavior depends on ctx.mode (Req 11.9):
   * - 'watch' (signal shutdown): start NO new work, only await work already in flight; resolve
   *   when it settles. timeoutMs is the time left under SERVICE_SHUTDOWN_DEADLINE_MS; a service
   *   may apply a tighter own limit but never a longer one.
   * - 'once' (runSinglePass): process pending work until none remains or the bound is reached,
   *   then resolve. timeoutMs is SINGLE_PASS_SERVICE_BOUND_MS; the service treats it as its bound.
   * Must not reject for ordinary work errors; a rejection is logged by the registry.
   */
  drain(timeoutMs: number): Promise<void>
  /** Release timers, listeners, sockets; synchronous. */
  stop(): void
}

export interface DaemonServiceContext {
  readonly db: Database.Database
  readonly env: NodeJS.ProcessEnv
  readonly mode: DaemonMode
  /** Built once by composeSharedWiring(env); read by each service body itself. */
  readonly shared: DaemonSharedWiring
}

export interface DaemonService {
  /** Owning spec, kebab case. */
  readonly name: string
  /** null = not configured, skipped. */
  start(ctx: DaemonServiceContext): ServiceHandle | null
}

export interface StartedService { readonly name: string; readonly handle: ServiceHandle }

/** ONE overall deadline for draining all services together on signal shutdown. */
export const SERVICE_SHUTDOWN_DEADLINE_MS = 25_000
/** Per-service timeoutMs passed by runSinglePass. */
export const SINGLE_PASS_SERVICE_BOUND_MS = 120_000

export const DAEMON_SERVICES: readonly DaemonService[] = [
  eventRetentionService,
  TRIAGE_SERVICE,
  { name: 'notifier', start: (ctx) => notifierService({ env: ctx.env, mode: ctx.mode, shared: ctx.shared }) },
  actionRunnerService,
]

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Makes stop idempotent: a signal during a single pass may reach a service twice. */
function stopOnce(handle: ServiceHandle): ServiceHandle {
  let stopped = false
  return {
    drain: (timeoutMs) => handle.drain(timeoutMs),
    stop: () => {
      if (stopped) return
      stopped = true
      handle.stop()
    },
  }
}

/** Starts every service once, in order, with one shared context. */
export function startDaemonServices(
  base: { db: Database.Database; env: NodeJS.ProcessEnv; mode: DaemonMode },
  services: readonly DaemonService[] = DAEMON_SERVICES,
): StartedService[] {
  const ctx: DaemonServiceContext = { db: base.db, env: base.env, mode: base.mode, shared: composeSharedWiring(base.env) }
  const started: StartedService[] = []
  for (const service of services) {
    try {
      const handle = service.start(ctx)
      if (handle === null) console.log(`[services] ${service.name} not started (not configured)`)
      else started.push({ name: service.name, handle: stopOnce(handle) })
    } catch (err) {
      console.error(`[services] ${service.name} failed to start: ${errorMessage(err)}`)
    }
  }
  return started
}

function stopOne(service: StartedService): void {
  try {
    service.handle.stop()
  } catch (err) {
    console.error(`[services] ${service.name} stop error: ${errorMessage(err)}`)
  }
}

/** Drains with a time limit; resolves false when the limit won. Never rejects. */
async function drainWithin(service: StartedService, budgetMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), budgetMs) })
  try {
    return await Promise.race([Promise.resolve().then(() => service.handle.drain(budgetMs)).then(() => true as const), expired])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Signal shutdown: reverse order, drain then stop, under ONE overall deadline. Never rejects.
 * `drain: false` stops without draining: watch.ts uses it for a signal during a --once run,
 * whose services drain in single-pass mode (pending work), which a signal must not start.
 */
export async function stopDaemonServices(
  started: readonly StartedService[],
  options: { deadlineMs?: number; now?: () => number; drain?: boolean } = {},
): Promise<void> {
  const now = options.now ?? Date.now
  const deadline = now() + (options.deadlineMs ?? SERVICE_SHUTDOWN_DEADLINE_MS)
  for (const service of [...started].reverse()) {
    if (options.drain !== false) await drainBeforeDeadline(service, deadline - now())
    stopOne(service)
  }
}

async function drainBeforeDeadline(service: StartedService, remaining: number): Promise<void> {
  if (remaining <= 0) {
    console.error(`[services] ${service.name} drain skipped: shutdown deadline reached`)
    return
  }
  try {
    if (!await drainWithin(service, remaining)) {
      console.error(`[services] ${service.name} drain error: shutdown deadline reached`)
    }
  } catch (err) {
    console.error(`[services] ${service.name} drain error: ${errorMessage(err)}`)
  }
}

/** End of a --once pass: drain forward one at a time, then stop in reverse. Never rejects. */
export async function runSinglePass(started: readonly StartedService[]): Promise<void> {
  for (const service of started) {
    try {
      await service.handle.drain(SINGLE_PASS_SERVICE_BOUND_MS)
    } catch (err) {
      console.error(`[services] ${service.name} drain error: ${errorMessage(err)}`)
    }
  }
  for (const service of [...started].reverse()) stopOne(service)
}
