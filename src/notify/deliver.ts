// Sends one queued row along its route with retries and fallback (Req 3.4, 4.1, 4.5, 4.6, 7.6
// to 7.8). The first attempt records the presence state, route and position. Per target: plan
// buttons, render, mark sending, send. Transient failures retry the same target up to 3 attempts;
// permanent failures and exhausted retries move to the next target; the end of the route fails.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { PresenceSnapshot } from '../presence/types'
import type { ApprovalOffer } from './approval-offer'
import { deleteCallback } from './callback-store'
import { planButtons } from './callback-tokens'
import type { ChannelSet } from './channels'
import type { ResolvedNotifyConfig } from './config'
import { CHANNEL_LIMITS, effectiveLevel, render } from './redact'
import { availableTargets, chooseRoute, presenceStateOf, readPresenceSafely } from './routing'
import { claimForSend, getNotification, transition } from './store'
import type { ChannelMessage, NotificationRow, SendOutcome } from './types'

export interface DeliverDeps {
  readonly db: Database.Database; readonly config: ResolvedNotifyConfig; readonly channels: ChannelSet
  readonly presence: () => PresenceSnapshot | null; readonly offer: ApprovalOffer
  readonly nowS: () => number; readonly random: (bytes: number) => Buffer; readonly log: (line: string) => void
}
/** skipped: another dispatcher claimed the row first */
export type DeliverResult = 'sent' | 'retry' | 'failed' | 'skipped'
export const RETRY_DELAYS_S: readonly [15, 60] = [15, 60]
export const MAX_TARGET_ATTEMPTS = 3

function fail(deps: DeliverDeps, row: NotificationRow, reason: string, tried: readonly string[]): DeliverResult {
  transition(deps.db, row.id, { status: 'failed', status_reason: reason, next_attempt_at: null }, deps.nowS())
  deps.log(`[notify] failed #${row.id} tried=${tried.length > 0 ? tried.join(',') : 'none'}`)
  return 'failed'
}

/** Chooses the route on the first attempt (or the forced target) and records it. */
function prepare(deps: DeliverDeps, row: NotificationRow, forceTarget: string | undefined): NotificationRow | null {
  if (row.route !== null && forceTarget === undefined) return row
  const state = presenceStateOf(readPresenceSafely(deps.presence))
  let targets: readonly string[]
  if (forceTarget !== undefined) {
    const known = deps.config.targets.find((t) => t.id === forceTarget)
    targets = known?.available === true ? [forceTarget] : []
  } else targets = availableTargets(chooseRoute(row.urgency, state, deps.config.file.routing), deps.config.targets)
  if (targets.length === 0) return null
  transition(deps.db, row.id, { presence_state: state, route: targets, route_pos: 0, target_attempts: 0 }, deps.nowS())
  return getNotification(deps.db, row.id)
}

async function attempt(deps: DeliverDeps, row: NotificationRow, targetId: string): Promise<{ outcome: SendOutcome; callbackId: number | null } | null> {
  const { config } = deps
  const target = config.file.targets.find((t) => t.id === targetId)
  const adapter = target === undefined ? undefined : deps.channels.adapters.get(target.channel)
  if (target === undefined || adapter === undefined) return { outcome: { ok: false, kind: 'permanent', retryAfterS: null, detail: 'target unavailable' }, callbackId: null }
  const now = deps.nowS()
  // Claim first: a second dispatcher (khipu sync --once next to the daemon) must not send it too.
  if (!claimForSend(deps.db, row.id, { target_id: target.id, attempts: row.attempts + 1, target_attempts: row.target_attempts + 1 }, now)) return null
  const plan = planButtons(deps.db, {
    row, target, callbacks: config.callbacks, signingKey: config.secrets.signingKey, publicBaseUrl: config.file.public_base_url,
    offer: deps.offer, ttlS: config.file.callback_ttl_s, nowS: now, random: deps.random, log: deps.log,
  })
  const level = effectiveLevel(target, config.file.redaction.default)
  const text = render({ content: row.content, urgency: row.urgency, level, patterns: config.file.redaction.patterns, limits: CHANNEL_LIMITS[target.channel], detailsLink: level === 'minimal' && plan.menuUrl !== null })
  const message: ChannelMessage = { ...text, urgency: row.urgency, openUrl: row.open_url, menuUrl: plan.menuUrl, buttons: plan.buttons, tag: `khipu-n${row.id}` }
  let outcome: SendOutcome
  try {
    outcome = await adapter.send(target, message)
  } catch {
    outcome = { ok: false, kind: 'transient', retryAfterS: null, detail: 'adapter error' }
  }
  if (outcome.ok) {
    // A Pushover emergency receipt is the reference the follow-ups poll.
    transition(deps.db, row.id, {
      status: 'sent', status_reason: null, channel: target.channel, provider_ref: outcome.receipt ?? outcome.providerRef, rendered_title: text.title,
      rendered_body: text.body, sent_at: deps.nowS(), next_attempt_at: null, followup: outcome.receipt !== null ? 'receipt' : null,
    }, deps.nowS())
  }
  return { outcome, callbackId: plan.callbackId }
}

export async function deliverRow(deps: DeliverDeps, input: NotificationRow, options: { readonly forceTarget?: string } = {}): Promise<DeliverResult> {
  let row = prepare(deps, input, options.forceTarget)
  if (row === null) return fail(deps, input, 'no_available_target', [])
  const route = row.route ?? []
  let lastDetail = 'no_available_target'
  for (let pos = row.route_pos; pos < route.length; pos++) {
    const targetId = route[pos]
    const tried = await attempt(deps, row, targetId)
    if (tried === null) return 'skipped'
    const { outcome, callbackId } = tried
    const fresh = getNotification(deps.db, row.id) ?? row
    if (outcome.ok) {
      deps.log(`[notify] sent #${row.id} target=${targetId} channel=${fresh.channel ?? '-'} presence=${fresh.presence_state ?? 'unknown'} attempt=${fresh.attempts}`)
      return 'sent'
    }
    lastDetail = outcome.detail
    if (outcome.kind === 'transient' && fresh.target_attempts < MAX_TARGET_ATTEMPTS) {
      const base = RETRY_DELAYS_S[Math.min(fresh.target_attempts - 1, RETRY_DELAYS_S.length - 1)]
      const delay = Math.max(base, outcome.retryAfterS ?? 0)
      transition(deps.db, row.id, { status: 'queued', next_attempt_at: deps.nowS() + delay, status_reason: outcome.detail }, deps.nowS())
      deps.log(`[notify] retry #${row.id} target=${targetId} in ${delay}s (${outcome.detail})`)
      return 'retry'
    }
    if (callbackId !== null) deleteCallback(deps.db, callbackId)
    transition(deps.db, row.id, { route_pos: pos + 1, target_attempts: 0, status: 'queued' }, deps.nowS())
    row = getNotification(deps.db, row.id) ?? row
  }
  return fail(deps, row, lastDetail, route)
}
