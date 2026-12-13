import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import type { ActionCatalog } from '../src/triage/action-catalog'
import type { TriageConfig } from '../src/triage/config'
import type { LlmJudge } from '../src/triage/judge'
import { evaluateMessage, previewRules, type EvaluateInput, type PipelineDeps } from '../src/triage/pipeline'
import { PROMPT_VERSION } from '../src/triage/prompt'
import type { TriageRuleSet } from '../src/triage/types'
import {
  ADV_REPORT, COARSE_PRESENCE, EXPEDITION_RULES, NOW_S, SERVED_LOCAL, fakeCatalog, fakeJudge, fakePresence, judgeOk,
  ruleSet, seedChat, seedExpedition, storePlain,
} from './fixtures/triage-fixtures'

const CONFIG: TriageConfig = {
  disabled: false, rulesPath: '/x', pollMs: 30_000, maxAgeS: 86_400, contextMessages: 10, maxLlmPerHour: 120, localOnly: false, retentionDays: 90,
}

let expedition: number
let clock: number

beforeEach(() => {
  initDb(':memory:')
  expedition = seedExpedition()
  clock = NOW_S * 1000
})

function deps(over: { rules?: TriageRuleSet; judge?: LlmJudge; catalog?: ActionCatalog; presence?: ReturnType<typeof fakePresence> } = {}): PipelineDeps {
  return {
    database: getDb(),
    rules: () => over.rules ?? ruleSet({ ...EXPEDITION_RULES, rules: [...EXPEDITION_RULES.rules, { id: 'boss', match: { sender: 'The Boss' }, policy: 'always-notify', urgency: 'critical', action: { id: 'adv-report', params: { transaction: 'm${message_id}' } } }] }),
    catalog: over.catalog ?? fakeCatalog(),
    judge: over.judge ?? fakeJudge(judgeOk()),
    presence: over.presence ?? fakePresence(),
    config: CONFIG,
    nowMs: () => { clock += 5; return clock },
  }
}

const event = (messageId: number, eventId = 1): EvaluateInput => ({ kind: 'event', event_id: eventId, message_id: messageId, replay_of: null })

describe('evaluateMessage: skips before rules (Req 1.8, 1.13, 3.9)', () => {
  it('skips a missing message', async () => {
    const d = await evaluateMessage(event(9999), deps())
    expect(d).toMatchObject({ outcome: 'skipped', skip_reason: 'missing_message', policy: null, rule_id: null, verdict: { important: false, urgency: 'low', summary: '' } })
    expect(d.rules_version).toBe('abcdef012345')
  })

  it('skips the user\'s own message without matching rules', async () => {
    const judge = fakeJudge(judgeOk())
    const d = await evaluateMessage(event(storePlain(expedition, { is_sender: 1, text: 'transaction T-1' })), deps({ judge }))
    expect(d).toMatchObject({ outcome: 'skipped', skip_reason: 'own_message', policy: null })
    expect(judge.calls).toHaveLength(0)
  })

  it('skips messages older than the maximum age unless replaying', async () => {
    const id = storePlain(expedition, { text: 'transaction T-1', timestamp: NOW_S - 90_000 })
    expect(await evaluateMessage(event(id), deps())).toMatchObject({ outcome: 'skipped', skip_reason: 'too_old' })
    const replay = await evaluateMessage({ kind: 'replay', event_id: null, message_id: id, replay_of: 4, skipAgeCheck: true }, deps())
    expect(replay).toMatchObject({ kind: 'replay', replay_of: 4, outcome: 'llm' })
  })
})

