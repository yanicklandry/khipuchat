/**
 * Chat name maintenance run after a capture window: count the uid-named chats
 * that capture itself named, look up the rest, and re-index every renamed chat.
 * Best effort: nothing here fails the sync. Logs carry counts and chat ids only.
 */
import { listChatsNamedByExternalId } from '../../db'
import { reembedChats } from '../../index-embeddings'
import { isIndexed } from '../../vec-db'
import {
  formatNameReport,
  resolveUidChatNames,
  type NameLookup,
  type NameResolutionOptions,
} from './names'

/**
 * Ids from `before` that are no longer uid-named. Queries the database directly
 * because uidNamedChatIds answers [] on an error, which would count every chat.
 */
function namedByCapture(account: string, before: readonly number[]): number[] {
  if (before.length === 0) return []
  try {
    const still = new Set(listChatsNamedByExternalId('zalo', account, 'private').map((c) => c.id))
    return before.filter((id) => !still.has(id))
  } catch {
    console.error('[zalo] Could not check which chats capture named.')
    return []
  }
}

/** Rebuilds the chat vectors of renamed chats; a failure keeps the new name. */
async function updateChatIndex(chatIds: readonly number[]): Promise<void> {
  if (chatIds.length === 0) return
  let failed = chatIds
  try {
    if (!isIndexed('chats')) return
    failed = (await reembedChats(chatIds)).failed
  } catch {
    // The index could not be used at all: every given chat is reported below.
  }
  for (const chatId of failed) console.error(`[zalo] Search index update failed for chat ${chatId}`)
}

/**
 * `before` holds the uid-named chat ids noted before capture wrote any chat;
 * `renamed` the chats whose stored name capture replaced, uid or not.
 * Returns the report line for the sync log, or null when there is none. Never throws.
 */
export async function runNameStep(
  lookup: NameLookup,
  account: string,
  before: readonly number[],
  options?: NameResolutionOptions,
  renamed: ReadonlySet<number> = new Set(),
): Promise<string | null> {
  try {
    const captured = namedByCapture(account, before)
    const report = await resolveUidChatNames(lookup, account, options)
    await updateChatIndex([...new Set([...renamed, ...captured, ...report.renamed.map((r) => r.chatId)])])
    return formatNameReport(report, captured.length)
  } catch {
    console.error('[zalo] Chat name step failed; the sync continues.')
    return null
  }
}
