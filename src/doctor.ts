// `khipu doctor`: one read-only health check of the install. Facts are gathered
// through DoctorDeps, checks are pure, and the report decides the exit status.
// Importing this module does nothing; only running it reads the system.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as dotenv from 'dotenv'
import { resolveArchiveKey } from './archive-key'
import { resolveDbPath } from './db-path'
import { DeploymentConfigError, detectHostCapabilities } from './deployment'
import { checkMcpAgent, checkSyncAgent, launchdNotApplicable, syncAgentLayout, type SyncAgentLayout } from './doctor/agent-checks'
import { checkAgentNode, checkCredentials, checkLogSize, checkNodeVersion } from './doctor/environment-checks'
import { checkFacebookDirect } from './doctor/facebook-checks'
import { checkSlackSkips } from './doctor/slack-checks'
import { loadRegistry } from './account-registry'
import { selectedFacebookBackend } from './platforms/facebook/backend-select'
import { agentLabel, bridgeBinary, readBridgeStatus, stateDirFor, stateFiles } from './platforms/facebook/direct/paths'
import { formatReport } from './doctor/report'
import {
  TAIL_BYTES,
  checkAccountErrors,
  checkSupervisorHistory,
  parseAccountStatuses,
  parseSupervisorEvents,
  sanitizeLogMessage,
  type AccountStatus,
} from './doctor/sync-log'
import type { Finding } from './doctor/types'
import { DEFAULT_STALE_HOURS, DOCTOR_USAGE } from './doctor/usage'
import { hostRefusal } from './platform-capabilities'
import { pluginFindings, withPluginDefaultAccounts } from './doctor/plugin-checks'
import { createPlatformRegistryForEnv, registryFromReport, type PlatformRegistry } from './plugins/platform-registry'
import { quarantineSettings } from './platforms/chat-quarantine-settings'
import { MCP_HTTP_AGENT_LABEL, resolveMcpHttpAgentPaths } from './remote-mcp/agent-paths'
import { formatSecretFileError, resolveSecretFiles } from './secret-files'
import { createLaunchctlClient, runCommand, type CommandRunner } from './sync-agent/launchctl'
import { readProgramArguments } from './sync-agent/plist'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from './sync-agent/settings'
import type * as ArchiveChecksModule from './doctor/archive-checks'

export type ArchiveChecks = Pick<typeof ArchiveChecksModule, 'checkFreshness' | 'checkQuarantine' | 'listConfiguredAccounts' | 'openArchive'>

const CONFIG_FILE = 'khipu.config.json'

const HOUR_MS = 3_600_000

export interface DoctorDeps {
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
  readonly execPath: string
  readonly uid: number
  /** The project this doctor belongs to. */
  readonly projectRoot: string
  readonly homeDir: string
  /**
   * Where khipu.config.json and .env are read: the current folder when it has
   * either (as for `khipu sync`), otherwise the project, so cron needs no cd.
   */
  readonly cwd: string
  /** The process environment plus that folder's .env (the process wins); a copy. */
  readonly env: NodeJS.ProcessEnv
  /** The process environment alone: the archive path, like the daemon's, never comes from that .env. */
  readonly launchEnv: NodeJS.ProcessEnv
  readonly now: () => Date
  /** Null when the file does not exist; throws for any other read failure. */
  readonly readFile: (file: string) => string | null
  /** Null when the file does not exist or cannot be checked. */
  readonly fileSize: (file: string) => number | null
  /** The last maxBytes of the file from a line start; null when it cannot be read. */
  readonly readTail: (file: string, maxBytes: number) => string | null
  readonly exists: (file: string) => boolean
  /** Runs only `launchctl print`, `ps` and `<node> --version`. */
  readonly run: CommandRunner
  /** Rejects when the native SQLite module cannot load. */
  readonly loadArchiveChecks: () => Promise<ArchiveChecks>
  /** Loads khipu.plugins.json for this env (beside the archive, or KHIPU_PLUGINS_CONFIG). */
  readonly loadPlatforms: (env: NodeJS.ProcessEnv) => PlatformRegistry
}

