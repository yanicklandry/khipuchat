import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import { SCHEMA_MODULES } from '../src/schema-registry'
import { applyTriageSchema } from '../src/triage/schema'
import { readEvents, registerConsumer } from '../src/event-bus'
import {
  countDecisionsSince, getDecision, hasDecisionForEvent, highestDecisionId, insertDecision, latestEventDecisionForMessage,
  listDecisions, pruneDecisions, setFeedback,
} from '../src/triage/decision-store'
import { ackVerdicts, registerVerdictConsumer } from '../src/triage/outbox'
import type { DecisionDraft } from '../src/triage/types'
import type { PresenceView } from '../src/presence/types'
import { NOW_S, draft, importantDraft, seedExpedition, storeMessage } from './fixtures/triage-fixtures'

const DAY = 86_400
const PRESENCE: PresenceView = {
  precision: 'coarse', together: true, unknown_reasons: [], distance_m: 0, place: 'Office',
  local_time: { iso: '2027-01-15T10:00:00+07:00', display: 'Fri 10:00', timezone: 'Asia/Bangkok', source: 'place' },
  phone: { role: 'phone', place: 'Office', age_s: 30, stale: false }, laptop: null, stale: [],
  summary: 'Phone and laptop together at Office. Local time Fri 10:00 (Asia/Bangkok).',
}

