/** Stores Slack thread replies and keeps recently active threads current. */
import type { SlackClient } from './client'
import type { SlackSettings } from './settings'
import { threadHasNewReplies, type SlackStateStore, type ThreadState } from './state-store'
import { compareTs, maxTs, tsToEpochSeconds } from './ts'
import type { SlackFailure, SlackMessage } from './types'

export interface ThreadSyncDeps {
  readonly client: SlackClient
  readonly store: SlackStateStore
  readonly account: string
  readonly settings: SlackSettings
  /** name resolution plus mapMessage plus insertMessage; resolves true when the message was new */
  readonly storeMessage: (msg: SlackMessage, chatId: number) => Promise<boolean>
  /** wraps runIngest('backfill', fn); replies older than the conversation's scan baseline are stored inside it */
  readonly historical?: <T>(fn: () => Promise<T>) => Promise<T>
}

export interface ThreadSyncOutcome {
  readonly checked: number
  readonly stored: number
  /** thread ts values to retry on the next poll */
  readonly failed: readonly string[]
  /** auth, restricted, rate_limited and deadline end the poll */
  readonly stop: SlackFailure | null
  /** threads fetched in this call */
  readonly handled: readonly string[]
}

const STOPPING = new Set<SlackFailure['kind']>(['auth', 'restricted', 'rate_limited', 'deadline'])

interface Acc { checked: number; stored: number; failed: string[]; handled: string[]; stop: SlackFailure | null }

/** Fetches the replies after the stored position of one tracked thread. */
async function fetchThread(deps: ThreadSyncDeps, thread: ThreadState, chatId: number, deadline: number | null, acc: Acc): Promise<void> {
  acc.checked++
  acc.handled.push(thread.threadTs)
  const res = await deps.client.fetchReplies(thread.channelId, thread.threadTs, thread.fetchedReplyTs, deadline)
  if (!res.ok) {
    if (STOPPING.has(res.failure.kind)) acc.stop = res.failure
    else acc.failed.push(thread.threadTs)
    // A deleted thread never comes back: stop retrying it, so it cannot hold a re-check slot forever.
    if (res.failure.kind === 'conversation' && res.failure.code === 'thread_not_found') {
      deps.store.settleThread(deps.account, thread.channelId, thread.threadTs)
    }
    return
  }
  const baseline = deps.historical === undefined ? null : deps.store.getThreadScan(deps.account, thread.channelId)?.baselineTs ?? null
  // Replies arrive oldest first, so even a partial batch is contiguous after the stored position.
  for (const reply of res.value.messages) {
    const old = baseline !== null && compareTs(reply.ts, baseline) <= 0
    const stored = old ? await deps.historical!(() => deps.storeMessage(reply, chatId)) : await deps.storeMessage(reply, chatId)
    if (stored) acc.stored++
  }
  const newest = res.value.newestTs
  const latest = maxTs(thread.latestReplyTs, newest)
  deps.store.upsertThread({
    ...thread,
    latestReplyTs: latest,
    fetchedReplyTs: maxTs(thread.fetchedReplyTs, newest ?? (res.value.complete ? thread.latestReplyTs : null)),
    lastActivityAt: latest === null ? thread.lastActivityAt : tsToEpochSeconds(latest),
  })
  if (!res.value.complete) acc.stop = { kind: 'deadline' }
}

function result(acc: Acc): ThreadSyncOutcome {
  return { checked: acc.checked, stored: acc.stored, failed: acc.failed, stop: acc.stop, handled: acc.handled }
}

/**
 * Records every thread parent of a page (and every thread a broadcast reply points to),
 * then fetches the replies of threads whose latest reply moved past the stored one.
 */
