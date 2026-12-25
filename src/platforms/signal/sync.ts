/**
 * Mapping functions and backfill sync for Signal.
 *
 * Caller convention for mapMessage: check m.isDeleted and m.isHidden BEFORE calling.
 * Messages that are deleted or hidden should be skipped by the caller; mapMessage
 * does not inspect those fields.
 */

import Database from 'better-sqlite3-multiple-ciphers'
import type { Chat, Message } from '../../db'
import { initDb, upsertChat, insertMessage, insertMessagesAtomically, getLastSyncedId } from '../../db'
import { exitIfHostUnsupported } from '../../platform-capabilities'
import { resolveDbPathOrExit } from '../../db-path'
import { runSyncEntrypoint } from '../../sync-runner'
import { runCli } from '../../cli-exit'
import { MissingCredentialsError } from '../missing-credentials'
import { isIndexed } from '../../vec-db'
import { embedNewMessages, embedNewChats } from '../../index-embeddings'
import type { Platform, PlatformAdapter } from '../../platforms/types'
import type { AccountCredentials } from '../../account-registry'
import type { BeeperChat, BeeperMessage, BeeperSignalClient } from './client'
import { createBeeperSignalClient } from './client'
import { processSignalImageMessages, createSignalAttachmentFetcher } from './image-sync'
import type { AttachmentFetcher } from './image-sync'
import { beginBackfillRun, beginChatRun } from '../chat-quarantine'

export function mapChat(c: BeeperChat, account: string): Chat {
  return {
    external_id: c.id,
    account,
    name: c.title,
    type: c.type === 'single' ? 'private' : 'group',
    username: null,
    platform: 'signal' as Platform,
  }
}

export function mapMessage(m: BeeperMessage, chatId: number): Message {
  const isTextMessage = m.type === 'TEXT' && Boolean(m.text)
  const isImageMessage = m.type === 'IMAGE'
  return {
    external_id: m.id,
    chat_id: chatId,
    sender_id: null,
    sender_name: m.senderName ?? null,
    text: m.text ?? null,
    type: isImageMessage ? 'image' : isTextMessage ? 'text' : 'other',
    timestamp: Math.floor(Date.parse(m.timestamp) / 1000),
    is_sender: m.isSender ? 1 : 0,
    reply_to_external_id: m.linkedMessageID ?? null,
    platform: 'signal' as Platform,
    media_file_path: null,
    media_url: null,
    media_width: null,
    media_height: null,
    ocr_text: null,
  }
}

export async function runBackfillImpl(client: BeeperSignalClient, account = 'default', fetcher?: AttachmentFetcher): Promise<void> {
  let totalChats = 0
  let totalMessages = 0
  let totalStored = 0
  let totalFailed = 0
  // A failed chat keeps its missing window: see chat-quarantine.ts.
  const run = beginBackfillRun('signal', account)

  for await (const chat of client.listChats()) {
    const chatId = upsertChat(mapChat(chat, account))
    totalChats++
    const imageMsgs: BeeperMessage[] = []
    const neverRead = getLastSyncedId(chatId) === null
    // History is read newest to oldest, and an account with a sync time stays incremental even
    // when this run rejects: half a history would then pass for a chat already read, so a
    // chat never read is stored whole. A first sync has no such risk and keeps what it read.
    const whole: BeeperMessage[] | null = neverRead && !run.firstSync ? [] : null
    const fetchStartedAt = run.now()

    try {
      for await (const msg of client.listChatMessages(chat.id)) {
        if (msg.isDeleted || msg.isHidden) continue
        if (whole !== null) {
          whole.push(msg)
          continue
        }
        insertMessage(mapMessage(msg, chatId))
        totalMessages++
        if (msg.type === 'IMAGE') imageMsgs.push(msg)
      }
      if (whole !== null) {
        insertMessagesAtomically(whole.map((msg) => mapMessage(msg, chatId)))
        totalMessages += whole.length
        imageMsgs.push(...whole.filter((msg) => msg.type === 'IMAGE'))
      }
      run.succeeded(chat.id, fetchStartedAt)
    } catch (err) {
      console.error(`[signal] Error fetching messages for chat ${chat.id}:`, err)
      run.failed(chat.id, chat.title, err, neverRead ? 0 : undefined)
    }

    if (fetcher) {
      const { stored, failed } = await processSignalImageMessages(fetcher, chatId, imageMsgs)
      totalStored += stored
      totalFailed += failed
    }

    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }

  console.log(`[signal] Sync complete: ${totalChats} chats, ${totalMessages} messages, images: ${totalStored} stored, ${totalFailed} failed`)
  run.finish()
}

