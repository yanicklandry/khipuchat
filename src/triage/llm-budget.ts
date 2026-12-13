// Hourly cap on triage model calls, as a sliding one-hour window (Req 7.6).

export interface LlmBudget {
  /** true and counts the call when under the cap; false when the cap is reached */
  tryConsume(nowMs: number): boolean
  used(nowMs: number): number
}

export const BUDGET_WINDOW_MS = 3_600_000

export function createLlmBudget(maxPerHour: number): LlmBudget {
  const calls: number[] = []
  const prune = (nowMs: number): void => {
    while (calls.length > 0 && calls[0] <= nowMs - BUDGET_WINDOW_MS) calls.shift()
  }
  return {
    tryConsume(nowMs) {
      prune(nowMs)
      if (calls.length >= maxPerHour) return false
      calls.push(nowMs)
      return true
    },
    used(nowMs) {
      prune(nowMs)
      return calls.length
    },
  }
}
