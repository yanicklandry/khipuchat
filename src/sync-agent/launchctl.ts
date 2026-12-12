// All `launchctl` and `ps` calls behind one injectable command runner.
// Programs are run with argument arrays, never through a shell.
import { spawnSync } from 'node:child_process'

const LAUNCHCTL = '/bin/launchctl'
const PS = '/bin/ps'
/** `launchctl print` exit status for a service that is not loaded. */
const SERVICE_NOT_FOUND_STATUS = 113
const POLL_INTERVAL_MS = 500
const COMMAND_TIMEOUT_MS = 30_000
/** A full untruncated process listing can exceed spawnSync's 1 MB default. */
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

export interface CommandResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

export type CommandRunner = (file: string, args: readonly string[]) => CommandResult

export interface JobInfo {
  readonly pid: number | null
  /** launchd's `runs` count; absent when not read. */
  readonly runs?: number | null
  /** launchd's `last exit code`; absent when not read. */
  readonly lastExitCode?: number | null
}

export interface LaunchctlClient {
  /** Null when the job is not loaded. */
  getJob(): JobInfo | null
  bootout(): CommandResult
  /** False when the job is still loaded at the timeout. */
  waitUntilGone(timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<boolean>
  enable(): CommandResult
  bootstrap(plistPath: string): CommandResult
  findDaemonPid(supervisorPid: number, daemonScript: string): number | null
}

/** The real runner. A launch failure or signal is returned as status -1. */
export const runCommand: CommandRunner = (file, args) => {
  const result = spawnSync(file, [...args], {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
  })
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.error ? result.error.message : (result.stderr ?? ''),
  }
}

/** The job's own pid line is indented by one tab; deeper lines belong to nested blocks. */
export function parsePrintPid(printOutput: string): number | null {
  const match = /^\tpid = (\d+)$/m.exec(printOutput)
  return match ? Number(match[1]) : null
}

/** The job's own `runs` count (number of launches), or null. */
export function parsePrintRuns(printOutput: string): number | null {
  const match = /^\truns = (\d+)$/m.exec(printOutput)
  return match ? Number(match[1]) : null
}

/** The job's own `last exit code`, or null (launchd prints "(never exited)" before the first exit). */
export function parsePrintLastExitCode(printOutput: string): number | null {
  const match = /^\tlast exit code = (-?\d+)/m.exec(printOutput)
  return match ? Number(match[1]) : null
}

/** Reads `ps -o pid=,ppid=,command=` output. */
export function findDaemonChild(psOutput: string, supervisorPid: number, daemonScript: string): number | null {
  for (const line of psOutput.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    if (match && Number(match[2]) === supervisorPid && match[3].includes(daemonScript)) {
      return Number(match[1])
    }
  }
  return null
}

export function createLaunchctlClient(input: {
  readonly uid: number
  readonly label: string
  readonly run: CommandRunner
}): LaunchctlClient {
  const { uid, label, run } = input
  const domain = `gui/${uid}`
  const target = `${domain}/${label}`

  function getJob(): JobInfo | null {
    const result = run(LAUNCHCTL, ['print', target])
    if (result.status === SERVICE_NOT_FOUND_STATUS) return null
    // Any other failure does not prove the job is gone, so report it as loaded.
    if (result.status !== 0) return { pid: null }
    return {
      pid: parsePrintPid(result.stdout),
      runs: parsePrintRuns(result.stdout),
      lastExitCode: parsePrintLastExitCode(result.stdout),
    }
  }

  async function waitUntilGone(timeoutMs: number, sleep: (ms: number) => Promise<void>): Promise<boolean> {
    // Elapsed time is the sum of the sleeps, so the loop is bounded for any clock.
    let waitedMs = 0
    while (getJob() !== null) {
      if (waitedMs >= timeoutMs) return false
      const stepMs = Math.min(POLL_INTERVAL_MS, timeoutMs - waitedMs)
      await sleep(stepMs)
      waitedMs += stepMs
    }
    return true
  }

  return {
    getJob,
    waitUntilGone,
    bootout: () => run(LAUNCHCTL, ['bootout', target]),
    enable: () => run(LAUNCHCTL, ['enable', target]),
    bootstrap: (plistPath) => run(LAUNCHCTL, ['bootstrap', domain, plistPath]),
    findDaemonPid(supervisorPid, daemonScript) {
      const result = run(PS, ['-A', '-ww', '-o', 'pid=,ppid=,command='])
      return result.status === 0 ? findDaemonChild(result.stdout, supervisorPid, daemonScript) : null
    },
  }
}
