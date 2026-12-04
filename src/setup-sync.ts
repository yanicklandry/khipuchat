// Installs or repairs the macOS background sync agent (`khipu setup-sync`).
// Every side effect is injected, so the flow runs against a temporary home.
// Importing this module does nothing; only running it touches the system.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLaunchctlClient, runCommand, type CommandRunner, type LaunchctlClient } from './sync-agent/launchctl'
import { archiveOversizedLog, type ArchiveResult } from './sync-agent/log-files'
import { buildPathEnv, buildSyncAgentPlist, findMissingTargets, readProgramArguments } from './sync-agent/plist'
import { checkPreflight, describeProblem, type PreflightFacts, type PreflightProblem } from './sync-agent/preflight'
import {
  SYNC_AGENT_LABEL,
  SYNC_AGENT_LIMITS,
  resolveSyncAgentPaths,
  type SyncAgentLimits,
  type SyncAgentPaths,
} from './sync-agent/settings'

/** launchd rejects a definition that is group or world writable. */
const PLIST_MODE = 0o644

/** The lines src/watch.ts writes once it is polling, or has nothing to poll. */
const READY_MARKERS = ['polling every ', 'Watch daemon started with no active adapters.']
/** The supervisor's and the shell guard's lines for a daemon that did not stay up. */
const FAILURE_MARKERS = ['[sync-agent] daemon exited', '[sync-agent] cannot start']
const READY_POLL_INTERVAL_MS = 500
const LOG_TAIL_LINES = 20
/** How much of the end of the log is read to find its last lines. */
const LOG_TAIL_WINDOW_BYTES = 64 * 1024

export type InstallStage = 'stop-old-agent' | 'archive-log' | 'write-plist' | 'register' | 'post-check'

export interface InstallReport {
  readonly nodePath: string
  readonly nodeVersion: string
  readonly daemonScript: string
  readonly logPath: string
  readonly plistPath: string
  readonly daemonPid: number
  readonly replacedBrokenAgent: boolean
  readonly brokenTargets: readonly string[]
  readonly archivedLogPath: string | null
}

export type InstallOutcome =
  | { readonly kind: 'installed'; readonly report: InstallReport }
  | { readonly kind: 'refused'; readonly problems: readonly PreflightProblem[] }
  | {
      readonly kind: 'failed'
      readonly stage: InstallStage
      readonly message: string
      readonly logPath: string
      readonly logTail: readonly string[]
    }

export interface InstallDeps {
  readonly paths: SyncAgentPaths
  readonly limits: SyncAgentLimits
  readonly facts: () => PreflightFacts
  readonly launchctl: LaunchctlClient
  /** Null when the file does not exist. */
  readonly readFile: (path: string) => string | null
  /** 0 when there is no log. */
  readonly logSize: () => number
  /** Reads from 0 when the log is now shorter than offset. */
  readonly readLogFrom: (offset: number) => string
  readonly writeFileAtomic: (path: string, content: string, mode: number) => void
  readonly ensureDir: (path: string) => void
  readonly archiveLog: (logPath: string, totalLimitBytes: number, now: Date) => Promise<ArchiveResult>
  readonly sleep: (ms: number) => Promise<void>
  readonly now: () => Date
}

/** What the replacement steps learned, for the post-start check and the report. */
export interface Registration {
  readonly kind: 'registered'
  /** Programs the previous definition named that no longer exist. */
  readonly brokenTargets: readonly string[]
  readonly archivedLogPath: string | null
  /** Log size just before registering: the new daemon's lines start here. */
  readonly logOffset: number
}

type Failure = Extract<InstallOutcome, { kind: 'failed' }>
type Refusal = Extract<InstallOutcome, { kind: 'refused' }>

/**
 * Checks every precondition, then stops the old agent, archives an oversized
 * log, writes the new definition and registers it. Stops at the first failure.
 */
