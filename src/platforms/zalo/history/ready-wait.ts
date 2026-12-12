// Generic bounded wait. Knows time, pacing, progress and abort; nothing about CDP or Zalo.
import type { ImportError, WaitProgress } from './types'

export type CheckOutcome<T> =
  | { status: 'ready'; value: T }
  /** Keep waiting. note describes the state; error is kept for the timeout decision. */
  | { status: 'pending'; note: string; error?: ImportError }
  /** Stop at once with this error. */
  | { status: 'failed'; error: ImportError }

export interface WaitPolicy {
  budgetMs: number
  intervalMs: number
  firstNoticeMs: number
  noticeEveryMs: number
}

export interface WaitHooks {
  signal?: AbortSignal
  onProgress?: (p: WaitProgress) => void
}

export type WaitEnd<T> =
  | { status: 'ready'; value: T }
  | { status: 'failed'; error: ImportError }
  | { status: 'timed_out'; waitedMs: number; last: { note: string; error?: ImportError } }
  | { status: 'aborted' }

/**
 * Runs `check` until it is ready or failed, the budget runs out or the signal aborts; never two at once.
 * An unexpected throw from `check` or `onProgress` rejects, so bugs are not reported as a failed store.
 */
export function waitFor<T>(
  check: () => Promise<CheckOutcome<T>>,
  policy: WaitPolicy,
  hooks: WaitHooks = {},
): Promise<WaitEnd<T>> {
  const { signal, onProgress } = hooks
  if (signal?.aborted) return Promise.resolve({ status: 'aborted' })

  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let done = false
    let pauseTimer: ReturnType<typeof setTimeout> | undefined
    let noticeTimer: ReturnType<typeof setTimeout> | undefined

    // Clears every timer and listener before settling; later calls (a late answer) do nothing.
    const finish = (settle: () => void) => {
      if (done) return
      done = true
      clearTimeout(pauseTimer)
      clearTimeout(noticeTimer)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }
    const end = (result: WaitEnd<T>) => finish(() => resolve(result))
    const fail = (error: unknown) => finish(() => reject(error))
    const onAbort = () => end({ status: 'aborted' })

    // Progress has its own timer, so it also fires while a check is in flight.
    const scheduleNotice = (delay: number, first: boolean) => {
      noticeTimer = setTimeout(() => {
        // Scheduled before the call, so an abort raised inside onProgress also clears it.
        scheduleNotice(policy.noticeEveryMs, false)
        try {
          onProgress?.({ elapsedMs: Date.now() - startedAt, maxMs: policy.budgetMs, first })
        } catch (error) {
          fail(error)
        }
      }, delay)
    }

    const loop = async () => {
      // Decided when the pause is chosen: a timer firing early or late cannot add or skip a check.
      let final = false
      while (!done) {
        const outcome = await check()
        if (done) return
        if (outcome.status !== 'pending') return end(outcome)
        const waitedMs = Date.now() - startedAt
        if (final || waitedMs >= policy.budgetMs) {
          return end({ status: 'timed_out', waitedMs, last: { note: outcome.note, error: outcome.error } })
        }
        const left = policy.budgetMs - waitedMs
        final = left <= policy.intervalMs
        // An abort clears this timer and leaves the loop suspended for good.
        await new Promise<void>((wake) => {
          pauseTimer = setTimeout(wake, Math.min(policy.intervalMs, left))
        })
      }
    }

    signal?.addEventListener('abort', onAbort, { once: true })
    scheduleNotice(policy.firstNoticeMs, true)
    loop().catch(fail)
  })
}
