import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ExecOutcome } from '../src/actions/executor'
import type { DecisionInfo } from '../src/actions/run-context'
import { createRunService, RunServiceError, type RunService } from '../src/actions/run-service'
import { claimNextQueued } from '../src/actions/run-queries'
import { getRun } from '../src/actions/run-store'
import { approvalRecord, fakeClock, NOW_S, openArchive, rawAction, registryFor, TX, verdictRecord, type FakeClock } from './fixtures/actions-fixtures'

let db: Database.Database
let clock: FakeClock
let decisions: Map<number, DecisionInfo>
let log: string[]
const AUTO_ANY = rawAction({ id: 'auto-any', policy: 'auto', auto_from: 'any' })
const AUTO_RULE = rawAction({ id: 'auto-rule', policy: 'auto' })

function service(actions = [rawAction(), AUTO_ANY, AUTO_RULE, rawAction({ id: 'off', enabled: false }), rawAction({ id: 'quiet', report: 'failures' })], settings = {}): RunService {
  return createRunService({ db, registry: registryFor(actions, settings), nowS: clock.nowS, log: (l) => { log.push(l) }, lookupDecision: (id) => decisions.get(id) ?? null })
}
beforeEach(() => { db = openArchive(); clock = fakeClock(); decisions = new Map(); log = [] })

describe('runs from verdicts (Req 4.3, 5.1, 5.5, 5.6, 9.8)', () => {
  it('ignores verdicts without a suggestion and creates one awaiting row for ask-first, once', () => {
    const svc = service()
    expect(svc.createFromVerdict(verdictRecord(null))).toBeNull()
    const v = verdictRecord(TX)
    const run = svc.createFromVerdict(v)
    expect(run).toMatchObject({ status: 'awaiting_approval', policy: 'ask-first', source: 'verdict', approved_by: null, suggested_at: NOW_S, decision_outcome: 'rule', report_state: 'none' })
    expect(svc.createFromVerdict(v)).toBeNull()
  })

  it('rejects unknown, disabled, invalid, and option-like suggestions without reporting', () => {
    const svc = service()
    expect(svc.createFromVerdict(verdictRecord({ id: 'nope', params: {} }))).toMatchObject({ status: 'rejected', status_reason: 'unknown_action', report_state: 'none' })
    expect(svc.createFromVerdict(verdictRecord({ id: 'off', params: { transaction_id: 'T-1' } }))).toMatchObject({ status: 'rejected', status_reason: 'disabled' })
    expect(svc.createFromVerdict(verdictRecord({ id: 'example-report', params: { transaction_id: 'x y' } }))).toMatchObject({ status: 'rejected', status_reason: 'invalid_params', status_detail: 'transaction_id', report_state: 'none' })
    expect(svc.createFromVerdict(verdictRecord({ id: 'example-report', params: { transaction_id: '-rf' } }))).toMatchObject({ status: 'rejected', status_reason: 'option_like_value', report_state: 'none' })
  })

  it('queues auto suggestions from rules (and from the model only with auto_from any)', () => {
    const svc = service()
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-1' } }))).toMatchObject({ status: 'queued', policy: 'auto', approved_by: 'auto', approved_at: NOW_S, queued_at: NOW_S })
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-2' } }, { outcome: 'llm' }))).toMatchObject({ status: 'awaiting_approval', policy: 'ask-first' })
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-any', params: { transaction_id: 'T-3' } }, { outcome: 'llm' }))).toMatchObject({ status: 'queued', approved_by: 'auto' })
  })

  it('treats every auto action as ask-first with the auto switch off (Req 5.4)', () => {
    const svc = service(undefined, { autoEnabled: false })
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-1' } }))).toMatchObject({ status: 'awaiting_approval' })
  })

  it('expires a stale auto suggestion without reporting, and reports auto rejections', () => {
    const svc = service()
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-1' } }, { created_at: NOW_S - 3601 })))
      .toMatchObject({ status: 'expired', status_reason: 'stale_suggestion', approved_by: null, report_state: 'none' })
    expect(svc.createFromVerdict(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'bad id' } })))
      .toMatchObject({ status: 'rejected', status_reason: 'invalid_params', approved_by: 'auto', report_state: 'pending' })
  })
})

