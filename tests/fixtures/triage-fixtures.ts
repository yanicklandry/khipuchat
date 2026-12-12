// Shared triage test fixtures: seeded chats, messages and events on an in-memory archive,
// rule sets from compact literals, and a fake action catalog. Synthetic data only.
import { insertMessage, upsertChat, type ChatType, type Message } from '../../src/db'
import { runIngest } from '../../src/ingest-context'
import type { EventOrigin } from '../../src/event-types'
import type { Platform } from '../../src/platforms/types'
import type { ActionCatalog, ActionDescriptor } from '../../src/triage/action-catalog'
import { parseRules } from '../../src/triage/rules-parse'
import type { DecisionDraft, LlmRouting, LlmServedInfo, TriageRuleSet, TriageVerdict } from '../../src/triage/types'
import type { PresenceView } from '../../src/presence/types'
import type { PresenceProvider, TriageContext } from '../../src/triage/context'
import type { JudgeOutcome, LlmJudge } from '../../src/triage/judge'
import type { LlmVerdictAnswer } from '../../src/triage/verdict-schema'

export const NOW_S = 1_800_000_000

export interface SeedChat {
  readonly platform?: Platform
  readonly account?: string
  readonly externalId?: string
  readonly name?: string
  readonly type?: ChatType
}

export function seedChat(opts: SeedChat = {}): number {
  return upsertChat({
    external_id: opts.externalId ?? 'C0001',
    account: opts.account ?? 'default',
    name: opts.name ?? 'general',
    type: opts.type ?? 'channel',
    username: null,
    platform: opts.platform ?? 'slack',
  })
}

let seq = 0

export function messageFor(chatId: number, overrides: Partial<Message> = {}): Message {
  seq += 1
  return {
    external_id: `m${seq}`,
    chat_id: chatId,
    sender_id: 'U0SENDER',
    sender_name: 'Sam Sender',
    text: `synthetic message ${seq}`,
    type: 'text',
    timestamp: NOW_S - 60,
    is_sender: 0,
    reply_to_external_id: null,
    platform: 'slack',
    ...overrides,
  }
}

export interface Stored { readonly messageId: number; readonly eventId: number | null }

/** Stores one message inside an ingest scope of the given origin; returns its ids. */
export async function storeMessage(chatId: number, origin: EventOrigin, overrides: Partial<Message> = {}): Promise<Stored> {
  const out = await runIngest(origin, async () => insertMessage(messageFor(chatId, overrides)))
  if (!out.ok) throw out.error
  return { messageId: out.result.messageId, eventId: out.result.eventId }
}

/** Stores a message with no scope (counted as backfill), for context rows. */
export function storePlain(chatId: number, overrides: Partial<Message> = {}): number {
  return insertMessage(messageFor(chatId, overrides)).messageId
}

/** Builds a rule set from a compact literal; throws with the problems when invalid. */
export function ruleSet(doc: Record<string, unknown>, fingerprint = 'abcdef012345'): TriageRuleSet {
  const result = parseRules(JSON.stringify({ version: 1, ...doc }), fingerprint)
  if (!result.ok) throw new Error(`invalid test rules: ${result.problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`)
  return result.ruleSet
}

export const ADV_REPORT: ActionDescriptor = {
  id: 'adv-report',
  description: 'Generate the ADV report for a new transaction',
  params_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['transaction'],
    properties: { transaction: { type: 'string' } },
  },
}

export const OPEN_CHAT: ActionDescriptor = {
  id: 'open-chat',
  description: 'Open the chat on the laptop',
  params_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['chat_id'],
    properties: { chat_id: { type: 'integer' } },
  },
}

export function fakeCatalog(actions: readonly ActionDescriptor[] = [ADV_REPORT]): ActionCatalog & { calls: number } {
  const catalog = {
    calls: 0,
    listActions(): readonly ActionDescriptor[] {
      catalog.calls += 1
      return actions
    },
  }
  return catalog
}

