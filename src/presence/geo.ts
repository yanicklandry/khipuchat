// Pure distance and place containment. No I/O, no network, no dataset (7.5).
import type { NamedPlace } from './config'

const EARTH_RADIUS_M = 6_371_008.8

export interface Point {
  readonly lat: number
  readonly lon: number
}

const rad = (deg: number): number => (deg * Math.PI) / 180

/** Haversine great-circle distance in metres. */
export function distanceMeters(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat)
  const dLon = rad(b.lon - a.lon)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** Nearest place whose radius contains the point (distance <= radius_m); ties by name. Null when none. */
export function resolvePlace(point: Point, places: readonly NamedPlace[]): NamedPlace | null {
  let best: NamedPlace | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const place of places) {
    const d = distanceMeters(point, place)
    if (d > place.radius_m) continue
    if (d < bestDistance || (d === bestDistance && best !== null && place.name < best.name)) {
      best = place
      bestDistance = d
    }
  }
  return best
}
