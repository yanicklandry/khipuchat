// Installs, or with --uninstall removes, the macOS launch agent that runs the remote
// MCP endpoint (`khipu mcp --http`) now and at each login (`khipu setup-mcp-http`).
// Every side effect is injected, so the flow runs against a temporary home.
// Importing this module does nothing; only running it touches the system.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as dotenv from 'dotenv'
import { parseRemoteMcpConfig, formatConfigError, type RemoteMcpConfig } from './remote-mcp/config'
import { formatSecretFileError, resolveSecretFiles } from './secret-files'
import { createLaunchctlClient, runCommand, type CommandRunner, type LaunchctlClient } from './sync-agent/launchctl'
import { rotateIfNeeded } from './sync-agent/log-files'
import { buildPathEnv, escapeXml } from './sync-agent/plist'
import { writeFileAtomic } from './setup-sync'
import { TOOL_DEFINITIONS } from './tool-registry'

export const MCP_HTTP_AGENT_LABEL = 'com.khipuchat.mcp-http'

/** launchd rejects a definition that is group or world writable. */
const PLIST_MODE = 0o644
const REQUIRED_NODE_MAJOR = 24

export interface McpHttpAgentLimits {
  /** launchd waits this long between restarts after the endpoint exits with an error. */
  readonly throttleIntervalSeconds: number
  /** launchd's wait between SIGTERM and SIGKILL; the endpoint drains for 10 s. */
  readonly exitTimeoutSeconds: number
  /** Rotate the log at install above this size. */
  readonly logRotateBytes: number
  readonly unloadWaitTimeoutMs: number
  /** Longest wait for /healthz to answer after registering. */
  readonly readyTimeoutMs: number
  readonly readyPollIntervalMs: number
  /** After the first healthy answer, the same process must still be serving this much later. */
  readonly stableCheckDelayMs: number
}

export const MCP_HTTP_AGENT_LIMITS: McpHttpAgentLimits = {
  throttleIntervalSeconds: 30,
  exitTimeoutSeconds: 15,
  logRotateBytes: 10_000_000,
  unloadWaitTimeoutMs: 30_000,
  readyTimeoutMs: 45_000,
  readyPollIntervalMs: 500,
  stableCheckDelayMs: 3_000,
}

export interface McpHttpAgentPaths {
  readonly projectRoot: string
  readonly nodePath: string
  readonly khipuBin: string
  readonly tsxPackageDir: string
  readonly envFile: string
  readonly plistPath: string
  readonly logPath: string
  readonly rotatedLogPath: string
}

export function resolveMcpHttpAgentPaths(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
}): McpHttpAgentPaths {
  const { projectRoot, homeDir, nodePath } = input
  const logPath = path.join(homeDir, 'Library', 'Logs', 'khipuchat-mcp-http.log')
  return {
    projectRoot,
    nodePath,
    khipuBin: path.join(projectRoot, 'bin', 'khipu'),
    tsxPackageDir: path.join(projectRoot, 'node_modules', 'tsx'),
    envFile: path.join(projectRoot, '.env'),
    plistPath: path.join(homeDir, 'Library', 'LaunchAgents', `${MCP_HTTP_AGENT_LABEL}.plist`),
    logPath,
    rotatedLogPath: `${logPath}.1`,
  }
}

function xmlString(value: string): string {
  return `<string>${escapeXml(value)}</string>`
}

/**
 * Runs `node bin/khipu mcp --http` from the project directory, so the endpoint reads that
 * directory's .env and secret files exactly as a manual start would. launchd restarts it
 * only when it exits with an error or is killed, never after a clean stop.
 */
export function buildMcpHttpAgentPlist(input: {
  readonly paths: McpHttpAgentPaths
  readonly limits: McpHttpAgentLimits
}): string {
  const { paths, limits } = input
  const programArguments = [paths.nodePath, paths.khipuBin, 'mcp', '--http']
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(MCP_HTTP_AGENT_LABEL)}

  <key>ProgramArguments</key>
  <array>
${programArguments.map((argument) => `    ${xmlString(argument)}`).join('\n')}
  </array>

  <key>WorkingDirectory</key>
  ${xmlString(paths.projectRoot)}

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${xmlString(buildPathEnv(paths.nodePath))}
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>${limits.throttleIntervalSeconds}</integer>

  <key>ExitTimeOut</key>
  <integer>${limits.exitTimeoutSeconds}</integer>

  <key>StandardOutPath</key>
  ${xmlString(paths.logPath)}
  <key>StandardErrorPath</key>
  ${xmlString(paths.logPath)}
