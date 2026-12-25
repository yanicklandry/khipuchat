/**
 * Reads one conversation: incrementally after its read position, or a chunk of its
 * earlier history. History reads run inside the injected `historical` wrapper (a
 * message-events backfill scope) so consumers are not flooded with old messages.
 */
import { insertMessage } from '../../db'
import type { SlackClient } from './client'
import { isBotMessage, mapMessage, senderNameFor } from './mapping'
import type { ConversationView } from './scheduler'
import { scanThreads } from './thread-scan'
import { fetchPendingThreads, recheckActiveThreads, syncThreadsForPage, type ThreadSyncDeps, type ThreadSyncOutcome } from './threads'
import { compareTs } from './ts'
import type { MessageBatch, SlackFailure, SlackIdentity, SlackMessage } from './types'

export interface ChannelSyncDeps extends ThreadSyncDeps {
  readonly identity: SlackIdentity
  /** epoch ms */
  readonly now: () => number
  /** wraps runIngest('backfill', fn) */
  readonly historical: <T>(fn: () => Promise<T>) => Promise<T>
}

export type PollOutcome =
  | { readonly kind: 'ok'; readonly stored: number; readonly threadsChecked: number }
  /** unread: the history read itself did not happen, so it says nothing about the conversation */
  | { readonly kind: 'partial'; readonly stored: number; readonly failure: SlackFailure | null; readonly unread?: boolean }
  | { readonly kind: 'skipped'; readonly failure: SlackFailure }
  | { readonly kind: 'stop'; readonly failure: SlackFailure }

/** Resolves the sender name, maps the message and stores it; resolves true when it was new. */
export function makeStoreMessage(
  client: SlackClient, selfUserId: string | null, deadline: () => number | null,
): (msg: SlackMessage, chatId: number) => Promise<boolean> {
  return async (msg, chatId) => {
    const resolved = msg.user !== undefined && !isBotMessage(msg) ? await client.getUserName(msg.user, deadline()) : null
    const result = insertMessage(mapMessage(msg, chatId, senderNameFor(msg, resolved), selfUserId))
    return result.outcome === 'inserted'
  }
}

/** Read position of a conversation that had no message when it was first read, with no history depth limit. */
export const EMPTY_CURSOR = '0.000000'

/** marksPoll false: a failing history import must not push back the next read of new messages. */
function failed(deps: ChannelSyncDeps, view: ConversationView, failure: SlackFailure, marksPoll = true): PollOutcome {
  if (failure.kind === 'auth' || failure.kind === 'restricted') return { kind: 'stop', failure }
  if (failure.kind === 'deadline' || failure.kind === 'rate_limited') return { kind: 'partial', stored: 0, failure, unread: true }
  if (marksPoll) deps.store.markPolled(deps.account, view.id, deps.now())
  return { kind: 'skipped', failure }
}

async function storeBatch(deps: ChannelSyncDeps, view: ConversationView, batch: MessageBatch): Promise<number> {
  let stored = 0
  for (const msg of batch.messages) if (await deps.storeMessage(msg, view.state.chatId)) stored++
  return stored
}

/** Threads of the page, then a re-check of other recently active threads (incremental reads only). */
async function syncThreads(
  deps: ChannelSyncDeps, view: ConversationView, batch: MessageBatch, deadline: number | null, recheck: boolean,
): Promise<ThreadSyncOutcome> {
  const page = await syncThreadsForPage(deps, view.id, view.state.chatId, batch.messages, deadline)
  if (!recheck || page.stop !== null) return page
  const again = await recheckActiveThreads(deps, view.id, view.state.chatId, deps.now(), deadline, new Set(page.handled))
  return {
    checked: page.checked + again.checked,
    stored: page.stored + again.stored,
    failed: [...page.failed, ...again.failed],
    stop: again.stop,
    handled: [...page.handled, ...again.handled],
  }
}

