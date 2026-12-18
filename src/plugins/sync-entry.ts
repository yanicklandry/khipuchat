// Runs one plugin platform's sync:
//   tsx src/plugins/sync-entry.ts <platform> [--account <name>] [--force] [--backfill]
// Spawned by `khipu sync <platform>[@account]` and by sync-all. Exit 1 when the name is
// not a loaded plugin or the sync fails; exit 0 with the usual line when the platform
// is skipped (unsupported host, not configured).
import { resolveDbPathOrExit } from '../db-path'
import { initDb } from '../db'
import { DeploymentConfigError } from '../deployment'
import { describeSkip as describeGateSkip, gatePlatform } from '../platform-capabilities'
import { runSyncEntrypoint } from '../sync-runner'
import { runCli } from '../cli-exit'
import type { PluginPlatform } from '../platforms/types'
import { pluginAdapterFactory } from './adapter-wrapper'
import { describeSkip, errorMessage } from './loader'
import { initPlatformRegistry, type PlatformRegistry } from './platform-registry'
import { withRunDirEnv } from './run-dir-env'

export interface PluginSyncIo {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
}

export type PluginSyncCheck =
  | { readonly kind: 'run'; readonly platform: PluginPlatform }
  | { readonly kind: 'exit'; readonly code: number }

/** Resolves and gates the platform; prints why when it does not run. */
const RETRY_QUARANTINED = '--retry-quarantined'

export function checkPluginPlatform(
  name: string | undefined,
  registry: PlatformRegistry,
  env: NodeJS.ProcessEnv,
  io: PluginSyncIo,
  argv: readonly string[] = [],
): PluginSyncCheck {
  if (name === undefined || name.startsWith('-')) {
    io.err('usage: sync-entry.ts <platform> [--account <name>] [--force] [--backfill]')
    return { kind: 'exit', code: 1 }
  }
  const shown = JSON.stringify(name.slice(0, 80))
  if (registry.report.ignoredByProfile) {
    io.err(`khipu sync ${shown}: plugins are ignored in the server deployment`)
    return { kind: 'exit', code: 1 }
  }
  if (!registry.isPluginPlatform(name)) {
    io.err(`khipu sync ${shown}: not a loaded plugin platform`)
    for (const skipped of registry.report.skipped) io.err(`  skipped plugin: ${describeSkip(skipped)}`)
    return { kind: 'exit', code: 1 }
  }
  // Contract v1 reports failures per account, not per chat, so a plugin chat is never
  // quarantined and there is nothing to retry. (--forget-quarantined still works.)
  if (argv.includes(RETRY_QUARANTINED)) {
    io.err(`khipu sync ${shown}: ${RETRY_QUARANTINED} does not apply to plugin platforms (a plugin's chats are never quarantined)`)
    return { kind: 'exit', code: 1 }
  }
  let decision
  try {
    decision = gatePlatform(name, { env, platforms: registry })
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    io.err(err.message)
    return { kind: 'exit', code: 1 }
  }
  if (decision.kind !== 'run') {
    io.out(describeGateSkip(name, decision))
    return { kind: 'exit', code: 0 }
  }
  return { kind: 'run', platform: name }
}

async function main(argv: readonly string[]): Promise<number> {
  const io: PluginSyncIo = { out: (line) => console.log(line), err: (line) => console.error(line) }
  // The run directory's .env counts, as for built-ins: the profile and the plugin's settings.
  const env = withRunDirEnv(process.env, process.cwd())
  const registry = initPlatformRegistry(env)
  const check = checkPluginPlatform(argv[0], registry, env, io, argv)
  if (check.kind === 'exit') return check.code
  const db = initDb(resolveDbPathOrExit())
  const factory = pluginAdapterFactory(check.platform, registry.pluginFor(check.platform), env)
  await runSyncEntrypoint(check.platform, factory, db, argv)
  return 0
}

if (require.main === module) {
  // runCli, not process.exit(): it closes the archive and lets the output flush (src/cli-exit.ts).
  void runCli(() => main(process.argv.slice(2)), { formatError: errorMessage })
}
