import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import { getDecision, insertDecision } from '../src/triage/decision-store'
import { recordFeedback } from '../src/triage/feedback'
import { readVerdicts, registerVerdictConsumer } from '../src/triage/outbox'
import { NOW_S, importantDraft } from './fixtures/triage-fixtures'

beforeEach(() => {
  initDb(':memory:')
  registerVerdictConsumer('notifier', { startFrom: 'beginning' })
  insertDecision(getDb(), importantDraft(1, 1), NOW_S)
})

describe('recordFeedback (Req 11.1 to 11.5)', () => {
  it('records first and repeated feedback, keeping only the latest', () => {
    expect(recordFeedback({ decisionId: 1, value: 'not_important', source: 'notifier', at: NOW_S + 5 }))
      .toEqual({ ok: true, decision_id: 1, value: 'not_important', previous: null })
    expect(recordFeedback({ decisionId: 1, value: 'important', source: 'cli', at: NOW_S + 9 }))
      .toEqual({ ok: true, decision_id: 1, value: 'important', previous: 'not_important' })
    expect(getDecision(getDb(), 1)).toMatchObject({ feedback: 'important', feedback_source: 'cli', feedback_at: NOW_S + 9 })
  })

  it.each([
    [{ decisionId: 42, value: 'important', source: 'cli' }, 'unknown_decision'],
    [{ decisionId: -1, value: 'important', source: 'cli' }, 'unknown_decision'],
    [{ decisionId: 1, value: 'meh', source: 'cli' }, 'invalid_value'],
    [{ decisionId: 1, value: 'important', source: 'email' }, 'invalid_source'],
  ])('rejects %j with %s and changes nothing', (input, error) => {
    const result = recordFeedback(input)
    expect(result).toMatchObject({ ok: false, error })
    expect(getDecision(getDb(), 1)?.feedback).toBeNull()
  })

  it('leaves the verdict and the feed unchanged', () => {
    const before = getDecision(getDb(), 1)
    const feedBefore = readVerdicts('notifier')
    recordFeedback({ decisionId: 1, value: 'not_important', source: 'notifier', at: NOW_S })
    const after = getDecision(getDb(), 1)
    expect(after?.verdict).toEqual(before?.verdict)
    expect({ ...after, feedback: null, feedback_source: null, feedback_at: null }).toEqual(before)
    expect(readVerdicts('notifier')).toEqual(feedBefore)
  })
})
