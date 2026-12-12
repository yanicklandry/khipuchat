// Presence settings (KHIPU_PRESENCE_*). The env is always passed in: this file is in the
// ingress module's import closure, so it never reads the global environment (D4). Every
// setting, named places included, is an inline env value; no data file is read (D5).
import {
  PresenceConfigError,
  type PresencePrecision,
  type PresenceThresholds,
} from './types'

export interface NamedPlace {
  /** /^[a-z0-9][a-z0-9 _-]{0,31}$/i, unique case-insensitively */
  readonly name: string
  readonly lat: number
  readonly lon: number
  /** 10..100000 */
  readonly radius_m: number
  readonly tz: string | null
}

export interface PresenceConfig {
  readonly thresholds: PresenceThresholds
  readonly places: readonly NamedPlace[]
  readonly defaultTimeZone: string | null
  readonly retention: { readonly maxCount: number; readonly maxAgeS: number }
  readonly phoneDevice: string | null
  readonly llmPrecision: PresencePrecision
}

export interface ReporterConfig {
  readonly url: string
  readonly token: string
  readonly intervalMin: number
  readonly coreLocationBin: string | null
}

const DEFAULT_ACCURACY_M = 100
const PLACE_NAME = /^[a-z0-9][a-z0-9 _-]{0,31}$/i
const DEVICE_ID_MAX = 64

export const DEFAULT_PRESENCE_CONFIG: PresenceConfig = {
  thresholds: {
    together_distance_m: 200,
    stale_after_s: { phone: 180 * 60, laptop: 30 * 60 },
    max_combined_accuracy_m: 1000,
    default_accuracy_m: DEFAULT_ACCURACY_M,
  },
  places: [],
  defaultTimeZone: null,
  retention: { maxCount: 50, maxAgeS: 7 * 86_400 },
  phoneDevice: null,
  llmPrecision: 'coarse',
}

/**
 * An IANA zone name as written in the tz database. Intl throws RangeError on an unknown
 * zone, but also accepts offsets ('+05:00') and any letter case ('america/new_york'):
 * both are refused here. Links such as 'GMT' or 'Etc/UTC' stay valid.
 */
export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.trim() === '' || tz !== tz.trim()) return false
  if (/^[+-]|^\d|:/.test(tz)) return false
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone
    // Same name in another case: a mistyped name that Intl silently corrected.
    return resolved === tz || resolved.toLowerCase() !== tz.toLowerCase()
  } catch {
    return false
  }
}

