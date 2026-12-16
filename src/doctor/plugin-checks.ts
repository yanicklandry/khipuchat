// Doctor findings for plugins, from the plugin load report. A skipped plugin is a
// warning, never an error: built-in platforms keep working without it.
import { describeSkip, sanitizeForLog, type LoadReport } from '../plugins/loader'
import type { PlatformRegistry } from '../plugins/platform-registry'
import type { ArchiveAccount } from './archive-checks'
import type { Finding } from './types'

const CHECK = 'plugins'
const FIX = 'fix the plugin or remove it from khipu.plugins.json'

export function pluginFindings(report: LoadReport): Finding[] {
  if (report.ignoredByProfile) {
    return [
      report.listPresent
        ? { status: 'info', check: CHECK, message: `plugins are ignored in the server deployment (${report.listPath})` }
        : { status: 'info', check: CHECK, message: 'no plugins configured' },
    ]
  }
  if (!report.listPresent) return [{ status: 'info', check: CHECK, message: 'no plugins configured' }]
  if (report.loaded.length === 0 && report.skipped.length === 0) {
    return [{ status: 'info', check: CHECK, message: `${report.listPath} lists no plugin` }]
  }
  return [
    ...report.loaded.map((entry): Finding => ({
      status: 'ok',
      check: CHECK,
      subject: entry.platform,
      message: `loaded from ${sanitizeForLog(entry.folder)} (contract version ${entry.plugin.apiVersion})`,
    })),
    ...report.skipped.map((entry): Finding => ({ status: 'warn', check: CHECK, message: `skipped: ${describeSkip(entry)}`, fix: FIX })),
  ]
}

/**
 * The archive accounts plus the implicit `default` account of each plugin that lists
 * no account in khipu.config.json but reports itself configured (the rule
 * `khipu sync` and `khipu sync` status follow). A throwing isConfigured counts as false.
 */
export function withPluginDefaultAccounts(
  accounts: readonly ArchiveAccount[],
  platforms: PlatformRegistry,
  env: NodeJS.ProcessEnv,
): ArchiveAccount[] {
  const extra: ArchiveAccount[] = []
  for (const platform of platforms.pluginPlatforms()) {
    if (accounts.some((a) => a.platform === platform)) continue
    let configured = false
    try {
      configured = platforms.pluginFor(platform).isConfigured(env) === true
    } catch {
      configured = false
    }
    if (configured) extra.push({ platform, account: 'default' })
  }
  return [...accounts, ...extra]
}
