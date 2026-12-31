import { spawn } from 'child_process'
import * as path from 'path'
import { projectDotEnv, readEnvFileIfPresent, type ReadEnvFile } from './project-env'
import { PLATFORMS } from './sync-all'
import { loadRegistry } from './account-registry'
import { ASK_USAGE } from './ask-usage'
import { DOCTOR_USAGE } from './doctor/usage'
import { TRIAGE_USAGE } from './triage/usage'
import { NOTIFY_USAGE } from './notify/usage'
import { ACTIONS_USAGE } from './actions/usage'
import { DeploymentConfigError } from './deployment'
import { hostRefusal } from './platform-capabilities'
import { initPlatformRegistry, type PlatformRegistry } from './plugins/platform-registry'
import type { LoadReport } from './plugins/loader'
import { BUILTIN_PLATFORMS, isImportOnlyPlatform, type ImportOnlyPlatform } from './platforms/types'
import { DEFAULT_QUARANTINE_AFTER_HOURS, DEFAULT_QUARANTINE_AFTER_RUNS, DEFAULT_QUARANTINE_RETRY_HOURS } from './platforms/chat-quarantine-settings'
import { formatSecretFileError, isSecretName, resolveSecretFiles } from './secret-files'
import type { SecretFileResult } from './secret-files'
import type { Platform } from './db'

// ── Types ──────────────────────────────────────────────────────────────────────

export interface CommandResolution {
  readonly kind: 'run' | 'help' | 'error'
  readonly script?: string
  readonly args?: readonly string[]
  readonly message?: string
  readonly exitCode?: number
}

export interface ResolveDeps {
  /** Configured account names for a platform; defaults to a loadRegistry-backed impl. */
  listAccounts(platform: string): readonly string[]
  /** Why this host cannot run the platform, or null; reported instead of an unknown account. */
  hostRefusal?(platform: Platform): string | null
  /**
   * Loaded plugin platform names. Called only for a name that is not built in (or for
   * `sync --help`), so built-in commands never load plugin code.
   */
  pluginPlatforms?(): readonly string[]
  /** A hint appended to "Unknown platform" when a plugin list is ignored or has skips. */
  pluginHint?(): string | null
}

// ── Constants ──────────────────────────────────────────────────────────────────

const PROJECT_ROOT = path.join(__dirname, '..')
const TSX_BIN = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'tsx')
const SRC = path.join(PROJECT_ROOT, 'src')

// Operational subcommand => relative script path (from src/)
const OPERATIONAL_SCRIPTS: Record<string, string> = {
  'mcp':          'mcp.ts',
  'ask':          'ask.ts',
  'web':          'web/server.ts',
  'setup-claude': 'setup-claude.ts',
  'setup-sync':   'setup-sync.ts',
  'setup-mcp-http': 'setup-mcp-http.ts',
  'setup-env':    'setup-env.ts',
  'index':        'index-embeddings.ts',
  'ingress':      'ingress/server.ts',
  'backup':       'backup.ts',
  'slack':        'platforms/slack/cli.ts',
  'facebook':     'platforms/facebook/direct/cli.ts',
  'presence':     'presence/cli.ts',
  'doctor':       'doctor.ts',
  'triage':       'cli-entries/triage-cli.ts',
  'notify':       'cli-entries/notify-cli.ts',
  'action':       'actions/cli.ts',
}

// Query subcommands forwarded wholesale to src/cli.ts
const QUERY_COMMANDS = new Set([
  'search',
  'semantic-search',
  'semantic-contacts',
  'list-chats',
  'find-chat',
  'messages',
  'summary',
])

const PLATFORM_SET = new Set<string>(PLATFORMS)

/** The answer to `khipu sync` for each platform that only an import command fills. */
const IMPORT_ONLY_ANSWERS: Readonly<Record<ImportOnlyPlatform, string>> = {
  linkedin: 'LinkedIn is imported, not synced. Run: khipu import linkedin-export <folder-or-zip>',
}

