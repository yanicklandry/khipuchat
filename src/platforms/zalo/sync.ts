/**
 * Zalo adapter: a bounded live-capture loop over the ZaloClient port (mapping in ./mapping).
 *
 * Fidelity is deliberately bounded (Requirement R4): zca-js is a live/listener
 * client, so this captures live DMs plus the recent DMs Zalo still holds from
 * between two syncs, NOT a full historical export. Non-goals: sending,
 * groups/OA channels, and image OCR (image/attachment events land as type='other').
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb, upsertChat, insertMessage, getChatName } from '../../db'
import { exitIfHostUnsupported } from '../../platform-capabilities'
import { resolveDbPathOrExit } from '../../db-path'
import { runSyncEntrypoint } from '../../sync-runner'
import { runCli } from '../../cli-exit'
import { isIndexed } from '../../vec-db'
import { embedNewMessages, embedNewChats } from '../../index-embeddings'
import type { Platform, PlatformAdapter } from '../types'
import type { AccountCredentials } from '../../account-registry'
import {
  createZaloClient,
  ZaloThreadType,
  type ZaloClient,
  type ZaloThread,
} from './client'
import { mapChat, mapMessage } from './mapping'
import { chooseContactName, uidNamedChatIds, type NameResolutionOptions } from './names'
import { runNameStep } from './name-step'

export { mapChat, mapMessage }

const DEFAULT_CAPTURE_WINDOW_MS = 20_000

function defaultWindowMs(): number {
  const raw = process.env['ZALO_CAPTURE_WINDOW_MS']
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return DEFAULT_CAPTURE_WINDOW_MS
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ── Bounded capture loop ─────────────────────────────────────────────────────────

async function captureSession(
  client: ZaloClient,
  account: string,
  windowMs: number,
  sinceSec: number | null,
  names?: NameResolutionOptions,
): Promise<void> {
  // Noted before any chat write, so chats named by capture itself can be counted.
  const uidNamedBefore = uidNamedChatIds(account)
  const friends = await client.getFriends().catch(() => [] as ZaloThread[])
  const nicknames = await client.getNicknames()
  const chatIdByThread = new Map<string, number>()
  const renamed = new Set<number>()

  function saveChat(threadId: string, ownName: string | null): number {
    const before = getChatName('zalo', account, threadId)
    const name = chooseContactName(account, threadId, ownName, nicknames)
    const chatId = upsertChat(mapChat({ threadId, name }, account))
    if (before !== null && before !== name) renamed.add(chatId)
    chatIdByThread.set(threadId, chatId)
    return chatId
  }

  for (const t of friends) saveChat(t.threadId, t.name)
  // Contacts with a nickname who are not friends: only those with a chat already.
  for (const uid of nicknames?.keys() ?? []) {
    if (!chatIdByThread.has(uid) && getChatName('zalo', account, uid) !== null) saveChat(uid, null)
  }

  const touched = new Set<number>()
  let received = 0
  let inserted = 0

  client.onMessage((msg) => {
    // Per-event try/catch: a bad event is logged and the session continues (Req 7.4).
    try {
      // DM-only filter runs before mapping: drop group/OA events (Req 3.3).
      if (msg.threadType !== ZaloThreadType.User) return
      // Incremental window: skip live events at/older than the last sync point (Req 4.4).
      // Never a missed message: the sync point also moves past messages no sync received.
      if (!msg.missed && sinceSec !== null && Math.floor(msg.ts / 1000) <= sinceSec) return
      // Null for outgoing: senderName is then the logged-in user's own name.
      const chatId = chatIdByThread.get(msg.threadId) ?? saveChat(msg.threadId, msg.isSelf ? null : msg.senderName)
      received++
      const { outcome } = insertMessage(mapMessage(msg, chatId)) // idempotent on (external_id, chat_id)
      // Zalo sends the same missed messages on every sync: count and index only what changed.
      if (outcome !== 'unchanged') touched.add(chatId)
      if (outcome === 'inserted') inserted++
    } catch (err) {
      console.error(`[zalo] Failed to process message ${msg.msgId}:`, err instanceof Error ? err.message : err)
    }
  })

  client.start()
  await delay(windowMs)
  // A failed connection fails the sync, so its sync point does not move past messages
  // it never saw. What did arrive is still named and indexed first.
  let connectionError: unknown = null
  await client.stop().catch((err: unknown) => { connectionError = err })
  if (connectionError !== null && received === 0 && renamed.size === 0) throw connectionError

  // Before the embedding below, so a new chat is never indexed under its uid.
  const nameReport = await runNameStep(client, account, uidNamedBefore, names, renamed)

  for (const chatId of touched) {
    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }

  if (connectionError !== null) throw connectionError

  const mode = sinceSec === null ? 'backfill' : 'incremental'
  console.log(
    `[zalo] Capture complete (${mode}): ${friends.length} DM chats seeded, ${inserted} messages captured. ` +
      'Note: Zalo capture is LIVE + best-effort recent-window catch-up only, NOT a full historical export.',
  )
  if (nameReport !== null) console.log(nameReport)
}

export async function runBackfillImpl(
  client: ZaloClient,
  account = 'default',
  windowMs: number = defaultWindowMs(),
  names?: NameResolutionOptions,
): Promise<void> {
  await captureSession(client, account, windowMs, null, names)
}

export async function runIncrementalImpl(
  client: ZaloClient,
  since: Date,
  account = 'default',
  windowMs: number = defaultWindowMs(),
  names?: NameResolutionOptions,
): Promise<void> {
  await captureSession(client, account, windowMs, Math.floor(since.getTime() / 1000), names)
}

// ── Adapter ──────────────────────────────────────────────────────────────────────

async function runCapture(
  account: string,
  credentials: AccountCredentials,
  since: Date | null,
): Promise<void> {
  const debug = process.argv.includes('--debug')
  const sessionPath = credentials.fields['ZALO_SESSION']
  let client: ZaloClient | null = null
  try {
    client = await createZaloClient({ sessionPath, debug })
    if (since === null) await runBackfillImpl(client, account)
    else await runIncrementalImpl(client, since, account)
  } catch (err) {
    const e = err as Error
    process.stderr.write(
      `[zalo] Error: ${e.message}\n` +
        '[zalo] Note: zca-js is an unofficial Zalo client that may break on Zalo updates and carries account-lock risk.\n',
    )
    throw err
  } finally {
    await client?.stop().catch(() => {})
  }
}

export function createZaloAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  return {
    platform: 'zalo' as Platform,
    account,
    async runBackfill(_db: Database.Database): Promise<void> {
      await runCapture(account, credentials, null)
    },
    async syncIncremental(_db: Database.Database, since: Date): Promise<void> {
      await runCapture(account, credentials, since)
    },
    startListener(_db: Database.Database): void {},
  }
}

export const zaloAdapter: PlatformAdapter = createZaloAdapter('default', {
  name: 'default',
  fields: { ZALO_SESSION: process.env['ZALO_SESSION'] ?? '' },
})

async function main(): Promise<void> {
  exitIfHostUnsupported('zalo')
  const db = initDb(resolveDbPathOrExit())
  await runSyncEntrypoint('zalo', createZaloAdapter, db, process.argv)
}

if (require.main === module) {
  void runCli(main)
}
