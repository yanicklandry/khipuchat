import { describe, it, expect } from 'vitest'
import { distanceMeters, resolvePlace } from '../src/presence/geo'
import { resolveLocalTime } from '../src/presence/local-time'
import type { NamedPlace } from '../src/presence/config'

const within = (actual: number, expected: number, ratio = 0.005): void => {
  expect(Math.abs(actual - expected) / expected).toBeLessThan(ratio)
}

describe('distanceMeters', () => {
  it('matches known city-pair distances within 0.5 percent (6.5)', () => {
    // Public reference figures for city centres.
    within(distanceMeters({ lat: 48.8566, lon: 2.3522 }, { lat: 51.5074, lon: -0.1278 }), 343_500)
    within(distanceMeters({ lat: 40.7128, lon: -74.006 }, { lat: 34.0522, lon: -118.2437 }), 3_936_000)
    within(distanceMeters({ lat: -33.8688, lon: 151.2093 }, { lat: 35.6762, lon: 139.6503 }), 7_820_000)
  })

  it('is zero for the same point and symmetric', () => {
    const a = { lat: 10, lon: 20 }
    const b = { lat: 10.001, lon: 20.001 }
    expect(distanceMeters(a, a)).toBe(0)
    expect(distanceMeters(a, b)).toBeCloseTo(distanceMeters(b, a), 6)
  })
})

describe('resolvePlace', () => {
  const places: NamedPlace[] = [
    { name: 'base', lat: 10, lon: 20, radius_m: 200, tz: null },
    { name: 'annex', lat: 10.001, lon: 20, radius_m: 200, tz: null },
    { name: 'far', lat: 11, lon: 21, radius_m: 100, tz: null },
  ]

  it('returns the nearest containing place (7.1)', () => {
    expect(resolvePlace({ lat: 10.0001, lon: 20 }, places)?.name).toBe('base')
    expect(resolvePlace({ lat: 10.0009, lon: 20 }, places)?.name).toBe('annex')
  })

  it('returns null outside every radius', () => {
    expect(resolvePlace({ lat: 12, lon: 22 }, places)).toBeNull()
    expect(resolvePlace({ lat: 10, lon: 20 }, [])).toBeNull()
  })

  it('breaks ties by name', () => {
    const twins: NamedPlace[] = [
      { name: 'zeta', lat: 10, lon: 20, radius_m: 50, tz: null },
      { name: 'alpha', lat: 10, lon: 20, radius_m: 50, tz: null },
    ]
    expect(resolvePlace({ lat: 10, lon: 20 }, twins)?.name).toBe('alpha')
  })

  it('counts a point exactly on the radius as inside', () => {
    const p = { lat: 10.001, lon: 20 }
    const d = distanceMeters(p, { lat: 10, lon: 20 })
    expect(resolvePlace(p, [{ name: 'edge', lat: 10, lon: 20, radius_m: d, tz: null }])?.name).toBe('edge')
  })
})

describe('resolveLocalTime', () => {
  // 2026-11-12T19:05:00Z, a Thursday
  const nowS = Date.UTC(2026, 10, 12, 19, 5, 0) / 1000
  const base = { nowS, placeTz: null, fixTz: null, defaultTz: null, serverTz: 'UTC' }

  it('uses the place timezone first (7.3)', () => {
    expect(resolveLocalTime({ ...base, placeTz: 'America/Toronto', fixTz: 'Europe/Paris', defaultTz: 'Asia/Tokyo' })).toEqual({
      iso: '2026-11-12T14:05:00-05:00',
      display: 'Thu 14:05',
      timezone: 'America/Toronto',
      source: 'place',
    })
  })

  it('then the fix timezone, then the configured one, then the server one', () => {
    expect(resolveLocalTime({ ...base, fixTz: 'Europe/Paris', defaultTz: 'Asia/Tokyo' })).toMatchObject({
      iso: '2026-11-12T20:05:00+01:00',
      timezone: 'Europe/Paris',
      source: 'report',
    })
    expect(resolveLocalTime({ ...base, defaultTz: 'Asia/Tokyo' })).toMatchObject({
      iso: '2026-11-13T04:05:00+09:00',
      display: 'Fri 04:05',
      source: 'config',
    })
    expect(resolveLocalTime(base)).toMatchObject({ iso: '2026-11-12T19:05:00+00:00', source: 'server', timezone: 'UTC' })
  })

  it('handles half-hour offsets', () => {
    expect(resolveLocalTime({ ...base, defaultTz: 'Asia/Kolkata' }).iso).toBe('2026-11-13T00:35:00+05:30')
  })
})