export async function runIncrementalImpl(client: BeeperSignalClient, since: Date, account = 'default', fetcher?: AttachmentFetcher): Promise<void> {
  let totalChats = 0
  let totalMessages = 0
  let totalStored = 0
  let totalFailed = 0
  // Failed and quarantined chats: see chat-quarantine.ts for the no-gap rule.
  const run = beginChatRun('signal', account, since)

  for await (const chat of client.listChats()) {
    const chatId = upsertChat(mapChat(chat, account))
    totalChats++
    const imageMsgs: BeeperMessage[] = []
    const plan = run.plan(chat.id)
    if (plan.skip) continue
    const fetchStartedAt = run.now()

    try {
      // Position 0: a full sync failed on this chat. Its record marks the gap until a whole read
      // succeeds, so its history is stored as it comes, newest first: new messages then arrive
      // even when an old page keeps failing.
      const fromStart = plan.since.getTime() === 0
      if (getLastSyncedId(chatId) === null && !fromStart) {
        // First-time chat: fetch full history (same as backfill). Stored only once the
        // whole history is read, so a failure part way leaves it first-time for the retry.
        const firstFetch: BeeperMessage[] = []
        for await (const msg of client.listChatMessages(chat.id)) {
          if (msg.isDeleted || msg.isHidden) continue
          firstFetch.push(msg)
        }
        insertMessagesAtomically(firstFetch.map((msg) => mapMessage(msg, chatId)))
        totalMessages += firstFetch.length
        imageMsgs.push(...firstFetch.filter((msg) => msg.type === 'IMAGE'))
      } else {
        // Returning chat: fetch only messages since last sync (or since its own position).
        const messages = fromStart ? client.listChatMessages(chat.id) : client.listNewChatMessages(chat.id, plan.since)
        for await (const msg of messages) {
          if (msg.isDeleted || msg.isHidden) continue
          insertMessage(mapMessage(msg, chatId))
          totalMessages++
          if (msg.type === 'IMAGE') imageMsgs.push(msg)
        }
      }
      run.succeeded(chat.id, fetchStartedAt)
    } catch (err) {
      console.error(`[signal] Error fetching messages for chat ${chat.id}:`, err)
      run.failed(chat.id, chat.title, err)
    }

    if (fetcher) {
      const { stored, failed } = await processSignalImageMessages(fetcher, chatId, imageMsgs)
      totalStored += stored
      totalFailed += failed
    }

    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }

  console.log(`[signal] Incremental sync complete: ${totalChats} chats, ${totalMessages} messages, images: ${totalStored} stored, ${totalFailed} failed`)
  run.finish()
}

function missingToken(): MissingCredentialsError {
  return new MissingCredentialsError('signal', ['BEEPER_ACCESS_TOKEN'], 'BEEPER_ACCESS_TOKEN is not set. Open Beeper Desktop and export it, then re-run.')
}

export function createSignalAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  return {
    platform: 'signal' as Platform,
    account,
    async runBackfill(_db: Database.Database): Promise<void> {
      const token = credentials.fields['BEEPER_ACCESS_TOKEN'] ?? ''
      if (!token) throw missingToken()
      const fetcher = createSignalAttachmentFetcher(token)
      await runBackfillImpl(createBeeperSignalClient(token), account, fetcher)
    },
    async syncIncremental(_db: Database.Database, since: Date): Promise<void> {
      const token = credentials.fields['BEEPER_ACCESS_TOKEN'] ?? ''
      if (!token) throw missingToken()
      const fetcher = createSignalAttachmentFetcher(token)
      await runIncrementalImpl(createBeeperSignalClient(token), since, account, fetcher)
    },
    startListener(_db: Database.Database): void {},
  }
}

export const signalAdapter: PlatformAdapter = createSignalAdapter('default', {
  name: 'default',
  fields: { BEEPER_ACCESS_TOKEN: process.env['BEEPER_ACCESS_TOKEN'] ?? '' },
})

async function main(): Promise<void> {
  exitIfHostUnsupported('signal')
  const db = initDb(resolveDbPathOrExit())
  // Dynamic import breaks the sync <-> backend module cycle (backend imports
  // createSignalAdapter from this module).
  const { resolveSignalFactory, selectedSignalBackend } = await import('./backend')

  // cli backend + `--link`: run the secondary-device linking flow, not a sync.
  if (selectedSignalBackend() === 'cli' && process.argv.includes('--link')) {
    const { runLinkCommand } = await import('./cli-link')
    await runLinkCommand()
    return
  }

  // Normal sync: route through the same shared entrypoint every other
  // platform uses, so `--account <name>` is honored for Signal too. When the
  // backend is `beeper` this is behaviorally identical to the previous
  // always-'default' path.
  const factory = resolveSignalFactory()
  await runSyncEntrypoint('signal', factory, db, process.argv)
}

if (require.main === module) {
  void runCli(main)
}
