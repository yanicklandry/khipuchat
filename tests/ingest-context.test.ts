import { describe, it, expect } from 'vitest'
import { currentOrigin, recordInsert, runIngest } from '../src/ingest-context'
import type { InsertResult } from '../src/event-types'

const inserted = (eventId: number): InsertResult => ({ outcome: 'inserted', messageId: eventId, eventId })
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('ingest-context', () => {
  it('reports backfill when no scope is open', () => {
    expect(currentOrigin()).toBe('backfill')
  })

  it('keeps the live origin across awaits and timers', async () => {
    const seen: string[] = []
    const out = await runIngest('live', async () => {
      seen.push(currentOrigin())
      await tick(1)
      seen.push(currentOrigin())
      await new Promise<void>((resolve) => setTimeout(() => { seen.push(currentOrigin()); resolve() }, 1))
      return 'done'
    })
    expect(seen).toEqual(['live', 'live', 'live'])
    expect(out).toMatchObject({ ok: true, result: 'done' })
  })

  it('never crosses the origins of two concurrent scopes', async () => {
    const seen: Array<[string, string]> = []
    await Promise.all([
      runIngest('live', async () => {
        for (let i = 0; i < 5; i++) { await tick(1); seen.push(['live', currentOrigin()]) }
      }),
      runIngest('backfill', async () => {
        for (let i = 0; i < 5; i++) { await tick(1); seen.push(['backfill', currentOrigin()]) }
      }),
    ])
    expect(seen).toHaveLength(10)
    for (const [expected, actual] of seen) expect(actual).toBe(expected)
  })

  it('gives backfill to a callback that fires after its scope closed', async () => {
    let late: string | null = null
    let fire: () => void = () => undefined
    const fired = new Promise<void>((resolve) => { fire = resolve })
    await runIngest('live', async () => {
      setTimeout(() => { late = currentOrigin(); fire() }, 5)
    })
    await fired
    expect(late).toBe('backfill')
  })

  it('counts outcomes, events by origin, and the newest event id', async () => {
    const out = await runIngest('live', async () => {
      recordInsert(inserted(4), 'live')
      recordInsert(inserted(9), 'live')
      recordInsert(inserted(7), 'backfill')
      recordInsert({ outcome: 'updated', messageId: 1, eventId: null }, 'live')
      recordInsert({ outcome: 'unchanged', messageId: 2, eventId: null }, 'live')
    })
    expect(out.stats).toEqual({ inserted: 3, updated: 1, unchanged: 1, liveEvents: 2, backfillEvents: 1, maxEventId: 9 })
  })

  it('ignores recordInsert outside any scope', () => {
    expect(() => recordInsert(inserted(1), 'live')).not.toThrow()
  })

  it('resolves (never rejects) with the error and the stats when the function throws', async () => {
    const boom = new Error('boom')
    const out = await runIngest('live', async () => {
      recordInsert(inserted(3), 'live')
      throw boom
    })
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.error).toBe(boom)
    expect(out.stats).toMatchObject({ inserted: 1, liveEvents: 1, maxEventId: 3 })
  })

  it('nests a backfill scope in a live scope and rolls its stats up', async () => {
    const seen: string[] = []
    const outer = await runIngest('live', async () => {
      seen.push(currentOrigin())
      recordInsert(inserted(1), currentOrigin())
      const inner = await runIngest('backfill', async () => {
        seen.push(currentOrigin())
        recordInsert(inserted(5), currentOrigin())
        recordInsert(inserted(6), currentOrigin())
      })
      expect(inner.stats).toMatchObject({ inserted: 2, liveEvents: 0, backfillEvents: 2, maxEventId: 6 })
      seen.push(currentOrigin())
      recordInsert(inserted(2), currentOrigin())
    })
    expect(seen).toEqual(['live', 'backfill', 'live'])
    expect(outer.stats).toEqual({ inserted: 4, updated: 0, unchanged: 0, liveEvents: 2, backfillEvents: 2, maxEventId: 6 })
  })

  it('gives work that outlives a closed inner scope the open outer origin, counted in the outer scope', async () => {
    let late: string | null = null
    const outer = await runIngest('live', async () => {
      let fire: () => void = () => undefined
      const fired = new Promise<void>((resolve) => { fire = resolve })
      await runIngest('backfill', async () => {
        setTimeout(() => { late = currentOrigin(); recordInsert(inserted(11), currentOrigin()); fire() }, 5)
      })
      await fired
    })
    expect(late).toBe('live')
    expect(outer.stats).toMatchObject({ inserted: 1, liveEvents: 1, maxEventId: 11 })
  })

  it('keeps the outer scope open when an inner scope fails', async () => {
    const outer = await runIngest('live', async () => {
      const inner = await runIngest('backfill', async () => { throw new Error('inner') })
      expect(inner.ok).toBe(false)
      expect(currentOrigin()).toBe('live')
      recordInsert(inserted(8), currentOrigin())
    })
    expect(outer.ok).toBe(true)
    expect(outer.stats).toMatchObject({ inserted: 1, liveEvents: 1, maxEventId: 8 })
  })
})
