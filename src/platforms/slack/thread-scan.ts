/**
 * Late-reply scan (slack-all-workspaces revision 2026-12-15, requirement 5.2).
 *
 * An incremental read only returns messages newer than the read position, so a parent
 * that had no replies when it was read never shows up again, and its first replies were
 * never fetched. The scan re-reads the conversation's history inside the thread window
 * and records every parent whose latest reply moved; those threads become pending and
 * are fetched under maxThreadChecks.
 *
 * Each scan makes one bounded history read (threadScanPages pages):
 * - the newest page of the window, when threadScanMs has passed since the last one
 *   (a fresh parent's first reply is found within about threadScanMs), or else
 * - the next older pages of a pass through the rest of the window, resumed from
 *   before_ts, so busy channels are covered over several cycles.
 * The cycle runs scans only after every due poll and first read, with the time left
 * (see cycle-execute), so they never delay watched conversations.
 */
import { compareTs } from './ts'
import { recordThreads, type ThreadSyncDeps } from './threads'
import type { SlackFailure } from './types'

export type ThreadScanOutcome =
  | { readonly kind: 'not_due' }
  /** passOver: no older page is left to read */
  | { readonly kind: 'scanned'; readonly recorded: number; readonly head: boolean; readonly passOver: boolean }
  /** the history read failed; deadline and rate limit leave the scan due, other failures wait threadScanMs */
  | { readonly kind: 'failed'; readonly failure: SlackFailure; readonly head: boolean }

/** Slack ts of an epoch ms time, at whole seconds. */
function tsOf(epochMs: number): string {
  return `${Math.floor(epochMs / 1000)}.000000`
}

/** True when a scan of this conversation would read something now. */
export function scanDue(deps: ThreadSyncDeps, channelId: string, now: number): boolean {
  const state = deps.store.getThreadScan(deps.account, channelId)
  if (state === null || state.scannedAt === null || now - state.scannedAt >= deps.settings.threadScanMs) return true
  return state.beforeTs !== null
}

/**
 * Scans one conversation. The first scan stores the baseline: the conversation's read
 * before it (`previousReadAt`, epoch ms), or now. Replies at or before the baseline were
 * missed by earlier versions and are stored as history; later replies are new messages.
 */
export async function scanThreads(
  deps: ThreadSyncDeps, channelId: string, now: number, previousReadAt: number | null, deadline: number | null,
): Promise<ThreadScanOutcome> {
  const { store, account, settings } = deps
  const state = store.getThreadScan(account, channelId)
  const baselineTs = state?.baselineTs ?? tsOf(previousReadAt ?? now)
  const headDue = state === null || state.scannedAt === null || now - state.scannedAt >= settings.threadScanMs
  const windowStart = tsOf(now - settings.threadWindowMs)
  let beforeTs = state?.beforeTs ?? null
  if (beforeTs !== null && compareTs(beforeTs, windowStart) <= 0) beforeTs = null
  if (!headDue && beforeTs === null) {
    if (state !== null && state.beforeTs !== null) store.saveThreadScan({ ...state, beforeTs: null })
    return { kind: 'not_due' }
  }
  const scannedAt = state?.scannedAt ?? null
  const save = (before: string | null, at: number | null): void =>
    store.saveThreadScan({ account, channelId, baselineTs, beforeTs: before, scannedAt: at })

  const maxPages = Math.max(1, settings.threadScanPages)
  const latest = headDue ? undefined : beforeTs!
  const res = await deps.client.fetchHistory(channelId, { oldest: windowStart, latest, maxPages }, deadline)
  if (!res.ok) {
    const retrySoon = res.failure.kind === 'deadline' || res.failure.kind === 'rate_limited'
    // Other failures (one conversation, transient, api) wait threadScanMs instead of costing a call every poll.
    save(beforeTs, retrySoon || !headDue ? scannedAt : now)
    return { kind: 'failed', failure: res.failure, head: headDue }
  }
  const batch = res.value
  const recorded = recordThreads(deps, channelId, batch.messages).length
  const reachedStart = batch.complete || batch.oldestTs === null
  if (headDue) {
    // A head read that covered the window ends any pass; otherwise a pass continues (or starts) below it.
    const below = beforeTs === null || batch.oldestTs === null || compareTs(batch.oldestTs, beforeTs) < 0 ? batch.oldestTs : beforeTs
    save(reachedStart ? null : below, now)
  } else {
    save(reachedStart ? null : batch.oldestTs, scannedAt)
  }
  return { kind: 'scanned', recorded, head: headDue, passOver: reachedStart }
}
