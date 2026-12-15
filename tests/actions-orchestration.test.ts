import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ExecOptions, ExecOutcome } from '../src/actions/executor'
import type { Invocation } from '../src/actions/invocation'
import { approvalFeed, createApprovalIntake, createVerdictIntake, verdictFeed } from '../src/actions/intakes'
import { createReporter } from '../src/actions/reporter'
import { createRunService, type RunService } from '../src/actions/run-service'
import { getRun, insertRun } from '../src/actions/run-store'
import type { RegistrySource } from '../src/actions/registry'
import { createOrphanReaper } from '../src/actions/orphans'
import type { ProcessTable } from '../src/actions/proc'
import { createSweeper } from '../src/actions/sweeper'
import { createWorker } from '../src/actions/worker'
import { insertApproval } from '../src/notify/approvals'
import { seedExpeditionVerdict } from './fixtures/notify-fixtures'
import {
  approvalRecord, fakeClock, fakeFeed, fakeQueue, NOW_S, openArchive, rawAction, registryFor, TX, verdictRecord, type FakeClock,
} from './fixtures/actions-fixtures'
import type { ApprovalRecord } from '../src/notify/approvals'
import type { VerdictRecord } from '../src/triage/outbox'

let db: Database.Database
let clock: FakeClock
let log: string[]
let registry: RegistrySource & { file: string }
let svc: RunService
const lg = (l: string): void => { log.push(l) }
function setup(actions = [rawAction(), rawAction({ id: 'auto-rule', policy: 'auto' }), rawAction({ id: 'quiet', report: 'failures' })], settings = {}): void {
  registry = registryFor(actions, settings)
  svc = createRunService({ db, registry, nowS: clock.nowS, log: lg })
}
beforeEach(() => { db = openArchive(); clock = fakeClock(); log = []; setup() })

describe('intakes (Req 4.1, 4.2, 4.4, 4.10, 5.6, 11.4)', () => {
  it('registers the real feeds from the newest record, so earlier suggestions and approvals never run', () => {
    seedExpeditionVerdict({ action: TX })
    insertApproval(db, { notification_id: 1, decision_id: null, request_origin: null, request_key: null, action_id: 'example-report', params: { transaction_id: 'T-1' }, approved_at: NOW_S, approved_via: 'page' })
    const vi = createVerdictIntake({ db, registry, service: svc, nowS: clock.nowS, log: lg, feed: verdictFeed() })
    const ai = createApprovalIntake({ db, registry, service: svc, nowS: clock.nowS, log: lg, feed: approvalFeed(db) })
    expect(vi.processBatch() + ai.processBatch()).toBe(0)
    const later = seedExpeditionVerdict({ action: TX })
    expect(vi.processBatch()).toBe(1)
    expect(db.prepare('SELECT decision_id, status FROM action_runs').all()).toEqual([{ decision_id: later.decisionId, status: 'awaiting_approval' }])
    expect(vi.processBatch()).toBe(0)
  })

  it('acks records without suggestions without rows, and redelivery adds no row', () => {
    const v = verdictRecord(TX)
    const feed = fakeFeed<VerdictRecord>((r) => r.decision_id, [verdictRecord(null), v])
    const intake = createVerdictIntake({ db, registry, service: svc, nowS: clock.nowS, log: lg, feed })
    expect(intake.processBatch()).toBe(2)
    feed.position = 0
    intake.processBatch()
    expect(db.prepare('SELECT COUNT(*) FROM action_runs').pluck().get()).toBe(1)
    expect(feed.acks.at(-1)).toBe(v.decision_id)
  })

  it('retries a failing record twice, then records an internal error and moves past it', () => {
    const ap = approvalRecord()
    const feed = fakeFeed<ApprovalRecord>((r) => r.approval_id, [ap, approvalRecord({ params: { transaction_id: 'T-2' } })])
    const failing: RunService = { ...svc, createFromApproval: (r) => { if (r.approval_id === ap.approval_id) throw new TypeError('boom'); return svc.createFromApproval(r) } }
    const intake = createApprovalIntake({ db, registry, service: failing, nowS: clock.nowS, log: lg, feed })
    expect(intake.processBatch()).toBe(0)
    expect(intake.processBatch()).toBe(0)
    expect(feed.acks).toEqual([])
    expect(intake.processBatch()).toBe(2)
    expect(db.prepare('SELECT approval_id, status, status_reason, report_state FROM action_runs ORDER BY id').all()).toEqual([
      { approval_id: ap.approval_id, status: 'rejected', status_reason: 'internal_error', report_state: 'pending' },
      { approval_id: ap.approval_id + 1, status: 'queued', status_reason: null, report_state: 'none' },
    ])
    expect(log.filter((l) => l.includes('failed (attempt'))).toHaveLength(3)
  })
})

