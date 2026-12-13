// Builds the command line and environment of a run (Req 2.7, 7.1 to 7.4, 7.9). Pure: no
// spawn, no file access. The file is always the configured command; each template element is
// one argument whose placeholders are replaced by the value, never split or re-parsed.
import { PLACEHOLDER } from './config-fields'
import type { ActionDefinition, Params, ParamValue } from './types'

export interface Invocation {
  readonly file: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  /** null: the executor runs in the run's private temp dir */
  readonly cwd: string | null
}
export interface InvocationContext {
  readonly runId: number
  readonly processEnv: Readonly<Record<string, string | undefined>>
  readonly platform: NodeJS.Platform
}
export type InvocationResult =
  | { readonly ok: true; readonly invocation: Invocation }
  | { readonly ok: false; readonly reason: 'option_like_value'; readonly failing: readonly string[] }

export const paramEnvName = (name: string): string => `KHIPU_PARAM_${name.toUpperCase()}`
const text = (v: ParamValue): string => (typeof v === 'boolean' ? (v ? 'true' : 'false') : String(v))

/**
 * Arguments, or the names of parameters that would put a leading hyphen on an argument whose
 * template does not start with one (so a value can never be read as an option, Req 2.7).
 */
export function buildArgs(templates: readonly string[], params: Params): { readonly args: string[]; readonly failing: string[] } {
  const failing = new Set<string>()
  const args = templates.map((t) => {
    const arg = t.replace(PLACEHOLDER, (_m: string, name: string) => text(params[name]))
    // The leading hyphen came from the placeholders at the start of the template.
    if (arg.startsWith('-') && !t.startsWith('-')) for (const m of /^(?:\$\{[a-z][a-z0-9_]{0,31}\})+/.exec(t)?.[0].matchAll(PLACEHOLDER) ?? []) failing.add(m[1])
    return arg
  })
  return { args, failing: [...failing].sort() }
}

function baseEnv(ctx: InvocationContext): Record<string, string> {
  const pe = ctx.processEnv
  const path = ctx.platform === 'darwin' ? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' : '/usr/local/bin:/usr/bin:/bin'
  const env: Record<string, string> = { PATH: path, HOME: pe['HOME'] ?? '/', LANG: pe['LANG'] ?? 'C.UTF-8' }
  if (pe['TZ'] !== undefined) env['TZ'] = pe['TZ']
  return env
}

export function buildInvocation(definition: ActionDefinition, params: Params, ctx: InvocationContext): InvocationResult {
  const { args, failing } = buildArgs(definition.args, params)
  if (failing.length > 0) return { ok: false, reason: 'option_like_value', failing }
  const env: Record<string, string> = { ...baseEnv(ctx), ...definition.env }
  for (const name of definition.envPassthrough) {
    const v = ctx.processEnv[name]
    if (v !== undefined) env[name] = v
  }
  env['KHIPU_RUN_ID'] = String(ctx.runId)
  env['KHIPU_ACTION_ID'] = definition.id
  for (const name of definition.params.order) env[paramEnvName(name)] = text(params[name])
  return { ok: true, invocation: { file: definition.command, args, env, cwd: definition.cwd } }
}
