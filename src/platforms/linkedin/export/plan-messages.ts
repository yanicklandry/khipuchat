/**
 * The message part of the import plan: which rows are messages, their permanent ids and their text. Pure, no I/O.
 */
import { createHash } from 'node:crypto'
import { contentToText } from './html-text'
import type { ExportRow } from './rows'

export interface PlannedMessage {
  readonly externalId: string
  readonly senderId: string | null
  readonly senderName: string | null
  readonly text: string | null
  readonly type: 'text' | 'other'
  readonly timestamp: number
  readonly sent: boolean
}

export interface PlanCounts {
  readonly conversations: number
  readonly drafts: number
  readonly badDates: number
  readonly empty: number
  readonly noConversation: number
}

/** A planned message before the owner is known, with what decides its sent mark. */
export interface UnmarkedMessage {
  readonly conversationId: string
  readonly message: Omit<PlannedMessage, 'sent'>
  /**
   * Sender address, or null without one, of every message row in all files with the same conversation, time,
   * subject and content. The owner sent the message only when the owner's address is the only one here.
   */
  readonly senders: ReadonlySet<string | null>
}

export interface MessagePlan {
  /** Of all conversations together, oldest first. */
  readonly messages: readonly UnmarkedMessage[]
  readonly counts: Omit<PlanCounts, 'conversations'>
}

/**
 * Takes the rows of each file, in path order. A message in several files is planned once, with the sender and text
 * of the first file. Of equal times, the first of the input is the newest, as for the participants.
 */
export function planMessages(files: readonly (readonly ExportRow[])[]): MessagePlan {
  const counts = { drafts: 0, badDates: 0, empty: 0, noConversation: 0 }
  const planned = new Map<string, UnmarkedMessage>()
  // Identical rows share the id of their first copy, which is their key here.
  const sendersOf = new Map<string, Set<string | null>>()

  for (const rows of files) {
    const copies = new Map<string, number>()
    for (const row of rows) {
      const { conversationId, timestamp, subject, content, senderProfile, senderName } = row
      if (row.draft) { counts.drafts++; continue }
      if (conversationId === '') { counts.noConversation++; continue }
      if (timestamp === null) { counts.badDates++; continue }
      const text = messageText(subject, content)
      if (text === null && !row.hasAttachment) { counts.empty++; continue }

      const firstId = messageId(conversationId, timestamp, subject, content, 0)
      const senders = sendersOf.get(firstId) ?? new Set()
      sendersOf.set(firstId, senders.add(senderProfile))
      const repeat = copies.get(firstId) ?? 0
      copies.set(firstId, repeat + 1)

      const externalId = repeat === 0 ? firstId : messageId(conversationId, timestamp, subject, content, repeat)
      if (planned.has(externalId)) continue
      const type = text === null ? 'other' : 'text'
      const message = { externalId, senderId: senderProfile, senderName, text, type, timestamp } as const
      planned.set(externalId, { conversationId, message, senders })
    }
  }
  // The sort is stable, so the reverse of the input puts the later of two rows with the same time first.
  const messages = [...planned.values()].reverse().sort((a, b) => a.message.timestamp - b.message.timestamp)
  return { messages, counts }
}

/**
 * The stored id of a message. Permanent: after any change here, a new import would store every message again.
 * JSON keeps the parts apart, so different messages never hash the same bytes. The sender is left out, because a
 * contact can change name and address. Takes the subject and content of the file, before any conversion.
 */
export function messageId(
  conversationId: string, timestamp: number, subject: string, content: string, repeat: number,
): string {
  const input = JSON.stringify([conversationId, timestamp, lf(subject), lf(content), repeat])
  return `export:${createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 32)}`
}

/** The subject on its own line above the text; null when both are blank. Text that is not HTML stays as it is. */
function messageText(subject: string, content: string): string | null {
  const parts = [subject.trim(), contentToText(content)].filter((part) => part.trim() !== '')
  return parts.length === 0 ? null : parts.join('\n')
}

const lf = (text: string): string => text.replace(/\r\n/g, '\n')