type Call = { inv: Invocation; opts: ExecOptions }
function fakeExecute(outcome: ExecOutcome = { kind: 'exited', exitCode: 0, signal: null, durationMs: 5, stdoutTail: '', stderrTail: '', result: { url: null, summary: null } }) {
  const calls: Call[] = []
  let release: (() => void) | null = null
  const execute = (inv: Invocation, opts: ExecOptions): Promise<ExecOutcome> => {
    calls.push({ inv, opts })
    return new Promise((resolve) => {
      release = () => { resolve(outcome) }
      opts.signal?.addEventListener('abort', () => { resolve({ kind: 'aborted', durationMs: 1, stdoutTail: '', stderrTail: '' }) })
    })
  }
  return { execute, calls, finish: () => { release?.() } }
}

describe('worker (Req 4.11, 6.3, 12.1, 12.2)', () => {
  it('runs queued runs one at a time in queue order and finalizes them', async () => {
    const fx = fakeExecute()
    const worker = createWorker({ db, registry, service: svc, execute: fx.execute, processEnv: { HOME: '/h' }, executor: 'daemon:1', nowS: clock.nowS, log: lg })
    const a = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'queue').id
    const b = svc.createFromCli('example-report', { transaction_id: 'T-2' }, 'queue').id
    expect(worker.tick()).toBe(true)
    expect(worker.tick()).toBe(false)
    expect(fx.calls.map((c) => c.inv.args)).toEqual([['--id', 'T-1']])
    expect(fx.calls[0].opts).toMatchObject({ runId: a, timeoutS: 300 })
    fx.finish()
    await worker.settle()
    expect(getRun(db, a)?.status).toBe('succeeded')
    expect(worker.tick()).toBe(true)
    expect(fx.calls[1].opts.runId).toBe(b)
    await worker.abort()
    expect(getRun(db, b)).toMatchObject({ status: 'interrupted', status_reason: 'shutdown', report_state: 'pending' })
  })

  it('fails a claimed run without executing when its action was disabled after queuing', async () => {
    const fx = fakeExecute()
    const worker = createWorker({ db, registry, service: svc, execute: fx.execute, processEnv: {}, executor: 'daemon:1', nowS: clock.nowS, log: lg })
    const id = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'queue').id
    const fs = await import('node:fs')
    fs.writeFileSync(registry.file, JSON.stringify({ version: 1, actions: [rawAction({ enabled: false })] }))
    const t = new Date(Date.now() + 5000)
    fs.utimesSync(registry.file, t, t)
    worker.tick()
    await worker.settle()
    expect(fx.calls).toEqual([])
    expect(getRun(db, id)).toMatchObject({ status: 'failed', status_reason: 'disabled' })
  })

  it('leaves laptop runs queued on a server profile and runs them on the local profile', async () => {
    const id = insertRun(db, { action_id: 'example-report', params: { transaction_id: 'T-1' }, params_hash: 'h', source: 'cli', decision_id: null, decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: 'laptop', timeout_s: 60, config_version: 'x' },
      { status: 'queued', queued_at: NOW_S, approved_by: 'cli', approved_at: NOW_S }, NOW_S) as number
    const fx = fakeExecute()
    const server = registryFor([rawAction({ runs_on: 'laptop', enabled: false })], { profile: 'server' })
    const onServer = createWorker({ db, registry: server, service: svc, execute: fx.execute, processEnv: {}, executor: 'daemon:1', nowS: clock.nowS, log: lg })
    expect(onServer.tick()).toBe(false)
    expect(getRun(db, id)?.status).toBe('queued')
    setup([rawAction({ runs_on: 'laptop' })], { profile: 'local' })
    const local = createWorker({ db, registry, service: svc, execute: fx.execute, processEnv: {}, executor: 'daemon:1', nowS: clock.nowS, log: lg })
    expect(local.tick()).toBe(true)
    fx.finish()
    await local.settle()
    expect(getRun(db, id)?.status).toBe('succeeded')
  })
})

