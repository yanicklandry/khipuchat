// The current action definitions with hot reload (Req 1.4, 1.8 to 1.11). Re-stats the file on
// every read and re-parses only when it changed; a changed but invalid or missing file keeps the
// last valid definitions with one log line per change. Never reads process.env (D15).
import * as fs from 'node:fs'
import { describeProblem, parseActionsFile } from './config-parse'
import { resolveActionsSettings, type ActionsSettings, type SettingsEnv } from './settings'
import type { ActionDefinition, ConfigProblem } from './types'

export interface RegistrySnapshot {
  /** null when no valid config was ever loaded */
  readonly fingerprint: string | null
  /** all actions, including disabled ones */
  readonly actions: readonly ActionDefinition[]
  /** enabled or disabled; null when unknown */
  get(id: string): ActionDefinition | null
  readonly settings: ActionsSettings
}
export interface RegistryDeps {
  readonly readFile?: (path: string) => string
  /** a change key (mtime and size), null when the file is missing */
  readonly statKey?: (path: string) => string | null
  readonly log?: (line: string) => void
}
export type RegistryLoad =
  | { readonly ok: true; readonly snapshot: RegistrySnapshot }
  | { readonly ok: false; readonly missing: boolean; readonly problems: readonly ConfigProblem[] }
export interface RegistrySource {
  current(): RegistrySnapshot
  readonly settings: ActionsSettings
}

const defaultStat = (path: string): string | null => {
  const st = fs.statSync(path, { throwIfNoEntry: false })
  return st === undefined ? null : `${st.mtimeMs}:${st.size}:${st.ino}`
}
const defaultRead = (path: string): string => fs.readFileSync(path, 'utf8')

export function snapshotOf(settings: ActionsSettings, fingerprint: string | null, actions: readonly ActionDefinition[]): RegistrySnapshot {
  const byId = new Map(actions.map((a) => [a.id, a]))
  return { fingerprint, actions, settings, get: (id) => byId.get(id) ?? null }
}

export function loadActionsFile(settings: ActionsSettings, deps: RegistryDeps = {}): RegistryLoad {
  let text: string
  try {
    text = (deps.readFile ?? defaultRead)(settings.configPath)
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
    return { ok: false, missing, problems: [{ actionId: null, field: '(file)', message: missing ? `no config at ${settings.configPath}` : `cannot read ${settings.configPath}` }] }
  }
  const parsed = parseActionsFile(text, { profile: settings.profile, laptopEnabled: settings.laptopEnabled })
  if (!parsed.ok) return { ok: false, missing: false, problems: parsed.problems }
  return { ok: true, snapshot: snapshotOf(settings, parsed.fingerprint, parsed.config.actions) }
}

export function createRegistrySource(settings: ActionsSettings, deps: RegistryDeps = {}): RegistrySource {
  const log = deps.log ?? ((line: string) => { console.log(line) })
  const stat = deps.statKey ?? defaultStat
  const empty = snapshotOf(settings, null, [])
  let snapshot = empty
  let seenKey: string | null | undefined
  const load = (key: string | null): void => {
    const first = seenKey === undefined
    seenKey = key
    const result = loadActionsFile(settings, deps)
    if (result.ok) {
      if (!first && result.snapshot.fingerprint !== snapshot.fingerprint) log(`[actions] config loaded (version ${result.snapshot.fingerprint ?? 'none'})`)
      snapshot = result.snapshot
      return
    }
    if (snapshot.fingerprint !== null) {
      log(`[actions] config reload failed (${result.missing ? 'file missing' : `${result.problems.length} problems`}); keeping version ${snapshot.fingerprint}`)
      return
    }
    if (!result.missing) for (const p of result.problems) log(`[actions] config problem: ${describeProblem(p)}`)
  }
  return {
    settings,
    current(): RegistrySnapshot {
      if (settings.disabled) return empty
      let key: string | null
      try { key = stat(settings.configPath) } catch { return snapshot }
      if (key !== seenKey) load(key)
      return snapshot
    },
  }
}

const shared = new Map<string, RegistrySource>()

/** One source per process and settings, created lazily from the env given. Never reads process.env. */
export function getSharedRegistry(env: SettingsEnv, deps: RegistryDeps = {}): RegistrySource {
  const { settings } = resolveActionsSettings(env)
  const key = JSON.stringify(settings)
  let source = shared.get(key)
  if (source === undefined) {
    source = createRegistrySource(settings, deps)
    shared.set(key, source)
  }
  return source
}

export function resetSharedRegistryForTests(): void {
  shared.clear()
}

export const enabledActions = (snapshot: RegistrySnapshot): readonly ActionDefinition[] => snapshot.actions.filter((a) => a.enabled)
