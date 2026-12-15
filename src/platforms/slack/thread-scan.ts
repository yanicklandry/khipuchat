/**
 * Late-reply scan (slack-all-workspaces revision 2026-12-15, requirement 5.2).
 *
 * An incremental read only returns messages newer than the read position, so a parent
 * that had no replies when it was read never shows up again, and its first replies were
 * never fetched. The scan re-reads the conversation's history inside the thread window,
 * a bounded number of pages per poll and at most once per threadScanMs, and records
 * every parent whose latest reply moved. It fetches no replies itself: threads with new
 * replies become pending, and the poll's re-check fetches them under maxThreadChecks.
 *
 * Parents seen by the scan have fresh reply data, so the re-check does not need to ask
 * Slack about them blindly: the scan returns them for the re-check to skip.
 */
import type { ThreadState } from './state-store'
import { threadHasNewReplies } from './state-store'
import { recordThreads, type ThreadSyncDeps } from './threads'
import { compareTs } from './ts'
import type { SlackFailure } from './types'

export type ThreadScanOutcome =
  | { readonly kind: 'not_due' }
  /** `fresh` = recorded threads without new replies (the re-check may skip them) */
  | { readonly kind: 'scanned'; readonly recorded: number; readonly fresh: ReadonlySet<string>; readonly passDone: boolean }
  /** the history read failed; the scan resumes from the same position next time */
  | { readonly kind: 'failed'; readonly failure: SlackFailure }

/** Slack ts of an epoch ms time, at whole seconds. */
function tsOf(epochMs: number): string {
  return `${Math.floor(epochMs / 1000)}.000000`
}

/**
 * Scans one conversation for parents with new replies when a pass is in progress or the
 * last pass is older than threadScanMs. The first scan of a conversation sets its
 * baseline: replies posted before it were missed history, not new messages.
 */
export async function scanThreads(
  deps: ThreadSyncDeps & { readonly now: () => number }, channelId: string, deadline: number | null,
): Promise<ThreadScanOutcome> {
  const { store, account, settings } = deps
  const now = deps.now()
  const state = store.getThreadScan(account, channelId)
  const inPass = state !== null && state.beforeTs !== null
  if (!inPass && state?.scannedAt != null && now - state.scannedAt < settings.threadScanMs) return { kind: 'not_due' }

  const baselineTs = state?.baselineTs ?? tsOf(now)
  const windowStart = tsOf(now - settings.threadWindowMs)
  const before = inPass ? state.beforeTs! : undefined
  if (before !== undefined && compareTs(before, windowStart) <= 0) {
    // The window moved past the resume position: the pass is complete.
    finishPass(deps, channelId, baselineTs, now)
    return { kind: 'scanned', recorded: 0, fresh: new Set(), passDone: true }
  }

  const maxPages = Math.max(1, settings.threadScanPages)
  const res = await deps.client.fetchHistory(channelId, { oldest: windowStart, latest: before, maxPages }, deadline)
  if (!res.ok) {
    // Keep the baseline from the first attempt so a later success does not move it.
    if (state === null) store.saveThreadScan({ account, channelId, baselineTs, beforeTs: null, scannedAt: null })
    return { kind: 'failed', failure: res.failure }
  }
  const batch = res.value
  const recorded: ThreadState[] = recordThreads(deps, channelId, batch.messages)
  const fresh = new Set(recorded.filter((t) => !threadHasNewReplies(t)).map((t) => t.threadTs))
  if (batch.complete || batch.oldestTs === null) {
    finishPass(deps, channelId, baselineTs, now)
    return { kind: 'scanned', recorded: recorded.length, fresh, passDone: true }
  }
  store.saveThreadScan({ account, channelId, baselineTs, beforeTs: batch.oldestTs, scannedAt: state?.scannedAt ?? null })
  return { kind: 'scanned', recorded: recorded.length, fresh, passDone: false }
}

/** Ends a pass: the next one starts at the newest message after threadScanMs; idle fetched threads are pruned. */
function finishPass(deps: ThreadSyncDeps, channelId: string, baselineTs: string, now: number): void {
  deps.store.saveThreadScan({ account: deps.account, channelId, baselineTs, beforeTs: null, scannedAt: now })
  // Rows idle for twice the window are no longer re-checked or scanned; a later read re-records them.
  deps.store.pruneThreads(deps.account, channelId, Math.floor((now - 2 * deps.settings.threadWindowMs) / 1000))
}