const NO_PLUGINS: PlatformRegistry = registryFromReport({
  listPath: 'khipu.plugins.json',
  listPresent: false,
  ignoredByProfile: false,
  loaded: [],
  skipped: [],
})

export type DoctorArgs =
  | { readonly kind: 'run'; readonly staleHours: number }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string }

export function parseDoctorArgs(argv: readonly string[]): DoctorArgs {
  let staleHours = DEFAULT_STALE_HOURS
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return { kind: 'help' }
    let value: string | undefined
    if (arg === '--stale-hours') {
      index += 1
      value = argv[index]
    } else if (arg.startsWith('--stale-hours=')) {
      value = arg.slice('--stale-hours='.length)
    } else {
      return { kind: 'error', message: `Unknown option: "${arg}"` }
    }
    const hours = value === undefined || value.trim() === '' ? NaN : Number(value)
    if (!Number.isFinite(hours) || hours <= 0) {
      return { kind: 'error', message: '--stale-hours needs a positive number of hours' }
    }
    staleHours = hours
  }
  return { kind: 'run', staleHours }
}

interface Output {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

/** Runs every check and prints the report. Returns the exit status; never rejects. */
export async function runDoctor(argv: readonly string[], deps: DoctorDeps, output: Output): Promise<number> {
  const args = parseDoctorArgs(argv)
  if (args.kind === 'help') {
    output.out(DOCTOR_USAGE)
    return 0
  }
  if (args.kind === 'error') {
    output.err(`${args.message}\n\n${DOCTOR_USAGE}`)
    return 2
  }

  const staleMs = args.staleHours * HOUR_MS
  const now = deps.now()
  const findings: Finding[] = []
  const guard = async (check: string, collect: () => Finding[] | Promise<Finding[]>): Promise<void> => {
    try {
      findings.push(...(await collect()))
    } catch (err) {
      findings.push({ status: 'error', check, message: `check failed: ${sanitizeLogMessage(errorText(err))}` })
    }
  }

  // Secret files (<NAME>_FILE) count as set, as they do for the daemon.
  let env = deps.env
  await guard('secret files', () => {
    const secrets = resolveSecretFiles(deps.env)
    if (secrets.ok) {
      env = secrets.env
      return []
    }
    return [{ status: 'error', check: 'secret files', message: formatSecretFileError(secrets.error) }]
  })

  // Plugin platforms count as known platforms in the checks below.
  let platforms: PlatformRegistry = NO_PLUGINS
  await guard('plugins', () => {
    platforms = deps.loadPlatforms(env)
    return pluginFindings(platforms.report)
  })

  const syncPaths = resolveSyncAgentPaths({ projectRoot: deps.projectRoot, homeDir: deps.homeDir, nodePath: deps.execPath })
  const configPath = path.join(deps.cwd, CONFIG_FILE)
  let layout: SyncAgentLayout | null = null
  let statuses: ReadonlyMap<string, AccountStatus> | null = null

  await guard('node', () => [checkNodeVersion(deps.nodeVersion)])

  if (deps.platform === 'darwin') {
    await guard('sync agent', () => {
      const plistXml = deps.readFile(syncPaths.plistPath)
      layout = plistXml === null ? null : syncAgentLayout(readProgramArguments(plistXml))
      const launchctl = createLaunchctlClient({ uid: deps.uid, label: SYNC_AGENT_LABEL, run: deps.run })
      const job = launchctl.getJob()
      const daemonScript = layout?.daemonScript ?? syncPaths.daemonScript
      const daemonPid = job?.pid == null ? null : launchctl.findDaemonPid(job.pid, daemonScript)
      return checkSyncAgent(
        { plistXml, job, daemonPid, exists: deps.exists },
        { plistPath: syncPaths.plistPath, defaultLogPath: syncPaths.logPath, projectRoot: deps.projectRoot },
      )
    })
    await guard('node', () => {
      const nodePath = layout?.nodePath
      // Only a Node binary is run, and only with --version.
      if (nodePath === undefined || !path.basename(nodePath).startsWith('node') || !deps.exists(nodePath)) return []
      const result = deps.run(nodePath, ['--version'])
      return checkAgentNode(nodePath, result.status === 0 ? result.stdout : null)
    })
    await guard('remote MCP agent', () => {
      const mcpPaths = resolveMcpHttpAgentPaths({ projectRoot: deps.projectRoot, homeDir: deps.homeDir, nodePath: deps.execPath })
      const plistXml = deps.readFile(mcpPaths.plistPath)
      const job =
        plistXml === null ? null : createLaunchctlClient({ uid: deps.uid, label: MCP_HTTP_AGENT_LABEL, run: deps.run }).getJob()
      return checkMcpAgent(
        { plistXml, job, daemonPid: null, exists: deps.exists },
        { plistPath: mcpPaths.plistPath, logPath: mcpPaths.logPath },
      )
    })
  } else {
    findings.push(launchdNotApplicable(deps.platform))
  }

  // The agent's own log when its definition names one.
  const logPath = (layout as SyncAgentLayout | null)?.logPath ?? syncPaths.logPath
  await guard('sync log', () => {
    const tail = deps.readTail(logPath, TAIL_BYTES)
    if (tail === null) {
      const status = deps.platform === 'darwin' ? 'warn' : 'info'
      return [{ status, check: 'sync log', message: `cannot read the Sync log at ${logPath}` }]
    }
    statuses = parseAccountStatuses(tail)
    const agentNodePath = (layout as SyncAgentLayout | null)?.nodePath ?? deps.execPath
    return [
      ...checkSupervisorHistory(parseSupervisorEvents(tail), now, staleMs),
      ...checkAccountErrors(statuses, { agentNodePath, uid: deps.uid }),
    ]
  })
  await guard('log size', () => [
    checkLogSize({
      logPath,
      logBytes: deps.fileSize(logPath),
      rotatedBytes: deps.fileSize(`${logPath}.1`),
      totalLimitBytes: SYNC_AGENT_LIMITS.logTotalLimitBytes,
    }),
  ])
  await guard('credentials', () => {
    let configText: string | null = null
    let configReadError: string | null = null
    try {
      configText = deps.readFile(configPath)
    } catch (err) {
      configReadError = errorCode(err)
    }
    return checkCredentials({ configText, configReadError, env, pluginPlatforms: platforms.pluginPlatforms() })
  })
  await guard('facebook', () => {
    if (selectedFacebookBackend(env) !== 'direct') return []
    const registry = loadRegistry(configPath, env)
    const listed = registry.listAccounts('facebook')
    const accounts = (listed.length > 0 ? listed : ['default']).map((account) => {
      const fields = listed.includes(account) ? registry.credentialsFor('facebook', account).fields : {}
      const stateDir = stateDirFor(account, fields, env, deps.homeDir)
      return {
        account,
        stateDir,
        signedIn: deps.exists(stateFiles(stateDir).cookies),
        status: readBridgeStatus(stateDir),
        agentLabel: agentLabel(account),
      }
    })
    const binary = bridgeBinary(env)
    return checkFacebookDirect({ backend: 'direct', binary, built: deps.exists(binary), listed: listed.length > 0, accounts, now })
  })
  await guard('freshness', async () => {
    let archive: ArchiveChecks
    try {
      archive = await deps.loadArchiveChecks()
    } catch (err) {
      return [
        {
          status: 'error',
          check: 'node',
          message: `the native SQLite module cannot load, so the archive was not checked: ${sanitizeLogMessage(firstLine(errorText(err)))}`,
          fix: 'switch to Node 24 (nvm use 24), then run npm ci in the project',
        },
      ]
    }
    const dbPath = resolveDbPath({ env: deps.launchEnv, cwd: deps.cwd })
    const opened = archive.openArchive(dbPath, resolveArchiveKey(env))
    if (opened.kind === 'failed') return [opened.finding]
    try {
      const known = statuses as ReadonlyMap<string, AccountStatus> | null
      const accounts = withPluginDefaultAccounts(archive.listConfiguredAccounts(configPath, env, platforms.syncedPlatforms()), platforms, env)
      return [
        ...archive.checkFreshness({
          accounts,
          reader: opened.reader,
          now,
          staleMs,
          hostRefusal: (platform) => hostRefusalOrMessage(platform, env, deps.platform, platforms),
          logStatus: (subject) => known?.get(subject),
        }),
        ...archive.checkQuarantine({ accounts, reader: opened.reader, now, settings: quarantineSettings(env) }),
        ...checkSlackSkips({ accounts, reader: opened.reader, now }),
      ]
    } finally {
      opened.reader.close()
    }
  })

  const report = formatReport(findings)
  for (const line of report.lines) output.out(line)
  return report.exitCode
}

function hostRefusalOrMessage(
  platform: Parameters<typeof hostRefusal>[0],
  env: NodeJS.ProcessEnv,
  os: NodeJS.Platform,
  platforms: PlatformRegistry,
): string | null {
  try {
    return hostRefusal(platform, { env, host: detectHostCapabilities(env, os), platforms })
  } catch (err) {
    if (err instanceof DeploymentConfigError) return err.message
    throw err
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): string {
  return typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : errorText(err)
}

function firstLine(text: string): string {
  return text.split('\n')[0]
}

// ── The real system ──────────────────────────────────────────────────────────

function readFileIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** The end of a file without reading the rest; drops a leading partial line. */
export function readFileTail(file: string, maxBytes: number): string | null {
  let fd: number
  try {
    fd = fs.openSync(file, 'r')
  } catch {
    return null
  }
  try {
    const { size } = fs.fstatSync(fd)
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    let filled = 0
    while (filled < buffer.length) {
      const read = fs.readSync(fd, buffer, filled, buffer.length - filled, start + filled)
      if (read === 0) break
      filled += read
    }
    const text = buffer.toString('utf8', 0, filled)
    if (start === 0) return text
    const newline = text.indexOf('\n')
    return newline === -1 ? '' : text.slice(newline + 1)
  } catch {
    return null
  } finally {
    fs.closeSync(fd)
  }
}

export function createDoctorDeps(): DoctorDeps {
  const projectRoot = path.join(__dirname, '..')
  const here = process.cwd()
  const hasSettings = [CONFIG_FILE, '.env'].some((name) => fs.existsSync(path.join(here, name)))
  const cwd = hasSettings ? here : projectRoot
  let dotEnv: Record<string, string> = {}
  try {
    dotEnv = dotenv.parse(readFileIfPresent(path.join(cwd, '.env')) ?? '')
  } catch {
    // An unreadable .env leaves only the process environment; the checks report what is missing.
  }
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    execPath: process.execPath,
    uid: process.getuid?.() ?? 0,
    projectRoot,
    homeDir: os.homedir(),
    cwd,
    env: { ...dotEnv, ...process.env },
    launchEnv: { ...process.env },
    now: () => new Date(),
    readFile: readFileIfPresent,
    fileSize: (file) => {
      try {
        return fs.statSync(file, { throwIfNoEntry: false })?.size ?? null
      } catch {
        return null
      }
    },
    readTail: readFileTail,
    exists: (file) => fs.existsSync(file),
    run: runCommand,
    loadArchiveChecks: async () => {
      const archive = await import('./doctor/archive-checks')
      archive.probeNativeModule()
      return archive
    },
    loadPlatforms: (env) => createPlatformRegistryForEnv(env, cwd),
  }
}

if (require.main === module) {
  void runDoctor(process.argv.slice(2), createDoctorDeps(), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then((code) => {
    process.exitCode = code
  })
}
