// KHIPU_ACTIONS_* settings (design: ActionsSettings). Reads only the env passed in, never
// process.env (D15). Bad values fall back to their default with one warning naming the setting.
import { resolveDataFile } from '../db-path'
import { readDeploymentProfile, type DeploymentProfile } from '../deployment'
import type { RunsOn } from './types'

export interface ActionsSettings {
  /** KHIPU_ACTIONS=0 */
  readonly disabled: boolean
  readonly configPath: string
  /** KHIPU_ACTIONS_AUTO (default on); off makes every auto action ask-first (5.4) */
  readonly autoEnabled: boolean
  readonly pollMs: number
  readonly retentionDays: number
  readonly profile: DeploymentProfile
  /** The laptop milestone (Req 12) is not built yet, so this is always false. */
  readonly laptopEnabled: boolean
  readonly laptopClaimTtlS: number
}

export type SettingsEnv = Readonly<Record<string, string | undefined>>
export const CONFIG_FILE = 'khipu.actions.json'
export const CONFIG_ENV = 'KHIPU_ACTIONS_CONFIG'

const OFF = new Set(['0', 'false', 'off', 'no'])
const ON = new Set(['1', 'true', 'on', 'yes'])

function flag(env: SettingsEnv, name: string, def: boolean, warnings: string[]): boolean {
  const raw = env[name]?.trim().toLowerCase()
  if (raw === undefined || raw === '') return def
  if (ON.has(raw)) return true
  if (OFF.has(raw)) return false
  warnings.push(`[actions] ${name} must be 0 or 1; using ${def ? '1' : '0'}`)
  return def
}

function int(env: SettingsEnv, name: string, def: number, min: number, max: number, warnings: string[]): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return def
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN
  if (Number.isSafeInteger(n) && n >= min && n <= max) return n
  warnings.push(`[actions] ${name} must be a whole number from ${min} to ${max}; using ${def}`)
  return def
}

function profileOf(env: SettingsEnv, warnings: string[]): DeploymentProfile {
  try {
    return readDeploymentProfile(env as NodeJS.ProcessEnv)
  } catch {
    // The stricter profile: laptop actions are never executed by this host.
    warnings.push('[actions] KHIPU_DEPLOYMENT is not recognized; treating this host as a server for actions')
    return 'server'
  }
}

export function resolveActionsSettings(env: SettingsEnv): { readonly settings: ActionsSettings; readonly warnings: readonly string[] } {
  const warnings: string[] = []
  const enabled = flag(env, 'KHIPU_ACTIONS', true, warnings)
  const laptopAsked = flag(env, 'KHIPU_ACTIONS_LAPTOP', false, warnings)
  if (laptopAsked) warnings.push('[actions] KHIPU_ACTIONS_LAPTOP is ignored: the laptop milestone is not built yet')
  let configPath: string
  try {
    configPath = resolveDataFile(CONFIG_FILE, CONFIG_ENV, { env: env as NodeJS.ProcessEnv })
  } catch (err) {
    warnings.push(`[actions] cannot resolve the actions config location: ${err instanceof Error ? err.message : String(err)}`)
    configPath = CONFIG_FILE
  }
  const settings: ActionsSettings = {
    disabled: !enabled,
    configPath,
    autoEnabled: flag(env, 'KHIPU_ACTIONS_AUTO', true, warnings),
    pollMs: int(env, 'KHIPU_ACTIONS_POLL_MS', 5000, 1000, 60_000, warnings),
    retentionDays: int(env, 'KHIPU_ACTIONS_RETENTION_DAYS', 90, 1, 3650, warnings),
    profile: profileOf(env, warnings),
    laptopEnabled: false,
    laptopClaimTtlS: int(env, 'KHIPU_ACTIONS_LAPTOP_CLAIM_TTL_S', 3600, 60, 86_400, warnings),
  }
  return { settings, warnings }
}

/** True when this process's daemon executes runs targeting `host`: always for server; laptop only on the local profile. */
export function executesHere(host: RunsOn, settings: Pick<ActionsSettings, 'profile'>): boolean {
  return host === 'server' || settings.profile === 'local'
}

/** Every setting this module reads (checked against .env.example by a test). */
export const ACTIONS_SETTING_NAMES: readonly string[] = [
  'KHIPU_ACTIONS', 'KHIPU_ACTIONS_CONFIG', 'KHIPU_ACTIONS_AUTO', 'KHIPU_ACTIONS_POLL_MS', 'KHIPU_ACTIONS_RETENTION_DAYS',
  'KHIPU_ACTIONS_LAPTOP', 'KHIPU_ACTIONS_LAPTOP_CLAIM_TTL_S',
]
