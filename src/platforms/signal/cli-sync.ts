/**
 * The signal-cli PlatformAdapter.
 *
 * SCOPE GUARANTEE (Requirement 7): authoritative capture is LIVE-FROM-LINK-TIME
 * FORWARD only. A freshly linked secondary device receives messages only from
 * link time on; pre-link back-history transfer is unimplemented in signal-cli
 * (AsamK/signal-cli#1708) and encrypted media older than ~45 days is gone
 * server-side. Any history the daemon happens to volunteer is ingested via the
 * same path WITHOUT claiming completeness. No local-backup import is attempted.
 *
 * `startListener` is a NO-OP, exactly like every other adapter. The watch daemon
 * drives live ingestion by calling `syncIncremental` on each pollCycle, so each
 * poll performs a single BOUNDED drain of currently-queued receive
 * notifications and returns. There is no continuous subscribeReceive listener
 * (that would require an out-of-scope daemon-level change to pollCycle).
 */

import type Database from 'better-sqlite3-multiple-ciphers'
import type { Platform } from '../../db'
import { isIndexed } from '../../vec-db'
import { embedNewMessages, embedNewChats } from '../../index-embeddings'
import type { PlatformAdapter } from '../types'
import type { AccountCredentials } from '../../account-registry'
import {
  connectSignalCli,
  type SignalCliClient,
  type SignalCliConnectOptions,
} from './cli-client'
import type { GroupNameLookup, ContactNameLookup } from './cli-mapping'
import { drainReceive } from './cli-drain'
import { nothingStored, storeItems } from './cli-ingest'
import { keepForNextSync, pendingFile, readPending } from './cli-pending'
import { seedChats } from './cli-seed'
import { processCliImageMessages } from './cli-image-sync'

const SIGNAL: Platform = 'signal'
const DRAIN_SECONDS = Number(process.env['SIGNAL_CLI_DRAIN_SECONDS'] ?? '2')
const SEED_TTL_MS = Number(process.env['SIGNAL_CLI_SEED_TTL_MS'] ?? String(60 * 60_000))

interface SeedCacheEntry {
  groupName: GroupNameLookup
  contactName: ContactNameLookup
  seededAt: number
}

// Keyed by account: the watch daemon calls drainOnce every poll cycle (every
// few minutes, forever) on the same long-lived process, so re-running the
// full listGroups+listContacts enumeration (and its per-item upserts) on
// every single poll is wasted network/DB work when nothing has changed.
// Cached per account, refreshed at most every SEED_TTL_MS.
const seedCache = new Map<string, SeedCacheEntry>()

async function seedChatsCached(
  client: SignalCliClient,
  account: string,
): ReturnType<typeof seedChats> {
  const cached = seedCache.get(account)
  if (cached && Date.now() - cached.seededAt < SEED_TTL_MS) {
    return { groupName: cached.groupName, contactName: cached.contactName, seeded: 0 }
  }
  const result = await seedChats(client, account)
  seedCache.set(account, { groupName: result.groupName, contactName: result.contactName, seededAt: Date.now() })
  return result
}

/** A device is linked iff the daemon reports at least one registered account. */
async function isLinked(client: SignalCliClient): Promise<boolean> {
  try {
    const accounts = await client.request<unknown>('listAccounts', {})
    if (Array.isArray(accounts)) return accounts.length > 0
    if (accounts && typeof accounts === 'object') {
      const nested = (accounts as { accounts?: unknown }).accounts
      if (Array.isArray(nested)) return nested.length > 0
    }
    return true
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // A daemon started for one account (`-a`) has no listAccounts: that account is linked.
    if (/not implemented/i.test(reason)) return true
    // Not "not linked": the run would end well while the messages wait.
    throw new Error(`[signal] signal-cli did not say which accounts are linked: ${reason.replace(/\s+/g, ' ')}`)
  }
}

/** Connect, ensure linked, seed, drain, ingest, embed. Releases the socket. */
async function drainOnce(db: Database.Database, account: string, opts: SignalCliConnectOptions): Promise<void> {
  const conn = await connectSignalCli(opts)
  if (!conn.ok) {
    throw new Error(`[signal] signal-cli daemon unavailable (${conn.reason}): ${conn.message}`)
  }
  const client = conn.client
  try {
    if (!(await isLinked(client))) {
      console.log(
        '[signal] Not linked. Run `SIGNAL_BACKEND=cli khipu sync signal --link` to link this device. Writing nothing.',
      )
      return
    }

    const names = await seedChatsCached(client, account)
    // Read before the drain: a file that cannot be read stops the run while the server still has the messages.
    const file = pendingFile(db.name, account)
    const waiting = readPending(file)
    const result = nothingStored()
    storeItems(waiting, account, names, result)
    const drainError = await drainReceive(client, DRAIN_SECONDS, (items) => {
      const before = result.kept.length
      storeItems(items, account, names, result)
      return result.kept.length === before
    })
    const { messages, noChat, imagesByChat, kept, reason } = result
    const notStored = keepForNextSync(file, waiting, kept, reason)

    const images = { stored: 0, failed: 0, skipped: 0 }
    for (const [chatId, items] of imagesByChat) {
      const r = await processCliImageMessages(chatId, items)
      images.stored += r.stored
      images.failed += r.failed
      images.skipped += r.skipped
    }

    const chatIds = [...imagesByChat.keys()]
    if (chatIds.length > 0) {
      if (isIndexed('messages')) await embedNewMessages(chatIds)
      if (isIndexed('chats')) await embedNewChats(chatIds)
    }

    if (noChat > 0) console.log(`[signal] ${noChat} messages without a known sender or destination were skipped.`)
    if (messages > 0) {
      console.log(
        `[signal] Drain complete: ${messages} messages across ${chatIds.length} chats, ` +
          `images: ${images.stored} stored, ${images.failed} failed, ${images.skipped} skipped.`,
      )
    }
    // Last, so that everything that could be stored is: the run still fails, visibly.
    const errors = [drainError, notStored].filter((e): e is Error => e !== null)
    if (errors.length > 0) throw new Error(errors.map((e) => e.message).join(' '))
    if (messages === 0) console.log('[signal] Nothing new (no queued messages).')
  } finally {
    client.close()
  }
}

export function createSignalCliAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  const socketPath = credentials.fields['SIGNAL_CLI_SOCKET'] || process.env['SIGNAL_CLI_SOCKET']
  const opts: SignalCliConnectOptions = socketPath ? { socketPath } : {}
  return {
    platform: SIGNAL,
    account,
    async runBackfill(db: Database.Database): Promise<void> {
      await drainOnce(db, account, opts)
    },
    async syncIncremental(db: Database.Database, _since: Date): Promise<void> {
      // Bounded drain per poll; `since` is informational — dedup guards overlap.
      await drainOnce(db, account, opts)
    },
    startListener(_db: Database.Database): void {
      // No-op: the watch daemon achieves live-from-link-forward ingestion by
      // calling syncIncremental on each pollCycle, not via a continuous listener.
    },
  }
}

export const signalCliAdapter: PlatformAdapter = createSignalCliAdapter('default', { name: 'default', fields: {} })
