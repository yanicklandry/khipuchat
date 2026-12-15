import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ExecOptions, ExecOutcome } from '../src/actions/executor'
import type { Invocation } from '../src/actions/invocation'
import { resetSharedRegistryForTests } from '../src/actions/registry'
import { startActionRunner, type StartActionRunnerOptions } from '../src/actions/runtime'
import { composeActionSeams } from '../src/actions/seams'
import { serviceHandle, startActionRunnerService } from '../src/actions/service'
import type { ApprovalRecord } from '../src/notify/approvals'
import type { VerdictRecord } from '../src/triage/outbox'
import {
  approvalRecord, fakeClock, fakeFeed, fakeQueue, openArchive, rawAction, registryFor, tempDir, TX, verdictRecord, writeConfig, type FakeClock,
} from './fixtures/actions-fixtures'

let db: Database.Database
let clock: FakeClock
let log: string[]
beforeEach(() => { db = openArchive(); clock = fakeClock(); log = []; resetSharedRegistryForTests() })

const OK: ExecOutcome = { kind: 'exited', exitCode: 0, signal: null, durationMs: 5, stdoutTail: 'RESULT_URL=https://example.test/r/1\n', stderrTail: '', result: { url: 'https://example.test/r/1', summary: null } }
function fakeExecute(mode: 'resolve' | 'hang' = 'resolve') {
  const calls: { inv: Invocation; opts: ExecOptions }[] = []
  const execute = (inv: Invocation, opts: ExecOptions): Promise<ExecOutcome> => {
    calls.push({ inv, opts })
    if (mode === 'resolve') return Promise.resolve(OK)
    return new Promise((resolve) => { opts.signal?.addEventListener('abort', () => { resolve({ kind: 'aborted', durationMs: 1, stdoutTail: '', stderrTail: '' }) }) })
  }
  return { execute, calls }
}

function start(over: Partial<StartActionRunnerOptions> = {}, actions = [rawAction(), rawAction({ id: 'auto-rule', policy: 'auto' })]) {
  const registry = registryFor(actions)
  const vFeed = fakeFeed<VerdictRecord>((r) => r.decision_id)
  const aFeed = fakeFeed<ApprovalRecord>((r) => r.approval_id)
  const queue = fakeQueue()
  const fx = fakeExecute()
  const runtime = startActionRunner({
    env: { KHIPU_ACTIONS_CONFIG: registry.file }, mode: 'once', db, registry, verdictFeed: vFeed, approvalFeed: aFeed, queue,
    execute: fx.execute, lookupDecision: () => null, log: (l) => { log.push(l) }, nowMs: clock.nowMs, isAlive: () => false, ...over,
  })
  return { runtime, registry, vFeed, aFeed, queue, fx }
}

