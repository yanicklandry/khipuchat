// The user's local time from the first timezone source available: place, report, config, server.
// Intl only; no timezone-from-coordinates lookup (7.5).
import type { LocalTime } from './types'

export interface LocalTimeInput {
  readonly nowS: number
  readonly placeTz: string | null
  /** tz of the most recent fresh fix carrying one */
  readonly fixTz: string | null
  readonly defaultTz: string | null
  /** Intl.DateTimeFormat().resolvedOptions().timeZone */
  readonly serverTz: string
}

function pick(input: LocalTimeInput): { timezone: string; source: LocalTime['source'] } {
  if (input.placeTz) return { timezone: input.placeTz, source: 'place' }
  if (input.fixTz) return { timezone: input.fixTz, source: 'report' }
  if (input.defaultTz) return { timezone: input.defaultTz, source: 'config' }
  return { timezone: input.serverTz, source: 'server' }
}

/** '+HH:MM' / '-HH:MM' from Intl's longOffset ('GMT-05:00', or 'GMT' for UTC). */
function offsetOf(date: Date, timeZone: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(date)
    .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT'
  const match = /GMT([+-]\d{2}):?(\d{2})?/.exec(name)
  return match ? `${match[1]}:${match[2] ?? '00'}` : '+00:00'
}

export function resolveLocalTime(input: LocalTimeInput): LocalTime {
  const { timezone, source } = pick(input)
  const date = new Date(input.nowS * 1000)
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>
  const iso = `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:${parts['second']}${offsetOf(date, timezone)}`
  return { iso, display: `${parts['weekday']} ${parts['hour']}:${parts['minute']}`, timezone, source }
}
