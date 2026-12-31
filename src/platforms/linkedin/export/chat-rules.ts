/**
 * Type and name of the chat of a LinkedIn conversation. Pure, no I/O.
 *
 * Names can hold commas, so neither a recipient text nor a stored name is ever split. An identifier is never a
 * candidate for the name.
 */
import type { ChatType } from '../../../db'
import { CLOSED_ACCOUNT, nameKey, usableName } from './names'
import { listsClosedAccount, type Owner, type Participant } from './people'
import type { PlannedConversation } from './plan'

/** The chat of this conversation as it is in the archive. */
export interface StoredChat {
  readonly id: number
  readonly name: string
  readonly type: ChatType
}

export interface ChatDecision {
  readonly name: string
  readonly type: ChatType
}

/** Takes null for an owner that is unknown, and for a chat that is not stored yet. */
export function decideChat(conv: PlannedConversation, owner: Owner | null, stored: StoredChat | null): ChatDecision {
  if (owner === null) {
    // Without the owner the decision is a guess, which never replaces what is stored.
    if (stored !== null) return { name: stored.name, type: stored.type }
    const { participants } = conv
    return { name: conv.title ?? joinedNames(participants), type: typeFor(participants.length - 1) }
  }
  const others = conv.participants.filter(({ profile }) => profile !== owner.profile)
  return {
    name: conv.title ?? nameFromOthers(conv.ownerRecipientText, others, owner, stored),
    type: stored?.type === 'group' ? 'group' : typeFor(others.length),
  }
}

const typeFor = (others: number): ChatType => (others > 1 ? 'group' : 'private')

/** Name of a conversation without a title. No others at all counts like an other without a name. */
function nameFromOthers(
  ownerRecipientText: string | null, others: readonly Participant[], owner: Owner, stored: StoredChat | null,
): string {
  const keepStored = stored !== null && usableName(stored.name) !== null && !listsOwner(stored.name, owner)
  const storedName = keepStored ? stored.name : null
  const recipients = usableName(ownerRecipientText)
  if (recipients !== null && !others.some(({ wrote }) => wrote)) {
    // Somebody closed their account: the stored name may still have theirs, unless it lists a closed account too.
    const better = listsClosedAccount(recipients) && storedName !== null && !listsClosedAccount(storedName)
    return better ? storedName : recipients
  }

  // A closed account that never wrote is only in the recipient text, not among the others.
  const allNamed = others.length > 0 && others.every(({ name }) => name !== null) && !listsClosedAccount(recipients ?? '')
  return allNamed ? joinedNames(others) : storedName ?? joinedNames(others)
}

/** The known names, in the order of the participants. */
function joinedNames(participants: readonly Participant[]): string {
  return participants.flatMap(({ name }) => name ?? []).join(', ') || CLOSED_ACCOUNT
}

/** Whether a name of the owner is the whole stored name, or a whole part of it between separators. */
function listsOwner(storedName: string, { names }: Owner): boolean {
  const listed = `, ${nameKey(storedName)}, `
  return [...names].some((name) => listed.includes(`, ${name}, `))
}
