// Installer flow against a temporary home and a fake launchctl. Nothing here
// reaches the real service manager or the real ~/Library.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createInstallDeps,
  formatOutcome,
  installSyncAgent,
  replaceAgent,
  runSetupSync,
  writeFileAtomic,
  type InstallDeps,
  type InstallOutcome,
} from '../src/setup-sync'
import { createLaunchctlClient, type CommandResult, type CommandRunner } from '../src/sync-agent/launchctl'
import { archiveOversizedLog } from '../src/sync-agent/log-files'
import { buildPathEnv, buildSyncAgentPlist } from '../src/sync-agent/plist'
import {
  SYNC_AGENT_LABEL,
  SYNC_AGENT_LIMITS,
  resolveSyncAgentPaths,
  type SyncAgentPaths,
} from '../src/sync-agent/settings'

const limits = { ...SYNC_AGENT_LIMITS, logTotalLimitBytes: 1_000 }
const NOW = new Date(2026, 11, 4, 10, 20, 30)
const OVERSIZED_LOG = 'ERR_MODULE_NOT_FOUND\n'.repeat(100)

let root: string
let paths: SyncAgentPaths

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-setup-sync-'))
  paths = resolveSyncAgentPaths({
    projectRoot: path.join(root, 'project'),
    homeDir: path.join(root, 'home'),
    nodePath: path.join(root, 'node', 'bin', 'node'),
  })
  for (const file of [paths.nodePath, paths.supervisorScript, paths.daemonScript]) writeFile(file, '')
  fs.mkdirSync(paths.tsxPackageDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** The definition the previous installer wrote: it runs the removed src/sync.ts. */
function oldPlist(): string {
  const args = [
    paths.nodePath,
    paths.tsxPackageDir,
    path.join(paths.projectRoot, 'src', 'sync.ts'),
  ]
  return `<plist version="1.0"><dict>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${arg}</string>`).join('\n')}
  </array>
