// Decides one message end to end (Req 1.8, 1.13, 3.9, 4.1 to 4.3, 7.1, 8.1 to 8.3, 8.6).
// Decides but never writes: the consumer and the CLI store the draft.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { MessageRow } from '../db'
import { snapshotCatalog, type ActionCatalog, type CatalogSnapshot } from './action-catalog'
import { resolveRuleAction } from './action-mapping'
import { getChatInfo, getMessage } from './archive-reads'
import type { TriageConfig } from './config'
import { buildContext, type PresenceProvider } from './context'
import type { LlmJudge } from './judge'
import { PROMPT_VERSION } from './prompt'
import { fallbackDraft, ruleDraft, skippedDraft, type DraftBase } from './pipeline-drafts'
import { matchMessage, type MatchResult } from './rules-match'
import type { ChatInfo, DecisionDraft, DecisionKind, SkipReason, SuggestedAction, TriageRuleSet } from './types'
import { normalizeAnswer } from './verdict-schema'

export interface PipelineDeps {
  readonly database: Database.Database
  readonly rules: () => TriageRuleSet
  readonly catalog: ActionCatalog
  readonly judge: LlmJudge
  readonly presence: PresenceProvider
  readonly config: TriageConfig
  readonly nowMs: () => number
}

export interface EvaluateInput {
  readonly kind: DecisionKind
  readonly event_id: number | null
  readonly message_id: number
  readonly replay_of: number | null
  /** replay and previews set true */
  readonly skipAgeCheck?: boolean
}

export interface RulePreview {
  readonly message_id: number
  readonly chat: ChatInfo | null
  readonly skip_reason: SkipReason | null
  readonly match: MatchResult | null
  readonly asks_model: boolean
}

type Gate = { readonly skip: SkipReason; readonly text: string } | { readonly skip: null; readonly message: MessageRow; readonly chat: ChatInfo }

/** The checks before rule matching: missing message, own message, too old, missing chat. */
function gate(database: Database.Database, messageId: number, nowMs: number, maxAgeS: number, skipAge: boolean): Gate {
  const message = getMessage(database, messageId)
  if (message === null) return { skip: 'missing_message', text: 'Message no longer in the archive' }
  if (message.is_sender === 1) return { skip: 'own_message', text: 'Sent by the user' }
  if (!skipAge && Math.floor(nowMs / 1000) - message.timestamp > maxAgeS) {
    return { skip: 'too_old', text: 'Message older than the maximum age' }
  }
  const chat = getChatInfo(database, message.chat_id)
  if (chat === null) return { skip: 'missing_message', text: 'Chat of the message no longer in the archive' }
  return { skip: null, message, chat }
}

const matchInput = (message: MessageRow, chat: ChatInfo) => ({
  message: {
    text: message.text, ocr_text: message.ocr_text ?? null, sender_id: message.sender_id,
    sender_name: message.sender_name, is_sender: message.is_sender, type: message.type,
  },
  chat,
})

/** The rule's mapped action, or null plus a note when it cannot be resolved. */
function ruleAction(match: MatchResult, message: MessageRow, snap: CatalogSnapshot, notes: string[]): SuggestedAction | null {
  if (match.rule?.action == null) return null
  const result = resolveRuleAction(match.rule.action, { captures: match.captures, message_id: message.id, chat_id: message.chat_id }, snap)
  if (result.ok) return result.action
  notes.push(result.note)
  return null
}

export async function evaluateMessage(input: EvaluateInput, deps: PipelineDeps): Promise<DecisionDraft> {
  const start = deps.nowMs()
  const rules = deps.rules()
  const base = (): DraftBase => ({
    kind: input.kind, event_id: input.event_id, message_id: input.message_id, replay_of: input.replay_of,
    rules_version: rules.fingerprint, latency_ms: deps.nowMs() - start,
  })
  const g = gate(deps.database, input.message_id, start, deps.config.maxAgeS, input.skipAgeCheck === true)
  if (g.skip !== null) return skippedDraft(base(), g.skip, g.text, null)
  const { message, chat } = g
  const match = matchMessage(rules, matchInput(message, chat))
  if (match.policy === 'skip') {
    const text = match.rule === null ? 'Skipped by default policy' : `Skipped by rule ${match.rule.id}`
    return skippedDraft(base(), match.rule === null ? 'default' : 'rule', text, match)
  }
  const snap = snapshotCatalog(deps.catalog)
  const notes: string[] = [...snap.problems]
  const presence = deps.presence()
  if (presence === null) notes.push('presence unavailable')
  if (match.policy === 'always-notify') {
    const action = ruleAction(match, message, snap, notes)
    return ruleDraft(base(), match, message, presence, action, notes)
  }
  // A call that may reach a cloud model never carries context rows that a local-only rule keeps local (Req 7.2).
  const keep = match.routing === 'local-only'
    ? undefined
    : (row: MessageRow): boolean => matchMessage(rules, matchInput(row, chat)).routing !== 'local-only'
  const ctx = buildContext({ message, chat, match, presence, actions: snap.actions }, { database: deps.database, contextMessages: deps.config.contextMessages, keep })
  const outcome = await deps.judge.judge(ctx, match.routing, deps.nowMs())
  if (outcome.ok) {
    const normalized = normalizeAnswer(outcome.answer, snap.actions, presence)
    return {
      ...base(), outcome: 'llm', skip_reason: null, rule_id: match.rule?.id ?? null, policy: match.policy,
      verdict: normalized.verdict, llm: outcome.served, llm_raw: outcome.raw, failure: null,
      prompt_version: PROMPT_VERSION, notes: [...notes, ...normalized.notes],
    }
  }
  const action = match.on_failure === 'notify' ? ruleAction(match, message, snap, notes) : null
  return fallbackDraft(base(), { match, message, presence, failure: outcome.failure, outcome, action, promptVersion: PROMPT_VERSION, notes })
}

/** What the rules alone decide: no model call, nothing stored (Req 12.3, 12.6). */
export function previewRules(
  messageId: number,
  deps: Pick<PipelineDeps, 'database' | 'rules' | 'config' | 'nowMs'>,
  options: { readonly skipAgeCheck?: boolean } = {},
): RulePreview {
  const g = gate(deps.database, messageId, deps.nowMs(), deps.config.maxAgeS, options.skipAgeCheck === true)
  if (g.skip !== null) {
    const chat = g.skip === 'missing_message' ? null : chatOf(deps.database, messageId)
    return { message_id: messageId, chat, skip_reason: g.skip, match: null, asks_model: false }
  }
  const match = matchMessage(deps.rules(), matchInput(g.message, g.chat))
  return { message_id: messageId, chat: g.chat, skip_reason: null, match, asks_model: match.policy === 'llm' }
}

function chatOf(database: Database.Database, messageId: number): ChatInfo | null {
  const m = getMessage(database, messageId)
  return m === null ? null : getChatInfo(database, m.chat_id)
}