</dict>
</plist>
`
}

/** Where the installer probes /healthz: a wildcard listen address is reached through loopback. */
export function healthUrl(config: Pick<RemoteMcpConfig, 'host' | 'port'>): string {
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host === '::' ? '::1' : config.host
  return `http://${host.includes(':') ? `[${host}]` : host}:${config.port}/healthz`
}

/**
 * The settings the agent will run with: only the project .env, because launchd does not pass
 * on variables set in a shell. Secret files are resolved the way `khipu` resolves them.
 */
export function checkAgentConfig(
  envText: string | null,
  readSecretFile?: (file: string) => string,
): { readonly ok: true; readonly config: RemoteMcpConfig } | { readonly ok: false; readonly message: string } {
  if (envText === null) return { ok: false, message: 'no .env file in the project directory' }
  const secrets = resolveSecretFiles(dotenv.parse(envText), readSecretFile)
  if (!secrets.ok) return { ok: false, message: formatSecretFileError(secrets.error) }
  const parsed = parseRemoteMcpConfig(
    secrets.env,
    TOOL_DEFINITIONS.map((tool) => tool.name),
  )
  return parsed.ok ? parsed : { ok: false, message: formatConfigError(parsed.error) }
}

export interface McpHttpAgentFacts {
  readonly platform: NodeJS.Platform
  readonly nodeVersion: string
  readonly exists: (absolutePath: string) => boolean
}

/** Reasons the agent cannot be installed; empty when it can. */
export function checkPreflight(paths: McpHttpAgentPaths, facts: McpHttpAgentFacts): string[] {
  if (facts.platform !== 'darwin') return [`launch agents need macOS (this is ${facts.platform})`]
  const problems: string[] = []
  const major = Number(/^v?(\d+)/.exec(facts.nodeVersion)?.[1])
  if (major !== REQUIRED_NODE_MAJOR) {
    problems.push(`Node ${REQUIRED_NODE_MAJOR} is required (this is ${facts.nodeVersion})`)
  }
  for (const [what, file] of [
    ['the khipu launcher', paths.khipuBin],
    ['the tsx package (run npm install)', paths.tsxPackageDir],
  ] as const) {
    if (!facts.exists(file)) problems.push(`${what} is missing: ${file}`)
  }
  return problems
}

export type HealthResult = 'ok' | 'unhealthy' | 'down'

export interface McpHttpAgentDeps {
  readonly paths: McpHttpAgentPaths
  readonly limits: McpHttpAgentLimits
  readonly facts: () => McpHttpAgentFacts
  readonly launchctl: LaunchctlClient
  /** Null when the file does not exist. */
  readonly readFile: (path: string) => string | null
  readonly writeFileAtomic: (path: string, content: string, mode: number) => void
  readonly removeFile: (path: string) => void
  readonly ensureDir: (path: string) => void
  readonly rotateLog: () => { readonly kind: string; readonly error?: string }
  readonly probeHealth: (url: string) => Promise<HealthResult>
  readonly logTail: () => readonly string[]
  readonly sleep: (ms: number) => Promise<void>
}

export type McpHttpInstallOutcome =
  | {
      readonly kind: 'installed'
      readonly pid: number | null
      readonly url: string
      readonly clients: readonly string[]
    }
  | { readonly kind: 'refused'; readonly problems: readonly string[] }
  | { readonly kind: 'failed'; readonly stage: string; readonly message: string; readonly logTail: readonly string[] }

async function stopLoadedAgent(deps: McpHttpAgentDeps): Promise<string | null> {
  const { launchctl, limits } = deps
  if (launchctl.getJob() === null) return null
  const bootout = launchctl.bootout()
  if (await launchctl.waitUntilGone(limits.unloadWaitTimeoutMs, deps.sleep)) return null
  return (
    `The running agent is still loaded after ${limits.unloadWaitTimeoutMs / 1000} s` +
    (bootout.status === 0 ? '' : `: ${bootout.stderr.trim() || `exit status ${bootout.status}`}`)
  )
}

/** Polls until /healthz answers 200, or reports why it did not. */
async function waitUntilHealthy(deps: McpHttpAgentDeps, url: string): Promise<string | null> {
  const { limits } = deps
  let waitedMs = 0
  let last: HealthResult = 'down'
  for (;;) {
    last = await deps.probeHealth(url)
    if (last === 'ok') return null
    if (waitedMs >= limits.readyTimeoutMs) break
    await deps.sleep(limits.readyPollIntervalMs)
    waitedMs += limits.readyPollIntervalMs
  }
  return last === 'unhealthy'
    ? `${url} answered but reports the archive as unavailable`
    : `${url} did not answer within ${limits.readyTimeoutMs / 1000} s`
}

