import { describe, it, expect } from 'vitest'
import { DEFAULT_PRESENCE_CONFIG, type PresenceConfig } from '../src/presence/config'
import { parseOwnTracks, parseReport, resolveOwnTracksDevice } from '../src/presence/payloads'

const NOW = 1_800_000_000
const cfg = DEFAULT_PRESENCE_CONFIG
const location = (extra: Record<string, unknown> = {}) => ({
  _type: 'location',
  lat: 10.1234,
  lon: 20.5678,
  acc: 12,
  tst: NOW - 30,
  tid: 'ph',
  topic: 'owntracks/user/phone1',
  batt: 80,
  BSSID: 'aa:bb',
  SSID: 'home-net',
  inregions: ['x'],
  alt: 50,
  vel: 3,
  conn: 'w',
  ...extra,
})

describe('parseOwnTracks', () => {
  it('keeps only the persisted fields of a location (1.1, 5.3)', () => {
    expect(parseOwnTracks({ body: location() }, cfg, NOW)).toEqual({
      kind: 'fix',
      fix: {
        device: 'phone',
        lat: 10.1234,
        lon: 20.5678,
        accuracy_m: 12,
        at: NOW - 30,
        received_at: NOW,
        source: 'owntracks',
        source_device: 'phone1',
        tz: null,
      },
    })
  })

  it('stores a missing accuracy as null', () => {
    const parsed = parseOwnTracks({ body: location({ acc: undefined }) }, cfg, NOW)
    expect(parsed.kind === 'fix' && parsed.fix.accuracy_m).toBeNull()
  })

  it.each(['transition', 'waypoint', 'lwt', 'status', 'card', 'cmd'])('ignores a %s message (1.3)', (type) => {
    expect(parseOwnTracks({ body: { _type: type, lat: 1, lon: 1 } }, cfg, NOW)).toEqual({
      kind: 'ignored',
      reason: 'not-location',
      type,
    })
  })

  it('ignores an encrypted message, an empty body and a body without a type (1.3)', () => {
    expect(parseOwnTracks({ body: { _type: 'encrypted', data: 'x' } }, cfg, NOW)).toMatchObject({ kind: 'ignored', reason: 'encrypted' })
    expect(parseOwnTracks({ body: undefined }, cfg, NOW)).toEqual({ kind: 'ignored', reason: 'empty' })
    expect(parseOwnTracks({ body: {} }, cfg, NOW)).toEqual({ kind: 'ignored', reason: 'empty' })
    expect(parseOwnTracks({ body: { lat: 1 } }, cfg, NOW)).toMatchObject({ kind: 'ignored', reason: 'not-location' })
    expect(parseOwnTracks({ body: [location()] }, cfg, NOW)).toMatchObject({ kind: 'ignored', reason: 'not-location' })
  })

  it.each([
    ['missing lat', { lat: undefined }, 'lat'],
    ['string lat', { lat: '10.1' }, 'lat'],
    ['missing lon', { lon: undefined }, 'lon'],
    ['lat out of range', { lat: 90.5 }, 'lat'],
    ['lon out of range', { lon: -180.5 }, 'lon'],
    ['zero-zero coordinates', { lat: 0, lon: 0 }, 'lat'],
    ['missing tst', { tst: undefined }, 'tst'],
    ['tst six minutes ahead', { tst: NOW + 360 }, 'tst'],
    ['negative accuracy', { acc: -1 }, 'acc'],
  ])('rejects %s naming the field (1.4)', (_name, extra, field) => {
    const parsed = parseOwnTracks({ body: location(extra) }, cfg, NOW)
    expect(parsed).toMatchObject({ kind: 'invalid', error: { field } })
  })

  it('accepts a fix up to five minutes ahead', () => {
    expect(parseOwnTracks({ body: location({ tst: NOW + 300 }) }, cfg, NOW).kind).toBe('fix')
  })

  it('ignores a fix older than the retention age', () => {
    expect(parseOwnTracks({ body: location({ tst: NOW - 8 * 86_400 }) }, cfg, NOW)).toMatchObject({ kind: 'ignored', reason: 'too-old' })
  })

  it('resolves the device from header, query, topic, then tid (1.6)', () => {
    const body = location()
    expect(resolveOwnTracksDevice({ body, deviceHeader: 'hdr', deviceQuery: 'qry' })).toBe('hdr')
    expect(resolveOwnTracksDevice({ body, deviceQuery: 'qry' })).toBe('qry')
    expect(resolveOwnTracksDevice({ body })).toBe('phone1')
    expect(resolveOwnTracksDevice({ body: { ...body, topic: undefined } })).toBe('ph')
    expect(resolveOwnTracksDevice({ body: { _type: 'location' } })).toBeNull()
    expect(resolveOwnTracksDevice({ body, deviceHeader: 'x'.repeat(100) })).toHaveLength(64)
  })

  it('ignores other devices when a phone id is configured (1.7)', () => {
    const only: PresenceConfig = { ...cfg, phoneDevice: 'phone1' }
    expect(parseOwnTracks({ body: location() }, only, NOW).kind).toBe('fix')
    expect(parseOwnTracks({ body: location(), deviceHeader: 'tablet' }, only, NOW)).toEqual({
      kind: 'ignored',
      reason: 'unknown-device',
      type: 'location',
      device: 'tablet',
    })
  })
})

