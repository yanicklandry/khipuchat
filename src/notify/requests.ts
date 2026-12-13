// PUBLIC: queue a notification from any khipuchat module and process (Req 2.5, 8.4, 11.1 to
// 11.4). Never throws for invalid input. Imports only the store and the db: no channels,
// presence, triage runtime, or LLM modules, so the ingress and action-runner can use it.
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { CONSUMER_NAME_PATTERN } from '../event-types'
import type { Urgency } from '../triage/types'
import { insertNotification } from './store'
import type { ApprovalSubject, NotificationContent } from './types'

export interface NotificationRequest {
  /** CONSUMER_NAME_PATTERN, e.g. 'action-runner' */
  readonly origin: string
  /** ^[a-z0-9][a-z0-9:._-]{0,127}$, unique per origin */
  readonly key: string
  readonly urgency: Urgency
  /** 1..120 chars, single line */
  readonly title: string
  /** 0..1000 chars */
  readonly body: string
  /** https only, max 512 */
  readonly open_url?: string | null
  /** same pattern as key; default 'request:<origin>' */
  readonly collapse_key?: string | null
  /** presence adds a Do it button (8.4) */
  readonly approval?: ApprovalSubject | null
}
export type RequestErrorCode =
  | 'invalid_origin' | 'invalid_key' | 'invalid_urgency' | 'invalid_title' | 'invalid_body'
  | 'invalid_open_url' | 'invalid_collapse_key' | 'invalid_approval'
export type RequestResult =
  | { readonly ok: true; readonly notification_id: number; readonly created: boolean }
  | { readonly ok: false; readonly error: RequestErrorCode; readonly message: string }

export const REQUEST_KEY_PATTERN = /^[a-z0-9][a-z0-9:._-]{0,127}$/
export const ACTION_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/
const URGENCIES: readonly string[] = ['low', 'normal', 'high', 'critical']

function isHttpsUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || raw.length > 512) return false
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && url.username === '' && url.password === ''
  } catch { return false }
}

/** Validates an approval subject: action id pattern, a JSON object of params up to 4000 chars, optional decision id. */
export function validApprovalSubject(a: unknown): a is ApprovalSubject {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return false
  const s = a as Record<string, unknown>
  if (Object.keys(s).some((k) => !['action_id', 'params', 'decision_id'].includes(k))) return false
  if (typeof s['action_id'] !== 'string' || !ACTION_ID_PATTERN.test(s['action_id'])) return false
  const params = s['params']
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return false
  let text: string
  try { text = JSON.stringify(params) } catch { return false }
  if (text.length > 4000 || JSON.stringify(JSON.parse(text)) !== text) return false
  const d = s['decision_id']
  return d === undefined || d === null || (typeof d === 'number' && Number.isSafeInteger(d) && d > 0)
}

const fail = (error: RequestErrorCode, message: string): RequestResult => ({ ok: false, error, message })

function validate(r: NotificationRequest): RequestResult | null {
  if (typeof r !== 'object' || r === null) return fail('invalid_origin', 'request must be an object')
  if (typeof r.origin !== 'string' || !CONSUMER_NAME_PATTERN.test(r.origin)) return fail('invalid_origin', 'origin must be 1 to 64 lowercase letters, digits, or hyphens, starting with a letter')
  if (typeof r.key !== 'string' || !REQUEST_KEY_PATTERN.test(r.key)) return fail('invalid_key', 'key must match ^[a-z0-9][a-z0-9:._-]{0,127}$')
  if (!URGENCIES.includes(r.urgency)) return fail('invalid_urgency', 'urgency must be low, normal, high, or critical')
  if (typeof r.title !== 'string' || r.title.trim() === '' || r.title.length > 120 || /[\r\n]/.test(r.title)) return fail('invalid_title', 'title must be 1 to 120 characters on one line')
  if (typeof r.body !== 'string' || r.body.length > 1000) return fail('invalid_body', 'body must be at most 1000 characters')
  if (r.open_url !== undefined && r.open_url !== null && !isHttpsUrl(r.open_url)) return fail('invalid_open_url', 'open_url must be an https URL of at most 512 characters')
  if (r.collapse_key !== undefined && r.collapse_key !== null && (typeof r.collapse_key !== 'string' || !REQUEST_KEY_PATTERN.test(r.collapse_key))) return fail('invalid_collapse_key', 'collapse_key must match the key pattern')
  if (r.approval !== undefined && r.approval !== null && !validApprovalSubject(r.approval)) return fail('invalid_approval', 'approval must have an action id, JSON params up to 4000 characters, and an optional decision id')
  return null
}

export function queueNotification(request: NotificationRequest, db: Database.Database = getDb(), nowS: number = Math.floor(Date.now() / 1000)): RequestResult {
  const invalid = validate(request)
  if (invalid !== null) return invalid
  const content: NotificationContent = {
    // The supplied title and body are used as they are (2.5), subject to the channel limits and redaction.
    platform: null, headline: request.title.trim(), sender: null, summary: request.body,
    reason: null, suggested_action: request.approval?.action_id ?? null, excerpt: null, footer: null, items: [], total: null,
  }
  const approval = request.approval == null ? null : { action_id: request.approval.action_id, params: request.approval.params, decision_id: request.approval.decision_id ?? null }
  const out = insertNotification(db, {
    kind: 'request', source_ref: `request:${request.origin}:${request.key}`, decision_id: approval?.decision_id ?? null, origin: request.origin,
    urgency: request.urgency, collapse_key: request.collapse_key ?? `request:${request.origin}`, content, approval,
    open_url: request.open_url ?? null, status: 'pending', status_reason: null, now: nowS,
  })
  return { ok: true, notification_id: out.id, created: out.created }
}