export async function installMcpHttpAgent(deps: McpHttpAgentDeps): Promise<McpHttpInstallOutcome> {
  const { paths, limits, launchctl } = deps
  const problems = checkPreflight(paths, deps.facts())
  if (problems.length > 0) return { kind: 'refused', problems }

  const config = checkAgentConfig(deps.readFile(paths.envFile))
  if (!config.ok) {
    return {
      kind: 'refused',
      problems: [
        `${config.message} (checked ${paths.envFile}; the agent reads only this file, not variables set in your shell)`,
      ],
    }
  }
  const url = healthUrl(config.config)
  const fail = (stage: string, message: string): McpHttpInstallOutcome => ({
    kind: 'failed',
    stage,
    message,
    logTail: stage === 'post-check' ? deps.logTail() : [],
  })

  try {
    const stopError = await stopLoadedAgent(deps)
    if (stopError) return fail('stop-old-agent', stopError)

    // With our agent stopped, anything still answering is another process holding the port.
    if ((await deps.probeHealth(url)) !== 'down') {
      return {
        kind: 'refused',
        problems: [
          `something is already serving ${url}, probably a khipu mcp --http started by hand; stop it first`,
        ],
      }
    }

    const rotation = deps.rotateLog()
    if (rotation.kind === 'failed') return fail('rotate-log', `Could not rotate the log: ${rotation.error}`)

    deps.ensureDir(path.dirname(paths.plistPath))
    deps.ensureDir(path.dirname(paths.logPath))
    deps.writeFileAtomic(paths.plistPath, buildMcpHttpAgentPlist({ paths, limits }), PLIST_MODE)

    // Clears a "disabled" override, which would make bootstrap fail.
    const enable = launchctl.enable()
    if (enable.status !== 0) return fail('register', `launchctl enable failed: ${enable.stderr.trim()}`)
    const bootstrap = launchctl.bootstrap(paths.plistPath)
    if (bootstrap.status !== 0) return fail('register', `launchctl bootstrap failed: ${bootstrap.stderr.trim()}`)

    const notReady = await waitUntilHealthy(deps, url)
    if (notReady) return fail('post-check', notReady)
    const pid = launchctl.getJob()?.pid ?? null
    await deps.sleep(limits.stableCheckDelayMs)
    const laterPid = launchctl.getJob()?.pid ?? null
    if (laterPid !== pid || (await deps.probeHealth(url)) !== 'ok') {
      return fail('post-check', `The endpoint stopped within ${limits.stableCheckDelayMs / 1000} s of starting`)
    }
    return { kind: 'installed', pid, url, clients: config.config.clients.map((client) => client.name) }
  } catch (err) {
    return fail('install', err instanceof Error ? err.message : String(err))
  }
}

export type McpHttpUninstallOutcome =
  | { readonly kind: 'removed' }
  | { readonly kind: 'not-installed' }
  | { readonly kind: 'failed'; readonly message: string }

export async function uninstallMcpHttpAgent(deps: McpHttpAgentDeps): Promise<McpHttpUninstallOutcome> {
  const { platform } = deps.facts()
  if (platform !== 'darwin') return { kind: 'failed', message: `launch agents need macOS (this is ${platform})` }
  const loaded = deps.launchctl.getJob() !== null
  const hasPlist = deps.readFile(deps.paths.plistPath) !== null
  if (!loaded && !hasPlist) return { kind: 'not-installed' }
  try {
    const stopError = await stopLoadedAgent(deps)
    if (stopError) return { kind: 'failed', message: stopError }
    deps.removeFile(deps.paths.plistPath)
    return { kind: 'removed' }
  } catch (err) {
    return { kind: 'failed', message: err instanceof Error ? err.message : String(err) }
  }
}

