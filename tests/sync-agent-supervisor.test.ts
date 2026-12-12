import { ChildProcess, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SYNC_AGENT_LIMITS, type SyncAgentLimits } from '../src/sync-agent/settings'
import {
  daemonCommand,
  GIVE_UP_MESSAGE,
  runSupervisor,
  type DaemonCommand,
  type SupervisorExit,
} from '../src/sync-agent/supervisor'

// Every test here starts real processes, each loading tsx.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

const SUPERVISOR = path.resolve(__dirname, '../src/sync-agent/supervisor.ts')
const fixture = (name: string): string => path.join(__dirname, 'fixtures', name)

let dir: string
let logPath: string
let rotatedLogPath: string
let outPath: string
let lines: string[]
let signals: EventEmitter
let running: Promise<SupervisorExit>[]
let entries: ChildProcess[]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-supervisor-'))
  logPath = path.join(dir, 'khipuchat-sync.log')
  rotatedLogPath = `${logPath}.1`
  outPath = path.join(dir, 'daemon.out')
  lines = []
  signals = new EventEmitter()
  running = []
  entries = []
})

afterEach(async () => {
  // Leave no process behind, whether or not the test passed.
  signals.emit('SIGTERM')
  const pids = [...startedPids(lines), ...startedPids(read(logPath).split('\n'))]
  for (const entry of entries) {
    if (entry.exitCode === null && entry.signalCode === null) {
      entry.kill('SIGKILL')
      await once(entry, 'exit')
    }
  }
  for (const pid of pids) {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL')
  }
  await Promise.allSettled(running)
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

function read(file: string): string {
  return fs.existsSync(file) && fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : ''
}

function startedPids(from: readonly string[]): number[] {
  return from.flatMap((line) => {
    const match = /started daemon pid (\d+)/.exec(line)
    return match ? [Number(match[1])] : []
  })
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const count = (text: string, line: string): number =>
  text.split('\n').filter((candidate) => candidate === line).length

const countStarting = (prefix: string): number => lines.filter((line) => line.startsWith(prefix)).length

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}\nlines: ${lines.join(' | ')}\nlog: ${read(logPath)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Runs a fixture with its output appended to `outPath`; `exec` keeps the pid. */
function fixtureCommand(name: string): DaemonCommand {
  return {
    file: '/bin/sh',
    args: ['-c', 'exec "$0" --import tsx "$1" >>"$2" 2>&1', process.execPath, fixture(name), outPath],
  }
}

function start(command: DaemonCommand, overrides: Partial<SyncAgentLimits> = {}): Promise<SupervisorExit> {
  const exit = runSupervisor({
    command,
    logPaths: { logPath, rotatedLogPath },
    limits: {
      ...SYNC_AGENT_LIMITS,
      startupWindowMs: 60_000,
      restartDelayMs: 10,
      logCheckIntervalMs: 600_000,
      ...overrides,
    },
    log: (line) => lines.push(line),
    signals,
  })
  running.push(exit)
  return exit
}

const listenerTotal = (): number =>
  ['SIGTERM', 'SIGINT', 'SIGHUP'].reduce((total, name) => total + signals.listenerCount(name), 0)

describe('daemonCommand', () => {
  it('runs the daemon script with the given Node and the tsx loader', () => {
    expect(daemonCommand('/opt/node/bin/node', '/srv/app/src/watch.ts')).toEqual({
      file: '/opt/node/bin/node',
      args: ['--import', 'tsx', '/srv/app/src/watch.ts'],
    })
  })
})

describe('GIVE_UP_MESSAGE', () => {
  it('names the limits and the way to recover', () => {
    expect(GIVE_UP_MESSAGE).toBe(
      'gave up after 5 consecutive startup failures (each run ended within 60 s). ' +
        'Fix the error shown above, then run: khipu setup-sync',
    )
  })
})

describe('runSupervisor restarts', () => {
  it('gives up after 5 runs that each end within the startup window', async () => {
    const exit = await start(fixtureCommand('exit-nonzero.ts'))

    expect(exit).toEqual({ kind: 'gave-up', failures: 5 })
    expect(new Set(startedPids(lines)).size).toBe(5)
    expect(lines.filter((line) => /^daemon exited code 42 signal null after \d+ s$/.test(line))).toHaveLength(5)
    expect(lines.filter((line) => line === 'restarting in 0.01 s')).toHaveLength(4)
    expect(lines.at(-1)).toBe(GIVE_UP_MESSAGE)
    expect(listenerTotal()).toBe(0)
  })

  it('restarts after a long run and counts startup failures from zero again', async () => {
    const startupWindowMs = 4000
    const exit = start(fixtureCommand('run-forever.ts'), { startupWindowMs, maxConsecutiveStartupFailures: 2 })
    const ready = async (run: number): Promise<number> => {
      await waitFor(() => count(read(outPath), 'ready') === run, `run ${run} to be ready`)
      return startedPids(lines)[run - 1]
    }

    process.kill(await ready(1), 'SIGKILL') // short run: one failure
    const second = await ready(2)
    await sleep(startupWindowMs + 200)
    process.kill(second, 'SIGKILL') // long run: count back to zero
    process.kill(await ready(3), 'SIGKILL') // short run: would be the second failure without the reset
    const fourth = await ready(4)

    expect(lines).not.toContain(GIVE_UP_MESSAGE)
    signals.emit('SIGTERM')
    expect(await exit).toEqual({ kind: 'stopped' })
    expect(startedPids(lines)).toHaveLength(4)
    expect(isAlive(fourth)).toBe(false)
  })

  it.each([
    ['the program does not exist', '/nonexistent/khipu-test/node'],
    ['spawn throws', ''],
  ])('counts a launch that fails because %s once per attempt', async (_case, file) => {
    const exit = await start({ file, args: [] })

    expect(exit).toEqual({ kind: 'gave-up', failures: 5 })
    expect(countStarting('cannot start daemon: ')).toBe(5)
    expect(countStarting('restarting in ')).toBe(4)
    expect(countStarting('started daemon')).toBe(0)
    expect(lines.at(-1)).toBe(GIVE_UP_MESSAGE)
    expect(listenerTotal()).toBe(0)
  })
})

describe('runSupervisor stop', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'])('stops the daemon on %s without restarting it', async (name) => {
    const exit = start(fixtureCommand('exit-on-sigterm.ts'))
    await waitFor(() => count(read(outPath), 'ready') === 1, 'the daemon to be ready')

    signals.emit(name)

    expect(await exit).toEqual({ kind: 'stopped' })
    expect(lines).toContain('stop requested')
    // Exit code 7 is the fixture's own SIGTERM handler.
    expect(lines.some((line) => line.startsWith('daemon exited code 7 '))).toBe(true)
    expect(lines.at(-1)).toBe('stopped')
    expect(startedPids(lines)).toHaveLength(1)
    expect(countStarting('restarting')).toBe(0)
    expect(listenerTotal()).toBe(0)
  })

  it('forwards one stop and waits for a slow drain', async () => {
    const kill = vi.spyOn(ChildProcess.prototype, 'kill')
    let resolved = false
    const exit = start(fixtureCommand('slow-drain.ts'))
    void exit.then(() => {
      resolved = true
    })
    await waitFor(() => count(read(outPath), 'ready') === 1, 'the daemon to be ready')

    signals.emit('SIGTERM')
    await waitFor(() => count(read(outPath), 'sigterm') === 1, 'the stop to reach the daemon')
    signals.emit('SIGTERM')
    signals.emit('SIGINT')
    signals.emit('SIGHUP')
    expect(resolved).toBe(false)
    expect(isAlive(startedPids(lines)[0])).toBe(true)

    expect(await exit).toEqual({ kind: 'stopped' })
    expect(kill.mock.calls).toEqual([['SIGTERM']])
    expect(count(read(outPath), 'sigterm')).toBe(1)
    expect(count(read(outPath), 'drained')).toBe(1)
    expect(lines.some((line) => line.startsWith('daemon exited code 0 '))).toBe(true)
    expect(lines.filter((line) => line === 'stop requested')).toHaveLength(1)
  })

  it('cancels a pending restart and stops at once', async () => {
    const exit = start(fixtureCommand('exit-nonzero.ts'), { restartDelayMs: 600_000 })
    await waitFor(() => lines.includes('restarting in 600 s'), 'the restart to be scheduled')

    signals.emit('SIGTERM')

    expect(await exit).toEqual({ kind: 'stopped' })
    expect(startedPids(lines)).toHaveLength(1)
    expect(lines.slice(-2)).toEqual(['stop requested', 'stopped'])
    expect(listenerTotal()).toBe(0)
  })
})

