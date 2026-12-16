// Single source for the sync agent's label, numeric limits and file paths,
// shared by the installer (`khipu setup-sync`) and the supervisor.
import path from 'node:path'

export const SYNC_AGENT_LABEL = 'com.khipuchat.sync'

export interface SyncAgentLimits {
  /** A daemon run shorter than this is a startup failure. */
  readonly startupWindowMs: number
  /** Wait before every restart. */
  readonly restartDelayMs: number
  readonly maxConsecutiveStartupFailures: number
  /**
   * launchd's wait between SIGTERM and SIGKILL. Above the daemon's worst-case stop (15 s cycle
   * drain, 25 s services deadline, 1 s OCR stop, 1 s natural-exit grace: 42 s), with a margin.
   */
  readonly exitTimeoutSeconds: number
  /** Rotate the active log above this size. */
  readonly logActiveLimitBytes: number
  /** Active log plus rotated copy; also the archive threshold at install. */
  readonly logTotalLimitBytes: number
  readonly logCheckIntervalMs: number
  /** Longest wait for the daemon's readiness line. */
  readonly readyTimeoutMs: number
  /** Stability window after readiness. */
  readonly installCheckDelayMs: number
  readonly unloadWaitTimeoutMs: number
}

export const SYNC_AGENT_LIMITS: SyncAgentLimits = {
  startupWindowMs: 60_000,
  restartDelayMs: 10_000,
  maxConsecutiveStartupFailures: 5,
  exitTimeoutSeconds: 60,
  logActiveLimitBytes: 10_000_000,
  logTotalLimitBytes: 20_000_000,
  logCheckIntervalMs: 60_000,
  readyTimeoutMs: 60_000,
  installCheckDelayMs: 5_000,
  unloadWaitTimeoutMs: 65_000,
}

export interface SyncAgentPaths {
  readonly projectRoot: string
  readonly nodePath: string
  readonly shellPath: string
  readonly tsxPackageDir: string
  readonly supervisorScript: string
  readonly daemonScript: string
  readonly plistPath: string
  readonly logPath: string
  readonly rotatedLogPath: string
}

export function resolveSyncAgentPaths(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
}): SyncAgentPaths {
  const { projectRoot, homeDir, nodePath } = input
  const logPath = path.join(homeDir, 'Library', 'Logs', 'khipuchat-sync.log')

  return {
    projectRoot,
    nodePath,
    shellPath: '/bin/sh',
    tsxPackageDir: path.join(projectRoot, 'node_modules', 'tsx'),
    supervisorScript: path.join(projectRoot, 'src', 'sync-agent', 'supervisor.ts'),
    daemonScript: path.join(projectRoot, 'src', 'watch.ts'),
    plistPath: path.join(homeDir, 'Library', 'LaunchAgents', `${SYNC_AGENT_LABEL}.plist`),
    logPath,
    rotatedLogPath: `${logPath}.1`,
  }
}
