// The store readiness check: a side-effect-free renderer expression, how its answers are
// classified, the wait policy and the progress wording. No timers here (see ready-wait.ts).
// Read-only: never touches network, decryption or write modules.
import type { CheckOutcome, WaitPolicy } from './ready-wait'
import type { ImportError, Result, WaitProgress } from './types'

export const READ_FNS = ['getUserId', 'getMe', 'getConversations', 'getMessageFromConversationByLimit'] as const
/** Marker embedded in the expression (lets tests route fake answers). */
export const PROBE_MARK = '/*khipu:probe*/'

/** Answer of PROBE, decoded from JSON. */
export interface ProbeAnswer {
  /** The loader has booted (push replaced). */
  loader: boolean
  /** require.c.XS0u exists with l === true. */
  loaded: boolean
  /** Needed pieces absent from an available loader or store: "module cache", "default export", or READ_FNS names. */
  missing: string[]
}

// Never requires XS0u: the webpack 4 loader caches a module before running its factory, so
// requiring it too early would leave it empty for the rest of the page session. Nothing is
// pushed until boot has replaced push. After boot, one helper module hands back `require`;
// it stays cached, so later checks get the same function.
export const PROBE = `${PROBE_MARK}(() => {
  const answer = (loader, loaded, missing) => JSON.stringify({ loader, loaded, missing });
  const jsonp = window.webpackJsonp;
  if (!jsonp || jsonp.push === Array.prototype.push) return answer(false, false, []);
  const req = jsonp.push([['khipu-probe'], { 'khipu-require': (m, e, r) => { m.exports = r } }, [['khipu-require']]]);
  if (!req || !req.c) return answer(true, false, ['module cache']);
  const mod = req.c.XS0u;
  if (!mod || mod.l !== true) return answer(true, false, []);
  const store = mod.exports && mod.exports.default;
  if (!store) return answer(true, true, ['default export']);
  return answer(true, true, ${JSON.stringify(READ_FNS)}.filter(f => typeof store[f] !== 'function'));
})()`

/** Store policy passed to waitFor. */
export const STORE_WAIT: WaitPolicy = { budgetMs: 180_000, intervalMs: 2_000, firstNoticeMs: 10_000, noticeEveryMs: 30_000 }

/** Turns one evaluation of PROBE into a wait outcome. */
export function classifyProbe(r: Result<ProbeAnswer>, zaloVersion: string | null): CheckOutcome<true> {
  const unrecognised = (detail: string): CheckOutcome<true> =>
    ({ status: 'failed', error: { kind: 'shape_unrecognised', step: 'shape', detail, zaloVersion } })
  if (!r.ok) return classifyFailure(r.error, unrecognised)

  const { loader, loaded, missing } = r.value
  if (missing.length > 0) {
    const what = missing.includes('module cache') ? 'loader pieces' : 'store functions'
    return unrecognised(`missing ${what}: ${missing.join(', ')}`)
  }
  if (loaded) return { status: 'ready', value: true }
  return { status: 'pending', note: loader ? 'store module not loaded yet' : 'module loader not started' }
}

function classifyFailure(error: ImportError, unrecognised: (detail: string) => CheckOutcome<true>): CheckOutcome<true> {
  if (error.kind === 'attach_failed') {
    if (error.cause === 'exception') return { status: 'pending', note: `renderer exception: ${error.message}` }
    if (error.cause === 'protocol') return { status: 'pending', note: `protocol error: ${error.message}`, error }
    if (error.cause === 'decode') return unrecognised(`renderer call failed: ${error.message}`)
  }
  // A hung check, a lost connection, or anything else: stop at once.
  return { status: 'failed', error }
}

/** One progress line for the store wait. Seconds are whole, rounded down. */
export function formatStoreWait(p: WaitProgress): string {
  const waited = Math.floor(p.elapsedMs / 1000)
  const max = Math.floor(p.maxMs / 1000)
  return p.first
    ? `Waiting for Zalo PC to finish loading (${waited}s so far, up to ${max}s). This can take longer on the first launch after an update.`
    : `Still waiting for Zalo PC to finish loading: ${waited}s of up to ${max}s.`
}
