// Loads, fingerprints and hot-reloads the triage rules file (Req 2.5, 2.6, 2.8).
import * as crypto from 'node:crypto'
import * as fs from 'node:fs'
import { formatProblem, parseRules, type RulesProblem } from './rules-parse'
import type { TriageRuleSet } from './types'

export interface RulesSourceDeps {
  readonly readFile?: (path: string) => string
  /** null when missing */
  readonly statMtimeMs?: (path: string) => number | null
  readonly log?: (line: string) => void
  readonly nowMs?: () => number
}

export type RulesLoad =
  | { readonly ok: true; readonly ruleSet: TriageRuleSet }
  | { readonly ok: false; readonly missing: boolean; readonly problems: readonly RulesProblem[] }

export interface RulesSource {
  /**
   * Re-stats on each call and re-parses on an mtime change; keeps the last valid set. While the
   * file's mtime is within RACY_WINDOW_MS of when it was last read, it is re-read on each call,
   * so a second save inside the same timestamp tick (1 s file systems) is not missed.
   */
  current(): TriageRuleSet
}

const defaultRead = (p: string): string => fs.readFileSync(p, 'utf8')
const defaultStat = (p: string): number | null => {
  try {
    return fs.statSync(p).mtimeMs
  } catch {
    return null // missing or unreadable: reported as missing
  }
}

/** A file modified this recently before it was read may change again without a new mtime. */
export const RACY_WINDOW_MS = 2000

export function fingerprintOf(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
}

function isMissing(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'ENOENT'
}

export function loadRulesFile(path: string, deps: RulesSourceDeps = {}): RulesLoad {
  let text: string
  try {
    text = (deps.readFile ?? defaultRead)(path)
  } catch (err) {
    if (isMissing(err)) return { ok: false, missing: true, problems: [{ path: '(file)', message: `not found: ${path}` }] }
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, missing: false, problems: [{ path: '(file)', message: `could not be read: ${message}` }] }
  }
  const parsed = parseRules(text, fingerprintOf(text))
  return parsed.ok ? { ok: true, ruleSet: parsed.ruleSet } : { ok: false, missing: false, problems: parsed.problems }
}

export function createRulesSource(path: string, initial: TriageRuleSet, deps: RulesSourceDeps = {}): RulesSource {
  const stat = deps.statMtimeMs ?? defaultStat
  const log = deps.log ?? ((line: string) => { console.log(line) })
  const now = deps.nowMs ?? Date.now
  let current = initial
  let seenMtime: number | null = stat(path)
  // The initial set was loaded just before this stat: treat it as racy too.
  let readAt = now()
  const racy = (): boolean => seenMtime !== null && readAt - seenMtime < RACY_WINDOW_MS
  return {
    current(): TriageRuleSet {
      const mtime = stat(path)
      if (mtime === seenMtime && !racy()) return current
      const changed = mtime !== seenMtime
      seenMtime = mtime
      readAt = now()
      if (!changed) {
        // Same mtime inside the racy window: switch only to valid, different content, quietly otherwise.
        const again = loadRulesFile(path, deps)
        if (again.ok && again.ruleSet.fingerprint !== current.fingerprint) {
          log(`[triage] rules reloaded version ${again.ruleSet.fingerprint}`)
          current = again.ruleSet
        }
        return current
      }
      const load = mtime === null
        ? { ok: false as const, missing: true, problems: [{ path: '(file)', message: `not found: ${path}` }] }
        : loadRulesFile(path, deps)
      if (load.ok) {
        if (load.ruleSet.fingerprint !== current.fingerprint) log(`[triage] rules reloaded version ${load.ruleSet.fingerprint}`)
        current = load.ruleSet
        return current
      }
      log(`[triage] rules reload failed (${load.problems.length} problems); keeping version ${current.fingerprint}`)
      for (const problem of load.problems) log(`[triage] rules problem ${formatProblem(problem)}`)
      return current
    },
  }
}
