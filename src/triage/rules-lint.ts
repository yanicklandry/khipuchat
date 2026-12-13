// Operator warnings for the rules test (Req 12.2): mapped action ids missing from the
// catalog, and rules on Slack chats absent from that account's watch list. Read-only; the
// daemon never calls this, so triage never depends on the Slack watch list (Req 2.9).
import { loadRegistry, type AccountRegistry } from '../account-registry'
import { normalizeEntry, resolveSlackSettings } from '../platforms/slack/settings'
import type { CatalogSnapshot } from './action-catalog'
import type { TriageRule, TriageRuleSet } from './types'

export interface SlackWatchEntry { readonly account: string; readonly watch: readonly string[] }

export interface SlackWatchLookup {
  /** Slack accounts matching the rule's account filter (all when null), with their normalized watch lists. */
  watchedFor(accounts: readonly string[] | null): readonly SlackWatchEntry[]
}

export const EMPTY_SLACK_LOOKUP: SlackWatchLookup = { watchedFor: () => [] }

/** Reads the account registry and Slack settings once; empty when Slack is not configured or unreadable. */
export function createSlackWatchLookup(
  env: NodeJS.ProcessEnv = process.env,
  load: () => AccountRegistry = () => loadRegistry(undefined, env),
): SlackWatchLookup {
  let entries: SlackWatchEntry[]
  try {
    const registry = load()
    entries = registry.listAccounts('slack').map((account) => ({
      account,
      watch: resolveSlackSettings(registry.credentialsFor('slack', account).fields, env).settings.watch,
    }))
  } catch {
    return EMPTY_SLACK_LOOKUP // no Slack configuration: no Slack warnings
  }
  return {
    watchedFor(accounts) {
      if (accounts === null) return entries
      const wanted = accounts.map((a) => a.toLowerCase())
      return entries.filter((e) => wanted.includes(e.account.toLowerCase()))
    },
  }
}

function slackChatNames(rule: TriageRule): string[] {
  const platforms = rule.match.platform
  if (rule.match.chat === null) return []
  // No platform filter: only when an account filter narrows the lookup to named Slack accounts.
  if (platforms === null ? rule.match.account === null : !platforms.includes('slack')) return []
  return rule.match.chat.flatMap((c) => (c.kind === 'name_or_external' ? [c.value] : []))
}

export function lintRules(set: TriageRuleSet, catalog: CatalogSnapshot, slack: SlackWatchLookup): readonly string[] {
  const warnings: string[] = []
  const ids = new Set(catalog.actions.map((a) => a.id))
  for (const rule of set.rules) {
    if (rule.action !== null && !ids.has(rule.action.id)) {
      warnings.push(`rule '${rule.id}': action '${rule.action.id}' is not in the available action list; no action will be suggested`)
    }
    for (const chat of slackChatNames(rule)) {
      const normalized = normalizeEntry(chat)
      for (const entry of slack.watchedFor(rule.match.account)) {
        if (entry.watch.includes(normalized) || entry.watch.includes(chat)) continue
        warnings.push(`rule '${rule.id}': chat '${chat}' is not in Slack watch list for account '${entry.account}'; it is read every 5 to 60 minutes instead of every minute`)
      }
    }
  }
  return warnings
}
