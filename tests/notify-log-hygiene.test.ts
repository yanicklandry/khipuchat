import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createIngressApp } from '../src/ingress/app'
import { verifyCapability } from '../src/ingress/capability'
import type { IngressConfig } from '../src/ingress/types'
import { notifyIngressModule } from '../src/notify/ingress-module'
import { startNotifier } from '../src/notify/runtime'
import { pollOnce } from '../src/notify/telegram-poller'
import { createTelegramApi } from '../src/notify/channels/telegram-api'
import { createHttpPort } from '../src/notify/channels/http'
import { recordFeedback } from '../src/triage/feedback'
import type { TelegramTarget } from '../src/notify/types'
import {
  BASE_FILE, NOW_S, SIGNING_KEY, fakeClock, fakeFetch, fakePresenceReader, fileConfig, happyChannels, openArchive, saveSlackIdentity, seedExpeditionVerdict,
} from './fixtures/notify-fixtures'

// No message text, rendered text, nonce, capability or secret in any log line (Req 3.4, 3.5).
const SECRETS = { NTFY_TOKEN: 'ntfy-SECRET-tok', PUSHOVER_APP_TOKEN: 'poAPPsecret', PUSHOVER_USER_KEY: 'poUSERsecret', TELEGRAM_NOTIFY_BOT_TOKEN: '777:BOTsecret' }
const ENV = { KHIPU_NOTIFY_CONFIG: '/cfg/n.json', INGRESS_SIGNING_KEY: SIGNING_KEY, ...SECRETS }
const INGRESS: IngressConfig = { host: '127.0.0.1', port: 3337, trustProxy: false, tokens: { master: 'm'.repeat(40), perModule: new Map() }, signingKey: SIGNING_KEY }

describe('notifier log hygiene', () => {
  it('logs ids, statuses and outcomes only, through dispatch, ingress and Telegram presses', async () => {
    const db = openArchive()
    saveSlackIdentity()
    const logs: string[] = []
    const capture = (l: string): void => { logs.push(l) }
    const f = fakeFetch(happyChannels)
    const clock = fakeClock()
    const file = { ...BASE_FILE, redaction: { default: 'full' } }
    const h = startNotifier({ env: ENV, mode: 'once', fetchImpl: f, nowMs: clock.nowMs, log: capture, readFile: () => JSON.stringify(file), presence: fakePresenceReader('apart'), db, offer: { offer: () => true } })!
    seedExpeditionVerdict({ text: 'Wire 4,200 EUR to account XY99 today', summary: 'Sam asks for a wire transfer', action: { id: 'adv-report', params: { ticket: 'T-9' } } })
    seedExpeditionVerdict({ urgency: 'critical', text: 'Production database is down', summary: 'Outage reported by Sam' })
    await h.drain(10_000)
    h.stop()

    // ingress press through the real app
    const ntfy = f.requests.filter((r) => r.url === 'https://ntfy.example.test/').map((r) => JSON.parse(r.body!) as { actions: Array<{ label: string; url: string }> })
    const notImportantUrl = ntfy[0]!.actions.find((a) => a.label === 'Not important')!.url
    const app = createIngressApp({ config: INGRESS, modules: [notifyIngressModule], db, log: { info: capture, warn: capture, error: capture }, env: {}, now: () => new Date(NOW_S * 1000) })
    await request(app).post(new URL(notImportantUrl).pathname)
    await request(app).post(new URL(notImportantUrl).pathname)

    // a Telegram press through the poller
    const tgTarget = fileConfig().targets.find((t) => t.id === 'tg') as TelegramTarget
    const data = 'n1.AAAAAAAAAAAAAAAAAAAAAA.x'
    const tf = fakeFetch((req) => (req.url.endsWith('/getUpdates')
      ? { json: { ok: true, result: [{ update_id: 1, callback_query: { id: 'q', from: { id: 4242 }, data, message: { message_id: 1, chat: { id: 4242 } } } }] } }
      : { json: { ok: true, result: true } }))
    await pollOnce({ db, api: createTelegramApi(createHttpPort(tf), SECRETS.TELEGRAM_NOTIFY_BOT_TOKEN), targets: [tgTarget], redeem: { recordFeedback, nowS: () => NOW_S }, log: capture, nowS: () => NOW_S }, new AbortController().signal)

    expect(logs.some((l) => l.startsWith('[notify] sent #'))).toBe(true)
    expect(logs.some((l) => /pressed #\d+ not_important via=ntfy/.test(l))).toBe(true)
    const all = logs.join('\n')
    const rendered = db.prepare('SELECT rendered_title, rendered_body FROM notifications WHERE rendered_body IS NOT NULL').all() as Array<{ rendered_title: string; rendered_body: string }>
    expect(rendered.length).toBeGreaterThan(0)
    const cap = new URL(notImportantUrl).pathname.split('/')[4]!
    const nonce = (verifyCapability({ signingKey: SIGNING_KEY, moduleId: 'notify', token: cap, nowS: NOW_S }) as { capability: { payload: string } }).capability.payload
    const forbidden = [
      'Wire 4,200', 'XY99', 'wire transfer', 'Production database', 'Outage', 'Sam', '08-expedition', 'T-9',
      ...rendered.flatMap((r) => [r.rendered_title, ...r.rendered_body.split('\n').filter((l) => l.length > 12)]),
      cap, nonce, 'AAAAAAAAAAAAAAAAAAAAAA', SIGNING_KEY, ...Object.values(SECRETS),
    ]
    for (const s of forbidden) expect(all, s).not.toContain(s)
  })
})