export function formatInstallOutcome(
  outcome: McpHttpInstallOutcome,
  paths: McpHttpAgentPaths,
): { readonly lines: readonly string[]; readonly exitCode: 0 | 1 } {
  if (outcome.kind === 'installed') {
    return {
      exitCode: 0,
      lines: [
        'Remote MCP endpoint is installed and running. It starts again at each login.',
        `  Health:  ${outcome.url}`,
        `  Clients: ${outcome.clients.join(', ')}`,
        `  Process: ${outcome.pid ?? 'unknown'}`,
        `  Node:    ${paths.nodePath}`,
        `  Agent:   ${paths.plistPath}`,
        `  Log:     ${paths.logPath}`,
        'Run khipu setup-mcp-http again after changing MCP_ settings in .env, upgrading Node or moving the project.',
      ],
    }
  }
  if (outcome.kind === 'refused') {
    return {
      exitCode: 1,
      lines: [
        'Cannot install the remote MCP agent:',
        ...outcome.problems.map((problem) => `  - ${problem}`),
        'Nothing was changed.',
      ],
    }
  }
  return {
    exitCode: 1,
    lines: [
      `Remote MCP agent setup failed at ${outcome.stage}: ${outcome.message}`,
      `Log: ${paths.logPath}`,
      ...(outcome.logTail.length > 0 ? ['Last log lines:', ...outcome.logTail.map((line) => `  ${line}`)] : []),
    ],
  }
}

export function formatUninstallOutcome(
  outcome: McpHttpUninstallOutcome,
  paths: McpHttpAgentPaths,
): { readonly lines: readonly string[]; readonly exitCode: 0 | 1 } {
  if (outcome.kind === 'removed') {
    return { exitCode: 0, lines: [`Remote MCP agent stopped and removed (${paths.plistPath}).`] }
  }
  if (outcome.kind === 'not-installed') {
    return { exitCode: 0, lines: ['Remote MCP agent is not installed. Nothing was changed.'] }
  }
  return { exitCode: 1, lines: [`Could not remove the remote MCP agent: ${outcome.message}`] }
}

const LOG_TAIL_LINES = 20
const LOG_TAIL_WINDOW_BYTES = 64 * 1024

function readTail(file: string): readonly string[] {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const { size } = fs.fstatSync(fd)
      const start = Math.max(0, size - LOG_TAIL_WINDOW_BYTES)
      const buffer = Buffer.alloc(size - start)
      fs.readSync(fd, buffer, 0, buffer.length, start)
      return buffer.toString('utf8').split('\n').filter((line) => line.trim() !== '').slice(-LOG_TAIL_LINES)
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return []
  }
}

async function probeHealth(url: string): Promise<HealthResult> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) })
    return response.status === 200 ? 'ok' : 'unhealthy'
  } catch {
    return 'down'
  }
}

export function createMcpHttpAgentDeps(input: {
  readonly projectRoot: string
  readonly homeDir: string
  readonly nodePath: string
  readonly uid: number
  readonly run: CommandRunner
}): McpHttpAgentDeps {
  const paths = resolveMcpHttpAgentPaths(input)
  const limits = MCP_HTTP_AGENT_LIMITS
  return {
    paths,
    limits,
    facts: () => ({ platform: process.platform, nodeVersion: process.version, exists: fs.existsSync }),
    launchctl: createLaunchctlClient({ uid: input.uid, label: MCP_HTTP_AGENT_LABEL, run: input.run }),
    readFile: (file) => {
      try {
        return fs.readFileSync(file, 'utf8')
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw err
      }
    },
    writeFileAtomic,
    removeFile: (file) => fs.rmSync(file, { force: true }),
    ensureDir: (dir) => {
      fs.mkdirSync(dir, { recursive: true })
    },
    rotateLog: () => rotateIfNeeded(paths, limits.logRotateBytes),
    probeHealth,
    logTail: () => readTail(paths.logPath),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }
}

/** Installs or uninstalls and prints the report. Returns the exit status and never rejects. */
export async function runSetupMcpHttp(
  argv: readonly string[],
  createDeps: () => McpHttpAgentDeps,
  output: Pick<Console, 'log' | 'error'>,
): Promise<0 | 1> {
  const unknown = argv.filter((arg) => arg !== '--uninstall')
  if (unknown.length > 0) {
    output.error(`khipu setup-mcp-http: unknown argument ${JSON.stringify(unknown[0])}. Usage: khipu setup-mcp-http [--uninstall]`)
    return 1
  }
  try {
    const deps = createDeps()
    const { lines, exitCode } = argv.includes('--uninstall')
      ? formatUninstallOutcome(await uninstallMcpHttpAgent(deps), deps.paths)
      : formatInstallOutcome(await installMcpHttpAgent(deps), deps.paths)
    for (const line of lines) {
      if (exitCode === 0) output.log(line)
      else output.error(line)
    }
    return exitCode
  } catch (err) {
    output.error(`khipu setup-mcp-http failed: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
}

if (require.main === module) {
  void runSetupMcpHttp(
    process.argv.slice(2),
    () =>
      createMcpHttpAgentDeps({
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
