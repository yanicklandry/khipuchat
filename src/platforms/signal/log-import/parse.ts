/**
 * Turns one log entry into the envelope the JSON-RPC interface would have given
 * for the same message, so that cli-mapping.ts maps both the same way.
 */

import type { SignalEnvelope } from '../cli-types'
import { dataMessage, EMPTY_DATA, parseContact, text, type DataDraft } from './data-message'
import { line, matchAll, optional, seq, type Step } from './matcher'
import type { LogEntry } from './segments'

export type Contact = { id: string; name: string | null }

export interface LogMessage {
  /** The sender as printed; null when signal-cli printed `unknown source`. */
  from: Contact | null
  self: string
  /** Null for a received message; the destination of one sent from another device (null for a group). */
  sent: { to: Contact | null } | null
  envelopeTimestamp: number
  data: DataDraft
}

/** `edit` holds new text for an older message, which the live path does not keep either. */
export type ParsedEntry =
  | { kind: 'message'; message: LogMessage }
  | { kind: 'edit' | 'other' | 'undecryptable' | 'unreadable' }

/** First lines of the entries that carry no message: receipts, typing, calls, stories, other sync messages. */
const OTHER = /^(?:Received a (?:call|receipt|typing) message| {2}Story: with replies: (?:true|false))$/
const OTHER_SYNC =
  /^(?:Received (?:complete|partial) sync contacts:|Received sync groups\.|Received sync (?:read|viewed) messages list|Received sync message with (?:block list|view once open message:)|Received message request response:)$/
const EXCEPTION = /^(?:Exception: |The user’s key is untrusted, )/

const END: Step<DataDraft> = line(/^$/)
const RECEIVED = seq(dataMessage(''), END)

interface SentDraft extends DataDraft { to: string }
const SENT_HEAD = seq<SentDraft>(
  text('  To: ', (d, to) => ({ ...d, to })),
  line(/^ {2}Timestamp: \d+ \(.+\)$/),
  optional(line(/^ {2}Expiration started at: \d+ \(.+\)$/)),
)
const SENT_DATA = seq(dataMessage('  '), END)

function parseSent(entry: LogEntry, lines: readonly string[]): ParsedEntry {
  const [head] = SENT_HEAD(lines, 0, { ...EMPTY_DATA, to: '' })
  if (!head) return { kind: 'unreadable' }
  const rest = lines.slice(head.next)
  // An edit of an own message is printed without its new text; a story has its own heading.
  if (rest.length === 1 && rest[0] === '') return { kind: 'edit' }
  if (/^ {2}Story: with replies: /.test(rest[0] ?? '')) return { kind: 'other' }
  const data = matchAll(SENT_DATA, rest, EMPTY_DATA)
  if (!data) return { kind: 'unreadable' }
  if (data.groupId !== null) return message(entry, data, { to: null })
  // As in the JSON, which then has no destination: the caller counts it as a message without a chat.
  if (head.draft.to === '<unknown>') return message(entry, data, { to: null })
  const to = parseContact(head.draft.to)
  // Several destinations without a group: signal-cli gives no single chat for it.
  if (!to || /” \S+, “/s.test(head.draft.to)) return { kind: 'unreadable' }
  return message(entry, data, { to })
}

function message(entry: LogEntry, data: DataDraft, sent: LogMessage['sent']): ParsedEntry {
  const from = entry.from === 'unknown source' ? null : parseContact(entry.from)
  if (from === null && entry.from !== 'unknown source') return { kind: 'unreadable' }
  return { kind: 'message', message: { from, self: entry.self, sent, envelopeTimestamp: entry.timestamp, data } }
}

/**
 * A line that looks like the program's own may be one the sender pasted. When the
 * entry reads as another message with that line in its text, nothing tells which it is.
 */
export function parseEntry(entry: LogEntry): ParsedEntry {
  const parsed = parseLines(entry, entry.lines)
  if (parsed.kind !== 'message' || entry.withLoggerLines === null) return parsed
  const other = parseLines(entry, entry.withLoggerLines)
  return other.kind === 'message' && JSON.stringify(other) !== JSON.stringify(parsed) ? { kind: 'unreadable' } : parsed
}

function parseLines(entry: LogEntry, all: readonly string[]): ParsedEntry {
  const lines = all[0] === 'Sent by unidentified/sealed sender' ? all.slice(1) : all
  const [first = ''] = lines
  if (first === '' && lines.length === 1) return { kind: 'other' }
  if (OTHER.test(first)) return { kind: 'other' }
  if (EXCEPTION.test(first)) {
    return { kind: lines.some((l) => /^ *Message timestamp: /.test(l)) ? 'unreadable' : 'undecryptable' }
  }
  if (first.startsWith('Edit: Target message timestamp: ')) return { kind: 'edit' }
  if (first === 'Received a sync message') {
    const second = lines[1] ?? ''
    if (second === 'Received sync sent message') return parseSent(entry, lines.slice(2))
    return { kind: second === '' || OTHER_SYNC.test(second) ? 'other' : 'unreadable' }
  }
  const data = matchAll(RECEIVED, lines, EMPTY_DATA)
  return data ? message(entry, data, null) : { kind: 'unreadable' }
}

/** Identifiers are resolved by the caller: the log prints a phone number where JSON also gives the id. */
export interface ResolvedIds { from: string | null; to: string | null }

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export function toEnvelope(m: LogMessage, ids: ResolvedIds): SignalEnvelope {
  const { data } = m
  const content = {
    timestamp: data.timestamp,
    ...(data.body === null ? {} : { message: data.body }),
    ...(data.groupId === null ? {} : { groupInfo: { groupId: data.groupId } }),
    ...(data.attachments.length === 0 ? {} : { attachments: data.attachments }),
    ...(data.quoteId === null ? {} : { quote: { id: data.quoteId, ...(data.quoteAuthor === null ? {} : { author: data.quoteAuthor }) } }),
  }
  return {
    ...(ids.from === null ? {} : address(ids.from)),
    ...(m.from?.name ? { sourceName: m.from.name } : {}),
    timestamp: m.envelopeTimestamp,
    ...(m.sent === null
      ? { dataMessage: content }
      : { syncMessage: { sentMessage: { ...content, ...(ids.to === null ? {} : { destination: ids.to }) } } }),
  }
}

function address(id: string): Pick<SignalEnvelope, 'source' | 'sourceUuid' | 'sourceNumber'> {
  if (UUID.test(id)) return { source: id, sourceUuid: id }
  return id.startsWith('+') ? { source: id, sourceNumber: id } : { source: id }
}
