/**
 * Who is in a LinkedIn export: every profile of the input, and the participants of one conversation. Pure, no I/O.
 *
 * Evidence is every row with a conversation id that is not a draft: a row without a readable date or without any
 * text is never stored as a message, but still shows who takes part. A recipient text is never split into names,
 * because names can hold commas.
 */
import { CLOSED_ACCOUNT, nameKey, usableName } from './names'
import type { ExportRow } from './rows'

/** The member whose export it is: the profile key, and the name keys that profile is known by. */
export interface Owner {
  readonly profile: string
  readonly names: ReadonlySet<string>
}

export interface Participant {
  /** Profile key, or null for a name without an address and for closed accounts. */
  readonly profile: string | null
  /** Name to show, or null when the participant has no usable name. */
  readonly name: string | null
  readonly wrote: boolean
}

export interface ProfileInfo {
  /** Name keys seen for this address. */
  readonly names: ReadonlySet<string>
  readonly displayName: string | null
  readonly conversations: ReadonlySet<string>
  /** Whether this address is among the recipients of any row. */
  readonly received: boolean
}

export type ProfileIndex = ReadonlyMap<string, ProfileInfo>

/** What is known of one profile while the rows are read. */
interface Evidence {
  readonly names: Set<string>
  readonly conversations: Set<string>
  received: boolean
  /** Newest row it sent. */
  own?: ExportRow
  /** Newest row whose recipient text is its name. */
  addressed?: ExportRow
}

/** "LinkedIn Member" as a whole part between commas, in the name key of a text with a comma at both ends. */
const LISTED_CLOSED_ACCOUNT = new RegExp(`, ?${nameKey(CLOSED_ACCOUNT)} ?,`)

/** Every profile address in the input, as sender or recipient. Takes the rows of all files, in path order. */
export function indexProfiles(rows: readonly ExportRow[]): ProfileIndex {
  const found = new Map<string, Evidence>()
  const see = (profile: string, row: ExportRow): Evidence => {
    const evidence = found.get(profile) ?? { names: new Set(), conversations: new Set(), received: false }
    found.set(profile, evidence)
    evidence.conversations.add(row.conversationId)
    return evidence
  }
  for (const row of rows.filter(isEvidence)) {
    if (row.senderProfile !== null) {
      const sender = see(row.senderProfile, row)
      addName(sender.names, row.senderName)
      sender.own = newer(sender.own, row)
    }
    for (const profile of row.recipientProfiles) {
      const recipient = see(profile, row)
      recipient.received = true
      if (!namesOneRecipient(row)) continue
      addName(recipient.names, row.recipientText)
      recipient.addressed = newer(recipient.addressed, row)
    }
  }
  return new Map([...found].map(([profile, { names, conversations, received, own, addressed }]) => [profile, {
    names,
    displayName: usableName(own?.senderName ?? null) ?? usableName(addressed?.recipientText ?? null),
    conversations,
    received,
  }]))
}

/**
 * Everyone in one conversation, the owner included when present, in order of first appearance: oldest row first,
 * sender before recipients. Takes the rows of that conversation in input order, and the index of the whole input.
 */
export function participantsOf(
  rows: readonly ExportRow[], profiles: ProfileIndex, owner: Owner | null,
): readonly Participant[] {
  // The sort is stable: of equal times, the first of the input is the newest here and so the last of the reverse.
  const newestFirst = rows.filter(isEvidence).sort(byNewest)
  const oldestFirst = [...newestFirst].reverse()
  const taken = new Set(owner?.names)
  for (const { senderProfile, recipientProfiles } of oldestFirst) {
    for (const profile of [senderProfile, ...recipientProfiles]) {
      if (profile !== null) profiles.get(profile)?.names.forEach((name) => taken.add(name))
    }
  }

  const participants = listParticipants(oldestFirst, profiles, taken, null)
  if (participants.length >= 2) return participants
  const newest = newestFirst.find((row) => row.recipientProfiles.length === 0)
  const lastResort = newest === undefined ? null : recipientKey(newest)
  return lastResort === null ? participants : listParticipants(oldestFirst, profiles, taken, lastResort)
}

/**
 * The profiles, and the senders without an address whose name is not `taken` by the owner or by a profile here.
 * With a `lastResort` key, the recipient text with that key is a participant too.
 */
function listParticipants(
  oldestFirst: readonly ExportRow[], profiles: ProfileIndex, taken: ReadonlySet<string>, lastResort: string | null,
): Participant[] {
  // A later row replaces the participant but not its place, so the place is the oldest and the name the newest.
  const found = new Map<string, Participant>()
  const addUnaddressed = (text: string | null, wrote: boolean): void => {
    const key = unaddressedKey(text)
    const id = `name:${key}`
    if (taken.has(key) || (!wrote && found.get(id)?.wrote)) return
    found.set(id, { profile: null, name: usableName(text), wrote })
  }
  for (const row of oldestFirst) {
    const { senderProfile, senderName, recipientProfiles, recipientText } = row
    if (senderProfile === null) addUnaddressed(senderName, true)
    else {
      const name = usableName(senderName) ?? displayName(profiles, senderProfile)
      found.set(`profile:${senderProfile}`, { profile: senderProfile, name, wrote: true })
    }
    for (const profile of recipientProfiles) {
      const id = `profile:${profile}`
      if (!found.has(id)) found.set(id, { profile, name: displayName(profiles, profile), wrote: false })
    }
    if (lastResort !== null && recipientKey(row) === lastResort) addUnaddressed(recipientText, false)
  }
  return [...found.values()]
}

const displayName = (profiles: ProfileIndex, profile: string): string | null =>
  profiles.get(profile)?.displayName ?? null

/** Name key of somebody without an address; '' for every closed account, which makes them one. */
function unaddressedKey(text: string | null): string {
  return nameKey(usableName(text) ?? '')
}

/**
 * Key of the recipient text of a row without a recipient address, else null. A blank text gives null too: unlike a
 * blank sender, it does not show that anybody is there.
 */
function recipientKey({ recipientProfiles, recipientText }: ExportRow): string | null {
  const blank = recipientText === null || recipientText.trim() === ''
  return blank || recipientProfiles.length > 0 ? null : unaddressedKey(recipientText)
}

const isEvidence = (row: ExportRow): boolean => row.conversationId !== '' && !row.draft

/** An unreadable date is older than any readable one. */
const timeOf = (row: ExportRow): number => row.timestamp ?? -Infinity

/** The newer of two rows, given in input order: the first one when their times are equal. */
function newer(first: ExportRow | undefined, second: ExportRow): ExportRow {
  return first === undefined || timeOf(second) > timeOf(first) ? second : first
}

function byNewest(a: ExportRow, b: ExportRow): number {
  // Not a subtraction: that gives NaN for two unreadable dates.
  if (timeOf(a) === timeOf(b)) return 0
  return timeOf(a) > timeOf(b) ? -1 : 1
}

/** Whether the whole recipient text is the name of one profile: a closed account has a name but no address. */
function namesOneRecipient({ recipientProfiles, recipientText }: ExportRow): boolean {
  return recipientProfiles.length === 1 && !listsClosedAccount(recipientText ?? '')
}

/** Whether a recipient text of several names holds a closed account. */
export function listsClosedAccount(text: string): boolean {
  return text.includes(',') && LISTED_CLOSED_ACCOUNT.test(`,${nameKey(text)},`)
}

function addName(names: Set<string>, text: string | null): void {
  const name = usableName(text)
  if (name !== null) names.add(nameKey(name))
}
