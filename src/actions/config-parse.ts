// Parses and validates khipu.actions.json version 1 (Req 1.2 to 1.7, 12.9). Every problem
// carries the action id (when known) and the field. Any problem rejects the whole file.
import { createHash } from 'node:crypto'
import type { DeploymentProfile } from '../deployment'
import {
  ACTION_ID_PATTERN, absolutePath, argsField, enumField, envField, intField, isObject, passthroughField, placeholdersOf, type Add,
} from './config-fields'
import { parseParamsSchema, EMPTY_SCHEMA } from './params-schema'
import type { ActionDefinition, ActionsFileConfig, ConfigProblem } from './types'

export { isForbiddenPassthrough, RESERVED_ENV_PREFIXES } from './config-fields'

export interface ParseContext { readonly profile: DeploymentProfile; readonly laptopEnabled: boolean }
export type ActionsParse =
  | { readonly ok: true; readonly config: ActionsFileConfig; readonly fingerprint: string }
  | { readonly ok: false; readonly problems: readonly ConfigProblem[] }

export const MAX_ACTIONS = 100
const TOP_KEYS = ['version', 'actions', '$comment']
const ACTION_KEYS = [
  '$comment', 'id', 'description', 'command', 'args', 'params', 'policy', 'timeout_s', 'runs_on', 'cwd', 'env', 'env_passthrough',
  'enabled', 'max_runs_per_hour', 'dedupe_window_s', 'approval_max_age_s', 'offer_max_age_s', 'auto_from', 'report',
]

export const fingerprintOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 12)

function parseAction(raw: unknown, index: number, ctx: ParseContext, problems: ConfigProblem[]): ActionDefinition | null {
  const where = `actions[${index}]`
  if (!isObject(raw)) { problems.push({ actionId: null, field: where, message: 'each action must be an object' }); return null }
  const id = typeof raw['id'] === 'string' && ACTION_ID_PATTERN.test(raw['id']) ? raw['id'] : null
  const add: Add = (field, message) => { problems.push({ actionId: id, field: id === null ? `${where}.${field}` : field, message }) }
  const before = problems.length
  if (id === null) add('id', 'id must be lowercase letters, digits, and hyphens, starting with a letter (at most 64)')
  for (const k of Object.keys(raw)) if (!ACTION_KEYS.includes(k)) add(k, `unknown field "${k}"`)
  const description = raw['description']
  if (typeof description !== 'string' || description.trim() === '' || description.length > 300 || /[\r\n]/.test(description)) add('description', 'description must be one line of 1 to 300 characters')
  const command = absolutePath(raw['command'], 'command', add)
  const params = parseParamsSchema(raw['params'])
  if (!params.ok) for (const p of params.problems) add(p.field, p.message)
  const schema = params.ok ? params.schema : EMPTY_SCHEMA
  const args = argsField(raw['args'], params.ok ? schema.order : Object.keys(isObject(raw['params']) && isObject(raw['params']['properties']) ? raw['params']['properties'] : {}), add)
  const cwd = raw['cwd'] === undefined || raw['cwd'] === null ? null : absolutePath(raw['cwd'], 'cwd', add)
  const enabled = raw['enabled'] ?? true
  if (typeof enabled !== 'boolean') add('enabled', 'enabled must be true or false')
  const runsOn = enumField(raw, 'runs_on', ['server', 'laptop'] as const, 'server', add)
  if (enabled === true && runsOn === 'laptop' && ctx.profile === 'server' && !ctx.laptopEnabled) {
    add('runs_on', 'runs_on laptop needs the laptop milestone (KHIPU_ACTIONS_LAPTOP=1 and the Mac agent), which is not built yet')
  }
  const def: ActionDefinition = {
    id: id ?? '', description: typeof description === 'string' ? description : '', command: command ?? '', args, params: schema,
    policy: enumField(raw, 'policy', ['ask-first', 'auto'] as const, 'ask-first', add),
    timeoutS: intField(raw, 'timeout_s', 300, 1, 3600, add),
    runsOn, cwd, env: envField(raw['env'], add), envPassthrough: passthroughField(raw['env_passthrough'], add),
    enabled: enabled === true,
    maxRunsPerHour: intField(raw, 'max_runs_per_hour', 6, 1, 1000, add),
    dedupeWindowS: intField(raw, 'dedupe_window_s', 600, 0, 86_400, add),
    approvalMaxAgeS: intField(raw, 'approval_max_age_s', 3600, 60, 86_400, add),
    offerMaxAgeS: intField(raw, 'offer_max_age_s', 86_400, 300, 604_800, add),
    autoFrom: enumField(raw, 'auto_from', ['rule', 'any'] as const, 'rule', add),
    report: enumField(raw, 'report', ['all', 'failures', 'none'] as const, 'all', add),
  }
  if (raw['$comment'] !== undefined && typeof raw['$comment'] !== 'string') add('$comment', '$comment must be a string')
  return problems.length === before ? def : null
}

/** Where JSON.parse failed, as line and column; never the file text, which may hold literal env values. */
function jsonErrorPlace(text: string, err: unknown): string {
  const m = /position (\d+)/.exec(err instanceof Error ? err.message : '')
  if (m === null) return ''
  const before = text.slice(0, Number(m[1]))
  const line = before.split('\n').length
  return ` (line ${line}, column ${before.length - before.lastIndexOf('\n')})`
}

export function parseActionsFile(text: string, ctx: ParseContext): ActionsParse {
  let raw: unknown
  try { raw = JSON.parse(text) } catch (err) {
    return { ok: false, problems: [{ actionId: null, field: '(file)', message: `not valid JSON${jsonErrorPlace(text, err)}` }] }
  }
  const problems: ConfigProblem[] = []
  if (!isObject(raw)) return { ok: false, problems: [{ actionId: null, field: '(file)', message: 'the file must be a JSON object' }] }
  for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) problems.push({ actionId: null, field: k, message: `unknown field "${k}"` })
  if (raw['version'] !== 1) problems.push({ actionId: null, field: 'version', message: 'version must be 1' })
  const list = raw['actions']
  if (!Array.isArray(list) || list.length > MAX_ACTIONS) {
    problems.push({ actionId: null, field: 'actions', message: `actions must be a list of at most ${MAX_ACTIONS} actions` })
    return { ok: false, problems }
  }
  const actions: ActionDefinition[] = []
  const seen = new Set<string>()
  list.forEach((entry, i) => {
    const def = parseAction(entry, i, ctx, problems)
    if (def === null) return
    if (seen.has(def.id)) { problems.push({ actionId: def.id, field: 'id', message: `id "${def.id}" is used by another action` }); return }
    seen.add(def.id)
    actions.push(def)
  })
  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, config: { version: 1, actions }, fingerprint: fingerprintOf(text) }
}

/** One line per problem, for logs and `khipu action check`. */
export function describeProblem(p: ConfigProblem): string {
  return `${p.actionId === null ? '' : `action ${p.actionId}: `}${p.field}: ${p.message}`
}

export { placeholdersOf }
