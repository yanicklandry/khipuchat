// KHIPU_TRIAGE_* settings with defaults and warnings (triage-agent design: TriageConfig).
// Never fatal: an invalid value falls back to its default with one warning naming the setting.
import { resolveDataFile } from '../db-path'

export interface TriageConfig {
  readonly disabled: boolean
  readonly rulesPath: string
  readonly pollMs: number
  readonly maxAgeS: number
  readonly contextMessages: number
  readonly maxLlmPerHour: number
  readonly localOnly: boolean
  readonly retentionDays: number
}

export type TriageEnv = Readonly<Record<string, string | undefined>>

export const RULES_FILE_NAME = 'khipu.triage.json'
export const RULES_PATH_SETTING = 'KHIPU_TRIAGE_CONFIG'

interface IntSetting {
  readonly name: string
  readonly fallback: number
  readonly min: number
  readonly max: number
}

const POLL: IntSetting = { name: 'KHIPU_TRIAGE_POLL_MS', fallback: 30_000, min: 1000, max: 600_000 }
const MAX_AGE: IntSetting = { name: 'KHIPU_TRIAGE_MAX_AGE_HOURS', fallback: 24, min: 1, max: 720 }
const CONTEXT: IntSetting = { name: 'KHIPU_TRIAGE_CONTEXT_MESSAGES', fallback: 10, min: 0, max: 50 }
const BUDGET: IntSetting = { name: 'KHIPU_TRIAGE_MAX_LLM_PER_HOUR', fallback: 120, min: 0, max: 10_000 }
const RETENTION: IntSetting = { name: 'KHIPU_TRIAGE_RETENTION_DAYS', fallback: 90, min: 1, max: 3650 }

function readInt(env: TriageEnv, s: IntSetting, warnings: string[]): number {
  const raw = env[s.name]
  if (raw === undefined || raw.trim() === '') return s.fallback
  const value = raw.trim()
  if (/^\d+$/.test(value)) {
    const n = Number(value)
    if (Number.isSafeInteger(n) && n >= s.min && n <= s.max) return n
  }
  warnings.push(`[triage] ${s.name}=${JSON.stringify(raw)} is not a whole number in ${s.min}..${s.max}; using ${s.fallback}`)
  return s.fallback
}

function readSwitch(env: TriageEnv, name: string, fallback: boolean, warnings: string[]): boolean {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(value)) return true
  if (['0', 'false', 'no', 'off'].includes(value)) return false
  warnings.push(`[triage] ${name}=${JSON.stringify(raw)} is not 0 or 1; using ${fallback ? '1' : '0'}`)
  return fallback
}

export interface ResolveTriageConfigOptions {
  /** Defaults to cloud-deployment's resolveDataFile; tests inject one to stay off the real archive path. */
  readonly resolveDataFile?: (name: string, envVar: string, opts: { readonly env: NodeJS.ProcessEnv }) => string
}

export function resolveTriageConfig(
  env: TriageEnv,
  options: ResolveTriageConfigOptions = {},
): { readonly config: TriageConfig; readonly warnings: readonly string[] } {
  const warnings: string[] = []
  const resolve = options.resolveDataFile ?? resolveDataFile
  const config: TriageConfig = {
    disabled: !readSwitch(env, 'KHIPU_TRIAGE', true, warnings),
    rulesPath: resolve(RULES_FILE_NAME, RULES_PATH_SETTING, { env: env as NodeJS.ProcessEnv }),
    pollMs: readInt(env, POLL, warnings),
    maxAgeS: readInt(env, MAX_AGE, warnings) * 3600,
    contextMessages: readInt(env, CONTEXT, warnings),
    maxLlmPerHour: readInt(env, BUDGET, warnings),
    localOnly: readSwitch(env, 'KHIPU_TRIAGE_LOCAL_ONLY', false, warnings),
    retentionDays: readInt(env, RETENTION, warnings),
  }
  return { config, warnings }
}