export async function replaceAgent(deps: InstallDeps): Promise<Registration | Refusal | Failure> {
  const { paths, limits, launchctl } = deps
  const facts = deps.facts()
  const problems = checkPreflight(paths, facts, limits)
  if (problems.length > 0) return { kind: 'refused', problems }

  let stage: InstallStage = 'stop-old-agent'
  try {
    // Read before anything changes: the old definition is overwritten below.
    const oldPlist = deps.readFile(paths.plistPath)
    const brokenTargets =
      oldPlist === null
        ? []
        : findMissingTargets(readProgramArguments(oldPlist), facts.exists, [paths.logPath])

    if (launchctl.getJob() !== null) {
      // The wait decides: bootout can time out while the old daemon is still draining.
      const bootout = launchctl.bootout()
      if (!(await launchctl.waitUntilGone(limits.unloadWaitTimeoutMs, deps.sleep))) {
        return failure(
          deps,
          stage,
          `The running sync agent is still loaded after ${limits.unloadWaitTimeoutMs / 1000} s` +
            (bootout.status === 0 ? '' : `: ${commandError(bootout)}`),
        )
      }
    }

    stage = 'archive-log'
    const archive = await deps.archiveLog(paths.logPath, limits.logTotalLimitBytes, deps.now())
    if (archive.kind === 'failed') {
      return failure(deps, stage, `Could not archive the Sync log: ${archive.error}`)
    }

    stage = 'write-plist'
    deps.ensureDir(path.dirname(paths.plistPath))
    deps.ensureDir(path.dirname(paths.logPath))
    const plist = buildSyncAgentPlist({
      label: SYNC_AGENT_LABEL,
      paths,
      pathEnv: buildPathEnv(paths.nodePath),
      exitTimeoutSeconds: limits.exitTimeoutSeconds,
    })
    deps.writeFileAtomic(paths.plistPath, plist, PLIST_MODE)

    stage = 'register'
    const logOffset = deps.logSize()
    // Clears a "disabled" override, which would make bootstrap fail.
    const enable = launchctl.enable()
    if (enable.status !== 0) {
      return failure(deps, stage, `launchctl enable failed: ${commandError(enable)}`)
    }
    const bootstrap = launchctl.bootstrap(paths.plistPath)
    if (bootstrap.status !== 0) {
      return failure(deps, stage, `launchctl bootstrap failed: ${commandError(bootstrap)}`)
    }

    return {
      kind: 'registered',
      brokenTargets,
      archivedLogPath: archive.kind === 'archived' ? archive.archivePath : null,
      logOffset,
    }
  } catch (err) {
    return failure(deps, stage, errorText(err))
  }
}

export async function installSyncAgent(deps: InstallDeps): Promise<InstallOutcome> {
  const result = await replaceAgent(deps)
  return result.kind === 'registered' ? checkStartedDaemon(deps, result) : result
}

/**
 * Registration alone never counts as success: the daemon must report that it is
 * polling and still be the same process a few seconds later.
 */
async function checkStartedDaemon(deps: InstallDeps, registration: Registration): Promise<InstallOutcome> {
  const { paths, limits } = deps
  try {
    const notReady = await waitUntilReady(deps, registration.logOffset)
    if (notReady !== null) return postCheckFailure(deps, notReady)

    const daemonPid = findRunningDaemon(deps)
    if (daemonPid === null) {
      return postCheckFailure(deps, 'The daemon reported ready but is not running')
    }
    await deps.sleep(limits.installCheckDelayMs)
    const laterPid = findRunningDaemon(deps)
    if (laterPid !== daemonPid) {
      const what = laterPid === null ? 'stopped' : `was replaced by process ${laterPid}`
      return postCheckFailure(
        deps,
        `The daemon (process ${daemonPid}) ${what} within ${limits.installCheckDelayMs / 1000} s of starting`,
      )
    }

    return {
      kind: 'installed',
      report: {
        nodePath: paths.nodePath,
        nodeVersion: deps.facts().nodeVersion,
        daemonScript: paths.daemonScript,
        logPath: paths.logPath,
        plistPath: paths.plistPath,
        daemonPid,
        replacedBrokenAgent: registration.brokenTargets.length > 0,
        brokenTargets: registration.brokenTargets,
        archivedLogPath: registration.archivedLogPath,
      },
    }
  } catch (err) {
    return postCheckFailure(deps, errorText(err))
  }
}

/**
 * Watches the log written since registration. Null once the daemon is ready,
 * otherwise why it is not. A failure line that precedes readiness wins.
 */
