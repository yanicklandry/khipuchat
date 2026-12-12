/**
 * One Slack account cycle: credentials, health gate, identity check, conversation
 * refresh, plan, then polls, first reads and history import within the time budget.
 * Never exits the process; never writes the platform last-sync time (message-events
 * runAdapterCycle owns it, decision D1).
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { getAccountHealth } from '../../account-health'
import { parseSlackCredentials } from './auth'
import { createSlackClient, type SlackClient } from './client'
import { createConversationDirectory, type ConversationDirectory } from './conversations'
import { createHealthRecorder } from './cycle-health'
import { gateCycle, healthFromFailure, nextThrottle, NO_THROTTLE, throttleStatus, type ThrottleTracker } from './health-policy'
import { createRateLimiter, type Clock } from './rate-limiter'
import { redactSecrets } from './redact'
import type { CycleMode } from './scheduler'
import { resolveSlackSettings } from './settings'
import { createSlackStateStore } from './state-store'
import { createSlackTransport } from './transport'
import { describeFailure, type SlackFailure, type SlackIdentity } from './types'
import { executePlan } from './cycle-execute'

export interface CycleSession {
  credentialsFingerprint: string | null
  client: SlackClient | null
  directory: ConversationDirectory | null
  throttle: ThrottleTracker
  /** suppresses repeated misconfiguration, unhealthy-wait and warning lines */
  lastLoggedState: string | null
}

export function createCycleSession(): CycleSession {
  return { credentialsFingerprint: null, client: null, directory: null, throttle: NO_THROTTLE, lastLoggedState: null }
}

export interface CycleContext {
  readonly db: Database.Database
  readonly account: string
  readonly fields: Readonly<Record<string, string>>
  readonly env: NodeJS.ProcessEnv
  readonly clock: Clock
  readonly fetch: typeof globalThis.fetch
  readonly historical: <T>(fn: () => Promise<T>) => Promise<T>
  readonly log: (line: string) => void
  readonly session: CycleSession
  /** embeds the chats that received messages (semantic index); default none */
  readonly embed?: (chatIds: readonly number[]) => Promise<void>
}

export interface CycleOptions {
  readonly mode: CycleMode
  readonly force: boolean
}

export type CycleReport =
  | { readonly kind: 'skipped'; readonly reason: 'misconfigured' | 'unhealthy_wait' | 'overlap' | 'unreachable' }
  | { readonly kind: 'auth_failed'; readonly status: 'needs_reauth' | 'restricted'; readonly reason: string }
  | { readonly kind: 'completed'; readonly polled: number; readonly stored: number; readonly deferred: number; readonly backfillPending: number }

/** Thrown only in one-shot mode, for a misconfigured account or a failed identity check. */
export class SlackCycleError extends Error {}

