import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { waitFor, type CheckOutcome, type WaitEnd, type WaitHooks } from '../src/platforms/zalo/history/ready-wait'
import type { ImportError, WaitProgress } from '../src/platforms/zalo/history/types'

const POLICY = { budgetMs: 180_000, intervalMs: 2_000, firstNoticeMs: 10_000, noticeEveryMs: 30_000 }
const LOST: ImportError = { kind: 'connection_lost', step: 'read', conversationsDone: 0 }
const PENDING: CheckOutcome<string> = { status: 'pending', note: 'not yet' }
const READY: CheckOutcome<string> = { status: 'ready', value: 'store' }

let t0 = 0
beforeEach(() => { vi.useFakeTimers(); t0 = Date.now() })
afterEach(() => { vi.useRealTimers() })
const elapsed = () => Date.now() - t0
const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms) }
const after = <T>(ms: number, value: T) => new Promise<T>((r) => { setTimeout(() => r(value), ms) })
const hung = () => new Promise<CheckOutcome<string>>(() => {})
/** Runs waitFor and records when each check started, each progress event and how the wait ended. */
function start(answer: (n: number) => CheckOutcome<string> | Promise<CheckOutcome<string>>, hooks: WaitHooks = {}) {
  const run = { starts: [] as number[], events: [] as WaitProgress[], maxInFlight: 0,
    end: undefined as WaitEnd<string> | undefined, endedAt: -1, thrown: undefined as unknown }
  let inFlight = 0
  const check = async () => {
    run.starts.push(elapsed())
    run.maxInFlight = Math.max(run.maxInFlight, ++inFlight)
    try { return await answer(run.starts.length) } finally { inFlight-- }
  }
  waitFor(check, POLICY, { onProgress: (p) => { run.events.push(p) }, ...hooks }).then(
    (end) => { run.end = end; run.endedAt = elapsed() },
    (error) => { run.thrown = error; run.endedAt = elapsed() },
  )
  return run
}

/** An AbortController that counts the abort listeners still attached. */
function tracked() {
  const controller = new AbortController()
  const live = new Set<unknown>()
  const { signal } = controller
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  vi.spyOn(signal, 'addEventListener').mockImplementation((type, fn, opts) => { live.add(fn); add(type, fn, opts) })
  vi.spyOn(signal, 'removeEventListener').mockImplementation((type, fn, opts) => { live.delete(fn); remove(type, fn, opts) })
  return { controller, signal, live }
}

