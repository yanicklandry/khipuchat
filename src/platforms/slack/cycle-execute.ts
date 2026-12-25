/**
 * Executes one cycle plan within the time budget: due polls (watched first), first
 * reads of new conversations, late-reply scans of the conversations just polled, then
 * history import with what is left of the budget.
 */
import { importHistory, initializeConversation, makeStoreMessage, pollConversation, scanConversation, type ChannelSyncDeps, type PollOutcome } from './channel-sync'
import { scanDue } from './thread-scan'
import type { SlackClient } from './client'
import type { ConversationDirectory } from './conversations'
import type { CycleContext } from './cycle'
import { classifyTier, intervalFor, planCycle, type ConversationView, type CycleMode } from './scheduler'
import type { SlackSettings } from './settings'
import { clearSkip, forgetSkips, recordSkip, type SkipStage } from './skips'
import type { SlackStateStore } from './state-store'
import { describeFailure, type SlackFailure, type SlackIdentity } from './types'

export interface ExecuteInput {
  readonly ctx: CycleContext
  readonly client: SlackClient
  readonly store: SlackStateStore
  readonly directory: ConversationDirectory
  readonly settings: SlackSettings
  readonly identity: SlackIdentity
  readonly deadline: number | null
  readonly mode: CycleMode
}

export interface ExecuteResult {
  readonly polled: number
  readonly stored: number
  readonly deferred: number
  readonly backfillPending: number
  readonly historyCalls: number
  readonly historyRateLimited: number
  readonly touchedChats: readonly number[]
  /** auth or restricted failure that ended the cycle */
  readonly stop: SlackFailure | null
}

export async function executePlan(input: ExecuteInput): Promise<ExecuteResult> {
  const { ctx, client, store, directory, settings, identity, deadline, mode } = input
  const { account, clock } = ctx
  const deps: ChannelSyncDeps = {
    client, store, account, settings, identity,
    storeMessage: makeStoreMessage(client, identity.userId, () => deadline),
    now: () => clock.now(),
    historical: ctx.historical,
  }
  const byId = new Map(directory.views().map((v) => [v.id, v]))
  const fresh = (id: string): ConversationView | null => {
    const v = byId.get(id)
    const state = store.getChannel(account, id)
    return v === undefined || state === null ? null : { ...v, state }
  }
  const views = (): ConversationView[] => [...byId.keys()].map(fresh).filter((v): v is ConversationView => v !== null)
  const plan = planCycle(views(), settings, clock.now(), mode)
  // Failures of reads that no longer happen: excluded conversations, and the older-page scan of
  // one polled so rarely that its newest page is due at every scan.
  for (const view of views()) {
    const tier = classifyTier(view, settings, clock.now())
    if (tier === 'excluded') forgetSkips(ctx.db, account, view.id)
    else if (intervalFor(tier, settings) >= settings.threadScanMs + settings.cycleBudgetMs) clearSkip(ctx.db, account, view.id, 'scan_older')
  }

  let polled = 0
  let stored = 0
  let deferred = 0
  let historyCalls = 0
  let historyRateLimited = 0
  let outOfTime = false
  let stop: SlackFailure | null = null
  const touched = new Set<number>()

  /** Adds an outcome to the cycle totals; an auth or restricted failure stops the cycle. */
  const applyOutcome = (view: ConversationView, stage: SkipStage, outcome: PollOutcome): void => {
    if (outcome.kind === 'stop') { stop = outcome.failure; return }
    if (outcome.kind === 'skipped') {
      recordSkip(ctx.db, account, view.id, stage, describeFailure(outcome.failure), Math.floor(clock.now() / 1000))
      directory.logOnce(`skip:${view.id}`, `[slack/${account}] skipped ${view.name ?? view.id}: ${describeFailure(outcome.failure)}`)
      return
    }
    if (outcome.kind === 'ok' || outcome.unread !== true) clearSkip(ctx.db, account, view.id, stage)
    if (outcome.stored > 0) touched.add(view.state.chatId)
    stored += outcome.stored
    if (outcome.kind === 'partial' && outcome.failure !== null) {
      if (outcome.failure.kind === 'rate_limited') historyRateLimited++
      if (outcome.failure.kind === 'deadline') outOfTime = true
    }
  }
  const timeLeft = (): boolean => !outOfTime && stop === null && (deadline === null || clock.now() < deadline)

  const run = async (id: string, stage: SkipStage, op: (view: ConversationView) => Promise<PollOutcome>): Promise<PollOutcome | null> => {
    const view = fresh(id)
    if (view === null) return null
    if (!timeLeft()) {
      outOfTime = true
      deferred++
      return null
    }
    historyCalls++
    const outcome = await op(view)
    polled++
    applyOutcome(view, stage, outcome)
    return outcome
  }

  // Conversations read completely in this cycle, with their read time before it: candidates for the late-reply scan.
  const scanQueue: Array<{ readonly id: string; readonly previousReadAt: number | null }> = []
  for (const item of plan.poll) {
    const previousReadAt = fresh(item.channelId)?.state.lastPolledAt ?? null
    const outcome = await run(item.channelId, 'read', (v) => pollConversation(deps, v, deadline))
    if (outcome?.kind === 'ok') scanQueue.push({ id: item.channelId, previousReadAt })
  }
  for (const item of plan.initialize) await run(item.channelId, 'read', (v) => initializeConversation(deps, v, deadline))
  // Late-reply scans use only the time left after every due read (revision 2026-12-15, 5.2).
  for (const item of scanQueue) {
    if (!timeLeft()) break
    const view = fresh(item.id)
    if (view === null || !scanDue(deps, item.id, clock.now())) continue
    historyCalls++
    const scan = await scanConversation(deps, view, item.previousReadAt, deadline)
    applyOutcome(view, scan.older ? 'scan_older' : 'scan', scan)
    if (scan.passOver) clearSkip(ctx.db, account, item.id, 'scan_older')
  }
  const pages = mode === 'one-shot' ? undefined : settings.backfillPagesPerCycle
  // One-shot runs import the full history, including conversations initialized just now.
  const backfill = mode === 'one-shot' ? planCycle(views(), settings, clock.now(), mode).backfill : plan.backfill
  for (const id of backfill) {
    if (stop !== null) break
    if (outOfTime || (deadline !== null && clock.now() >= deadline)) { outOfTime = true; break }
    await run(id, 'history', (v) => importHistory(deps, v, pages, deadline))
  }
  const backfillPending = [...byId.keys()].filter((id) => { const s = store.getChannel(account, id); return s !== null && !s.backfillDone }).length
  return { polled, stored, deferred, backfillPending, historyCalls, historyRateLimited, touchedChats: [...touched], stop }
}
