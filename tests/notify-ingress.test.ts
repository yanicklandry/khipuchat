import request from 'supertest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createIngressApp } from '../src/ingress/app'
import { INGRESS_MODULES } from '../src/ingress/modules'
import type { IngressConfig, IngressLogger } from '../src/ingress/types'
import { signCapability } from '../src/ingress/capability'
import { NO_APPROVAL_OFFER, type ApprovalOffer } from '../src/notify/approval-offer'
import { readApprovals, registerApprovalConsumer } from '../src/notify/approvals'
import { planButtons } from '../src/notify/callback-tokens'
import { notifyIngressModule } from '../src/notify/ingress-module'
import { PAGE_HEADERS, escapeHtml, renderConfirmPage, renderMenuPage } from '../src/notify/response-page'
import { getNotification, insertNotification, type NewNotification } from '../src/notify/store'
import type { NotificationRow, TargetConfig } from '../src/notify/types'
import { BASE_FILE, BASE_URL, NOW_S, SIGNING_KEY, fileConfig, openArchive, seedExpeditionVerdict, seqRandom } from './fixtures/notify-fixtures'

const CONFIG: IngressConfig = { host: '127.0.0.1', port: 3335, trustProxy: false, tokens: { master: 'm'.repeat(40), perModule: new Map() }, signingKey: SIGNING_KEY }
const NOW = new Date(NOW_S * 1000)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-ingress-'))
const cfgPath = path.join(dir, 'khipu.notify.json')
fs.writeFileSync(cfgPath, JSON.stringify({ ...BASE_FILE, redaction: { default: 'minimal' } }))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

let db: Database.Database
let logs: string[]
let random: (n: number) => Buffer
const log: IngressLogger = { info: (m) => void logs.push(m), warn: (m) => void logs.push(m), error: (m) => void logs.push(m) }
beforeEach(() => { db = openArchive(); logs = []; random = seqRandom() })
const app = (env: NodeJS.ProcessEnv = { KHIPU_NOTIFY_CONFIG: cfgPath }) => createIngressApp({ config: CONFIG, modules: [notifyIngressModule], db, log, env, now: () => NOW })

const laptop = fileConfig().targets.find((t) => t.id === 'laptop') as TargetConfig
let n = 0
function sent(over: Partial<NewNotification> = {}, offer: ApprovalOffer = NO_APPROVAL_OFFER): { row: NotificationRow; menu: string } {
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `r:${++n}`, decision_id: null, origin: null, urgency: 'high', collapse_key: 'c',
    content: { headline: '#08-expedition (Slack work)', summary: 'new transaction T-123', platform: 'slack', sender: 'Sam', reason: 'Needs an ADV report', suggested_action: null, excerpt: 'raw message text', footer: null, items: [], total: null },
    approval: { action_id: 'adv-report', params: {}, decision_id: null }, open_url: 'https://acme.slack.com/archives/C08EXP/p1', status: 'queued', status_reason: null, now: NOW_S, ...over,
  }).id
  const row = getNotification(db, id)!
  const plan = planButtons(db, { row, target: laptop, callbacks: { available: true, reason: null }, signingKey: SIGNING_KEY, publicBaseUrl: BASE_URL, offer, ttlS: 3600, nowS: NOW_S, random })
  return { row, menu: new URL(plan.menuUrl!).pathname }
}

describe('response pages (Req 3.6, 8.6, 9.6)', () => {
  it('escapes hostile content and keeps standard details for a minimal target', () => {
    const { row } = sent({ content: { headline: '<script>alert(1)</script>', summary: '"><img src=x onerror=1>', platform: 'slack', sender: null, reason: "it's", suggested_action: null, excerpt: 'excerpt', footer: null, items: [], total: null } })
    const page = renderMenuPage({ row, level: 'standard', offered: ['do_it', 'not_important'], cap: 'CAP' })
    expect(page).not.toContain('<script>')
    expect(page).not.toContain('<img')
    expect(page).toContain(escapeHtml('<script>alert(1)</script>'))
    expect(page).toContain('Why: it&#39;s')
    expect(page).not.toContain('excerpt')
    expect(page.match(/<form method="post"/g)).toHaveLength(2)
    expect(page).toContain('action="CAP/do-it"')
    expect(page).toContain('action="CAP/not-important"')
    expect(page).toContain('href="https://acme.slack.com/archives/C08EXP/p1"')
    const confirm = renderConfirmPage({ row, action: 'not_important' })
    expect(confirm.match(/<form method="post">/g)).toHaveLength(1)
  })
})

