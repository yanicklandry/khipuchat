import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { verifyCapability } from '../src/ingress/capability'
import { recordFeedback } from '../src/triage/feedback'
import { NO_APPROVAL_OFFER, type ApprovalOffer } from '../src/notify/approval-offer'
import { nonceHash, offeredActions, planButtons, type ButtonPlanInput } from '../src/notify/callback-tokens'
import { peekCallback, redeemCallback, type RedeemDeps } from '../src/notify/callbacks'
import { findCallbackByHash } from '../src/notify/callback-store'
import { readApprovals, registerApprovalConsumer } from '../src/notify/approvals'
import { getNotification, insertNotification, transition, type NewNotification } from '../src/notify/store'
import type { NotificationRow, TargetConfig } from '../src/notify/types'
import { BASE_URL, NOW_S, SIGNING_KEY, fileConfig, openArchive, seedExpeditionVerdict, seqRandom } from './fixtures/notify-fixtures'

let db: Database.Database
let random: (n: number) => Buffer
beforeEach(() => { db = openArchive(); random = seqRandom() })

const targets = fileConfig().targets
const T = (id: string): TargetConfig => targets.find((t) => t.id === id)!
const YES: ApprovalOffer = { offer: () => true }
let ref = 0
function row(over: Partial<NewNotification> = {}): NotificationRow {
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `r:${++ref}`, decision_id: 1, origin: null, urgency: 'high', collapse_key: 'c',
    content: { headline: 'h', summary: 's', platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
    approval: { action_id: 'adv-report', params: { t: 'T-1' }, decision_id: null }, open_url: 'https://acme.slack.com/x', status: 'pending', status_reason: null, now: NOW_S, ...over,
  }).id
  return getNotification(db, id)!
}
const plan = (r: NotificationRow, target: string, over: Partial<ButtonPlanInput> = {}) => planButtons(db, {
  row: r, target: T(target), callbacks: { available: true, reason: null }, signingKey: SIGNING_KEY, publicBaseUrl: BASE_URL,
  offer: NO_APPROVAL_OFFER, ttlS: 86400, nowS: NOW_S, random, ...over,
})

