// Pure restart decision for the sync agent supervisor: no timers, no I/O.
import type { SyncAgentLimits } from './settings'

export interface RestartState {
  readonly consecutiveStartupFailures: number
}

export type SupervisorEvent =
  | { readonly kind: 'daemon-exited'; readonly runtimeMs: number; readonly stopRequested: boolean }
  | { readonly kind: 'spawn-failed'; readonly stopRequested: boolean }
  | { readonly kind: 'uptime-reached' }

export type PolicyDecision =
  | { readonly kind: 'restart'; readonly delayMs: number }
  | { readonly kind: 'give-up'; readonly failures: number }
  | { readonly kind: 'stop' }
  | { readonly kind: 'continue' }

export function decide(
  state: RestartState,
  event: SupervisorEvent,
  limits: Pick<SyncAgentLimits, 'startupWindowMs' | 'restartDelayMs' | 'maxConsecutiveStartupFailures'>,
): { readonly state: RestartState; readonly decision: PolicyDecision } {
  if (event.kind === 'uptime-reached') {
    return { state: { consecutiveStartupFailures: 0 }, decision: { kind: 'continue' } }
  }
  if (event.stopRequested) return { state, decision: { kind: 'stop' } }

  const restart: PolicyDecision = { kind: 'restart', delayMs: limits.restartDelayMs }
  if (event.kind === 'daemon-exited' && event.runtimeMs >= limits.startupWindowMs) {
    return { state: { consecutiveStartupFailures: 0 }, decision: restart }
  }

  const failures = state.consecutiveStartupFailures + 1
  return {
    state: { consecutiveStartupFailures: failures },
    decision: failures >= limits.maxConsecutiveStartupFailures ? { kind: 'give-up', failures } : restart,
  }
}
