// The `triage-agent` entry of the daemon services registry (D7, D13, D17). Type-only import
// of the registry: this is the only triage file that references it (D14).
import type { DaemonService, DaemonServiceContext, ServiceHandle } from '../daemon-services'
import { startTriage, type StartTriageOptions, type TriageHandle } from './runtime'

/** Upper bound for awaiting the in-flight evaluation on signal shutdown (Req 1.11). */
export const TRIAGE_STOP_GRACE_MS = 10_000

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined
  const promise = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, ms)) })
  return { promise, cancel: () => { clearTimeout(timer) } }
}

/**
 * 'once': evaluate pending live events until none remain or timeoutMs passes, then stop;
 * whatever is left stays unacknowledged for the next run.
 * 'watch': start no new evaluation; await the in-flight one at most min(timeoutMs, 10 s),
 * after which its draft is discarded unrecorded.
 * stop(): synchronous and idempotent.
 */
export function toServiceHandle(handle: TriageHandle, mode: DaemonServiceContext['mode']): ServiceHandle {
  return {
    async drain(timeoutMs) {
      if (mode === 'watch') {
        await handle.stop(Math.min(timeoutMs, TRIAGE_STOP_GRACE_MS))
        return
      }
      const bound = delay(timeoutMs)
      try {
        await Promise.race([handle.drain(), bound.promise])
      } finally {
        bound.cancel()
      }
      await handle.stop(0)
    },
    stop() {
      void handle.stop(0)
    },
  }
}

export function createTriageService(overrides: Omit<StartTriageOptions, 'env' | 'actionCatalog'> = {}): DaemonService {
  return {
    name: 'triage-agent',
    start(ctx) {
      const handle = startTriage({ ...overrides, env: ctx.env, actionCatalog: ctx.shared.actionCatalog })
      return handle === null ? null : toServiceHandle(handle, ctx.mode)
    },
  }
}

export const TRIAGE_SERVICE: DaemonService = createTriageService({ stopGraceMs: TRIAGE_STOP_GRACE_MS })
