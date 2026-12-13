import * as fs from 'node:fs'
import * as path from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { runActionsCli, type ActionsCliDeps } from '../src/actions/cli'
import type { ExecOptions, ExecOutcome } from '../src/actions/executor'
import type { Invocation } from '../src/actions/invocation'
import { getRun, insertRun } from '../src/actions/run-store'
import { createRunService } from '../src/actions/run-service'
import { createRegistrySource } from '../src/actions/registry'
import { FAIL_SCRIPT, fakeQueue, NOW_S, openArchive, rawAction, tempDir, testSettings, TX, verdictRecord, writeConfig, type FakeQueue } from './fixtures/actions-fixtures'

let db: Database.Database
let out: string[]
let err: string[]
let queue: FakeQueue
let calls: { inv: Invocation; opts: ExecOptions }[]
const OK: ExecOutcome = { kind: 'exited', exitCode: 0, signal: null, durationMs: 1200, stdoutTail: 'done\nRESULT_URL=https://example.test/r/7\n', stderrTail: '', result: { url: 'https://example.test/r/7', summary: 'Report ready' } }
let outcome: ExecOutcome = OK

beforeEach(() => { db = openArchive(); out = []; err = []; queue = fakeQueue(); calls = []; outcome = OK })

function cli(argv: string[], file: string, over: ActionsCliDeps = {}): Promise<number> {
  return runActionsCli(argv, {
    out: (l) => { out.push(l) }, err: (l) => { err.push(l) }, env: { KHIPU_ACTIONS_CONFIG: file }, openDb: () => db, nowS: () => NOW_S,
    execute: (inv, opts) => { calls.push({ inv, opts }); return Promise.resolve(outcome) }, queue: (r) => queue(r), platform: 'linux', ...over,
  })
}
const count = (): unknown => db.prepare('SELECT COUNT(*) FROM action_runs').pluck().get()
const seedAwaiting = (file: string): number => {
  const svc = createRunService({ db, registry: createRegistrySource(testSettings({ configPath: file }), { log: () => undefined }), nowS: () => NOW_S, log: () => undefined })
  return svc.createFromVerdict(verdictRecord(TX))?.id as number
}

describe('khipu action: inspection (Req 10.1 to 10.3, 10.7)', () => {
  it('check passes for a valid config with executable commands, and fails on problems or a missing command', async () => {
    const good = writeConfig([rawAction(), rawAction({ id: 'parked', enabled: false, command: '/nonexistent/parked' })])
    expect(await cli(['check'], good)).toBe(0)
    expect(out.join('\n')).toContain('example-report: ok')
    expect(out.join('\n')).toContain('parked: disabled; command not found')
    out = []
    expect(await cli(['check'], writeConfig([rawAction({ command: '/nonexistent/tool' })]))).toBe(1)
    expect(err.join('\n')).toContain('example-report: problem: command not found (/nonexistent/tool)')
    err = []
    const dir = tempDir()
    const bad = path.join(dir, 'khipu.actions.json')
    fs.writeFileSync(bad, JSON.stringify({ version: 1, actions: [rawAction({ policy: 'sometimes' })] }))
    expect(await cli(['check'], bad)).toBe(1)
    expect(err.some((l) => l.startsWith('problem:') && l.includes('policy'))).toBe(true)
    err = []
    expect(await cli(['check'], path.join(dir, 'missing.json'))).toBe(1)
    expect(err.at(-1)).toContain('missing')
  })

  it('list shows policy, effective auto state, host, enabled state and parameters', async () => {
    const file = writeConfig([rawAction(), rawAction({ id: 'auto-rule', policy: 'auto' }), rawAction({ id: 'auto-any', policy: 'auto', auto_from: 'any', enabled: false })])
    expect(await cli(['list'], file)).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('policy: ask-first   auto: no (asks first)')
    expect(text).toContain('auto: yes, for rule suggestions only (model suggestions ask first)')
    expect(text).toContain('auto-any (disabled)')
    expect(text).toContain('runs on: server   enabled: no')
    expect(text).toContain('params: transaction_id (string, pattern ^[A-Za-z0-9-]{1,32}$, max 256)')
    out = []
    await cli(['list'], file, { env: { KHIPU_ACTIONS_CONFIG: file, KHIPU_ACTIONS_AUTO: '0' } })
    expect(out.join('\n')).toContain('auto: off (KHIPU_ACTIONS_AUTO=0, asks first)')
  })

  it('log filters by action and status, newest first; show prints one run with its tails', async () => {
    const file = writeConfig([rawAction(), rawAction({ id: 'other' })])
    const base = { params_hash: 'h', source: 'cli' as const, decision_id: null, decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: 'server' as const, timeout_s: 60, config_version: 'x' }
    const a = insertRun(db, { ...base, action_id: 'example-report', params: { transaction_id: 'T-1' } }, { status: 'failed', reason: 'exit_nonzero', approved_by: 'cli', approved_at: NOW_S }, NOW_S) as number
    insertRun(db, { ...base, action_id: 'other', params: {} }, { status: 'queued', approved_by: 'cli', approved_at: NOW_S }, NOW_S + 1)
    insertRun(db, { ...base, action_id: 'example-report', params: {} }, { status: 'queued', approved_by: 'cli', approved_at: NOW_S }, NOW_S + 2)
    db.prepare("UPDATE action_runs SET stdout_tail = 'line one\nline two', stderr_tail = ? WHERE id = ?").run('oo\u001b]0;x\u0007', a)
    expect(await cli(['log', '--action', 'example-report'], file)).toBe(0)
    expect(out).toHaveLength(3)
    expect(out[1]).toMatch(/^3 /)
    out = []
    await cli(['log', '--status', 'failed'], file)
    expect(out.slice(1).map((l) => l.split(' ')[0])).toEqual([String(a)])
    expect(out[1]).toContain('failed (exit_nonzero)')
    expect(await cli(['log', '--status', 'bogus'], file)).toBe(1)
    out = []
    expect(await cli(['show', String(a)], file)).toBe(0)
    expect(out.join('\n')).toContain('    line two')
    expect(out.join('\n')).toContain('stderr (last 8 chars):')
    expect(out.join('\n')).toContain('    oo?]0;x?')
    expect(out.join('\n')).not.toContain('\u001b')
    expect(await cli(['show', '999'], file)).toBe(1)
    expect(err.at(-1)).toBe('run 999 does not exist (see khipu action log)')
  })
})

