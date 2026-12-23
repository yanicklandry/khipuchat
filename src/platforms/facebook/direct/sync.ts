/**
 * The direct Facebook backend's PlatformAdapter (FACEBOOK_BACKEND=direct).
 *
 * It never contacts Facebook. fbbridge (tools/fbbridge) holds the Messenger
 * session and appends records to segment files under <stateDir>/spool/ (a
 * legacy <stateDir>/spool.ndjson is read first); each sync reads the lines
 * added since the saved position, writes them through the shared helpers,
 * saves the new position only after the archive writes succeed, and then
 * deletes the segments it has moved past. `runBackfill` (khipu sync --force)
 * re-reads every segment still on disk; dedup on (chat, external_id) keeps
 * that idempotent.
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
import { listSegments, loadPosition, pruneSegments, readSegments, savePosition, strayLegacy, type SpoolImage, type SpoolPosition } from './spool'
import { exportImportState, isImportedMessage, linkExportedChat, linkedChat, importedInstead } from '../live-links'
import { mergeThread, toChat, toMessage, type ChatInfo } from './mapping'

const FACEBOOK: Platform = 'facebook'

export interface IngestCounts {
  chats: number
  messages: number
  /** Messages the export import already stored. */
  alreadyImported: number
  skippedLines: number
  imagesStored: number
  imagesMissing: number
  imagesFailed: number
}

interface StoredChat { name: string; type: 'private' | 'group' }

/** The archive id of a chat already stored, or null. */
function storedChatId(account: string, threadId: string): number | null {
  const row = getDb()
    .prepare('SELECT id FROM chats WHERE platform = ? AND account = ? AND external_id = ?')
    .get(FACEBOOK, account, threadId) as { id: number } | undefined
  return row?.id ?? null
}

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

/** The images of one message: from its message record, or from a later media record. */
interface ImageItem { message_id: string; images?: SpoolImage[] }

async function storeImages(stateDir: string, chatId: number, rec: ImageItem, counts: IngestCounts): Promise<void> {
  const img = rec.images?.[0]
  if (!img) return
  try {
    const dbId = getMessageIdByExternalId(chatId, rec.message_id)
    if (dbId === null) {
      counts.imagesMissing++ // a media record whose message the archive does not hold
      return
    }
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
  const counts: IngestCounts = { chats: 0, messages: 0, alreadyImported: 0, skippedLines: 0, imagesStored: 0, imagesMissing: 0, imagesFailed: 0 }
  const files = stateFiles(stateDir)
  if (listSegments(stateDir).length === 0) {
    if (!fs.existsSync(files.cookies)) {
      console.log(`[facebook] direct backend: account "${account}" is not signed in. Run: khipu facebook login --account ${account} --cookies <file>`)
    } else {
      console.log(`[facebook] direct backend: nothing recorded yet for "${account}". Is fbbridge running? (khipu facebook status)`)
    }
    return counts
  }
  const importing = exportImportState(account)
  if (importing === 'running') {
    console.log(`[facebook] direct backend: an export import is running for "${account}"; new messages wait for the next sync.`)
    return counts
  }
  if (importing === 'interrupted') {
    console.warn(`[facebook] direct backend: the last export import for "${account}" did not finish. Run khipu import facebook-export again: until then new one-to-one chats are not joined to imported ones.`)
  }
  const status = readBridgeStatus(stateDir)
  if (status && needsOwner(status.state)) {
    console.warn(`[facebook] direct backend: fbbridge stopped for "${account}" (${status.state}). Sign in to facebook.com in a browser, then run: khipu facebook login --account ${account} --cookies <file>`)
  }

  const contacts = readContacts(stateDir)
  const threads = new Map<string, ChatInfo>()
  const chatIds = new Map<string, number>()
  const touched = new Set<number>()
  let pos: SpoolPosition = fromStart ? { segment: 0, offset: 0 } : loadPosition(stateDir)
  if (strayLegacy(stateDir, pos)) {
    console.warn(
      `[facebook] direct backend: ${files.spool} is behind the read position, so it is not read. An older fbbridge may be running: ` +
        `rebuild it (tools/fbbridge/build.sh) and restart it, then run khipu sync --force to read that file.`,
    )
  }

  // Facebook uses another id for a 1:1 chat in its exports: continue that chat when it is certain.
  const externalIdFor = (threadId: string): string =>
    linkedChat(account, threadId) ??
    (storedChatId(account, threadId) !== null ? null : linkExportedChat(account, threadId, contacts)) ??
    threadId

  const chatIdFor = (threadId: string, hint?: 'private' | 'group'): number => {
    const known = chatIds.get(threadId)
    if (known !== undefined) return known
    const externalId = externalIdFor(threadId)
    const stored = storedChat(account, externalId)
    const info = threads.get(threadId) ?? { type: hint ?? stored?.type ?? 'private', name: null }
    const id = upsertChat({ ...toChat(threadId, account, info, stored?.name ?? null, contacts.get(threadId)), external_id: externalId })
    chatIds.set(threadId, id)
    counts.chats++
    return id
  }

  for (;;) {
    const read = readSegments(stateDir, pos)
    counts.skippedLines += read.skipped
    const withImages: Array<{ chatId: number; rec: ImageItem }> = []
    const importStarted = getDb().transaction(() => {
      if (exportImportState(account) === 'running') return true // read this batch again after the import
      for (const rec of read.records) {
        if (rec.kind === 'contact') {
          contacts.set(rec.contact_id, rec.name)
        } else if (rec.kind === 'thread') {
          threads.set(rec.thread_id, mergeThread(threads.get(rec.thread_id), rec))
          chatIds.delete(rec.thread_id) // re-upsert with the newer name/type
          chatIdFor(rec.thread_id)
        } else if (rec.kind === 'media') {
          // Images fbbridge downloaded after writing their message (always earlier in the spool).
          const chatId = chatIds.get(rec.thread_id) ?? storedChatId(account, linkedChat(account, rec.thread_id) ?? rec.thread_id)
          if (chatId !== null && importedInstead(account, rec.thread_id, chatId, rec.message_id) !== null) continue // the import stored its photos
          if (chatId === null) counts.imagesMissing++
          else {
            withImages.push({ chatId, rec })
            touched.add(chatId) // an image-only message gets embedded once its OCR text is in
          }
        } else {
          const chatId = chatIdFor(rec.thread_id, rec.thread_type)
          const row = toMessage(rec, chatId, rec.sender_id ? contacts.get(rec.sender_id) : null)
          if (isImportedMessage(account, rec.thread_id, row)) {
            counts.alreadyImported++
            continue
          }
          if (row.reply_to_external_id) row.reply_to_external_id = importedInstead(account, rec.thread_id, chatId, row.reply_to_external_id) ?? row.reply_to_external_id
          insertMessage(row)
          counts.messages++
          touched.add(chatId)
          if (rec.images) withImages.push({ chatId, rec })
        }
      }
      return false
    })()
    if (importStarted) break
    for (const { chatId, rec } of withImages) await storeImages(stateDir, chatId, rec, counts)
    if (read.next.segment !== pos.segment || read.next.offset !== pos.offset || read.restarted) savePosition(stateDir, read.next)
    pos = read.next
    // Only after the position is saved: a crash before this line re-reads, never skips.
    pruneSegments(stateDir, pos, read.completed?.segment === 0 ? read.completed.size : undefined)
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
        (counts.alreadyImported > 0 ? `, ${counts.alreadyImported} already imported from the export` : '') +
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
