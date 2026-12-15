import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import type { ExecOptions, ExecOutcome } from '../src/actions/executor'
import type { Invocation } from '../src/actions/invocation'
import { createOrphanReaper, isLocalDaemonRow, ORPHAN_DETAIL } from '../src/actions/orphans'
import { parseProcStat, parsePsLine, type ProcIdentity, type ProcessTable } from '../src/actions/proc'
import { createRunService, type RunService } from '../src/actions/run-service'
import { getRun, recordProcess, takeOverRunning } from '../src/actions/run-store'
import type { RegistrySource } from '../src/actions/registry'
import { createSweeper } from '../src/actions/sweeper'
import { createWorker } from '../src/actions/worker'
import { fakeClock, openArchive, rawAction, registryFor, type FakeClock } from './fixtures/actions-fixtures'

// The orphan reaper and process identity, on a fake process table and a fake clock: nothing is
// spawned or signalled here (tests/actions-orphans-e2e.test.ts uses real fixture processes).
const HOST = 'host-a'
const OWN = `daemon:${HOST}:${process.pid}:beef`
const DEAD = `daemon:${HOST}:999001:dead`

interface FakeProc extends ProcIdentity { readonly ignoresTerm?: boolean }
interface FakeTable extends ProcessTable { readonly live: Map<number, FakeProc>; readonly signals: Array<[number, string]> }
function fakeTable(procs: readonly FakeProc[]): FakeTable {
  const live = new Map(procs.map((p) => [p.pid, p]))
  const signals: Array<[number, string]> = []
  const members = (g: number): FakeProc[] => [...live.values()].filter((p) => p.pgid === g)
  return {
    live, signals,
    identify: (pid) => { const p = live.get(pid); return Promise.resolve(p === undefined ? null : { pid: p.pid, ppid: p.ppid, pgid: p.pgid, start: p.start }) },
    groupExists: (g) => members(g).length > 0,
    signalGroup: (g, s) => {
      const m = members(g)
      if (m.length === 0) return false
      signals.push([g, s])
      for (const p of m) if (s === 'SIGKILL' || p.ignoresTerm !== true) live.delete(p.pid)
      return true
    },
  }
}

let db: Database.Database
let clock: FakeClock
let log: string[]
let registry: RegistrySource
let svc: RunService
beforeEach(() => {
  db = openArchive(); clock = fakeClock(); log = []
  registry = registryFor([rawAction()])
  svc = createRunService({ db, registry, nowS: clock.nowS, log: (l) => { log.push(l) } })
})

/** A run some daemon claimed, optionally with its recorded process. */
function running(executor: string, proc: { pgid: number; start: string } | null = null, t = 'T-1'): number {
  const id = svc.createFromCli('example-report', { transaction_id: t }, 'queue').id
  db.prepare("UPDATE action_runs SET status = 'running', executor = ?, started_at = ? WHERE id = ?").run(executor, clock.nowS(), id)
  if (proc !== null) expect(recordProcess(db, id, executor, proc.pgid, proc.start, clock.nowS())).toBe(true)
  return id
}
function reaper(table: ProcessTable, over: { executor?: string; isAlive?: (pid: number) => boolean } = {}) {
  return createOrphanReaper({
    db, registry, nowS: clock.nowS, nowMs: clock.nowMs, log: (l) => { log.push(l) }, executor: over.executor ?? OWN, table,
    isAlive: over.isAlive ?? (() => false), graceMs: 5000, sleep: (ms) => { clock.advance(ms / 1000); return Promise.resolve() },
  })
}
const leader = (pid: number, start = `linux:boot:ns:${pid}00`, over: Partial<FakeProc> = {}): FakeProc => ({ pid, ppid: 1, pgid: pid, start, ...over })

