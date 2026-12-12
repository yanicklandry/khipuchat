/** Decides which conversations a cycle reads and in what order. Pure. */
import type { SlackSettings } from './settings'
import type { ChannelState } from './state-store'
import { tsToEpochSeconds } from './ts'

export type Tier = 'watched' | 'active' | 'idle' | 'excluded'
export type CycleMode = 'daemon' | 'one-shot'

export interface ConversationView {
  readonly id: string
  /** normalized lowercase name, null for DMs */
  readonly name: string | null
  readonly kind: 'channel' | 'im' | 'mpim'
  readonly state: ChannelState
}

export interface PlanItem {
  readonly channelId: string
  readonly tier: Tier
  readonly overdueMs: number
}

export interface CyclePlan {
  /** initialized conversations due now, watched first then most overdue */
  readonly poll: readonly PlanItem[]
  /** conversations without a read position, ordered by tier */
  readonly initialize: readonly PlanItem[]
  /** conversations with history import pending, watched first */
  readonly backfill: readonly string[]
}

const TIER_RANK: Record<Tier, number> = { watched: 0, active: 1, idle: 2, excluded: 3 }

function listed(view: ConversationView, entries: readonly string[]): boolean {
  return entries.includes(view.id) || (view.name !== null && entries.includes(view.name))
}

function recentlyActive(view: ConversationView, settings: SlackSettings, now: number): boolean {
  const ts = view.state.lastActivityTs
  if (ts === null) return false
  return now - tsToEpochSeconds(ts) * 1000 <= settings.activeWindowMs
}

export function classifyTier(view: ConversationView, settings: SlackSettings, now: number): Tier {
  if (listed(view, settings.exclude)) return 'excluded'
  if (listed(view, settings.watch)) return 'watched'
  const active = recentlyActive(view, settings, now)
  if (settings.watchDms && view.kind !== 'channel' && active) return 'watched'
  return active ? 'active' : 'idle'
}

export function intervalFor(tier: Tier, settings: SlackSettings): number {
  if (tier === 'watched') return settings.watchedIntervalMs
  if (tier === 'active') return settings.activeIntervalMs
  return settings.idleIntervalMs
}

/** Non-members are planned only when a watch entry names them by ID (4.4). */
function plannable(view: ConversationView, settings: SlackSettings): boolean {
  return view.state.member || settings.watch.includes(view.id)
}

function byPriority(a: PlanItem, b: PlanItem): number {
  const rank = TIER_RANK[a.tier] - TIER_RANK[b.tier]
  if (a.tier === 'watched' || b.tier === 'watched') if (rank !== 0) return rank
  return b.overdueMs - a.overdueMs || rank || a.channelId.localeCompare(b.channelId)
}

export function planCycle(views: readonly ConversationView[], settings: SlackSettings, now: number, mode: CycleMode): CyclePlan {
  const poll: PlanItem[] = []
  const initialize: PlanItem[] = []
  const backfill: Array<{ id: string; tier: Tier }> = []
  for (const view of views) {
    const tier = classifyTier(view, settings, now)
    if (tier === 'excluded' || !plannable(view, settings)) continue
    const { state } = view
    if (state.cursorTs === null) {
      initialize.push({ channelId: view.id, tier, overdueMs: 0 })
      continue
    }
    if (!state.backfillDone) backfill.push({ id: view.id, tier })
    const interval = intervalFor(tier, settings)
    const overdueMs = state.lastPolledAt === null ? interval : now - state.lastPolledAt - interval
    const due = mode === 'one-shot' || state.lastPolledAt === null || now - state.lastPolledAt >= interval
    if (due) poll.push({ channelId: view.id, tier, overdueMs: Math.max(0, overdueMs) })
  }
  poll.sort(byPriority)
  initialize.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.channelId.localeCompare(b.channelId))
  backfill.sort((a, b) => TIER_RANK[a.tier] - TIER_RANK[b.tier] || a.id.localeCompare(b.id))
  return { poll, initialize, backfill: backfill.map((b) => b.id) }
}
