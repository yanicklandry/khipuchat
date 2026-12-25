/**
 * Imports the messages in a signal-cli daemon log. Every entry becomes the
 * envelope the live path would have received and goes through the same mapping
 * and write (cli-ingest.ts), so a message both saw is stored once and a second
 * run adds nothing. The log is only read.
 */

import { getChatName, getDb } from '../../../db'
import { embedNewChats, embedNewMessages } from '../../../index-embeddings'
import { isIndexed } from '../../../vec-db'
import { processCliImageMessages, type CliImageItem } from '../cli-image-sync'
import { storeEnvelope, type ChatNames } from '../cli-ingest'
import { mapEnvelope, resolveChat } from '../cli-mapping'
import type { SignalEnvelope } from '../cli-types'
import type { Directory } from './directory'
import { parseEntry, toEnvelope, type LogMessage } from './parse'
import { splitEntries } from './segments'

export interface ParsedLog {
  entries: number
  messages: LogMessage[]
  edits: number
  /** Receipts, typing, calls, stories and sync notices. */
  other: number
  undecryptable: number
  unreadable: number
}

export interface PlannedMessage {
  envelope: SignalEnvelope
  /** Names as printed, for a chat signal-cli has no name for now. */
  peerName: string | undefined
  groupName: string | undefined
}

export interface ImportPlan {
  planned: PlannedMessage[]
  /** Reactions, deletions, group changes, stickers: no text and no attachment. */
  noContent: number
  /** Messages with a phone number signal-cli could not turn into an id. */
  unresolved: number
  /** Messages whose sender or destination the log does not name. */
  noChat: number
}

export interface PlanTotals { messages: number; repeated: number; chats: number; sent: number; images: number; first: number | null; last: number | null }
export interface StoreTotals { added: number; present: number; images: { stored: number; missing: number; failed: number } }

export function parseLog(text: string): ParsedLog {
  const log: ParsedLog = { entries: 0, messages: [], edits: 0, other: 0, undecryptable: 0, unreadable: 0 }
  for (const entry of splitEntries(text)) {
    log.entries++
    const parsed = parseEntry(entry)
    if (parsed.kind === 'message') log.messages.push(parsed.message)
    else if (parsed.kind === 'edit') log.edits++
    else log[parsed.kind]++
  }
  return log
}

const printedIds = (m: LogMessage): string[] => [m.from?.id, m.sent?.to?.id].filter((id): id is string => id !== undefined)

/** Whether the archive would keep it, whoever sent it. */
const hasContent = (m: LogMessage): boolean => mapEnvelope(toEnvelope(m, { from: null, to: null }), 0) !== null

/** The phone numbers the import has to identify. */
export function numbersIn(log: ParsedLog): Set<string> {
  return new Set(log.messages.filter(hasContent).flatMap(printedIds).filter((id) => id.startsWith('+')))
}

/** The accounts that received the messages; more than one means the log mixes accounts. */
export function receiversIn(log: ParsedLog, directory: Directory): Set<string> {
  return new Set(log.messages.map((m) => directory.resolve(m.self) ?? m.self))
}

/** The last name printed for each identifier: not every entry prints one. */
function printedNames(log: ParsedLog): Map<string, string> {
  const people = log.messages.flatMap((m) => [m.from, m.sent?.to])
  return new Map(people.flatMap((p) => (p?.name ? [[p.id, p.name] as const] : [])))
}

export function planImport(log: ParsedLog, directory: Directory): ImportPlan {
  const plan: ImportPlan = { planned: [], noContent: 0, unresolved: 0, noChat: 0 }
  const names = printedNames(log)
  for (const m of log.messages) {
    if (!hasContent(m)) { plan.noContent++; continue }
    if (printedIds(m).some((id) => directory.resolve(id) === null)) { plan.unresolved++; continue }
    const resolve = (id: string | undefined): string | null => (id === undefined ? null : directory.resolve(id))
    const envelope = toEnvelope(m, { from: resolve(m.from?.id), to: resolve(m.sent?.to?.id) })
    if (!resolveChat(envelope, () => undefined, () => undefined)) { plan.noChat++; continue }
    const peer = m.sent ? m.sent.to : m.from
    plan.planned.push({ envelope, peerName: peer ? names.get(peer.id) : undefined, groupName: m.data.groupName ?? undefined })
  }
  return plan
}

export function totals(plan: ImportPlan): PlanTotals {
  const seen = new Set<string>()
  const chats = new Set<string>()
  const t: PlanTotals = { messages: 0, repeated: 0, chats: 0, sent: 0, images: 0, first: null, last: null }
  for (const { envelope } of plan.planned) {
    const chat = resolveChat(envelope, () => undefined, () => undefined)!.external_id
    const { message, imageAttachments } = mapEnvelope(envelope, 0)!
    const key = `${chat}\n${message.external_id}`
    if (seen.has(key)) { t.repeated++; continue }
    seen.add(key)
    chats.add(chat)
    t.messages++
    t.sent += message.is_sender
    t.images += imageAttachments.length
    t.first = Math.min(t.first ?? message.timestamp, message.timestamp)
    t.last = Math.max(t.last ?? message.timestamp, message.timestamp)
  }
  t.chats = chats.size
  return t
}

/** signal-cli's name now, else the one the archive has, else the one the log printed. */
function namesFor(account: string, directory: Directory, printed: PlannedMessage): ChatNames {
  const stored = (externalId: string): string | undefined => {
    const name = getChatName('signal', account, externalId)
    return name === null || name === '' || `group.${name}` === externalId || name === externalId ? undefined : name
  }
  return {
    contactName: (id: string) => directory.contactName(id) ?? stored(id) ?? printed.peerName,
    groupName: (id: string) => directory.groupName(id) ?? stored(`group.${id}`) ?? printed.groupName,
  }
}

export async function storePlan(plan: ImportPlan, account: string, directory: Directory): Promise<StoreTotals> {
  const result: StoreTotals = { added: 0, present: 0, images: { stored: 0, missing: 0, failed: 0 } }
  const images = new Map<number, CliImageItem[]>()
  // One transaction: the import is stored whole or not at all, and the sync daemon waits only briefly.
  getDb().transaction(() => {
    for (const item of plan.planned) {
      const stored = storeEnvelope(item.envelope, account, namesFor(account, directory, item))
      if (stored.kind !== 'stored') continue
      if (stored.outcome === 'inserted') result.added++
      else result.present++
      images.set(stored.chatId, [...(images.get(stored.chatId) ?? []), ...stored.images])
    }
  })()
  for (const [chatId, items] of images) {
    const r = await processCliImageMessages(chatId, items)
    result.images.stored += r.stored
    result.images.missing += r.skipped
    result.images.failed += r.failed
  }
  const chatIds = [...images.keys()]
  if (chatIds.length > 0 && isIndexed('messages')) await embedNewMessages(chatIds)
  if (chatIds.length > 0 && isIndexed('chats')) await embedNewChats(chatIds)
  return result
}