// import <target> => relative script path (from src/)
const IMPORT_SCRIPTS: Record<string, string> = {
  'zalo-history': 'platforms/zalo/history/cli.ts',
  'facebook-export': 'platforms/facebook/export/cli.ts',
  'signal-daemon-log': 'platforms/signal/log-import/cli.ts',
  'linkedin-export': 'platforms/linkedin/export/cli.ts',
}

// ── Help text ─────────────────────────────────────────────────────────────────

const USAGE = `
Usage: khipu <command> [args]

Operational commands:
  mcp [--http]               Start the MCP server (stdio, or remote HTTP on port 3335)
  web                        Start the web UI (port 3333)
  sync                       Show sync status for all platforms
  sync all [--once] [--force] Run the sync daemon
  sync <platform>[@account]  Sync a specific platform or account
  setup-claude               Run Claude Desktop setup
  setup-sync                 Install the macOS background sync agent
  setup-mcp-http [--uninstall] Run the remote MCP endpoint at login (macOS)
  setup-env                  Interactively fill .env (missing credentials)
  index                      Index embeddings
  ingress                    Start the authenticated ingress server (port 3334)
  backup [--out <path>]      Write a verified snapshot of the archive
  slack login                Capture Slack session tokens for every signed-in workspace
  slack status               Show Slack workspace health and sync progress
  facebook login|status|agent-plist
                             Direct (Beeper-free) Facebook backend: sign in, health, launchd agent
  doctor [--stale-hours <n>] Check the sync agent, freshness, errors and setup (read-only)
  import zalo-history        Import DM history from the Zalo PC desktop app (macOS)
  import facebook-export <folder|zip...>
                             Import Messenger history from Facebook's own exports
  import signal-daemon-log [<file>] [--dry-run]
                             Recover Signal messages from a signal-cli daemon log
  import linkedin-export <folder-or-zip>
                             Import LinkedIn messages from LinkedIn's own data export
  presence [status|report|install-agent|uninstall-agent|forget]
                             Phone and laptop location: together or apart, place, local time
  triage [test|replay|log|show|status|feedback]
                             Rule and model triage of new messages (see docs/TRIAGE.md)
  notify [status|log|test]   Important-message alerts: ntfy, Pushover, Telegram bot (see docs/NOTIFY.md)
  action [check|list|log|show|run|approve|cancel]
                             Allowlisted actions: run, approve and inspect (see docs/ACTIONS.md)

Query commands:
  ask "<question>" Ask an LLM (local Ollama by default) about your archive (use --help for options)
  search <query>   Keyword search (use --help for options)
  list chats       List all chats (use --help for options)
  list messages    List archive messages (use --help for options)
`.trim()

