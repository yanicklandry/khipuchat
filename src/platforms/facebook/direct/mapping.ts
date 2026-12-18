/**
 * Pure spool record => archive row mapping for the direct Facebook backend.
 * No I/O. Emits the same field set as the Beeper adapter, under 'facebook'.
 */

import type { Chat, Message, Platform } from '../../../db'
import type { MessageRecord, ThreadRecord } from './spool'

const FACEBOOK: Platform = 'facebook'

/** A real name is non-blank and is not just the id. */
export function isRealName(name: string | null | undefined, id: string): name is string {
  const t = typeof name === 'string' ? name.trim() : ''
  return t !== '' && t !== id
}

/**
 * Name to write on a chat row. upsertChat overwrites the name, so a bare id
 * must never replace a stored real name: a real candidate wins, then the
 * stored real name, then (for a 1:1 chat) the contact's name, then the id.
 */
export function chooseChatName(
  threadId: string,
  candidate: string | null | undefined,
  stored: string | null,
  contactName: string | null | undefined,
): string {
  if (isRealName(candidate, threadId)) return candidate.trim()
  if (isRealName(stored, threadId)) return stored
  if (isRealName(contactName, threadId)) return contactName.trim()
  return threadId
}

export interface ChatInfo {
  type: 'private' | 'group'
  /** Best name the spool gave so far (thread record or 1:1 contact). */
  name: string | null
}

/** Merge what a thread record says into what is known about a thread. */
export function mergeThread(known: ChatInfo | undefined, rec: ThreadRecord): ChatInfo {
  return {
    type: rec.thread_type ?? known?.type ?? 'private',
    name: isRealName(rec.name, rec.thread_id) ? rec.name.trim() : known?.name ?? null,
  }
}

export function toChat(threadId: string, account: string, info: ChatInfo, stored: string | null, contactName: string | null | undefined): Chat {
  return {
    external_id: threadId,
    account,
    name: chooseChatName(threadId, info.name, stored, info.type === 'private' ? contactName : null),
    type: info.type,
    username: null,
    platform: FACEBOOK,
  }
}

export function toMessage(rec: MessageRecord, chatId: number, contactName: string | null | undefined): Message {
  const hasImage = (rec.images?.length ?? 0) > 0 || (rec.images_pending ?? 0) > 0
  const text = rec.text && rec.text.length > 0 ? rec.text : null
  const senderName = rec.sender_name ?? (isRealName(contactName, rec.sender_id ?? '') ? contactName : null)
  return {
    external_id: rec.message_id,
    chat_id: chatId,
    sender_id: rec.sender_id ?? null,
    sender_name: senderName ?? null,
    text,
    type: hasImage ? 'image' : text ? 'text' : 'other',
    timestamp: Math.floor(rec.timestamp_ms / 1000),
    is_sender: rec.is_from_me ? 1 : 0,
    reply_to_external_id: rec.reply_to ?? null,
    platform: FACEBOOK,
    media_file_path: null,
    media_url: null,
    media_width: null,
    media_height: null,
    ocr_text: null,
  }
}
