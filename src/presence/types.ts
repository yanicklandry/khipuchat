// The presence vocabulary and the downstream contract (PresenceSnapshot, PresenceView).
// Types only, plus the config error class. triage-agent and notifier re-check on any change.

export type DeviceRole = 'phone' | 'laptop'
export const DEVICE_ROLES: readonly DeviceRole[] = ['phone', 'laptop']

export type PresenceSource = 'owntracks' | 'report' | 'laptop-agent'
export const PRESENCE_SOURCES: readonly PresenceSource[] = ['owntracks', 'report', 'laptop-agent']

/** true = together, false = apart, 'unknown' = cannot tell (see unknown_reasons). */
export type TogetherState = boolean | 'unknown'

export type UnknownReason =
  | 'phone_missing'
  | 'laptop_missing'
  | 'phone_stale'
  | 'laptop_stale'
  | 'accuracy_too_low'

/** A validated fix ready to store. Only these fields are ever persisted (5.3). */
export interface NewFix {
  readonly device: DeviceRole
  /** -90..90 */
  readonly lat: number
  /** -180..180, never (0, 0) together with lat */
  readonly lon: number
  /** >= 0; null when the client did not send one */
  readonly accuracy_m: number | null
  /** fix time, unix seconds */
  readonly at: number
  /** unix seconds */
  readonly received_at: number
  readonly source: PresenceSource
  /** client device id (OwnTracks d / topic / tid), max 64 chars */
  readonly source_device: string | null
  /** IANA zone, validated */
  readonly tz: string | null
}

export interface StoredFix extends NewFix {
  readonly id: number
}

export interface DevicePresence {
  readonly role: DeviceRole
  readonly lat: number
  readonly lon: number
  readonly accuracy_m: number | null
  readonly at: number
  readonly received_at: number
  /** computed_at minus at, floored at 0 */
  readonly age_s: number
  readonly stale: boolean
  readonly source: PresenceSource
  readonly place: string | null
  readonly tz: string | null
}

export interface LocalTime {
  /** e.g. '2026-11-12T14:05:00-05:00' */
  readonly iso: string
  /** e.g. 'Thu 14:05' */
  readonly display: string
  /** IANA zone */
  readonly timezone: string
  readonly source: 'place' | 'report' | 'config' | 'server'
}

export interface PresenceThresholds {
  readonly together_distance_m: number
  readonly stale_after_s: Readonly<Record<DeviceRole, number>>
  readonly max_combined_accuracy_m: number
  /** 100, applied when accuracy_m is null */
  readonly default_accuracy_m: number
}

export interface PresenceSnapshot {
  /** unix seconds */
  readonly computed_at: number
  readonly together: TogetherState
  /** empty unless together === 'unknown' */
  readonly unknown_reasons: readonly UnknownReason[]
  /** whole metres when both fixes exist (fresh or stale), else null */
  readonly distance_m: number | null
  /** user place (7.2) */
  readonly place: string | null
  readonly local_time: LocalTime
  readonly phone: DevicePresence | null
  readonly laptop: DevicePresence | null
  /** roles that have a fix but it is stale */
  readonly stale: readonly DeviceRole[]
  readonly thresholds: PresenceThresholds
}

export type PresencePrecision = 'coarse' | 'precise'

export interface CoarseDevice {
  readonly role: DeviceRole
  readonly place: string | null
  readonly age_s: number
  readonly stale: boolean
}

export interface PresenceView {
  readonly precision: PresencePrecision
  readonly together: TogetherState
  readonly unknown_reasons: readonly UnknownReason[]
  /** coarse: rounded to nearest 50 */
  readonly distance_m: number | null
  readonly place: string | null
  readonly local_time: LocalTime
  /** DevicePresence only when precision === 'precise' */
  readonly phone: CoarseDevice | DevicePresence | null
  readonly laptop: CoarseDevice | DevicePresence | null
  readonly stale: readonly DeviceRole[]
  /** formatPresenceSummary of this view */
  readonly summary: string
  /** e.g. 'precise output is disabled (KHIPU_PRESENCE_LLM_PRECISION=coarse)' */
  readonly note?: string
}

/** Every invalid presence setting or place entry at once; each problem names it, never a secret value. */
export class PresenceConfigError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(`Invalid presence settings:\n${problems.map((p) => `  - ${p}`).join('\n')}`)
    this.name = 'PresenceConfigError'
    this.problems = problems
  }
}
