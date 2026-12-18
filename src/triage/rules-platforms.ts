// Plugin platform ids in rule `platform:` filters (plugin-platforms follow-up of plugin-system).
// A plugin id is known once a plugin has written a chat to the archive; triage never loads
// plugin code. An unknown id is a warning, not a parse error: a rule can be written before the
// plugin's first sync, and it simply matches nothing until then. Read-only.
import type Database from 'better-sqlite3-multiple-ciphers'
import { isBuiltinPlatform, pluginPlatformsOf, type PluginPlatform } from '../platforms/types'
import type { TriageRuleSet } from './types'

/** Plugin platform ids found in the archive's chats (built-in names never count). */
export function archivePluginPlatforms(database: Database.Database): Set<PluginPlatform> {
  const rows = database.prepare('SELECT DISTINCT platform FROM chats').all() as { platform: string }[]
  return pluginPlatformsOf(rows.map((r) => r.platform))
}

/** One warning per rule and plugin id that no plugin has written to the archive. */
export function unknownPlatformWarnings(set: TriageRuleSet, known: ReadonlySet<string>): string[] {
  const warnings: string[] = []
  for (const rule of set.rules) {
    for (const name of rule.match.platform ?? []) {
      if (isBuiltinPlatform(name) || known.has(name)) continue
      warnings.push(`rule '${rule.id}': platform '${name}' is not a built-in platform and no plugin platform by that name has messages in the archive; the rule matches nothing until a plugin named '${name}' syncs (check the name, khipu.plugins.json and khipu doctor)`)
    }
  }
  return warnings
}
