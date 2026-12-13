import { describe, it, expect } from 'vitest'
import { buildVerdictSchema, normalizeAnswer, type LlmVerdictAnswer } from '../src/triage/verdict-schema'
import { ADV_REPORT, COARSE_PRESENCE, OPEN_CHAT } from './fixtures/triage-fixtures'

/** Every object closed and every property required (the strict subset). */
function assertStrict(node: unknown): void {
  if (Array.isArray(node)) return node.forEach(assertStrict)
  if (typeof node !== 'object' || node === null) return
  const o = node as Record<string, unknown>
  if (o['type'] === 'object') {
    expect(o['additionalProperties']).toBe(false)
    expect([...(o['required'] as string[])].sort()).toEqual(Object.keys(o['properties'] as object).sort())
  }
  expect(o).not.toHaveProperty('allOf')
  expect(o).not.toHaveProperty('oneOf')
  Object.values(o).forEach(assertStrict)
}

const answer = (over: Partial<LlmVerdictAnswer> = {}): LlmVerdictAnswer => ({
  important: true, urgency: 'high', reason: 'New transaction', summary: 'Sam: T-1', suggested_action: null, ...over,
})

describe('buildVerdictSchema (Req 6.2, 6.7)', () => {
  it('allows only null as the action with an empty catalog', () => {
    const s = buildVerdictSchema([])
    expect(s.name).toBe('triage_verdict')
    expect(s.strict).toBe(true)
    expect((s.schema['properties'] as Record<string, unknown>)['suggested_action']).toEqual({ type: 'null' })
    assertStrict(s.schema)
  })

  it('offers null or one closed branch per action with its id fixed', () => {
    const s = buildVerdictSchema([ADV_REPORT, OPEN_CHAT])
    const action = (s.schema['properties'] as Record<string, { anyOf: Array<Record<string, unknown>> }>)['suggested_action']
    expect(action.anyOf).toHaveLength(3)
    expect(action.anyOf[0]).toEqual({ type: 'null' })
    expect(action.anyOf[1]).toMatchObject({ properties: { id: { type: 'string', enum: ['adv-report'] }, params: ADV_REPORT.params_schema } })
    expect(action.anyOf[2]).toMatchObject({ properties: { id: { enum: ['open-chat'] } } })
    assertStrict(s.schema)
  })

  it('returns the identical object for an identical catalog', () => {
    expect(buildVerdictSchema([ADV_REPORT])).toBe(buildVerdictSchema([{ ...ADV_REPORT }]))
    expect(buildVerdictSchema([ADV_REPORT])).not.toBe(buildVerdictSchema([OPEN_CHAT]))
  })
})

describe('normalizeAnswer (Req 6.4 to 6.6)', () => {
  it('keeps an allowlisted action on an important verdict and attaches presence', () => {
    const r = normalizeAnswer(answer({ suggested_action: { id: 'adv-report', params: { transaction: 'T-1' } } }), [ADV_REPORT], COARSE_PRESENCE)
    expect(r.verdict.suggested_action).toEqual({ id: 'adv-report', params: { transaction: 'T-1' } })
    expect(r.verdict.presence_snapshot).toBe(COARSE_PRESENCE)
    expect(r.notes).toEqual([])
  })

  it('drops an action whose id is not in the catalog, with a note', () => {
    const r = normalizeAnswer(answer({ suggested_action: { id: 'wire-money', params: {} } }), [ADV_REPORT], null)
    expect(r.verdict.suggested_action).toBeNull()
    expect(r.notes[0]).toMatch(/"wire-money".*not in the available action list/)
  })

  it('drops an action on a not-important verdict, with a note', () => {
    const r = normalizeAnswer(answer({ important: false, suggested_action: { id: 'adv-report', params: { transaction: 'x' } } }), [ADV_REPORT], null)
    expect(r.verdict.suggested_action).toBeNull()
    expect(r.notes[0]).toMatch(/not-important verdict; discarded/)
  })

  it('trims and shortens the reason, defaults an empty one, and makes the summary one short line', () => {
    expect(normalizeAnswer(answer({ reason: '   ' }), [], null).verdict.reason).toBe('No reason given')
    const r = normalizeAnswer(answer({ reason: `  ${'r'.repeat(600)} `, summary: `line one\nline two ${'s'.repeat(300)}` }), [], null)
    expect(r.verdict.reason).toHaveLength(500)
    expect(r.verdict.summary).toHaveLength(200)
    expect(r.verdict.summary.startsWith('line one line two')).toBe(true)
    expect(r.notes).toEqual(['reason shortened to 500 characters', 'summary collapsed to one line', 'summary shortened to 200 characters'])
  })
})
