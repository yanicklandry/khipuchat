// Field checks for khipu.actions.json (Req 1.2, 1.5 to 1.7): placeholders, environment names,
// the secret pass-through denylist, numeric ranges. Pure.
import { isSecretName } from '../secret-files'
import { CONTROL_CHARS } from './params-schema'

export const ACTION_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
export const ENV_NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/
export const PLACEHOLDER = /\$\{([a-z][a-z0-9_]{0,31})\}/g
export const RESERVED_ENV_PREFIXES: readonly string[] = ['KHIPU_', 'INGRESS_']
/** Platform, channel, and service credential families that are never passed to a command. */
const CREDENTIAL_PREFIXES: readonly string[] = [
  'SLACK_', 'TELEGRAM_', 'DISCORD_', 'EMAIL_', 'SIGNAL_', 'WHATSAPP_', 'ZALO_', 'BEEPER_', 'PUSHOVER_', 'NTFY_',
  'MCP_', 'WEB_', 'DB_', 'OPENAI_', 'META_', 'OLLAMA_', 'FACEBOOK_', 'IMESSAGE_',
]
/** Literal env names the runner sets itself. */
export const RUNNER_ENV_NAMES: readonly string[] = ['KHIPU_RUN_ID', 'KHIPU_ACTION_ID']

/** True for a khipuchat secret or credential name, or a name with a reserved prefix (Req 1.7). */
export function isForbiddenPassthrough(name: string): boolean {
  const base = name.endsWith('_FILE') ? name.slice(0, -'_FILE'.length) : name
  return isSecretName(base) || [...RESERVED_ENV_PREFIXES, ...CREDENTIAL_PREFIXES].some((p) => name.startsWith(p))
}

/** Names that an argument template references; `bad` when a `${` is left that is not a valid placeholder. */
export function placeholdersOf(template: string): { readonly names: readonly string[]; readonly bad: boolean } {
  const names = [...template.matchAll(PLACEHOLDER)].map((m) => m[1])
  return { names, bad: template.replace(PLACEHOLDER, '').includes('${') }
}

export type Add = (field: string, message: string) => void
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasNul = (s: string): boolean => s.includes('\u0000')

export function intField(raw: Record<string, unknown>, key: string, def: number, min: number, max: number, add: Add): number {
  const v = raw[key]
  if (v === undefined) return def
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) { add(key, `${key} must be a whole number from ${min} to ${max}`); return def }
  return v
}

export function enumField<T extends string>(raw: Record<string, unknown>, key: string, allowed: readonly T[], def: T, add: Add): T {
  const v = raw[key]
  if (v === undefined) return def
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) { add(key, `${key} must be one of ${allowed.join(', ')}`); return def }
  return v as T
}

export function absolutePath(v: unknown, key: string, add: Add): string | null {
  if (typeof v !== 'string' || !v.startsWith('/') || hasNul(v) || v.length > 1000) { add(key, `${key} must be an absolute path`); return null }
  return v
}

export function argsField(v: unknown, declared: readonly string[], add: Add): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 32) { add('args', 'args must be a list of at most 32 strings'); return [] }
  const out: string[] = []
  v.forEach((t, i) => {
    if (typeof t !== 'string' || t.length > 1000 || CONTROL_CHARS.test(t)) { add(`args[${i}]`, 'each argument must be a string of at most 1000 characters without control characters'); return }
    const { names, bad } = placeholdersOf(t)
    if (bad) add(`args[${i}]`, 'contains "${" that is not a ${name} placeholder of a declared parameter')
    for (const n of names) if (!declared.includes(n)) add(`args[${i}]`, `placeholder \${${n}} names an undeclared parameter`)
    out.push(t)
  })
  return out
}

export function envField(v: unknown, add: Add): Record<string, string> {
  if (v === undefined) return {}
  if (!isObject(v)) { add('env', 'env must be an object of names to strings'); return {} }
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(v)) {
    if (!ENV_NAME_PATTERN.test(name)) { add(`env.${name}`, 'environment names use uppercase letters, digits, and underscores'); continue }
    if (name.startsWith('KHIPU_PARAM_') || RUNNER_ENV_NAMES.includes(name)) { add(`env.${name}`, 'this name is set by the action runner'); continue }
    if (typeof value !== 'string' || value.length > 1000 || hasNul(value)) { add(`env.${name}`, 'values must be strings of at most 1000 characters'); continue }
    out[name] = value
  }
  return out
}

export function passthroughField(v: unknown, add: Add): string[] {
  if (v === undefined) return []
  if (!Array.isArray(v) || v.length > 32) { add('env_passthrough', 'env_passthrough must be a list of at most 32 names'); return [] }
  const out: string[] = []
  for (const name of v) {
    if (typeof name !== 'string' || !ENV_NAME_PATTERN.test(name)) { add('env_passthrough', `invalid environment name ${JSON.stringify(name)}`); continue }
    if (isForbiddenPassthrough(name)) { add('env_passthrough', `${name} is a khipuchat secret or credential name and cannot be passed to a command`); continue }
    out.push(name)
  }
  return out
}