const SUBCOMMAND_USAGE: Record<string, string> = {
  triage: TRIAGE_USAGE,
  notify: NOTIFY_USAGE,
  action: ACTIONS_USAGE,

  mcp: `Usage: khipu mcp [--http]

Without flags, serve MCP over stdio for local clients (Claude Desktop, Claude Code).

  --http   Serve the same tools over Streamable HTTP for cloud clients (default 127.0.0.1:3335).
           Needs at least one MCP_TOKEN_<CLIENT> (32+ characters) in the environment or .env.
           Optional: MCP_TOOLS_<CLIENT>, MCP_HTTP_HOST, MCP_HTTP_PORT, MCP_ALLOWED_ORIGINS.

See docs/REMOTE-MCP.md for publishing through Tailscale Funnel or Cloudflare Tunnel.`.trim(),

  'setup-sync': `Usage: khipu setup-sync

Install the macOS background sync agent, which runs the continuous sync daemon now and
at each login. macOS only. Takes no options and requires Node 24.

The agent runs from this project directory and logs to ~/Library/Logs/khipuchat-sync.log.
Run this again to replace a broken agent, after a Node upgrade or after moving the project.`.trim(),

  'setup-mcp-http': `Usage: khipu setup-mcp-http [--uninstall]

Install a macOS launch agent that runs "khipu mcp --http" now and at each login, and
restarts it if it exits with an error. macOS only. Requires Node 24.

The agent runs from this project directory and reads only its .env (not your shell), so the
MCP_TOKEN_<CLIENT> settings must be there. Logs go to ~/Library/Logs/khipuchat-mcp-http.log.
Run this again after changing MCP_ settings, upgrading Node or moving the project.

  --uninstall   Stop the agent and remove it

See docs/REMOTE-MCP.md for publishing the endpoint through a tunnel.`.trim(),

  ingress: `Usage: khipu ingress

Start the HTTP ingress server (default 127.0.0.1:3334). Needs INGRESS_TOKEN (32+
characters). Optional: INGRESS_HOST, INGRESS_PORT.`.trim(),

  slack: `Usage: khipu slack <command>

Commands:
  login [--account <name>] [--from-desktop] [--print]
                 Capture and validate Slack session tokens (all signed-in workspaces)
  status [--verbose]
                 Show each Slack workspace's health, tiers and history import progress`,
  facebook: `Usage: khipu facebook <command>

Commands for the direct (Beeper-free) Facebook backend, FACEBOOK_BACKEND=direct.

  login --cookies <file> [--account <name>]
                 Sign fbbridge in with cookies copied from facebook.com (c_user, xs, datr)
                 and register its encrypted-chat device
  status         Show each account's bridge state and what is waiting to be synced
  agent-plist [--account <name>]
                 Print a launchd agent that keeps "fbbridge run" going

See the Facebook section of README.md.`.trim(),
  presence: `Usage: khipu presence [status] [--json] [--precise]
       khipu presence report [--corelocation <path>]
       khipu presence install-agent
       khipu presence uninstall-agent
       khipu presence forget [--yes]

  status            Where the phone and laptop are: together or apart, place, local time,
                    and how fresh each device's last fix is (the default). Coarse by default.
    --json          Print the same structure the get_presence tool returns
    --precise       Include coordinates and accuracy (operator output only)
  report            Send one laptop location fix to the server (macOS, needs CoreLocationCLI,
                    KHIPU_PRESENCE_URL and KHIPU_PRESENCE_TOKEN)
  install-agent     Install the macOS agent that reports the laptop every 5 minutes and on wake
  uninstall-agent   Stop and remove that agent
  forget            Delete every stored location fix (asks first; --yes to skip the question)

See docs/PRESENCE.md.`.trim(),

  backup: `Usage: khipu backup [--out <path>]

Write a verified snapshot of the archive, also while other services are using it.

  --out <path>  File to write; must not exist (default: backups/ next to the archive)`.trim(),

  import: `Usage: khipu import <target> [options]

Targets:
  zalo-history       Import DM history from the Zalo PC desktop app (macOS)
  facebook-export    Import Messenger history from Facebook's own exports (folder or zips)
  signal-daemon-log  Recover Signal messages from a signal-cli daemon log
  linkedin-export    Import LinkedIn messages from LinkedIn's own data export (folder or zip)

Run "khipu import zalo-history --help" (or another target) for options.`.trim(),

  ask: ASK_USAGE,

  doctor: DOCTOR_USAGE,

  search: `Usage: khipu search <query> [options]

Options:
  --platform <p>    Filter by platform (${BUILTIN_PLATFORMS.join(', ')})
  --account <a>     Filter by account name
  --since <date>    Filter since date (YYYY-MM-DD)
  --until <date>    Filter until date (YYYY-MM-DD)
  --type <t>        Filter by message type
  --limit <n>       Max results (default 100)`.trim(),

  list: `Usage: khipu list <chats|messages> [options]

Subcommands:
  chats      List all chats
  messages   List messages from the archive

Options:
  --platform <p>    Filter by platform
  --account <a>     Filter by account name
  --since <date>    Filter since date (YYYY-MM-DD)
  --until <date>    Filter until date (YYYY-MM-DD)
  --type <t>        Filter by type
  --limit <n>       Max results (default 50)`.trim(),

  sync: `Usage: khipu sync [all | <platform>[@<account>]] [options]

Subcommands:
  (none)             Show sync status for all configured platforms
  all                Run the sync daemon (all platforms, all accounts)
  <platform>         Sync a single platform (${PLATFORMS.join(', ')})
  <platform>@<acct>  Sync a specific account on a platform

Options:
  --once                Run one pass and exit (with sync all)
  --force               Full re-read + embeddings rebuild
  --retry-quarantined   Retry quarantined chats now (Telegram, Signal, Facebook; not with --force)
  --forget-quarantined  Drop quarantined and failing chats that are gone for good, then sync

A chat that fails ${DEFAULT_QUARANTINE_AFTER_RUNS} runs in a row over at least ${DEFAULT_QUARANTINE_AFTER_HOURS} h is quarantined: later runs
skip it so the account sync time can move, retry it every ${DEFAULT_QUARANTINE_RETRY_HOURS} h, and fetch what it missed
once it recovers. Change with KHIPU_QUARANTINE_AFTER_RUNS (0 = off), KHIPU_QUARANTINE_AFTER_HOURS
and KHIPU_QUARANTINE_RETRY_HOURS.`.trim(),
}

