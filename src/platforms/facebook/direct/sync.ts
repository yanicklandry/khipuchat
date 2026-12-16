/**
 * The direct Facebook backend's PlatformAdapter (FACEBOOK_BACKEND=direct).
 *
 * It never contacts Facebook. fbbridge (tools/fbbridge) holds the Messenger
 * session and appends records to <stateDir>/spool.ndjson; each sync reads the
 * lines added since the saved offset, writes them through the shared helpers,
 * and saves the new offset only after the archive writes succeed.
 * `runBackfill` (khipu sync --force) re-reads the whole spool; dedup on
 * (chat, external_id) keeps that idempotent.
 */

import fs from 'fs'
import path from 'path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb, getMessageIdByExternalId, insertMessage, updateMessageMedia, upsertChat } from '../../../db'
import type { Platform } from '../../../db'
import { storeMedia } from '../../../media-storage'
import { extractText } from '../../../ocr'
import { isIndexed } from '../../../vec-db'
import { embedNewChats, embedNewMessages } from '../../../index-embeddings'
import type { AccountCredentials } from '../../../account-registry'
import type { PlatformAdapter } from '../../types'
import { runIngest } from '../../../ingest-context'
import { needsOwner, readBridgeStatus, readContacts, stateDirFor, stateFiles } from './paths'
import { loadOffset, readSpool, saveOffset, type MessageRecord, type SpoolImage } from './spool'
import { mergeThread, toChat, toMessage, type ChatInfo } from './mapping'

const FACEBOOK: Platform = 'facebook'

export interface IngestCounts {
  chats: number
  messages: number
  skippedLines: number
  imagesStored: number
  imagesMissing: number
  imagesFailed: number
}

interface StoredChat { name: string; type: 'private' | 'group' }

function storedChat(account: string, threadId: string): StoredChat | null {
  const row = getDb()
    .prepare('SELECT name, type FROM chats WHERE platform = ? AND account = ? AND external_id = ?')
    .get(FACEBOOK, account, threadId) as { name: string; type: string } | undefined
  if (!row) return null
  return { name: row.name, type: row.type === 'group' ? 'group' : 'private' }
}

