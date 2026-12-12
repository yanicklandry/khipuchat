/** Slack credentials: parse account fields, fingerprint them, classify Slack error codes. */
import { createHash } from 'node:crypto'
import type { SlackBackend } from './types'

export interface SlackCredentials {
  readonly backend: SlackBackend
  readonly token: string
  /** URL-encoded d cookie; null for the app backend */
  readonly cookie: string | null
  /** first 12 hex chars of sha256(token + '\n' + cookie) */
  readonly fingerprint: string
}

export type CredentialProblem = 'missing_token' | 'missing_cookie' | 'unsupported_token'

export type CredentialResult =
  | { readonly ok: true; readonly credentials: SlackCredentials }
  | { readonly ok: false; readonly problem: CredentialProblem; readonly message: string }

export function fingerprintOf(token: string, cookie: string | null): string {
  return createHash('sha256').update(`${token}\n${cookie ?? ''}`).digest('hex').slice(0, 12)
}

/** Trims, strips a leading "d=", URL-encodes when the value contains no '%'. */
export function normalizeCookie(raw: string): string {
  let value = raw.trim()
  if (value.startsWith('d=')) value = value.slice(2)
  const semicolon = value.indexOf(';')
  if (semicolon !== -1) value = value.slice(0, semicolon)
  value = value.trim()
  return value.includes('%') ? value : encodeURIComponent(value)
}

/**
 * Reads SLACK_USER_TOKEN and SLACK_COOKIE from the account fields.
 * xoxc- => session backend (cookie required), xoxp- => app backend.
 * Messages never contain any part of the token or cookie.
 */
export function parseSlackCredentials(fields: Readonly<Record<string, string>>): CredentialResult {
  const token = (fields['SLACK_USER_TOKEN'] ?? '').trim()
  const rawCookie = (fields['SLACK_COOKIE'] ?? '').trim()
  if (!token) {
    return { ok: false, problem: 'missing_token', message: 'SLACK_USER_TOKEN is not set' }
  }
  if (token.startsWith('xoxc-')) {
    if (!rawCookie) {
      return {
        ok: false,
        problem: 'missing_cookie',
        message: 'a session token (xoxc-) needs the d session cookie in SLACK_COOKIE',
      }
    }
    const cookie = normalizeCookie(rawCookie)
    return { ok: true, credentials: { backend: 'session', token, cookie, fingerprint: fingerprintOf(token, cookie) } }
  }
  if (token.startsWith('xoxp-')) {
    return { ok: true, credentials: { backend: 'app', token, cookie: null, fingerprint: fingerprintOf(token, null) } }
  }
  const prefix = /^xox[a-z]-/.test(token) ? `${token.slice(0, 4)}-` : 'an unknown prefix'
  return {
    ok: false,
    problem: 'unsupported_token',
    message: `SLACK_USER_TOKEN has ${prefix}; use a session token (xoxc-) or a user token (xoxp-)`,
  }
}

export type FailureClass = 'auth' | 'restricted' | 'conversation' | 'api'

const AUTH_CODES = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])
const RESTRICTED_CODES = new Set(['enterprise_is_restricted', 'team_access_not_granted', 'org_login_required'])
const CONVERSATION_CODES = new Set(['channel_not_found', 'not_in_channel', 'missing_scope', 'is_archived', 'thread_not_found'])

export function classifySlackError(code: string): FailureClass {
  if (AUTH_CODES.has(code)) return 'auth'
  if (RESTRICTED_CODES.has(code)) return 'restricted'
  if (CONVERSATION_CODES.has(code)) return 'conversation'
  return 'api'
}
