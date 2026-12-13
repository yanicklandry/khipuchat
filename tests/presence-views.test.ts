import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { DEFAULT_PRESENCE_CONFIG, type PresenceConfig } from '../src/presence/config'
import { handleGetPresence } from '../src/presence/query'
import { applyPresenceSchema } from '../src/presence/schema'
import { computeSnapshot } from '../src/presence/snapshot'
import { recordFix } from '../src/presence/store'
import type { DeviceRole, StoredFix } from '../src/presence/types'
import { PRECISE_DISABLED_NOTE, formatPresenceSummary, presenceForLlm, toView } from '../src/presence/views'

const NOW = Date.UTC(2026, 10, 12, 19, 5, 0) / 1000
const cfg: PresenceConfig = {
  ...DEFAULT_PRESENCE_CONFIG,
  places: [{ name: 'base', lat: 10, lon: 20, radius_m: 300, tz: 'America/Toronto' }],
}
const fixOf = (device: DeviceRole, over: Partial<StoredFix> = {}): StoredFix => ({
  id: 1,
  device,
  lat: 10.000123,
  lon: 20.000456,
  accuracy_m: 15,
  at: NOW - 120,
  received_at: NOW - 119,
  source: 'report',
  source_device: null,
  tz: 'America/Toronto',
  ...over,
})
const snap = (phone: StoredFix | null, laptop: StoredFix | null) =>
  computeSnapshot({ fixes: { phone, laptop }, config: cfg, nowS: NOW, serverTz: 'UTC' })

const together = snap(fixOf('phone'), fixOf('laptop', { lat: 10.000623 }))
const apart = snap(fixOf('phone'), fixOf('laptop', { lat: 10.0287, tz: null }))

/** Any of the stored coordinate digits in the serialized view. */
const leaksCoordinates = (value: unknown): boolean => /10\.000|20\.000|10\.028/.test(JSON.stringify(value))

describe('toView', () => {
  it('coarse omits coordinates, accuracy, receive time, source and timezone (9.1)', () => {
    const view = toView(apart, 'coarse')
    expect(view.precision).toBe('coarse')
    expect(view.phone).toEqual({ role: 'phone', place: 'base', age_s: 120, stale: false })
    expect(view.laptop).toEqual({ role: 'laptop', place: null, age_s: 120, stale: false })
    expect(leaksCoordinates(view)).toBe(false)
  })

  it('coarse rounds the distance to the nearest 50 m', () => {
    expect(apart.distance_m).toBe(3178)
    expect(toView(apart, 'coarse').distance_m).toBe(3200)
    expect(toView(together, 'coarse').distance_m).toBe(50)
  })

  it('precise keeps the device details and the exact distance (9.2)', () => {
    const view = toView(apart, 'precise')
    expect(view.phone).toEqual(apart.phone)
    expect(view.distance_m).toBe(3178)
  })
})

describe('presenceForLlm', () => {
  it('is coarse by default (9.1)', () => {
    expect(presenceForLlm(apart, cfg)).toEqual(toView(apart, 'coarse'))
  })

  it('downgrades a precise request without opt-in and says so (9.3)', () => {
    const view = presenceForLlm(apart, cfg, 'precise')
    expect(view.precision).toBe('coarse')
    expect(view.note).toBe(PRECISE_DISABLED_NOTE)
    expect(leaksCoordinates(view)).toBe(false)
  })

  it('is precise when the operator enabled it, unless coarse is asked for (9.2)', () => {
    const optIn = { ...cfg, llmPrecision: 'precise' as const }
    expect(presenceForLlm(apart, optIn)).toEqual(toView(apart, 'precise'))
    expect(presenceForLlm(apart, optIn, 'coarse')).toEqual(toView(apart, 'coarse'))
  })
})

describe('formatPresenceSummary (9.4)', () => {
  it('describes together, apart and unknown in one line', () => {
    expect(toView(together, 'coarse').summary).toBe('Phone and laptop together at base. Local time Thu 14:05 (America/Toronto).')
    expect(toView(apart, 'coarse').summary).toBe('Phone and laptop apart (about 3200 m); user at base. Local time Thu 14:05 (America/Toronto).')
    const unknown = snap(fixOf('phone', { lat: 30, lon: 40, tz: null }), fixOf('laptop', { at: NOW - 2 * 3600, tz: null }))
    expect(toView(unknown, 'coarse').summary).toBe('Presence unknown (laptop stale 2 h). User at no known place. Local time Thu 19:05 (UTC).')
    expect(toView(snap(null, null), 'coarse').summary).toBe(
      'Presence unknown (no phone fix, no laptop fix). User at no known place. Local time Thu 19:05 (UTC).',
    )
  })

  it('never contains coordinates, even for a precise view', () => {
    const view = toView(apart, 'precise')
    expect(leaksCoordinates(view.summary)).toBe(false)
    expect(formatPresenceSummary(view)).toBe(view.summary.replace("3200", "3178"))
  })
})

describe('handleGetPresence', () => {
  const db = new Database(':memory:')
  applyPresenceSchema(db)
  recordFix(db, fixOf('phone'), cfg.retention, NOW)
  recordFix(db, fixOf('laptop', { lat: 10.0287 }), cfg.retention, NOW)
  const now = () => new Date(NOW * 1000)
  const env = { KHIPU_PRESENCE_PLACES: 'base=10,20,300,America/Toronto' }

  it('llm and operator surfaces differ only in precision handling (8.1, 9.5)', () => {
    const llm = handleGetPresence({ surface: 'llm', precision: 'precise' }, { db, now, env })
    const operator = handleGetPresence({ surface: 'operator', precision: 'precise' }, { db, now, env })
    expect(llm).toMatchObject({ precision: 'coarse', note: PRECISE_DISABLED_NOTE })
    expect(operator).toMatchObject({ precision: 'precise', phone: { lat: 10.000123 } })
    expect(handleGetPresence({ surface: 'operator' }, { db, now, env })).toEqual(
      handleGetPresence({ surface: 'llm' }, { db, now, env }),
    )
  })

  it('returns the problem list instead of throwing on an invalid setting', () => {
    expect(handleGetPresence({ surface: 'llm' }, { db, now, env: { KHIPU_PRESENCE_LLM_PRECISION: 'all' } })).toEqual({
      error: 'presence_config',
      problems: ['KHIPU_PRESENCE_LLM_PRECISION must be coarse or precise'],
    })
  })
})