/** The expedition scenario: Slack account `work`, channel `#08-expedition`. */
export const EXPEDITION_RULES = {
  identity: { names: ['me-user'], ids: ['U0ME'] },
  rules: [
    {
      id: 'expedition-transactions',
      description: 'New transactions in the expedition channel',
      match: { platform: 'slack', account: 'work', chat: '#08-expedition', regex: 'transaction (?<tx>T-\\d+)' },
      policy: 'llm',
      urgency: 'high',
      hint: 'A new transaction here means an ADV report must be generated.',
      action: { id: 'adv-report', params: { transaction: '${tx}' } },
    },
    { id: 'noise', match: { keywords: ['lunch'] }, policy: 'skip' },
  ],
}

export function seedExpedition(): number {
  return seedChat({ platform: 'slack', account: 'work', externalId: 'C08EXP', name: '08-expedition', type: 'channel' })
}

/** A decision draft with sensible defaults (a not-important skipped event decision). */
export type DraftOverrides = Omit<Partial<DecisionDraft>, 'verdict'> & { verdict?: Partial<TriageVerdict> }

export function draft(over: DraftOverrides = {}): DecisionDraft {
  const { verdict, ...rest } = over
  return {
    kind: 'event', event_id: 1, message_id: 1, replay_of: null, outcome: 'skipped', skip_reason: 'default',
    rule_id: null, policy: 'skip', llm: null, llm_raw: null, failure: null, latency_ms: 3,
    rules_version: 'abcdef012345', prompt_version: null, notes: [],
    ...rest,
    verdict: {
      important: false, urgency: 'low', reason: 'Skipped by default policy', summary: '', suggested_action: null,
      presence_snapshot: null, ...verdict,
    },
  }
}

/** An important rule decision draft for the given event and message. */
export function importantDraft(eventId: number | null, messageId: number, over: DraftOverrides = {}): DecisionDraft {
  const { verdict, ...rest } = over
  return draft({
    event_id: eventId, message_id: messageId, outcome: 'rule', skip_reason: null, rule_id: 'r1', policy: 'always-notify',
    ...rest,
    verdict: { important: true, urgency: 'high', reason: 'Rule r1 always notifies', summary: 'Sam: hi', ...verdict },
  })
}

/** A presence provider that returns a fixed view (or null for unavailable) and counts calls. */
export function fakePresence(view: PresenceView | null = COARSE_PRESENCE): PresenceProvider & { calls: number } {
  const provider = Object.assign(() => {
    provider.calls += 1
    return view
  }, { calls: 0 })
  return provider
}

export const COARSE_PRESENCE: PresenceView = {
  precision: 'coarse', together: false, unknown_reasons: [], distance_m: 450, place: 'Office',
  local_time: { iso: '2027-01-15T10:00:00+07:00', display: 'Fri 10:00', timezone: 'Asia/Bangkok', source: 'place' },
  phone: { role: 'phone', place: 'Office', age_s: 30, stale: false }, laptop: { role: 'laptop', place: null, age_s: 60, stale: false },
  stale: [], summary: 'Phone and laptop apart (about 450 m); user at Office. Local time Fri 10:00 (Asia/Bangkok).',
}

export const SERVED_LOCAL: LlmServedInfo = { provider: 'ollama', model: 'qwen2.5', destination: 'local', attempts: 1, prompt_tokens: 100, completion_tokens: 20 }

/** A scripted judge: returns the outcomes in order (the last one repeats) and records each call. */
export function fakeJudge(...outcomes: JudgeOutcome[]): LlmJudge & { calls: Array<{ ctx: TriageContext; routing: LlmRouting }> } {
  const calls: Array<{ ctx: TriageContext; routing: LlmRouting }> = []
  let i = 0
  return {
    calls,
    async judge(ctx, routing) {
      calls.push({ ctx, routing })
      const out = outcomes[Math.min(i, outcomes.length - 1)]
      i += 1
      if (out === undefined) throw new Error('fakeJudge: no scripted outcome')
      return out
    },
  }
}

export function judgeOk(answer: Partial<LlmVerdictAnswer> = {}): JudgeOutcome {
  const full: LlmVerdictAnswer = { important: true, urgency: 'high', reason: 'Looks important', summary: 'Sam: a thing', suggested_action: null, ...answer }
  return { ok: true, answer: full, raw: JSON.stringify(full), served: SERVED_LOCAL }
}
