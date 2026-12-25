/**
 * Stores one signal-cli envelope: chat, message, and the image attachments still
 * to process. The one write path shared by the live drain (cli-sync.ts) and the
 * daemon log importer (log-import/), so both give a message the same identity
 * and a message seen by both is stored once.
 */

import { getChatName, insertMessage, upsertChat, type Platform } from '../../db'
import type { InsertResult } from '../../event-types'
import { extractEnvelope, type SignalEnvelope } from './cli-types'
import { mapEnvelope, resolveChat, type ContactNameLookup, type GroupNameLookup } from './cli-mapping'
import type { CliImageItem } from './cli-image-sync'

const SIGNAL: Platform = 'signal'

export interface ChatNames {
  groupName: GroupNameLookup
  contactName: ContactNameLookup
}

export type StoreOutcome =
  | { kind: 'stored'; chatId: number; outcome: InsertResult['outcome']; images: CliImageItem[] }
  /** Receipts, typing, reactions, edits: nothing the archive keeps. */
  | { kind: 'no-content' }
  /** A message whose sender or destination signal-cli did not name. */
  | { kind: 'no-chat' }

/** Throws when the archive refuses the write; the caller then still holds the envelope. */
export function storeEnvelope(env: SignalEnvelope, account: string, names: ChatNames): StoreOutcome {
  // First: a receipt or a typing notice must not create or rename a chat.
  const mapped = mapEnvelope(env, 0)
  if (!mapped) return { kind: 'no-content' }
  const chat = resolveChat(env, names.groupName, names.contactName)
  if (!chat) return { kind: 'no-chat' }
  // A bare id never replaces the name the archive already has.
  const unnamed = chat.name === chat.external_id || `group.${chat.name}` === chat.external_id
  const name = (unnamed && getChatName(SIGNAL, account, chat.external_id)) || chat.name
  const chatId = upsertChat({ ...chat, name, account, username: null, platform: SIGNAL })
  const { outcome } = insertMessage({ ...mapped.message, chat_id: chatId })
  const images = mapped.imageAttachments.map((attachment) => ({ externalId: mapped.message.external_id, attachment }))
  return { kind: 'stored', chatId, outcome, images }
}

export interface StoredItems {
  messages: number
  noChat: number
  /** Every chat that got a message, with its images still to process. */
  imagesByChat: Map<number, CliImageItem[]>
  /** Items that could not be read or stored, unchanged. */
  kept: unknown[]
  /** Why the first of them could not. */
  reason: string | null
}

export const nothingStored = (): StoredItems => ({ messages: 0, noChat: 0, imagesByChat: new Map(), kept: [], reason: null })

/** Stores raw `receive` items in order and adds to `result`. One that fails never stops the others: it goes to `kept`. */
export function storeItems(items: readonly unknown[], account: string, names: ChatNames, result: StoredItems): void {
  for (const item of items) {
    try {
      const env = extractEnvelope(item)
      if (!env) throw new Error('signal-cli sent an item khipuchat cannot read')
      const stored = storeEnvelope(env, account, names)
      if (stored.kind === 'no-chat') result.noChat++
      if (stored.kind !== 'stored') continue
      result.messages++
      const images = result.imagesByChat.get(stored.chatId) ?? []
      images.push(...stored.images)
      result.imagesByChat.set(stored.chatId, images)
    } catch (err) {
      result.kept.push(item)
      result.reason ??= err instanceof Error ? err.message : String(err)
    }
  }
}
