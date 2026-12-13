// The presence reporter as a per-user LaunchAgent, through the shared launchd helper (D9).
// The job definition carries no environment and no secret (4.4): the reporter reads the
// project .env from its working directory.
import * as os from 'node:os'
import * as path from 'node:path'
import {
  installLaunchAgent,
  launchAgentStatus,
  uninstallLaunchAgent,
  buildLaunchdPlist,
  type LaunchdDeps,
  type LaunchdJob,
} from '../launchd-plist'
import { resolveReporterConfig } from './config'
import {
  coreLocationSearchPaths,
  describeCoreLocationError,
  findCoreLocationCli,
  runCoreLocation,
} from './corelocation'
import { isLoopbackHost } from './reporter'
import { PresenceConfigError } from './types'

export const AGENT_LABEL = 'com.khipuchat.presence-reporter'
export const AGENT_LOG_NAME = 'khipuchat-presence.log'
const PROJECT_ROOT = path.resolve(__dirname, '..', '..')

export interface AgentPlistInput {
  /** process.execPath */
  readonly nodePath: string
  readonly tsxPath: string
  /** src/presence/cli.ts */
  readonly cliScript: string
  /** WorkingDirectory, so dotenv finds .env */
  readonly projectRoot: string
  /** absolute, passed as --corelocation <path> */
  readonly coreLocationBin: string
  /** divisor of 60 */
  readonly intervalMin: number
  /** ~/Library/Logs/khipuchat-presence.log */
  readonly logPath: string
}

/** Pure. The presence job: calendar entries every interval step, Aqua only, no environment (4.1, 4.4). */
export function agentJob(input: AgentPlistInput): LaunchdJob {
  const minutes: { Minute: number }[] = []
  for (let m = 0; m < 60; m += input.intervalMin) minutes.push({ Minute: m })
  return {
    label: AGENT_LABEL,
    programArguments: [input.nodePath, input.tsxPath, input.cliScript, 'report', '--corelocation', input.coreLocationBin],
    workingDirectory: input.projectRoot,
    startCalendarInterval: minutes,
    runAtLoad: true,
    sessionType: 'Aqua',
    processType: 'Background',
    stdoutPath: input.logPath,
    stderrPath: input.logPath,
  }
}

/** Pure. buildLaunchdPlist(agentJob(input)). */
export function buildAgentPlist(input: AgentPlistInput): string {
  return buildLaunchdPlist(agentJob(input))
}

export type AgentResult =
  | { readonly ok: true; readonly action: 'installed' | 'replaced' | 'removed' | 'absent' }
  | {
      readonly ok: false
      readonly reason: 'not-macos' | 'permission-denied' | 'location-failed' | 'launchctl-failed' | 'config'
      readonly message: string
    }

export interface AgentDeps extends LaunchdDeps {
  readonly locate?: (bin: string) => ReturnType<typeof runCoreLocation>
  readonly env?: NodeJS.ProcessEnv
  /** binary lookup seam for tests */
  readonly exists?: (p: string) => boolean
  readonly nodePath?: string
  readonly projectRoot?: string
}

const NOT_MACOS = 'The laptop agent runs only on macOS; nothing was changed.'

export function agentLogPath(home: string = os.homedir()): string {
  return path.join(home, 'Library', 'Logs', AGENT_LOG_NAME)
}

export async function installAgent(deps: AgentDeps = {}): Promise<AgentResult> {
  if ((deps.platform ?? process.platform) !== 'darwin') return { ok: false, reason: 'not-macos', message: NOT_MACOS }
  const env = deps.env ?? process.env
  let cfg
  try {
    cfg = resolveReporterConfig(env)
  } catch (err) {
    if (err instanceof PresenceConfigError) return { ok: false, reason: 'config', message: err.problems.join('\n') }
    throw err
  }
  const url = new URL(cfg.url)
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return { ok: false, reason: 'config', message: 'KHIPU_PRESENCE_URL must use https:// (plain http only for localhost)' }
  }
  const bin = findCoreLocationCli(cfg.coreLocationBin, deps.exists, env['PATH'])
  if (bin === null) {
    const searched = coreLocationSearchPaths(cfg.coreLocationBin, env['PATH'])
    return { ok: false, reason: 'location-failed', message: describeCoreLocationError({ kind: 'not-found', searched }) }
  }

  // Foreground lookup first, so macOS can ask for location permission (4.2).
  const located = await (deps.locate ?? ((b: string) => runCoreLocation(b)))(bin)
  if (!located.ok) {
    return {
      ok: false,
      reason: located.error.kind === 'denied' ? 'permission-denied' : 'location-failed',
      message: describeCoreLocationError(located.error),
    }
  }

  const root = deps.projectRoot ?? PROJECT_ROOT
  const job = agentJob({
    nodePath: deps.nodePath ?? process.execPath,
    tsxPath: path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    cliScript: path.join(root, 'src', 'presence', 'cli.ts'),
    projectRoot: root,
    coreLocationBin: bin,
    intervalMin: cfg.intervalMin,
    logPath: agentLogPath(deps.home),
  })
  const result = installLaunchAgent(job, deps)
  if (!result.ok) {
    return { ok: false, reason: result.reason === 'invalid-job' ? 'config' : result.reason, message: result.message }
  }
  return { ok: true, action: result.action }
}

export function uninstallAgent(deps: AgentDeps = {}): AgentResult {
  const result = uninstallLaunchAgent(AGENT_LABEL, deps)
  if (!result.ok) return { ok: false, reason: result.reason, message: result.reason === 'not-macos' ? NOT_MACOS : result.message }
  return { ok: true, action: result.action }
}

export function agentStatus(deps: AgentDeps = {}): { readonly installed: boolean; readonly plistPath: string } {
  return launchAgentStatus(AGENT_LABEL, deps)
}
