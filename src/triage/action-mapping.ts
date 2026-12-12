// Rule-mapped suggested actions: `${name}` placeholders from regex captures plus the
// built-in message_id and chat_id (Req 4.4 to 4.6). Pure.
import type { CatalogSnapshot } from './action-catalog'
import type { JsonValue, RuleActionMapping, SuggestedAction } from './types'

export type RuleActionResult = { readonly ok: true; readonly action: SuggestedAction } | { readonly ok: false; readonly note: string }

export interface ActionVars {
  readonly captures: Readonly<Record<string, string>>
  readonly message_id: number
  readonly chat_id: number
}

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g

function substitute(value: JsonValue, vars: Readonly<Record<string, string>>, missing: Set<string>): JsonValue {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (whole, name: string) => {
      const v = vars[name]
      if (v === undefined) {
        missing.add(name)
        return whole
      }
      return v
    })
  }
  if (Array.isArray(value)) return value.map((v: JsonValue) => substitute(v, vars, missing))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, JsonValue> = {}
    for (const [k, v] of Object.entries(value)) out[k] = substitute(v, vars, missing)
    return out
  }
  return value
}

export function resolveRuleAction(mapping: RuleActionMapping, vars: ActionVars, catalog: CatalogSnapshot): RuleActionResult {
  if (!catalog.actions.some((a) => a.id === mapping.id)) {
    return { ok: false, note: `rule action "${mapping.id}" is not in the available action list; no action suggested` }
  }
  const values: Record<string, string> = {
    ...vars.captures,
    message_id: String(vars.message_id),
    chat_id: String(vars.chat_id),
  }
  const missing = new Set<string>()
  const params = substitute(mapping.params as JsonValue, values, missing) as Readonly<Record<string, JsonValue>>
  if (missing.size > 0) {
    return { ok: false, note: `rule action "${mapping.id}" needs ${[...missing].map((m) => `\${${m}}`).join(', ')}, which the message did not provide; no action suggested` }
  }
  return { ok: true, action: { id: mapping.id, params } }
}