describe('orphan reaper at startup (crash, SIGKILL, supervisor restart)', () => {
  it('stops the recorded command group when its leader is still the same process, and records the run', async () => {
    const table = fakeTable([leader(4100), { pid: 4101, ppid: 4100, pgid: 4100, start: 'linux:boot:ns:4101' }])
    const id = running(DEAD, { pgid: 4100, start: 'linux:boot:ns:410000' })
    expect(await reaper(table).reapStartup()).toBe(1)
    expect(table.signals).toEqual([[4100, 'SIGTERM']])
    expect(table.live.size).toBe(0)
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: ORPHAN_DETAIL.stopped, executor: OWN, report_state: 'pending' })
    expect(log).toContain(`[actions] run ${id} left running by an earlier daemon: command stopped`)
  })

  it('escalates to SIGKILL after the grace when the group ignores SIGTERM', async () => {
    const table = fakeTable([leader(4200, 'darwin:Mon Dec 14 10:00:00 2026', { ignoresTerm: true })])
    const id = running(DEAD, { pgid: 4200, start: 'darwin:Mon Dec 14 10:00:00 2026' })
    const t0 = clock.nowMs()
    await reaper(table).reapStartup()
    expect(table.signals).toEqual([[4200, 'SIGTERM'], [4200, 'SIGKILL']])
    expect(clock.nowMs() - t0).toBeGreaterThanOrEqual(5000)
    expect(getRun(db, id)?.status_detail).toBe(ORPHAN_DETAIL.killed)
  })

  it('never signals a reused pid: the leader is alive but started at another time', async () => {
    const table = fakeTable([leader(4300, 'linux:boot:ns:999999')])
    const id = running(DEAD, { pgid: 4300, start: 'linux:boot:ns:430000' })
    await reaper(table).reapStartup()
    expect(table.signals).toEqual([])
    expect(table.live.has(4300)).toBe(true)
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: ORPHAN_DETAIL.pid_reused })
  })

  it('a run whose command finished just before the crash: nothing to stop, never re-run', async () => {
    const table = fakeTable([])
    const id = running(DEAD, { pgid: 4400, start: 'linux:boot:ns:440000' })
    await reaper(table).reapStartup()
    expect(table.signals).toEqual([])
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_detail: ORPHAN_DETAIL.ended, exit_code: null })
    expect(db.prepare("SELECT COUNT(*) FROM action_runs WHERE status IN ('queued', 'running')").pluck().get()).toBe(0)
  })

  it('leaves a group whose leader is gone alone (nothing proves it is still ours)', async () => {
    const table = fakeTable([{ pid: 4501, ppid: 1, pgid: 4500, start: 'linux:boot:ns:450100' }])
    const id = running(DEAD, { pgid: 4500, start: 'linux:boot:ns:450000' })
    await reaper(table).reapStartup()
    expect(table.signals).toEqual([])
    expect(getRun(db, id)?.status_detail).toBe(ORPHAN_DETAIL.leaderless)
  })

  it('a row without a recorded process (older rows, or a crash right after the spawn) is only recorded', async () => {
    const table = fakeTable([leader(4600)])
    const id = running(DEAD)
    await reaper(table).reapStartup()
    expect(table.signals).toEqual([])
    expect(getRun(db, id)?.status_detail).toBe(ORPHAN_DETAIL.not_recorded)
  })

  it('touches only rows of earlier or dead daemons on this host', async () => {
    const table = fakeTable([leader(4701), leader(4702), leader(4703), leader(4704)])
    const p = (pgid: number) => ({ pgid, start: `linux:boot:ns:${pgid}00` })
    const previousLife = running(`daemon:${HOST}:${process.pid}:0001`, p(4701), 'T-1')
    const aliveDaemon = running(`daemon:${HOST}:424242:0002`, p(4702), 'T-2')
    const otherHost = running(`daemon:host-b:999001:0003`, p(4703), 'T-3')
    const cli = running('cli', p(4704), 'T-4')
    const current = running(OWN, null, 'T-5')
    expect(await reaper(table, { isAlive: (pid) => pid === 424242 }).reapStartup()).toBe(1)
    expect(table.signals).toEqual([[4701, 'SIGTERM']])
    expect(getRun(db, previousLife)?.status).toBe('interrupted')
    for (const id of [aliveDaemon, otherHost, cli, current]) expect(getRun(db, id)?.status).toBe('running')
  })

  it('two daemons starting together: exactly one stops the command and records the run', async () => {
    const table = fakeTable([leader(4800)])
    const id = running(DEAD, { pgid: 4800, start: 'linux:boot:ns:480000' })
    const other = `daemon:${HOST}:${process.pid + 1}:cafe`
    // Each sees the other alive; both see the crashed one dead.
    const isAlive = (pid: number): boolean => pid === process.pid || pid === process.pid + 1
    const [a, b] = await Promise.all([reaper(table, { isAlive }).reapStartup(), reaper(table, { executor: other, isAlive }).reapStartup()])
    expect(a + b).toBe(1)
    expect(table.signals).toEqual([[4800, 'SIGTERM']])
    expect(getRun(db, id)?.status).toBe('interrupted')
    expect(log.filter((l) => l.includes('left running by an earlier daemon'))).toHaveLength(1)
  })

  it('a row it could not record (database busy) stays held by this daemon and is recorded on the next pass, without a second signal (review finding 3)', async () => {
    const table = fakeTable([leader(4850)])
    const id = running(DEAD, { pgid: 4850, start: 'linux:boot:ns:485000' })
    let failOnce = true
    const flaky = new Proxy(registry, { get(target, key) {
      if (key === 'current' && failOnce) { failOnce = false; return () => { throw Object.assign(new Error('busy'), { name: 'SqliteError' }) } }
      return Reflect.get(target, key) as unknown
    } })
    const r = createOrphanReaper({ db, registry: flaky, nowS: clock.nowS, nowMs: clock.nowMs, log: (l) => { log.push(l) }, executor: OWN, table, isAlive: () => false, graceMs: 5000, sleep: (ms) => { clock.advance(ms / 1000); return Promise.resolve() } })
    expect(await r.reapStartup()).toBe(0)
    expect(getRun(db, id)).toMatchObject({ status: 'running', executor: OWN })
    expect(log).toContain(`[actions] run ${id} could not be recorded yet: SqliteError`)
    expect(await r.reapOverdue()).toBe(1)
    expect(table.signals).toEqual([[4850, 'SIGTERM']])
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: ORPHAN_DETAIL.stopped })
  })

  it('a row another process already took over is skipped (guarded take-over)', () => {
    const id = running(DEAD)
    expect(takeOverRunning(db, id, DEAD, OWN, clock.nowS())).toBe(true)
    expect(takeOverRunning(db, id, DEAD, 'daemon:host-a:1:aaaa', clock.nowS())).toBe(false)
    expect(getRun(db, id)?.executor).toBe(OWN)
  })

  it('logs no params, output, or process identity', async () => {
    const table = fakeTable([leader(4900)])
    const id = running(DEAD, { pgid: 4900, start: 'linux:boot:ns:490000' }, 'SECRET-T9')
    db.prepare("UPDATE action_runs SET stdout_tail = 'token=abc' WHERE id = ?").run(id)
    log = []
    await reaper(table).reapStartup()
    expect(log.join('\n')).not.toMatch(/SECRET-T9|token=abc|490000|4900\b/)
  })
})

