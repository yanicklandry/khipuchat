/**
 * Slack timestamp helpers. Slack ts values are strings like "1700000000.000100";
 * comparing them as floats loses the fraction, so compare seconds then fraction.
 */

function split(ts: string): [bigint, bigint] {
  const [secPart = '0', fracPart = ''] = ts.split('.')
  const sec = /^\d+$/.test(secPart) ? BigInt(secPart) : 0n
  // Pad the fraction to a fixed width so "1.5" and "1.500000" compare equal.
  const frac = fracPart.replace(/\D/g, '').padEnd(9, '0').slice(0, 9)
  return [sec, BigInt(frac || '0')]
}

/** Negative when a < b, 0 when equal, positive when a > b. */
export function compareTs(a: string, b: string): number {
  const [as, af] = split(a)
  const [bs, bf] = split(b)
  if (as !== bs) return as < bs ? -1 : 1
  if (af !== bf) return af < bf ? -1 : 1
  return 0
}

/** The later of two timestamps; null counts as older than any value. */
export function maxTs(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return compareTs(a, b) >= 0 ? a : b
}

/** Whole epoch seconds of a Slack ts. */
export function tsToEpochSeconds(ts: string): number {
  return Number(split(ts)[0])
}