// ── Pure resolver ─────────────────────────────────────────────────────────────

const SYNC_ENTRY = path.join(SRC, 'plugins', 'sync-entry.ts')

/** Synced built-in names, then loaded plugin names (loaded only on demand). */
function knownPlatforms(deps: ResolveDeps | undefined): readonly string[] {
  return [...PLATFORMS, ...(deps?.pluginPlatforms?.() ?? [])]
}

function unknownPlatform(name: string, deps: ResolveDeps | undefined): CommandResolution {
  return {
    kind: 'error',
    message: withHint(`Unknown platform: "${name}". Known platforms: ${knownPlatforms(deps).join(', ')}`, deps),
    exitCode: 1,
  }
}

function withHint(message: string, deps: ResolveDeps | undefined): string {
  const hint = deps?.pluginHint?.() ?? null
  return hint === null ? message : `${message}\n${hint}`
}

/** Says why a listed plugin may be missing: ignored by the profile, or skipped at load. */
export function pluginHintFor(report: LoadReport): string | null {
  if (report.ignoredByProfile) return report.listPresent ? 'Plugins are ignored in the server deployment.' : null
  if (report.skipped.length === 0) return null
  const n = report.skipped.length
  return `${n} plugin${n === 1 ? ' was' : 's were'} skipped; run "khipu doctor" to see why.`
}

function isPluginPlatform(name: string, deps: ResolveDeps | undefined): boolean {
  return !PLATFORM_SET.has(name) && (deps?.pluginPlatforms?.() ?? []).includes(name)
}

function syncUsage(deps: ResolveDeps | undefined): string {
  const plugins = deps?.pluginPlatforms?.() ?? []
  const base = SUBCOMMAND_USAGE['sync'] ?? ''
  return plugins.length === 0 ? base : `${base}\n\nPlugin platforms: ${plugins.join(', ')}`
}

