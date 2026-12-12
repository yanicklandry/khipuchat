// The presence snapshot: together / apart / unknown, distance, place and local time,
// computed from the current fix per role. computeSnapshot is pure; getPresence only reads.
import type Database from 'better-sqlite3-multiple-ciphers'
import { resolvePresenceConfig, type PresenceConfig } from './config'
import { distanceMeters, resolvePlace } from './geo'
import { resolveLocalTime } from './local-time'
import { latestFixes } from './store'
import type {
  DevicePresence,
  DeviceRole,
  PresenceSnapshot,
  StoredFix,
  TogetherState,
  UnknownReason,
} from './types'

export interface ComputeInput {
  readonly fixes: Readonly<Record<DeviceRole, StoredFix | null>>
  readonly config: PresenceConfig
  readonly nowS: number
  readonly serverTz: string
}

export interface GetPresenceOptions {
  /** default () => new Date() */
  readonly now?: () => Date
  /** default resolvePresenceConfig(env) */
  readonly config?: PresenceConfig
  /** default process.env (snapshot.ts is outside the ingress closure) */
  readonly env?: NodeJS.ProcessEnv
}

export const serverTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

function device(fix: StoredFix | null, config: PresenceConfig, nowS: number): DevicePresence | null {
  if (!fix) return null
  const age = Math.max(0, nowS - fix.at)
  return {
    role: fix.device,
    lat: fix.lat,
    lon: fix.lon,
    accuracy_m: fix.accuracy_m,
    at: fix.at,
    received_at: fix.received_at,
    age_s: age,
    stale: nowS - fix.at > config.thresholds.stale_after_s[fix.device],
    source: fix.source,
    place: resolvePlace(fix, config.places)?.name ?? null,
    tz: fix.tz,
  }
}

/** Pure: no I/O, no network. */
export function computeSnapshot({ fixes, config, nowS, serverTz }: ComputeInput): PresenceSnapshot {
  const t = config.thresholds
  const phone = device(fixes.phone, config, nowS)
  const laptop = device(fixes.laptop, config, nowS)

  // Fixed order: phone_missing, phone_stale, laptop_missing, laptop_stale, accuracy_too_low.
  const reasons: UnknownReason[] = []
  if (!phone) reasons.push('phone_missing')
  else if (phone.stale) reasons.push('phone_stale')
  if (!laptop) reasons.push('laptop_missing')
  else if (laptop.stale) reasons.push('laptop_stale')

  const distance = phone && laptop ? distanceMeters(phone, laptop) : null
  let together: TogetherState = 'unknown'
  if (reasons.length === 0 && phone && laptop && distance !== null) {
    const accSum = (phone.accuracy_m ?? t.default_accuracy_m) + (laptop.accuracy_m ?? t.default_accuracy_m)
    if (accSum > t.max_combined_accuracy_m) reasons.push('accuracy_too_low')
    else together = distance <= t.together_distance_m + accSum
  }

  const fresh = [phone, laptop].filter((d): d is DevicePresence => d !== null && !d.stale)
  const userDevice = phone && !phone.stale ? phone : laptop && !laptop.stale ? laptop : null
  const place = userDevice?.place ?? null
  const placeTz = place === null ? null : (config.places.find((p) => p.name === place)?.tz ?? null)
  const fixTz = fresh.filter((d) => d.tz !== null).sort((a, b) => b.at - a.at)[0]?.tz ?? null

  return {
    computed_at: nowS,
    together,
    unknown_reasons: reasons,
    distance_m: distance === null ? null : Math.round(distance),
    place,
    local_time: resolveLocalTime({ nowS, placeTz, fixTz, defaultTz: config.defaultTimeZone, serverTz }),
    phone,
    laptop,
    stale: [phone, laptop].filter((d): d is DevicePresence => d !== null && d.stale).map((d) => d.role),
    thresholds: t,
  }
}

/** Reads latestFixes(db) and computes the snapshot. Read-only. Throws PresenceConfigError. */
export function getPresence(db: Database.Database, opts: GetPresenceOptions = {}): PresenceSnapshot {
  const config = opts.config ?? resolvePresenceConfig(opts.env ?? process.env)
  const nowS = Math.floor((opts.now ?? (() => new Date()))().getTime() / 1000)
  return computeSnapshot({ fixes: latestFixes(db), config, nowS, serverTz: serverTimeZone() })
}
