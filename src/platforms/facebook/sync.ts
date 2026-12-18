/**
 * Mapping functions and backfill sync for Facebook Messenger.
 *
 * Caller convention for mapMessage: check m.isDeleted and m.isHidden BEFORE calling.
 * Messages that are deleted or hidden should be skipped by the caller; mapMessage
 * does not inspect those fields.
 */

import Database from 'better-sqlite3-multiple-ciphers'
import type { Chat, Message } from '../../db'
import { initDb, upsertChat, insertMessage, insertMessagesAtomically, getLastSyncedId } from '../../db'
import { exitIfHostUnsupported } from '../../platform-capabilities'
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../db-path'
import { runSyncEntrypoint } from '../../sync-runner'
import { runCli } from '../../cli-exit'
import { loadProjectEnv } from '../../project-env'
import { MissingCredentialsError } from '../missing-credentials'
import { isIndexed } from '../../vec-db'
import { embedNewMessages, embedNewChats } from '../../index-embeddings'
import type { Platform, PlatformAdapter } from '../../platforms/types'
import type { AccountCredentials } from '../../account-registry'
import type { BeeperChat, BeeperMessage, BeeperFacebookClient } from './client'
import { createBeeperFacebookClient } from './client'
import { processFacebookImageMessages, createFacebookAttachmentFetcher } from './image-sync'
import type { AttachmentFetcher } from './image-sync'
import { beginChatRun } from '../chat-quarantine'

export function mapChat(c: BeeperChat, account: string): Chat {
  return {
    external_id: c.id,
    account,
    name: c.title,
    type: c.type === 'single' ? 'private' : 'group',
    username: null,
    platform: 'facebook' as Platform,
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
    platform: 'facebook' as Platform,
    media_file_path: null,
    media_url: null,
    media_width: null,
    media_height: null,
    ocr_text: null,
  }
}

export async function runBackfillImpl(client: BeeperFacebookClient, account = 'default', fetcher?: AttachmentFetcher): Promise<void> {
  let totalChats = 0
  let totalMessages = 0
  let totalStored = 0
  let totalFailed = 0

  for await (const chat of client.listChats()) {
    const chatId = upsertChat(mapChat(chat, account))
    totalChats++
    const imageMsgs: BeeperMessage[] = []

    try {
      for await (const msg of client.listChatMessages(chat.id)) {
        if (msg.isDeleted || msg.isHidden) continue
        insertMessage(mapMessage(msg, chatId))
        totalMessages++
        if (msg.type === 'IMAGE') imageMsgs.push(msg)
      }
    } catch (err) {
      console.error(`[facebook] Error fetching messages for chat ${chat.id}:`, err)
    }

    if (fetcher) {
      const { stored, failed } = await processFacebookImageMessages(fetcher, chatId, imageMsgs)
      totalStored += stored
      totalFailed += failed
    }

    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }

  console.log(`[facebook] Sync complete: ${totalChats} chats, ${totalMessages} messages, images: ${totalStored} stored, ${totalFailed} failed`)
}

export async function runIncrementalImpl(client: BeeperFacebookClient, since: Date, account = 'default', fetcher?: AttachmentFetcher): Promise<void> {
  let totalChats = 0
  let totalMessages = 0
  let totalStored = 0
  let totalFailed = 0
  // Failed and quarantined chats: see chat-quarantine.ts for the no-gap rule.
  const run = beginChatRun('facebook', account, since)

  for await (const chat of client.listChats()) {
    const chatId = upsertChat(mapChat(chat, account))
    totalChats++
    const imageMsgs: BeeperMessage[] = []
    const plan = run.plan(chat.id)
    if (plan.skip) continue
    const fetchStartedAt = run.now()

    try {
      const lastId = getLastSyncedId(chatId)
      if (lastId === null) {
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
        // Returning chat: fetch only messages since last sync (or since its own position)
        for await (const msg of client.listNewChatMessages(chat.id, plan.since)) {
          if (msg.isDeleted || msg.isHidden) continue
          insertMessage(mapMessage(msg, chatId))
          totalMessages++
          if (msg.type === 'IMAGE') imageMsgs.push(msg)
        }
      }
      run.succeeded(chat.id, fetchStartedAt)
    } catch (err) {
      console.error(`[facebook] Error fetching messages for chat ${chat.id}:`, err)
      run.failed(chat.id, chat.title, err)
    }

    if (fetcher) {
      const { stored, failed } = await processFacebookImageMessages(fetcher, chatId, imageMsgs)
      totalStored += stored
      totalFailed += failed
    }

    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }

  console.log(`[facebook] Incremental sync complete: ${totalChats} chats, ${totalMessages} messages, images: ${totalStored} stored, ${totalFailed} failed`)
  run.finish()
}

function missingToken(): MissingCredentialsError {
  return new MissingCredentialsError('facebook', ['BEEPER_ACCESS_TOKEN'], 'BEEPER_ACCESS_TOKEN is not set. Open Beeper Desktop and export it, then re-run.')
}

export function createFacebookAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  return {
    platform: 'facebook' as Platform,
    account,
    async runBackfill(_db: Database.Database): Promise<void> {
      const token = credentials.fields['BEEPER_ACCESS_TOKEN'] ?? ''
      if (!token) throw missingToken()
      const fetcher = createFacebookAttachmentFetcher(token)
      await runBackfillImpl(createBeeperFacebookClient(token), account, fetcher)
    },
    async syncIncremental(_db: Database.Database, since: Date): Promise<void> {
      const token = credentials.fields['BEEPER_ACCESS_TOKEN'] ?? ''
      if (!token) throw missingToken()
      const fetcher = createFacebookAttachmentFetcher(token)
      await runIncrementalImpl(createBeeperFacebookClient(token), since, account, fetcher)
    },
    startListener(_db: Database.Database): void {},
  }
}

export const facebookAdapter: PlatformAdapter = createFacebookAdapter('default', {
  name: 'default',
  fields: { BEEPER_ACCESS_TOKEN: process.env['BEEPER_ACCESS_TOKEN'] ?? '' },
})

async function main(): Promise<void> {
  // A hand-run sync loads no .env of its own; without it the credentials below stay empty.
  loadProjectEnv()
  exitIfHostUnsupported('facebook')
  const db = initDb(resolveDbPathOrExit({ env: LAUNCH_ENV }))
  // Dynamic import breaks the cycle between sync and backend modules (backend imports
  // createFacebookAdapter from this module). FACEBOOK_BACKEND picks beeper or direct.
  const { resolveFacebookFactory } = await import('./backend')
  await runSyncEntrypoint('facebook', resolveFacebookFactory(), db, process.argv)
}

if (require.main === module) {
  void runCli(main)
}
