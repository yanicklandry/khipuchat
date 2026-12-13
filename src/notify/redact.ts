// Redaction levels, patterns, channel limits and shortening (Req 2.2, 2.3, 2.4, 3.1, 3.2, 3.3).
// Pure. Order: patterns in every field, excerpt only at full and capped at 280, then the
// channel limits, shortening the excerpt, the reason, the summary, then the source line.
import type { Urgency } from '../triage/types'
import type { ChannelKind, NotificationContent, RedactionLevel, TargetConfig } from './types'

export const CHANNEL_LIMITS: Readonly<Record<ChannelKind, { readonly title: number; readonly body: number }>> = {
  ntfy: { title: 250, body: 1000 }, pushover: { title: 250, body: 1024 }, telegram: { title: 250, body: 1500 },
}
export const REDACTED = '[redacted]'
export const ELLIPSIS = '…'
export const EXCERPT_CAP = 280

export interface RenderInput {
  readonly content: NotificationContent; readonly urgency: Urgency; readonly level: RedactionLevel
  readonly patterns: readonly RegExp[]; readonly limits: { readonly title: number; readonly body: number }
  /** minimal level: mention the response page */
  readonly detailsLink: boolean
}

const PREFIX: Readonly<Record<Urgency, string>> = { low: 'Low: ', normal: '', high: 'High: ', critical: 'Critical: ' }
const PLATFORM_LABEL: Readonly<Record<string, string>> = {
  telegram: 'Telegram', imessage: 'iMessage', discord: 'Discord', slack: 'Slack', whatsapp: 'WhatsApp', email: 'Email',
  signal: 'Signal', facebook: 'Facebook', zalo: 'Zalo',
}

export function platformLabel(platform: string | null): string {
  return platform === null ? 'khipuchat' : (PLATFORM_LABEL[platform] ?? platform)
}

export function effectiveLevel(target: TargetConfig, globalDefault: RedactionLevel): RedactionLevel {
  return target.redaction ?? globalDefault
}

/** 3.6: the response page never shows less than standard. */
export function pageLevel(globalDefault: RedactionLevel): 'full' | 'standard' {
  return globalDefault === 'full' ? 'full' : 'standard'
}

/** Cuts to at most `max` characters, marking a cut with one ellipsis character. */
export function shorten(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  return `${text.slice(0, max - 1).trimEnd()}${ELLIPSIS}`
}

export function applyPatterns(text: string, patterns: readonly RegExp[]): string {
  let out = text
  for (const p of patterns) out = out.replace(new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`), REDACTED)
  return out
}

/** Every text field with the patterns applied, the excerpt removed below full and capped at 280. */
export function redactContent(c: NotificationContent, level: RedactionLevel, patterns: readonly RegExp[]): NotificationContent {
  const r = (s: string): string => applyPatterns(s, patterns)
  const rn = (s: string | null): string | null => (s === null ? null : r(s))
  return {
    ...c,
    headline: r(c.headline), sender: rn(c.sender), summary: r(c.summary), reason: rn(c.reason),
    suggested_action: rn(c.suggested_action), footer: rn(c.footer), items: c.items.map(r),
    excerpt: level === 'full' && c.excerpt !== null ? shorten(r(c.excerpt), EXCERPT_CAP) : null,
  }
}

interface Parts { sender: string | null; summary: string; reason: string | null; excerpt: string | null }

function bodyLines(c: NotificationContent, p: Parts, urgency: Urgency): string[] {
  const lines: string[] = []
  const first = p.sender !== null && p.sender !== '' ? `${p.sender}: ${p.summary}` : p.summary
  if (first.trim() !== '') lines.push(first)
  if (p.reason !== null && p.reason !== '') lines.push(`Why: ${p.reason}`)
  if (c.suggested_action !== null) lines.push(`Suggested: ${c.suggested_action}`)
  if (p.excerpt !== null && p.excerpt !== '') lines.push(`"${p.excerpt}"`)
  if (c.footer !== null && c.footer !== '') lines.push(c.footer)
  for (const item of c.items) lines.push(`- ${item}`)
  if (c.total !== null && c.total > c.items.length) lines.push(`and ${c.total - c.items.length} more`)
  lines.push(`Urgency: ${urgency}`)
  return lines
}

function fitBody(c: NotificationContent, urgency: Urgency, limit: number): string {
  const parts: Parts = { sender: c.sender, summary: c.summary, reason: c.reason, excerpt: c.excerpt }
  const text = (): string => bodyLines(c, parts, urgency).join('\n')
  // Shortening order: excerpt, reason, summary, source (sender) line; each keeps at least an ellipsis.
  for (const key of ['excerpt', 'reason', 'summary', 'sender'] as const) {
    const over = text().length - limit
    if (over <= 0) break
    const value = parts[key]
    if (value === null || value === '') continue
    parts[key] = shorten(value, Math.max(1, value.length - over))
  }
  return shorten(text(), limit)
}

export function render(input: RenderInput): { readonly title: string; readonly body: string } {
  const { urgency, level, limits } = input
  const prefix = PREFIX[urgency]
  if (level === 'minimal') {
    const lines = [`${platformLabel(input.content.platform)}. Urgency: ${urgency}.`]
    if (input.detailsLink) lines.push('Open the link for details.')
    return { title: shorten(`${prefix}Important message`, limits.title), body: shorten(lines.join('\n'), limits.body) }
  }
  const c = redactContent(input.content, level, input.patterns)
  return { title: shorten(`${prefix}${c.headline}`, limits.title), body: fitBody(c, urgency, limits.body) }
}