</dict></plist>
`
}

function currentPlist(): string {
  return buildSyncAgentPlist({
    label: SYNC_AGENT_LABEL,
    paths,
    pathEnv: buildPathEnv(paths.nodePath),
    exitTimeoutSeconds: limits.exitTimeoutSeconds,
  })
}

const SUPERVISOR_PID = 700
const DAEMON_PID = 801
const POLLING_LINE = '[slack/default] polling every 60000ms\n'

interface ServiceOptions {
  readonly loaded?: boolean
  /** The old job stays loaded after bootout. */
  readonly stuck?: boolean
  readonly results?: Partial<Record<'bootout' | 'enable' | 'bootstrap', CommandResult>>
  /** What the started agent writes to the Sync log as soon as it is registered. */
  readonly onBootstrap?: () => void
  /** The daemon seen by each process listing; the last one repeats. */
  readonly daemonPids?: readonly (number | null)[]
}

const OK: CommandResult = { status: 0, stdout: '', stderr: '' }

/** A command runner standing in for launchctl and ps. */
function fakeRunner(events: string[], options: ServiceOptions = {}): CommandRunner {
  let loaded = options.loaded ?? false
  let listings = 0
  const daemonPids = options.daemonPids ?? [DAEMON_PID]
  return (file, args) => {
    if (file === '/bin/ps') {
      events.push('ps')
      const pid = daemonPids[Math.min(listings++, daemonPids.length - 1)]
      const line = `${pid} ${SUPERVISOR_PID} ${paths.nodePath} --import tsx ${paths.daemonScript}\n`
      return { ...OK, stdout: pid === null ? '' : line }
    }
    const command = args[0] as 'print' | 'bootout' | 'enable' | 'bootstrap'
    events.push(command)
    if (command === 'print') {
      return loaded ? { ...OK, stdout: `\tpid = ${SUPERVISOR_PID}\n` } : { ...OK, status: 113 }
    }
    if (command === 'bootout' && !options.stuck) loaded = false
    const result = options.results?.[command] ?? OK
    if (command === 'bootstrap' && result.status === 0) {
      loaded = true
      options.onBootstrap?.()
    }
    return result
  }
}

/** The real launchctl client over the fake command runner. */
function fakeService(events: string[], options: ServiceOptions = {}) {
  return createLaunchctlClient({ uid: 501, label: SYNC_AGENT_LABEL, run: fakeRunner(events, options) })
}

/** The real dependencies, over the temporary home and a fake command runner. */
function realDeps(run: CommandRunner): InstallDeps {
  return createInstallDeps({
    projectRoot: paths.projectRoot,
    homeDir: path.join(root, 'home'),
    nodePath: paths.nodePath,
    uid: 501,
    run,
  })
}

function appendLog(text: string): void {
  fs.mkdirSync(path.dirname(paths.logPath), { recursive: true })
  fs.appendFileSync(paths.logPath, text)
}

function setup(service: ServiceOptions = {}, overrides: Partial<InstallDeps> = {}) {
  const events: string[] = []
  const sleeps: number[] = []
  const deps: InstallDeps = {
    paths,
    limits,
    facts: () => ({
      platform: 'darwin',
      nodeVersion: '24.15.0',
      exists: (file) => fs.existsSync(file),
      logSizeBytes: fs.statSync(paths.logPath, { throwIfNoEntry: false })?.size ?? null,
      freeBytesInLogDir: null,
    }),
    launchctl: fakeService(events, service),
    readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    logSize: realDeps(() => OK).logSize,
    readLogFrom: realDeps(() => OK).readLogFrom,
    writeFileAtomic: (file, content, mode) => {
      events.push('write-plist')
      writeFileAtomic(file, content, mode)
    },
    ensureDir: (dir) => {
      fs.mkdirSync(dir, { recursive: true })
    },
    archiveLog: async (logPath, totalLimitBytes, now) => {
      events.push('archive')
      return archiveOversizedLog(logPath, totalLimitBytes, now)
    },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    now: () => NOW,
    ...overrides,
  }
  return { deps, events, sleeps }
}

/** The calls that change something, without the read-only job lookups. */
function changes(events: readonly string[]): string[] {
  return events.filter((event) => event !== 'print' && event !== 'ps')
}

describe('refusal', () => {
  it('reports every problem and changes nothing', async () => {
    writeFile(paths.plistPath, oldPlist())
    writeFile(paths.logPath, OVERSIZED_LOG)
    fs.rmSync(paths.daemonScript)
    const { deps, events } = setup({ loaded: true })
    const facts = deps.facts
    const refusing = { ...deps, facts: () => ({ ...facts(), nodeVersion: '22.1.0' }) }

    const outcome = await installSyncAgent(refusing)

    expect(outcome).toEqual({
      kind: 'refused',
      problems: [
        { kind: 'wrong-node', found: '22.1.0', required: '24' },
        { kind: 'missing-file', role: 'daemon-script', path: paths.daemonScript },
      ],
    })
    expect(events).toEqual([])
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(oldPlist())
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe(OVERSIZED_LOG)
    expect(fs.readdirSync(path.dirname(paths.logPath))).toEqual([path.basename(paths.logPath)])
    expect(fs.readdirSync(path.dirname(paths.plistPath))).toEqual([path.basename(paths.plistPath)])
  })

  it('creates no directory when refusing on another operating system', async () => {
    const { deps, events } = setup()
    const facts = deps.facts

    const outcome = await installSyncAgent({ ...deps, facts: () => ({ ...facts(), platform: 'linux' }) })

    expect(outcome.kind).toBe('refused')
    expect(events).toEqual([])
    expect(fs.existsSync(path.join(root, 'home'))).toBe(false)
  })
})

describe('replacing the agent', () => {
  it('unloads, waits, writes and registers in that order over the broken agent', async () => {
    writeFile(paths.plistPath, oldPlist())
    const { deps, events } = setup({ loaded: true })

    const result = await replaceAgent(deps)

    expect(events).toEqual(['print', 'bootout', 'print', 'archive', 'write-plist', 'enable', 'bootstrap'])
    expect(result).toEqual({
      kind: 'registered',
      brokenTargets: [path.join(paths.projectRoot, 'src', 'sync.ts')],
      archivedLogPath: null,
      logOffset: 0,
    })
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(currentPlist())
    expect(fs.statSync(paths.plistPath).mode & 0o777).toBe(0o644)
    expect(fs.readdirSync(path.dirname(paths.plistPath))).toEqual([path.basename(paths.plistPath)])
  })

  it('installs on a clean home without unloading anything, creating both directories', async () => {
    const { deps, events } = setup()

    const result = await replaceAgent(deps)

    expect(changes(events)).toEqual(['archive', 'write-plist', 'enable', 'bootstrap'])
    expect(result).toMatchObject({ kind: 'registered', brokenTargets: [] })
    expect(fs.existsSync(paths.plistPath)).toBe(true)
    expect(fs.existsSync(path.dirname(paths.logPath))).toBe(true)
  })

  it('does not call a healthy agent broken when its log is absent', async () => {
    writeFile(paths.plistPath, currentPlist())
    const { deps } = setup({ loaded: true })

    expect(await replaceAgent(deps)).toMatchObject({ kind: 'registered', brokenTargets: [] })
  })

  it('records the log size just before registering', async () => {
    writeFile(paths.logPath, 'earlier run\n')
    const { deps } = setup()

    expect(await replaceAgent(deps)).toMatchObject({ logOffset: 12, archivedLogPath: null })
  })

  it('archives an oversized log after the unload and before registering', async () => {
    writeFile(paths.logPath, OVERSIZED_LOG)
    const { deps, events } = setup({ loaded: true })

    const result = await replaceAgent(deps)

    const archivePath = `${paths.logPath}.20261204-102030.gz`
    expect(result).toMatchObject({ kind: 'registered', archivedLogPath: archivePath, logOffset: 0 })
    expect(gunzipSync(fs.readFileSync(archivePath)).toString()).toBe(OVERSIZED_LOG)
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe('')
    expect(changes(events)).toEqual(['bootout', 'archive', 'write-plist', 'enable', 'bootstrap'])
  })

  it('goes on when bootout reports a failure but the job is gone', async () => {
    const { deps } = setup({
      loaded: true,
      results: { bootout: { status: -1, stdout: '', stderr: 'spawnSync /bin/launchctl ETIMEDOUT' } },
    })

    expect((await replaceAgent(deps)).kind).toBe('registered')
  })
})

describe('failing stages', () => {
  beforeEach(() => {
    writeFile(paths.plistPath, oldPlist())
    writeFile(paths.logPath, OVERSIZED_LOG)
  })

  function expectNothingReplaced(): void {
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(oldPlist())
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe(OVERSIZED_LOG)
  }

  it('stops at stop-old-agent when the old job stays loaded', async () => {
    const { deps, events, sleeps } = setup({ loaded: true, stuck: true })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({
      kind: 'failed',
      stage: 'stop-old-agent',
      logPath: paths.logPath,
      logTail: [],
    })
    expect(changes(events)).toEqual(['bootout'])
    expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(limits.unloadWaitTimeoutMs)
    expectNothingReplaced()
  })

  it('stops at archive-log with the whole archive error and does not register', async () => {
    const error = `unexpected end of file; the log may have lost content, so the archive (possibly incomplete) was kept at ${paths.logPath}.20261204-102030.gz`
    const { deps, events } = setup(
      { loaded: true },
      { archiveLog: async () => ({ kind: 'failed', error }) },
    )

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'archive-log' })
    expect(outcome.kind === 'failed' && outcome.message).toContain(error)
    expect(changes(events)).toEqual(['bootout'])
    expectNothingReplaced()
  })

  it('turns an error thrown while archiving into a failure at archive-log', async () => {
    const { deps, events } = setup({}, { archiveLog: vi.fn().mockRejectedValue(new Error('EIO: read')) })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'archive-log', message: 'EIO: read' })
    expect(changes(events)).toEqual([])
  })

  it('turns an error writing the definition into a failure at write-plist', async () => {
    const message = `EACCES: permission denied, open '${paths.plistPath}'`
    const { deps, events } = setup(
      {},
      {
        writeFileAtomic: () => {
          throw new Error(message)
        },
      },
    )

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'write-plist', message })
    expect(changes(events)).toEqual(['archive'])
  })

  it('stops at register with launchctl stderr when bootstrap fails', async () => {
    const { deps } = setup({
      results: { bootstrap: { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error\n' } },
    })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'register', logPath: paths.logPath })
    expect(outcome.kind === 'failed' && outcome.message).toContain('Bootstrap failed: 5: Input/output error')
  })

  it('does not bootstrap when enable fails', async () => {
    const { deps, events } = setup({
      results: { enable: { status: 1, stdout: '', stderr: 'Operation not permitted' } },
    })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'register' })
    expect(outcome.kind === 'failed' && outcome.message).toContain('Operation not permitted')
    expect(events).not.toContain('bootstrap')
  })

  it('turns an error reading the log size into a failure at register', async () => {
    const { deps, events } = setup(
      {},
      {
        logSize: () => {
          throw new Error('EPERM: stat')
        },
      },
    )

    expect(await installSyncAgent(deps)).toMatchObject({ kind: 'failed', stage: 'register' })
    expect(events).not.toContain('bootstrap')
  })

  it('turns an unreadable existing definition into a failure before anything changes', async () => {
    const { deps, events } = setup(
      { loaded: true },
      {
        readFile: () => {
          throw new Error('EACCES: read')
        },
      },
    )

    expect(await installSyncAgent(deps)).toMatchObject({ kind: 'failed', stage: 'stop-old-agent' })
    expect(events).toEqual([])
    expectNothingReplaced()
  })
})

function failedPostCheck(outcome: InstallOutcome) {
  expect(outcome).toMatchObject({ kind: 'failed', stage: 'post-check', logPath: paths.logPath })
  expect(formatOutcome(outcome, paths).exitCode).toBe(1)
  return outcome as Extract<InstallOutcome, { kind: 'failed' }>
}

function total(sleeps: readonly number[]): number {
  return sleeps.reduce((sum, ms) => sum + ms, 0)
}

describe('verifying the started daemon', () => {
  it('reports installed when the same daemon is still running 5 s after its readiness line', async () => {
    const { deps, events, sleeps } = setup({ onBootstrap: () => appendLog(POLLING_LINE) })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toEqual({
      kind: 'installed',
      report: {
        nodePath: paths.nodePath,
        nodeVersion: '24.15.0',
        daemonScript: paths.daemonScript,
        logPath: paths.logPath,
        plistPath: paths.plistPath,
        daemonPid: DAEMON_PID,
        replacedBrokenAgent: false,
        brokenTargets: [],
        archivedLogPath: null,
      },
    })
    expect(sleeps).toEqual([limits.installCheckDelayMs])
    expect(events.filter((event) => event === 'ps')).toHaveLength(2)

    const { lines, exitCode } = formatOutcome(outcome, paths)
    const text = lines.join('\n')
    expect(exitCode).toBe(0)
    for (const expected of [
      paths.nodePath,
      '24.15.0',
      paths.daemonScript,
      paths.plistPath,
      `tail -f ${paths.logPath}`,
    ]) {
      expect(text).toContain(expected)
    }
    expect(text).not.toContain('broken')
    expect(text).not.toContain('archive')
  })

  it('reports the replaced broken agent and the log archive', async () => {
    writeFile(paths.plistPath, oldPlist())
    writeFile(paths.logPath, OVERSIZED_LOG)
    const { deps } = setup({ loaded: true, onBootstrap: () => appendLog(POLLING_LINE) })
    const missing = path.join(paths.projectRoot, 'src', 'sync.ts')
    const archivePath = `${paths.logPath}.20261204-102030.gz`

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({
      kind: 'installed',
      report: { replacedBrokenAgent: true, brokenTargets: [missing], archivedLogPath: archivePath },
    })
    const { lines } = formatOutcome(outcome, paths)
    expect(lines).toContain(`Found a broken sync agent (missing: ${missing}); it was replaced.`)
    expect(lines.join('\n')).toContain(archivePath)
  })

  it('waits for a readiness line that arrives later, including from a daemon with no adapters', async () => {
    const { deps, sleeps } = setup()
    const sleep = async (ms: number): Promise<void> => {
      sleeps.push(ms)
      if (sleeps.length === 3) appendLog('Watch daemon started with no active adapters.\n')
    }

    const outcome = await installSyncAgent({ ...deps, sleep })

    expect(outcome.kind).toBe('installed')
    expect(sleeps).toEqual([500, 500, 500, limits.installCheckDelayMs])
  })

  it('records the log size before registering, so a readiness line written at once is seen', async () => {
    writeFile(paths.logPath, 'earlier run\n')
    const first = setup({ onBootstrap: () => appendLog(POLLING_LINE) })

    expect(await replaceAgent(first.deps)).toMatchObject({ logOffset: 12 })

    writeFile(paths.logPath, 'earlier run\n')
    const second = setup({ onBootstrap: () => appendLog(POLLING_LINE) })

    expect((await installSyncAgent(second.deps)).kind).toBe('installed')
    expect(second.sleeps).toEqual([limits.installCheckDelayMs])
  })

  it('reads from the start when the supervisor rotated the log at startup', async () => {
    writeFile(paths.logPath, 'x'.repeat(500))
    const { deps } = setup({ onBootstrap: () => fs.writeFileSync(paths.logPath, POLLING_LINE) })

    expect((await installSyncAgent(deps)).kind).toBe('installed')
  })

  it('ignores a readiness line from an earlier run and fails at the timeout', async () => {
    writeFile(paths.logPath, POLLING_LINE)
    const { deps, events, sleeps } = setup()

    const failed = failedPostCheck(await installSyncAgent(deps))

    expect(failed.message).toContain('60 s')
    expect(failed.logTail).toEqual([POLLING_LINE.trimEnd()])
    expect(total(sleeps)).toBe(limits.readyTimeoutMs)
    expect(events).not.toContain('ps')
  })

  it.each([
    '2026-12-04T10:20:31.000Z [sync-agent] daemon exited code 1 signal null after 0 s',
    '2026-12-04T10:20:31.000Z [sync-agent] cannot start daemon: spawn node ENOENT',
    '2026-12-04T10:20:31Z [sync-agent] cannot start: /gone/node is missing. Fix it, then run: khipu setup-sync',
  ])('fails at once on the supervisor line "%s"', async (line) => {
    const { deps, events, sleeps } = setup({ onBootstrap: () => appendLog(`${line}\n${POLLING_LINE}`) })

    const failed = failedPostCheck(await installSyncAgent(deps))

    expect(failed.message).toContain(line)
    expect(failed.logTail).toContain(line)
    expect(sleeps).toEqual([])
    expect(events).not.toContain('ps')
  })

  it.each([
    ['no daemon is running after the readiness line', [null], 'not running'],
    ['the daemon is gone 5 s later', [DAEMON_PID, null], 'stopped'],
    ['the daemon process changed 5 s later', [DAEMON_PID, 802], '802'],
  ])('fails when %s', async (_name, daemonPids, expected) => {
    const { deps } = setup({ daemonPids, onBootstrap: () => appendLog(POLLING_LINE) })

    const failed = failedPostCheck(await installSyncAgent(deps))

    expect(failed.message).toContain(expected)
    expect(failed.logTail).toEqual([POLLING_LINE.trimEnd()])
  })

  it('fails when the job is no longer loaded', async () => {
    const { deps } = setup({ onBootstrap: () => appendLog(POLLING_LINE) })
    const launchctl = { ...deps.launchctl, getJob: () => null }

    expect(failedPostCheck(await installSyncAgent({ ...deps, launchctl })).message).toContain('not running')
  })

  it('carries the last 20 lines without reading a large log from the start', async () => {
    writeFile(paths.logPath, 'old line\n'.repeat(20_000))
    const written = Array.from({ length: 30 }, (_, index) => `new line ${index}`)
    const { deps } = setup(
      { onBootstrap: () => appendLog(`${written.join('\n')}\n`) },
      { limits: { ...limits, logTotalLimitBytes: 1_000_000 } },
    )
    const offsets: number[] = []
    const readLogFrom = (offset: number): string => {
      offsets.push(offset)
      return deps.readLogFrom(offset)
    }

    const failed = failedPostCheck(await installSyncAgent({ ...deps, readLogFrom }))

    expect(failed.logTail).toEqual(written.slice(10))
    expect(Math.min(...offsets)).toBeGreaterThan(0)
    const text = formatOutcome(failed, paths).lines.join('\n')
    expect(text).toContain('post-check')
    expect(text).toContain(paths.logPath)
    expect(text).toContain(paths.rotatedLogPath)
    expect(text).toContain('new line 29')
  })

  it('turns an error while checking into a failure at post-check', async () => {
    const readLogFrom = (): string => {
      throw new Error('EIO: read')
    }
    const { deps } = setup({}, { readLogFrom })

    const failed = failedPostCheck(await installSyncAgent(deps))

    expect(failed.message).toBe('EIO: read')
    expect(failed.logTail).toEqual([])
  })
})

describe('formatOutcome', () => {
  it('lists every refusal reason and says nothing was changed', () => {
    const { lines, exitCode } = formatOutcome(
      {
        kind: 'refused',
        problems: [
          { kind: 'wrong-node', found: '22.1.0', required: '24' },
          { kind: 'missing-file', role: 'daemon-script', path: paths.daemonScript },
        ],
      },
      paths,
    )

    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('Node 24 is required (found: 22.1.0)')
    expect(lines.join('\n')).toContain(`Missing daemon script: ${paths.daemonScript}`)
    expect(lines.at(-1)).toBe('Nothing was changed.')
  })

  it('shows the whole archive error and what happened to the old agent', () => {
    const message = `Could not archive the Sync log: the archive was kept at ${paths.logPath}.gz`

    const { lines, exitCode } = formatOutcome(
      { kind: 'failed', stage: 'archive-log', message, logPath: paths.logPath, logTail: [] },
      paths,
    )

    const text = lines.join('\n')
    expect(exitCode).toBe(1)
    expect(text).toContain('archive-log')
    expect(text).toContain(message)
    expect(text).toContain('next login')
    expect(text).toContain(`Sync log: ${paths.logPath}`)
    expect(text).not.toContain('Nothing was changed.')
  })
})

describe('real system dependencies', () => {
  it('reports an absent log as null for preflight and 0 for its size, without throwing', () => {
    const deps = realDeps(() => OK)

    expect(deps.facts()).toMatchObject({
      platform: process.platform,
      nodeVersion: process.versions.node,
      logSizeBytes: null,
      freeBytesInLogDir: null,
    })
    expect(deps.logSize()).toBe(0)
    expect(deps.readLogFrom(10)).toBe('')
    expect(deps.readFile(deps.paths.plistPath)).toBeNull()
    expect(deps.paths).toEqual(paths)
    expect(deps.limits).toEqual(SYNC_AGENT_LIMITS)
  })

  it('reads the log size, free space and new log text', () => {
    writeFile(paths.logPath, 'first\nsecond\n')
    const deps = realDeps(() => OK)

    expect(deps.facts().logSizeBytes).toBe(13)
    expect(deps.facts().freeBytesInLogDir).toBeGreaterThan(0)
    expect(deps.logSize()).toBe(13)
    expect(deps.readLogFrom(6)).toBe('second\n')
    expect(deps.readLogFrom(13)).toBe('')
    expect(deps.readLogFrom(14)).toBe('first\nsecond\n')
    expect(deps.readFile(paths.logPath)).toBe('first\nsecond\n')
  })

  it('installs through the real wiring with only the commands faked', async () => {
    const calls: string[] = []
    const run = fakeRunner([], { onBootstrap: () => appendLog(POLLING_LINE) })
    const deps = realDeps((file, args) => {
      calls.push([file, ...args].join(' '))
      return run(file, args)
    })
    const facts = deps.facts
    const output = { log: vi.fn(), error: vi.fn() }

    const exitCode = await runSetupSync(
      () => ({
        ...deps,
        facts: () => ({ ...facts(), platform: 'darwin', nodeVersion: '24.15.0' }),
        limits: { ...deps.limits, installCheckDelayMs: 1 },
      }),
      output,
    )

    expect(exitCode).toBe(0)
    expect(output.error).not.toHaveBeenCalled()
    expect(output.log.mock.calls.flat().join('\n')).toContain(`tail -f ${paths.logPath}`)
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(currentPlist())
    expect(calls).toContain(`/bin/launchctl bootstrap gui/501 ${paths.plistPath}`)
  })

  it('prints a refusal to the error stream and exits 1', async () => {
    const { deps } = setup()
    const facts = deps.facts
    const output = { log: vi.fn(), error: vi.fn() }

    const exitCode = await runSetupSync(
      () => ({ ...deps, facts: () => ({ ...facts(), platform: 'linux' }) }),
      output,
    )

    expect(exitCode).toBe(1)
    expect(output.log).not.toHaveBeenCalled()
    expect(output.error).toHaveBeenLastCalledWith('Nothing was changed.')
  })

  it('exits 1 with the reason when anything rejects', async () => {
    const output = { log: vi.fn(), error: vi.fn() }

    const exitCode = await runSetupSync(() => {
      throw new Error('no home directory')
    }, output)

    expect(exitCode).toBe(1)
    expect(output.error.mock.calls.flat().join('\n')).toContain('no home directory')
  })
})

describe('writeFileAtomic', () => {
  it('replaces the file with the requested mode whatever the umask', () => {
    const target = path.join(root, 'agent.plist')
    fs.writeFileSync(target, 'old', { mode: 0o600 })
    const previous = process.umask(0o077)
    try {
      writeFileAtomic(target, 'new', 0o644)
    } finally {
      process.umask(previous)
    }

    expect(fs.readFileSync(target, 'utf8')).toBe('new')
    expect(fs.statSync(target).mode & 0o777).toBe(0o644)
  })

  it('leaves no temporary file when the rename fails', () => {
    const dir = path.join(root, 'out')
    const target = path.join(dir, 'agent.plist')
    fs.mkdirSync(path.join(target, 'occupied'), { recursive: true })

    expect(() => writeFileAtomic(target, 'new', 0o644)).toThrow()
    expect(fs.readdirSync(dir)).toEqual(['agent.plist'])
  })
})

describe('readiness markers and the daemon output (5.8)', () => {
  const source = (file: string): string => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8')

  it('matches the two texts the daemon prints', () => {
    const declared = /const READY_MARKERS = \[(.*)\]/.exec(source('setup-sync.ts'))?.[1] ?? ''
    const markers = [...declared.matchAll(/'([^']*)'/g)].map((match) => match[1])
    const printed = [...source('watch.ts').matchAll(/console\.log\((['`])(.*?)\1\)/g)].map((match) => match[2])

    expect(markers).toEqual(['polling every ', 'Watch daemon started with no active adapters.'])
    expect(printed).toContain('[${adapter.platform}/${adapter.account}] polling every ${intervalMs}ms')
    expect(printed).toContain('Watch daemon started with no active adapters.')
  })
})