async function waitUntilReady(deps: InstallDeps, logOffset: number): Promise<string | null> {
  const timeoutMs = deps.limits.readyTimeoutMs
  // Elapsed time is the sum of the sleeps, so the loop is bounded for any clock.
  let waitedMs = 0
  for (;;) {
    for (const line of deps.readLogFrom(logOffset).split('\n')) {
      if (FAILURE_MARKERS.some((marker) => line.includes(marker))) {
        return `The daemon did not start: ${line}`
      }
      if (READY_MARKERS.some((marker) => line.includes(marker))) return null
    }
    if (waitedMs >= timeoutMs) {
      return `The daemon did not report that it is polling within ${timeoutMs / 1000} s`
    }
    const stepMs = Math.min(READY_POLL_INTERVAL_MS, timeoutMs - waitedMs)
    await deps.sleep(stepMs)
    waitedMs += stepMs
  }
}

/** The daemon under the agent's supervisor; null when either is not running. */
function findRunningDaemon(deps: InstallDeps): number | null {
  const supervisorPid = deps.launchctl.getJob()?.pid ?? null
  return supervisorPid === null ? null : deps.launchctl.findDaemonPid(supervisorPid, deps.paths.daemonScript)
}

function postCheckFailure(deps: InstallDeps, message: string): Failure {
  return { ...failure(deps, 'post-check', message), logTail: readLogTail(deps) }
}

/** The log's last lines, read from near its end; empty when it cannot be read. */
function readLogTail(deps: InstallDeps): readonly string[] {
  try {
    const start = Math.max(0, deps.logSize() - LOG_TAIL_WINDOW_BYTES)
    const lines = deps.readLogFrom(start).split('\n')
    if (lines[lines.length - 1] === '') lines.pop()
    // A window starting inside the file almost always starts inside a line.
    if (start > 0 && lines.length > 1) lines.shift()
    return lines.slice(-LOG_TAIL_LINES)
  } catch {
    // The failure being reported matters more than its log excerpt.
    return []
  }
}

/** The console report for an outcome. Only a verified install exits 0. */
export function formatOutcome(
  outcome: InstallOutcome,
  paths: SyncAgentPaths,
): { readonly lines: readonly string[]; readonly exitCode: 0 | 1 } {
  switch (outcome.kind) {
    case 'installed':
      return { lines: installedLines(outcome.report), exitCode: 0 }
    case 'refused':
      return {
        lines: [
          'Background sync was not set up:',
          ...outcome.problems.map((problem) => `  - ${describeProblem(problem)}`),
          'Nothing was changed.',
        ],
        exitCode: 1,
      }
    case 'failed':
      return { lines: failedLines(outcome, paths), exitCode: 1 }
  }
}

function installedLines(report: InstallReport): string[] {
  const lines = [
    'Background sync is installed and running.',
    `  Node:          ${report.nodePath} (version ${report.nodeVersion})`,
    `  Daemon script: ${report.daemonScript} (process ${report.daemonPid})`,
    `  Definition:    ${report.plistPath}`,
    `  Sync log:      ${report.logPath}`,
    `  Follow it:     tail -f ${report.logPath}`,
  ]
  if (report.archivedLogPath !== null) {
    lines.push(`The previous Sync log was archived to: ${report.archivedLogPath}`)
  }
  if (report.replacedBrokenAgent) {
    lines.push(`Found a broken sync agent (missing: ${report.brokenTargets.join(', ')}); it was replaced.`)
  }
  return lines
}

function failedLines(outcome: Failure, paths: SyncAgentPaths): string[] {
  const lines = [`Background sync setup failed at ${outcome.stage}: ${outcome.message}`]
  if (outcome.stage === 'archive-log') {
    lines.push('If a sync agent was installed before, it is now stopped and starts again at your next login.')
  }
  lines.push(`Sync log: ${outcome.logPath}`)
  if (outcome.stage === 'post-check') {
    // The supervisor rotates the log when it starts and before it gives up.
    lines.push(`Earlier lines may be in: ${paths.rotatedLogPath}`)
  }
  if (outcome.logTail.length > 0) {
    lines.push('Last lines of the Sync log:', ...outcome.logTail.map((line) => `  ${line}`))
  }
  return lines
}