describe('runSupervisor log size', () => {
  const oldLines = Array.from({ length: 50 }, (_unused, i) => `old line ${i}`).join('\n') + '\n'

  /** Appends one large block to the Sync log, then fails. */
  const noisyFailure = (): DaemonCommand => ({
    file: '/bin/sh',
    args: ['-c', 'printf "%0200d\\nrun ended\\n" 0 >>"$0"; exit 1', logPath],
  })

  it('rotates at start and again before giving up, without a timer tick', async () => {
    fs.writeFileSync(logPath, oldLines)
    let rotatedAtStart = ''
    const exit = start(noisyFailure(), { logActiveLimitBytes: 100 })
    rotatedAtStart = read(rotatedLogPath)

    expect(await exit).toMatchObject({ kind: 'gave-up' })
    expect(rotatedAtStart.endsWith('old line 49\n')).toBe(true)
    expect(read(rotatedLogPath).endsWith('run ended\n')).toBe(true)
    expect(read(logPath)).toBe('')
  })

  it('rotates before ending a stopped run', async () => {
    const exit = start(fixtureCommand('run-forever.ts'), { logActiveLimitBytes: 100 })
    await waitFor(() => count(read(outPath), 'ready') === 1, 'the daemon to be ready')
    fs.writeFileSync(logPath, oldLines)

    signals.emit('SIGTERM')
    await exit

    expect(read(logPath)).toBe('')
    expect(read(rotatedLogPath).endsWith('old line 49\n')).toBe(true)
  })

  it('rotates on the interval while the daemon runs', async () => {
    const exit = start(fixtureCommand('run-forever.ts'), { logActiveLimitBytes: 100, logCheckIntervalMs: 50 })
    await waitFor(() => count(read(outPath), 'ready') === 1, 'the daemon to be ready')
    fs.writeFileSync(logPath, oldLines)

    await waitFor(() => read(rotatedLogPath).endsWith('old line 49\n'), 'the log to be rotated')
    expect(read(logPath)).toBe('')

    signals.emit('SIGTERM')
    await exit
  })

  it('logs a failed rotation and carries on', async () => {
    fs.writeFileSync(logPath, oldLines)
    fs.mkdirSync(path.join(rotatedLogPath, 'occupied'), { recursive: true })

    const exit = await start(fixtureCommand('exit-nonzero.ts'), {
      logActiveLimitBytes: 100,
      maxConsecutiveStartupFailures: 1,
    })

    expect(exit).toEqual({ kind: 'gave-up', failures: 1 })
    expect(countStarting('log rotation failed: ')).toBe(2)
    expect(read(logPath)).toBe(oldLines)
  })
})

