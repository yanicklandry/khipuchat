import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { createRunService } from '../src/actions/run-service'
import { decisionLookup } from '../src/actions/offer-view'
import { startActionRunner, type ActionRunnerHandle } from '../src/actions/runtime'
import { composeActionSeams } from '../src/actions/seams'
import { insertApproval, type ApprovalRecord } from '../src/notify/approvals'
import { seedExpeditionVerdict } from './fixtures/notify-fixtures'
import { fakeClock, NOW_S, rawAction, registryFor, tempDir, TX, type FakeClock } from './fixtures/actions-fixtures'

// The expedition scenario with a stand-in ask-first action, on a temp-file archive, through the
// real feeds, the real executor running the success fixture, and the real notifier request API
// (Req 4.3, 4.5, 4.7, 4.10, 7.2, 7.3, 7.7, 9.1, 9.2, 9.3). Nothing is sent: requests stay in the outbox.
let dir: string
let db: Database.Database
let clock: FakeClock
let runner: ActionRunnerHandle
const registry = () => registryFor([rawAction()])
let reg: ReturnType<typeof registry>

beforeEach(() => {
  dir = tempDir()
  db = initDb(path.join(dir, 'khipuchat.db'))
  clock = fakeClock()
  reg = registry()
  runner = startActionRunner({ env: { KHIPU_ACTIONS_CONFIG: reg.file }, mode: 'once', db, registry: reg, nowMs: clock.nowMs, log: () => undefined, isAlive: () => false }) as ActionRunnerHandle
})
afterEach(async () => {
  await runner.stop()
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

const approve = (decisionId: number, notificationId: number, approvedAt: number): ApprovalRecord => {
  const input = { notification_id: notificationId, decision_id: decisionId, request_origin: null, request_key: null, action_id: TX.id, params: TX.params, approved_at: approvedAt, approved_via: 'telegram' as const }
  return { approval_id: insertApproval(db, input), ...input }
}
const runs = () => db.prepare('SELECT id, source, status, status_reason, approved_by, result_url, result_summary, stdout_tail, report_state FROM action_runs ORDER BY id').all() as Array<Record<string, unknown>>
const requests = () => db.prepare("SELECT kind, origin, collapse_key, open_url, content_json FROM notifications WHERE origin = 'action-runner' ORDER BY id").all() as Array<Record<string, string | null>>

describe('expedition scenario with a stand-in action', () => {
  it('offers, runs once on approval with the transaction id as one argument, reports once, and refuses replays and expired approvals', async () => {
    // 1. A verdict suggests the ask-first action: one awaiting row, and the notifier would offer Do it.
    const v = seedExpeditionVerdict({ action: TX, createdAt: NOW_S })
    expect(await runner.runPending(clock.nowMs() + 120_000)).toBe(0)
    expect(runs()).toMatchObject([{ source: 'verdict', status: 'awaiting_approval', approved_by: null }])
    const seams = composeActionSeams({ env: {}, registry: reg })
    expect(seams.offer.offer(TX, v.decisionId)).toBe(true)

    // 2. The owner taps Do it: the approval runs the success fixture once.
    clock.advance(60)
    const ap = approve(v.decisionId, 9001, clock.nowS())
    expect(await runner.runPending(clock.nowMs() + 120_000)).toBe(1)
    const [run] = runs()
    expect(run).toMatchObject({ status: 'succeeded', approved_by: 'telegram', result_url: 'https://example.test/report/1', result_summary: 'Report ready', report_state: 'sent' })
    expect(String(run.stdout_tail)).toContain('ARG=--id\nARG=T-123\n')
    expect(String(run.stdout_tail)).toContain('KHIPU_PARAM_TRANSACTION_ID=T-123')
    expect(String(run.stdout_tail)).toContain('HAS_SECRET=none')

    // 3. Exactly one result request, keyed by the run, opening the result link; no params or output in it.
    const sent = requests()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ kind: 'request', origin: 'action-runner', collapse_key: `run:${run.id}`, open_url: 'https://example.test/report/1' })
    expect(sent[0].content_json).not.toContain('T-123')

    // 4. The same approval delivered again changes nothing.
    const svc = createRunService({ db, registry: reg, nowS: clock.nowS, log: () => undefined, lookupDecision: decisionLookup(() => db) })
    expect(svc.createFromApproval(ap).id).toBe(run.id)
    expect(await runner.runPending(clock.nowMs() + 120_000)).toBe(0)
    expect(runs()).toHaveLength(1)
    expect(requests()).toHaveLength(1)

    // 5. An approval older than the approval limit is refused and reported, never run.
    const later = seedExpeditionVerdict({ action: { id: TX.id, params: { transaction_id: 'T-456' } }, createdAt: clock.nowS() })
    await runner.runPending(clock.nowMs() + 120_000)
    const late = { notification_id: 9002, decision_id: later.decisionId, request_origin: null, request_key: null, action_id: TX.id, params: { transaction_id: 'T-456' }, approved_at: clock.nowS() - 3601, approved_via: 'page' as const }
    insertApproval(db, late)
    expect(await runner.runPending(clock.nowMs() + 120_000)).toBe(0)
    expect(runs()[1]).toMatchObject({ status: 'expired', status_reason: 'approval_expired', approved_by: 'page', report_state: 'sent' })
    expect(requests()).toHaveLength(2)
    expect(runs().filter((r) => r.status === 'succeeded')).toHaveLength(1)
  })
})
