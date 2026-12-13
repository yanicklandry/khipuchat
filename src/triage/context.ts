// Assembles the judgment context (Req 5.1 to 5.7). Presence reaches triage only through
// presence-context's LLM-bound view (presenceForLlm); this is the only file that touches it.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ChatType, MessageRow, MessageType, Platform } from '../db'
import { resolvePresenceConfig } from '../presence/config'
import { getPresence, serverTimeZone } from '../presence/snapshot'
import type { PresenceView } from '../presence/types'
import { presenceForLlm } from '../presence/views'
import type { ActionDescriptor } from './action-catalog'
import { getParentMessage, getRecentMessages } from './archive-reads'
import type { MatchResult } from './rules-match'
import type { ChatInfo } from './types'

export interface ContextMessage { readonly sender: string; readonly time: string; readonly type: MessageType; readonly text: string }

export interface TriageContext {
  readonly message: ContextMessage & {
    readonly platform: Platform; readonly account: string; readonly chat_name: string; readonly chat_type: ChatType; readonly ocr_text: string | null
  }
  readonly parent: ContextMessage | null
  readonly recent: readonly ContextMessage[]
  readonly rule: { readonly id: string; readonly description: string | null; readonly hint: string | null; readonly preferred_action: string | null } | null
  readonly presence: PresenceView | null
  readonly actions: readonly ActionDescriptor[]
}

export type PresenceProvider = () => PresenceView | null

export const LIMITS = { message: 2000, ocr: 1000, recent: 300, parent: 300 } as const

/** The LLM-bound presence view, or null on any error (invalid settings, no table). */
export function createPresenceProvider(database: Database.Database, env: NodeJS.ProcessEnv = process.env): PresenceProvider {
  return () => {
    try {
      const config = resolvePresenceConfig(env)
      return presenceForLlm(getPresence(database, { env, config }), config)
    } catch {
      return null // presence unavailable (Req 5.6)
    }
  }
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** `YYYY-MM-DD HH:mm zone` in the given IANA zone. */
export function formatTime(unixS: number, timeZone: string): string {
  let zone = timeZone
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date(unixS * 1000))
  } catch {
    zone = 'UTC'
    return formatTime(unixS, zone)
  }
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')} ${zone}`
}

function toContextMessage(m: MessageRow, max: number, zone: string): ContextMessage {
  const text = m.text !== null && m.text !== '' ? m.text : (m.ocr_text ?? '')
  return {
    sender: m.is_sender === 1 ? 'me' : (m.sender_name ?? m.sender_id ?? 'unknown'),
    time: formatTime(m.timestamp, zone),
    type: m.type,
    text: clip(text, max),
  }
}

export interface BuildContextInput {
  readonly message: MessageRow
  readonly chat: ChatInfo
  readonly match: MatchResult
  readonly presence: PresenceView | null
  readonly actions: readonly ActionDescriptor[]
}

export function buildContext(
  input: BuildContextInput,
  deps: {
    readonly database: Database.Database
    readonly contextMessages: number
    /** context rows to leave out, for example those a local-only rule keeps off a cloud model */
    readonly keep?: (row: MessageRow) => boolean
  },
): TriageContext {
  const { message, chat, match } = input
  const zone = input.presence?.local_time.timezone ?? serverTimeZone()
  const base = toContextMessage(message, LIMITS.message, zone)
  const keep = deps.keep ?? (() => true)
  const found = getParentMessage(deps.database, message)
  const parent = found !== null && keep(found) ? found : null
  const recent = getRecentMessages(deps.database, chat.id, { timestamp: message.timestamp, id: message.id }, deps.contextMessages).filter(keep)
  const rule = match.rule
  return {
    message: {
      ...base,
      text: clip(message.text ?? '', LIMITS.message),
      platform: chat.platform,
      account: chat.account,
      chat_name: chat.name,
      chat_type: chat.type,
      ocr_text: message.ocr_text ? clip(message.ocr_text, LIMITS.ocr) : null,
    },
    parent: parent === null ? null : toContextMessage(parent, LIMITS.parent, zone),
    recent: recent.map((m) => toContextMessage(m, LIMITS.recent, zone)),
    rule: rule === null ? null : { id: rule.id, description: rule.description, hint: rule.hint, preferred_action: rule.action?.id ?? null },
    presence: input.presence,
    actions: input.actions,
  }
}
