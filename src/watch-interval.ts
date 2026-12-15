// The daemon's per-platform polling interval. Kept out of watch.ts, which opens the
// archive and starts the daemon on import.
import type { Platform } from './platforms/types'

export const DEFAULT_INTERVAL_MS = 300_000 // 5 minutes

/** WATCH_INTERVAL_<PLATFORM>_MS; a hyphen in a plugin platform name becomes "_". */
export function intervalEnvKey(platform: Platform): string {
  return `WATCH_INTERVAL_${platform.toUpperCase().replace(/-/g, '_')}_MS`
}

/**
 * Returns the polling interval in ms for the given platform: a valid
 * WATCH_INTERVAL_<PLATFORM>_MS wins, then the adapter's own default, then 5 minutes.
 */
export function getIntervalMs(platform: Platform, adapterDefault?: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[intervalEnvKey(platform)]
  if (raw !== undefined) {
    const parsed = parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (adapterDefault !== undefined && Number.isFinite(adapterDefault) && adapterDefault > 0) {
    return Math.floor(adapterDefault)
  }
  return DEFAULT_INTERVAL_MS
}