describe('button plans (Req 8.1 to 8.6, 9.1)', () => {
  it('offers actions per kind', () => {
    expect(offeredActions(row(), NO_APPROVAL_OFFER)).toEqual(['not_important'])
    expect(offeredActions(row(), YES)).toEqual(['do_it', 'not_important'])
    expect(offeredActions(row({ approval: null }), YES)).toEqual(['not_important'])
    expect(offeredActions(row({ kind: 'request', origin: 'action-runner' }), NO_APPROVAL_OFFER)).toEqual(['do_it'])
    expect(offeredActions(row({ kind: 'request', approval: null }), YES)).toEqual([])
    expect(offeredActions(row({ kind: 'test', approval: null }), NO_APPROVAL_OFFER)).toEqual(['do_it', 'not_important'])
    expect(offeredActions(row({ kind: 'health', approval: null }), YES)).toEqual([])
    expect(offeredActions(row({ kind: 'summary', approval: null }), YES)).toEqual([])
  })

  it('passes the stored subject to the offer and treats a throw as no', () => {
    const seen: unknown[] = []
    offeredActions(row({ decision_id: 9 }), { offer: (a, id) => { seen.push([a, id]); return false } })
    expect(seen).toEqual([[{ id: 'adv-report', params: { t: 'T-1' } }, 9]])
    expect(offeredActions(row(), { offer: () => { throw new Error('x') } }, () => {})).toEqual(['not_important'])
  })

  it('mints link capabilities that verify with the ingress helper, storing only the nonce hash', () => {
    const r = row()
    const p = plan(r, 'laptop', { offer: YES })
    expect(p.buttons.map((b) => b.label)).toEqual(['Open', 'Do it', 'Not important'])
    expect(p.menuUrl).toMatch(new RegExp(`^${BASE_URL}/v1/notify/a/[A-Za-z0-9_.-]+$`))
    const cap = p.menuUrl!.split('/').pop()!
    const v = verifyCapability({ signingKey: SIGNING_KEY, moduleId: 'notify', token: cap, nowS: NOW_S })
    expect(v.ok).toBe(true)
    const nonce = (v as { capability: { payload: string } }).capability.payload
    expect(findCallbackByHash(db, nonceHash(nonce))).toMatchObject({ id: p.callbackId, via: 'link', actions: ['do_it', 'not_important'], expires_at: NOW_S + 86400 })
    expect(db.prepare('SELECT COUNT(*) FROM notify_callbacks WHERE nonce_hash = ?').pluck().get(nonce)).toBe(0)
    expect(p.buttons[1]).toMatchObject({ url: `${p.menuUrl}/do-it` })
    expect(p.buttons[2]).toMatchObject({ url: `${p.menuUrl}/not-important` })
  })

  it('plans Telegram callback data within 64 bytes, and only https or tg Open buttons', () => {
    const p = plan(row(), 'tg', { offer: YES })
    const data = p.buttons.filter((b) => b.kind === 'action').map((b) => (b as { telegramData: string }).telegramData)
    expect(data).toHaveLength(2)
    for (const d of data) {
      expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64)
      expect(d).toMatch(/^n1\.[A-Za-z0-9_-]{22}\.(d|x)$/)
    }
    expect(p.menuUrl).toBeNull()
    expect(plan(row({ open_url: 'slack://channel?id=C1' }), 'tg').buttons.map((b) => b.label)).toEqual(['Not important'])
    expect(plan(row({ kind: 'health', approval: null }), 'tg')).toEqual({ buttons: [{ kind: 'open', label: 'Open', url: 'https://acme.slack.com/x' }], menuUrl: null, callbackId: null })
  })

  it('degrades to the Open link when callbacks are unavailable, keeping Telegram buttons', () => {
    const off = { callbacks: { available: false, reason: 'INGRESS_SIGNING_KEY not set' }, signingKey: null }
    expect(plan(row(), 'laptop', off)).toEqual({ buttons: [{ kind: 'open', label: 'Open', url: 'https://acme.slack.com/x' }], menuUrl: null, callbackId: null })
    expect(plan(row(), 'tg', off).buttons.map((b) => b.label)).toEqual(['Open', 'Not important'])
  })

  it('still gives link channels a menu page with no actions', () => {
    const p = plan(row({ kind: 'summary', approval: null }), 'phone')
    expect(p.buttons.map((b) => b.label)).toEqual(['Open'])
    expect(p.menuUrl).not.toBeNull()
  })
})

const deps = (nowS = NOW_S): RedeemDeps => ({ db, recordFeedback, nowS: () => nowS })
function linkNonce(r: NotificationRow, offer: ApprovalOffer = NO_APPROVAL_OFFER): string {
  const cap = plan(r, 'laptop', { offer, random: () => Buffer.alloc(16, r.id) }).menuUrl!.split('/').pop()!
  return (verifyCapability({ signingKey: SIGNING_KEY, moduleId: 'notify', token: cap, nowS: NOW_S }) as { capability: { payload: string } }).capability.payload
}

