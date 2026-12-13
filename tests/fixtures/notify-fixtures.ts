// Shared notifier test fixtures: an in-memory archive with the schema registry applied, a fake
// clock, seeded important decisions (the #08-expedition Slack scenario, a missing source, an old
// decision), account health rows, configurations from compact literals, a fake presence reader,
// and a scripted fake fetch. Synthetic data only; no network.
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb, initDb } from '../../src/db'
import { recordAccountHealth, type HealthReport } from '../../src/account-health'
import { createSlackStateStore } from '../../src/platforms/slack/state-store'
import type { PresenceSnapshot } from '../../src/presence/types'
import { insertDecision } from '../../src/triage/decision-store'
import type { SuggestedAction, Urgency } from '../../src/triage/types'
import { parseNotifyFile } from '../../src/notify/config-parse'
import { availabilityOf, type NotifySecrets, type ResolvedNotifyConfig } from '../../src/notify/config'
import type { FetchLike } from '../../src/notify/channels/http'
import type { NotifyFileConfig } from '../../src/notify/types'
import { NOW_S, importantDraft, seedExpedition, storePlain } from './triage-fixtures'

export { NOW_S } from './triage-fixtures'
export const SIGNING_KEY = 'k'.repeat(40)
export const BASE_URL = 'https://ingress.example.test'

export function openArchive(): Database.Database {
  return initDb(':memory:')
}

export interface FakeClock { nowMs: () => number; nowS: () => number; set(s: number): void; advance(s: number): void }
export function fakeClock(startS: number = NOW_S): FakeClock {
  let ms = startS * 1000
  return {
    nowMs: () => ms,
    nowS: () => Math.floor(ms / 1000),
    set(s) { ms = s * 1000 },
    advance(s) { ms += s * 1000 },
  }
}

/** Unix seconds of a wall-clock time in a zone (test helper for quiet hours). */
export function zoned(iso: string, zone: string): number {
  const guess = Date.parse(`${iso}Z`)
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
  let t = guess
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]))
    const seen = Date.UTC(Number(p['year']), Number(p['month']) - 1, Number(p['day']), Number(p['hour']), Number(p['minute']))
    t += guess - seen
  }
  return Math.floor(t / 1000)
}

export interface SeededVerdict { readonly decisionId: number; readonly messageId: number; readonly chatId: number }

/** The expedition scenario: Slack account `work`, channel `#08-expedition`, an important decision. */
export function seedExpeditionVerdict(opts: {
  readonly urgency?: Urgency; readonly action?: SuggestedAction | null; readonly createdAt?: number; readonly summary?: string
  readonly eventId?: number; readonly text?: string; readonly ts?: string
} = {}): SeededVerdict {
  const db = getDb()
  const chatId = seedExpedition()
  const messageId = storePlain(chatId, {
    text: opts.text ?? 'New transaction T-123 posted', sender_name: 'Sam Sender', timestamp: NOW_S - 30,
    external_id: opts.ts ?? `1700000000.${String(++tsSeq).padStart(6, '0')}`,
  })
  const decisionId = insertDecision(db, importantDraft(opts.eventId ?? nextEvent(), messageId, {
    verdict: { urgency: opts.urgency ?? 'high', summary: opts.summary ?? 'Sam: new transaction T-123', reason: 'A new transaction needs an ADV report.', suggested_action: opts.action ?? null },
  }), opts.createdAt ?? NOW_S) as number
  return { decisionId, messageId, chatId }
}

let eventSeq = 1000
let tsSeq = 0
const nextEvent = (): number => ++eventSeq

/** An important decision whose message no longer exists. */
export function seedMissingSourceVerdict(createdAt: number = NOW_S): number {
  return insertDecision(getDb(), importantDraft(nextEvent(), 999_999, { verdict: { urgency: 'normal', summary: 'Gone' } }), createdAt) as number
}

export function saveSlackIdentity(account = 'work', url = 'https://acme.slack.com/'): void {
  createSlackStateStore(getDb()).saveIdentity({ account, teamId: 'T1', teamName: 'Acme', url, userId: 'U0ME', userName: 'me', enterpriseId: null, backend: 'session', fingerprint: 'abc', verifiedAt: 5 })
}

export function recordHealth(report: Partial<HealthReport> & Pick<HealthReport, 'status'>): void {
  recordAccountHealth(getDb(), { platform: 'slack', account: 'work', now: NOW_S, ...report })
}