export function resolveCommand(argv: readonly string[], deps?: ResolveDeps): CommandResolution {
  const [sub, ...subRest] = argv

  // No subcommand or root help flag
  if (!sub || sub === '--help' || sub === '-h') {
    return { kind: 'help', message: USAGE, exitCode: 0 }
  }

  // Per-subcommand --help: detect -h/--help as first arg after subcommand
  const isHelpFlag = subRest[0] === '--help' || subRest[0] === '-h'
  if (isHelpFlag) {
    if (sub === 'sync') return { kind: 'help', message: syncUsage(deps), exitCode: 0 }
    const subUsage = SUBCOMMAND_USAGE[sub]
    if (subUsage) {
      return { kind: 'help', message: subUsage, exitCode: 0 }
    }
    // Unknown subcommand + --help => error
    return { kind: 'error', message: `Unknown command: "${sub}".\n\n${USAGE}`, exitCode: 1 }
  }

  const arg = subRest[0]

  // Operational subcommand
  const opScript = OPERATIONAL_SCRIPTS[sub]
  if (opScript) {
    return {
      kind: 'run',
      script: path.join(SRC, opScript),
      args: argv.slice(1),
    }
  }

  // sync subcommand
  if (sub === 'sync') {
    if (!arg) {
      return {
        kind: 'run',
        script: path.join(SRC, 'khipu-sync-status.ts'),
        args: [],
      }
    }
    if (arg === 'all') {
      return {
        kind: 'run',
        script: path.join(SRC, 'watch.ts'),
        args: argv.slice(2),
      }
    }
    // Before any account or plugin lookup: neither can make an import-only platform syncable.
    const target = arg.split('@', 1)[0]
    if (isImportOnlyPlatform(target)) {
      return { kind: 'error', message: IMPORT_ONLY_ANSWERS[target], exitCode: 1 }
    }
    if (arg.includes('@')) {
      const atIdx = arg.indexOf('@')
      const platform = arg.slice(0, atIdx)
      const account = arg.slice(atIdx + 1)
      const rest = argv.slice(2)

      const plugin = isPluginPlatform(platform, deps)
      if (!PLATFORM_SET.has(platform) && !plugin) return unknownPlatform(platform, deps)

      const configuredAccounts = deps?.listAccounts(platform) ?? []
      // A plugin with no listed account syncs as `default`, which `khipu sync` status shows.
      if (plugin && account === 'default' && configuredAccounts.length === 0) {
        return { kind: 'run', script: SYNC_ENTRY, args: [platform, ...rest] }
      }
      if (!configuredAccounts.includes(account)) {
        // An unsupported host is why no account can work here, so it is the error to report.
        const refusal = deps?.hostRefusal?.(platform as Platform)
        return {
          kind: 'error',
          message: refusal ?? `Account "${account}" is not configured for platform "${platform}"`,
          exitCode: 1,
        }
      }

      if (plugin) return { kind: 'run', script: SYNC_ENTRY, args: [platform, '--account', account, ...rest] }
      return {
        kind: 'run',
        script: path.join(SRC, 'platforms', platform, 'sync.ts'),
        args: ['--account', account, ...rest],
      }
    }

    if (PLATFORM_SET.has(arg)) {
      return {
        kind: 'run',
        script: path.join(SRC, 'platforms', arg, 'sync.ts'),
        args: argv.slice(2),
      }
    }
    if (isPluginPlatform(arg, deps)) return { kind: 'run', script: SYNC_ENTRY, args: [arg, ...argv.slice(2)] }
    return unknownPlatform(arg, deps)
  }

  // import subcommand: forwards the target's own args (including --help)
  if (sub === 'import') {
    const importScript = arg ? IMPORT_SCRIPTS[arg] : undefined
    if (importScript) {
      return { kind: 'run', script: path.join(SRC, importScript), args: argv.slice(2) }
    }
    const what = arg ? `Unknown import target: "${arg}".` : 'Missing import target.'
    return { kind: 'error', message: `${what}\n\n${SUBCOMMAND_USAGE['import']}`, exitCode: 1 }
  }

  // list subcommand
  if (sub === 'list') {
    return {
      kind: 'run',
      script: path.join(SRC, 'khipu-list.ts'),
      args: argv.slice(1),
    }
  }

  // Query subcommands forwarded to cli.ts with full argv unchanged
  if (QUERY_COMMANDS.has(sub)) {
    return {
      kind: 'run',
      script: path.join(SRC, 'cli.ts'),
      args: argv,
    }
  }

  return {
    kind: 'error',
    message: `Unknown command: "${sub}".\n\n${USAGE}`,
    exitCode: 1,
  }
}

// ── Impure entry ──────────────────────────────────────────────────────────────

