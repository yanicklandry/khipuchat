// Deterministic first-match rule evaluation (Req 3.1 to 3.8, 3.10). Pure and synchronous:
// no network, no database.
import type {
  ChatSelector, FailureBehavior, LlmRouting, MatchInput, RuleConditions, TriageIdentity, TriagePolicy,
  TriageRule, TriageRuleSet, Urgency,
} from './types'

export interface MatchResult {
  /** null = default policy */
  readonly rule: TriageRule | null
  readonly policy: TriagePolicy
  readonly routing: LlmRouting
  readonly on_failure: FailureBehavior
  /** rule urgency, else 'normal' for rules, default_urgency for default */
  readonly urgency: Urgency
  /** regex named groups of the matching rule */
  readonly captures: Readonly<Record<string, string>>
}

export const SEARCH_TEXT_CAP = 10_000

export function searchableText(input: MatchInput): string {
  const parts = [input.message.text, input.message.ocr_text].filter((t): t is string => typeof t === 'string' && t !== '')
  return parts.join('\n').slice(0, SEARCH_TEXT_CAP)
}

/** A one-to-one chat, not sent by the user (3.7). */
export function isDirectToMe(input: MatchInput): boolean {
  // One-to-one chats are 'user' on Telegram and email, 'private' on the other platforms.
  return (input.chat.type === 'user' || input.chat.type === 'private') && input.message.is_sender === 0
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `@name` (case-insensitive, word-bounded) or `<@id>` / `@id` (3.8). */
export function mentionsMe(text: string, identity: TriageIdentity): boolean {
  for (const name of identity.names) {
    if (new RegExp(`(^|[^\\w@])@${escapeRe(name)}(?![\\w-])`, 'i').test(text)) return true
  }
  for (const id of identity.ids) {
    if (text.includes(`<@${id}>`) || new RegExp(`(^|[^\\w@])@${escapeRe(id)}(?![\\w-])`).test(text)) return true
  }
  return false
}

const normName = (name: string): string => name.replace(/^#/, '').toLowerCase()

function chatMatches(selectors: readonly ChatSelector[], input: MatchInput): boolean {
  const { chat } = input
  return selectors.some((s) => s.kind === 'archive_id'
    ? s.id === chat.id
    : normName(s.value) === normName(chat.name) || s.value === chat.external_id)
}

function senderMatches(entries: readonly string[], input: MatchInput): boolean {
  const name = input.message.sender_name?.toLowerCase() ?? null
  const id = input.message.sender_id
  return entries.some((e) => (name !== null && e.toLowerCase() === name) || (id !== null && e === id))
}

type Captures = Readonly<Record<string, string>>

/** null when the conditions do not all hold; otherwise the regex captures (possibly empty). */
function conditionsHold(c: RuleConditions, input: MatchInput, identity: TriageIdentity, text: string): Captures | null {
  const lowerAccount = input.chat.account.toLowerCase()
  if (c.platform !== null && !(c.platform as readonly string[]).includes(input.chat.platform)) return null
  if (c.account !== null && !c.account.some((a) => a.toLowerCase() === lowerAccount)) return null
  if (c.chat !== null && !chatMatches(c.chat, input)) return null
  if (c.chat_type !== null && !c.chat_type.includes(input.chat.type)) return null
  if (c.sender !== null && !senderMatches(c.sender, input)) return null
  if (c.keywords !== null) {
    const lower = text.toLowerCase()
    if (!c.keywords.some((k) => lower.includes(k))) return null
  }
  if (c.dm_to_me !== null && isDirectToMe(input) !== c.dm_to_me) return null
  if (c.mention !== null && mentionsMe(text, identity) !== c.mention) return null
  if (c.regex === null) return {}
  c.regex.lastIndex = 0
  const m = c.regex.exec(text)
  if (m === null) return null
  const captures: Record<string, string> = {}
  for (const [key, value] of Object.entries(m.groups ?? {})) {
    if (typeof value === 'string') captures[key] = value
  }
  return captures
}

export function matchMessage(set: TriageRuleSet, input: MatchInput): MatchResult {
  const text = searchableText(input)
  for (const rule of set.rules) {
    const captures = conditionsHold(rule.match, input, set.identity, text)
    if (captures === null) continue
    return {
      rule,
      policy: rule.policy,
      routing: rule.llm,
      on_failure: rule.on_failure,
      urgency: rule.urgency ?? 'normal',
      captures,
    }
  }
  return {
    rule: null,
    policy: set.default_policy,
    routing: set.default_llm,
    on_failure: set.default_on_failure,
    urgency: set.default_urgency,
    captures: {},
  }
}