describe('parseReport', () => {
  const report = (extra: Record<string, unknown> = {}) => ({ device: 'laptop', lat: 10.2, lon: 20.3, ...extra })

  it('records a role with defaults: fix time = receive time, source report (2.1, 2.2)', () => {
    expect(parseReport(report(), cfg, NOW)).toEqual({
      kind: 'fix',
      fix: {
        device: 'laptop',
        lat: 10.2,
        lon: 20.3,
        accuracy_m: null,
        at: NOW,
        received_at: NOW,
        source: 'report',
        source_device: null,
        tz: null,
      },
    })
  })

  it('keeps the optional fields and drops the rest', () => {
    const parsed = parseReport(
      report({ accuracy_m: 35, at: NOW - 10, tz: 'Europe/Paris', source: 'laptop-agent', device_id: 'mac', battery: 5 }),
      cfg,
      NOW,
    )
    expect(parsed).toEqual({
      kind: 'fix',
      fix: {
        device: 'laptop',
        lat: 10.2,
        lon: 20.3,
        accuracy_m: 35,
        at: NOW - 10,
        received_at: NOW,
        source: 'laptop-agent',
        source_device: 'mac',
        tz: 'Europe/Paris',
      },
    })
  })

  it.each([
    ['a non-object body', null, 'body'],
    ['an unknown role', report({ device: 'watch' }), 'device'],
    ['zero-zero', report({ lat: 0, lon: 0 }), 'lat'],
    ['lon out of range', report({ lon: 200 }), 'lon'],
    ['negative accuracy', report({ accuracy_m: -3 }), 'accuracy_m'],
    ['an invalid timezone', report({ tz: 'Nowhere/Land' }), 'tz'],
    ['a future fix time', report({ at: NOW + 301 }), 'at'],
    ['an unknown source', report({ source: 'owntracks' }), 'source'],
    ['a long device id', report({ device_id: 'x'.repeat(65) }), 'device_id'],
  ])('rejects %s naming the field (2.3)', (_name, body, field) => {
    expect(parseReport(body, cfg, NOW)).toMatchObject({ kind: 'invalid', error: { field } })
  })

  it('reports a fix older than the retention age as too old (2.4)', () => {
    expect(parseReport(report({ at: NOW - 7 * 86_400 - 1 }), cfg, NOW)).toEqual({ kind: 'ignored', reason: 'too-old' })
  })
})
