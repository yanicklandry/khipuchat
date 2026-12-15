// The action runner inside the sync daemon (Req 1.11, 8.3, 8.4, 8.6, 11.1 to 11.4). 'watch':
// a tick every pollMs (sweeper, intakes, worker, reporter), never overlapping. 'once': no
// timers; runPending does the work. stop() starts no new work, interrupts the running command,
// and finishes within ACTIONS_STOP_GRACE_MS.
import { randomBytes } from 'node:crypto'
import * as os from 'node:os'
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { queueNotification, type NotificationRequest, type RequestResult } from '../notify/requests'
import type { ApprovalRecord } from '../notify/approvals'
import type { VerdictRecord } from '../triage/outbox'
import { executeInvocation, type Execute } from './executor'
import type { FeedPort, Intake } from './intake-common'
import { approvalFeed, createApprovalIntake, createVerdictIntake, verdictFeed } from './intakes'
import { decisionLookup } from './offer-view'
import { describeProblem } from './config-parse'
import { getSharedRegistry, loadActionsFile, type RegistrySource } from './registry'
import { createReporter } from './reporter'
import { daemonExecutor, type DecisionInfo } from './run-context'
import { createRunService } from './run-service'
import { markRunnerActive, markRunnerInactive } from './runner-state'
import { resolveActionsSettings } from './settings'
import { createOrphanReaper } from './orphans'
import { systemProcessTable, type ProcessTable } from './proc'
import { createSweeper, defaultAlive } from './sweeper'
import { createWorker } from './worker'

export interface StartActionRunnerOptions {
  /** ctx.env from the daemon; never process.env inside the runtime */
  readonly env: NodeJS.ProcessEnv
  readonly mode?: 'watch' | 'once'
  readonly db?: Database.Database
  readonly registry?: RegistrySource
  readonly verdictFeed?: FeedPort<VerdictRecord>
  readonly approvalFeed?: FeedPort<ApprovalRecord>
  readonly queue?: (request: NotificationRequest) => RequestResult
  readonly execute?: Execute
  readonly lookupDecision?: (decisionId: number) => DecisionInfo | null
  readonly log?: (line: string) => void
  readonly nowMs?: () => number
  readonly killGraceMs?: number
  readonly isAlive?: (pid: number) => boolean
  /** default the system process table */
  readonly processTable?: ProcessTable
  /** false: no parent-death watchdog next to commands (tests of the startup reaper) */
  readonly watchdog?: boolean
}
export interface ActionRunnerHandle {
  readonly configPath: string
  /** single pass only: processes pending work on this host until none remains or the deadline; returns runs executed */
  runPending(deadlineMs: number): Promise<number>
  /** shutdown: idempotent, resolves within ACTIONS_STOP_GRACE_MS */
  stop(): Promise<void>
}

export const ACTIONS_STOP_GRACE_MS = 15_000
export { formatRunLogLine } from './run-context'

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error')
const within = (p: Promise<unknown>, ms: number): Promise<void> => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, Math.max(0, ms))
  void p.finally(() => { clearTimeout(t); resolve() })
})

