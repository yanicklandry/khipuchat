import { describe, expect, it } from 'vitest'
import { quietState, resolveZone } from '../src/notify/quiet-hours'
import { decideGate } from '../src/notify/gate'
import type { GateCounts } from '../src/notify/gate-counts'
import type { CollapseConfig, NotificationRow, QuietHoursConfig } from '../src/notify/types'
import { NOW_S, presenceSnapshot, zoned } from './fixtures/notify-fixtures'

const ALL_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const q = (start: string, end: string, over: Partial<QuietHoursConfig> = {}): QuietHoursConfig => ({ start, end, days: [...ALL_DAYS], timezone: 'Asia/Bangkok', ...over })
const BKK = 'Asia/Bangkok'

describe('quiet hours (Req 5.1, 5.5)', () => {
  it('evaluates a same-day window', () => {
    const cfg = q('13:00', '14:00')
    expect(quietState(cfg, BKK, zoned('2026-01-15T13:30', BKK))).toEqual({ active: true, endsAt: zoned('2026-01-15T14:00', BKK) })
    expect(quietState(cfg, BKK, zoned('2026-01-15T14:00', BKK)).active).toBe(false)
    expect(quietState(null, BKK, NOW_S)).toEqual({ active: false, endsAt: null })
  })

  it('evaluates a cross-midnight window on both sides', () => {
    const cfg = q('22:00', '07:00')
    expect(quietState(cfg, BKK, zoned('2026-01-15T23:10', BKK))).toEqual({ active: true, endsAt: zoned('2026-01-16T07:00', BKK) })
    expect(quietState(cfg, BKK, zoned('2026-01-16T03:00', BKK))).toEqual({ active: true, endsAt: zoned('2026-01-16T07:00', BKK) })
    expect(quietState(cfg, BKK, zoned('2026-01-16T12:00', BKK)).active).toBe(false)
  })

  it('limits by the weekday on which the window starts', () => {
    // 2026-01-16 is a Friday; a window on Fridays only covers Friday night into Saturday morning
    const cfg = q('22:00', '07:00', { days: ['fri'] })
    expect(quietState(cfg, BKK, zoned('2026-01-16T23:00', BKK)).active).toBe(true)
    expect(quietState(cfg, BKK, zoned('2026-01-17T03:00', BKK)).active).toBe(true)
    expect(quietState(cfg, BKK, zoned('2026-01-16T03:00', BKK)).active).toBe(false)
  })

  it('uses wall-clock times across a DST change day', () => {
    const NY = 'America/New_York'
    // 2026-03-08: clocks jump from 02:00 to 03:00 in New York
    const cfg = q('22:00', '07:00', { timezone: NY })
    const s = quietState(cfg, NY, zoned('2026-03-07T23:00', NY))
    expect(s.active).toBe(true)
    expect(s.endsAt).toBe(Date.parse('2026-03-08T11:00:00Z') / 1000)
    expect(s.endsAt! - zoned('2026-03-07T23:00', NY)).toBe(7 * 3600)
  })

  it('resolves the zone: presence, then default, then server', () => {
    const presence = q('22:00', '07:00', { timezone: 'presence' })
    expect(resolveZone(presence, presenceSnapshot(true, 'Europe/Paris'), 'Asia/Tokyo', 'UTC')).toBe('Europe/Paris')
    expect(resolveZone(presence, null, 'Asia/Tokyo', 'UTC')).toBe('Asia/Tokyo')
    expect(resolveZone(presence, null, null, 'UTC')).toBe('UTC')
    const serverOnly = { ...presenceSnapshot(true, 'America/Chicago'), local_time: { iso: '', display: '', timezone: 'America/Chicago', source: 'server' as const } }
    expect(resolveZone(presence, serverOnly, 'Asia/Tokyo', 'UTC')).toBe('Asia/Tokyo')
    expect(resolveZone(q('22:00', '07:00'), presenceSnapshot(true, 'Europe/Paris'), null, 'UTC')).toBe(BKK)
  })
})

const CFG: CollapseConfig = { dedupe_window_s: 600, burst_window_s: 300, burst_max: 2, hourly_limit: 20 }
const NONE: GateCounts = { duplicateWithinWindow: false, burstCount: 0, burstWindowStart: null, hourlyCount: 0, hourlyOldest: null }
const QUIET_OFF = { active: false, endsAt: null }
const QUIET_ON = { active: true, endsAt: NOW_S + 3600 }
const row = (over: Partial<NotificationRow> = {}): NotificationRow => ({ kind: 'verdict', urgency: 'normal', released: false, collapse_key: 'chat:3', ...over } as NotificationRow)

describe('delivery gate (Req 5.2, 5.3, 6.1 to 6.4)', () => {
  it('queues by default and always for test rows', () => {
    expect(decideGate(row(), NONE, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
    expect(decideGate(row({ kind: 'test' }), { ...NONE, duplicateWithinWindow: true, hourlyCount: 99 }, QUIET_ON, CFG, NOW_S)).toEqual({ kind: 'queue' })
  })

  it('suppresses duplicates unless released', () => {
    expect(decideGate(row(), { ...NONE, duplicateWithinWindow: true }, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'suppress', reason: 'duplicate' })
    expect(decideGate(row({ released: true }), { ...NONE, duplicateWithinWindow: true }, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
  })

  it('defers non-critical rows in quiet hours to the window end, critical rows pass', () => {
    expect(decideGate(row(), NONE, QUIET_ON, CFG, NOW_S)).toEqual({ kind: 'defer', bucket: 'quiet', releaseAt: NOW_S + 3600 })
    expect(decideGate(row({ released: true }), NONE, QUIET_ON, CFG, NOW_S)).toEqual({ kind: 'defer', bucket: 'quiet', releaseAt: NOW_S + 3600 })
    expect(decideGate(row({ urgency: 'critical' }), NONE, QUIET_ON, CFG, NOW_S)).toEqual({ kind: 'queue' })
  })

  it('defers a burst to its bucket, critical included', () => {
    const counts = { ...NONE, burstCount: 2, burstWindowStart: NOW_S - 100 }
    expect(decideGate(row(), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'defer', bucket: 'burst:chat:3', releaseAt: NOW_S + 200 })
    expect(decideGate(row({ urgency: 'critical' }), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'defer', bucket: 'burst:chat:3', releaseAt: NOW_S + 200 })
    expect(decideGate(row(), { ...counts, burstCount: 1 }, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
    expect(decideGate(row({ released: true }), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
  })

  it('defers past the hourly limit to the rate bucket, except critical and released', () => {
    const counts = { ...NONE, hourlyCount: 20, hourlyOldest: NOW_S - 1000 }
    expect(decideGate(row(), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'defer', bucket: 'rate', releaseAt: NOW_S + 2600 })
    expect(decideGate(row({ urgency: 'critical' }), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
    expect(decideGate(row({ released: true }), counts, QUIET_OFF, CFG, NOW_S)).toEqual({ kind: 'queue' })
  })
})