export function spawnScript(
  script: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  return new Promise<number>((resolve) => {
    const child = spawn(process.execPath, [TSX_BIN, script, ...args], {
      stdio: 'inherit',
      env,
    })
    // Forward stop signals so `docker stop` or a supervisor signalling only this process
    // still lets the child shut down gracefully. SIGINT is not forwarded: Ctrl-C already
    // reaches the whole process group, and a second SIGINT could re-trigger a child's own
    // shutdown handler. A SIGINT sent only to this PID is therefore ignored; use SIGTERM.
    const forward = (signal: NodeJS.Signals) => (): void => { child.kill(signal) }
    const handlers: [NodeJS.Signals, () => void][] = [
      ['SIGTERM', forward('SIGTERM')],
      ['SIGHUP', forward('SIGHUP')],
      ['SIGINT', () => {}],
    ]
    for (const [signal, handler] of handlers) process.on(signal, handler)
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      for (const [signal, handler] of handlers) process.off(signal, handler)
      resolve(code)
    }
    child.on('error', () => finish(1))
    child.on('close', (code) => finish(code ?? 1))
  })
}

/** What the .env of the project root and of the current directory define; the latter wins. */
function dotEnvSettings(readEnvFile: ReadEnvFile): Record<string, string> {
  return projectDotEnv(readEnvFile)
}

const FILE_SUFFIX = /_FILE$/

/**
 * Resolves secret files named by the process env or by .env and returns the env for the child.
 * From .env only secret settings take part, and only the resolved values reach the child; it
 * loads everything else itself. A consumed <NAME>_FILE must not reach a child that resolves
 * again, which would report a false conflict: it is removed, or left empty when .env defines
 * it, so that the child's own dotenv load does not bring it back.
 */
function resolveChildEnv(env: NodeJS.ProcessEnv, fileSettings: Record<string, string>): SecretFileResult {
  const view: NodeJS.ProcessEnv = { ...env }
  for (const [key, value] of Object.entries(fileSettings)) {
    if (view[key] === undefined && isSecretName(key.replace(FILE_SUFFIX, ''))) view[key] = value
  }
  const secrets = resolveSecretFiles(view)
  if (!secrets.ok) return secrets

  const childEnv: NodeJS.ProcessEnv = { ...env }
  for (const [setting, file] of Object.entries(view)) {
    const name = setting.replace(FILE_SUFFIX, '')
    if (!file || name === setting || !isSecretName(name)) continue
    childEnv[name] = secrets.env[name]
    if (setting in fileSettings) childEnv[setting] = ''
    else delete childEnv[setting]
  }
  return { ok: true, env: childEnv }
}

/** hostRefusal for the child's env; an unrecognized deployment setting is its own refusal. */
function hostRefusalFor(platform: Platform, env: NodeJS.ProcessEnv): string | null {
  try {
    return hostRefusal(platform, { env })
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    return err.message
  }
}

export function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  readEnvFile: ReadEnvFile = readEnvFileIfPresent,
): Promise<number> {
  // Before anything reads credentials, the account check below included.
  const secrets = resolveChildEnv(env, dotEnvSettings(readEnvFile))
  // The doctor reports a broken secret file itself, among its other findings.
  if (!secrets.ok && argv[0] !== 'doctor') {
    console.error(formatSecretFileError(secrets.error))
    return Promise.resolve(1)
  }
  const childEnv = secrets.ok ? secrets.env : env

  let platforms: PlatformRegistry | null = null
  const pluginRegistry = (): PlatformRegistry => (platforms ??= initPlatformRegistry(childEnv))
  const deps: ResolveDeps = {
    listAccounts: (platform) => loadRegistry(undefined, childEnv).listAccounts(platform as Platform),
    hostRefusal: (platform) => hostRefusalFor(platform, childEnv),
    pluginPlatforms: () => pluginRegistry().pluginPlatforms(),
    pluginHint: () => pluginHintFor(pluginRegistry().report),
  }
  const resolution = resolveCommand(argv, deps)

  if (resolution.kind === 'help') {
    console.log(resolution.message)
    return Promise.resolve(resolution.exitCode ?? 0)
  }

  if (resolution.kind === 'error') {
    console.error(resolution.message)
    return Promise.resolve(resolution.exitCode ?? 1)
  }

  const { script, args = [] } = resolution
  return spawnScript(script!, args, childEnv)
}

// ── CLI entrypoint ─────────────────────────────────────────────────────────────

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exit(code)
  })
}