describe('waitFor: deadline and pacing', () => {
  it('ends ready within one interval of the store appearing at 95 s, with no extra pause', async () => {
    const run = start(() => (elapsed() >= 95_000 ? READY : PENDING))
    await advance(96_000)
    expect(run.end).toEqual({ status: 'ready', value: 'store' })
    expect(run.endedAt).toBe(96_000)
    expect(run.starts.slice(0, 3)).toEqual([0, 2_000, 4_000])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('times out at 180 s after one final check started at the budget', async () => {
    const error: ImportError = { kind: 'attach_failed', step: 'attach', message: 'x', cause: 'protocol' }
    const run = start((n) => ({ status: 'pending', note: `check ${n}`, error }))
    await advance(300_000)
    expect(run.end).toEqual({ status: 'timed_out', waitedMs: 180_000, last: { note: 'check 91', error } })
    expect(run.starts).toHaveLength(91)
    expect(run.starts.at(-1)).toBe(180_000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shortens the last pause so the final check starts at the budget', async () => {
    const run = start(() => after(700, PENDING))
    await advance(300_000)
    expect(run.starts.slice(-2)).toEqual([178_200, 180_000])
    expect(run.end).toMatchObject({ status: 'timed_out', waitedMs: 180_700 })
    expect(run.maxInFlight).toBe(1)
  })

  it('adds no check after the final one even if the clock reads short of the budget', async () => {
    const run = start((n) => { if (n === 91) vi.setSystemTime(Date.now() - 5); return PENDING })
    await advance(300_000)
    expect(run.starts).toHaveLength(91)
    expect(run.end).toMatchObject({ status: 'timed_out', waitedMs: 179_995 })
  })

  it('starts no further check when one completes past the budget', async () => {
    const run = start(() => after(200_000, PENDING))
    await advance(400_000)
    expect(run.starts).toEqual([0])
    expect(run.end).toMatchObject({ status: 'timed_out', waitedMs: 200_000 })
  })

  it('ends at once on a failed check', async () => {
    const run = start((n) => (n === 3 ? { status: 'failed', error: LOST } : PENDING))
    await advance(4_000)
    expect(run.end).toEqual({ status: 'failed', error: LOST })
    expect(run.endedAt).toBe(4_000)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('waitFor: progress', () => {
  it('reports at 10 s and then every 30 s, also while a 40 s check is in flight', async () => {
    const run = start(() => after(40_000, PENDING))
    await advance(100_000)
    expect(run.events).toEqual([
      { elapsedMs: 10_000, maxMs: 180_000, first: true },
      { elapsedMs: 40_000, maxMs: 180_000, first: false },
      { elapsedMs: 70_000, maxMs: 180_000, first: false },
      { elapsedMs: 100_000, maxMs: 180_000, first: false },
    ])
    await advance(300_000)
    const count = run.events.length
    await advance(300_000)
    expect(run.events).toHaveLength(count)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stays silent when ready at 9 s', async () => {
    const run = start(() => after(9_000, READY))
    await advance(200_000)
    expect(run.end).toEqual({ status: 'ready', value: 'store' })
    expect(run.events).toEqual([])
  })
})

describe('waitFor: interrupt', () => {
  it.each([['a pause', () => PENDING], ['a hung check', hung]])('ends at once during %s', async (_, answer) => {
    const { controller, signal, live } = tracked()
    const run = start(answer, { signal })
    await advance(1_000)
    controller.abort()
    await advance(0)
    expect(run.end).toEqual({ status: 'aborted' })
    expect(run.endedAt).toBe(1_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(live.size).toBe(0)
    await advance(100_000)
    expect(run.starts).toEqual([0])
    expect(run.events).toEqual([])
  })

  it('runs no check when already aborted', async () => {
    const { controller, signal, live } = tracked()
    controller.abort()
    const run = start(() => READY, { signal })
    await advance(0)
    expect(run.end).toEqual({ status: 'aborted' })
    expect(run.starts).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
    expect(live.size).toBe(0)
  })

  it('ignores a check that rejects after the abort', async () => {
    const controller = new AbortController()
    const run = start(() => new Promise((_, reject) => { setTimeout(() => reject(new Error('late')), 5_000) }),
      { signal: controller.signal })
    await advance(1_000)
    controller.abort()
    // An unhandled rejection of the late check would fail the test run.
    await advance(10_000)
    expect(run.end).toEqual({ status: 'aborted' })
    expect(run.thrown).toBeUndefined()
  })

  it.each([['returns ready', () => READY], ['throws', (): never => { throw new Error('boom') }]])(
    'ends aborted when the check aborts synchronously and then %s', async (_, answer) => {
      const { controller, signal, live } = tracked()
      const run = start(() => { controller.abort(); return answer() }, { signal })
      await advance(0)
      expect(run.end).toEqual({ status: 'aborted' })
      expect(vi.getTimerCount()).toBe(0)
      expect(live.size).toBe(0)
    })

  it('leaves no timer when onProgress aborts', async () => {
    const controller = new AbortController()
    const run = start(hung, { signal: controller.signal, onProgress: () => controller.abort() })
    await advance(10_000)
    expect(run.end).toEqual({ status: 'aborted' })
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('waitFor: unexpected errors', () => {
  const boom = new Error('boom')
  it.each([['throws', (): never => { throw boom }], ['rejects', () => Promise.reject(boom)]])(
    'rejects and cleans up when the check %s', async (_, answer) => {
      const { signal, live } = tracked()
      const run = start((n) => (n === 2 ? answer() : PENDING), { signal })
      await advance(2_000)
      expect(run.thrown).toBe(boom)
      expect(run.end).toBeUndefined()
      expect(vi.getTimerCount()).toBe(0)
      expect(live.size).toBe(0)
    })

  it('rejects and cleans up when onProgress throws', async () => {
    const run = start(hung, { onProgress: () => { throw boom } })
    await advance(10_000)
    expect(run.thrown).toBe(boom)
    expect(vi.getTimerCount()).toBe(0)
  })
})
