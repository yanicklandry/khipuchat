import * as path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { resolveCommand } from '../src/khipu'
import { registerVerdictConsumer } from '../src/triage/outbox'
import { registerApprovalConsumer } from '../src/notify/approvals'
import { runNotifyCli, type RunNotifyCliOptions } from '../src/notify/cli'
import { redeemCallback } from '../src/notify/callbacks'
import { recordFeedback } from '../src/triage/feedback'
import { getNotification, insertNotification, transition } from '../src/notify/store'
import {
  ALL_SECRETS, BASE_FILE, NOW_S, SIGNING_KEY, fakeFetch, fakePresenceReader, happyChannels, openArchive, zoned, type FakeFetch,
} from './fixtures/notify-fixtures'

const ENV = { KHIPU_NOTIFY_CONFIG: '/cfg/n.json', INGRESS_SIGNING_KEY: SIGNING_KEY, PUSHOVER_APP_TOKEN: ALL_SECRETS.pushover!.appToken, PUSHOVER_USER_KEY: ALL_SECRETS.pushover!.userKey, TELEGRAM_NOTIFY_BOT_TOKEN: ALL_SECRETS.telegramBotToken!, NTFY_TOKEN: ALL_SECRETS.ntfyToken! }
const SECRET_VALUES = [SIGNING_KEY, ...Object.values(ENV).filter((v) => v !== '/cfg/n.json')]

let db: Database.Database
let out: string[]
let err: string[]
beforeEach(() => { db = openArchive(); out = []; err = [] })

async function cli(argv: string[], over: Partial<RunNotifyCliOptions> = {}, file: unknown = BASE_FILE): Promise<number> {
  return runNotifyCli(argv, {
    env: ENV, out: (l) => out.push(l), err: (l) => err.push(l), openDb: () => db, nowMs: () => NOW_S * 1000,
    readFile: () => (file === null ? null : JSON.stringify(file)), presence: fakePresenceReader('apart'), fetchImpl: fakeFetch(happyChannels), ...over,
  })
}
const noSecrets = () => { const all = [...out, ...err].join('\n'); for (const s of SECRET_VALUES) expect(all).not.toContain(s) }
let ref = 0
function seedRow(status: 'sent' | 'failed' | 'suppressed', over: Record<string, unknown> = {}): number {
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `r:${++ref}`, decision_id: null, origin: null, urgency: 'high', collapse_key: 'c',
    content: { headline: 'h', summary: 'secret message words', platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
    approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S - 60,
  }).id
  transition(db, id, { status, rendered_title: 'High: h', rendered_body: 'secret message words\nUrgency: high', target_id: 'phone', channel: 'ntfy', attempts: 1, presence_state: 'apart', ...over }, NOW_S - 60)
  return id
}

describe('khipu notify status (Req 8.5, 12.2)', () => {
  it('warns about an open_links plugin id with no chats in the archive (plugin-platforms follow-up)', async () => {
    expect(await cli(['status'], {}, { ...BASE_FILE, open_links: { 'echo-lane': 'https://echo.example.test/{chat_id}' } })).toBe(0)
    expect(out.filter((l) => l.startsWith('[notify] warning:'))).toEqual([expect.stringMatching(/^\[notify\] warning: open_links\.echo-lane: no built-in or plugin platform named 'echo-lane'/)])
  })

  it('prints targets, credential presence, callbacks, feed lag, counts, failures and approval consumers', async () => {
    registerVerdictConsumer('notifier')
    registerApprovalConsumer('action-runner')
    seedRow('sent'); seedRow('failed', { status_reason: 'http 403' })
    expect(await cli(['status'])).toBe(0)
    expect(out).toEqual([
      'config: /cfg/n.json',
      'notifications: enabled',
      'target laptop ntfy available; NTFY_TOKEN set (optional)',
      'target phone ntfy available; NTFY_TOKEN set (optional)',
      'target critical pushover available; PUSHOVER_APP_TOKEN set, PUSHOVER_USER_KEY set',
      'target tg telegram available; TELEGRAM_NOTIFY_BOT_TOKEN set',
      'callbacks: enabled',
      'verdict feed: position 0, 0 important pending',
      'last 24 h: failed=1 sent=1',
      `last failure phone: ${new Date((NOW_S - 60) * 1000).toISOString().replace('.000Z', 'Z')} http 403`,
      'approval consumers: action-runner position 0, 0 pending',
    ])
    noSecrets()
  })

  it('shows the disabled-callback reason and missing credentials', async () => {
    expect(await cli(['status'], { env: { KHIPU_NOTIFY_CONFIG: '/cfg/n.json' } })).toBe(0)
    expect(out).toContain('callbacks: disabled (INGRESS_SIGNING_KEY not set)')
    expect(out).toContain('target critical pushover unavailable (PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY are required); PUSHOVER_APP_TOKEN missing, PUSHOVER_USER_KEY missing')
    expect(out).toContain('verdict feed: notifier not registered yet (starts with the sync daemon)')
  })

  it('reports disabled and invalid configurations', async () => {
    expect(await cli(['status'], {}, null)).toBe(0)
    expect(out).toContain('notifications: disabled (no config file at /cfg/n.json)')
    out = []
    expect(await cli(['status'], {}, { ...BASE_FILE, version: 9 })).toBe(1)
    expect(out).toEqual(['config: /cfg/n.json', 'notifications: disabled (invalid config)', '[notify] config problem: version: must be 1'])
  })
})

