/**
 * Name rules for Zalo direct-message chats: what counts as a real name and which
 * name a chat row receives.
 */
import { getChatName } from '../../db'
import type { ZaloUserProfile } from './user-info'

/** A real name is non-blank after trimming and is not the contact's own uid. */
export function isRealName(value: string | null | undefined, uid: string): value is string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed !== '' && trimmed !== uid
}

/** The display name if real, else the Zalo profile name if real, trimmed. */
export function pickProfileName({ uid, displayName, zaloName }: ZaloUserProfile): string | null {
  if (isRealName(displayName, uid)) return displayName.trim()
  if (isRealName(zaloName, uid)) return zaloName.trim()
  return null
}

/**
 * Name to write on a live chat row: a real candidate, else the stored real name,
 * else the uid as placeholder. Pass a null candidate for outgoing messages, so
 * the logged-in user's name never names the contact's chat.
 */
export function chooseChatName(account: string, uid: string, candidate: string | null): string {
  if (isRealName(candidate, uid)) return candidate.trim()
  const stored = getChatName('zalo', account, uid)
  return isRealName(stored, uid) ? stored : uid
}
