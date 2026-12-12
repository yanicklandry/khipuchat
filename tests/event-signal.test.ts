import { describe, it, expect, vi, afterEach } from 'vitest'
import { notifyEventsRecorded, subscribeEvents, waitForEvents } from '../src/event-signal'
import type { EventsRecordedSignal } from '../src/event-types'

const SIGNAL: EventsRecordedSignal = { platform: 'discord', account: 'a', live: 2, backfill: 1, maxEventId: 7 }

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('event-signal', () => {
  it('delivers one signal to every subscribed listener', () => {
    const a = vi.fn()
    const b = vi.fn()
    const offA = subscribeEvents(a)
    const offB = subscribeEvents(b)
    notifyEventsRecorded(SIGNAL)
    expect(a).toHaveBeenCalledTimes(1)
    expect(a).toHaveBeenCalledWith(SIGNAL)
    expect(b).toHaveBeenCalledTimes(1)
    offA()
    offB()
  })

  it('isolates a throwing listener and logs it', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const after = vi.fn()
    const offBad = subscribeEvents(() => { throw new Error('bad listener') })
    const offGood = subscribeEvents(after)
    expect(() => notifyEventsRecorded(SIGNAL)).not.toThrow()
    expect(after).toHaveBeenCalledTimes(1)
    expect(errSpy).toHaveBeenCalledWith('[event-signal] listener error: bad listener')
    offBad()
    offGood()
  })

  it('stops delivering to an unsubscribed listener', () => {
    const listener = vi.fn()
    const off = subscribeEvents(listener)
    off()
    notifyEventsRecorded(SIGNAL)
    expect(listener).not.toHaveBeenCalled()
  })

  it('resolves signalled on the next signal and unsubscribes', async () => {
    const waiting = waitForEvents({ timeoutMs: 60_000 })
    notifyEventsRecorded(SIGNAL)
    await expect(waiting).resolves.toBe('signalled')
    // A second signal reaches no leftover listener (nothing to observe but no throw).
    expect(() => notifyEventsRecorded(SIGNAL)).not.toThrow()
  })

  it('resolves timeout after timeoutMs', async () => {
    vi.useFakeTimers()
    const waiting = waitForEvents({ timeoutMs: 1000 })
    await vi.advanceTimersByTimeAsync(999)
    let settled = false
    void waiting.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await expect(waiting).resolves.toBe('timeout')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resolves aborted when the signal aborts, and at once when already aborted', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const waiting = waitForEvents({ timeoutMs: 60_000, signal: controller.signal })
    controller.abort()
    await expect(waiting).resolves.toBe('aborted')
    expect(vi.getTimerCount()).toBe(0)
    await expect(waitForEvents({ timeoutMs: 60_000, signal: controller.signal })).resolves.toBe('aborted')
    expect(vi.getTimerCount()).toBe(0)
  })
})