describe('overdue rows of this host\'s daemons (a dead daemon whose pid was reused)', () => {
  it('stops the command of a row past timeout + 60 s and records it lost; the sweeper leaves such rows alone', async () => {
    const table = fakeTable([leader(5100)])
    // Its daemon pid looks alive (reused), so the startup pass skips it.
    const id = running(`daemon:${HOST}:424242:0001`, { pgid: 5100, start: 'linux:boot:ns:510000' })
    const r = reaper(table, { isAlive: () => true })
    expect(await r.reapStartup()).toBe(0)
    expect(await r.reapOverdue()).toBe(0)
    clock.advance(300 + 61)
    expect(createSweeper({ db, registry, nowS: clock.nowS, log: () => undefined, executor: OWN }).interruptOverdue()).toBe(0)
    expect(await r.reapOverdue()).toBe(1)
    expect(table.signals).toEqual([[5100, 'SIGTERM']])
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'lost', status_detail: ORPHAN_DETAIL.stopped })
  })

  it('isLocalDaemonRow: same host, another nonce', () => {
    expect(isLocalDaemonRow({ executor: DEAD }, OWN)).toBe(true)
    expect(isLocalDaemonRow({ executor: OWN }, OWN)).toBe(false)
    expect(isLocalDaemonRow({ executor: 'daemon:host-b:1:aa' }, OWN)).toBe(false)
    expect(isLocalDaemonRow({ executor: 'cli' }, OWN)).toBe(false)
    expect(isLocalDaemonRow({ executor: DEAD }, 'cli')).toBe(false)
  })
})

