// Pushover messages and emergency receipts (Req 2.2, 7.2, 7.3, 7.9). Form bodies; critical
// sends priority 2 with retry and expire. 429 (monthly quota) is permanent for this attempt so
// the route falls through; 5xx and network errors are transient with a 5 s minimum delay.
import { URGENCY_PRIORITY, type ChannelAdapter, type ChannelMessage, type PushoverTarget, type SendOutcome } from '../types'
import { isFailure, type HttpFailure, type HttpPort } from './http'

export const PUSHOVER_API = 'https://api.pushover.net/1'
export const PUSHOVER_MIN_RETRY_S = 5
const LOW_QUOTA = 100
const DAY_MS = 86_400_000

export interface PushoverReceiptStatus { readonly acknowledged: boolean; readonly acknowledgedAt: number | null; readonly expired: boolean }
export interface PushoverReceipts {
  pollReceipt(receipt: string): Promise<PushoverReceiptStatus | HttpFailure>
  /** retry: a transient failure, worth another try later */
  cancelReceipt(receipt: string): Promise<{ readonly ok: boolean; readonly retry?: boolean }>
}
export interface PushoverOptions { readonly log?: (line: string) => void; readonly nowMs?: () => number }

const RECEIPT = /^[A-Za-z0-9]{1,64}$/

export function pushoverForm(target: PushoverTarget, m: ChannelMessage, secrets: { appToken: string; userKey: string }): Record<string, string> {
  const priority = URGENCY_PRIORITY[m.urgency].pushover
  const form: Record<string, string> = {
    token: secrets.appToken, user: secrets.userKey, title: m.title, message: m.body, priority: String(priority), tags: m.tag,
  }
  const link = m.menuUrl ?? m.openUrl
  if (link !== null) { form['url'] = link; form['url_title'] = m.menuUrl !== null ? 'Open / respond' : 'Open' }
  if (target.device !== null) form['device'] = target.device
  if (target.sound !== null) form['sound'] = target.sound
  if (priority === 2) { form['retry'] = String(target.emergency.retry_s); form['expire'] = String(target.emergency.expire_s) }
  return form
}

export function createPushoverAdapter(http: HttpPort, secrets: { readonly appToken: string; readonly userKey: string }, options: PushoverOptions = {}): ChannelAdapter & PushoverReceipts {
  const log = options.log ?? ((line: string) => { console.log(line) })
  const nowMs = options.nowMs ?? Date.now
  let lastQuotaWarning = Number.NEGATIVE_INFINITY
  return {
    channel: 'pushover',
    async send(target, message): Promise<SendOutcome> {
      if (target.channel !== 'pushover') return { ok: false, kind: 'permanent', retryAfterS: null, detail: 'wrong channel' }
      const res = await http.request({ method: 'POST', url: `${PUSHOVER_API}/messages.json`, form: pushoverForm(target, message, secrets) })
      if (isFailure(res)) {
        if (res.status === 429) return { ok: false, kind: 'permanent', retryAfterS: null, detail: 'http 429 quota' }
        if (res.kind === 'transient') return { ok: false, kind: 'transient', retryAfterS: Math.max(PUSHOVER_MIN_RETRY_S, res.retryAfterS ?? 0), detail: res.detail }
        return { ok: false, kind: 'permanent', retryAfterS: null, detail: res.detail }
      }
      const remaining = Number(res.header('x-limit-app-remaining'))
      if (Number.isFinite(remaining) && res.header('x-limit-app-remaining') !== null && remaining < LOW_QUOTA && nowMs() - lastQuotaWarning >= DAY_MS) {
        lastQuotaWarning = nowMs()
        log(`[notify] pushover monthly quota low: ${remaining} messages left`)
      }
      const body = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as { status?: unknown; request?: unknown; receipt?: unknown }
      if (body.status !== 1) return { ok: false, kind: 'permanent', retryAfterS: null, detail: 'status not 1' }
      return { ok: true, providerRef: typeof body.request === 'string' ? body.request : null, receipt: typeof body.receipt === 'string' ? body.receipt : null }
    },
    async pollReceipt(receipt) {
      if (!RECEIPT.test(receipt)) return { kind: 'permanent', retryAfterS: null, detail: 'bad receipt', status: null, json: null }
      const res = await http.request({ method: 'GET', url: `${PUSHOVER_API}/receipts/${receipt}.json?token=${encodeURIComponent(secrets.appToken)}` })
      if (isFailure(res)) return res
      const b = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as Record<string, unknown>
      const at = Number(b['acknowledged_at'])
      return { acknowledged: b['acknowledged'] === 1, acknowledgedAt: b['acknowledged'] === 1 && at > 0 ? at : null, expired: b['expired'] === 1 }
    },
    async cancelReceipt(receipt) {
      if (!RECEIPT.test(receipt)) return { ok: false }
      const res = await http.request({ method: 'POST', url: `${PUSHOVER_API}/receipts/${receipt}/cancel.json`, form: { token: secrets.appToken } })
      return isFailure(res) ? { ok: false, retry: res.kind === 'transient' } : { ok: true }
    },
  }
}
