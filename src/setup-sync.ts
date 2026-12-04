// Installs or repairs the macOS background sync agent (`khipu setup-sync`).
// Every side effect is injected, so the flow runs against a temporary home.
import fs from 'node:fs'
import path from 'node:path'
import type { LaunchctlClient } from './sync-agent/launchctl'
import type { ArchiveResult } from './sync-agent/log-files'
import { buildPathEnv, buildSyncAgentPlist, findMissingTargets, readProgramArguments } from './sync-agent/plist'
import { checkPreflight, type PreflightFacts, type PreflightProblem } from './sync-agent/preflight'
import { SYNC_AGENT_LABEL, type SyncAgentLimits, type SyncAgentPaths } from './sync-agent/settings'

/** launchd rejects a definition that is group or world writable. */
const PLIST_MODE = 0o644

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
    return failure(deps, stage, err instanceof Error ? err.message : String(err))
  }
}

export async function installSyncAgent(deps: InstallDeps): Promise<InstallOutcome> {
  const result = await replaceAgent(deps)
  return result.kind === 'registered' ? checkStartedDaemon(deps) : result
}

/** Registration alone never counts as success: the daemon has not been observed. */
function checkStartedDaemon(deps: InstallDeps): InstallOutcome {
  return failure(
    deps,
    'post-check',
    'The sync agent was registered, but this build cannot yet verify that the daemon is running',
  )
}

function failure(deps: InstallDeps, stage: InstallStage, message: string): Failure {
  return { kind: 'failed', stage, message, logPath: deps.paths.logPath, logTail: [] }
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
  console.error(
    'khipu setup-sync is not available in this build: the installer is not connected to the system yet. ' +
      'Nothing was changed.',
  )
  process.exitCode = 1
}