describe('the worker records the started command (group and start identity)', () => {
  function worker(table: ProcessTable, onSpawnPid: number) {
    const calls: ExecOptions[] = []
    let finish: (o: ExecOutcome) => void = () => undefined
    const execute = (_inv: Invocation, opts: ExecOptions): Promise<ExecOutcome> => {
      calls.push(opts)
      opts.onSpawn?.(onSpawnPid)
      return new Promise((resolve) => { finish = resolve })
    }
    const w = createWorker({ db, registry, service: svc, execute, processEnv: {}, executor: OWN, nowS: clock.nowS, log: (l) => { log.push(l) }, table, watchdog: false })
    return { w, calls, done: () => { finish({ kind: 'exited', exitCode: 0, signal: null, durationMs: 1, stdoutTail: '', stderrTail: '', result: { url: null, summary: null } }) } }
  }
  const settleMicrotasks = (): Promise<void> => new Promise((r) => { setImmediate(r) })

  it('records our own child that leads its own group, and disables the watchdog only when asked', async () => {
    const id = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'queue').id
    const table = fakeTable([{ pid: 6100, ppid: process.pid, pgid: 6100, start: 'linux:boot:ns:610000' }])
    const { w, calls, done } = worker(table, 6100)
    expect(w.tick()).toBe(true)
    await settleMicrotasks()
    expect(getRun(db, id)).toMatchObject({ status: 'running', proc_pgid: 6100, proc_start: 'linux:boot:ns:610000' })
    expect(calls[0].watchdog).toBeNull()
    done()
    await w.settle()
    expect(getRun(db, id)?.status).toBe('succeeded')
  })

  it('records nothing for a process that is not our child or not its own group leader', async () => {
    for (const [i, p] of [{ pid: 6200, ppid: 1, pgid: 6200 }, { pid: 6300, ppid: process.pid, pgid: 1 }].entries()) {
      const id = svc.createFromCli('example-report', { transaction_id: `T-${i}` }, 'queue').id
      const { w, done } = worker(fakeTable([{ ...p, start: 'x' }]), p.pid)
      w.tick()
      await settleMicrotasks()
      expect(getRun(db, id)).toMatchObject({ proc_pgid: null, proc_start: null })
      done()
      await w.settle()
    }
  })

  it('a late identity never lands on a finished run', () => {
    const id = svc.createFromCli('example-report', { transaction_id: 'T-1' }, 'queue').id
    db.prepare("UPDATE action_runs SET status = 'succeeded', executor = ? WHERE id = ?").run(OWN, id)
    expect(recordProcess(db, id, OWN, 7100, 's', clock.nowS())).toBe(false)
  })
})

describe('process identity parsing', () => {
  it('reads /proc/<pid>/stat with spaces and parens in the command name, and skips zombies', () => {
    const fields = (state: string) => `${state} 1 4242 4242 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 10`
    expect(parseProcStat(`4242 (my (odd) cmd) ${fields('S')}`, 'b', 'pid:[1]')).toEqual({ pid: 4242, ppid: 1, pgid: 4242, start: 'linux:b:pid:[1]:98765' })
    expect(parseProcStat(`4242 (sh) ${fields('Z')}`, 'b', 'n')).toBeNull()
    expect(parseProcStat('garbage', 'b', 'n')).toBeNull()
  })

  it('reads a ps line and normalizes the start time; skips zombies', () => {
    expect(parsePsLine('  812   1   812 Ss   Mon Dec  7 09:05:03 2026')).toEqual({ pid: 812, ppid: 1, pgid: 812, start: 'darwin:Mon Dec 7 09:05:03 2026' })
    expect(parsePsLine('  812   1   812 Z    Mon Dec  7 09:05:03 2026')).toBeNull()
    expect(parsePsLine('')).toBeNull()
  })
})
