/** Pure rules for cycle gating, failure to health state mapping, and throttling. */
import type { AccountHealth } from '../../account-health'
import type { SlackSettings } from './settings'
import type { SlackBackend, SlackFailure } from './types'

export type CycleGate =
  | { readonly kind: 'proceed'; readonly validate: boolean }
  | { readonly kind: 'skip'; readonly reason: 'unhealthy_wait' }

/**
 * New credentials => validate (3.6). Needs re-auth or restricted with the same
 * credentials => skip until the re-check interval elapsed, then validate (3.4, 3.5).
 * Otherwise validate when the last identity check is missing or older than authCheckMs.
 * `stored.checkedAt` is unix seconds; `now`, `lastVerifiedAt` and intervals are ms.
 */
export function gateCycle(input: {
  readonly stored: AccountHealth | null
  readonly fingerprint: string
  readonly lastVerifiedAt: number | null
  readonly settings: SlackSettings
  readonly now: number
}): CycleGate {
  const { stored, fingerprint, lastVerifiedAt, settings, now } = input
  if (stored !== null && stored.fingerprint !== fingerprint) return { kind: 'proceed', validate: true }
  if (stored !== null && (stored.status === 'needs_reauth' || stored.status === 'restricted')) {
    if (now < stored.checkedAt * 1000 + settings.recheckMs) return { kind: 'skip', reason: 'unhealthy_wait' }
    return { kind: 'proceed', validate: true }
  }
  if (stored !== null && stored.status === 'misconfigured') return { kind: 'proceed', validate: true }
  const stale = lastVerifiedAt === null || now - lastVerifiedAt >= settings.authCheckMs
  return { kind: 'proceed', validate: stale }
}

/** null for rate_limited, deadline, transient, conversation and api failures (3.10). */
export function healthFromFailure(failure: SlackFailure): { status: 'needs_reauth' | 'restricted'; reason: string } | null {
  if (failure.kind === 'auth') return { status: 'needs_reauth', reason: failure.code }
  if (failure.kind === 'restricted') return { status: 'restricted', reason: failure.code }
  return null
}

export interface ThrottleTracker {
  readonly consecutive: number
}

export const NO_THROTTLE: ThrottleTracker = { consecutive: 0 }

/** Counts app-backend cycles in which every history read (at least one) was rate limited. */
export function nextThrottle(prev: ThrottleTracker, backend: SlackBackend, historyCalls: number, historyRateLimited: number): ThrottleTracker {
  if (backend !== 'app' || historyCalls === 0 || historyRateLimited < historyCalls) return NO_THROTTLE
  return { consecutive: prev.consecutive + 1 }
}

export function throttleStatus(t: ThrottleTracker, settings: SlackSettings): 'degraded' | 'ok' {
  return t.consecutive >= settings.degradedAfterCycles ? 'degraded' : 'ok'
}
