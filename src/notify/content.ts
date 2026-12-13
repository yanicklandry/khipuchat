// Notification content from its sources: verdicts, account health, summaries, tests (Req 1.7,
// 2.1, 2.5, 10.2, 10.3). Pure; rendering is in redact.ts.
import type { AccountHealth } from '../account-health'
import type { VerdictRecord } from '../triage/outbox'
import { platformLabel, shorten } from './redact'
import type { DeferBucket, NotificationContent, NotificationRow } from './types'

const EMPTY: Omit<NotificationContent, 'headline' | 'summary'> = {
  platform: null, sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null,
}

export function buildVerdictContent(record: VerdictRecord): NotificationContent {
  const v = record.verdict
  const s = record.source
  const common = {
    summary: shorten(v.summary, 200), reason: shorten(v.reason, 500), suggested_action: v.suggested_action?.id ?? null,
  }
  if (s === null) {
    return { ...EMPTY, ...common, headline: 'Important message (source unavailable)' }
  }
  const chat = s.platform === 'slack' && s.chat_type === 'channel' && !s.chat_name.startsWith('#') ? `#${s.chat_name}` : s.chat_name
  return {
    ...EMPTY, ...common,
    platform: s.platform,
    headline: shorten(`${chat} (${platformLabel(s.platform)} ${s.account})`, 120),
    sender: s.sender_name,
    excerpt: s.excerpt === '' ? null : shorten(s.excerpt, 280),
  }
}

const STATUS_LABEL: Readonly<Record<string, string>> = {
  needs_reauth: 'needs re-auth', restricted: 'restricted', misconfigured: 'misconfigured', degraded: 'degraded', ok: 'healthy again',
}

export function remedyFor(h: Pick<AccountHealth, 'platform' | 'account'>): string {
  return h.platform === 'slack' ? `Run: khipu slack login --account ${h.account}` : 'Check: khipu sync status'
}

export function buildHealthContent(h: AccountHealth, kind: 'problem' | 'resolved'): NotificationContent {
  const label = kind === 'resolved' ? STATUS_LABEL['ok'] : (STATUS_LABEL[h.status] ?? h.status)
  return {
    ...EMPTY,
    platform: h.platform,
    headline: shorten(`${platformLabel(h.platform)} ${h.account}: ${label}`, 120),
    summary: kind === 'resolved' ? 'The account works again.' : shorten(h.detail ?? h.reason ?? h.status, 200),
    footer: kind === 'resolved' ? null : remedyFor(h),
  }
}

/** Member lines (flattening earlier summaries) and the total count. */
function members(rows: readonly NotificationRow[]): { lines: string[]; total: number } {
  const lines: string[] = []
  let total = 0
  for (const row of rows) {
    if (row.kind === 'summary') {
      lines.push(...row.content.items)
      total += row.content.total ?? row.content.items.length
    } else {
      const c = row.content
      lines.push(shorten(c.summary.trim() === '' ? c.headline : `${c.headline}: ${c.summary}`, 200))
      total += 1
    }
  }
  return { lines, total }
}

export function buildSummaryContent(bucket: DeferBucket, rows: readonly NotificationRow[]): NotificationContent {
  const { lines, total } = members(rows)
  const platforms = new Set(rows.map((r) => r.content.platform))
  const platform = platforms.size === 1 ? [...platforms][0] : null
  let headline: string
  if (bucket === 'quiet') headline = `${total} alerts during quiet hours`
  else if (bucket === 'rate') headline = `${total} alerts held by the hourly limit`
  else {
    const first = rows.find((r) => r.kind !== 'summary') ?? rows[0]
    const where = first?.kind === 'summary' ? first.content.headline.replace(/^\d+ more important messages in /, '') : (first?.content.headline ?? 'one chat')
    headline = `${total} more important messages in ${where}`
  }
  return { ...EMPTY, platform, headline: shorten(headline, 120), summary: '', items: lines.slice(0, 5), total }
}

export function buildTestContent(nowS: number): NotificationContent {
  return {
    ...EMPTY,
    headline: 'khipuchat test notification',
    summary: `Sent at ${new Date(nowS * 1000).toISOString()}. Buttons only acknowledge.`,
  }
}