/** The real system behind the installer. Nothing is read or run until it is called. */
export function createInstallDeps(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
  readonly uid: number
  readonly run: CommandRunner
}): InstallDeps {
  const paths = resolveSyncAgentPaths(input)
  const logSize = (): number => fs.statSync(paths.logPath, { throwIfNoEntry: false })?.size ?? 0

  return {
    paths,
    limits: SYNC_AGENT_LIMITS,
    facts: () => ({
      platform: process.platform,
      nodeVersion: process.versions.node,
      exists: (file) => fs.existsSync(file),
      logSizeBytes: orNull(() => fs.statSync(paths.logPath).size),
      freeBytesInLogDir: orNull(() => {
        const stats = fs.statfsSync(path.dirname(paths.logPath))
        return stats.bavail * stats.bsize
      }),
    }),
    launchctl: createLaunchctlClient({ uid: input.uid, label: SYNC_AGENT_LABEL, run: input.run }),
    readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    logSize,
    readLogFrom: (offset) => readFileFrom(paths.logPath, offset),
    writeFileAtomic,
    ensureDir: (dir) => {
      fs.mkdirSync(dir, { recursive: true })
    },
    archiveLog: archiveOversizedLog,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => new Date(),
  }
}

/** Null when the value cannot be read, for example because the file is absent. */
function orNull(read: () => number): number | null {
  try {
    return read()
  } catch {
    return null
  }
}

/** The text after `offset`, or all of it when the file is now shorter; empty when absent. */
function readFileFrom(filePath: string, offset: number): string {
  let fd: number
  try {
    fd = fs.openSync(filePath, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }
  try {
    const { size } = fs.fstatSync(fd)
    const start = size < offset ? 0 : offset
    const buffer = Buffer.alloc(size - start)
    let filled = 0
    while (filled < buffer.length) {
      const read = fs.readSync(fd, buffer, filled, buffer.length - filled, start + filled)
      if (read === 0) break
      filled += read
    }
    return buffer.toString('utf8', 0, filled)
  } finally {
    fs.closeSync(fd)
  }
}

/** Installs and prints the report. Returns the exit status and never rejects. */
export async function runSetupSync(
  createDeps: () => InstallDeps,
  output: Pick<Console, 'log' | 'error'>,
): Promise<0 | 1> {
  try {
    const deps = createDeps()
    const { lines, exitCode } = formatOutcome(await installSyncAgent(deps), deps.paths)
    for (const line of lines) {
      if (exitCode === 0) output.log(line)
      else output.error(line)
    }
    return exitCode
  } catch (err) {
    output.error(`khipu setup-sync failed: ${errorText(err)}`)
    return 1
  }
}

function failure(deps: InstallDeps, stage: InstallStage, message: string): Failure {
  return { kind: 'failed', stage, message, logPath: deps.paths.logPath, logTail: [] }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function commandError(result: { readonly status: number; readonly stderr: string }): string {
  return result.stderr.trim() || `exit status ${result.status}`
}

/** Writes beside the target and renames, so the target is never half written. */
export function writeFileAtomic(filePath: string, content: string, mode: number): void {
  const pendingPath = `${filePath}.${process.pid}.tmp`
  try {
    fs.rmSync(pendingPath, { force: true })
    fs.writeFileSync(pendingPath, content, { flag: 'wx', flush: true })
    // Set explicitly: the creation mode would be narrowed by the umask.
    fs.chmodSync(pendingPath, mode)
    fs.renameSync(pendingPath, filePath)
  } catch (err) {
    fs.rmSync(pendingPath, { force: true })
    throw err
  }
}

if (require.main === module) {
  void runSetupSync(
    () =>
      createInstallDeps({
        projectRoot: path.join(__dirname, '..'),
        homeDir: os.homedir(),
        nodePath: process.execPath,
        // Absent only on Windows, where preflight refuses before any launchctl call.
        uid: process.getuid?.() ?? 0,
        run: runCommand,
      }),
    console,
  ).then((exitCode) => {
    process.exitCode = exitCode
  })
}
