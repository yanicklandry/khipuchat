/**
 * Executes one cycle plan within the time budget: due polls (watched first), first
 * reads of new conversations, then history import with what is left of the budget.
 */
import { importHistory, initializeConversation, makeStoreMessage, pollConversation, type ChannelSyncDeps, type PollOutcome } from './channel-sync'
import type { SlackClient } from './client'
import type { ConversationDirectory } from './conversations'
import type { CycleContext } from './cycle'
import { planCycle, type ConversationView, type CycleMode } from './scheduler'
import type { SlackSettings } from './settings'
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

  let polled = 0
  let stored = 0
  let deferred = 0
  let historyCalls = 0
  let historyRateLimited = 0
  let outOfTime = false
  let stop: SlackFailure | null = null
  const touched = new Set<number>()

  const run = async (id: string, op: (view: ConversationView) => Promise<PollOutcome>): Promise<void> => {
    const view = fresh(id)
    if (view === null) return
    if (outOfTime || stop !== null || (deadline !== null && clock.now() >= deadline)) {
      outOfTime = true
      deferred++
      return
    }
    historyCalls++
    const outcome = await op(view)
    polled++
    if (outcome.kind === 'stop') { stop = outcome.failure; return }
    if (outcome.kind === 'skipped') {
      directory.logOnce(`skip:${id}`, `[slack/${account}] skipped ${view.name ?? id}: ${describeFailure(outcome.failure)}`)
      return
    }
    if (outcome.stored > 0) touched.add(view.state.chatId)
    stored += outcome.stored
    if (outcome.kind === 'partial' && outcome.failure !== null) {
      if (outcome.failure.kind === 'rate_limited') historyRateLimited++
      if (outcome.failure.kind === 'deadline') outOfTime = true
    }
  }

  for (const item of plan.poll) await run(item.channelId, (v) => pollConversation(deps, v, deadline))
  for (const item of plan.initialize) await run(item.channelId, (v) => initializeConversation(deps, v, deadline))
  const pages = mode === 'one-shot' ? undefined : settings.backfillPagesPerCycle
  // One-shot runs import the full history, including conversations initialized just now.
  const backfill = mode === 'one-shot' ? planCycle(views(), settings, clock.now(), mode).backfill : plan.backfill
  for (const id of backfill) {
    if (stop !== null) break
    if (outOfTime || (deadline !== null && clock.now() >= deadline)) { outOfTime = true; break }
    await run(id, (v) => importHistory(deps, v, pages, deadline))
  }
  const backfillPending = [...byId.keys()].filter((id) => { const s = store.getChannel(account, id); return s !== null && !s.backfillDone }).length
  return { polled, stored, deferred, backfillPending, historyCalls, historyRateLimited, touchedChats: [...touched], stop }
}
