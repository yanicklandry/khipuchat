/**
 * Pure Zalo mapping: ZaloClient shapes to chat and message rows. No I/O.
 */
import type { Chat, Message } from '../../db'
import type { Platform } from '../types'
import type { ZaloThread, ZaloMessage } from './client'

// ── Pure mapping (no I/O, no client import beyond types) ─────────────────────────

export function mapChat(thread: ZaloThread, account = 'default'): Chat {
  return {
    external_id: thread.threadId,
    account,
    name: thread.name,
    type: 'private',
    username: null,
    platform: 'zalo' as Platform,
  }
}

export function mapMessage(msg: ZaloMessage, chatId: number): Message {
  const isText = typeof msg.content === 'string' && msg.content.length > 0
  return {
    external_id: msg.msgId,
    chat_id: chatId,
    sender_id: msg.isSelf ? null : msg.senderId,
    sender_name: msg.isSelf ? null : msg.senderName,
    text: typeof msg.content === 'string' ? msg.content : null,
    type: isText ? 'text' : 'other',
    timestamp: Math.floor(msg.ts / 1000),
    is_sender: msg.isSelf ? 1 : 0,
    reply_to_external_id: null,
    platform: 'zalo' as Platform,
    media_file_path: null,
    media_url: null,
    media_width: null,
    media_height: null,
    ocr_text: null,
  }
}