describe('supervisor executable', () => {
  /** Starts the entry as launchd does: both output streams appended to the Sync log. */
  function runEntry(daemonScript: string, nodeArgs: readonly string[] = []): ChildProcess {
    const fd = fs.openSync(logPath, 'a')
    try {
      const entry = spawn(
        process.execPath,
        ['--import', 'tsx', ...nodeArgs, SUPERVISOR, logPath, daemonScript],
        { stdio: ['ignore', fd, fd] },
      )
      entries.push(entry)
      return entry
    } finally {
      fs.closeSync(fd)
    }
  }

  const exitOf = async (entry: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> =>
    entry.exitCode === null && entry.signalCode === null
      ? ((await once(entry, 'exit')) as [number | null, NodeJS.Signals | null])
      : [entry.exitCode, entry.signalCode]

  const stamped = (message: string): RegExp =>
    new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z \\[sync-agent\\] ${message}$`, 'm')

  it('exits 0 after a stop, forwarding it once and sharing the log', async () => {
    const entry = runEntry(fixture('slow-drain.ts'))
    await waitFor(() => count(read(logPath), 'ready') === 1, 'the daemon to be ready')
    const [daemonPid] = startedPids(read(logPath).split('\n'))

    entry.kill('SIGTERM')
    await waitFor(() => count(read(logPath), 'sigterm') === 1, 'the stop to reach the daemon')
    entry.kill('SIGTERM')
    entry.kill('SIGHUP')

    expect(await exitOf(entry)).toEqual([0, null])
    expect(isAlive(daemonPid)).toBe(false)
    expect(count(read(logPath), 'sigterm')).toBe(1)
    expect(count(read(logPath), 'drained')).toBe(1)
    expect(read(logPath)).toMatch(stamped('started daemon pid \\d+'))
    expect(read(logPath)).toMatch(stamped('stop requested'))
    expect(read(logPath)).toMatch(stamped('stopped'))
  })

  it('exits 0 when stopped while waiting to restart', async () => {
    const entry = runEntry(fixture('exit-nonzero.ts'))
    await waitFor(() => read(logPath).includes('restarting in 10 s'), 'the restart to be scheduled')

    entry.kill('SIGTERM')

    expect(await exitOf(entry)).toEqual([0, null])
    expect(startedPids(read(logPath).split('\n'))).toHaveLength(1)
  })

  it('exits 0 after giving up, with both daemon streams in the log', async () => {
    const daemonScript = path.join(dir, 'broken-daemon.js')
    fs.writeFileSync(daemonScript, "console.log('daemon out')\nconsole.error('daemon err')\nprocess.exit(1)\n")
    // Shortens only the 10 s restart delay inside the supervisor process.
    const preload = path.join(dir, 'short-restart-delay.mjs')
    fs.writeFileSync(
      preload,
      'const real = globalThis.setTimeout\n' +
        'globalThis.setTimeout = (fn, ms, ...rest) => ' +
        `real(fn, ms === ${SYNC_AGENT_LIMITS.restartDelayMs} ? 10 : ms, ...rest)\n`,
    )

    const entry = runEntry(daemonScript, ['--import', pathToFileURL(preload).href])

    expect(await exitOf(entry)).toEqual([0, null])
    const log = read(logPath)
    expect(count(log, 'daemon out')).toBe(5)
    expect(count(log, 'daemon err')).toBe(5)
    expect(log.trimEnd().endsWith(`[sync-agent] ${GIVE_UP_MESSAGE}`)).toBe(true)
  })
})