describe('notify ingress routes (Req 3.5, 9.5, 9.6, 9.9)', () => {
  it('serves the menu and confirm pages with every header, changing nothing', async () => {
    const { row, menu } = sent()
    const res = await request(app()).get(menu)
    expect(res.status).toBe(200)
    for (const [k, v] of Object.entries(PAGE_HEADERS)) expect(res.headers[k.toLowerCase()]).toBe(v)
    // the file sets minimal; the page still shows the standard level, without the excerpt
    expect(res.text).toContain('Why: Needs an ADV report')
    expect(res.text).not.toContain('raw message text')
    expect(res.text.match(/<form/g)).toHaveLength(1)
    const confirm = await request(app()).get(`${menu}/not-important`)
    expect(confirm.status).toBe(200)
    expect((await request(app()).get(`${menu}/do-it`)).status).toBe(400)
    expect((await request(app()).get(`${menu}/explode`)).status).toBe(400)
    expect(getNotification(db, row.id)!.action_taken).toBeNull()
  })

  it('records feedback on POST, then answers 410 already handled', async () => {
    const { decisionId } = seedExpeditionVerdict()
    const { row, menu } = sent({ decision_id: decisionId })
    const res = await request(app()).post(`${menu}/not-important`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, action: 'not_important', outcome: 'feedback_recorded' })
    expect(db.prepare('SELECT feedback FROM triage_decisions WHERE id = ?').pluck().get(decisionId)).toBe('not_important')
    expect(getNotification(db, row.id)!.ack_via).toBe('ntfy')
    const again = await request(app()).post(`${menu}/not-important`).set('Accept', 'text/html')
    expect(again.status).toBe(410)
    expect(again.text).toContain('already marked not important')
    expect((await request(app()).get(menu)).status).toBe(410)
    expect(logs.join('\n')).not.toMatch(/T-123|transaction|Sam/)
  })

  it('records an approval for Do it from the page', async () => {
    registerApprovalConsumer('action-runner', { startFrom: 'beginning' })
    const { row, menu } = sent({ decision_id: 5 }, { offer: () => true })
    const res = await request(app()).post(`${menu}/do-it`).set('Accept', 'text/html')
    expect(res.status).toBe(200)
    expect(res.text).toContain('Do it: recorded.')
    expect(readApprovals('action-runner').records).toEqual([expect.objectContaining({ notification_id: row.id, approved_via: 'page' })])
  })

  it('answers 400 for an action not offered, 404 for an unknown nonce, 410 for an expired one', async () => {
    const { menu } = sent()
    expect((await request(app()).post(`${menu}/do-it`)).body).toEqual({ error: 'not_offered' })
    const unknown = signCapability({ signingKey: SIGNING_KEY, moduleId: 'notify', payload: 'Z'.repeat(22), expiresAt: NOW_S + 100 })
    expect((await request(app()).post(`/v1/notify/a/${unknown}/not-important`)).status).toBe(404)
    expect((await request(app()).get(`/v1/notify/a/${unknown}`)).status).toBe(404)
    // a callback that expired while its capability is still valid
    const { row, menu: m2 } = sent()
    db.prepare('UPDATE notify_callbacks SET expires_at = ? WHERE notification_id = ?').run(NOW_S, row.id)
    expect((await request(app()).post(`${m2}/not-important`)).status).toBe(410)
  })

  it('leaves tampered and expired capabilities to the ingress 401', async () => {
    const { menu } = sent()
    const tampered = menu.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'))
    expect((await request(app()).post(`${tampered}/not-important`)).status).toBe(401)
    const expired = signCapability({ signingKey: SIGNING_KEY, moduleId: 'notify', payload: 'Y'.repeat(22), expiresAt: NOW_S - 1 })
    expect((await request(app()).get(`/v1/notify/a/${expired}`)).status).toBe(401)
  })

  it('reads the config path from the ingress context env', async () => {
    const { menu } = sent()
    const other = path.join(dir, 'full.json')
    fs.writeFileSync(other, JSON.stringify({ ...BASE_FILE, redaction: { default: 'full' } }))
    expect((await request(app({ KHIPU_NOTIFY_CONFIG: other })).get(menu)).text).toContain('raw message text')
    expect((await request(app({ KHIPU_NOTIFY_CONFIG: path.join(dir, 'missing.json') })).get(menu)).status).toBe(200)
  })

  it('is registered in the ingress module list', () => {
    expect(INGRESS_MODULES.map((m) => m.id)).toContain('notify')
  })
})
