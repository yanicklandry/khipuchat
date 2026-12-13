// The feed port both intakes read through, and the shared batch loop (Req 4.1, 4.2, 4.4, 11.4):
// one record at a time, ack per record, retry a failing record on the next tick, and after the
// third failure record it as an internal error and move past it.
export interface FeedPort<R> {
  /** registers the consumer from the newest record on first use (Req 4.2); returns the position */
  register(): number
  read(limit: number): { readonly records: readonly R[]; readonly ackId: number | null }
  ack(id: number): number
}

export const BATCH = 50
export const MAX_ATTEMPTS = 3

export interface Intake { processBatch(): number }

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error')

export function createIntake<R>(deps: {
  readonly name: string
  readonly feed: FeedPort<R>
  readonly idOf: (record: R) => number
  readonly handle: (record: R) => void
  /** records the failure (an internal_error row); its own throw is logged and ignored */
  readonly giveUp: (record: R) => void
  readonly log: (line: string) => void
}): Intake {
  const attempts = new Map<number, number>()
  let registered = false
  return {
    processBatch(): number {
      if (!registered) { deps.feed.register(); registered = true }
      const batch = deps.feed.read(BATCH)
      let done = 0
      for (const record of batch.records) {
        const id = deps.idOf(record)
        try {
          deps.handle(record)
        } catch (err) {
          const n = (attempts.get(id) ?? 0) + 1
          attempts.set(id, n)
          deps.log(`[actions] ${deps.name} ${id} failed (attempt ${n} of ${MAX_ATTEMPTS}): ${errName(err)}`)
          if (n < MAX_ATTEMPTS) return done
          try { deps.giveUp(record) } catch (e) { deps.log(`[actions] ${deps.name} ${id} could not be recorded: ${errName(e)}`) }
        }
        attempts.delete(id)
        deps.feed.ack(id)
        done += 1
      }
      if (batch.ackId !== null) deps.feed.ack(batch.ackId)
      return done
    },
  }
}
