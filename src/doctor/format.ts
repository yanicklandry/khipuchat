// Text helpers shared by the doctor checks. No import, so every check can use them.

const HOUR_MS = 3_600_000

/** "45 min", "5 h", "12 d". */
export function formatAge(ms: number): string {
  if (ms < HOUR_MS) return `${Math.max(0, Math.floor(ms / 60_000))} min`
  if (ms < 48 * HOUR_MS) return `${Math.floor(ms / HOUR_MS)} h`
  return `${Math.floor(ms / (24 * HOUR_MS))} d`
}
