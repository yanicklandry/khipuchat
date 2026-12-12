/**
 * In-process wake-up hint after a daemon cycle recorded events. Not durable and
 * not cross-process: consumers must always read after waking and keep a fallback
 * timeout, because reads are authoritative (Req 6.6).
 */
import type { EventsRecordedSignal } from './event-types'

export type EventsListener = (signal: EventsRecordedSignal) => void
export interface WaitForEventsOptions { timeoutMs: number; signal?: AbortSignal }
export type WaitResult = 'signalled' | 'timeout' | 'aborted'

const listeners = new Set<EventsListener>()

/** Returns the unsubscribe function. */
export function subscribeEvents(listener: EventsListener): () => void {
  // A wrapper per subscription, so subscribing the same function twice gives two independent subscriptions.
  const entry: EventsListener = (signal) => listener(signal)
  listeners.add(entry)
  return () => { listeners.delete(entry) }
}

/** Synchronous fan-out; a failing listener is logged and skipped. */
export function notifyEventsRecorded(signal: EventsRecordedSignal): void {
  for (const listener of [...listeners]) {
    try {
      listener(signal)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error(`[event-signal] listener error: ${message}`)
    }
  }
}

/** Resolves on the first signal, after timeoutMs, or when aborted; always cleans up. */
export function waitForEvents(options: WaitForEventsOptions): Promise<WaitResult> {
  const { timeoutMs, signal } = options
  if (signal?.aborted) return Promise.resolve('aborted')
  return new Promise<WaitResult>((resolve) => {
    let settled = false
    const finish = (result: WaitResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      unsubscribe()
      signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }
    const onAbort = (): void => finish('aborted')
    const unsubscribe = subscribeEvents(() => finish('signalled'))
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