/** Unset and empty (after trim) both mean "use the default". */
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function integerSetting(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = read(env, name)
  if (raw === undefined) return fallback
  const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer from ${min} to ${max}`)
    return fallback
  }
  return value
}

function finiteNumber(text: string): number | null {
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null
  const value = Number(text)
  return Number.isFinite(value) ? value : null
}

/** One `name=lat,lon,radius_m[,tz]` entry; problems name the entry by position and name. */
function parsePlace(entry: string, index: number, problems: string[]): NamedPlace | null {
  const label = `KHIPU_PRESENCE_PLACES entry ${index + 1}`
  const eq = entry.indexOf('=')
  if (eq < 0) {
    problems.push(`${label} must look like name=lat,lon,radius_m[,timezone]`)
    return null
  }
  const name = entry.slice(0, eq).trim()
  const parts = entry.slice(eq + 1).split(',').map((p) => p.trim())
  const where = PLACE_NAME.test(name) ? `${label} ("${name}")` : label
  const before = problems.length

  if (!PLACE_NAME.test(name)) problems.push(`${label} has an invalid name (letters, digits, space, _ or -, up to 32)`)
  if (parts.length < 3 || parts.length > 4) {
    problems.push(`${where} must have lat,lon,radius_m and an optional timezone`)
    return null
  }
  const lat = finiteNumber(parts[0])
  const lon = finiteNumber(parts[1])
  const radius = finiteNumber(parts[2])
  const tz = parts[3] === undefined || parts[3] === '' ? null : parts[3]
  if (lat === null || lat < -90 || lat > 90) problems.push(`${where} has an invalid latitude`)
  if (lon === null || lon < -180 || lon > 180) problems.push(`${where} has an invalid longitude`)
  if (radius === null || radius < 10 || radius > 100_000) problems.push(`${where} radius_m must be from 10 to 100000`)
  if (tz !== null && !isValidTimeZone(tz)) problems.push(`${where} has an invalid timezone`)
  if (problems.length > before || lat === null || lon === null || radius === null) return null
  return { name, lat, lon, radius_m: radius, tz }
}

function parsePlaces(raw: string | undefined, problems: string[]): NamedPlace[] {
  if (raw === undefined) return []
  const places: NamedPlace[] = []
  const seen = new Set<string>()
  raw
    .split(';')
    .map((e) => e.trim())
    .forEach((entry, index) => {
      if (entry === '') return
      const place = parsePlace(entry, index, problems)
      if (!place) return
      const key = place.name.toLowerCase()
      if (seen.has(key)) {
        problems.push(`KHIPU_PRESENCE_PLACES entry ${index + 1} ("${place.name}") duplicates another place name`)
        return
      }
      seen.add(key)
      places.push(place)
    })
  return places
}

/** Throws PresenceConfigError listing every problem. `env` is required (D4). */
export function resolvePresenceConfig(env: NodeJS.ProcessEnv): PresenceConfig {
  const problems: string[] = []
  const d = DEFAULT_PRESENCE_CONFIG
  const together = integerSetting(env, 'KHIPU_PRESENCE_TOGETHER_M', d.thresholds.together_distance_m, 1, 100_000, problems)
  const stalePhone = integerSetting(env, 'KHIPU_PRESENCE_STALE_PHONE_MIN', 180, 1, 10_080, problems)
  const staleLaptop = integerSetting(env, 'KHIPU_PRESENCE_STALE_LAPTOP_MIN', 30, 1, 10_080, problems)
  const maxAccuracy = integerSetting(env, 'KHIPU_PRESENCE_MAX_ACCURACY_M', d.thresholds.max_combined_accuracy_m, 1, 1_000_000, problems)
  const retentionCount = integerSetting(env, 'KHIPU_PRESENCE_RETENTION_COUNT', d.retention.maxCount, 1, 10_000, problems)
  const retentionDays = integerSetting(env, 'KHIPU_PRESENCE_RETENTION_DAYS', 7, 1, 365, problems)
  const places = parsePlaces(read(env, 'KHIPU_PRESENCE_PLACES'), problems)

  const defaultTimeZone = read(env, 'KHIPU_PRESENCE_TIMEZONE') ?? null
  if (defaultTimeZone !== null && !isValidTimeZone(defaultTimeZone)) {
    problems.push('KHIPU_PRESENCE_TIMEZONE is not a valid IANA timezone name')
  }

  const phoneDevice = read(env, 'KHIPU_PRESENCE_PHONE_DEVICE') ?? null
  if (phoneDevice !== null && phoneDevice.length > DEVICE_ID_MAX) {
    problems.push(`KHIPU_PRESENCE_PHONE_DEVICE must be at most ${DEVICE_ID_MAX} characters`)
  }

  const precisionRaw = read(env, 'KHIPU_PRESENCE_LLM_PRECISION') ?? 'coarse'
  if (precisionRaw !== 'coarse' && precisionRaw !== 'precise') {
    problems.push('KHIPU_PRESENCE_LLM_PRECISION must be coarse or precise')
  }

  if (problems.length > 0) throw new PresenceConfigError(problems)
  return {
    thresholds: {
      together_distance_m: together,
      stale_after_s: { phone: stalePhone * 60, laptop: staleLaptop * 60 },
      max_combined_accuracy_m: maxAccuracy,
      default_accuracy_m: DEFAULT_ACCURACY_M,
    },
    places,
    defaultTimeZone,
    retention: { maxCount: retentionCount, maxAgeS: retentionDays * 86_400 },
    phoneDevice,
    llmPrecision: precisionRaw === 'precise' ? 'precise' : 'coarse',
  }
}

/** Laptop-only settings, resolved separately so the server never requires them. Never echoes the token. */
export function resolveReporterConfig(env: NodeJS.ProcessEnv): ReporterConfig {
  const problems: string[] = []
  const url = read(env, 'KHIPU_PRESENCE_URL')
  if (url === undefined) {
    problems.push('KHIPU_PRESENCE_URL is not set (the ingress base URL, e.g. https://khipu.example.com)')
  } else {
    let parsed: URL | null = null
    try {
      parsed = new URL(url)
    } catch {
      parsed = null
    }
    if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
      problems.push('KHIPU_PRESENCE_URL must be an http(s) URL')
    }
  }
  const token = read(env, 'KHIPU_PRESENCE_TOKEN')
  if (token === undefined) problems.push('KHIPU_PRESENCE_TOKEN is not set')

  const intervalMin = integerSetting(env, 'KHIPU_PRESENCE_INTERVAL_MIN', 5, 1, 60, problems)
  if (60 % intervalMin !== 0) problems.push('KHIPU_PRESENCE_INTERVAL_MIN must divide 60 (1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30 or 60)')

  const coreLocationBin = read(env, 'KHIPU_CORELOCATIONCLI') ?? null
  if (coreLocationBin !== null && !coreLocationBin.startsWith('/')) {
    problems.push('KHIPU_CORELOCATIONCLI must be an absolute path')
  }

  if (problems.length > 0 || url === undefined || token === undefined) throw new PresenceConfigError(problems)
  return { url, token, intervalMin, coreLocationBin }
}
