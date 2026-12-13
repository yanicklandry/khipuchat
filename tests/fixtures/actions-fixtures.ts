// Shared action-runner test fixtures: temp config files, a fake clock, fake verdict and
// approval feeds with ack tracking, a fake notification queue, definitions from compact
// literals, and seeded runs. Synthetic data only; nothing real is executed or sent.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../../src/db'
import { parseActionsFile } from '../../src/actions/config-parse'
import type { FeedPort } from '../../src/actions/intake-common'
import { createRegistrySource, type RegistrySource } from '../../src/actions/registry'
import { resolveActionsSettings, type ActionsSettings } from '../../src/actions/settings'
import type { ActionDefinition } from '../../src/actions/types'
import type { NotificationRequest, RequestResult } from '../../src/notify/requests'
import type { ApprovalRecord } from '../../src/notify/approvals'
import type { VerdictRecord } from '../../src/triage/outbox'
import type { SuggestedAction } from '../../src/triage/types'

export const NOW_S = 1_800_000_000
export const FIXTURES = path.join(__dirname, 'actions')
export const OK_SCRIPT = path.join(FIXTURES, 'ok.sh')
export const FAIL_SCRIPT = path.join(FIXTURES, 'fail.sh')
export const SLOW_SCRIPT = path.join(FIXTURES, 'slow.sh')
export const NOISY_SCRIPT = path.join(FIXTURES, 'noisy.sh')

export function openArchive(): Database.Database {
  return initDb(':memory:')
}

export function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-actions-test-'))
}

/** A raw action entry as written in khipu.actions.json, with test defaults. */
export function rawAction(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'example-report', description: 'Generate the example report for a transaction', command: OK_SCRIPT,
    args: ['--id', '${transaction_id}'],
    params: {
      type: 'object', additionalProperties: false, required: ['transaction_id'],
      properties: { transaction_id: { type: 'string', pattern: '^[A-Za-z0-9-]{1,32}$' } },
    },
    ...over,
  }
}

export function configText(actions: readonly Record<string, unknown>[] = [rawAction()]): string {
  return JSON.stringify({ version: 1, actions }, null, 2)
}

/** Writes a config file into a fresh temp dir; returns its path. */
export function writeConfig(actions: readonly Record<string, unknown>[] = [rawAction()], dir: string = tempDir()): string {
  const file = path.join(dir, 'khipu.actions.json')
  fs.writeFileSync(file, configText(actions))
  return file
}

export function testSettings(over: Partial<ActionsSettings> = {}, env: Record<string, string> = {}): ActionsSettings {
  return { ...resolveActionsSettings({ KHIPU_ACTIONS_CONFIG: '/nonexistent/khipu.actions.json', ...env }).settings, ...over }
}

/** Parses compact raw actions into definitions (throws on a problem). */
export function definitions(actions: readonly Record<string, unknown>[] = [rawAction()]): readonly ActionDefinition[] {
  const parsed = parseActionsFile(configText(actions), { profile: 'local', laptopEnabled: false })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.problems))
  return parsed.config.actions
}

export function definition(over: Record<string, unknown> = {}): ActionDefinition {
  return definitions([rawAction(over)])[0]
}

/** A registry over a real temp config file. */
export function registryFor(actions: readonly Record<string, unknown>[] = [rawAction()], settings: Partial<ActionsSettings> = {}, log: string[] = []): RegistrySource & { readonly file: string } {
  const file = writeConfig(actions)
  const source = createRegistrySource(testSettings({ configPath: file, ...settings }), { log: (l) => { log.push(l) } })
  return Object.assign(source, { file })
}

export interface FakeClock { nowMs: () => number; nowS: () => number; advance(s: number): void; set(s: number): void }
export function fakeClock(startS: number = NOW_S): FakeClock {
  let ms = startS * 1000
  return { nowMs: () => ms, nowS: () => Math.floor(ms / 1000), advance(s) { ms += s * 1000 }, set(s) { ms = s * 1000 } }
}

export interface FakeFeed<R> extends FeedPort<R> { readonly records: R[]; readonly acks: number[]; registered: number; position: number }
export function fakeFeed<R>(idOf: (r: R) => number, records: R[] = []): FakeFeed<R> {
  const feed: FakeFeed<R> = {
    records, acks: [], registered: 0, position: 0,
    register() { feed.registered += 1; return feed.position },
    read(limit) {
      const batch = feed.records.filter((r) => idOf(r) > feed.position).slice(0, limit)
      return { records: batch, ackId: batch.length > 0 ? idOf(batch[batch.length - 1]) : null }
    },
    ack(id) { feed.acks.push(id); feed.position = Math.max(feed.position, id); return feed.position },
  }
  return feed
}

let nextDecision = 500
export function verdictRecord(action: SuggestedAction | null, over: Partial<VerdictRecord> = {}): VerdictRecord {
  const decisionId = over.decision_id ?? ++nextDecision
  return {
    decision_id: decisionId, event_id: decisionId + 10_000, message_id: decisionId + 20_000, created_at: NOW_S, rule_id: 'r1', outcome: 'rule',
    verdict: { important: true, urgency: 'high', reason: 'A new transaction', summary: 'New transaction', suggested_action: action, presence_snapshot: null },
    source: null, ...over,
  }
}

let nextApproval = 700
export function approvalRecord(over: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    approval_id: ++nextApproval, notification_id: 900 + nextApproval, decision_id: null, request_origin: null, request_key: null,
    action_id: 'example-report', params: { transaction_id: 'T-123' }, approved_at: NOW_S, approved_via: 'telegram', ...over,
  }
}

export interface FakeQueue { (request: NotificationRequest): RequestResult; readonly requests: NotificationRequest[]; fail: 'throw' | 'invalid' | null }
export function fakeQueue(): FakeQueue {
  const seen = new Map<string, number>()
  const q = ((request: NotificationRequest): RequestResult => {
    if (q.fail === 'throw') throw new Error('queue down')
    if (q.fail === 'invalid') return { ok: false, error: 'invalid_title', message: 'bad title' }
    const key = `${request.origin}:${request.key}`
    const existing = seen.get(key)
    if (existing !== undefined) return { ok: true, notification_id: existing, created: false }
    q.requests.push(request)
    seen.set(key, q.requests.length)
    return { ok: true, notification_id: q.requests.length, created: true }
  }) as FakeQueue
  Object.assign(q, { requests: [], fail: null })
  return q
}

export const TX: SuggestedAction = { id: 'example-report', params: { transaction_id: 'T-123' } }