export async function syncThreadsForPage(
  deps: ThreadSyncDeps, channelId: string, chatId: number, page: readonly SlackMessage[], deadline: number | null,
): Promise<ThreadSyncOutcome> {
  const acc: Acc = { checked: 0, stored: 0, failed: [], handled: [], stop: null }
  const due = recordThreads(deps, channelId, page).filter(threadHasNewReplies)
  for (const thread of due) {
    if (acc.stop !== null) break
    await fetchThread(deps, thread, chatId, deadline, acc)
  }
  return result(acc)
}

/**
 * Records every thread parent of a page (and every thread a broadcast reply points to)
 * with the latest reply Slack reports, and returns the merged states, one per thread.
 * Fetches nothing.
 */
export function recordThreads(deps: ThreadSyncDeps, channelId: string, page: readonly SlackMessage[]): ThreadState[] {
  const recorded = new Map<string, ThreadState>()
  for (const msg of page) {
    const isParent = msg.thread_ts === msg.ts && (msg.reply_count ?? 0) > 0
    const isBroadcast = msg.thread_ts !== undefined && msg.thread_ts !== msg.ts
    if (!isParent && !isBroadcast) continue
    const threadTs = msg.thread_ts!
    const latest = isParent ? (msg.latest_reply ?? null) : msg.ts
    const stored = deps.store.getThread(deps.account, channelId, threadTs)
    const merged: ThreadState = {
      account: deps.account, channelId, threadTs,
      latestReplyTs: maxTs(stored?.latestReplyTs ?? null, latest),
      fetchedReplyTs: stored?.fetchedReplyTs ?? null,
      // A settled thread (deleted in Slack) stays inactive until a newer reply shows up.
      lastActivityAt: stored !== null && (latest === null || (stored.latestReplyTs !== null && compareTs(latest, stored.latestReplyTs) <= 0))
        ? stored.lastActivityAt
        : Math.max(stored?.lastActivityAt ?? 0, tsToEpochSeconds(latest ?? threadTs)),
    }
    deps.store.upsertThread(merged)
    recorded.set(threadTs, deps.store.getThread(deps.account, channelId, threadTs) ?? merged)
  }
  return [...recorded.values()]
}

/**
 * Re-checks up to maxThreadChecks threads: first those with known replies not fetched yet
 * (any age: a read that stopped early or a failed fetch, 5.6), then those active within
 * the thread window, most recent first.
 */
export async function recheckActiveThreads(
  deps: ThreadSyncDeps, channelId: string, chatId: number, now: number, deadline: number | null,
  skip: ReadonlySet<string> = new Set(),
): Promise<ThreadSyncOutcome> {
  const acc: Acc = { checked: 0, stored: 0, failed: [], handled: [], stop: null }
  const since = Math.floor((now - deps.settings.threadWindowMs) / 1000)
  const limit = deps.settings.maxThreadChecks + skip.size
  const seen = new Set(skip)
  const threads: ThreadState[] = []
  for (const t of [
    ...deps.store.listPendingThreads(deps.account, channelId, limit),
    ...deps.store.listActiveThreads(deps.account, channelId, since, limit),
  ]) {
    if (threads.length >= deps.settings.maxThreadChecks) break
    if (seen.has(t.threadTs)) continue
    seen.add(t.threadTs)
    threads.push(t)
  }
  for (const thread of threads) {
    if (acc.stop !== null) break
    await fetchThread(deps, thread, chatId, deadline, acc)
  }
  return result(acc)
}

/**
 * Fetches up to maxThreadChecks threads with known replies not fetched yet, most recently
 * active first, without the blind re-check of other active threads. Used after a late-reply
 * scan has marked threads as pending.
 */
export async function fetchPendingThreads(
  deps: ThreadSyncDeps, channelId: string, chatId: number, deadline: number | null,
): Promise<ThreadSyncOutcome> {
  const acc: Acc = { checked: 0, stored: 0, failed: [], handled: [], stop: null }
  for (const thread of deps.store.listPendingThreads(deps.account, channelId, deps.settings.maxThreadChecks)) {
    if (acc.stop !== null) break
    await fetchThread(deps, thread, chatId, deadline, acc)
  }
  return result(acc)
}
