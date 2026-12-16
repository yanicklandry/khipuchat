// The Open URL for a verdict's source message (Req 1.7, 8.1). A configured per-platform
// template wins; Slack without one gets a permalink from the stored workspace URL; anything
// else, an error, a missing source, or a disallowed result gives null.
import type Database from 'better-sqlite3-multiple-ciphers'
import { createSlackStateStore } from '../platforms/slack/state-store'
import { isBuiltinPlatform, type Platform } from '../platforms/types'
import type { VerdictSource } from '../triage/outbox'
import type { NotifyFileConfig } from './types'

export interface OpenLinkDeps { readonly db: Database.Database; readonly templates: NotifyFileConfig['open_links'] }

export const OPEN_URL_MAX = 512
const ALLOWED = /^(https|slack|tg|discord):/

interface SourceRow { mx: string; cx: string; platform: Platform; account: string; chat_id: number; message_id: number }

function allowed(url: string): string | null {
  return ALLOWED.test(url) && url.length <= OPEN_URL_MAX ? url : null
}

function fromTemplate(template: string, row: SourceRow): string {
  const values: Record<string, string> = {
    chat_external_id: row.cx, message_external_id: row.mx, account: row.account,
    chat_id: String(row.chat_id), message_id: String(row.message_id),
  }
  return template.replace(/\{([a-z_]+)\}/g, (whole, name: string) => (name in values ? encodeURIComponent(values[name]) : whole))
}

function slackPermalink(db: Database.Database, row: SourceRow): string | null {
  const identity = createSlackStateStore(db).getIdentity(row.account)
  if (identity === null || !/^https:\/\//.test(identity.url)) return null
  if (!/^[A-Z0-9]+$/.test(row.cx) || !/^\d+\.\d+$/.test(row.mx)) return null
  const base = identity.url.endsWith('/') ? identity.url : `${identity.url}/`
  return `${base}archives/${row.cx}/p${row.mx.replace('.', '')}`
}

export function resolveOpenUrl(deps: OpenLinkDeps, messageId: number, source: VerdictSource | null): string | null {
  if (source === null) return null
  try {
    const row = deps.db.prepare(`SELECT m.external_id AS mx, c.external_id AS cx, c.platform AS platform, c.account AS account,
      c.id AS chat_id, m.id AS message_id FROM messages m JOIN chats c ON c.id = m.chat_id WHERE m.id = ?`).get(messageId) as SourceRow | undefined
    if (row === undefined) return null
    const template = isBuiltinPlatform(row.platform) ? deps.templates[row.platform] : undefined
    if (template !== undefined) return allowed(fromTemplate(template, row))
    if (row.platform === 'slack') {
      const link = slackPermalink(deps.db, row)
      return link === null ? null : allowed(link)
    }
    return null
  } catch {
    return null
  }
}