/** Only files fbbridge wrote under the state dir are read (never a path elsewhere). */
function insideDir(file: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function extFor(img: SpoolImage): string {
  if (img.mime === 'image/png') return 'png'
  if (img.mime === 'image/gif') return 'gif'
  if (img.mime === 'image/webp') return 'webp'
  return 'jpg'
}

async function storeImages(stateDir: string, chatId: number, rec: MessageRecord, counts: IngestCounts): Promise<void> {
  const img = rec.images?.[0]
  if (!img) return
  try {
    const dbId = getMessageIdByExternalId(chatId, rec.message_id)
    if (dbId === null) return
    const row = getDb().prepare('SELECT media_file_path, ocr_text FROM messages WHERE id = ?').get(dbId) as
      | { media_file_path: string | null; ocr_text: string | null }
      | undefined
    if (row?.media_file_path) return
    let data: Buffer
    try {
      if (!insideDir(img.path, stateDir)) throw new Error('outside state dir')
      data = fs.readFileSync(img.path)
    } catch {
      counts.imagesMissing++
      return
    }
    if (data.length === 0) {
      counts.imagesMissing++
      return
    }
    const stored = storeMedia({ platform: FACEBOOK, chatId, externalId: rec.message_id, ext: extFor(img), data })
    const ocr = row?.ocr_text ?? (await extractText(data))
    updateMessageMedia(dbId, {
      media_file_path: stored,
      media_width: img.width ?? null,
      media_height: img.height ?? null,
      ocr_text: ocr,
    })
    counts.imagesStored++
  } catch (err) {
    console.error(`[facebook] image for one message failed: ${err instanceof Error ? err.message : String(err)}`)
    counts.imagesFailed++
  }
}

/**
 * Ingest the spool of one account. Throws on an archive write failure (the
 * offset is then left where it was, so the next sync retries).
 *
 * The first read (no saved offset) and a full re-read are stored as backfill:
 * fbbridge's first snapshot holds days or weeks of recent history, which must
 * not wake triage or the notifier as if it had just arrived.
 */
export async function ingestSpool(account: string, stateDir: string, fromStart: boolean): Promise<IngestCounts> {
  if (!fromStart && fs.existsSync(stateFiles(stateDir).offset)) return ingest(account, stateDir, false)
  const outcome = await runIngest('backfill', () => ingest(account, stateDir, fromStart))
  if (!outcome.ok) throw outcome.error
  return outcome.result
}

async function ingest(account: string, stateDir: string, fromStart: boolean): Promise<IngestCounts> {
  const counts: IngestCounts = { chats: 0, messages: 0, skippedLines: 0, imagesStored: 0, imagesMissing: 0, imagesFailed: 0 }
  const files = stateFiles(stateDir)
  if (!fs.existsSync(files.spool)) {
    if (!fs.existsSync(files.cookies)) {
      console.log(`[facebook] direct backend: account "${account}" is not signed in. Run: khipu facebook login --account ${account} --cookies <file>`)
    } else {
      console.log(`[facebook] direct backend: nothing recorded yet for "${account}". Is fbbridge running? (khipu facebook status)`)
    }
    return counts
  }
  const status = readBridgeStatus(stateDir)
  if (status && needsOwner(status.state)) {
    console.warn(`[facebook] direct backend: fbbridge stopped for "${account}" (${status.state}). Sign in to messenger.com in a browser, then run: khipu facebook login --account ${account} --cookies <file>`)
  }

  const contacts = readContacts(stateDir)
  const threads = new Map<string, ChatInfo>()
  const chatIds = new Map<string, number>()
  const touched = new Set<number>()
  let offset = fromStart ? 0 : loadOffset(stateDir)

  const chatIdFor = (threadId: string, hint?: 'private' | 'group'): number => {
    const known = chatIds.get(threadId)
    if (known !== undefined) return known
    const stored = storedChat(account, threadId)
    const info = threads.get(threadId) ?? { type: hint ?? stored?.type ?? 'private', name: null }
    const id = upsertChat(toChat(threadId, account, info, stored?.name ?? null, contacts.get(threadId)))
    chatIds.set(threadId, id)
    counts.chats++
    return id
  }

  for (;;) {
    const read = readSpool(files.spool, offset)
    counts.skippedLines += read.skipped
    const withImages: Array<{ chatId: number; rec: MessageRecord }> = []
    getDb().transaction(() => {
      for (const rec of read.records) {
        if (rec.kind === 'contact') {
          contacts.set(rec.contact_id, rec.name)
        } else if (rec.kind === 'thread') {
          threads.set(rec.thread_id, mergeThread(threads.get(rec.thread_id), rec))
          chatIds.delete(rec.thread_id) // re-upsert with the newer name/type
          chatIdFor(rec.thread_id)
        } else {
          const chatId = chatIdFor(rec.thread_id, rec.thread_type)
          insertMessage(toMessage(rec, chatId, rec.sender_id ? contacts.get(rec.sender_id) : null))
          counts.messages++
          touched.add(chatId)
          if (rec.images) withImages.push({ chatId, rec })
        }
      }
    })()
    for (const { chatId, rec } of withImages) await storeImages(stateDir, chatId, rec, counts)
    if (read.nextOffset !== offset || read.restarted) saveOffset(stateDir, read.nextOffset)
    offset = read.nextOffset
    if (!read.more) break
  }

  const ids = [...touched]
  if (ids.length > 0) {
    if (isIndexed('messages')) await embedNewMessages(ids)
    if (isIndexed('chats')) await embedNewChats(ids)
  }
  if (counts.messages === 0 && counts.chats === 0) {
    console.log(`[facebook] direct backend: nothing new for "${account}".`)
  } else {
    console.log(
      `[facebook] direct backend "${account}": ${counts.messages} messages in ${ids.length} chats, ` +
        `images: ${counts.imagesStored} stored, ${counts.imagesMissing} missing, ${counts.imagesFailed} failed` +
        (counts.skippedLines > 0 ? `, ${counts.skippedLines} unreadable lines skipped` : ''),
    )
  }
  return counts
}

export function createFacebookDirectAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  const stateDir = stateDirFor(account, credentials.fields)
  return {
    platform: FACEBOOK,
    account,
    async runBackfill(_db: Database.Database): Promise<void> {
      await ingestSpool(account, stateDir, true)
    },
    async syncIncremental(_db: Database.Database, _since: Date): Promise<void> {
      await ingestSpool(account, stateDir, false)
    },
    startListener(_db: Database.Database): void {
      // No-op: fbbridge listens; the daemon ingests on each poll via syncIncremental.
    },
  }
}