describe('sweeper (Req 4.8, 8.3, 8.5, 12.6, 12.7)', () => {
  const OWN = `daemon:host-a:${process.pid}:beef`
  const sweeper = () => createSweeper({ db, registry, nowS: clock.nowS, log: lg, executor: OWN })
  const noProcesses: ProcessTable = { identify: () => Promise.resolve(null), groupExists: () => false, signalGroup: () => false }
  const reaper = (isAlive: (pid: number) => boolean) => createOrphanReaper({ db, registry, nowS: clock.nowS, log: lg, executor: OWN, table: noProcesses, isAlive })

  it('interrupts this daemon\'s earlier running rows and dead daemons\' rows on this host, never re-executing them', async () => {
    const ids = ['T-1', 'T-2', 'T-3', 'T-4', 'T-5'].map((t) => svc.createFromCli('example-report', { transaction_id: t }, 'queue').id)
    const set = (id: number, executor: string): void => { db.prepare("UPDATE action_runs SET status = 'running', executor = ? WHERE id = ?").run(executor, id) }
    const [previousLife, dead, alive, otherContainer, current] = ids
    set(previousLife, `daemon:host-a:${process.pid}:0001`)
    set(dead, 'daemon:host-a:999999:0002')
    set(alive, 'daemon:host-a:424242:0003')
    // Another container on the same volume: same pid as ours, but its pids mean nothing here (review finding 1).
    set(otherContainer, `daemon:host-b:${process.pid}:0004`)
    set(current, OWN)
    expect(await reaper((pid) => pid === 424242).reapStartup()).toBe(2)
    expect(getRun(db, previousLife)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: 'no process recorded', report_state: 'pending' })
    expect(getRun(db, dead)?.status).toBe('interrupted')
    for (const id of [alive, otherContainer, current]) expect(getRun(db, id)?.status).toBe('running')
  })

  it('expires offers past each action\'s own limit, even behind many long-lived offers (review finding 2)', () => {
    setup([rawAction({ id: 'long', offer_max_age_s: 604_800 }), rawAction({ id: 'short', offer_max_age_s: 300 })])
    for (let i = 0; i < 501; i++) svc.createFromVerdict(verdictRecord({ id: 'long', params: { transaction_id: `L-${i}` } }))
    const short = svc.createFromVerdict(verdictRecord({ id: 'short', params: { transaction_id: 'S-1' } }))?.id as number
    clock.advance(1000)
    expect(sweeper().expireOffers()).toBe(1)
    expect(getRun(db, short)).toMatchObject({ status: 'expired', status_reason: 'offer_expired' })
  })

  it('expires old offers without reporting them', () => {
    const id = svc.createFromVerdict(verdictRecord(TX, { created_at: NOW_S - 86_401 }))?.id as number
    const fresh = svc.createFromVerdict(verdictRecord(TX))?.id as number
    expect(sweeper().expireOffers()).toBe(1)
    expect(getRun(db, id)).toMatchObject({ status: 'expired', status_reason: 'offer_expired', report_state: 'none' })
    expect(getRun(db, fresh)?.status).toBe('awaiting_approval')
  })

  it('interrupts overdue runs of other executors as lost and reports them', () => {
    const id = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'foreground').id
    expect(sweeper().interruptOverdue()).toBe(0)
    clock.advance(300 + 61)
    expect(sweeper().interruptOverdue()).toBe(1)
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'lost', report_state: 'pending' })
  })

  it('expires unclaimed laptop runs on a server profile and prunes at most hourly', () => {
    setup([rawAction()], { profile: 'server' })
    const id = insertRun(db, { action_id: 'example-report', params: {}, params_hash: 'h', source: 'cli', decision_id: null, decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: 'laptop', timeout_s: 60, config_version: 'x' },
      { status: 'queued', queued_at: NOW_S - 3601, approved_by: 'cli', approved_at: NOW_S }, NOW_S - 3601) as number
    const s = sweeper()
    expect(s.expireUnclaimedLaptop()).toBe(1)
    expect(getRun(db, id)).toMatchObject({ status: 'expired', status_reason: 'not_claimed', report_state: 'pending' })
    db.prepare("UPDATE action_runs SET report_state = 'sent', created_at = ?").run(NOW_S - 91 * 86_400)
    expect(s.prune()).toBe(1)
    expect(s.prune()).toBe(0)
  })
})

describe('reporter (Req 9.1, 9.6, 9.7)', () => {
  it('queues exactly one request per run, retries after a throw, and survives a restart', () => {
    const queue = fakeQueue()
    const a = svc.createFromApproval(approvalRecord({ approved_at: NOW_S - 4000 })).id
    const reporter = createReporter({ db, registry, queue, nowS: clock.nowS, log: lg })
    queue.fail = 'throw'
    expect(reporter.tick()).toBe(0)
    expect(getRun(db, a)?.report_state).toBe('pending')
    queue.fail = null
    expect(reporter.tick()).toBe(1)
    expect(queue.requests.map((r) => r.key)).toEqual([`run:${a}`])
    db.prepare("UPDATE action_runs SET report_state = 'pending' WHERE id = ?").run(a)
    expect(createReporter({ db, registry, queue, nowS: clock.nowS, log: lg }).tick()).toBe(1)
    expect(queue.requests).toHaveLength(1)
    expect(getRun(db, a)).toMatchObject({ report_state: 'sent', report_notification_id: 1 })
  })

  it('stops retrying a rejected request with one log line, and applies the current report level', () => {
    const queue = fakeQueue()
    queue.fail = 'invalid'
    const a = svc.createFromApproval(approvalRecord({ approved_at: NOW_S - 4000 })).id
    createReporter({ db, registry, queue, nowS: clock.nowS, log: lg }).tick()
    expect(getRun(db, a)?.report_state).toBe('sent')
    expect(log.filter((l) => l.includes('rejected: invalid_title'))).toHaveLength(1)
    queue.fail = null
    const q = insertRun(db, { action_id: 'quiet', params: {}, params_hash: 'h', source: 'cli', decision_id: null, decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: 'server', timeout_s: 60, config_version: 'x' },
      { status: 'succeeded', approved_by: 'cli', approved_at: NOW_S, report_state: 'pending' }, NOW_S) as number
    createReporter({ db, registry, queue, nowS: clock.nowS, log: lg }).tick()
    expect(queue.requests).toEqual([])
    expect(getRun(db, q)).toMatchObject({ report_state: 'sent', report_notification_id: null })
  })
})
