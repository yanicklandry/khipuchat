// The daemon's adapters for plugin platforms, appended after the built-ins. Gating is
// the built-ins' (host requirement, then configured); a plugin platform without an
// account in khipu.config.json runs one `default` account with no credential fields.
// Never throws: one plugin's problem is logged and the others still start.
import type { AccountRegistry } from '../account-registry'
import type { HostCapabilities } from '../deployment'
import { describeSkip, gatePlatform } from '../platform-capabilities'
import type { PlatformAdapter } from '../platforms/types'
import { pluginAdapterFactory } from './adapter-wrapper'
import { errorMessage } from './loader'
import type { PlatformRegistry } from './platform-registry'

export interface PluginDaemonDeps {
  readonly platforms: PlatformRegistry
  readonly accounts: AccountRegistry
  readonly env: NodeJS.ProcessEnv
  readonly host?: HostCapabilities
  readonly log: (line: string) => void
  readonly error: (line: string) => void
}

export function pluginDaemonAdapters(deps: PluginDaemonDeps): PlatformAdapter[] {
  const adapters: PlatformAdapter[] = []
  for (const platform of deps.platforms.pluginPlatforms()) {
    try {
      const decision = gatePlatform(platform, { env: deps.env, host: deps.host, registry: deps.accounts, platforms: deps.platforms })
      if (decision.kind !== 'run') {
        deps.log(describeSkip(platform, decision))
        continue
      }
      const factory = pluginAdapterFactory(platform, deps.platforms.pluginFor(platform), deps.env)
      const accounts = deps.accounts.listAccounts(platform)
      if (accounts.length === 0) {
        adapters.push(factory('default', { name: 'default', fields: {} }))
        continue
      }
      // Each account on its own: one account's problem does not stop its siblings.
      for (const account of accounts) {
        try {
          adapters.push(factory(account, deps.accounts.credentialsFor(platform, account)))
        } catch (err) {
          deps.error(`[${platform}/${account}] plugin account not started: ${errorMessage(err)}`)
        }
      }
    } catch (err) {
      deps.error(`[${platform}] plugin not started: ${errorMessage(err)}`)
    }
  }
  return adapters
}
