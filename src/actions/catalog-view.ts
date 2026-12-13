// The triage action catalog seam implementation (Req 1.10, 3.1, 3.2, 3.5, 13.5): the enabled
// actions' id, description, and descriptor schema. No database access, no writes; any failure
// returns no actions.
import type { ActionCatalog, ActionDescriptor } from '../triage/action-catalog'
import type { JsonSchemaObject } from '../llm-types'
import { toDescriptorSchema } from './params-schema'
import { enabledActions, type RegistrySource } from './registry'

export function createActionCatalog(source: RegistrySource, log: (line: string) => void = (l) => { console.error(l) }): ActionCatalog {
  let reported = false
  return {
    listActions(): readonly ActionDescriptor[] {
      try {
        return enabledActions(source.current()).map((a) => ({ id: a.id, description: a.description, params_schema: toDescriptorSchema(a.params) as JsonSchemaObject }))
      } catch {
        if (!reported) { reported = true; log('[actions] catalog error') }
        return []
      }
    },
  }
}
