/**
 * What an import of a LinkedIn export will store: its conversations, with the messages of all files. Pure, no I/O.
 */
import { findOwner } from './owner'
import { indexProfiles, participantsOf, type Owner, type Participant, type ProfileIndex } from './people'
import { planMessages, type PlanCounts, type PlannedMessage, type UnmarkedMessage } from './plan-messages'
import type { ExportRow } from './rows'

export interface PlannedConversation {
  /** LinkedIn's conversation id, compared as it is: letter case counts. */
  readonly externalId: string
  /** Newest title that is not blank, trimmed. */
  readonly title: string | null
  readonly participants: readonly Participant[]
  /** Recipient text of the newest row the owner sent, trimmed; null when that is blank or the owner is unknown. */
  readonly ownerRecipientText: string | null
  /** Oldest first, never empty. */
  readonly messages: readonly PlannedMessage[]
}

export interface ImportPlan {
  readonly owner: Owner | null
  /** The one with the oldest message first. */
  readonly conversations: readonly PlannedConversation[]
  readonly counts: PlanCounts
}

export type PlanResult =
  | { readonly ok: true; readonly plan: ImportPlan }
  /** The given address is of nobody in the input, and there is a message to import. */
  | { readonly ok: false; readonly reason: 'me-not-found' }

/** Takes the rows of each file in path order, and the member name and the given address as `findOwner` does. */
export function buildPlan(
  files: readonly (readonly ExportRow[])[], memberName: string | null, me: string | null,
): PlanResult {
  const rows = files.flat()
  const { messages, counts } = planMessages(files)
  const profiles = indexProfiles(rows)
  const found = findOwner(profiles, memberName, me)
  if (found.kind === 'me-not-found' && messages.length > 0) return { ok: false, reason: 'me-not-found' }

  const owner = found.kind === 'known' ? found.owner : null
  const rowsById = groupById(rows.filter((row) => row.conversationId !== ''))
  // A conversation without a message is only in `rowsById`: it is counted, but not planned.
  const conversations = [...groupById(messages)].map(([id, unmarked]) =>
    planConversation(id, rowsById.get(id) ?? [], unmarked, profiles, owner))
  return { ok: true, plan: { owner, conversations, counts: { conversations: rowsById.size, ...counts } } }
}

/** Takes the rows and the messages of this conversation only, and the index of the whole input. */
function planConversation(
  externalId: string, rows: readonly ExportRow[], messages: readonly UnmarkedMessage[], profiles: ProfileIndex,
  owner: Owner | null,
): PlannedConversation {
  // As for the participants, a row skipped for its date or for being empty counts here, a draft does not.
  const evidence = rows.filter((row) => !row.draft)
  const titled = evidence.filter((row) => trimmed(row.title) !== null)
  const own = evidence.filter((row) => owner !== null && row.senderProfile === owner.profile)
  return {
    externalId,
    title: trimmed(newest(titled)?.title),
    participants: participantsOf(rows, profiles, owner),
    ownerRecipientText: trimmed(newest(own)?.recipientText),
    messages: messages.map(({ message, senders }) => ({ ...message, sent: sentBy(owner, senders) })),
  }
}

/** Only without any doubt, because a stored sent mark is never removed. */
function sentBy(owner: Owner | null, senders: UnmarkedMessage['senders']): boolean {
  return owner !== null && senders.size === 1 && senders.has(owner.profile)
}

/** The groups in order of first appearance, each in the order of the input. */
function groupById<T extends { readonly conversationId: string }>(items: readonly T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const group = groups.get(item.conversationId)
    if (group === undefined) groups.set(item.conversationId, [item])
    else group.push(item)
  }
  return groups
}

/** The first of the input when times are equal; an unreadable date is older than any readable one. */
function newest(rows: readonly ExportRow[]): ExportRow | undefined {
  const timeOf = (row: ExportRow): number => row.timestamp ?? -Infinity
  let found: ExportRow | undefined
  for (const row of rows) if (found === undefined || timeOf(row) > timeOf(found)) found = row
  return found
}

function trimmed(text: string | null | undefined): string | null {
  return text?.trim() || null
}