describe('redeem (Req 9.2 to 9.5, 9.7, 11.6, 13.4)', () => {
  it('records "not important" feedback in the triage decision', () => {
    const { decisionId } = seedExpeditionVerdict()
    const r = row({ decision_id: decisionId })
    const res = redeemCallback(deps(), { nonce: linkNonce(r), action: 'not_important', via: 'ntfy' })
    expect(res).toEqual({ ok: true, notificationId: r.id, action: 'not_important', outcome: 'feedback_recorded' })
    expect(db.prepare('SELECT feedback, feedback_source FROM triage_decisions WHERE id = ?').get(decisionId)).toEqual({ feedback: 'not_important', feedback_source: 'notifier' })
    expect(getNotification(db, r.id)).toMatchObject({ action_taken: 'not_important', ack_via: 'ntfy', acked_at: NOW_S })
  })

  it('maps a pruned decision to feedback unavailable', () => {
    const r = row({ decision_id: 424242 })
    expect(redeemCallback(deps(), { nonce: linkNonce(r), action: 'not_important', via: 'page' })).toMatchObject({ ok: true, outcome: 'feedback_unavailable' })
  })

  it('records one approval for Do it, and a second press reports the action taken', () => {
    registerApprovalConsumer('action-runner', { startFrom: 'beginning' })
    const r = row({ decision_id: 9 })
    const linkN = linkNonce(r, YES)
    const tg = plan(r, 'tg', { offer: YES, random: () => Buffer.alloc(16, 99) })
    expect(redeemCallback(deps(), { nonce: linkN, action: 'do_it', via: 'page' })).toMatchObject({ ok: true, outcome: 'approval_recorded' })
    const tgNonce = (tg.buttons.find((b) => b.kind === 'action') as { telegramData: string }).telegramData.split('.')[1]!
    expect(redeemCallback(deps(), { nonce: tgNonce, action: 'not_important', via: 'telegram' })).toEqual({ ok: false, error: 'already_handled', taken: 'do_it', notificationId: r.id })
    expect(readApprovals('action-runner').records).toEqual([expect.objectContaining({ notification_id: r.id, decision_id: 9, action_id: 'adv-report', params: { t: 'T-1' }, approved_via: 'page', request_origin: null })])
  })

  it('records request approvals with their origin and key', () => {
    registerApprovalConsumer('action-runner', { startFrom: 'beginning' })
    const r = row({ kind: 'request', origin: 'action-runner', source_ref: 'request:action-runner:run:7', decision_id: null })
    redeemCallback(deps(), { nonce: linkNonce(r), action: 'do_it', via: 'ntfy' })
    expect(readApprovals('action-runner').records[0]).toMatchObject({ request_origin: 'action-runner', request_key: 'run:7', approved_via: 'ntfy' })
  })

  it('rejects unknown, expired, not offered, and wrong-channel presses without writing', () => {
    const r = row()
    const n = linkNonce(r)
    const before = JSON.stringify(getNotification(db, r.id))
    expect(redeemCallback(deps(), { nonce: 'A'.repeat(22), action: 'not_important', via: 'page' })).toMatchObject({ ok: false, error: 'unknown' })
    expect(redeemCallback(deps(), { nonce: 'bad nonce', action: 'not_important', via: 'page' })).toMatchObject({ ok: false, error: 'unknown' })
    expect(redeemCallback(deps(NOW_S + 86400), { nonce: n, action: 'not_important', via: 'page' })).toMatchObject({ ok: false, error: 'expired' })
    expect(redeemCallback(deps(), { nonce: n, action: 'do_it', via: 'page' })).toMatchObject({ ok: false, error: 'not_offered' })
    expect(redeemCallback(deps(), { nonce: n, action: 'not_important', via: 'telegram' })).toMatchObject({ ok: false, error: 'unknown' })
    expect(JSON.stringify(getNotification(db, r.id))).toBe(before)
    expect(db.prepare('SELECT COUNT(*) FROM notify_approvals').pluck().get()).toBe(0)
  })

  it('flags a pending Pushover receipt for cancellation', () => {
    const r = row()
    transition(db, r.id, { followup: 'receipt' }, NOW_S)
    redeemCallback(deps(), { nonce: linkNonce(r), action: 'not_important', via: 'pushover' as never })
    expect(getNotification(db, r.id)!.followup).toBe('cancel')
  })

  it('only acknowledges test rows', () => {
    registerApprovalConsumer('action-runner', { startFrom: 'beginning' })
    const r = row({ kind: 'test', decision_id: null })
    expect(redeemCallback(deps(), { nonce: linkNonce(r), action: 'do_it', via: 'page' })).toMatchObject({ ok: true, outcome: 'test_acknowledged' })
    expect(readApprovals('action-runner').records).toEqual([])
  })

  it('peeks read-only for the pages', () => {
    const r = row()
    const n = linkNonce(r)
    expect(peekCallback(db, n, NOW_S)).toMatchObject({ row: { id: r.id }, offered: ['not_important'] })
    expect(peekCallback(db, n, NOW_S + 86400)).toEqual({ error: 'expired' })
    expect(peekCallback(db, 'x', NOW_S)).toEqual({ error: 'unknown' })
    expect(getNotification(db, r.id)!.action_taken).toBeNull()
  })
})
