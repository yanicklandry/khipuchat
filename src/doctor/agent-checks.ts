// Findings for the two launch agents: the sync agent (`khipu setup-sync`) and the
// optional remote MCP agent (`khipu setup-mcp-http`). Pure: the entry gathers the facts.
import path from 'node:path'
import { GUARD_NAME, findMissingTargets, readExitTimeout, readProgramArguments } from '../sync-agent/plist'
import { SYNC_AGENT_LIMITS } from '../sync-agent/settings'
import type { JobInfo } from '../sync-agent/launchctl'
import type { AgentFacts, Finding } from './types'

const SYNC_CHECK = 'sync agent'
const MCP_CHECK = 'remote MCP agent'
const SETUP_SYNC = 'khipu setup-sync'
const SETUP_MCP = 'khipu setup-mcp-http'

/** The programs of a definition written by the current `khipu setup-sync`. */
export interface SyncAgentLayout {
  readonly nodePath: string
  readonly supervisorScript: string
  readonly logPath: string
  readonly daemonScript: string
  /** Three levels above src/sync-agent/supervisor.ts. */
  readonly projectRoot: string
}

/**
 * Reads [sh, -c, guard, khipuchat-sync, node, tsx, supervisor, log, daemon];
 * null for any other layout, such as the agent before the supervisor existed.
 */
export function syncAgentLayout(programArguments: readonly string[]): SyncAgentLayout | null {
  if (programArguments.length !== 9 || programArguments[3] !== GUARD_NAME) return null
  const [, , , , nodePath, , supervisorScript, logPath, daemonScript] = programArguments
  return {
    nodePath,
    supervisorScript,
    logPath,
    daemonScript,
    projectRoot: path.dirname(path.dirname(path.dirname(supervisorScript))),
  }
}

export interface SyncAgentContext {
  readonly plistPath: string
  /** The Sync log when the definition does not name one. */
  readonly defaultLogPath: string
  /** The project the doctor runs from. */
  readonly projectRoot: string
}

export function checkSyncAgent(facts: AgentFacts, ctx: SyncAgentContext): Finding[] {
  const findings: Finding[] = []
  const add = (status: Finding['status'], message: string, fix?: string): void => {
    findings.push({ status, check: SYNC_CHECK, message, ...(fix === undefined ? {} : { fix }) })
  }

  let layout: SyncAgentLayout | null = null
  if (facts.plistXml === null) {
    add('error', `not installed (no ${ctx.plistPath}); nothing syncs in the background`, SETUP_SYNC)
    if (facts.job === null) return findings
  } else {
    const programArguments = readProgramArguments(facts.plistXml)
    layout = syncAgentLayout(programArguments)
    const missing = findMissingTargets(programArguments, facts.exists, [layout?.logPath ?? ctx.defaultLogPath])
    if (missing.length > 0) {
      add('error', `the definition runs files that no longer exist: ${missing.join(', ')}`, SETUP_SYNC)
    } else if (layout === null) {
      add('warn', 'the definition is from an older khipuchat (no supervisor, no log rotation)', SETUP_SYNC)
    } else {
      // Definitions written before the daemon's stop could take 42 s give it 40 s.
      const exitTimeout = readExitTimeout(facts.plistXml)
      const wanted = SYNC_AGENT_LIMITS.exitTimeoutSeconds
      if (exitTimeout !== null && exitTimeout < wanted) {
        add('warn', `the definition gives the daemon ${exitTimeout} s to stop (current setup: ${wanted} s), so launchd may kill a slow stop`, SETUP_SYNC)
      }
    }
    if (layout !== null && path.resolve(layout.projectRoot) !== path.resolve(ctx.projectRoot)) {
      add('info', `the agent runs the project at ${layout.projectRoot}`)
    }
  }

  const { job } = facts
  if (job === null) {
    add('error', 'not loaded in launchd, so it does not run', SETUP_SYNC)
  } else if (job.pid === null) {
    add(
      'error',
      `loaded but not running${launchHistory(job)}`,
      `read the end of ${layout?.logPath ?? ctx.defaultLogPath}, fix the cause, then run ${SETUP_SYNC}`,
    )
  } else if (facts.daemonPid !== null) {
    add('ok', `running (supervisor pid ${job.pid}, daemon pid ${facts.daemonPid})`)
  } else {
    add('warn', `the supervisor (pid ${job.pid}) is running but its daemon is not, probably between restarts`)
  }
  return findings
}

export interface McpAgentContext {
  readonly plistPath: string
  readonly logPath: string
}

export function checkMcpAgent(facts: AgentFacts, ctx: McpAgentContext): Finding[] {
  const finding = (status: Finding['status'], message: string, fix?: string): Finding => ({
    status,
    check: MCP_CHECK,
    message,
    ...(fix === undefined ? {} : { fix }),
  })
  if (facts.plistXml === null) return [finding('info', 'not installed')]

  const findings: Finding[] = []
  const missing = findMissingTargets(readProgramArguments(facts.plistXml), facts.exists, [ctx.logPath])
  if (missing.length > 0) {
    findings.push(finding('error', `the definition runs files that no longer exist: ${missing.join(', ')}`, SETUP_MCP))
  }
  const { job } = facts
  if (job === null) {
    findings.push(finding('error', 'installed but not loaded in launchd', SETUP_MCP))
  } else if (job.pid === null) {
    findings.push(
      finding(
        'error',
        `loaded but not running${launchHistory(job)}`,
        `read the end of ${ctx.logPath}, fix the cause, then run ${SETUP_MCP}`,
      ),
    )
  } else {
    findings.push(finding('ok', `running (pid ${job.pid})`))
  }
  return findings
}

/** Replaces every launchd check on a host without launchd. */
export function launchdNotApplicable(platform: NodeJS.Platform): Finding {
  return {
    status: 'info',
    check: 'launch agents',
    message: `launchd checks do not apply on this host (${platform})`,
  }
}

/** " (launched 106235 times, last exit code 1)", or "" when launchd gave neither. */
function launchHistory(job: JobInfo): string {
  const parts: string[] = []
  if (job.runs != null) parts.push(`launched ${job.runs} time${job.runs === 1 ? '' : 's'}`)
  if (job.lastExitCode != null) parts.push(`last exit code ${job.lastExitCode}`)
  return parts.length === 0 ? '' : ` (${parts.join(', ')})`
}
