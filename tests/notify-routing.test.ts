import { describe, expect, it } from 'vitest'
import { availableTargets, chooseRoute, presenceStateOf, readPresenceSafely } from '../src/notify/routing'
import { availabilityOf } from '../src/notify/config'
import { ALL_SECRETS, fakePresenceReader, fileConfig, presenceSnapshot } from './fixtures/notify-fixtures'

const routing = fileConfig().routing

describe('routing (Req 4.1 to 4.5, 14.4)', () => {
  it('maps presence snapshots, null and errors', () => {
    expect(presenceStateOf(presenceSnapshot(true))).toBe('together')
    expect(presenceStateOf(presenceSnapshot(false))).toBe('apart')
    expect(presenceStateOf(presenceSnapshot('unknown'))).toBe('unknown')
    expect(presenceStateOf(null)).toBe('unknown')
    expect(presenceStateOf(readPresenceSafely(fakePresenceReader('throw')))).toBe('unknown')
  })

  it('covers every urgency and presence combination', () => {
    const table: Record<string, string> = {}
    for (const u of ['low', 'normal', 'high', 'critical'] as const) {
      for (const p of ['together', 'apart', 'unknown'] as const) table[`${u}.${p}`] = chooseRoute(u, p, routing).targets.join(',')
    }
    for (const u of ['low', 'normal', 'high']) {
      expect(table[`${u}.together`]).toBe('laptop,tg')
      expect(table[`${u}.apart`]).toBe('phone,tg')
      expect(table[`${u}.unknown`]).toBe('phone,tg')
    }
    for (const p of ['together', 'apart', 'unknown']) expect(table[`critical.${p}`]).toBe('critical,phone')
    expect(chooseRoute('normal', 'apart', routing).name).toBe('default.apart')
  })

  it('uses per-urgency overrides but never for critical', () => {
    const r = fileConfig({ routing: { ...routing, by_urgency: { high: { together: ['tg'], apart: ['critical'], unknown: ['phone'] } } } }).routing
    expect(chooseRoute('high', 'apart', r)).toEqual({ name: 'by_urgency.high.apart', targets: ['critical'] })
    expect(chooseRoute('normal', 'apart', r).targets).toEqual(['phone', 'tg'])
    expect(chooseRoute('critical', 'together', r).targets).toEqual(['critical', 'phone'])
  })

  it('filters out unavailable targets, possibly to none', () => {
    const file = fileConfig()
    const none = availabilityOf(file, { ...ALL_SECRETS, pushover: null })
    expect(availableTargets(chooseRoute('critical', 'apart', routing), none)).toEqual(['phone'])
    const allGone = availabilityOf(file, { ...ALL_SECRETS, pushover: null, telegramBotToken: null }).map((t) => (t.channel === 'ntfy' ? { ...t, available: false } : t))
    expect(availableTargets(chooseRoute('normal', 'apart', routing), allGone)).toEqual([])
  })
})