describe('runs from approvals (Req 4.5 to 4.11)', () => {
  it('admits the awaiting row in place, once per approval', () => {
    const svc = service()
    const v = verdictRecord(TX)
    const awaiting = svc.createFromVerdict(v)
    const ap = approvalRecord({ decision_id: v.decision_id })
    const run = svc.createFromApproval(ap)
    expect(run).toMatchObject({ id: awaiting?.id, status: 'queued', approval_id: ap.approval_id, approved_by: 'telegram', approved_at: NOW_S, notification_id: ap.notification_id })
    expect(svc.createFromApproval(ap)).toEqual(run)
    expect(db.prepare('SELECT COUNT(*) FROM action_runs').pluck().get()).toBe(1)
  })

  it('creates the row when the approval arrives before its verdict; the verdict then adds none', () => {
    const svc = service()
    const v = verdictRecord(TX)
    decisions.set(v.decision_id, { outcome: 'rule', action: TX })
    const run = svc.createFromApproval(approvalRecord({ decision_id: v.decision_id }))
    expect(run).toMatchObject({ source: 'approval', status: 'queued', decision_outcome: 'rule' })
    expect(svc.createFromVerdict(v)).toBeNull()
  })

  it('rejects an approval for an expired offer or an already handled suggestion, and reports it', () => {
    const svc = service()
    const v = verdictRecord(TX)
    const awaiting = svc.createFromVerdict(v)
    db.prepare("UPDATE action_runs SET status = 'expired', status_reason = 'offer_expired' WHERE id = ?").run(awaiting?.id)
    expect(svc.createFromApproval(approvalRecord({ decision_id: v.decision_id }))).toMatchObject({ status: 'rejected', status_reason: 'offer_expired', report_state: 'pending', source: 'approval' })
    const v2 = verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-9' } })
    svc.createFromVerdict(v2)
    expect(svc.createFromApproval(approvalRecord({ decision_id: v2.decision_id, action_id: 'auto-rule', params: { transaction_id: 'T-9' } }))).toMatchObject({ status: 'rejected', status_reason: 'already_handled' })
  })

  it('rejects an approval whose action or params differ from the suggestion it names', () => {
    const svc = service()
    const v = verdictRecord(TX)
    svc.createFromVerdict(v)
    expect(svc.createFromApproval(approvalRecord({ decision_id: v.decision_id, params: { transaction_id: 'T-999' } }))).toMatchObject({ status: 'rejected', status_reason: 'approval_mismatch' })
    const v2 = verdictRecord(TX)
    decisions.set(v2.decision_id, { outcome: 'llm', action: TX })
    expect(svc.createFromApproval(approvalRecord({ decision_id: v2.decision_id, action_id: 'auto-any' }))).toMatchObject({ status: 'rejected', status_reason: 'approval_mismatch' })
    const v3 = verdictRecord(null)
    decisions.set(v3.decision_id, { outcome: 'rule', action: null })
    expect(svc.createFromApproval(approvalRecord({ decision_id: v3.decision_id }))).toMatchObject({ status: 'rejected', status_reason: 'approval_mismatch' })
  })

  it('matches a request approval that names a decision against its suggestion, so it never runs other params or twice (review finding 3)', () => {
    const svc = service([rawAction({ dedupe_window_s: 0 })])
    const v = verdictRecord(TX)
    svc.createFromVerdict(v)
    const request = { request_origin: 'some-module', request_key: 'k1', decision_id: v.decision_id }
    expect(svc.createFromApproval(approvalRecord({ ...request, params: { transaction_id: 'OTHER' } }))).toMatchObject({ status: 'rejected', status_reason: 'approval_mismatch' })
    expect(svc.createFromApproval(approvalRecord({ ...request, request_key: 'k2' })).status).toBe('queued')
    expect(svc.createFromApproval(approvalRecord({ decision_id: v.decision_id }))).toMatchObject({ status: 'rejected', status_reason: 'already_handled' })
    expect(db.prepare("SELECT COUNT(*) FROM action_runs WHERE status = 'queued'").pluck().get()).toBe(1)
  })

  it('refuses an approval for a decision that cannot be found (review finding 4)', () => {
    const svc = service()
    expect(svc.createFromApproval(approvalRecord({ decision_id: 424_242, params: { transaction_id: 'ANY-OTHER' } }))).toMatchObject({ status: 'rejected', status_reason: 'approval_mismatch', status_detail: 'decision unknown' })
  })

  it('refuses an approval for a suggestion past its offer limit even before the sweeper ran (review finding 2)', () => {
    const svc = service([rawAction({ offer_max_age_s: 300 })])
    const v = verdictRecord(TX)
    const awaiting = svc.createFromVerdict(v)?.id as number
    clock.advance(301)
    expect(svc.createFromApproval(approvalRecord({ decision_id: v.decision_id, approved_at: clock.nowS() }))).toMatchObject({ status: 'rejected', status_reason: 'offer_expired', report_state: 'pending' })
    expect(getRun(db, awaiting)).toMatchObject({ status: 'expired', status_reason: 'offer_expired', report_state: 'none' })
    const v2 = verdictRecord(TX, { created_at: clock.nowS() - 301 })
    const stale = svc.createFromVerdict(v2)?.id as number
    expect(svc.approveAwaiting(stale)).toMatchObject({ status: 'expired', status_reason: 'offer_expired' })
    expect(getRun(db, stale)?.status).toBe('expired')
  })

  it('expires old approvals and rejects unknown or disabled actions (Req 4.7, 4.9)', () => {
    const svc = service()
    expect(svc.createFromApproval(approvalRecord({ approved_at: NOW_S - 3601 }))).toMatchObject({ status: 'expired', status_reason: 'approval_expired', report_state: 'pending' })
    expect(svc.createFromApproval(approvalRecord({ action_id: 'gone' }))).toMatchObject({ status: 'rejected', status_reason: 'unknown_action' })
    expect(svc.createFromApproval(approvalRecord({ action_id: 'off' }))).toMatchObject({ status: 'rejected', status_reason: 'disabled' })
  })

  it('applies the duplicate window and the hourly limit to approvals (Req 6.1, 6.2, 6.4)', () => {
    const svc = service([rawAction({ max_runs_per_hour: 2 })])
    expect(svc.createFromApproval(approvalRecord()).status).toBe('queued')
    expect(svc.createFromApproval(approvalRecord())).toMatchObject({ status: 'skipped', status_reason: 'duplicate', report_state: 'pending' })
    expect(svc.createFromApproval(approvalRecord({ params: { transaction_id: 'T-2' } })).status).toBe('queued')
    expect(svc.createFromApproval(approvalRecord({ params: { transaction_id: 'T-3' } }))).toMatchObject({ status: 'rejected', status_reason: 'rate_limited' })
  })
})