export const BASE_FILE = {
  version: 1,
  public_base_url: BASE_URL,
  targets: {
    laptop: { channel: 'ntfy', server: 'https://ntfy.example.test', topic: 'laptop-topic' },
    phone: { channel: 'ntfy', server: 'https://ntfy.example.test', topic: 'phone-topic' },
    critical: { channel: 'pushover' },
    tg: { channel: 'telegram', chat_id: '4242' },
  },
  routing: {
    critical: ['critical', 'phone'],
    default: { together: ['laptop', 'tg'], apart: ['phone', 'tg'], unknown: ['phone', 'tg'] },
  },
}

/** A valid file config from a compact literal merged over BASE_FILE; throws with the problems. */
export function fileConfig(over: Record<string, unknown> = {}): NotifyFileConfig {
  const parsed = parseNotifyFile({ ...BASE_FILE, ...over })
  if (!parsed.ok) throw new Error(`invalid test config: ${parsed.problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`)
  return parsed.config
}

export const ALL_SECRETS: NotifySecrets = {
  ntfyToken: 'ntfy-secret-token', pushover: { appToken: 'po-app-secret', userKey: 'po-user-secret' }, telegramBotToken: '123:tg-secret', signingKey: SIGNING_KEY,
}

export function resolvedConfig(file: NotifyFileConfig = fileConfig(), secrets: NotifySecrets = ALL_SECRETS, over: Partial<ResolvedNotifyConfig> = {}): ResolvedNotifyConfig {
  const callbackReason = file.public_base_url === null ? 'public_base_url not set' : secrets.signingKey === null ? 'INGRESS_SIGNING_KEY not set' : null
  return {
    path: '/tmp/khipu.notify.json', file, secrets, targets: availabilityOf(file, secrets),
    callbacks: { available: callbackReason === null, reason: callbackReason }, pollMs: 5000, healthPollMs: 30000, retentionDays: 30, ...over,
  }
}

export function presenceSnapshot(together: boolean | 'unknown', timezone = 'UTC'): PresenceSnapshot {
  return {
    computed_at: NOW_S, together, unknown_reasons: together === 'unknown' ? ['phone_missing'] : [], distance_m: together === 'unknown' ? null : 10,
    place: null, local_time: { iso: '', display: '', timezone, source: 'report' }, phone: null, laptop: null, stale: [],
    thresholds: { together_distance_m: 150, stale_after_s: { phone: 900, laptop: 900 }, max_combined_accuracy_m: 500, default_accuracy_m: 100 },
  }
}

export function fakePresenceReader(state: 'together' | 'apart' | 'unknown' | 'throw', timezone = 'UTC'): () => PresenceSnapshot | null {
  return () => {
    if (state === 'throw') throw new Error('presence config broken')
    return presenceSnapshot(state === 'together' ? true : state === 'apart' ? false : 'unknown', timezone)
  }
}

export interface CapturedRequest { readonly url: string; readonly method: string; readonly headers: Record<string, string>; readonly body: string | undefined }
export interface ScriptedResponse { readonly status?: number; readonly json?: unknown; readonly headers?: Record<string, string>; readonly error?: 'network' | 'timeout' }
export type FakeFetch = FetchLike & { readonly requests: CapturedRequest[] }

/** A scripted fetch: `route(url)` picks the response (default 200 {}); every request is captured. */
export function fakeFetch(route: (req: CapturedRequest, index: number) => ScriptedResponse = () => ({})): FakeFetch {
  const requests: CapturedRequest[] = []
  const impl = async (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }) => {
    const req: CapturedRequest = { url, method: init.method, headers: { ...init.headers }, body: init.body }
    requests.push(req)
    const r = route(req, requests.length - 1)
    if (r.error === 'network') throw new TypeError('fetch failed')
    if (r.error === 'timeout') { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e }
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    return { status: r.status ?? 200, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => JSON.stringify(r.json ?? {}) }
  }
  return Object.assign(impl, { requests })
}

/** The default happy responses of every channel. */
export function happyChannels(req: CapturedRequest): ScriptedResponse {
  if (req.url.includes('api.pushover.net/1/messages.json')) return { json: { status: 1, request: 'req-1', receipt: req.body?.includes('priority=2') ? 'rcpt1' : undefined } }
  if (req.url.includes('api.pushover.net/1/receipts/')) return { json: { status: 1, acknowledged: 0, expired: 0 } }
  if (req.url.includes('api.telegram.org') && req.url.endsWith('/sendMessage')) return { json: { ok: true, result: { message_id: 77 } } }
  if (req.url.includes('api.telegram.org')) return { json: { ok: true, result: [] } }
  return { json: { id: 'ntfy-msg-1' } }
}

/** Deterministic random bytes for nonces. */
export function seqRandom(): (n: number) => Buffer {
  let i = 0
  return (n) => { i += 1; return Buffer.alloc(n, i) }
}
