import { beforeEach, describe, expect, it } from 'vitest'
import { readVerdicts, registerVerdictConsumer } from '../src/triage/outbox'
import { NOW_S, fakeClock, openArchive, seedExpeditionVerdict, seedMissingSourceVerdict, zoned } from './fixtures/notify-fixtures'

beforeEach(() => { openArchive() })

describe('notify fixtures', () => {
  it('seeds the expedition verdict readable through the feed as consumer notifier', () => {
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    const seeded = seedExpeditionVerdict({ action: null })
    const missing = seedMissingSourceVerdict()
    const batch = readVerdicts('notifier')
    expect(batch.records.map((r) => r.decision_id)).toEqual([seeded.decisionId, missing])
    expect(batch.records[0]!.source).toMatchObject({ platform: 'slack', account: 'work', chat_name: '08-expedition' })
    expect(batch.records[1]!.source).toBeNull()
  })

  it('has a controllable clock and a zone helper', () => {
    const c = fakeClock()
    c.advance(5)
    expect(c.nowS()).toBe(NOW_S + 5)
    expect(new Date(zoned('2026-01-15T22:30', 'Asia/Bangkok') * 1000).toISOString()).toBe('2026-01-15T15:30:00.000Z')
  })
})
