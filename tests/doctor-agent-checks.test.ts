import { describe, expect, it } from 'vitest'
import { checkMcpAgent, checkSyncAgent, launchdNotApplicable, syncAgentLayout } from '../src/doctor/agent-checks'
import type { AgentFacts } from '../src/doctor/types'
import { buildPathEnv, buildSyncAgentPlist } from '../src/sync-agent/plist'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'

const HOME = '/Users/example'
const ROOT = '/Users/example/khipuchat'
const NODE = '/Users/example/.nvm/versions/node/v24.15.0/bin/node'
const paths = resolveSyncAgentPaths({ projectRoot: ROOT, homeDir: HOME, nodePath: NODE })
const CURRENT_PLIST = buildSyncAgentPlist({
  label: SYNC_AGENT_LABEL,
  paths,
  pathEnv: buildPathEnv(NODE),
  exitTimeoutSeconds: SYNC_AGENT_LIMITS.exitTimeoutSeconds,
})

// The definition that crash-looped for weeks: it ran a script deleted from the project.
const OLD_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>com.khipuchat.sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE}</string>
    <string>${ROOT}/node_modules/.bin/tsx</string>
    <string>${ROOT}/src/sync.ts</string>
  </array>
  <key>KeepAlive</key><true/>
</dict></plist>`

const ctx = { plistPath: paths.plistPath, defaultLogPath: paths.logPath, projectRoot: ROOT }

function facts(overrides: Partial<AgentFacts>): AgentFacts {
  return {
    plistXml: CURRENT_PLIST,
    job: { pid: 100, runs: 1, lastExitCode: null },
    daemonPid: 101,
    exists: (file) => !file.endsWith('/src/sync.ts'),
    ...overrides,
  }
}

describe('syncAgentLayout', () => {
  it('reads the programs of the current definition', () => {
    expect(syncAgentLayout(['/bin/sh', '-c', 'guard', 'khipuchat-sync', NODE, 'tsx', `${ROOT}/src/sync-agent/supervisor.ts`, 'log', 'daemon'])).toEqual({
      nodePath: NODE,
      supervisorScript: `${ROOT}/src/sync-agent/supervisor.ts`,
      logPath: 'log',
      daemonScript: 'daemon',
      projectRoot: ROOT,
    })
  })

  it('returns null for an older layout', () => {
    expect(syncAgentLayout([NODE, 'tsx', `${ROOT}/src/sync.ts`])).toBeNull()
  })
})

describe('checkSyncAgent', () => {
  it('is ok when the supervisor and its daemon run', () => {
    expect(checkSyncAgent(facts({}), ctx)).toEqual([
      { status: 'ok', check: 'sync agent', message: 'running (supervisor pid 100, daemon pid 101)' },
    ])
  })

  it('reports the old crash loop: a deleted script and no process after 106235 launches', () => {
    const findings = checkSyncAgent(
      facts({ plistXml: OLD_PLIST, job: { pid: null, runs: 106235, lastExitCode: 1 }, daemonPid: null }),
      ctx,
    )
    expect(findings.map((f) => f.status)).toEqual(['error', 'error'])
    expect(findings[0].message).toBe(`the definition runs files that no longer exist: ${ROOT}/src/sync.ts`)
    expect(findings[0].fix).toBe('khipu setup-sync')
    expect(findings[1].message).toBe('loaded but not running (launched 106235 times, last exit code 1)')
  })

  it('warns about a definition that gives the daemon less time to stop than the current setup', () => {
    const plistXml = buildSyncAgentPlist({ label: SYNC_AGENT_LABEL, paths, pathEnv: buildPathEnv(NODE), exitTimeoutSeconds: 40 })
    expect(checkSyncAgent(facts({ plistXml }), ctx)).toEqual([
      {
        status: 'warn',
        check: 'sync agent',
        message: 'the definition gives the daemon 40 s to stop (current setup: 60 s), so launchd may kill a slow stop',
        fix: 'khipu setup-sync',
      },
      { status: 'ok', check: 'sync agent', message: 'running (supervisor pid 100, daemon pid 101)' },
    ])
  })

  it('warns about an older definition whose files still exist', () => {
    const findings = checkSyncAgent(facts({ plistXml: OLD_PLIST, exists: () => true }), ctx)
    expect(findings[0]).toMatchObject({ status: 'warn', fix: 'khipu setup-sync' })
  })

  it('reports a missing definition once when nothing is loaded', () => {
    expect(checkSyncAgent(facts({ plistXml: null, job: null, daemonPid: null }), ctx)).toEqual([
      {
        status: 'error',
        check: 'sync agent',
        message: `not installed (no ${paths.plistPath}); nothing syncs in the background`,
        fix: 'khipu setup-sync',
      },
    ])
  })

  it('reports an installed agent that launchd has not loaded', () => {
    const findings = checkSyncAgent(facts({ job: null, daemonPid: null }), ctx)
    expect(findings).toEqual([
      { status: 'error', check: 'sync agent', message: 'not loaded in launchd, so it does not run', fix: 'khipu setup-sync' },
    ])
  })

  it('omits the launch history when launchd gives none', () => {
    const [finding] = checkSyncAgent(facts({ job: { pid: null }, daemonPid: null }), ctx)
    expect(finding.message).toBe('loaded but not running')
    expect(finding.fix).toContain(paths.logPath)
  })

  it('warns when the daemon is between restarts', () => {
    const [finding] = checkSyncAgent(facts({ daemonPid: null }), ctx)
    expect(finding.status).toBe('warn')
    expect(finding.message).toContain('pid 100')
  })

  it('names the project the agent runs when it is another folder', () => {
    const findings = checkSyncAgent(facts({}), { ...ctx, projectRoot: `${ROOT}/.claude/worktrees/x` })
    expect(findings[0]).toEqual({ status: 'info', check: 'sync agent', message: `the agent runs the project at ${ROOT}` })
  })
})

describe('checkMcpAgent', () => {
  const MCP_PLIST = `<plist><dict><key>ProgramArguments</key><array>
    <string>${NODE}</string><string>${ROOT}/bin/khipu</string><string>mcp</string><string>--http</string>
  </array></dict></plist>`
  const mcpCtx = { plistPath: `${HOME}/Library/LaunchAgents/com.khipuchat.mcp-http.plist`, logPath: `${HOME}/Library/Logs/khipuchat-mcp-http.log` }
  const mcp = (overrides: Partial<AgentFacts>): AgentFacts => facts({ plistXml: MCP_PLIST, daemonPid: null, ...overrides })

  it('is an info line when not installed', () => {
    expect(checkMcpAgent(mcp({ plistXml: null, job: null }), mcpCtx)).toEqual([
      { status: 'info', check: 'remote MCP agent', message: 'not installed' },
    ])
  })

  it('is ok with its pid when running', () => {
    expect(checkMcpAgent(mcp({}), mcpCtx)).toEqual([{ status: 'ok', check: 'remote MCP agent', message: 'running (pid 100)' }])
  })

  it('reports deleted programs', () => {
    const findings = checkMcpAgent(mcp({ exists: (file) => !file.endsWith('bin/khipu') }), mcpCtx)
    expect(findings[0]).toMatchObject({ status: 'error', fix: 'khipu setup-mcp-http' })
    expect(findings[0].message).toContain(`${ROOT}/bin/khipu`)
  })

  it('reports a crashed agent with its last exit code', () => {
    const [finding] = checkMcpAgent(mcp({ job: { pid: null, runs: 12, lastExitCode: 78 } }), mcpCtx)
    expect(finding.status).toBe('error')
    expect(finding.message).toBe('loaded but not running (launched 12 times, last exit code 78)')
  })

  it('reports an installed agent that is not loaded', () => {
    expect(checkMcpAgent(mcp({ job: null }), mcpCtx)[0]).toMatchObject({ status: 'error', fix: 'khipu setup-mcp-http' })
  })
})

describe('launchdNotApplicable', () => {
  it('is one info line naming the host', () => {
    expect(launchdNotApplicable('linux')).toEqual({
      status: 'info',
      check: 'launch agents',
      message: 'launchd checks do not apply on this host (linux)',
    })
  })
})
