// Pure route choice by urgency and presence (Req 4.1 to 4.5, 14.4).
import type { PresenceSnapshot } from '../presence/types'
import type { Urgency } from '../triage/types'
import type { TargetAvailability } from './config'
import type { PresenceState, RoutingConfig } from './types'

/** null (no snapshot or a read error) => 'unknown'; together true/false/'unknown'. */
export function presenceStateOf(snapshot: PresenceSnapshot | null): PresenceState {
  if (snapshot === null) return 'unknown'
  if (snapshot.together === true) return 'together'
  if (snapshot.together === false) return 'apart'
  return 'unknown'
}

/** Calls the reader; any error counts as no snapshot (4.3). */
export function readPresenceSafely(read: () => PresenceSnapshot | null): PresenceSnapshot | null {
  try {
    return read()
  } catch {
    return null
  }
}

export interface RouteChoice {
  /** e.g. 'critical', 'default.apart', 'by_urgency.high.together' */
  readonly name: string
  readonly targets: readonly string[]
}

export function chooseRoute(urgency: Urgency, presence: PresenceState, routing: RoutingConfig): RouteChoice {
  if (urgency === 'critical') return { name: 'critical', targets: routing.critical }
  const override = routing.by_urgency[urgency]
  if (override !== undefined) return { name: `by_urgency.${urgency}.${presence}`, targets: override[presence] }
  return { name: `default.${presence}`, targets: routing.default[presence] }
}

/** The route's targets that are available, in route order. */
export function availableTargets(choice: RouteChoice, availability: readonly TargetAvailability[]): readonly string[] {
  const ok = new Set(availability.filter((t) => t.available).map((t) => t.id))
  return choice.targets.filter((id) => ok.has(id))
}
