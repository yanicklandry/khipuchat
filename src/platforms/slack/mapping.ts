/** Maps Slack conversations and messages to archive rows. Pure. */
import type { Chat, ChatType, Message, MessageType } from '../../db'
import type { SlackConversation, SlackMessage } from './types'
import { tsToEpochSeconds } from './ts'

export function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = (h * 16777619) >>> 0
  }
  return h === 0 ? 1 : h
}

/** Direct messages => 'private', group direct messages => 'group', public and private channels => 'channel'. */
export function chatTypeFor(conv: SlackConversation): ChatType {
  if (conv.is_im) return 'private'
  if (conv.is_mpim) return 'group'
  return 'channel'
}

/** DM chats are named after the resolved counterpart, else its user ID. */
export function mapChat(conv: SlackConversation, account: string, displayName?: string | null): Chat {
  const name = conv.is_im
    ? (displayName ?? conv.user ?? conv.id)
    : (conv.name ?? displayName ?? conv.user ?? conv.id)
  return { external_id: conv.id, account, name, type: chatTypeFor(conv), username: null, platform: 'slack' }
}

/** Subtypes that carry user content; any other subtype is a system message. */
const CONTENT_SUBTYPES = new Set(['thread_broadcast', 'bot_message', 'file_share', 'me_message'])

export function messageTypeFor(msg: SlackMessage): MessageType {
  const content = msg.subtype === undefined || msg.subtype === '' || CONTENT_SUBTYPES.has(msg.subtype)
  return content && msg.text ? 'text' : 'other'
}

export function isBotMessage(msg: SlackMessage): boolean {
  return msg.subtype === 'bot_message' || (msg.bot_id !== undefined && msg.user === undefined)
}

/** Bots and integrations take their own name; people take the resolved name, else their ID. */
export function senderNameFor(msg: SlackMessage, resolvedUserName: string | null): string | null {
  if (isBotMessage(msg)) return msg.bot_profile?.name || msg.username || resolvedUserName || msg.bot_id || null
  return resolvedUserName ?? msg.user ?? null
}

export function mapMessage(msg: SlackMessage, chatId: number, senderName: string | null, selfUserId: string | null = null): Message {
  const isReply = msg.thread_ts !== undefined && msg.thread_ts !== msg.ts
  return {
    external_id: msg.ts,
    chat_id: chatId,
    sender_id: msg.user ?? msg.bot_id ?? null,
    sender_name: senderName,
    text: msg.text || null,
    type: messageTypeFor(msg),
    timestamp: tsToEpochSeconds(msg.ts),
    is_sender: selfUserId !== null && msg.user === selfUserId ? 1 : 0,
    reply_to_external_id: isReply ? msg.thread_ts! : null,
    platform: 'slack',
  }
}
