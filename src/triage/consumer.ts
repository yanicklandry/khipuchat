// The `triage-agent` event consumer: at-least-once delivery in, exactly one decision per
// event out (Req 1.1 to 1.11, 8.7). One serialized evaluation path shared by the loop and
// drain, so two evaluations never run at once.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { EventBatch } from '../event-types'
import type { WaitForEventsOptions, WaitResult } from '../event-signal'
import { hasDecisionForEvent, insertDecision } from './decision-store'
import type { EvaluateInput } from './pipeline'
import { skippedDraft } from './pipeline-drafts'
import type { DecisionDraft } from './types'

export const TRIAGE_CONSUMER = 'triage-agent'
export const BATCH_SIZE = 50
export const MAX_ATTEMPTS = 3
export const DEFAULT_STOP_GRACE_MS = 10_000

export interface EventBusPort {
  registerConsumer(name: string): number
  readEvents(name: string, options: { readonly limit: number }): EventBatch
  ack(name: string, eventId: number): number
  waitForEvents(options: WaitForEventsOptions): Promise<WaitResult>
  /** used by the runtime when triage is off, so a stale cursor never holds back event retention */
  removeConsumer?(name: string): boolean
}

export interface TriageConsumerDeps {
  readonly bus: EventBusPort
  readonly database: Database.Database
  readonly evaluate: (input: EvaluateInput) => Promise<DecisionDraft>
  /** log line hook */
  readonly onDecision: (draft: DecisionDraft, decisionId: number) => void
  readonly pollMs: number
  readonly nowS: () => number
  readonly log: (line: string) => void
  readonly rulesVersion: () => string
  /** default 10000 */
  readonly stopGraceMs?: number
}

export interface TriageConsumer {
  start(): void
  /** evaluates pending events until none remain (or until stop), no waiting; returns decisions recorded */
  drain(): Promise<number>
  /** idempotent; takes no new event, awaits the in-flight one at most graceMs (default stopGraceMs) */
  stop(graceMs?: number): Promise<void>
}

type BatchResult = { readonly status: 'empty' | 'progress' | 'retry' | 'stopped'; readonly recorded: number }

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done(): void {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
  })
}

const describe = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 160)

export function createTriageConsumer(deps: TriageConsumerDeps): TriageConsumer {
  const { bus } = deps
  const stopper = new AbortController()
  const attempts = new Map<number, number>()
  /** evaluated drafts whose recording failed, by event id */
  const unrecorded = new Map<number, DecisionDraft>()
  let stopping = false
  let abandoned = false
  let tail: Promise<unknown> = Promise.resolve()
  let loop: Promise<void> | null = null
  let stopPromise: Promise<void> | null = null

  const exclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn)
    tail = run.catch(() => undefined)
    return run
  }

  function record(draft: DecisionDraft): number {
    const id = insertDecision(deps.database, draft, deps.nowS())
    if (id !== null) deps.onDecision(draft, id)
    return id === null ? 0 : 1
  }

  /** Attempt 3 of a failing event: an internal_error decision, then move past it (Req 1.9). */
  function giveUp(eventId: number, messageId: number): number {
    const base = { kind: 'event' as const, event_id: eventId, message_id: messageId, replay_of: null, rules_version: deps.rulesVersion(), latency_ms: 0 }
    try {
      return record(skippedDraft(base, 'internal_error', `Evaluation failed ${MAX_ATTEMPTS} times`, null))
    } catch (err) {
      deps.log(`[triage] event ${eventId} abandoned after ${MAX_ATTEMPTS} failures (${describe(err)})`)
      return 0
    }
  }

  async function processBatch(): Promise<BatchResult> {
    if (stopping) return { status: 'stopped', recorded: 0 }
    const batch = bus.readEvents(TRIAGE_CONSUMER, { limit: BATCH_SIZE })
    if (batch.ackId === null) return { status: 'empty', recorded: 0 }
    let recorded = 0
    for (const ev of batch.events) {
      if (stopping) return { status: 'stopped', recorded }
      if (hasDecisionForEvent(deps.database, ev.id)) {
        bus.ack(TRIAGE_CONSUMER, ev.id)
        continue
      }
      try {
        // A draft whose recording failed is retried as is: the model is not asked twice.
        const draft = unrecorded.get(ev.id) ?? await deps.evaluate({ kind: 'event', event_id: ev.id, message_id: ev.message_id, replay_of: null })
        if (abandoned) return { status: 'stopped', recorded } // finished after the grace: not recorded, not acked
        unrecorded.set(ev.id, draft)
        recorded += record(draft)
        unrecorded.delete(ev.id)
        attempts.delete(ev.id)
      } catch (err) {
        const n = (attempts.get(ev.id) ?? 0) + 1
        attempts.set(ev.id, n)
        deps.log(`[triage] event ${ev.id} evaluation failed (attempt ${n} of ${MAX_ATTEMPTS}): ${describe(err)}`)
        if (n < MAX_ATTEMPTS) return { status: 'retry', recorded }
        attempts.delete(ev.id)
        unrecorded.delete(ev.id)
        if (abandoned) return { status: 'stopped', recorded }
        recorded += giveUp(ev.id, ev.message_id)
      }
      bus.ack(TRIAGE_CONSUMER, ev.id)
    }
    if (!stopping) bus.ack(TRIAGE_CONSUMER, batch.ackId)
    return { status: 'progress', recorded }
  }

  async function runLoop(): Promise<void> {
    while (!stopping) {
      // The wait starts before the read, so a signal during the read is not missed (Req 1.3).
      const waitAbort = new AbortController()
      const onStop = (): void => waitAbort.abort()
      stopper.signal.addEventListener('abort', onStop, { once: true })
      const waiter = bus.waitForEvents({ timeoutMs: deps.pollMs, signal: waitAbort.signal })
      let result: BatchResult
      try {
        result = await exclusive(processBatch)
      } catch (err) {
        deps.log(`[triage] consumer error: ${describe(err)}`)
        result = { status: 'retry', recorded: 0 }
      }
      if (result.status === 'empty') await waiter
      waitAbort.abort()
      stopper.signal.removeEventListener('abort', onStop)
      if (result.status === 'retry') await sleep(Math.min(deps.pollMs, 5000), stopper.signal)
    }
  }

  return {
    start() {
      if (loop !== null || stopping) return
      bus.registerConsumer(TRIAGE_CONSUMER)
      loop = runLoop()
    },
    async drain() {
      bus.registerConsumer(TRIAGE_CONSUMER)
      let total = 0
      for (;;) {
        const result = await exclusive(processBatch)
        total += result.recorded
        if (result.status === 'empty' || result.status === 'stopped') return total
      }
    },
    stop(graceMs) {
      if (stopPromise !== null) return stopPromise
      stopping = true
      stopper.abort()
      const grace = graceMs ?? deps.stopGraceMs ?? DEFAULT_STOP_GRACE_MS
      stopPromise = (async () => {
        let timer: NodeJS.Timeout | undefined
        const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, grace) })
        await Promise.race([Promise.all([tail, loop ?? Promise.resolve()]), expired])
        clearTimeout(timer)
        abandoned = true
      })()
      return stopPromise
    },
  }
}
