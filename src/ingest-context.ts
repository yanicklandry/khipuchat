/**
 * Origin scope for message storage: which sync path (live or backfill) is storing
 * messages right now, carried through async adapter code with AsyncLocalStorage.
 * No database access and no logging here, so adapters may import it safely.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { EventOrigin, IngestOutcome, IngestStats, InsertResult } from './event-types'

interface IngestScope {
  readonly origin: EventOrigin
  open: boolean
  readonly stats: IngestStats
  readonly parent: IngestScope | null
}

const storage = new AsyncLocalStorage<IngestScope>()

function emptyStats(): IngestStats {
  return { inserted: 0, updated: 0, unchanged: 0, liveEvents: 0, backfillEvents: 0, maxEventId: null }
}

/**
 * Runs `fn` inside a fresh scope with the given origin. A scope opened inside an
 * open scope (a Slack workspace backfill inside a daemon cycle) is nested: its
 * origin applies until it closes and its stats roll up into every open ancestor.
 * Never rejects: resolves with the result or the error, plus the scope's stats.
 */
export async function runIngest<T>(origin: EventOrigin, fn: () => Promise<T>): Promise<IngestOutcome<T>> {
  const scope: IngestScope = { origin, open: true, stats: emptyStats(), parent: openScope() }
  try {
    const result = await storage.run(scope, fn)
    return { ok: true, result, stats: scope.stats }
  } catch (error) {
    return { ok: false, error, stats: scope.stats }
  } finally {
    scope.open = false
  }
}

/** The innermost scope that is still open: a closed inner scope gives way to its open outer scope. */
function openScope(): IngestScope | null {
  let scope: IngestScope | null = storage.getStore() ?? null
  while (scope !== null && !scope.open) scope = scope.parent
  return scope
}

/** The open scope's origin; `backfill` when no scope is open (importers, tests, late callbacks). */
export function currentOrigin(): EventOrigin {
  return openScope()?.origin ?? 'backfill'
}

function addTo(stats: IngestStats, result: InsertResult, origin: EventOrigin): void {
  stats[result.outcome]++
  if (result.outcome !== 'inserted' || result.eventId === null) return
  if (origin === 'live') stats.liveEvents++
  else stats.backfillEvents++
  stats.maxEventId = stats.maxEventId === null ? result.eventId : Math.max(stats.maxEventId, result.eventId)
}

/** Counts a store result in the open scope and every still-open enclosing scope; no-op without one. */
export function recordInsert(result: InsertResult, origin: EventOrigin): void {
  let scope = openScope()
  while (scope !== null) {
    if (scope.open) addTo(scope.stats, result, origin)
    scope = scope.parent
  }
}
