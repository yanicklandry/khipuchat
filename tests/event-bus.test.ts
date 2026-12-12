import { describe, it, expect, beforeEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import {
  ack, DEFAULT_RETENTION_DAYS, EventBusError, getConsumerStatus, pruneEvents, readEvents,
  registerConsumer, removeConsumer, resolveRetentionDays,
} from '../src/event-bus'
import { CONSUMER_NAME_PATTERN } from '../src/event-types'
import { runIngest } from '../src/ingest-context'
import { chat, store } from './helpers/message-events'

const DAY = 86_400
const NOW = 1_800_000_000

let chatId: number
let seq = 0

/** Stores `n` new messages with the given origin; returns their event ids. */
async function produce(n: number, origin: 'live' | 'backfill'): Promise<number[]> {
  const out = await runIngest(origin, async () => {
    const ids: number[] = []
    for (let i = 0; i < n; i++) ids.push(store(chatId, `m${++seq}`).eventId as number)
    return ids
  })
  if (!out.ok) throw out.error
  return out.result
}

function setCreatedAt(ids: number[], createdAt: number): void {
  const stmt = getDb().prepare('UPDATE message_events SET created_at = ? WHERE id = ?')
  for (const id of ids) stmt.run(createdAt, id)
}

const eventCount = (): number => getDb().prepare('SELECT COUNT(*) FROM message_events').pluck().get() as number

function expectCode(fn: () => unknown, code: string, text?: RegExp): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(EventBusError)
    expect((err as EventBusError).code).toBe(code)
    if (text) expect((err as Error).message).toMatch(text)
    return
  }
  throw new Error(`expected EventBusError ${code}`)
}

beforeEach(() => {
  initDb(':memory:')
  chatId = chat()
})

describe('consumer name pattern', () => {
  it('accepts triage-agent and rejects empty, uppercase, digit-first, and 65-character names', () => {
    expect(CONSUMER_NAME_PATTERN.test('triage-agent')).toBe(true)
    expect(CONSUMER_NAME_PATTERN.test('a'.repeat(64))).toBe(true)
    expect(CONSUMER_NAME_PATTERN.test('')).toBe(false)
    expect(CONSUMER_NAME_PATTERN.test('Triage')).toBe(false)
    expect(CONSUMER_NAME_PATTERN.test('1triage')).toBe(false)
    expect(CONSUMER_NAME_PATTERN.test('a'.repeat(65))).toBe(false)
    expect(CONSUMER_NAME_PATTERN.test('triage_agent')).toBe(false)
  })

  it('rejects invalid names on every call with invalid_consumer_name', () => {
    expectCode(() => registerConsumer(''), 'invalid_consumer_name')
    expectCode(() => registerConsumer('Bad Name'), 'invalid_consumer_name', /Bad Name/)
    expectCode(() => readEvents('x'.repeat(65)), 'invalid_consumer_name')
    expectCode(() => ack('UPPER', 0), 'invalid_consumer_name')
    expectCode(() => removeConsumer('9lives'), 'invalid_consumer_name')
  })
})

describe('registration', () => {
  it('starts after the newest event by default and before the oldest with beginning', async () => {
    await produce(3, 'live')
    expect(registerConsumer('late')).toBe(3)
    expect(registerConsumer('replay', { startFrom: 'beginning' })).toBe(0)
    expect(readEvents('late').events).toEqual([])
    expect(readEvents('replay').events.map(e => e.id)).toEqual([1, 2, 3])
  })

  it('keeps an existing position on re-registration', async () => {
    registerConsumer('triage-agent', { startFrom: 'beginning' })
    await produce(2, 'live')
    ack('triage-agent', 1)
    expect(registerConsumer('triage-agent')).toBe(1)
    expect(registerConsumer('triage-agent', { startFrom: 'beginning' })).toBe(1)
  })

  it('rejects reads and acks for an unknown consumer, naming it', () => {
    expectCode(() => readEvents('ghost'), 'unknown_consumer', /ghost/)
    expectCode(() => ack('ghost', 0), 'unknown_consumer', /ghost/)
  })

  it('removes a consumer so it no longer exists', () => {
    registerConsumer('gone')
    expect(removeConsumer('gone')).toBe(true)
    expect(removeConsumer('gone')).toBe(false)
    expectCode(() => readEvents('gone'), 'unknown_consumer')
  })
})

