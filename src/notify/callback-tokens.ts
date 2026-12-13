// Mints the per-send callback and plans the buttons (Req 8.1 to 8.6, 9.1). One random 128-bit
// nonce per send; only its sha256 is stored. Link channels (ntfy, Pushover) get capability URLs
// signed with cloud-deployment's signCapability (D3); Telegram gets callback data n1.<nonce>.<x|d>.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3-multiple-ciphers'
import { signCapability } from '../ingress/capability'
import { safeOffer, type ApprovalOffer } from './approval-offer'
import { insertCallback } from './callback-store'
import type { CallbackAvailability } from './config'
import type { ButtonSpec, CallbackAction, NotificationRow, TargetConfig } from './types'

export const CALLBACK_PATH: Readonly<Record<CallbackAction, 'not-important' | 'do-it'>> = { not_important: 'not-important', do_it: 'do-it' }
export const TELEGRAM_CODE: Readonly<Record<CallbackAction, 'x' | 'd'>> = { not_important: 'x', do_it: 'd' }
export const NOTIFY_MODULE_ID = 'notify'
const LABEL: Readonly<Record<CallbackAction, 'Do it' | 'Not important'>> = { do_it: 'Do it', not_important: 'Not important' }

export interface ButtonPlanInput {
  readonly row: NotificationRow; readonly target: TargetConfig
  readonly callbacks: CallbackAvailability; readonly signingKey: string | null; readonly publicBaseUrl: string | null
  readonly offer: ApprovalOffer; readonly ttlS: number; readonly nowS: number
  readonly random: (bytes: number) => Buffer
  readonly log?: (line: string) => void
}
export interface ButtonPlan { readonly buttons: readonly ButtonSpec[]; readonly menuUrl: string | null; readonly callbackId: number | null }

export const nonceHash = (nonce: string): string => createHash('sha256').update(nonce).digest('hex')

/** The actions a notification offers, in display order (Do it first). */
export function offeredActions(row: NotificationRow, offer: ApprovalOffer, log?: (line: string) => void): CallbackAction[] {
  switch (row.kind) {
    case 'test': return ['do_it', 'not_important']
    case 'request': return row.approval !== null ? ['do_it'] : []
    case 'verdict': {
      const a = row.approval
      const doIt = a !== null && row.decision_id !== null && safeOffer(offer, { id: a.action_id, params: a.params }, row.decision_id, log)
      return doIt ? ['do_it', 'not_important'] : ['not_important']
    }
    default: return []
  }
}

/** Telegram only shows https and tg links as url buttons. */
const telegramOpenable = (url: string): boolean => /^(https|tg):/.test(url)

export function planButtons(db: Database.Database, input: ButtonPlanInput): ButtonPlan {
  const { row, target } = input
  const actions = offeredActions(row, input.offer, input.log)
  const open: ButtonSpec[] = row.open_url !== null && (target.channel !== 'telegram' || telegramOpenable(row.open_url))
    ? [{ kind: 'open', label: 'Open', url: row.open_url }] : []
  const mint = (via: 'link' | 'telegram', list: readonly CallbackAction[]): { nonce: string; id: number; expiresAt: number } => {
    const nonce = input.random(16).toString('base64url')
    const expiresAt = input.nowS + input.ttlS
    const id = insertCallback(db, { notificationId: row.id, nonceHash: nonceHash(nonce), via, actions: list, expiresAt, now: input.nowS })
    return { nonce, id, expiresAt }
  }
  if (target.channel === 'telegram') {
    if (actions.length === 0) return { buttons: open, menuUrl: null, callbackId: null }
    const { nonce, id } = mint('telegram', actions)
    const buttons = actions.map((a): ButtonSpec => ({ kind: 'action', action: a, label: LABEL[a], url: null, telegramData: `n1.${nonce}.${TELEGRAM_CODE[a]}` }))
    return { buttons: [...open, ...buttons], menuUrl: null, callbackId: id }
  }
  // Link channels: without callbacks (no public address or signing key) only the Open link (8.5).
  if (!input.callbacks.available || input.signingKey === null || input.publicBaseUrl === null) return { buttons: open, menuUrl: null, callbackId: null }
  const { nonce, id, expiresAt } = mint('link', actions)
  const cap = signCapability({ signingKey: input.signingKey, moduleId: NOTIFY_MODULE_ID, payload: nonce, expiresAt })
  const base = `${input.publicBaseUrl}/v1/${NOTIFY_MODULE_ID}/a/${cap}`
  const buttons = actions.map((a): ButtonSpec => ({ kind: 'action', action: a, label: LABEL[a], url: `${base}/${CALLBACK_PATH[a]}`, telegramData: null }))
  return { buttons: [...open, ...buttons], menuUrl: base, callbackId: id }
}
