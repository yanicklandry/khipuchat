// The notifier inside the sync daemon (Req 1.1, 1.8, 10.1, 11.7, 12.4, 14.5, 14.6). 'watch':
// dispatcher, health, follow-up, retention and Telegram loops on timers. 'once': no timers; the
// work happens in drain, tick after tick until none remains or the bound is reached (D13, D17).
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { getPresence, serverTimeZone } from '../presence/snapshot'
import type { PresenceSnapshot } from '../presence/types'
import { recordFeedback } from '../triage/feedback'
import { registerVerdictConsumer } from '../triage/outbox'
import { defaultApprovalOffer, type ApprovalOffer } from './approval-offer'
import { createChannelAdapters } from './channels'
import { createHttpPort, type FetchLike } from './channels/http'
import { describeProblems, resolveNotifyConfig, type ResolvedNotifyConfig } from './config'
import { runTick, tickHadWork, type DispatcherDeps, type TickResult } from './dispatcher'
import { FOLLOWUP_INTERVAL_MS, runFollowups } from './followups'
import { intakeHealth } from './intake-health'
import { NOTIFIER_CONSUMER } from './intake-verdicts'
import { openLinkWarnings } from './open-links'
import { pruneNotify, resetInterruptedSends } from './store'
import { runTelegramPoller } from './telegram-poller'
import type { TelegramTarget } from './types'

export interface StartNotifierOptions {
  readonly env?: NodeJS.ProcessEnv; readonly fetchImpl?: FetchLike
  /** from DaemonSharedWiring.approvalOffer (action-runner's offer); default defaultApprovalOffer() */
  readonly offer?: ApprovalOffer
  /** DaemonServiceContext.mode; default 'watch' */
  readonly mode?: 'watch' | 'once'
  readonly nowMs?: () => number; readonly log?: (line: string) => void
  /** test seams */
  readonly readFile?: (path: string) => string | null
  readonly presence?: () => PresenceSnapshot | null
  readonly db?: Database.Database
}
/** Shape-compatible with message-events ServiceHandle. */
export interface NotifierHandle { drain(timeoutMs: number): Promise<void>; stop(): void }

export const NOTIFY_RETENTION_INTERVAL_MS = 3_600_000
const NO_WORK: TickResult = { intake: 0, released: 0, gated: 0, delivered: 0 }
const errText = (err: unknown): string => (err instanceof Error ? err.name : 'error')

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    const timer = setTimeout(done, ms)
    function done(): void { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    signal.addEventListener('abort', done, { once: true })
  })
}

function logStartup(config: ResolvedNotifyConfig, log: (line: string) => void): void {
  for (const t of config.targets) log(`[notify] target ${t.id} ${t.channel} ${t.available ? 'available' : `unavailable (${t.reason ?? ''})`}`)
  log(`[notify] callbacks ${config.callbacks.available ? 'enabled' : `disabled (${config.callbacks.reason ?? ''})`}`)
}

