/**
 * The one ordered place where every Phase 5 feature's tables are created on archive
 * open (decision D6). initDb calls applySchemaRegistry exactly once, right after the
 * existing migrations.
 *
 * Convention for other specs (one import + one entry):
 * - Put the tables in a DDL-only module (`src/<area>/schema.ts` or `src/<name>-schema.ts`)
 *   exporting `apply<Name>Schema(db)`. DDL-only: only idempotent CREATE ... IF NOT EXISTS
 *   statements, and it imports nothing but types and the better-sqlite3 type.
 * - Add one import line and one `{ name, apply }` entry per module at its canonical
 *   position (decision D15), whatever the implementation order:
 *     1. message-events  2. slack-all-workspaces:account-health  3. slack-all-workspaces:slack
 *     4. presence-context  5. triage-agent  6. notifier  7. action-runner
 *     8. failing-chat-quarantine  9. facebook-direct:live-links
 * - Entry name: `<spec>[:<module>]`, lowercase kebab case. A module may only reference
 *   (by foreign key) tables of modules earlier in the list.
 * - Never edit initDb, never add a lazy ensure*Schema, never alter another spec's tables
 *   (column changes on existing tables stay in db-migrations.ts).
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { applyEventSchema } from './event-schema'
import { applyAccountHealthSchema } from './account-health-schema'
import { applySlackSchema } from './platforms/slack/schema'
import { applyPresenceSchema } from './presence/schema'
import { applyTriageSchema } from './triage/schema'
import { applyNotifySchema } from './notify/schema'
import { applyActionsSchema } from './actions/schema'
import { applyChatQuarantineSchema } from './chat-quarantine-schema'
import { applyFacebookLiveLinksSchema } from './platforms/facebook/schema'

export interface SchemaModule {
  /** '<spec>[:<module>]', e.g. 'message-events', 'slack-all-workspaces:slack' */
  readonly name: string
  /** a DDL-only apply<Name>Schema function */
  readonly apply: (db: Database.Database) => void
}

export const SCHEMA_MODULES: readonly SchemaModule[] = [
  { name: 'message-events', apply: applyEventSchema },
  { name: 'slack-all-workspaces:account-health', apply: applyAccountHealthSchema },
  { name: 'slack-all-workspaces:slack', apply: applySlackSchema },
  { name: 'presence-context', apply: applyPresenceSchema },
  { name: 'triage-agent', apply: applyTriageSchema },
  { name: 'notifier', apply: applyNotifySchema },
  { name: 'action-runner', apply: applyActionsSchema },
  { name: 'failing-chat-quarantine', apply: applyChatQuarantineSchema },
  { name: 'facebook-direct:live-links', apply: applyFacebookLiveLinksSchema },
]

/** Applies each module in order; a failure is rethrown naming the module. `modules` is for tests only. */
export function applySchemaRegistry(db: Database.Database, modules: readonly SchemaModule[] = SCHEMA_MODULES): void {
  for (const mod of modules) {
    try {
      mod.apply(db)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(`schema module "${mod.name}" failed: ${message}`, { cause: err })
    }
  }
}
