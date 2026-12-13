// The one place that decides how much location detail leaves a snapshot (9.1 to 9.5).
import type { PresenceConfig } from './config'
import type {
  CoarseDevice,
  DevicePresence,
  PresencePrecision,
  PresenceSnapshot,
  PresenceView,
  UnknownReason,
} from './types'

export const PRECISE_DISABLED_NOTE = 'precise output is disabled (KHIPU_PRESENCE_LLM_PRECISION=coarse)'
const COARSE_DISTANCE_STEP_M = 50

const coarseDevice = (d: DevicePresence | null): CoarseDevice | null =>
  d === null ? null : { role: d.role, place: d.place, age_s: d.age_s, stale: d.stale }

const roundDistance = (m: number | null): number | null =>
  m === null ? null : Math.round(m / COARSE_DISTANCE_STEP_M) * COARSE_DISTANCE_STEP_M

/** '45 min', '2 h', '3 d' */
export function formatAge(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return 'under 1 min'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${hours} h`
  return `${Math.floor(hours / 24)} d`
}

function reasonText(reason: UnknownReason, view: PresenceView): string {
  switch (reason) {
    case 'phone_missing':
      return 'no phone fix'
    case 'laptop_missing':
      return 'no laptop fix'
    case 'phone_stale':
      return `phone stale ${formatAge(view.phone?.age_s ?? 0)}`
    case 'laptop_stale':
      return `laptop stale ${formatAge(view.laptop?.age_s ?? 0)}`
    case 'accuracy_too_low':
      return 'accuracy too low'
  }
}

/** One line: together state, place, local time. Never coordinates, even for precise views. */
export function formatPresenceSummary(view: Omit<PresenceView, 'summary'>): string {
  const at = view.place === null ? 'no known place' : view.place
  const time = `Local time ${view.local_time.display} (${view.local_time.timezone}).`
  if (view.together === true) {
    const where = view.place === null ? ', user at no known place' : ` at ${view.place}`
    return `Phone and laptop together${where}. ${time}`
  }
  if (view.together === false) {
    const distance = view.distance_m === null ? '' : ` (about ${view.distance_m} m)`
    return `Phone and laptop apart${distance}; user at ${at}. ${time}`
  }
  const reasons = view.unknown_reasons.map((r) => reasonText(r, view as PresenceView)).join(', ')
  return `Presence unknown (${reasons}). User at ${at}. ${time}`
}

/** Coarse: drop lat, lon, accuracy_m, received_at, source, tz from devices; distance to the nearest 50 m. */
export function toView(snapshot: PresenceSnapshot, precision: PresencePrecision): PresenceView {
  const precise = precision === 'precise'
  const base = {
    precision,
    together: snapshot.together,
    unknown_reasons: snapshot.unknown_reasons,
    distance_m: precise ? snapshot.distance_m : roundDistance(snapshot.distance_m),
    place: snapshot.place,
    local_time: snapshot.local_time,
    phone: precise ? snapshot.phone : coarseDevice(snapshot.phone),
    laptop: precise ? snapshot.laptop : coarseDevice(snapshot.laptop),
    stale: snapshot.stale,
  }
  return { ...base, summary: formatPresenceSummary(base) }
}

/** LLM-bound view: precise only when the operator enabled it; a precise request without opt-in gets coarse plus a note. */
export function presenceForLlm(
  snapshot: PresenceSnapshot,
  cfg: PresenceConfig,
  requested?: PresencePrecision,
): PresenceView {
  if (cfg.llmPrecision === 'precise') return toView(snapshot, requested ?? 'precise')
  const view = toView(snapshot, 'coarse')
  return requested === 'precise' ? { ...view, note: PRECISE_DISABLED_NOTE } : view
}
