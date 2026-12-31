/**
 * Stores the plan of a LinkedIn export in the archive, through the shared helpers.
 *
 * Importing again adds nothing twice: a chat is found by its conversation id and account, a message by its id.
 * No ingest scope is opened and no sync time is written: an import is not a sync, and its messages are past ones.
 */
import { getDb, getStoredChat, insertMessage, upsertChat, type Platform } from '../../../db'
import { embedNewChats, embedNewMessages } from '../../../index-embeddings'
import { deleteChatVector, isIndexed } from '../../../vec-db'
import { decideChat } from './chat-rules'
import type { Owner } from './people'
import type { ImportPlan, PlannedConversation } from './plan'

const LINKEDIN: Platform = 'linkedin'
/** One SQL parameter per chat, and SQLite limits their number. */
const INDEX_GROUP_SIZE = 500

export interface StoreResult {
  /** Messages that were not in the archive. */
  readonly added: number
  /** Messages already there, also those that only got their sent mark now. */
  readonly present: number
}

interface StoredConversation extends StoreResult {
  readonly chatId: number
}

/**
 * Rejects at the first conversation that fails. Those before it stay stored, and the next import adds the rest.
 * Also rejects when indexing is stopped: everything is stored then, and the next import completes the index.
 */
export async function storePlan(plan: ImportPlan, account: string): Promise<StoreResult> {
  const stored = plan.conversations.map((conv) => storeConversation(conv, plan.owner, account))
  await updateIndex(stored.map(({ chatId }) => chatId))
  return {
    added: stored.reduce((sum, { added }) => sum + added, 0),
    present: stored.reduce((sum, { present }) => sum + present, 0),
  }
}

/**
 * Adds what has no vector yet, to an existing index only. Takes all chats of the plan, not only the changed ones:
 * an earlier import may have stopped after storing them.
 */
async function updateIndex(chatIds: readonly number[]): Promise<void> {
  for (let start = 0; start < chatIds.length; start += INDEX_GROUP_SIZE) {
    const group = chatIds.slice(start, start + INDEX_GROUP_SIZE)
    if (isIndexed('messages')) await embedNewMessages(group)
    if (isIndexed('chats')) await embedNewChats(group)
  }
}

/** All or nothing. Immediate, because a sync that writes between the first read and write would make it fail. */
function storeConversation(conv: PlannedConversation, owner: Owner | null, account: string): StoredConversation {
  return getDb().transaction((): StoredConversation => {
    const stored = getStoredChat(LINKEDIN, account, conv.externalId)
    const { name, type } = decideChat(conv, owner, stored)
    const chatId = upsertChat({ external_id: conv.externalId, account, name, type, username: null, platform: LINKEDIN })
    // A vector holds the name. Without one, the chat counts as not indexed.
    if (stored !== null && stored.name !== name) deleteChatVector(chatId)

    let added = 0
    for (const message of conv.messages) {
      const { outcome } = insertMessage({
        external_id: message.externalId,
        chat_id: chatId,
        sender_id: message.senderId,
        sender_name: message.senderName,
        text: message.text,
        type: message.type,
        timestamp: message.timestamp,
        is_sender: message.sent ? 1 : 0,
        reply_to_external_id: null,
        platform: LINKEDIN,
      })
      if (outcome === 'inserted') added++
    }
    return { chatId, added, present: conv.messages.length - added }
  }).immediate()
}