const exited = (code: number): ExecOutcome => ({ kind: 'exited', exitCode: code, signal: null, durationMs: 40, stdoutTail: 'out', stderrTail: '', result: { url: 'https://example.test/x', summary: 'ok' } })

describe('command line, approve, cancel, finalize (Req 4.12, 10.4, 10.6)', () => {
  it('runs in the foreground only when nothing runs on this host, else queues on request', () => {
    const svc = service()
    const fg = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'foreground')
    expect(fg).toMatchObject({ status: 'running', executor: 'cli', source: 'cli', approved_by: 'cli' })
    expect(() => svc.createFromCli('example-report', { transaction_id: 'T-2' }, 'foreground')).toThrow(expect.objectContaining({ code: 'busy' }))
    expect(svc.createFromCli('example-report', { transaction_id: 'T-2' }, 'queue')).toMatchObject({ status: 'queued' })
    expect(svc.createFromCli('example-report', { transaction_id: 'no good' }, 'foreground')).toMatchObject({ status: 'rejected', status_reason: 'invalid_params' })
    expect(() => svc.createFromCli('missing', {}, 'queue')).toThrow(RunServiceError)
  })

  it('runs laptop actions here on the local profile (Req 12.2)', () => {
    const svc = service([rawAction({ runs_on: 'laptop' })], { profile: 'local' })
    expect(svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'foreground').status).toBe('running')
  })

  it('approves only awaiting rows and cancels only awaiting or queued rows', () => {
    const svc = service()
    const awaiting = svc.createFromVerdict(verdictRecord(TX))?.id as number
    expect(svc.approveAwaiting(awaiting)).toMatchObject({ status: 'queued', approved_by: 'cli' })
    expect(() => svc.approveAwaiting(awaiting)).toThrow(expect.objectContaining({ code: 'not_awaiting' }))
    expect(svc.cancel(awaiting)).toMatchObject({ status: 'cancelled', status_reason: 'cancelled_by_operator', report_state: 'none' })
    expect(() => svc.cancel(awaiting)).toThrow(expect.objectContaining({ code: 'not_cancellable' }))
    expect(() => svc.cancel(9999)).toThrow(expect.objectContaining({ code: 'unknown_run' }))
  })

  it('finalizes each outcome with its status and report state, only for the claiming executor', () => {
    const svc = service()
    const id = svc.createFromCli('quiet', { transaction_id: 'T-1' }, 'queue').id
    claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)
    expect(svc.finalize(id, 'daemon:2', exited(0))).toBeNull()
    expect(svc.finalize(id, 'daemon:1', exited(0))).toMatchObject({ status: 'succeeded', report_state: 'none', result_url: 'https://example.test/x' })
    const f = svc.createFromCli('example-report', { transaction_id: 'T-5' }, 'queue').id
    claimNextQueued(db, 'server', 'daemon:1', null, NOW_S)
    expect(svc.finalize(f, 'daemon:1', exited(2))).toMatchObject({ status: 'failed', status_reason: 'exit_nonzero', exit_code: 2, report_state: 'pending', result_url: null })
    expect(log.some((l) => l.startsWith(`[actions] run ${f} example-report failed reason=exit_nonzero source=cli host=server duration=40ms`))).toBe(true)
    expect(log.join('\n')).not.toContain('T-5')
    expect(getRun(db, f)?.stdout_tail).toBe('out')
  })
})