export async function runSlackCycle(ctx: CycleContext, options: CycleOptions): Promise<CycleReport> {
  const { db, account, session, clock } = ctx
  const oneShot = options.mode === 'one-shot'
  const prefix = `[slack/${account}]`
  const parsed = parseSlackCredentials(ctx.fields)
  const secrets = parsed.ok ? [parsed.credentials.token, parsed.credentials.cookie ?? ''] : Object.values(ctx.fields)
  const log = (line: string): void => ctx.log(redactSecrets(line, secrets))
  const logOnce = (state: string, line: string): void => {
    if (session.lastLoggedState === state) return
    session.lastLoggedState = state
    log(line)
  }
  const nowSec = (): number => Math.floor(clock.now() / 1000)
  const health = createHealthRecorder(db, account, nowSec, log)

  if (!parsed.ok) {
    const write = health.record('misconfigured', parsed.problem, parsed.message, null)
    if (oneShot) throw new SlackCycleError(`${prefix} ${parsed.message}`)
    const state = `misconfigured:${parsed.problem}`
    if (write.changed) session.lastLoggedState = state
    logOnce(state, `${prefix} misconfigured (${parsed.problem}): ${parsed.message}`)
    return { kind: 'skipped', reason: 'misconfigured' }
  }
  const credentials = parsed.credentials
  const { settings, warnings } = resolveSlackSettings(ctx.fields, ctx.env)
  const store = createSlackStateStore(db)

  if (session.credentialsFingerprint !== credentials.fingerprint || session.client === null || session.directory === null) {
    for (const w of warnings) log(w)
    const limiter = createRateLimiter(clock)
    session.client = createSlackClient(createSlackTransport(credentials, { fetch: ctx.fetch, clock, limiter }), { teamId: settings.teamId })
    session.directory = createConversationDirectory({ client: session.client, store, account, settings, log })
    session.credentialsFingerprint = credentials.fingerprint
    session.throttle = NO_THROTTLE
  }
  const client = session.client
  const directory = session.directory

  const start = clock.now()
  const deadline = oneShot ? null : start + settings.cycleBudgetMs
  const stored = getAccountHealth(db, 'slack', account)
  const known = store.getIdentity(account)
  const gate = gateCycle({
    stored, fingerprint: credentials.fingerprint, settings, now: start,
    lastVerifiedAt: known !== null && known.fingerprint === credentials.fingerprint ? known.verifiedAt : null,
  })
  if (gate.kind === 'skip' && !oneShot) {
    logOnce(`wait:${stored?.status}:${stored?.reason}`,
      `${prefix} ${stored?.status} (${stored?.reason ?? 'unknown'}): reads paused until the next re-check or new credentials`)
    return { kind: 'skipped', reason: 'unhealthy_wait' }
  }

  const stop = (failure: SlackFailure): CycleReport | null => {
    const h = healthFromFailure(failure)
    if (h === null) return null
    health.record(h.status, h.reason, null, credentials.fingerprint)
    if (oneShot) throw new SlackCycleError(`${prefix} ${h.status} (${h.reason}): run "khipu slack login --account ${account}"`)
    return { kind: 'auth_failed', status: h.status, reason: h.reason }
  }

  let identity: SlackIdentity | null = known
  if (oneShot || gate.kind === 'skip' || gate.validate) {
    const res = await client.authTest(deadline)
    if (!res.ok) {
      const report = stop(res.failure)
      if (report !== null) return report
      if (oneShot) throw new SlackCycleError(`${prefix} identity check failed: ${describeFailure(res.failure)}`)
      if (identity === null) {
        logOnce(`unreachable:${res.failure.kind}`, `${prefix} identity check failed: ${describeFailure(res.failure)}`)
        return { kind: 'skipped', reason: 'unreachable' }
      }
    } else {
      identity = res.value
      store.saveIdentity({ ...identity, account, backend: credentials.backend, fingerprint: credentials.fingerprint, verifiedAt: clock.now() })
      if (known === null || known.fingerprint !== credentials.fingerprint) directory.invalidate()
    }
  }
  if (identity === null) return { kind: 'skipped', reason: 'unreachable' }
  session.lastLoggedState = null

  if (options.force) store.resetHistoryImport(account)
  const refreshed = await directory.refreshIfDue(clock.now(), deadline)
  if (!refreshed.ok) {
    const report = stop(refreshed.failure)
    if (report !== null) return report
    directory.logOnce(`refresh:${refreshed.failure.kind}`, `${prefix} conversation list refresh failed: ${describeFailure(refreshed.failure)}`)
  }

  const result = await executePlan({
    ctx: { ...ctx, log }, client, store, directory, settings, identity, deadline, mode: options.mode,
  })
  if (result.stop !== null) {
    const report = stop(result.stop)
    if (report !== null) return report
  }

  session.throttle = nextThrottle(session.throttle, credentials.backend, result.historyCalls, result.historyRateLimited)
  if (throttleStatus(session.throttle, settings) === 'degraded') {
    health.record('degraded', 'app_rate_limited', 'use a session token (khipu slack login)', credentials.fingerprint)
  } else {
    health.record('ok', null, null, credentials.fingerprint)
  }
  if (ctx.embed !== undefined && result.touchedChats.length > 0) await ctx.embed(result.touchedChats)
  if (result.polled > 0 || result.stored > 0 || result.deferred > 0) {
    log(`${prefix} polled ${result.polled} conversations, stored ${result.stored} messages, deferred ${result.deferred}, history pending ${result.backfillPending}`)
  }
  return { kind: 'completed', polled: result.polled, stored: result.stored, deferred: result.deferred, backfillPending: result.backfillPending }
}
