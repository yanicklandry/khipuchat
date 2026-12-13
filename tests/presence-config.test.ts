import { describe, it, expect } from 'vitest'
import {
  DEFAULT_PRESENCE_CONFIG,
  isValidTimeZone,
  resolvePresenceConfig,
  resolveReporterConfig,
} from '../src/presence/config'
import { PresenceConfigError } from '../src/presence/types'

function problemsOf(fn: () => unknown): readonly string[] {
  try {
    fn()
  } catch (err) {
    if (err instanceof PresenceConfigError) return err.problems
    throw err
  }
  throw new Error('expected a PresenceConfigError')
}

describe('resolvePresenceConfig', () => {
  it('uses the defaults on an empty environment (6.4)', () => {
    const cfg = resolvePresenceConfig({})
    expect(cfg).toEqual(DEFAULT_PRESENCE_CONFIG)
    expect(cfg.thresholds).toEqual({
      together_distance_m: 200,
      stale_after_s: { phone: 10_800, laptop: 1_800 },
      max_combined_accuracy_m: 1000,
      default_accuracy_m: 100,
    })
    expect(cfg.retention).toEqual({ maxCount: 50, maxAgeS: 604_800 })
    expect(cfg.llmPrecision).toBe('coarse')
  })

  it('treats empty values as unset', () => {
    expect(resolvePresenceConfig({ KHIPU_PRESENCE_TOGETHER_M: '  ', KHIPU_PRESENCE_PLACES: '' })).toEqual(DEFAULT_PRESENCE_CONFIG)
  })

  it('reads every setting', () => {
    const cfg = resolvePresenceConfig({
      KHIPU_PRESENCE_TOGETHER_M: '150',
      KHIPU_PRESENCE_STALE_PHONE_MIN: '60',
      KHIPU_PRESENCE_STALE_LAPTOP_MIN: '15',
      KHIPU_PRESENCE_MAX_ACCURACY_M: '500',
      KHIPU_PRESENCE_RETENTION_COUNT: '10',
      KHIPU_PRESENCE_RETENTION_DAYS: '2',
      KHIPU_PRESENCE_TIMEZONE: 'Europe/Paris',
      KHIPU_PRESENCE_PHONE_DEVICE: 'phone1',
      KHIPU_PRESENCE_LLM_PRECISION: 'precise',
      KHIPU_PRESENCE_PLACES: 'base=10.0,20.0,150,Africa/Ndjamena; work = 10.5,20.5,300',
    })
    expect(cfg.thresholds.together_distance_m).toBe(150)
    expect(cfg.thresholds.stale_after_s).toEqual({ phone: 3600, laptop: 900 })
    expect(cfg.thresholds.max_combined_accuracy_m).toBe(500)
    expect(cfg.retention).toEqual({ maxCount: 10, maxAgeS: 172_800 })
    expect(cfg.defaultTimeZone).toBe('Europe/Paris')
    expect(cfg.phoneDevice).toBe('phone1')
    expect(cfg.llmPrecision).toBe('precise')
    expect(cfg.places).toEqual([
      { name: 'base', lat: 10, lon: 20, radius_m: 150, tz: 'Africa/Ndjamena' },
      { name: 'work', lat: 10.5, lon: 20.5, radius_m: 300, tz: null },
    ])
  })

  it.each([
    ['KHIPU_PRESENCE_TOGETHER_M', '0'],
    ['KHIPU_PRESENCE_TOGETHER_M', '12.5'],
    ['KHIPU_PRESENCE_STALE_PHONE_MIN', 'abc'],
    ['KHIPU_PRESENCE_STALE_LAPTOP_MIN', '-5'],
    ['KHIPU_PRESENCE_MAX_ACCURACY_M', '0'],
    ['KHIPU_PRESENCE_RETENTION_COUNT', '10001'],
    ['KHIPU_PRESENCE_RETENTION_DAYS', '366'],
    ['KHIPU_PRESENCE_TIMEZONE', 'Mars/Olympus'],
    ['KHIPU_PRESENCE_LLM_PRECISION', 'exact'],
    ['KHIPU_PRESENCE_PHONE_DEVICE', 'x'.repeat(65)],
  ])('names %s when it is %s (6.6)', (name, value) => {
    const problems = problemsOf(() => resolvePresenceConfig({ [name]: value }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain(name)
  })

  it('reports every problem at once', () => {
    const problems = problemsOf(() =>
      resolvePresenceConfig({ KHIPU_PRESENCE_TOGETHER_M: 'x', KHIPU_PRESENCE_LLM_PRECISION: 'x', KHIPU_PRESENCE_PLACES: 'bad' }),
    )
    expect(problems).toHaveLength(3)
  })

  it.each([
    ['no equals sign', 'base 10,20,100', 'entry 1'],
    ['an invalid name', '!base=10,20,100', 'entry 1'],
    ['missing radius', 'base=10,20', 'entry 1 ("base")'],
    ['a bad latitude', 'base=91,20,100', 'invalid latitude'],
    ['a bad longitude', 'base=10,abc,100', 'invalid longitude'],
    ['a radius under 10', 'base=10,20,5', 'radius_m'],
    ['an invalid timezone', 'base=10,20,100,Nowhere/Land', 'invalid timezone'],
    ['a duplicate name', 'base=10,20,100;BASE=11,21,100', 'entry 2 ("BASE") duplicates'],
  ])('rejects a place with %s (7.4)', (_name, places, fragment) => {
    const problems = problemsOf(() => resolvePresenceConfig({ KHIPU_PRESENCE_PLACES: places }))
    expect(problems.join('\n')).toContain('KHIPU_PRESENCE_PLACES')
    expect(problems.join('\n')).toContain(fragment)
  })
})

describe('isValidTimeZone', () => {
  it('accepts IANA zones and rejects anything else', () => {
    expect(isValidTimeZone('America/Toronto')).toBe(true)
    expect(isValidTimeZone('UTC')).toBe(true)
    expect(isValidTimeZone('Mars/Olympus')).toBe(false)
    expect(isValidTimeZone('')).toBe(false)
    expect(isValidTimeZone(' UTC')).toBe(false)
    expect(isValidTimeZone('+05:00')).toBe(false)
    expect(isValidTimeZone('-0330')).toBe(false)
    expect(isValidTimeZone('america/new_york')).toBe(false)
    expect(isValidTimeZone('Etc/UTC')).toBe(true)
  })
})

describe('resolveReporterConfig', () => {
  const TOKEN = 'secret-token-value-1234567890abcdef'

  it('reads url, token, interval and the tool path', () => {
    expect(
      resolveReporterConfig({
        KHIPU_PRESENCE_URL: 'https://khipu.example.com',
        KHIPU_PRESENCE_TOKEN: TOKEN,
        KHIPU_PRESENCE_INTERVAL_MIN: '10',
        KHIPU_CORELOCATIONCLI: '/opt/homebrew/bin/CoreLocationCLI',
      }),
    ).toEqual({ url: 'https://khipu.example.com', token: TOKEN, intervalMin: 10, coreLocationBin: '/opt/homebrew/bin/CoreLocationCLI' })
  })

  it('defaults the interval to 5 minutes', () => {
    expect(resolveReporterConfig({ KHIPU_PRESENCE_URL: 'https://h', KHIPU_PRESENCE_TOKEN: TOKEN }).intervalMin).toBe(5)
  })

  it('requires an interval that divides 60', () => {
    const problems = problemsOf(() =>
      resolveReporterConfig({ KHIPU_PRESENCE_URL: 'https://h', KHIPU_PRESENCE_TOKEN: TOKEN, KHIPU_PRESENCE_INTERVAL_MIN: '7' }),
    )
    expect(problems).toEqual([expect.stringContaining('KHIPU_PRESENCE_INTERVAL_MIN must divide 60')])
  })

  it('names missing settings, never the token', () => {
    expect(problemsOf(() => resolveReporterConfig({}))).toEqual([
      expect.stringContaining('KHIPU_PRESENCE_URL'),
      expect.stringContaining('KHIPU_PRESENCE_TOKEN'),
    ])
    const problems = problemsOf(() =>
      resolveReporterConfig({ KHIPU_PRESENCE_URL: 'ftp://x', KHIPU_PRESENCE_TOKEN: TOKEN, KHIPU_CORELOCATIONCLI: 'relative/bin' }),
    )
    expect(problems.join('\n')).not.toContain(TOKEN)
    expect(problems).toHaveLength(2)
  })

  it('is not needed by the server settings', () => {
    expect(() => resolvePresenceConfig({})).not.toThrow()
  })
})
