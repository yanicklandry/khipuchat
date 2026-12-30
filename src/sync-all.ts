import { spawn } from 'child_process'
import * as path from 'path'
import { DeploymentConfigError, detectHostCapabilities } from './deployment'
import { describeSkip, gatePlatform, type GateDeps } from './platform-capabilities'
import { parseAccountArg } from './sync-runner'
import { SYNCED_PLATFORMS, type Platform, type SyncedPlatform } from './platforms/types'
import { logLoadReport } from './plugins/loader'
import { getPlatformRegistry, type PlatformRegistry } from './plugins/platform-registry'

/** The synced built-in platforms, in run order. Plugin platforms come from src/plugins/platform-registry.ts. */
export const PLATFORMS: readonly SyncedPlatform[] = SYNCED_PLATFORMS

const PROJECT_ROOT = path.join(__dirname, '..')
const TSX_BIN = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'tsx')

// Only the host requirement matters here: a platform that is merely unconfigured
// still gets its child, so the registry is never consulted.
const NO_ACCOUNTS: NonNullable<GateDeps['registry']> = {
  listAccounts: () => [],
  credentialsFor: (platform) => {
    throw new Error(`No accounts configured for platform "${platform}"`)
  },
}

export type SyncAllDeps = Omit<GateDeps, 'registry'>

const PLUGIN_SYNC_ENTRY = path.join('src', 'plugins', 'sync-entry.ts')

/**
 * Spawn each platform sync script serially.
 * A platform whose requirement the host does not meet is logged and skipped, and
 * is not a failure.
 * Forwards `--force`, `--backfill`, and `--account <name>` from argv to every child.
 * Appends `--backfill-only` to the telegram child so it exits after sync.
 * Then runs each loaded plugin platform through the plugin sync entry, the same way.
 * Returns `true` if any child exited non-zero, `false` otherwise.
 * Throws DeploymentConfigError, before spawning anything, on an unknown profile.
 */
export async function runAllPlatforms(argv: readonly string[], deps: SyncAllDeps = {}): Promise<boolean> {
  const env = deps.env ?? process.env
  const host = deps.host ?? detectHostCapabilities(env)

  const forwarded: string[] = argv.filter(a => a === '--force' || a === '--backfill')
  const account = parseAccountArg(argv)
  if (account !== null) forwarded.push('--account', account)

  let anyFailed = false

  const runChild = async (platform: Platform, args: string[], platforms?: PlatformRegistry): Promise<void> => {
    const decision = gatePlatform(platform, { env, host, registry: NO_ACCOUNTS, platforms })
    if (decision.kind === 'unsupported') {
      console.log(describeSkip(platform, decision))
      return
    }
    const exitCode = await spawnChild([TSX_BIN, ...args])
    if (exitCode !== 0) {
      console.error(`[sync-all] ${platform} failed with exit code ${exitCode}`)
      anyFailed = true
    }
  }

  for (const platform of PLATFORMS) {
    const script = path.join('src', 'platforms', platform, 'sync.ts')
    const extraArgs = platform === 'telegram' ? ['--backfill-only'] : []
    await runChild(platform, [script, ...forwarded, ...extraArgs])
  }

  // Plugin platforms after the built-ins, in list order; a failing one does not stop the rest.
  const platforms = deps.platforms ?? getPlatformRegistry()
  logLoadReport(platforms.report, (line) => console.warn(line))
  for (const platform of platforms.pluginPlatforms()) {
    await runChild(platform, [PLUGIN_SYNC_ENTRY, platform, ...forwarded], platforms)
  }

  return anyFailed
}

/** Runs the all-platform sync and returns the process exit status. */
export async function main(argv: readonly string[], deps: SyncAllDeps = {}): Promise<number> {
  try {
    return (await runAllPlatforms(argv, deps)) ? 1 : 0
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    console.error(err.message)
    return 1
  }
}

function spawnChild(args: string[]): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit' })
    child.on('close', (code) => resolve(code ?? 1))
  })
}

// ── CLI entrypoint ─────────────────────────────────────────────────────────────

if (require.main === module) {
  void main(process.argv.slice(2)).then((status) => {
    process.exit(status)
  })
}
