// Pure quiet-hours evaluation in a time zone, DST-safe through Intl wall-clock times (Req 5.1,
// 5.5). A window with start > end crosses midnight; the day check uses the weekday on which
// the window starts.
import type { PresenceSnapshot } from '../presence/types'
import type { QuietHoursConfig, Weekday } from './types'

export interface QuietState { readonly active: boolean; readonly endsAt: number | null }

const DAY_NAMES: readonly Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** presence zone (when configured as 'presence'), else the configured zone, else the default, else the server zone. */
export function resolveZone(cfg: QuietHoursConfig, presence: PresenceSnapshot | null, defaultZone: string | null, serverZone: string): string {
  if (cfg.timezone !== 'presence') return cfg.timezone
  const fromPresence = presence?.local_time.source === 'server' ? null : presence?.local_time.timezone
  return fromPresence ?? defaultZone ?? serverZone
}

interface Wall { y: number; mo: number; d: number; h: number; mi: number }

function wallClock(epochMs: number, zone: string): Wall {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  }).formatToParts(new Date(epochMs))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute') }
}

/** Unix seconds of a wall-clock time in a zone (the later instant when a DST gap skips it). */
export function zonedToEpoch(w: Wall, zone: string): number {
  const guess = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi)
  let t = guess
  for (let i = 0; i < 3; i++) {
    const seen = wallClock(t, zone)
    const seenMs = Date.UTC(seen.y, seen.mo - 1, seen.d, seen.h, seen.mi)
    const next = t + (guess - seenMs)
    if (next === t) break
    t = next
  }
  return Math.floor(t / 1000)
}

const weekday = (y: number, mo: number, d: number): Weekday => DAY_NAMES[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()]

function addDays(w: Wall, days: number): Wall {
  const dt = new Date(Date.UTC(w.y, w.mo - 1, w.d + days))
  return { ...w, y: dt.getUTCFullYear(), mo: dt.getUTCMonth() + 1, d: dt.getUTCDate() }
}

const minutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

export function quietState(cfg: QuietHoursConfig | null, zone: string, nowS: number): QuietState {
  if (cfg === null) return { active: false, endsAt: null }
  const now = wallClock(nowS * 1000, zone)
  const m = now.h * 60 + now.mi
  const start = minutes(cfg.start)
  const end = minutes(cfg.end)
  const endAt = (day: Wall): number => zonedToEpoch({ ...day, h: Math.floor(end / 60), mi: end % 60 }, zone)
  const allowed = (day: Wall): boolean => cfg.days.includes(weekday(day.y, day.mo, day.d))
  if (start < end) {
    return m >= start && m < end && allowed(now) ? { active: true, endsAt: endAt(now) } : { active: false, endsAt: null }
  }
  if (m >= start && allowed(now)) return { active: true, endsAt: endAt(addDays(now, 1)) }
  if (m < end && allowed(addDays(now, -1))) return { active: true, endsAt: endAt(now) }
  return { active: false, endsAt: null }
}