export function startNotifier(options: StartNotifierOptions = {}): NotifierHandle | null {
  const env = options.env ?? process.env
  const log = options.log ?? ((line: string) => { console.log(line) })
  const nowMs = options.nowMs ?? Date.now
  const nowS = (): number => Math.floor(nowMs() / 1000)
  const mode = options.mode ?? 'watch'
  const resolved = resolveNotifyConfig(env, options.readFile)
  if (resolved.state === 'disabled') { log(`[notify] disabled (${resolved.reason})`); return null }
  if (resolved.state === 'invalid') {
    for (const line of describeProblems(resolved.problems)) log(line)
    log(`[notify] disabled (invalid config at ${resolved.path})`)
    return null
  }
  const { config } = resolved
  for (const w of resolved.warnings) log(w)
  const db = options.db ?? getDb()
  for (const w of openLinkWarnings(db, config.file.open_links)) log(w)
  for (const id of resetInterruptedSends(db, nowS())) log(`[notify] resend after restart #${id}`)
  logStartup(config, log)
  registerVerdictConsumer(NOTIFIER_CONSUMER)
  const prune = (): void => {
    try {
      const n = pruneNotify(db, config.retentionDays, nowS())
      if (n.notifications > 0) log(`[notify] pruned ${n.notifications} notifications older than ${config.retentionDays} days`)
    } catch (err) { log(`[notify] prune error: ${errText(err)}`) }
  }
  prune()
  const channels = createChannelAdapters(config, createHttpPort(options.fetchImpl), log)
  const deps: DispatcherDeps = {
    db, config, channels, offer: options.offer ?? defaultApprovalOffer(), nowS, random: randomBytes, log, serverZone: serverTimeZone(),
    readPresence: options.presence ?? (() => getPresence(db, { env, now: () => new Date(nowMs()) })),
  }
  const health = (): void => {
    try { intakeHealth({ db, file: config.file, nowS, log }) } catch (err) { log(`[notify] health check error: ${errText(err)}`) }
  }
  const followups = async (): Promise<void> => {
    if (channels.pushover === null) return
    try { await runFollowups({ db, pushover: channels.pushover, nowS, log }) } catch (err) { log(`[notify] follow-up error: ${errText(err)}`) }
  }
  let inFlight: Promise<TickResult> | null = null
  let draining = false
  let stopped = false
  const tickOnce = (): Promise<TickResult> => {
    const p = runTick(deps).catch((err: unknown) => { log(`[notify] tick error: ${errText(err)}`); return NO_WORK })
    inFlight = p
    void p.finally(() => { if (inFlight === p) inFlight = null })
    return p
  }
  const timers: NodeJS.Timeout[] = []
  const abort = new AbortController()
  if (mode === 'watch') {
    health()
    let followupBusy = false
    const every = (ms: number, fn: () => void): void => { const t = setInterval(() => { if (!draining && !stopped) fn() }, ms); t.unref(); timers.push(t) }
    every(config.pollMs, () => { if (inFlight === null) void tickOnce() })
    every(config.healthPollMs, health)
    every(NOTIFY_RETENTION_INTERVAL_MS, prune)
    every(FOLLOWUP_INTERVAL_MS, () => {
      if (followupBusy) return
      followupBusy = true
      void followups().finally(() => { followupBusy = false })
    })
    const telegramTargets = config.file.targets.filter((t): t is TelegramTarget => t.channel === 'telegram' && config.targets.some((a) => a.id === t.id && a.available))
    if (channels.telegram !== null && telegramTargets.length > 0) {
      void runTelegramPoller({ db, api: channels.telegram, targets: telegramTargets, redeem: { recordFeedback, nowS }, log, nowS }, abort.signal, sleep)
        .catch((err: unknown) => { log(`[notify] telegram poller stopped: ${errText(err)}`) })
    }
  }
  return {
    async drain(timeoutMs) {
      draining = true
      const deadline = performance.now() + timeoutMs
      const left = (): number => Math.max(0, deadline - performance.now())
      const bounded = async (p: Promise<unknown>): Promise<void> => {
        const guard = new AbortController()
        await Promise.race([p, sleep(left(), guard.signal)])
        guard.abort()
      }
      if (inFlight !== null) await bounded(inFlight)
      if (mode === 'watch' || stopped) return
      health()
      while (left() > 0 && !stopped) {
        // A slow tick (provider timeouts) must not carry the drain past its bound.
        const guard = new AbortController()
        const r = await Promise.race([tickOnce(), sleep(left(), guard.signal).then(() => null)])
        guard.abort()
        if (r === null || !tickHadWork(r)) break
      }
      if (left() > 0 && !stopped) await bounded(followups())
    },
    stop() {
      stopped = true
      draining = true
      for (const t of timers) clearInterval(t)
      timers.length = 0
      abort.abort()
    },
  }
}
