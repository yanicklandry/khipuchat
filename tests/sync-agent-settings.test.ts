import { describe, it, expect } from 'vitest'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'
import { NATURAL_EXIT_GRACE_MS, OCR_STOP_TIMEOUT_MS } from '../src/daemon-exit'
import { SERVICE_SHUTDOWN_DEADLINE_MS } from '../src/daemon-services'

describe('sync agent settings', () => {
  it('names the launch agent', () => {
    expect(SYNC_AGENT_LABEL).toBe('com.khipuchat.sync')
  })

  it('resolves every path from the project root, home directory and Node binary', () => {
    const paths = resolveSyncAgentPaths({
      projectRoot: '/work/khipu chat',
      homeDir: '/Users/someone',
      nodePath: '/opt/node-24/bin/node',
    })

    expect(paths).toEqual({
      projectRoot: '/work/khipu chat',
      nodePath: '/opt/node-24/bin/node',
      shellPath: '/bin/sh',
      tsxPackageDir: '/work/khipu chat/node_modules/tsx',
      supervisorScript: '/work/khipu chat/src/sync-agent/supervisor.ts',
      daemonScript: '/work/khipu chat/src/watch.ts',
      plistPath: '/Users/someone/Library/LaunchAgents/com.khipuchat.sync.plist',
      logPath: '/Users/someone/Library/Logs/khipuchat-sync.log',
      rotatedLogPath: '/Users/someone/Library/Logs/khipuchat-sync.log.1',
    })
  })

  it('defines the numeric limits of the design', () => {
    expect(SYNC_AGENT_LIMITS).toEqual({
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
    })
  })

  it('fits the active log and its rotated copy in the total limit', () => {
    expect(2 * SYNC_AGENT_LIMITS.logActiveLimitBytes).toBeLessThanOrEqual(SYNC_AGENT_LIMITS.logTotalLimitBytes)
  })

  it('allows at least 35 s to stop, and waits longer than that for the old job to unload', () => {
    expect(SYNC_AGENT_LIMITS.exitTimeoutSeconds).toBeGreaterThanOrEqual(35)
    expect(SYNC_AGENT_LIMITS.unloadWaitTimeoutMs).toBeGreaterThan(SYNC_AGENT_LIMITS.exitTimeoutSeconds * 1000)
  })

  it('gives the daemon its whole worst-case stop, with at least 10 s to spare, before launchd kills it', () => {
    // src/watch.ts's CYCLE_DRAIN_TIMEOUT_MS (15 s); not imported: importing watch.ts starts the daemon.
    const worstCaseStopMs = 15_000 + SERVICE_SHUTDOWN_DEADLINE_MS + OCR_STOP_TIMEOUT_MS + NATURAL_EXIT_GRACE_MS
    expect(worstCaseStopMs).toBe(42_000)
    expect(SYNC_AGENT_LIMITS.exitTimeoutSeconds * 1000).toBeGreaterThanOrEqual(worstCaseStopMs + 10_000)
  })
})