describe('khipu notify log (Req 12.3)', () => {
  it('lists newest first with filters and limits, text only on request', async () => {
    const a = seedRow('sent'); const b = seedRow('suppressed', { status_reason: 'duplicate' }); const c = seedRow('sent')
    expect(await cli(['log'])).toBe(0)
    expect(out[0]).toBe('id\tcreated\tkind\turgency\tstatus\treason\tpresence\ttarget\tchannel\tattempts\tacked')
    expect(out.slice(1).map((l) => Number(l.split('\t')[0]))).toEqual([c, b, a])
    expect(out.join('\n')).not.toContain('secret message words')
    out = []
    await cli(['log', '--status', 'sent', '--limit', '1', '--text'])
    expect(out).toEqual([out[0], expect.stringMatching(new RegExp(`^${c}\\t`)), '  title: High: h', '  | secret message words', '  | Urgency: high'])
    expect(await cli(['log', '--status', 'bogus'])).toBe(1)
    expect(await cli(['log', '--limit', '0'])).toBe(1)
    expect(err).toEqual(expect.arrayContaining([expect.stringContaining('--status must be one of'), 'khipu notify log: --limit must be an integer from 1 to 500']))
  })
})

describe('khipu notify test (Req 11.7, 13.1 to 13.5)', () => {
  it('dry-runs with nothing stored', async () => {
    const f = fakeFetch(happyChannels)
    expect(await cli(['test', '--dry-run'], { fetchImpl: f })).toBe(0)
    expect(out.slice(0, 2)).toEqual(['presence: apart', 'route: default.apart => phone, tg'])
    expect(out).toContain('title: khipuchat test notification')
    expect(out).toContain('buttons: Do it, Not important')
    expect(out.at(-1)).toBe('\nDry run: nothing was sent or stored.')
    expect(f.requests).toHaveLength(0)
    expect(db.prepare('SELECT COUNT(*) FROM notifications').pluck().get()).toBe(0)
  })

  it('sends during quiet hours, bypassing the gate', async () => {
    const quiet = { ...BASE_FILE, quiet_hours: { start: '00:00', end: '23:59', timezone: 'UTC' } }
    const f = fakeFetch(happyChannels)
    expect(await cli(['test'], { fetchImpl: f, nowMs: () => zoned('2027-01-15T12:00', 'UTC') * 1000 }, quiet)).toBe(0)
    expect(out).toEqual(['presence: apart, route: default.apart', expect.stringMatching(/^sent #\d+ to phone \(ntfy\) after 1 attempt\(s\)$/)])
    expect(JSON.parse(f.requests[0]!.body!).actions.map((a: { label: string }) => a.label)).toEqual(['Do it', 'Not important'])
  })

  it('sends to a forced target and the test button only acknowledges', async () => {
    const f = fakeFetch(happyChannels)
    expect(await cli(['test', '--target', 'tg', '--urgency', 'low'], { fetchImpl: f })).toBe(0)
    expect(out.at(-1)).toBe('Telegram button presses are processed by the running sync daemon.')
    const row = db.prepare(`SELECT id FROM notifications WHERE kind = 'test'`).get() as { id: number }
    expect(getNotification(db, row.id)).toMatchObject({ target_id: 'tg', urgency: 'low', status: 'sent' })
    const data = JSON.parse(f.requests[0]!.body!).reply_markup.inline_keyboard[0][0].callback_data as string
    const res = redeemCallback({ db, recordFeedback, nowS: () => NOW_S }, { nonce: data.split('.')[1]!, action: 'do_it', via: 'telegram' })
    expect(res).toMatchObject({ ok: true, outcome: 'test_acknowledged' })
    expect(db.prepare('SELECT COUNT(*) FROM notify_approvals').pluck().get()).toBe(0)
  })

  it('exits 1 on a failed send, an invalid config, an unknown target or urgency', async () => {
    expect(await cli(['test'], { fetchImpl: fakeFetch(() => ({ status: 400 })) })).toBe(1)
    expect(out.at(-1)).toMatch(/^failed #\d+: http 400 \(tried phone, tg\)$/)
    expect(await cli(['test'], {}, { ...BASE_FILE, routing: { critical: ['nope'], default: BASE_FILE.routing.default } })).toBe(1)
    expect(err).toContain('[notify] config problem: routing.critical[0]: names target "nope", which does not exist')
    expect(await cli(['test', '--target', 'ghost'])).toBe(1)
    expect(await cli(['test', '--urgency', 'urgent'])).toBe(1)
    expect(await cli(['bogus'])).toBe(1)
    noSecrets()
  })

  it('uses the injected approval offer only for verdicts, never for test rows', async () => {
    const f = fakeFetch(happyChannels)
    await cli(['test'], { fetchImpl: f, offer: { offer: () => false } })
    expect(JSON.parse(f.requests[0]!.body!).actions.map((a: { label: string }) => a.label)).toEqual(['Do it', 'Not important'])
  })
})

describe('khipu routes notify', () => {
  it("routes ['notify', 'test', '--dry-run'] to src/cli-entries/notify-cli.ts", () => {
    expect(resolveCommand(['notify', 'test', '--dry-run'])).toEqual({
      kind: 'run', script: path.join(__dirname, '../src', 'cli-entries/notify-cli.ts'), args: ['test', '--dry-run'],
    })
    expect(resolveCommand(['notify', '--help'])).toMatchObject({ kind: 'help', exitCode: 0, message: expect.stringContaining('Usage: khipu notify status') })
    expect(resolveCommand([]).message).toMatch(/^  notify \[status\|log\|test\]/m)
  })
})