function afterThreads(threads: ThreadSyncOutcome, stored: number, batch: MessageBatch | null): PollOutcome {
  const total = stored + threads.stored
  if (threads.stop !== null && (threads.stop.kind === 'auth' || threads.stop.kind === 'restricted')) {
    return { kind: 'stop', failure: threads.stop }
  }
  const complete = batch === null || batch.complete
  if (!complete || threads.stop !== null) return { kind: 'partial', stored: total, failure: threads.stop ?? batch?.stoppedBy ?? null }
  return { kind: 'ok', stored: total, threadsChecked: threads.checked }
}

/**
 * Reads messages newer than the read position, stores them oldest first, syncs threads,
 * and only then advances the position, and only when the read completed (7.2).
 *
 * Slack returns history newest first, so a read that stops early (deadline, rate limit)
 * has stored a contiguous block at the top and left a gap above the read position. The
 * block is remembered (pendingLowTs, pendingHighTs) and later polls read the gap
 * downwards from the block until it closes; only then does the position jump to the
 * block's top and the normal newer-than-position read resume. Each poll makes progress.
 */
export async function pollConversation(deps: ChannelSyncDeps, view: ConversationView, deadline: number | null): Promise<PollOutcome> {
  let cursor = view.state.cursorTs ?? EMPTY_CURSOR
  // Rows stored before the depth limit was used as the start: without it, this read would pass the limit.
  // Stored before the read, so a read that stops early resumes from the same start.
  if (cursor === EMPTY_CURSOR) {
    cursor = startPosition(deps)
    deps.store.setStart(deps.account, view.id, cursor, view.state.lastPolledAt)
  }
  let stored = 0
  const { pendingLowTs, pendingHighTs } = view.state
  if (pendingLowTs !== null && pendingHighTs !== null && compareTs(pendingHighTs, cursor) > 0) {
    const res = await deps.client.fetchHistory(view.id, { oldest: cursor, latest: pendingLowTs }, deadline)
    if (!res.ok) return failed(deps, view, res.failure)
    const gap = res.value
    stored += await storeBatch(deps, view, gap)
    const threads = await syncThreads(deps, view, gap, deadline, false)
    if (!gap.complete) {
      if (gap.oldestTs !== null) deps.store.setPending(deps.account, view.id, gap.oldestTs, pendingHighTs)
      deps.store.markPolled(deps.account, view.id, deps.now())
      return afterThreads(threads, stored, gap)
    }
    // Threads left unfetched stay recorded and are retried by later re-checks.
    closeGap(deps, view, pendingHighTs)
    if (threads.stop !== null) return afterThreads(threads, stored, gap)
    cursor = pendingHighTs
  } else if (pendingLowTs !== null || pendingHighTs !== null) {
    deps.store.setPending(deps.account, view.id, null, null)
  }
  const res = await deps.client.fetchHistory(view.id, { oldest: cursor }, deadline)
  if (!res.ok) return stored > 0 ? { kind: 'partial', stored, failure: res.failure, unread: true } : failed(deps, view, res.failure)
  const batch = res.value
  stored += await storeBatch(deps, view, batch)
  const threads = await syncThreads(deps, view, batch, deadline, true)
  if (batch.complete) {
    if (batch.newestTs !== null) deps.store.setCursor(deps.account, view.id, batch.newestTs, deps.now())
    else deps.store.markPolled(deps.account, view.id, deps.now())
  } else {
    if (batch.oldestTs !== null && batch.newestTs !== null) deps.store.setPending(deps.account, view.id, batch.oldestTs, batch.newestTs)
    deps.store.markPolled(deps.account, view.id, deps.now())
  }
  return afterThreads(threads, stored, batch)
}

/** Everything between the read position and the stored block is stored: move to its top. */
function closeGap(deps: ChannelSyncDeps, view: ConversationView, highTs: string): void {
  deps.store.setCursor(deps.account, view.id, highTs, deps.now())
  deps.store.setPending(deps.account, view.id, null, null)
}

/** Oldest ts allowed by the history depth, or undefined when unlimited. */
function depthBound(deps: ChannelSyncDeps): string | undefined {
  const days = deps.settings.backfillDays
  if (days === null) return undefined
  return `${Math.floor((deps.now() - days * 86_400_000) / 1000)}.000000`
}

