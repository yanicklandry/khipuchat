import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import { SCHEMA_MODULES } from '../src/schema-registry'
import { applyTriageSchema } from '../src/triage/schema'
import { readEvents, registerConsumer } from '../src/event-bus'
import { seedExpedition, storeMessage } from './fixtures/triage-fixtures'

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
