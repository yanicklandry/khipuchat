import { describe, expect, it } from 'vitest'
import type { AccountHealth } from '../src/account-health'
import type { VerdictRecord } from '../src/triage/outbox'
import { buildHealthContent, buildSummaryContent, buildTestContent, buildVerdictContent, remedyFor } from '../src/notify/content'
import { CHANNEL_LIMITS, ELLIPSIS, effectiveLevel, pageLevel, render, shorten } from '../src/notify/redact'
import type { NotificationContent, NotificationRow } from '../src/notify/types'

const record = (over: Partial<VerdictRecord> = {}): VerdictRecord => ({
  decision_id: 1, event_id: 1, message_id: 1, created_at: 1, rule_id: null, outcome: 'llm',
  verdict: { important: true, urgency: 'high', reason: 'A new transaction needs an ADV report.', summary: 'new transaction T-123', suggested_action: null, presence_snapshot: null },
  source: { platform: 'slack', account: 'work', chat_id: 3, chat_name: '08-expedition', chat_type: 'channel', sender_name: 'Sam Sender', message_timestamp: 1, excerpt: 'New transaction T-123 posted' },
  ...over,
})
const LIMITS = CHANNEL_LIMITS.ntfy
const r = (content: NotificationContent, level: 'full' | 'standard' | 'minimal', over: { patterns?: RegExp[]; limits?: { title: number; body: number }; urgency?: 'low' | 'normal' | 'high' | 'critical'; detailsLink?: boolean } = {}) =>
  render({ content, level, urgency: over.urgency ?? 'high', patterns: over.patterns ?? [], limits: over.limits ?? LIMITS, detailsLink: over.detailsLink ?? false })

describe('verdict content and rendering (Req 1.7, 2.1 to 2.4, 3.1 to 3.3)', () => {
  const c = buildVerdictContent(record())

  it('builds the expedition content with a # channel headline', () => {
    expect(c).toMatchObject({ platform: 'slack', headline: '#08-expedition (Slack work)', sender: 'Sam Sender', summary: 'new transaction T-123', excerpt: 'New transaction T-123 posted' })
  })

  it('renders each level exactly', () => {
    expect(r(c, 'full')).toEqual({
      title: 'High: #08-expedition (Slack work)',
      body: 'Sam Sender: new transaction T-123\nWhy: A new transaction needs an ADV report.\n"New transaction T-123 posted"\nUrgency: high',
    })
    expect(r(c, 'standard').body).toBe('Sam Sender: new transaction T-123\nWhy: A new transaction needs an ADV report.\nUrgency: high')
    expect(r(c, 'minimal')).toEqual({ title: 'High: Important message', body: 'Slack. Urgency: high.' })
    expect(r(c, 'minimal', { detailsLink: true }).body).toBe('Slack. Urgency: high.\nOpen the link for details.')
  })

  it('prefixes titles by urgency', () => {
    expect(['low', 'normal', 'high', 'critical'].map((u) => r(c, 'standard', { urgency: u as 'low' }).title)).toEqual([
      'Low: #08-expedition (Slack work)', '#08-expedition (Slack work)', 'High: #08-expedition (Slack work)', 'Critical: #08-expedition (Slack work)',
    ])
  })

  it('applies patterns in every field', () => {
    const out = r(c, 'full', { patterns: [/T-\d+/g, /sam/gi] })
    expect(`${out.title}\n${out.body}`).not.toMatch(/T-123|Sam/i)
    expect(out.body).toContain('[redacted] Sender: new transaction [redacted]')
  })

  it('caps the excerpt at 280 and shortens excerpt, then reason, then summary, then sender at the limit', () => {
    const long = buildVerdictContent(record({ source: { ...record().source!, excerpt: 'x'.repeat(600) } }))
    expect(long.excerpt).toHaveLength(280)
    const out = r({ ...c, excerpt: 'e'.repeat(280), reason: 'r'.repeat(300), summary: 's'.repeat(150) }, 'full', { limits: { title: 250, body: 400 } })
    expect(out.body.length).toBeLessThanOrEqual(400)
    const lines = out.body.split('\n')
    expect(lines[0]).toBe(`Sam Sender: ${'s'.repeat(150)}`)
    // the excerpt is cut to its ellipsis first, then the reason; the summary stays whole
    expect(lines[2]).toBe(`"${ELLIPSIS}"`)
    expect(lines[1]!.endsWith(`r${ELLIPSIS}`)).toBe(true)
    expect(lines[3]).toBe('Urgency: high')
    const tighter = r({ ...c, excerpt: 'e'.repeat(280), reason: 'r'.repeat(300), summary: 's'.repeat(150) }, 'full', { limits: { title: 250, body: 200 } })
    expect(tighter.body.length).toBeLessThanOrEqual(200)
    expect(tighter.body).toContain(`r${ELLIPSIS}`)
    expect(tighter.body.endsWith('Urgency: high')).toBe(true)
  })

  it('handles a missing source and long titles', () => {
    const gone = buildVerdictContent(record({ source: null }))
    expect(gone.headline).toBe('Important message (source unavailable)')
    expect(r(gone, 'full').body).toBe('new transaction T-123\nWhy: A new transaction needs an ADV report.\nUrgency: high')
    expect(r(c, 'full', { limits: { title: 10, body: 1000 } }).title).toBe(`High: #08${ELLIPSIS}`)
    expect(shorten('abcdef', 3)).toBe(`ab${ELLIPSIS}`)
  })

  it('computes effective and page levels', () => {
    expect(effectiveLevel({ redaction: null } as never, 'standard')).toBe('standard')
    expect(effectiveLevel({ redaction: 'minimal' } as never, 'full')).toBe('minimal')
    expect([pageLevel('full'), pageLevel('standard'), pageLevel('minimal')]).toEqual(['full', 'standard', 'standard'])
  })
})