/** Read position of a conversation with no message inside the history depth: later messages are all newer. */
function startPosition(deps: ChannelSyncDeps): string {
  return depthBound(deps) ?? EMPTY_CURSOR
}

/** First page of a conversation without a read position, as a historical import (4.6, 7.4). */
export async function initializeConversation(deps: ChannelSyncDeps, view: ConversationView, deadline: number | null): Promise<PollOutcome> {
  return deps.historical(async () => {
    const start = startPosition(deps)
    const res = await deps.client.fetchHistory(view.id, { maxPages: 1, oldest: start }, deadline)
    if (!res.ok) return failed(deps, view, res.failure)
    const batch = res.value
    const stored = await storeBatch(deps, view, batch)
    const threads = await syncThreads(deps, view, batch, deadline, false)
    if (batch.newestTs !== null) deps.store.setCursor(deps.account, view.id, batch.newestTs, deps.now())
    else deps.store.setStart(deps.account, view.id, start, deps.now())
    deps.store.setBackfill(deps.account, view.id, batch.oldestTs, batch.complete || batch.oldestTs === null)
    return afterThreads(threads, stored, null)
  })
}

/**
 * Up to maxPages pages older than the oldest imported message, as a historical import.
 * Marks the import done at the start of the conversation or past the history depth.
 */
export async function importHistory(
  deps: ChannelSyncDeps, view: ConversationView, maxPages: number | undefined, deadline: number | null,
): Promise<PollOutcome> {
  return deps.historical(async () => {
    const latest = view.state.backfillBeforeTs ?? undefined
    const bound = depthBound(deps)
    if (latest !== undefined && bound !== undefined && compareTs(latest, bound) <= 0) {
      deps.store.setBackfill(deps.account, view.id, latest, true)
      return { kind: 'ok', stored: 0, threadsChecked: 0 } as PollOutcome
    }
    const res = await deps.client.fetchHistory(view.id, { latest, oldest: bound, maxPages }, deadline)
    if (!res.ok) return failed(deps, view, res.failure, false)
    const batch = res.value
    const stored = await storeBatch(deps, view, batch)
    const threads = await syncThreads(deps, view, batch, deadline, false)
    const before = batch.oldestTs ?? latest ?? null
    const done = batch.complete || batch.oldestTs === null
    deps.store.setBackfill(deps.account, view.id, before, done)
    // A re-read after --force may find messages newer than the read position.
    if (batch.newestTs !== null) deps.store.setCursor(deps.account, view.id, batch.newestTs, view.state.lastPolledAt ?? deps.now())
    return afterThreads(threads, stored, null)
  })
}

/** older: the read was of the pass through older pages. passOver: no older page is left to read. */
export type ScanOutcome = PollOutcome & { readonly older: boolean; readonly passOver: boolean }

/**
 * Late-reply scan of one conversation polled in this cycle (revision 2026-12-15, 5.2),
 * then a fetch of the threads it found with new replies, under maxThreadChecks.
 * `previousReadAt` is the conversation's read time before this cycle's poll (epoch ms).
 * Never moves the read position.
 */
export async function scanConversation(
  deps: ChannelSyncDeps, view: ConversationView, previousReadAt: number | null, deadline: number | null,
): Promise<ScanOutcome> {
  const scan = await scanThreads(deps, view.id, deps.now(), previousReadAt, deadline)
  // Nothing was read: the pass through older pages aged out of the thread window.
  if (scan.kind === 'not_due') return { kind: 'partial', stored: 0, failure: null, unread: true, older: false, passOver: true }
  if (scan.kind === 'failed') {
    const f = scan.failure
    const which = { older: !scan.head, passOver: false }
    if (f.kind === 'auth' || f.kind === 'restricted') return { kind: 'stop', failure: f, ...which }
    if (f.kind === 'deadline' || f.kind === 'rate_limited') return { kind: 'partial', stored: 0, failure: f, unread: true, ...which }
    return { kind: 'skipped', failure: f, ...which }
  }
  const threads = await fetchPendingThreads(deps, view.id, view.state.chatId, deadline)
  return { ...afterThreads(threads, 0, null), older: !scan.head, passOver: scan.passOver }
}
