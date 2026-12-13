import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { initDb, getDb } from '../src/db'
import * as bus from '../src/event-bus'
import { TRIAGE_CONSUMER, createTriageConsumer, type TriageConsumer, type TriageConsumerDeps } from '../src/triage/consumer'
import { insertDecision, listDecisions } from '../src/triage/decision-store'
import type { EvaluateInput } from '../src/triage/pipeline'
import type { DecisionDraft } from '../src/triage/types'
import { NOW_S, draft, seedExpedition, storeMessage } from './fixtures/triage-fixtures'

let chatId: number
let consumers: TriageConsumer[] = []

beforeEach(() => {
  initDb(':memory:')
  chatId = seedExpedition()
})

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((c) => c.stop()))
})

const decided = (input: EvaluateInput): DecisionDraft => draft({ event_id: input.event_id, message_id: input.message_id })

function make(over: Partial<TriageConsumerDeps> = {}): { consumer: TriageConsumer; evaluated: number[]; logs: string[]; recorded: number[] } {
  const evaluated: number[] = []
  const logs: string[] = []
  const recorded: number[] = []
  const consumer = createTriageConsumer({
    bus,
    database: getDb(),
    evaluate: async (input) => { evaluated.push(input.event_id as number); return decided(input) },
    onDecision: (_d, id) => { recorded.push(id) },
    pollMs: 60_000,
    nowS: () => NOW_S,
    log: (l) => { logs.push(l) },
    rulesVersion: () => 'abcdef012345',
    stopGraceMs: 50,
    ...over,
  })
  consumers.push(consumer)
  return { consumer, evaluated, logs, recorded }
}

const position = (): number | undefined => bus.getConsumerStatus().find((s) => s.consumer === TRIAGE_CONSUMER)?.last_event_id

async function until(check: () => boolean, ms = 1000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not met in time')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('triage consumer (Req 1.1 to 1.11, 8.7)', () => {
  it('registers from now, so earlier events are never evaluated', async () => {
    await storeMessage(chatId, 'live')
    const { consumer, evaluated } = make()
    expect(await consumer.drain()).toBe(0)
    expect(evaluated).toEqual([])
  })

  it('evaluates live events, passes over backfill, and acknowledges past them', async () => {
    const { consumer, evaluated } = make()
    bus.registerConsumer(TRIAGE_CONSUMER)
    const a = await storeMessage(chatId, 'live')
    const b = await storeMessage(chatId, 'backfill')
    const c = await storeMessage(chatId, 'live')
    expect(await consumer.drain()).toBe(2)
    expect(evaluated).toEqual([a.eventId, c.eventId])
    expect(position()).toBe(c.eventId)
    expect(b.eventId).toBeLessThan(c.eventId as number)
    expect(listDecisions(getDb(), { limit: 10 }).map((d) => d.event_id)).toEqual([c.eventId, a.eventId])
  })

  it('records one decision and one evaluation for a redelivered event', async () => {
    bus.registerConsumer(TRIAGE_CONSUMER)
    const a = await storeMessage(chatId, 'live')
    insertDecision(getDb(), draft({ event_id: a.eventId, message_id: a.messageId }), NOW_S) // decided before a crash, never acked
    const { consumer, evaluated } = make()
    expect(await consumer.drain()).toBe(0)
    expect(evaluated).toEqual([])
    expect(position()).toBe(a.eventId)
    expect(listDecisions(getDb(), { limit: 10 })).toHaveLength(1)
  })

  it('starts evaluating promptly on the wake-up signal', async () => {
    const { consumer, evaluated } = make()
    consumer.start()
    const a = await storeMessage(chatId, 'live')
    bus.notifyEventsRecorded({ platform: 'slack', account: 'work', live: 1, backfill: 0, maxEventId: a.eventId as number })
    await until(() => evaluated.length === 1, 1000)
    await until(() => position() === a.eventId)
  })

  it('retries a failing event twice, then records internal_error and moves on', async () => {
    bus.registerConsumer(TRIAGE_CONSUMER)
    const bad = await storeMessage(chatId, 'live')
    const good = await storeMessage(chatId, 'live')
    const { consumer, evaluated, logs } = make({
      evaluate: async (input) => {
        evaluated.push(input.event_id as number)
        if (input.event_id === bad.eventId) throw new Error('boom')
        return decided(input)
      },
    })
    expect(await consumer.drain()).toBe(2)
    expect(evaluated).toEqual([bad.eventId, bad.eventId, bad.eventId, good.eventId])
    const [second, first] = listDecisions(getDb(), { limit: 10 })
    expect(first).toMatchObject({ event_id: bad.eventId, outcome: 'skipped', skip_reason: 'internal_error' })
    expect(second.event_id).toBe(good.eventId)
    expect(logs.filter((l) => l.includes('evaluation failed'))).toHaveLength(3)
    expect(position()).toBe(good.eventId)
  })

  it('stop discards an evaluation finishing after the grace, unrecorded and unacked; a second stop changes nothing', async () => {
    let release: (d: DecisionDraft) => void = () => undefined
    const started: number[] = []
    const { consumer } = make({
      evaluate: (input) => new Promise<DecisionDraft>((resolve) => { started.push(input.event_id as number); release = () => resolve(decided(input)) }),
    })
    consumer.start()
    const a = await storeMessage(chatId, 'live')
    bus.notifyEventsRecorded({ platform: 'slack', account: 'work', live: 1, backfill: 0, maxEventId: a.eventId as number })
    await until(() => started.length === 1)
    const before = position()
    const first = consumer.stop()
    expect(consumer.stop()).toBe(first)
    await first
    release(draft())
    await new Promise((r) => setTimeout(r, 20))
    expect(listDecisions(getDb(), { limit: 10 })).toEqual([])
    expect(position()).toBe(before)
    await consumer.stop()
    expect(await consumer.drain()).toBe(0)
  })

  it('drain returns the number recorded and ends after the in-flight event when stopped', async () => {
    bus.registerConsumer(TRIAGE_CONSUMER)
    const a = await storeMessage(chatId, 'live')
    await storeMessage(chatId, 'live')
    let stopper: TriageConsumer | null = null
    const { consumer, evaluated } = make({
      stopGraceMs: 1000,
      evaluate: async (input) => {
        evaluated.push(input.event_id as number)
        void stopper?.stop()
        return decided(input)
      },
    })
    stopper = consumer
    expect(await consumer.drain()).toBe(1)
    expect(evaluated).toEqual([a.eventId])
    expect(position()).toBe(a.eventId)
  })
})

describe('triage consumer: recording failure (review fix)', () => {
  it('retries recording the same draft without evaluating (and asking the model) again', async () => {
    bus.registerConsumer(TRIAGE_CONSUMER)
    const a = await storeMessage(chatId, 'live')
    let failNextInsert = true
    const real = getDb()
    const flaky = new Proxy(real, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (failNextInsert && /INSERT INTO triage_decisions/.test(sql)) {
              failNextInsert = false
              throw new Error('database is locked')
            }
            return target.prepare(sql)
          }
        }
        const value = Reflect.get(target, prop) as unknown
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    })
    const { consumer, evaluated, logs } = make({ database: flaky, pollMs: 1_000 })
    await consumer.drain()
    expect(logs.join('\n')).toContain('database is locked')
    expect(evaluated).toEqual([a.eventId])
    expect(listDecisions(real, { limit: 5 }).map((d) => d.event_id)).toEqual([a.eventId])
  })


})
