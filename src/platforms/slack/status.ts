/** `khipu slack status`: health, tiers and history import progress per Slack account. Never prints secrets. */
import type Database from 'better-sqlite3-multiple-ciphers'
import { getAccountHealth, type AccountHealth } from '../../account-health'
import type { AccountRegistry } from '../../account-registry'
import { parseSlackCredentials } from './auth'
import { classifyTier, type ConversationView, type Tier } from './scheduler'
import { resolveSlackSettings } from './settings'
import { createSlackStateStore } from './state-store'
import type { SlackBackend } from './types'

export interface StatusRow {
  readonly account: string
  readonly workspace: string | null
  readonly backend: SlackBackend | null
  /** null => not yet checked */
  readonly health: AccountHealth | null
  /** unix seconds */
  readonly lastSyncedAt: number | null
  readonly tiers: Readonly<Record<Tier, number>>
  readonly backfill: { readonly done: number; readonly total: number }
  readonly fingerprint: string | null
}

const KIND: Record<string, ConversationView['kind']> = { private: 'im', group: 'mpim' }

export function collectSlackStatus(db: Database.Database, registry: AccountRegistry, now: number, env: NodeJS.ProcessEnv = process.env): readonly StatusRow[] {
  const store = createSlackStateStore(db)
  const chat = db.prepare('SELECT name, type FROM chats WHERE id = ?')
  const synced = db.prepare("SELECT last_synced_at FROM sync_state WHERE platform = 'slack' AND account = ?").pluck()
  return registry.listAccounts('slack').map((account) => {
    const fields = registry.credentialsFor('slack', account).fields
    const parsed = parseSlackCredentials(fields)
    const identity = store.getIdentity(account)
    const { settings } = resolveSlackSettings(fields, env)
    const tiers: Record<Tier, number> = { watched: 0, active: 0, idle: 0, excluded: 0 }
    const channels = store.listChannels(account).filter((c) => c.member)
    for (const state of channels) {
      const row = chat.get(state.chatId) as { name: string; type: string } | undefined
      const kind = KIND[row?.type ?? ''] ?? 'channel'
      const view: ConversationView = { id: state.channelId, name: kind === 'im' ? null : (row?.name.toLowerCase() ?? null), kind, state }
      tiers[classifyTier(view, settings, now)]++
    }
    return {
      account,
      workspace: identity?.teamName ?? null,
      backend: parsed.ok ? parsed.credentials.backend : identity?.backend ?? null,
      health: getAccountHealth(db, 'slack', account),
      lastSyncedAt: (synced.get(account) as number | undefined) ?? null,
      tiers,
      backfill: { done: channels.filter((c) => c.backfillDone).length, total: channels.length },
      fingerprint: parsed.ok ? parsed.credentials.fingerprint : null,
    }
  })
}

function when(sec: number | null): string {
  return sec === null ? 'never' : new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 19) + 'Z'
}

export function renderSlackStatus(rows: readonly StatusRow[], verbose = false): string {
  if (rows.length === 0) return 'No Slack account is configured. Run "khipu slack login".'
  const lines: string[] = []
  for (const r of rows) {
    const h = r.health
    const state = h === null ? 'not yet checked' : `${h.status}${h.reason === null ? '' : ` (${h.reason})`}`
    lines.push(`${r.account}: ${r.workspace ?? '(workspace unknown)'} [${r.backend ?? 'no credentials'}]`)
    lines.push(`  health:      ${state}${h === null ? '' : `, since ${when(h.changedAt)}`}`)
    lines.push(`  last sync:   ${when(r.lastSyncedAt)}`)
    lines.push(`  tiers:       ${r.tiers.watched} watched, ${r.tiers.active} active, ${r.tiers.idle} idle, ${r.tiers.excluded} excluded`)
    lines.push(`  history:     ${r.backfill.done} of ${r.backfill.total} conversations imported`)
    if (verbose) lines.push(`  fingerprint: ${r.fingerprint ?? 'none'}`)
    if (h !== null && h.status !== 'ok' && h.status !== 'degraded') lines.push(`  fix:         khipu slack login --account ${r.account}`)
  }
  return lines.join('\n')
}