describe('khipu action: run, approve, cancel (Req 4.12, 6.4, 10.4 to 10.7)', () => {
  it('runs in the foreground as source cli, prints the outcome and queues one report', async () => {
    const file = writeConfig()
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-42'], file)).toBe(0)
    expect(calls[0].inv.args).toEqual(['--id', 'T-42'])
    expect(calls[0].inv.env.KHIPU_PARAM_TRANSACTION_ID).toBe('T-42')
    expect(out).toEqual(['run 1 example-report: succeeded, exit code 0, 1.2s', 'result: https://example.test/r/7', 'summary: Report ready'])
    expect(getRun(db, 1)).toMatchObject({ source: 'cli', approved_by: 'cli', executor: 'cli', status: 'succeeded', report_state: 'sent' })
    expect(queue.requests.map((r) => r.key)).toEqual(['run:1'])
  })

  it('exits non-zero on a failed command and records it', async () => {
    outcome = { kind: 'exited', exitCode: 3, signal: null, durationMs: 10, stdoutTail: '', stderrTail: 'bad', result: { url: null, summary: null } }
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-1'], writeConfig([rawAction({ command: FAIL_SCRIPT })]))).toBe(1)
    expect(out[0]).toBe('run 1 example-report: failed (exit_nonzero), exit code 3, 10ms')
  })

  it('refuses a foreground run while another runs on this host, and queues with --queue', async () => {
    const file = writeConfig()
    db.prepare(`INSERT INTO action_runs (action_id, params_json, params_hash, source, status, approved_by, approved_at, target_host, executor, timeout_s, config_version, report_state, created_at, updated_at)
      VALUES ('example-report', '{}', 'h0', 'cli', 'running', 'cli', 1, 'server', 'daemon:1', 60, 'x', 'none', ?, ?)`).run(NOW_S, NOW_S)
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-1'], file)).toBe(1)
    expect(err.at(-1)).toContain('another run is in progress on this host')
    expect(count()).toBe(1)
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-1', '--queue'], file)).toBe(0)
    expect(out.at(-1)).toBe('run 2 example-report: queued for the daemon')
    expect(calls).toEqual([])
  })

  it('dry run prints command, arguments and parameter environment, and records nothing', async () => {
    const file = writeConfig([rawAction({ env: { REPORT_MODE: 'fast' } })])
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-7', '--dry-run'], file)).toBe(0)
    expect(out).toContain('args:    ["--id","T-7"]')
    expect(out).toContain('  KHIPU_PARAM_TRANSACTION_ID=T-7')
    expect(out.some((l) => l.startsWith('command: ') && l.endsWith('ok.sh'))).toBe(true)
    expect(out.join('\n')).not.toContain('REPORT_MODE')
    expect(count()).toBe(0)
    expect(calls).toEqual([])
  })

  it('exits non-zero with an actionable message for unknown actions, undeclared or invalid params, and option-like values', async () => {
    const file = writeConfig()
    expect(await cli(['run', 'nope'], file)).toBe(1)
    expect(err.at(-1)).toBe('unknown action "nope"; defined actions: example-report (see khipu action list)')
    expect(await cli(['run', 'example-report', '--param', 'other=1'], file)).toBe(1)
    expect(err.at(-1)).toBe('action "example-report" has no parameter "other"; declared: transaction_id')
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=has space'], file)).toBe(1)
    expect(err.at(-1)).toBe('run 1 example-report: rejected (invalid_params: transaction_id)')
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=has space', '--dry-run'], file)).toBe(1)
    expect(err.at(-1)).toBe('invalid parameters for "example-report": transaction_id')
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=-rf', '--dry-run'], file)).toBe(1)
    expect(calls).toEqual([])
    expect(await cli(['run', 'example-report', '--param', 'constructor=1'], file)).toBe(1)
    expect(err.at(-1)).toBe('action "example-report" has no parameter "constructor"; declared: transaction_id')
    expect(await cli(['run', 'example-report', '--param', '__proto__=1'], file)).toBe(1)
    expect(err.at(-1)).toBe('action "example-report" has no parameter "__proto__"; declared: transaction_id')
    expect(await cli(['run', 'example-report', '--bogus'], file)).toBe(1)
    expect(err).toContain('unknown option --bogus')
  })

  it('parses integer, number and boolean params by their declared type', async () => {
    const file = writeConfig([rawAction({
      args: ['${n}', '${x}', '${b}'],
      params: { type: 'object', additionalProperties: false, required: ['n', 'x', 'b'], properties: { n: { type: 'integer', minimum: 1 }, x: { type: 'number' }, b: { type: 'boolean' } } },
    })])
    expect(await cli(['run', 'example-report', '--param', 'n=3', '--param', 'x=2.5', '--param', 'b=true', '--dry-run'], file)).toBe(0)
    expect(out).toContain('args:    ["3","2.5","true"]')
    expect(await cli(['run', 'example-report', '--param', 'n=3.5', '--param', 'x=1', '--param', 'b=true'], file)).toBe(1)
    expect(err.at(-1)).toBe('parameter "n" must be an integer')
    expect(await cli(['run', 'example-report', '--param', 'n=1', '--param', 'n=2'], file)).toBe(1)
    expect(err.at(-1)).toBe('parameter "n" given twice')
  })

  it('approve queues an awaiting run; cancel stops awaiting and queued runs; unknown ids exit non-zero', async () => {
    const file = writeConfig()
    const awaiting = seedAwaiting(file)
    expect(await cli(['approve', String(awaiting)], file)).toBe(0)
    expect(getRun(db, awaiting)).toMatchObject({ status: 'queued', approved_by: 'cli' })
    expect(await cli(['approve', String(awaiting)], file)).toBe(1)
    expect(err.at(-1)).toBe(`run ${awaiting} is queued, not awaiting approval`)
    expect(await cli(['cancel', String(awaiting)], file)).toBe(0)
    expect(getRun(db, awaiting)).toMatchObject({ status: 'cancelled', status_reason: 'cancelled_by_operator' })
    const second = seedAwaiting(file)
    expect(await cli(['cancel', String(second)], file)).toBe(0)
    expect(await cli(['cancel', String(second)], file)).toBe(1)
    expect(await cli(['approve', '424242'], file)).toBe(1)
    expect(err.at(-1)).toBe('run 424242 does not exist')
    expect(await cli(['cancel', 'abc'], file)).toBe(1)
    expect(calls).toEqual([])
  })

  it('refuses to run while actions are disabled, and prints usage for no subcommand', async () => {
    const file = writeConfig()
    expect(await cli(['run', 'example-report', '--param', 'transaction_id=T-1'], file, { env: { KHIPU_ACTIONS_CONFIG: file, KHIPU_ACTIONS: '0' } })).toBe(1)
    expect(err.at(-1)).toBe('actions are disabled (KHIPU_ACTIONS=0)')
    expect(await cli([], file)).toBe(0)
    expect(out.at(-1)).toContain('Usage: khipu action check')
  })
})