describe('startActionRunner (Req 1.11, 8.3, 8.4, 8.6, 11.1 to 11.4)', () => {
  it('does not start when disabled, without a config file, or with an invalid one', () => {
    const dir = tempDir()
    expect(startActionRunner({ env: { KHIPU_ACTIONS: '0' }, log: (l) => { log.push(l) } })).toBeNull()
    expect(startActionRunner({ env: { KHIPU_ACTIONS_CONFIG: path.join(dir, 'none.json') }, log: (l) => { log.push(l) } })).toBeNull()
    const bad = path.join(dir, 'bad.json')
    fs.writeFileSync(bad, '{"version":1,"actions":[{"id":"x"}]}')
    expect(startActionRunner({ env: { KHIPU_ACTIONS_CONFIG: bad }, log: (l) => { log.push(l) } })).toBeNull()
    expect(log[0]).toBe('[actions] disabled (KHIPU_ACTIONS=0)')
    expect(log[1]).toBe(`[actions] disabled (no config at ${path.join(dir, 'none.json')})`)
    expect(log.at(-1)).toBe(`[actions] disabled (invalid config at ${bad})`)
    expect(log.some((l) => l.startsWith('[actions] config problem:'))).toBe(true)
  })

  it('registers both feeds at start and runs an auto rule suggestion end to end in a single pass', async () => {
    const { runtime, vFeed, aFeed, queue, fx } = start()
    expect(vFeed.registered + aFeed.registered).toBe(2)
    vFeed.records.push(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-9' } }))
    expect(await runtime?.runPending(clock.nowMs() + 120_000)).toBe(1)
    expect(fx.calls[0].inv.args).toEqual(['--id', 'T-9'])
    expect(db.prepare('SELECT status, approved_by, result_url, report_state FROM action_runs').get()).toEqual({ status: 'succeeded', approved_by: 'auto', result_url: 'https://example.test/r/1', report_state: 'sent' })
    expect(queue.requests).toHaveLength(1)
    expect(queue.requests[0].open_url).toBe('https://example.test/r/1')
  })

  it('offers an ask-first suggestion, then runs it once on approval, and never twice on redelivery', async () => {
    const { runtime, vFeed, aFeed, fx } = start()
    const v = verdictRecord(TX)
    vFeed.records.push(v)
    expect(await runtime?.runPending(clock.nowMs() + 120_000)).toBe(0)
    const ap = approvalRecord({ decision_id: v.decision_id })
    aFeed.records.push(ap)
    expect(await runtime?.runPending(clock.nowMs() + 120_000)).toBe(1)
    aFeed.position = 0
    aFeed.records.push({ ...ap, approval_id: ap.approval_id + 1000 })
    expect(await runtime?.runPending(clock.nowMs() + 120_000)).toBe(0)
    expect(fx.calls).toHaveLength(1)
    expect(db.prepare('SELECT status, status_reason FROM action_runs ORDER BY id').all()).toEqual([
      { status: 'succeeded', status_reason: null }, { status: 'rejected', status_reason: 'already_handled' },
    ])
  })

  it('interrupts its own earlier running rows at start (no re-execution)', async () => {
    const first = start()
    db.prepare(`INSERT INTO action_runs (action_id, params_json, params_hash, source, status, approved_by, approved_at, target_host, executor, timeout_s, config_version, report_state, created_at, updated_at)
      VALUES ('example-report', '{}', 'h', 'cli', 'running', 'cli', 1, 'server', ?, 60, 'x', 'none', 1, 1)`).run(`daemon:${os.hostname()}:999999:ab12`)
    await first.runtime?.stop()
    const second = start()
    await second.runtime?.runPending(clock.nowMs() + 1000)
    expect(db.prepare('SELECT status, status_reason FROM action_runs').get()).toEqual({ status: 'interrupted', status_reason: 'daemon_restart' })
  })

  it('stop() interrupts the running command, reports it, and is idempotent', async () => {
    const fx = fakeExecute('hang')
    const { runtime, vFeed, queue } = start({ execute: fx.execute })
    vFeed.records.push(verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-9' } }))
    const pending = runtime?.runPending(clock.nowMs() + 60_000)
    await new Promise((r) => setTimeout(r, 10))
    expect(fx.calls).toHaveLength(1)
    const s1 = runtime?.stop()
    expect(runtime?.stop()).toBe(s1)
    await s1
    await pending
    expect(db.prepare('SELECT status, status_reason FROM action_runs').get()).toEqual({ status: 'interrupted', status_reason: 'shutdown' })
    expect(queue.requests).toHaveLength(1)
    expect(await runtime?.runPending(clock.nowMs() + 60_000)).toBe(0)
  })
})

describe('service entry (D7, D13, D16, D17)', () => {
  it('returns null when not configured, and a handle that drains a single pass', async () => {
    const ctx = { db, env: { KHIPU_ACTIONS_CONFIG: path.join(tempDir(), 'none.json') }, mode: 'once' as const, shared: {} }
    expect(startActionRunnerService(ctx, { log: () => undefined })).toBeNull()
    const file = writeConfig([rawAction({ id: 'auto-rule', policy: 'auto' })])
    const vFeed = fakeFeed<VerdictRecord>((r) => r.decision_id, [verdictRecord({ id: 'auto-rule', params: { transaction_id: 'T-1' } })])
    const fx = fakeExecute()
    const handle = startActionRunnerService({ ...ctx, env: { KHIPU_ACTIONS_CONFIG: file } }, {
      verdictFeed: vFeed, approvalFeed: fakeFeed<ApprovalRecord>((r) => r.approval_id), queue: fakeQueue(), execute: fx.execute, log: () => undefined,
    })
    await handle?.drain(120_000)
    expect(fx.calls).toHaveLength(1)
  })

  it('once drain stops the runtime after pending work, so no command outlives the pass (review finding 5)', async () => {
    const calls: string[] = []
    const runtime = { configPath: 'x', runPending: () => { calls.push('pending'); return Promise.resolve(0) }, stop: () => { calls.push('stop'); return Promise.resolve() } }
    await serviceHandle(runtime, 'once').drain(1000)
    expect(calls).toEqual(['pending', 'stop'])
  })

  it('watch drain stops the runtime within the bound and never starts work', async () => {
    let stops = 0
    let pending = 0
    const runtime = { configPath: 'x', runPending: () => { pending += 1; return Promise.resolve(0) }, stop: () => { stops += 1; return new Promise<void>(() => undefined) } }
    const t0 = Date.now()
    await serviceHandle(runtime, 'watch').drain(50)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(stops).toBe(1)
    expect(pending).toBe(0)
  })
})

describe('composeActionSeams (Req 3.1 to 3.5, 13.5)', () => {
  it('lists only enabled actions with descriptor schemas, and offers only ask-first valid suggestions', () => {
    const registry = registryFor([rawAction(), rawAction({ id: 'off', enabled: false }), rawAction({ id: 'auto-rule', policy: 'auto' })])
    const seams = composeActionSeams({ env: {}, registry, offerDeps: { decisionOutcome: () => 'rule', runnerActive: () => true } })
    expect(seams.catalog.listActions().map((a) => a.id)).toEqual(['example-report', 'auto-rule'])
    expect(seams.catalog.listActions()[0].params_schema).toMatchObject({ type: 'object', additionalProperties: false })
    expect(seams.offer.offer(TX, 1)).toBe(true)
    expect(seams.offer.offer({ id: 'example-report', params: { transaction_id: 'bad value!' } }, 1)).toBe(false)
    expect(seams.offer.offer({ id: 'example-report', params: { transaction_id: '-rf' } }, 1)).toBe(false)
    expect(seams.offer.offer({ id: 'off', params: { transaction_id: 'T-1' } }, 1)).toBe(false)
    expect(seams.offer.offer({ id: 'auto-rule', params: { transaction_id: 'T-1' } }, 1)).toBe(false)
    expect(seams.offer.offer({ id: 'nope', params: {} }, 1)).toBe(false)
  })

  it('offers an auto action whose suggestion came from the model (auto_from rule)', () => {
    const registry = registryFor([rawAction({ id: 'auto-rule', policy: 'auto' })])
    const seams = composeActionSeams({ env: {}, registry, offerDeps: { decisionOutcome: () => 'llm', runnerActive: () => true } })
    expect(seams.offer.offer({ id: 'auto-rule', params: { transaction_id: 'T-1' } }, 1)).toBe(true)
  })

  it('offers Do it only while an action runner runs in this process for that config (review finding 6)', async () => {
    const { runtime, registry } = start()
    const seams = composeActionSeams({ env: {}, registry, offerDeps: { decisionOutcome: () => 'rule' } })
    expect(seams.offer.offer(TX, 1)).toBe(true)
    await runtime?.stop()
    expect(seams.offer.offer(TX, 1)).toBe(false)
    const idle = registryFor([rawAction()])
    expect(composeActionSeams({ env: {}, registry: idle, offerDeps: { decisionOutcome: () => 'rule' } }).offer.offer(TX, 1)).toBe(false)
  })

  it('degrades to empty, never throwing, when there is no config or the registry fails', () => {
    const none = composeActionSeams({ env: { KHIPU_ACTIONS_CONFIG: path.join(tempDir(), 'none.json') } })
    expect(none.catalog.listActions()).toEqual([])
    expect(none.offer.offer(TX, 1)).toBe(false)
    const broken = { settings: registryFor().settings, current: () => { throw new Error('boom') } }
    const seams = composeActionSeams({ env: {}, registry: broken, offerDeps: { decisionOutcome: () => 'rule' } })
    expect(seams.offer.offer(TX, 1)).toBe(false)
    expect(seams.catalog.listActions()).toEqual([])
  })
})