describe('evaluateMessage: policies (Req 4.1 to 4.4, 7.1)', () => {
  it('skips by rule and by default without a model call or presence', async () => {
    const judge = fakeJudge(judgeOk())
    const presence = fakePresence()
    const byRule = await evaluateMessage(event(storePlain(expedition, { text: 'lunch at noon' })), deps({ judge, presence }))
    expect(byRule).toMatchObject({ outcome: 'skipped', skip_reason: 'rule', rule_id: 'noise', policy: 'skip', verdict: { reason: 'Skipped by rule noise' } })
    const byDefault = await evaluateMessage(event(storePlain(expedition, { text: 'hello' })), deps({ judge, presence }))
    expect(byDefault).toMatchObject({ outcome: 'skipped', skip_reason: 'default', rule_id: null, policy: 'skip', verdict: { reason: 'Skipped by default policy' } })
    expect(judge.calls).toHaveLength(0)
    expect(presence.calls).toBe(0)
  })

  it('always-notify records an important rule decision with presence and the mapped action, no model', async () => {
    const judge = fakeJudge(judgeOk())
    const id = storePlain(expedition, { text: 'Call me now\nsecond line', sender_name: 'The Boss' })
    const d = await evaluateMessage(event(id), deps({ judge }))
    expect(d).toMatchObject({
      outcome: 'rule', rule_id: 'boss', policy: 'always-notify', llm: null, prompt_version: null, failure: null,
      verdict: {
        important: true, urgency: 'critical', reason: 'Rule boss always notifies', summary: 'The Boss: Call me now',
        suggested_action: { id: 'adv-report', params: { transaction: `m${id}` } }, presence_snapshot: COARSE_PRESENCE,
      },
    })
    expect(d.latency_ms).toBeGreaterThan(0)
    expect(judge.calls).toHaveLength(0)
  })

  it('always-notify without the action in the catalog records a note and no action', async () => {
    const d = await evaluateMessage(event(storePlain(expedition, { sender_name: 'The Boss' })), deps({ catalog: fakeCatalog([]) }))
    expect(d.verdict.suggested_action).toBeNull()
    expect(d.notes.join(' ')).toMatch(/not in the available action list/)
  })

  it('llm asks the model with context and records the normalized verdict', async () => {
    const judge = fakeJudge(judgeOk({ suggested_action: { id: 'adv-report', params: { transaction: 'T-123' } }, summary: 'two\nlines' }))
    storePlain(expedition, { text: 'earlier', timestamp: NOW_S - 120 })
    const id = storePlain(expedition, { text: 'New transaction T-123 posted' })
    const d = await evaluateMessage(event(id, 7), deps({ judge }))
    expect(d).toMatchObject({
      outcome: 'llm', event_id: 7, rule_id: 'expedition-transactions', policy: 'llm', llm: SERVED_LOCAL, prompt_version: PROMPT_VERSION, failure: null,
      verdict: { important: true, urgency: 'high', summary: 'two lines', suggested_action: { id: 'adv-report', params: { transaction: 'T-123' } }, presence_snapshot: COARSE_PRESENCE },
    })
    expect(d.llm_raw).toContain('"important":true')
    expect(d.notes).toEqual(['summary collapsed to one line'])
    expect(judge.calls).toHaveLength(1)
    expect(judge.calls[0].routing).toBe('any')
    expect(judge.calls[0].ctx.recent.map((m) => m.text)).toEqual(['earlier'])
    expect(judge.calls[0].ctx.actions).toEqual([ADV_REPORT])
  })
})