const names = (type: string): string[] =>
  (getDb().prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name LIKE 'idx_triage%' OR type = ? AND name LIKE 'triage%' ORDER BY name`).all(type, type) as { name: string }[])
    .map((r) => r.name)

describe('triage schema (Req 9.1, 9.6, 9.7)', () => {
  beforeEach(() => { initDb(':memory:') })

  it('creates both tables and the indexes on archive open', () => {
    expect(names('table')).toEqual(['triage_decisions', 'triage_verdict_cursors'])
    expect(names('index')).toEqual(['idx_triage_decisions_created', 'idx_triage_decisions_event', 'idx_triage_decisions_message'])
  })

  it('is idempotent on a second apply', () => {
    const before = getDb().prepare("SELECT sql FROM sqlite_master WHERE name LIKE '%triage%' ORDER BY name").all()
    applyTriageSchema(getDb())
    expect(getDb().prepare("SELECT sql FROM sqlite_master WHERE name LIKE '%triage%' ORDER BY name").all()).toEqual(before)
  })

  it('is registered after the event stream schema', () => {
    const order = SCHEMA_MODULES.map((m) => m.name)
    expect(order.indexOf('triage-agent')).toBeGreaterThan(order.indexOf('message-events'))
    expect(order.indexOf('triage-agent')).toBeGreaterThan(order.indexOf('presence-context'))
    expect(SCHEMA_MODULES.find((m) => m.name === 'triage-agent')?.apply).toBe(applyTriageSchema)
  })
})

describe('triage fixtures', () => {
  beforeEach(() => { initDb(':memory:') })

  it('seeds the expedition scenario and reads back one live event', async () => {
    registerConsumer('fixture-check', { startFrom: 'beginning' })
    const chatId = seedExpedition()
    await storeMessage(chatId, 'backfill', { text: 'old history' })
    const live = await storeMessage(chatId, 'live', { text: 'New transaction T-123 posted' })
    const batch = readEvents('fixture-check')
    expect(batch.events).toHaveLength(1)
    expect(batch.events[0]).toMatchObject({ id: live.eventId, message_id: live.messageId, platform: 'slack', account: 'work', origin: 'live' })
  })
})

describe('decision store (Req 1.6, 2.8, 9.1 to 9.6, 11.2, 11.3)', () => {
  beforeEach(() => { initDb(':memory:') })

  const full = (): DecisionDraft => importantDraft(5, 9, {
    outcome: 'llm', rule_id: 'expedition', policy: 'llm',
    verdict: {
      important: true, urgency: 'critical', reason: 'New transaction', summary: 'Sam: transaction T-1',
      suggested_action: { id: 'adv-report', params: { transaction: 'T-1', nested: [1, { a: null }] } },
      presence_snapshot: PRESENCE,
    },
    llm: { provider: 'openai-compatible', model: 'm1', destination: 'cloud', attempts: 2, prompt_tokens: 10, completion_tokens: 5 },
    llm_raw: 'x'.repeat(5000), prompt_version: 'triage-v1', notes: ['first note', 'n'.repeat(300)], latency_ms: 12,
  })

  it('round-trips a draft field for field, truncating the raw answer and long notes', () => {
    const d = full()
    const id = insertDecision(getDb(), d, NOW_S)
    expect(id).toBe(1)
    const back = getDecision(getDb(), id as number)
    expect(back).toEqual({
      ...d, id: 1, created_at: NOW_S, feedback: null, feedback_source: null, feedback_at: null,
      llm_raw: 'x'.repeat(4000), notes: ['first note', 'n'.repeat(200)],
    })
  })

  it('returns no id for a second event decision on the same event, but accepts replays', () => {
    expect(insertDecision(getDb(), draft({ event_id: 3 }), NOW_S)).toBe(1)
    expect(insertDecision(getDb(), draft({ event_id: 3 }), NOW_S)).toBeNull()
    expect(insertDecision(getDb(), draft({ kind: 'replay', event_id: null, replay_of: 1 }), NOW_S)).toBe(2)
    expect(insertDecision(getDb(), draft({ kind: 'replay', event_id: null, replay_of: 1 }), NOW_S)).toBe(3)
    expect(hasDecisionForEvent(getDb(), 3)).toBe(true)
    expect(hasDecisionForEvent(getDb(), 4)).toBe(false)
  })

  it('reads the latest event decision of a message, lists newest first with filters, and counts by outcome', () => {
    insertDecision(getDb(), draft({ event_id: 1, message_id: 7 }), NOW_S - 90_000)
    insertDecision(getDb(), importantDraft(2, 7), NOW_S)
    insertDecision(getDb(), draft({ kind: 'replay', event_id: null, message_id: 7, replay_of: 2 }), NOW_S)
    insertDecision(getDb(), importantDraft(3, 8, { rule_id: 'other' }), NOW_S)
    expect(latestEventDecisionForMessage(getDb(), 7)?.id).toBe(2)
    expect(latestEventDecisionForMessage(getDb(), 99)).toBeNull()
    expect(listDecisions(getDb(), { limit: 20 }).map((d) => d.id)).toEqual([4, 3, 2, 1])
    expect(listDecisions(getDb(), { limit: 2 }).map((d) => d.id)).toEqual([4, 3])
    expect(listDecisions(getDb(), { limit: 20, importantOnly: true }).map((d) => d.id)).toEqual([4, 2])
    expect(listDecisions(getDb(), { limit: 20, ruleId: 'r1' }).map((d) => d.id)).toEqual([2])
    expect(countDecisionsSince(getDb(), NOW_S - 86_400)).toEqual({ skipped: 1, rule: 2, llm: 0, fallback: 0 })
  })

  it('never reuses ids after pruning', () => {
    insertDecision(getDb(), draft({ event_id: 1 }), NOW_S - 100 * DAY)
    insertDecision(getDb(), draft({ event_id: 2 }), NOW_S - 100 * DAY)
    expect(pruneDecisions(getDb(), NOW_S - 90 * DAY)).toBe(2)
    expect(highestDecisionId(getDb())).toBe(2)
    expect(insertDecision(getDb(), draft({ event_id: 3 }), NOW_S)).toBe(3)
  })

  it('prunes old rows but keeps important event decisions not yet passed by every downstream consumer', () => {
    const old = NOW_S - 100 * DAY
    insertDecision(getDb(), importantDraft(1, 1), old) // 1: important, passed by both
    insertDecision(getDb(), draft({ event_id: 2 }), old) // 2: not important
    insertDecision(getDb(), importantDraft(3, 1), old) // 3: important, not passed by action-runner
    insertDecision(getDb(), importantDraft(null, 1, { kind: 'replay', replay_of: 1 }), old) // 4: replay
    insertDecision(getDb(), importantDraft(5, 1), NOW_S) // 5: recent
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    registerVerdictConsumer('action-runner', { startFrom: 'beginning' })
    ackVerdicts('notifier', 5)
    ackVerdicts('action-runner', 2)
    expect(pruneDecisions(getDb(), NOW_S - 90 * DAY)).toBe(3)
    expect(listDecisions(getDb(), { limit: 10 }).map((d) => d.id)).toEqual([5, 3])
  })

  it('maps an unreadable JSON column to empty plus a note', () => {
    insertDecision(getDb(), full(), NOW_S)
    getDb().prepare("UPDATE triage_decisions SET action_params = '{bad', presence_json = '[1]', notes = 'nope'").run()
    const back = getDecision(getDb(), 1)
    expect(back?.verdict.suggested_action).toBeNull()
    expect(back?.verdict.presence_snapshot).toBeNull()
    expect(back?.notes).toEqual([
      'stored notes could not be read', 'stored action params could not be read', 'stored presence snapshot could not be read',
    ])
  })

  it('stores feedback, reports the previous value, and keeps only the latest', () => {
    insertDecision(getDb(), importantDraft(1, 1), NOW_S)
    expect(setFeedback(getDb(), 1, 'not_important', 'notifier', NOW_S + 1)).toEqual({ previous: null })
    expect(setFeedback(getDb(), 1, 'important', 'cli', NOW_S + 2)).toEqual({ previous: 'not_important' })
    expect(getDecision(getDb(), 1)).toMatchObject({ feedback: 'important', feedback_source: 'cli', feedback_at: NOW_S + 2 })
    expect(setFeedback(getDb(), 99, 'important', 'cli', NOW_S)).toBeNull()
  })
})
