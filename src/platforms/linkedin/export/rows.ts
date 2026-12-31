/**
 * Typed rows of a LinkedIn export: one `messages.csv` or `Profile.csv` at a time. Pure, no I/O.
 *
 * Attachment addresses stop here: a row only says whether there is one. `FOLDER` is not read, so messages of
 * every folder are treated alike.
 */
import { profileKey, usableName } from './names'
import { readTable, type ColumnSpec, type TableResult } from './table'

/** A message column, by the header of a current export, so that a missing one is named as the user knows it. */
export type MessageColumn =
  | 'CONVERSATION ID' | 'CONVERSATION TITLE' | 'FROM' | 'SENDER PROFILE URL' | 'TO' | 'RECIPIENT PROFILE URLS'
  | 'DATE' | 'SUBJECT' | 'CONTENT' | 'ATTACHMENTS' | 'IS MESSAGE DRAFT'

export interface ExportRow {
  /** Trimmed; '' when the cell is blank. */
  readonly conversationId: string
  /** As in the file; null when blank. */
  readonly title: string | null
  /** FROM as shown; null when blank. */
  readonly senderName: string | null
  /** Compared form (profileKey); null without an address. */
  readonly senderProfile: string | null
  /** TO as shown, never split: names can hold commas. Null when blank. */
  readonly recipientText: string | null
  /** Compared forms in the order of the file. Repeats stay: TO then holds more than one name. */
  readonly recipientProfiles: readonly string[]
  /** Unix seconds; null when unreadable. */
  readonly timestamp: number | null
  /** As in the file. */
  readonly subject: string
  /** As in the file. */
  readonly content: string
  readonly hasAttachment: boolean
  readonly draft: boolean
}

export type MessagesResult =
  | { readonly kind: 'ok'; readonly rows: readonly ExportRow[] }
  | Exclude<TableResult<MessageColumn>, { kind: 'ok' }>

const MESSAGE_SPEC: ColumnSpec<MessageColumn> = {
  names: {
    'CONVERSATION ID': ['conversation id'],
    'CONVERSATION TITLE': ['conversation title'],
    FROM: ['from'],
    'SENDER PROFILE URL': ['sender profile url'],
    TO: ['to'],
    'RECIPIENT PROFILE URLS': ['recipient profile urls', 'recipient profile url'],
    DATE: ['date'],
    SUBJECT: ['subject'],
    CONTENT: ['content'],
    ATTACHMENTS: ['attachments'],
    'IS MESSAGE DRAFT': ['is message draft'],
  },
  required: ['CONVERSATION ID', 'FROM', 'DATE', 'CONTENT'],
}

const PROFILE_SPEC: ColumnSpec<'First Name' | 'Last Name'> = {
  names: { 'First Name': ['first name'], 'Last Name': ['last name'] },
  required: ['First Name', 'Last Name'],
}

const DATE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) UTC$/

export function readMessages(data: Buffer): MessagesResult {
  const table = readTable(data, MESSAGE_SPEC)
  return table.kind === 'ok' ? { kind: 'ok', rows: table.rows.map(toRow) } : table
}

/** "First Last" of Profile.csv's first row, or the only part there is; null when unreadable or blank. */
export function readMemberName(data: Buffer): string | null {
  const table = readTable(data, PROFILE_SPEC)
  if (table.kind !== 'ok' || table.rows.length === 0) return null
  const { 'First Name': first, 'Last Name': last } = table.rows[0]
  return usableName(`${first?.trim() ?? ''} ${last?.trim() ?? ''}`)
}

function toRow(cells: Readonly<Record<MessageColumn, string | null>>): ExportRow {
  return {
    conversationId: cells['CONVERSATION ID']?.trim() ?? '',
    title: textOrNull(cells['CONVERSATION TITLE']),
    senderName: textOrNull(cells.FROM),
    senderProfile: profileKey(cells['SENDER PROFILE URL'] ?? ''),
    recipientText: textOrNull(cells.TO),
    recipientProfiles: profileKeys(cells['RECIPIENT PROFILE URLS'] ?? ''),
    timestamp: unixSeconds(cells.DATE ?? ''),
    subject: cells.SUBJECT ?? '',
    content: cells.CONTENT ?? '',
    hasAttachment: textOrNull(cells.ATTACHMENTS) !== null,
    draft: cells['IS MESSAGE DRAFT']?.toLowerCase() === 'yes',
  }
}

/** The cell as it is, or null when the column is absent or the cell is blank. */
function textOrNull(cell: string | null): string | null {
  return cell === null || cell.trim() === '' ? null : cell
}

/** Split before the addresses are decoded, so that an encoded comma does not separate. */
function profileKeys(addresses: string): string[] {
  return addresses.split(',').map(profileKey).filter((key) => key !== null)
}

/** The time of `YYYY-MM-DD HH:MM:SS UTC`, or null for any other text and for a time that does not exist. */
function unixSeconds(text: string): number | null {
  const match = DATE.exec(text)
  if (match === null) return null
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  const time = Date.UTC(year, month - 1, day, hour, minute, second)
  // Date.UTC moves 30 February to March, and the years 0 to 99 to the 1900s: writing the time back shows it.
  const written = new Date(time).toISOString().replace('T', ' ').replace('.000Z', ' UTC')
  return written === text ? time / 1000 : null
}