const health = (over: Partial<AccountHealth> = {}): AccountHealth => ({
  platform: 'slack', account: 'work', status: 'needs_reauth', reason: 'invalid_auth', detail: 'Token rejected', fingerprint: null, changedAt: 1, checkedAt: 1, seq: 1, ...over,
} as AccountHealth)

describe('health, summary and test content (Req 10.2, 10.3, 6.2)', () => {
  it('names the problem and the remedy, and the resolution', () => {
    const p = buildHealthContent(health(), 'problem')
    expect(p).toMatchObject({ headline: 'Slack work: needs re-auth', summary: 'Token rejected', footer: 'Run: khipu slack login --account work' })
    expect(r(p, 'standard').body).toBe('Token rejected\nRun: khipu slack login --account work\nUrgency: high')
    expect(buildHealthContent(health(), 'resolved')).toMatchObject({ headline: 'Slack work: healthy again', footer: null })
    expect(remedyFor({ platform: 'telegram', account: 'default' } as never)).toBe('Check: khipu sync status')
  })

  it('summarizes up to 5 items, flattening earlier summaries', () => {
    const row = (i: number): NotificationRow => ({ kind: 'verdict', content: { ...buildVerdictContent(record()), summary: `item ${i}` } } as NotificationRow)
    const s = buildSummaryContent('burst:chat:3', [row(1), row(2), row(3)])
    expect(s.headline).toBe('3 more important messages in #08-expedition (Slack work)')
    expect(s.items).toEqual(['#08-expedition (Slack work): item 1', '#08-expedition (Slack work): item 2', '#08-expedition (Slack work): item 3'])
    const earlier = { kind: 'summary', content: s } as NotificationRow
    const q = buildSummaryContent('quiet', [earlier, row(4), row(5), row(6)])
    expect(q.headline).toBe('6 alerts during quiet hours')
    expect(q.items).toHaveLength(5)
    expect(q.total).toBe(6)
    expect(r(q, 'standard').body.split('\n').slice(-2)).toEqual(['and 1 more', 'Urgency: high'])
  })

  it('builds the test content', () => {
    expect(buildTestContent(0)).toMatchObject({ headline: 'khipuchat test notification', summary: 'Sent at 1970-01-01T00:00:00.000Z. Buttons only acknowledge.' })
  })
})
