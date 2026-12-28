/**
 * Dates at the tool boundary: filters accept ISO 8601 as well as Unix seconds, and results carry an
 * ISO 8601 form beside each Unix value. The time zone is the server's (the `TZ` variable overrides it).
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?([Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/

/** Offset such as `Z`, `+08:00`, `-0500` or `+08` in seconds; undefined when it is out of range. */
function offsetSeconds(offset: string): number | undefined {
  if (offset === 'Z' || offset === 'z') return 0
  const hours = Number(offset.slice(1, 3))
  const minutes = offset.length > 3 ? Number(offset.slice(-2)) : 0
  if (hours > 23 || minutes > 59) return undefined
  return (offset.startsWith('-') ? -1 : 1) * (hours * 3600 + minutes * 60)
}

/** Unix seconds for an ISO 8601 date or date-time; undefined when it is not one. */
function parseIso(value: string, endOfDay: boolean): number | undefined {
  const match = ISO_DATE.exec(value)
  if (!match) return undefined
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] = match.slice(1, 7).map((part) => Number(part ?? 0))
  // Date rolls 30 February over to March, so compare what came out with what went in.
  const utc = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  const kept = utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day
    && utc.getUTCHours() === hour && utc.getUTCMinutes() === minute && utc.getUTCSeconds() === second
  if (!kept) return undefined
  if (match[7] !== undefined) {
    const offset = offsetSeconds(match[7])
    return offset === undefined ? undefined : utc.getTime() / 1000 - offset
  }
  // The next midnight minus a second, not 23:59:59 plus: a day with a clock change is not 24 hours long.
  if (match[4] === undefined && endOfDay) return new Date(year, month - 1, day + 1).getTime() / 1000 - 1
  return new Date(year, month - 1, day, hour, minute, second).getTime() / 1000
}

/**
 * A date argument in Unix seconds; absent or null is undefined. A date without a time is the start of
 * that day, or its last second with `endOfDay`. Throws on anything else: NaN would match nothing
 * without saying why.
 */
export function dateArg(args: Record<string, unknown>, name: string, endOfDay = false): number | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number' || typeof value === 'string') {
    const text = String(value).trim()
    // 2026 and 20261201 are far more likely dates than seconds in January or August 1970.
    if (/^-?\d+(\.\d+)?$/.test(text) && !/^(\d{4}|\d{8})$/.test(text)) return Number(text)
    const parsed = parseIso(text, endOfDay)
    if (parsed !== undefined) return parsed
  }
  throw new Error(`${name} must be Unix seconds or an ISO 8601 date such as 2026-12-01 or 2026-12-01T09:15:00+08:00`)
}

const pad = (value: number): string => String(value).padStart(2, '0')

/** Unix seconds as ISO 8601 in the server's time zone with its offset, e.g. `2026-12-26T09:15:00+08:00`. */
export function toIsoLocal(seconds: number): string | null {
  const date = new Date(seconds * 1000)
  if (Number.isNaN(date.getTime())) return null
  const offset = -date.getTimezoneOffset()
  const size = Math.abs(offset)
  const day = `${String(date.getFullYear()).padStart(4, '0')}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  return `${day}T${time}${offset < 0 ? '-' : '+'}${pad(Math.floor(size / 60))}:${pad(size % 60)}`
}

/** The fields of tool results that hold Unix seconds; `at` and `received_at` are in precise presence. */
const DATE_FIELDS: ReadonlySet<string> = new Set(['timestamp', 'first_message_date', 'last_message_date', 'at', 'received_at'])

/** A copy of a tool result with `<field>_iso` after every date field. The Unix values stay, for paging. */
export function withIsoDates(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withIsoDates)
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(value)) {
    out[key] = withIsoDates(field)
    if (DATE_FIELDS.has(key) && (typeof field === 'number' || field === null)) {
      out[`${key}_iso`] = field === null ? null : toIsoLocal(field)
    }
  }
  return out
}
