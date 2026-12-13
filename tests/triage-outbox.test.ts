import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import { insertDecision } from '../src/triage/decision-store'
import {
  VerdictFeedError, ackVerdicts, getVerdictConsumerStatus, readVerdicts, registerVerdictConsumer, removeVerdictConsumer,
} from '../src/triage/outbox'
import { NOW_S, draft, importantDraft, seedExpedition, storePlain } from './fixtures/triage-fixtures'

function code(fn: () => unknown): string {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(VerdictFeedError)
    return (err as VerdictFeedError).code
  }
  throw new Error('expected a VerdictFeedError')
}

let messageId: number
let chatId: number

beforeEach(() => {
  initDb(':memory:')
  chatId = seedExpedition()
  messageId = storePlain(chatId, { text: 'New transaction\nT-123 posted', sender_name: 'Sam Sender', timestamp: NOW_S - 30 })
})

const add = (d: Parameters<typeof insertDecision>[1]): number => insertDecision(getDb(), d, NOW_S) as number

describe('verdict feed (Req 10.1 to 10.8)', () => {
  it('returns only important event decisions, with verdict and source, and an ackId past skipped rows', () => {
    registerVerdictConsumer('notifier')
    const a = add(importantDraft(1, messageId, { verdict: { suggested_action: { id: 'adv-report', params: { transaction: 'T-123' } } } }))
    add(draft({ event_id: 2, message_id: messageId }))
    add(importantDraft(null, messageId, { kind: 'replay', replay_of: a }))
    const last = add(draft({ event_id: 4, message_id: messageId }))
    const batch = readVerdicts('notifier')
    expect(batch.ackId).toBe(last)
    expect(batch.records).toHaveLength(1)
    expect(batch.records[0]).toEqual({
      decision_id: a, event_id: 1, message_id: messageId, created_at: NOW_S, rule_id: 'r1', outcome: 'rule',
      verdict: {
        important: true, urgency: 'high', reason: 'Rule r1 always notifies', summary: 'Sam: hi',
        suggested_action: { id: 'adv-report', params: { transaction: 'T-123' } }, presence_snapshot: null,
      },
      source: {
        platform: 'slack', account: 'work', chat_id: chatId, chat_name: '08-expedition', chat_type: 'channel',
        sender_name: 'Sam Sender', message_timestamp: NOW_S - 30, excerpt: 'New transaction T-123 posted',
      },
    })
  })

  it('starts a new consumer after the newest decision unless asked to start from the beginning', () => {
    add(importantDraft(1, messageId))
    expect(registerVerdictConsumer('notifier')).toBe(1)
    expect(readVerdicts('notifier')).toEqual({ records: [], ackId: null })
    expect(registerVerdictConsumer('action-runner', { startFrom: 'beginning' })).toBe(0)
    expect(readVerdicts('action-runner').records).toHaveLength(1)
    expect(registerVerdictConsumer('action-runner', { startFrom: 'now' })).toBe(0)
  })

  it('redelivers until acknowledged and acknowledges monotonically', () => {
    registerVerdictConsumer('notifier')
    add(importantDraft(1, messageId))
    add(importantDraft(2, messageId))
    expect(readVerdicts('notifier', { limit: 1 }).records.map((r) => r.event_id)).toEqual([1])
    expect(readVerdicts('notifier', { limit: 1 }).records.map((r) => r.event_id)).toEqual([1])
    expect(ackVerdicts('notifier', 1)).toBe(1)
    expect(readVerdicts('notifier').records.map((r) => r.event_id)).toEqual([2])
    expect(ackVerdicts('notifier', 0)).toBe(1)
  })

  it('gives no source when the message row is gone, and truncates the excerpt to 280 characters', () => {
    registerVerdictConsumer('notifier')
    const longId = storePlain(chatId, { text: 'y'.repeat(400) })
    add(importantDraft(1, 999_999))
    add(importantDraft(2, longId))
    const [gone, long] = readVerdicts('notifier').records
    expect(gone.source).toBeNull()
    expect(long.source?.excerpt).toBe('y'.repeat(280))
  })

  it('uses the OCR text when the message has no text', () => {
    registerVerdictConsumer('notifier')
    const imageId = storePlain(chatId, { text: null, type: 'image', ocr_text: 'Receipt  T-9' })
    add(importantDraft(1, imageId))
    expect(readVerdicts('notifier').records[0].source?.excerpt).toBe('Receipt T-9')
  })

  it('rejects invalid names, unknown consumers, and bad acks with categorized errors and no change', () => {
    registerVerdictConsumer('notifier')
    add(importantDraft(1, messageId))
    expect(code(() => registerVerdictConsumer('Notifier'))).toBe('invalid_consumer_name')
    expect(code(() => readVerdicts('nobody'))).toBe('unknown_consumer')
    expect(code(() => ackVerdicts('nobody', 1))).toBe('unknown_consumer')
    expect(code(() => ackVerdicts('notifier', -1))).toBe('invalid_ack')
    expect(code(() => ackVerdicts('notifier', 1.5))).toBe('invalid_ack')
    expect(code(() => ackVerdicts('notifier', 2))).toBe('ack_out_of_range')
    expect(getVerdictConsumerStatus()[0].last_decision_id).toBe(0)
  })

  it('reports status with the pending important count, and removes consumers', () => {
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    add(importantDraft(1, messageId))
    add(draft({ event_id: 2, message_id: messageId }))
    add(importantDraft(3, messageId))
    ackVerdicts('notifier', 1)
    const [status] = getVerdictConsumerStatus()
    expect(status).toMatchObject({ consumer: 'notifier', last_decision_id: 1, pending_important: 1 })
    expect(typeof status.updated_at).toBe('number')
    expect(removeVerdictConsumer('notifier')).toBe(true)
    expect(removeVerdictConsumer('notifier')).toBe(false)
    expect(getVerdictConsumerStatus()).toEqual([])
  })
})
