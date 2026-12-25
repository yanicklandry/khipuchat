import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { ORPHAN_DETAIL } from '../src/actions/orphans'
import { systemProcessTable } from '../src/actions/proc'
import { createRunService } from '../src/actions/run-service'
import { getRun } from '../src/actions/run-store'
import { startActionRunner, type ActionRunnerHandle } from '../src/actions/runtime'
import { FIXTURES, rawAction, registryFor, SLOW_SCRIPT, tempDir } from './fixtures/actions-fixtures'

// Real processes, all harmless fixtures: a stand-in daemon (tests/fixtures/actions/crash-daemon.ts)
// runs slow.sh (a sleeping script and a sleeping child) through the real action runner and is
// killed with SIGKILL. Covers the watchdog (the command dies with the daemon) and the startup
// reaper (the command survives a crash without watchdog and the next start stops it).
const posix = process.platform === 'darwin' || process.platform === 'linux'
const ROOT = path.join(__dirname, '..')
const CRASH_DAEMON = path.join(FIXTURES, 'crash-daemon.ts')
const BAD_WATCHDOG = path.join(FIXTURES, 'bad-watchdog.ts')
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const pause = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })
async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return true; await pause(50) }
  return check()
}
const exited = (child: ChildProcess): Promise<void> => new Promise((r) => {
  if (child.exitCode !== null || child.signalCode !== null) r()
  else child.once('exit', () => { r() })
})

let dir: string
let db: Database.Database
let daemon: ChildProcess | null
let runner: ActionRunnerHandle | null
/** Groups to clean up, with their leader's identity: never a blind kill of a reused id. */
const groups: Array<{ pgid: number; start: string }> = []
const pids: number[] = []
const slowAction = () => rawAction({
  id: 'slow', command: SLOW_SCRIPT, args: ['${pid_file}'], timeout_s: 120,
  params: { type: 'object', additionalProperties: false, required: ['pid_file'], properties: { pid_file: { type: 'string', pattern: '^/[A-Za-z0-9/._-]{1,300}$' } } },
})

beforeEach(() => { dir = tempDir(); db = initDb(path.join(dir, 'khipuchat.db')); daemon = null; runner = null; groups.length = 0; pids.length = 0 })
afterEach(async () => {
  if (daemon !== null && daemon.exitCode === null && daemon.signalCode === null) { daemon.kill('SIGKILL'); await exited(daemon) }
  await runner?.stop()
  const table = systemProcessTable()
  for (const g of groups) { if ((await table.identify(g.pgid))?.start === g.start) table.signalGroup(g.pgid, 'SIGKILL') }
  for (const p of pids) { if (alive(p) && (await table.identify(p))?.pgid === groups[0]?.pgid) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } } }
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Queues one slow run, starts the stand-in daemon, and waits until the command runs and its process is recorded. */
async function crashWhileRunning(watchdog: 'on' | 'off') {
  const reg = registryFor([slowAction()])
  const pidFile = path.join(dir, 'child.pid')
  const id = createRunService({ db, registry: reg, nowS: () => Math.floor(Date.now() / 1000), log: () => undefined }).createFromCli('slow', { pid_file: pidFile }, 'queue').id
  daemon = spawn(process.execPath, ['--import', 'tsx', CRASH_DAEMON, path.join(dir, 'khipuchat.db'), reg.file, watchdog], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  daemon.stderr?.on('data', (c: Buffer) => { stderr += c.toString() })
  const started = await until(() => getRun(db, id)?.proc_pgid != null && fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 20_000)
  expect(started, stderr).toBe(true)
  const leader = getRun(db, id)?.proc_pgid as number
  const child = Number(fs.readFileSync(pidFile, 'utf8'))
  groups.push({ pgid: leader, start: getRun(db, id)?.proc_start as string })
  pids.push(child)
  expect(alive(leader) && alive(child)).toBe(true)
  daemon.kill('SIGKILL')
  await exited(daemon)
  return { id, reg, leader, child, daemonPid: daemon.pid as number }
}

describe.runIf(posix)('commands left behind by a crashed daemon (real fixture processes)', () => {
  it('the system process table identifies a running command, its group, and its start, and forgets it once gone', async () => {
    const pidFile = path.join(dir, 'child.pid')
    const child = spawn(SLOW_SCRIPT, [pidFile], { detached: true, stdio: 'ignore' })
    const pid = child.pid as number
    // Signal only once the fixture's child exists: a child forked during the signal can escape it.
    expect(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 10_000)).toBe(true)
    const table = systemProcessTable()
    const first = await table.identify(pid)
    groups.push({ pgid: pid, start: first?.start ?? 'unknown' })
    expect(first).toMatchObject({ pid, ppid: process.pid, pgid: pid })
    expect(first?.start).toMatch(/^(linux|darwin):/)
    expect((await table.identify(pid))?.start).toBe(first?.start)
    expect(table.groupExists(pid)).toBe(true)
    expect(table.signalGroup(pid, 'SIGKILL')).toBe(true)
    await exited(child)
    expect(await until(() => !table.groupExists(pid), 3000)).toBe(true)
    expect(await table.identify(pid)).toBeNull()
    expect(table.signalGroup(pid, 'SIGTERM')).toBe(false)
  }, 15_000)

  it('watchdog: the command and its child die with the daemon; the next start records the run, never re-running it', async () => {
    const { id, reg, leader, child } = await crashWhileRunning('on')
    expect(await until(() => !alive(leader) && !alive(child), 5000)).toBe(true)
    expect(getRun(db, id)?.status).toBe('running')
    runner = startActionRunner({ env: { KHIPU_ACTIONS_CONFIG: reg.file }, mode: 'once', db, registry: reg, log: () => undefined, killGraceMs: 300, watchdog: false })
    expect(await runner?.runPending(Date.now() + 10_000)).toBe(0)
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: ORPHAN_DETAIL.ended })
  }, 30_000)

  it('startup reaper: without a watchdog the command outlives the crash, and the next start stops it and records the run', async () => {
    const { id, reg, leader, child } = await crashWhileRunning('off')
    await pause(500)
    expect(alive(leader) && alive(child)).toBe(true)
    const log: string[] = []
    runner = startActionRunner({ env: { KHIPU_ACTIONS_CONFIG: reg.file }, mode: 'once', db, registry: reg, log: (l) => { log.push(l) }, killGraceMs: 300, watchdog: false })
    expect(await runner?.runPending(Date.now() + 10_000)).toBe(0)
    expect(await until(() => !alive(leader) && !alive(child), 3000)).toBe(true)
    expect(getRun(db, id)).toMatchObject({ status: 'interrupted', status_reason: 'daemon_restart', status_detail: ORPHAN_DETAIL.stopped })
    expect(log).toContain(`[actions] run ${id} left running by an earlier daemon: command stopped`)
    expect(log.join('\n')).not.toContain(path.join(dir, 'child.pid'))
  }, 30_000)

  it('a watchdog that cannot start (node binary gone) signals nothing and does not crash its process (review finding 1)', async () => {
    const probe = spawn(process.execPath, ['--import', 'tsx', BAD_WATCHDOG], { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    probe.stdout?.on('data', (c: Buffer) => { out += c.toString() })
    await exited(probe)
    expect({ code: probe.exitCode, signal: probe.signalCode, out: out.trim() }).toEqual({ code: 0, signal: null, out: 'alive null' })
  }, 20_000)
})
