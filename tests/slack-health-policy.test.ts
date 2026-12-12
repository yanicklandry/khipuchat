import { describe, it, expect } from 'vitest'
import { gateCycle, healthFromFailure, nextThrottle, throttleStatus, NO_THROTTLE } from '../src/platforms/slack/health-policy'
import { resolveSlackSettings } from '../src/platforms/slack/settings'
import type { AccountHealth } from '../src/account-health'

const settings = resolveSlackSettings({}, {}).settings
const NOW = 1_700_000_000_000
const health = (h: Partial<AccountHealth>): AccountHealth => ({
  platform: 'slack', account: 'a', status: 'ok', reason: null, detail: null, fingerprint: 'fp', changedAt: 0, checkedAt: NOW / 1000, seq: 1, ...h,
})

describe('gateCycle', () => {
  it('validates new credentials whatever the stored state', () => {
    expect(gateCycle({ stored: health({ status: 'needs_reauth' }), fingerprint: 'new', lastVerifiedAt: NOW, settings, now: NOW })).toEqual({ kind: 'proceed', validate: true })
  })
  it('skips an unhealthy account until the re-check interval elapsed, then validates', () => {
    const stored = health({ status: 'restricted', checkedAt: NOW / 1000 })
    expect(gateCycle({ stored, fingerprint: 'fp', lastVerifiedAt: null, settings, now: NOW + 60_000 })).toEqual({ kind: 'skip', reason: 'unhealthy_wait' })
    expect(gateCycle({ stored, fingerprint: 'fp', lastVerifiedAt: null, settings, now: NOW + 3_600_000 })).toEqual({ kind: 'proceed', validate: true })
  })
  it('validates when the identity check is missing or stale and not otherwise', () => {
    expect(gateCycle({ stored: null, fingerprint: 'fp', lastVerifiedAt: null, settings, now: NOW })).toEqual({ kind: 'proceed', validate: true })
    expect(gateCycle({ stored: health({}), fingerprint: 'fp', lastVerifiedAt: NOW - 1_800_000, settings, now: NOW })).toEqual({ kind: 'proceed', validate: true })
    expect(gateCycle({ stored: health({}), fingerprint: 'fp', lastVerifiedAt: NOW - 60_000, settings, now: NOW })).toEqual({ kind: 'proceed', validate: false })
  })
})

describe('healthFromFailure', () => {
  it('maps auth and restricted failures only', () => {
    expect(healthFromFailure({ kind: 'auth', code: 'invalid_auth' })).toEqual({ status: 'needs_reauth', reason: 'invalid_auth' })
    expect(healthFromFailure({ kind: 'restricted', code: 'enterprise_is_restricted' })).toEqual({ status: 'restricted', reason: 'enterprise_is_restricted' })
    expect(healthFromFailure({ kind: 'rate_limited', retryAfterMs: 1 })).toBeNull()
    expect(healthFromFailure({ kind: 'deadline' })).toBeNull()
    expect(healthFromFailure({ kind: 'transient', detail: 'x' })).toBeNull()
    expect(healthFromFailure({ kind: 'conversation', code: 'channel_not_found' })).toBeNull()
    expect(healthFromFailure({ kind: 'api', code: 'fatal_error' })).toBeNull()
  })
})

describe('throttle tracker', () => {
  it('goes degraded after N fully throttled app cycles and back after a clean one', () => {
    let t = NO_THROTTLE
    for (let i = 0; i < 2; i++) t = nextThrottle(t, 'app', 3, 3)
    expect(throttleStatus(t, settings)).toBe('ok')
    t = nextThrottle(t, 'app', 2, 2)
    expect(throttleStatus(t, settings)).toBe('degraded')
    t = nextThrottle(t, 'app', 2, 1)
    expect(throttleStatus(t, settings)).toBe('ok')
  })
  it('never counts the session backend or cycles without history reads', () => {
    expect(nextThrottle({ consecutive: 5 }, 'session', 3, 3).consecutive).toBe(0)
    expect(nextThrottle({ consecutive: 5 }, 'app', 0, 0).consecutive).toBe(0)
  })
})
