/**
 * Reads one conversation: incrementally after its read position, or a chunk of its
 * earlier history. History reads run inside the injected `historical` wrapper (a
 * message-events backfill scope) so consumers are not flooded with old messages.
 */
import { insertMessage } from '../../db'
import type { SlackClient } from './client'
import { isBotMessage, mapMessage, senderNameFor } from './mapping'
import type { ConversationView } from './scheduler'
import { recheckActiveThreads, syncThreadsForPage, type ThreadSyncDeps, type ThreadSyncOutcome } from './threads'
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
  | { readonly kind: 'partial'; readonly stored: number; readonly failure: SlackFailure | null }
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

/** Read position of a conversation that had no message when it was first read. */
export const EMPTY_CURSOR = '0.000000'

function failed(deps: ChannelSyncDeps, view: ConversationView, failure: SlackFailure): PollOutcome {
  if (failure.kind === 'auth' || failure.kind === 'restricted') return { kind: 'stop', failure }
  if (failure.kind === 'deadline' || failure.kind === 'rate_limited') return { kind: 'partial', stored: 0, failure }
  deps.store.markPolled(deps.account, view.id, deps.now())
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

function afterThreads(threads: ThreadSyncOutcome, stored: number, complete: boolean): PollOutcome {
  const total = stored + threads.stored
  if (threads.stop !== null && (threads.stop.kind === 'auth' || threads.stop.kind === 'restricted')) {
    return { kind: 'stop', failure: threads.stop }
  }
  if (!complete || threads.stop !== null) return { kind: 'partial', stored: total, failure: threads.stop }
  return { kind: 'ok', stored: total, threadsChecked: threads.checked }
}

/**
 * Reads messages newer than the read position, stores them oldest first, syncs threads,
 * and only then advances the position, and only when the read completed (7.2).
 */
export async function pollConversation(deps: ChannelSyncDeps, view: ConversationView, deadline: number | null): Promise<PollOutcome> {
  const cursor = view.state.cursorTs ?? EMPTY_CURSOR
  const res = await deps.client.fetchHistory(view.id, { oldest: cursor }, deadline)
  if (!res.ok) return failed(deps, view, res.failure)
  const batch = res.value
  const stored = await storeBatch(deps, view, batch)
  const threads = await syncThreads(deps, view, batch, deadline, true)
  if (batch.complete && batch.newestTs !== null) deps.store.setCursor(deps.account, view.id, batch.newestTs, deps.now())
  else deps.store.markPolled(deps.account, view.id, deps.now())
  return afterThreads(threads, stored, batch.complete)
}

/** Oldest ts allowed by the history depth, or undefined when unlimited. */
function depthBound(deps: ChannelSyncDeps): string | undefined {
  const days = deps.settings.backfillDays
  if (days === null) return undefined
  return `${Math.floor((deps.now() - days * 86_400_000) / 1000)}.000000`
}

/** First page of a conversation without a read position, as a historical import (4.6, 7.4). */
export async function initializeConversation(deps: ChannelSyncDeps, view: ConversationView, deadline: number | null): Promise<PollOutcome> {
  return deps.historical(async () => {
    const res = await deps.client.fetchHistory(view.id, { maxPages: 1, oldest: depthBound(deps) }, deadline)
    if (!res.ok) return failed(deps, view, res.failure)
    const batch = res.value
    const stored = await storeBatch(deps, view, batch)
    const threads = await syncThreads(deps, view, batch, deadline, false)
    deps.store.setCursor(deps.account, view.id, batch.newestTs ?? EMPTY_CURSOR, deps.now())
    deps.store.setBackfill(deps.account, view.id, batch.oldestTs, batch.complete || batch.oldestTs === null)
    return afterThreads(threads, stored, true)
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
    if (!res.ok) return failed(deps, view, res.failure)
    const batch = res.value
    const stored = await storeBatch(deps, view, batch)
    const threads = await syncThreads(deps, view, batch, deadline, false)
    const before = batch.oldestTs ?? latest ?? null
    const done = batch.complete || batch.oldestTs === null
    deps.store.setBackfill(deps.account, view.id, before, done)
    // A re-read after --force may find messages newer than the read position.
    if (batch.newestTs !== null) deps.store.setCursor(deps.account, view.id, batch.newestTs, view.state.lastPolledAt ?? deps.now())
    return afterThreads(threads, stored, true)
  })
}
