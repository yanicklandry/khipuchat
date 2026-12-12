/**
 * Per-method request spacing for one Slack account (one adapter instance), at about
 * 80 percent of Slack's per-workspace tier limits, with Retry-After penalties.
 */

export type SlackMethod =
  | 'auth.test' | 'users.conversations' | 'conversations.history'
  | 'conversations.replies' | 'conversations.info' | 'users.info'

export const METHOD_PER_MINUTE: Readonly<Record<SlackMethod, number>> = {
  'auth.test': 20,
  'users.conversations': 40,
  'conversations.history': 40,
  'conversations.replies': 40,
  'conversations.info': 40,
  'users.info': 80,
}

export interface Clock {
  now(): number
  sleep(ms: number): Promise<void>
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms))),
}

export interface RateLimiter {
  /** Waits for a slot; returns 'deadline' without waiting when the slot is later than deadline (epoch ms). */
  acquire(method: SlackMethod, deadline: number | null): Promise<'ok' | 'deadline'>
  /** Blocks the method until now + ms (from Retry-After). */
  penalize(method: SlackMethod, ms: number): void
}

export function createRateLimiter(clock: Clock, perMinute: Partial<Record<SlackMethod, number>> = {}): RateLimiter {
  const nextSlot = new Map<SlackMethod, number>()
  const blockedUntil = new Map<SlackMethod, number>()
  const spacing = (method: SlackMethod): number => {
    const rate = perMinute[method] ?? METHOD_PER_MINUTE[method]
    return rate > 0 ? 60_000 / rate : 0
  }

  return {
    async acquire(method, deadline) {
      const now = clock.now()
      const slot = Math.max(now, nextSlot.get(method) ?? 0, blockedUntil.get(method) ?? 0)
      if (deadline !== null && slot > deadline) return 'deadline'
      // Reserve the slot before waiting so concurrent callers queue behind it.
      nextSlot.set(method, slot + spacing(method))
      if (slot > now) await clock.sleep(slot - now)
      return 'ok'
    },
    penalize(method, ms) {
      const until = clock.now() + Math.max(0, ms)
      blockedUntil.set(method, Math.max(blockedUntil.get(method) ?? 0, until))
    },
  }
}