export function startActionRunner(o: StartActionRunnerOptions): ActionRunnerHandle | null {
  const log = o.log ?? ((line: string) => { console.log(line) })
  const nowMs = o.nowMs ?? Date.now
  const nowS = (): number => Math.floor(nowMs() / 1000)
  const { settings: resolved, warnings } = resolveActionsSettings(o.env)
  for (const w of warnings) log(w)
  if (resolved.disabled) { log('[actions] disabled (KHIPU_ACTIONS=0)'); return null }
  const registry = o.registry ?? getSharedRegistry(o.env)
  const settings = registry.settings
  const first = loadActionsFile(settings)
  if (!first.ok) {
    if (first.missing) log(`[actions] disabled (no config at ${settings.configPath})`)
    else { for (const p of first.problems) log(`[actions] config problem: ${describeProblem(p)}`); log(`[actions] disabled (invalid config at ${settings.configPath})`) }
    return null
  }
  const db = o.db ?? getDb()
  const executor = daemonExecutor(os.hostname(), process.pid, randomBytes(4).toString('hex'))
  const service = createRunService({ db, registry, nowS, log, lookupDecision: o.lookupDecision ?? decisionLookup(() => db) })
  const vFeed = o.verdictFeed ?? verdictFeed()
  const aFeed = o.approvalFeed ?? approvalFeed(db)
  vFeed.register()
  aFeed.register()
  const intakes: Intake[] = [
    createVerdictIntake({ db, registry, service, nowS, log, feed: vFeed }),
    createApprovalIntake({ db, registry, service, nowS, log, feed: aFeed }),
  ]
  const table = o.processTable ?? systemProcessTable()
  const sweeper = createSweeper({ db, registry, nowS, log, executor })
  const reaper = createOrphanReaper({ db, registry, nowS, nowMs, log, executor, table, isAlive: o.isAlive ?? defaultAlive, graceMs: o.killGraceMs })
  const worker = createWorker({ db, registry, service, execute: o.execute ?? executeInvocation, processEnv: o.env, executor, nowS, log, killGraceMs: o.killGraceMs, table, watchdog: o.watchdog })
  const reporter = createReporter({ db, registry, queue: o.queue ?? ((r) => queueNotification(r, db, nowS())), nowS, log })
  const step = <T>(name: string, fn: () => T, none: T): T => {
    try { return fn() } catch (err) { log(`[actions] ${name} error: ${errName(err)}`); return none }
  }
  // Commands a dead daemon left running: stopped (when still ours) and recorded before this
  // host runs anything new (their rows stay running meanwhile, which holds the one-run guard).
  let reaping: Promise<unknown> = step('startup sweep', () => reaper.reapStartup(), Promise.resolve(0))
    .catch((err: unknown) => { log(`[actions] startup sweep error: ${errName(err)}`) })
  markRunnerActive(settings.configPath)
  log(`[actions] started (version ${registry.current().fingerprint ?? 'none'}, ${registry.current().actions.length} actions)`)

  let stopped = false
  const sweep = (): void => {
    step('sweep', () => { sweeper.expireOffers(); sweeper.expireUnclaimedLaptop(); sweeper.interruptOverdue(); sweeper.prune() }, undefined)
    // Flattened to undefined each time, so the chain never nests across ticks.
    reaping = Promise.all([reaping, step('overdue sweep', () => reaper.reapOverdue(), Promise.resolve(0))
      .catch((err: unknown) => { log(`[actions] overdue sweep error: ${errName(err)}`) })]).then(() => undefined)
  }
  const intake = (): number => intakes.reduce((n, i) => n + step('intake', () => i.processBatch(), 0), 0)
  const tick = (): void => {
    if (stopped) return
    sweep()
    intake()
    if (stopped) return
    step('worker', () => worker.tick(), false)
    step('report', () => reporter.tick(), 0)
  }
  let timer: NodeJS.Timeout | null = null
  const schedule = (): void => {
    if (stopped || o.mode === 'once') return
    timer = setTimeout(() => { tick(); schedule() }, settings.pollMs)
    timer.unref()
  }
  schedule()

  let stopping: Promise<void> | null = null
  return {
    configPath: settings.configPath,
    async runPending(deadlineMs: number): Promise<number> {
      let executed = 0
      await within(reaping, deadlineMs - nowMs())
      while (!stopped && nowMs() < deadlineMs) {
        sweep()
        const records = intake()
        const started = !stopped && step('worker', () => worker.tick(), false)
        if (started) { executed += 1; await within(worker.settle(), deadlineMs - nowMs()) }
        const reports = step('report', () => reporter.tick(), 0)
        if (!started && records === 0 && reports === 0) break
      }
      return executed
    },
    stop(): Promise<void> {
      if (stopping !== null) return stopping
      stopped = true
      markRunnerInactive(settings.configPath)
      if (timer !== null) clearTimeout(timer)
      const work = (async (): Promise<void> => {
        await worker.abort()
        await reaping
        step('report', () => reporter.tick(), 0)
      })()
      stopping = within(work, ACTIONS_STOP_GRACE_MS)
      return stopping
    },
  }
}
