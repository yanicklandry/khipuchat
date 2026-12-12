// The read-only action allowlist contract (triage-agent design: ActionCatalog).
// action-runner implements ActionCatalog and injects it through the daemon wiring
// (ctx.shared.actionCatalog, decisions D7, D12, D17). triage never executes, approves,
// or edits actions, and action-runner never edits this file.
import type { JsonSchemaObject } from '../llm-types'

/** Implemented by action-runner. */
export interface ActionDescriptor {
  /** ^[a-z][a-z0-9-]{0,63}$, unique */
  readonly id: string
  /** one line shown to the model, 1..300 chars */
  readonly description: string
  /** root { type: 'object' }, strict subset: additionalProperties false on every object, every property required */
  readonly params_schema: JsonSchemaObject
}

export interface ActionCatalog {
  /** Synchronous, side-effect free; called once per llm evaluation, per rule-mapped action, and per lint. */
  listActions(): readonly ActionDescriptor[]
}

export const ACTION_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const MAX_DESCRIPTION = 300

export const EMPTY_ACTION_CATALOG: ActionCatalog = Object.freeze({ listActions: () => [] })

/** Permanent empty default, used when no catalog is injected. Never edited by action-runner. */
export function defaultActionCatalog(): ActionCatalog {
  return EMPTY_ACTION_CATALOG
}

export interface CatalogSnapshot {
  readonly actions: readonly ActionDescriptor[]
  readonly problems: readonly string[]
}

function descriptorProblem(d: unknown, seen: ReadonlySet<string>): string | null {
  if (typeof d !== 'object' || d === null) return 'action descriptor is not an object'
  const { id, description, params_schema: schema } = d as Partial<ActionDescriptor>
  if (typeof id !== 'string' || !ACTION_ID_PATTERN.test(id)) return `action id ${JSON.stringify(id)} is invalid`
  if (seen.has(id)) return `action id "${id}" is listed twice`
  if (typeof description !== 'string' || description.trim() === '' || description.length > MAX_DESCRIPTION) {
    return `action "${id}" has an empty or too long description`
  }
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema) || schema['type'] !== 'object') {
    return `action "${id}" params schema root is not an object schema`
  }
  return null
}

/** Reads the catalog once; drops invalid descriptors and turns a throw into an empty list with a problem. */
export function snapshotCatalog(catalog: ActionCatalog): CatalogSnapshot {
  let listed: readonly unknown[]
  try {
    const result: unknown = catalog.listActions()
    if (!Array.isArray(result)) return { actions: [], problems: ['action catalog did not return a list'] }
    listed = result
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { actions: [], problems: [`action catalog could not be read: ${message}`] }
  }
  const actions: ActionDescriptor[] = []
  const problems: string[] = []
  const seen = new Set<string>()
  for (const d of listed) {
    const problem = descriptorProblem(d, seen)
    if (problem !== null) {
      problems.push(problem)
      continue
    }
    const descriptor = d as ActionDescriptor
    seen.add(descriptor.id)
    actions.push(descriptor)
  }
  return { actions, problems }
}