describe('evaluateMessage: degradation (Req 8.1 to 8.3, 8.6)', () => {
  it('notify failure: important "Could not triage" with rule urgency and the resolvable rule action', async () => {
    const judge = fakeJudge({ ok: false, failure: 'timeout', served: { ...SERVED_LOCAL, attempts: 0 } })
    const d = await evaluateMessage(event(storePlain(expedition, { text: 'transaction T-9' })), deps({ judge }))
    expect(d).toMatchObject({
      outcome: 'fallback', failure: 'timeout', rule_id: 'expedition-transactions', prompt_version: PROMPT_VERSION, llm: { attempts: 0 },
      verdict: { important: true, urgency: 'high', reason: 'Could not triage (timeout): rule expedition-transactions matched', suggested_action: { id: 'adv-report', params: { transaction: 'T-9' } } },
    })
  })

  it('skip failure for the default policy: not important with the failure recorded', async () => {
    const rules = ruleSet({ default_policy: 'llm' })
    const d = await evaluateMessage(event(storePlain(expedition, { text: 'hi' })), deps({ rules, judge: fakeJudge({ ok: false, failure: 'budget_exceeded', served: null }) }))
    expect(d).toMatchObject({
      outcome: 'fallback', failure: 'budget_exceeded', rule_id: null, policy: 'llm', llm: null,
      verdict: { important: false, urgency: 'low', suggested_action: null },
    })
    expect(d.verdict.reason).toMatch(/^Could not triage \(budget_exceeded\); skipped by failure policy/)
  })

  it('keeps triaging when the catalog throws and presence is unavailable', async () => {
    const judge = fakeJudge(judgeOk({ suggested_action: { id: 'adv-report', params: { transaction: 'x' } } }))
    const d = await evaluateMessage(event(storePlain(expedition, { text: 'transaction T-1' })), deps({
      judge, presence: fakePresence(null), catalog: { listActions: () => { throw new Error('offline') } },
    }))
    expect(d.outcome).toBe('llm')
    expect(d.verdict.suggested_action).toBeNull()
    expect(d.verdict.presence_snapshot).toBeNull()
    expect(d.notes.join(' | ')).toMatch(/action catalog could not be read: offline.*presence unavailable.*not in the available action list/)
    expect(judge.calls[0].ctx.presence).toBeNull()
  })
})

describe('previewRules (Req 12.3, 12.6)', () => {
  it('reports the match and whether a model would be asked, without calling anything', () => {
    const d = deps()
    const llm = previewRules(storePlain(expedition, { text: 'transaction T-1' }), d)
    expect(llm).toMatchObject({ skip_reason: null, asks_model: true, chat: { name: '08-expedition' } })
    expect(llm.match?.rule?.id).toBe('expedition-transactions')
    const other = seedChat({ externalId: 'C2', name: 'random' })
    expect(previewRules(storePlain(other, { text: 'hello' }), d)).toMatchObject({ asks_model: false, match: { rule: null, policy: 'skip' } })
    expect(previewRules(storePlain(other, { is_sender: 1 }), d)).toMatchObject({ skip_reason: 'own_message', asks_model: false })
    expect(previewRules(424242, d)).toEqual({ message_id: 424242, chat: null, skip_reason: 'missing_message', match: null, asks_model: false })
    const old = storePlain(expedition, { text: 'transaction T-2', timestamp: 1 })
    expect(previewRules(old, d).skip_reason).toBe('too_old')
    expect(previewRules(old, d, { skipAgeCheck: true }).asks_model).toBe(true)
  })
})

describe('evaluateMessage: context never leaks local-only rows to a cloud-routed call (Req 7.2)', () => {
  const rules = ruleSet({ rules: [
    { id: 'secret', match: { keywords: 'secret' }, policy: 'llm', llm: 'local-only' },
    { id: 'all', policy: 'llm' },
  ] })

  it('drops context rows a local-only rule matches when the call may reach the cloud', async () => {
    storePlain(expedition, { text: 'the secret plan', timestamp: NOW_S - 300 })
    storePlain(expedition, { text: 'plain earlier', timestamp: NOW_S - 200 })
    const judge = fakeJudge(judgeOk())
    await evaluateMessage(event(storePlain(expedition, { text: 'what now?' })), deps({ rules, judge }))
    expect(judge.calls[0].routing).toBe('any')
    expect(judge.calls[0].ctx.recent.map((m) => m.text)).toEqual(['plain earlier'])
  })

  it('keeps them for a local-only call', async () => {
    storePlain(expedition, { text: 'the secret plan', timestamp: NOW_S - 300 })
    const judge = fakeJudge(judgeOk())
    await evaluateMessage(event(storePlain(expedition, { text: 'another secret' })), deps({ rules, judge }))
    expect(judge.calls[0].routing).toBe('local-only')
    expect(judge.calls[0].ctx.recent.map((m) => m.text)).toEqual(['the secret plan'])
  })
})
