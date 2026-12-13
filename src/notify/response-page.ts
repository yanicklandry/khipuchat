// Response pages for links opened from a notification (Req 3.6, 8.6, 9.6): menu, confirm and
// result pages. Every text is HTML-escaped; forms POST to the same origin; strict headers.
import { CHANNEL_LIMITS, render } from './redact'
import type { CallbackAction, NotificationRow } from './types'

export const PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex',
  'Cache-Control': 'no-store',
}
export const ACTION_LABEL: Readonly<Record<CallbackAction, string>> = { do_it: 'Do it', not_important: 'Not important' }
export const ACTION_PATH: Readonly<Record<CallbackAction, string>> = { do_it: 'do-it', not_important: 'not-important' }
const PAGE_LIMITS = { title: CHANNEL_LIMITS.ntfy.title, body: 4000 }
const SAFE_OPEN = /^(https|slack|tg|discord):/

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
}

function page(title: string, inner: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="referrer" content="no-referrer"><title>${escapeHtml(title)}</title>`
    + '<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;line-height:1.4}'
    + 'button{font-size:1rem;padding:.6rem 1rem;margin:.3rem .3rem 0 0}p.line{margin:.3rem 0;white-space:pre-wrap}</style>'
    + `</head><body>${inner}</body></html>`
}

function details(row: NotificationRow, level: 'full' | 'standard', patterns: readonly RegExp[]): string {
  const text = render({ content: row.content, urgency: row.urgency, level, patterns, limits: PAGE_LIMITS, detailsLink: false })
  const lines = text.body.split('\n').map((l) => `<p class="line">${escapeHtml(l)}</p>`).join('')
  const open = row.open_url !== null && SAFE_OPEN.test(row.open_url)
    ? `<p><a href="${escapeHtml(row.open_url)}" rel="noreferrer noopener">Open the message</a></p>` : ''
  return `<h1>${escapeHtml(text.title)}</h1>${lines}${open}`
}

const form = (action: CallbackAction, href: string | null): string =>
  `<form method="post"${href === null ? '' : ` action="${escapeHtml(href)}"`}><button type="submit">${escapeHtml(ACTION_LABEL[action])}</button></form>`

/** cap: the capability path segment, used for relative form targets. */
export function renderMenuPage(input: { readonly row: NotificationRow; readonly level: 'full' | 'standard'; readonly offered: readonly CallbackAction[]; readonly cap: string; readonly patterns?: readonly RegExp[] }): string {
  const forms = input.offered.map((a) => form(a, `${input.cap}/${ACTION_PATH[a]}`)).join('')
  return page('Notification', `${details(input.row, input.level, input.patterns ?? [])}${forms}`)
}

export function renderConfirmPage(input: { readonly row: NotificationRow; readonly action: CallbackAction; readonly level?: 'full' | 'standard'; readonly patterns?: readonly RegExp[] }): string {
  return page(`Confirm: ${ACTION_LABEL[input.action]}`,
    `<p>Confirm <strong>${escapeHtml(ACTION_LABEL[input.action])}</strong> for this notification?</p>`
    + `${details(input.row, input.level ?? 'standard', input.patterns ?? [])}${form(input.action, null)}`)
}

export function renderResultPage(input: { readonly title: string; readonly message: string }): string {
  return page(input.title, `<h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>`)
}
