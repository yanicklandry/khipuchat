import { describe, it, expect } from 'vitest'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'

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
      exitTimeoutSeconds: 40,
      logActiveLimitBytes: 10_000_000,
      logTotalLimitBytes: 20_000_000,
      logCheckIntervalMs: 60_000,
      readyTimeoutMs: 60_000,
      installCheckDelayMs: 5_000,
      unloadWaitTimeoutMs: 45_000,
    })
  })

  it('fits the active log and its rotated copy in the total limit', () => {
    expect(2 * SYNC_AGENT_LIMITS.logActiveLimitBytes).toBeLessThanOrEqual(SYNC_AGENT_LIMITS.logTotalLimitBytes)
  })

  it('allows at least 35 s to stop, and waits longer than that for the old job to unload', () => {
    expect(SYNC_AGENT_LIMITS.exitTimeoutSeconds).toBeGreaterThanOrEqual(35)
    expect(SYNC_AGENT_LIMITS.unloadWaitTimeoutMs).toBeGreaterThan(SYNC_AGENT_LIMITS.exitTimeoutSeconds * 1000)
  })
})