describe('reading', () => {
  it('returns live events after the position in ascending order, limited and clamped', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(5, 'live')
    expect(readEvents('c', { limit: 2 })).toMatchObject({ ackId: 2, events: [{ id: 1 }, { id: 2 }] })
    expect(readEvents('c', { limit: 0 }).events.map(e => e.id)).toEqual([1])
    expect(readEvents('c', { limit: -5 }).events.map(e => e.id)).toEqual([1])
    expect(readEvents('c').events).toHaveLength(5)
  })

  it('defaults to 100 and never examines more than 1000 rows', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(1005, 'live')
    expect(readEvents('c').events).toHaveLength(100)
    expect(readEvents('c', { limit: 5000 }).events).toHaveLength(1000)
  })

  it('skips backfill by default and includes it on request', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(1, 'backfill')
    await produce(1, 'live')
    await produce(1, 'backfill')
    expect(readEvents('c')).toMatchObject({ ackId: 3, events: [{ id: 2, origin: 'live' }] })
    expect(readEvents('c', { includeBackfill: true }).events.map(e => e.origin)).toEqual(['backfill', 'live', 'backfill'])
  })

  it('returns no events but a non-null ackId for an all-backfill batch, so backfill never blocks', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(3, 'backfill')
    const batch = readEvents('c')
    expect(batch).toEqual({ events: [], ackId: 3 })
    ack('c', batch.ackId as number)
    expect(readEvents('c')).toEqual({ events: [], ackId: null })
  })

  it('returns the same events again when not acknowledged, and reading never moves the position', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(2, 'live')
    const first = readEvents('c')
    const second = readEvents('c')
    expect(second).toEqual(first)
    expect(getConsumerStatus()[0].last_event_id).toBe(0)
  })
})

describe('acknowledging', () => {
  it('moves the position forward only', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(3, 'live')
    expect(ack('c', 2)).toBe(2)
    expect(ack('c', 1)).toBe(2)
    expect(readEvents('c').events.map(e => e.id)).toEqual([3])
  })

  it('rejects negative, non-integer, and beyond-newest ids without writing', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(2, 'live')
    expectCode(() => ack('c', -1), 'invalid_ack')
    expectCode(() => ack('c', 1.5), 'invalid_ack')
    expectCode(() => ack('c', Number.NaN), 'invalid_ack')
    expectCode(() => ack('c', 3), 'ack_out_of_range', /3/)
    expect(getConsumerStatus()[0].last_event_id).toBe(0)
  })

  it('accepts an ack of 0 on an empty stream as a no-op', () => {
    registerConsumer('c')
    expect(ack('c', 0)).toBe(0)
  })
})

describe('status', () => {
  it('reports position, retained live lag, and the last ack time', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(2, 'live')
    await produce(2, 'backfill')
    await produce(1, 'live')
    ack('c', 1)
    const [status] = getConsumerStatus()
    expect(status).toMatchObject({ consumer: 'c', last_event_id: 1, pending_live: 2 })
    expect(Math.abs(status.updated_at - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2)
  })

  it('keeps positions in the archive (a fresh read sees them)', async () => {
    registerConsumer('c', { startFrom: 'beginning' })
    await produce(2, 'live')
    ack('c', 2)
    const row = getDb().prepare("SELECT last_event_id FROM consumer_cursors WHERE consumer = 'c'").pluck().get()
    expect(row).toBe(2)
  })
})

describe('retention', () => {
  it('with no consumer, deletes every event older than the period and keeps recent ones', async () => {
    const old = await produce(3, 'live')
    const recent = await produce(2, 'live')
    setCreatedAt(old, NOW - 8 * DAY)
    setCreatedAt(recent, NOW - 6 * DAY)
    expect(pruneEvents({ retentionDays: 7, now: NOW })).toBe(3)
    expect(eventCount()).toBe(2)
  })

  it('never deletes an event some consumer has not passed', async () => {
    const ids = await produce(4, 'live')
    setCreatedAt(ids, NOW - 30 * DAY)
    registerConsumer('slow', { startFrom: 'beginning' })
    registerConsumer('fast', { startFrom: 'beginning' })
    ack('fast', 4)
    expect(pruneEvents({ retentionDays: 7, now: NOW })).toBe(0)
    ack('slow', 2)
    expect(pruneEvents({ retentionDays: 7, now: NOW })).toBe(2)
    expect(getDb().prepare('SELECT id FROM message_events ORDER BY id').pluck().all()).toEqual([3, 4])
  })

  it('stops a removed consumer from holding back deletion', async () => {
    const ids = await produce(2, 'live')
    setCreatedAt(ids, NOW - 30 * DAY)
    registerConsumer('stuck', { startFrom: 'beginning' })
    expect(pruneEvents({ retentionDays: 7, now: NOW })).toBe(0)
    removeConsumer('stuck')
    expect(pruneEvents({ retentionDays: 7, now: NOW })).toBe(2)
  })

  it('never reuses ids after events are deleted', async () => {
    const ids = await produce(3, 'live')
    setCreatedAt(ids, NOW - 30 * DAY)
    pruneEvents({ retentionDays: 7, now: NOW })
    expect(eventCount()).toBe(0)
    expect(await produce(1, 'live')).toEqual([4])
    registerConsumer('after-prune')
    expect(getConsumerStatus()[0].last_event_id).toBe(4)
  })

  it('resolves the retention period from the setting', () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(7)
    expect(resolveRetentionDays(undefined)).toEqual({ days: 7, warning: null })
    expect(resolveRetentionDays('')).toEqual({ days: 7, warning: null })
    expect(resolveRetentionDays('30')).toEqual({ days: 30, warning: null })
    expect(resolveRetentionDays(' 1 ')).toEqual({ days: 1, warning: null })
    for (const bad of ['0', '-3', '2.5', 'seven', '1e3']) {
      const resolved = resolveRetentionDays(bad)
      expect(resolved.days).toBe(7)
      expect(resolved.warning).toMatch(/EVENT_RETENTION_DAYS/)
    }
  })
})
