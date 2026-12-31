// The single answer to "which platforms exist": the built-in platforms, then the
// plugin platforms loaded from khipu.plugins.json, in list order. One registry per
// process, built on first use; modules import this file, never loader.ts directly.
//
// Imports no platform adapter: platform-capabilities.ts (imported by every platform
// sync entry) depends on this module.
import { DeploymentConfigError, detectHostCapabilities, type HostCapabilities } from '../deployment'
import { BUILTIN_PLATFORMS, SYNCED_PLATFORMS, isBuiltinPlatform, type BuiltinPlatform, type Platform, type PluginPlatform } from '../platforms/types'
import type { KhipuPlugin } from './contract'
import { loadPlugins, type LoadedPlugin, type LoadReport, type LoaderDeps } from './loader'
import { withRunDirEnv } from './run-dir-env'

export interface PlatformRegistry {
  readonly report: LoadReport
  builtinPlatforms(): readonly BuiltinPlatform[]
  pluginPlatforms(): readonly PluginPlatform[]
  /** Every platform that exists: built-in first (existing order), then plugins in list order. */
  allPlatforms(): readonly Platform[]
  /** The platforms a sync can run: allPlatforms() without the import-only ones. */
  syncedPlatforms(): readonly Platform[]
  /** A built-in or loaded plugin platform; null for any other name. */
  parsePlatform(name: string): Platform | null
  isPluginPlatform(name: string): name is PluginPlatform
  /** The loaded plugin for a plugin platform; throws for any other name. */
  pluginFor(platform: PluginPlatform): KhipuPlugin
  /** The load record (folder, plugin) of a plugin platform, or undefined. */
  loadedPlugin(platform: string): LoadedPlugin | undefined
}

/** A registry over an existing load report. */
export function registryFromReport(report: LoadReport): PlatformRegistry {
  const byName = new Map<string, LoadedPlugin>(report.loaded.map((entry) => [entry.platform, entry]))
  const plugins: readonly PluginPlatform[] = report.loaded.map((entry) => entry.platform)
  const all: readonly Platform[] = [...BUILTIN_PLATFORMS, ...plugins]
  const synced: readonly Platform[] = [...SYNCED_PLATFORMS, ...plugins]
  const isPluginPlatform = (name: string): name is PluginPlatform => byName.has(name)
  return {
    report,
    builtinPlatforms: () => BUILTIN_PLATFORMS,
    pluginPlatforms: () => plugins,
    allPlatforms: () => all,
    syncedPlatforms: () => synced,
    parsePlatform: (name) => (isBuiltinPlatform(name) || isPluginPlatform(name) ? name : null),
    isPluginPlatform,
    pluginFor: (platform) => {
      const entry = byName.get(platform)
      if (entry === undefined) throw new Error(`unknown platform "${platform}"`)
      return entry.plugin
    },
    loadedPlugin: (platform) => byName.get(platform),
  }
}

export function createPlatformRegistry(deps: LoaderDeps): PlatformRegistry {
  return registryFromReport(loadPlugins(deps))
}

/** Host capabilities for loading; an unknown profile loads nothing (that error is reported elsewhere). */
function hostForLoading(env: NodeJS.ProcessEnv): HostCapabilities {
  try {
    return detectHostCapabilities(env)
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    return { profile: 'server', macos: false, localSession: false }
  }
}

/**
 * A registry for a given env and folder, host from that env plus the folder's .env;
 * not the process registry.
 */
export function createPlatformRegistryForEnv(env: NodeJS.ProcessEnv, cwd: string): PlatformRegistry {
  const seen = withRunDirEnv(env, cwd)
  return createPlatformRegistry({ env: seen, cwd, host: hostForLoading(seen) })
}

let current: PlatformRegistry | null = null

/** The process registry, built on first use from process.env, .env and the current folder. */
export function getPlatformRegistry(): PlatformRegistry {
  if (current === null) current = createPlatformRegistryForEnv(process.env, process.cwd())
  return current
}

/** Builds the process registry for a given env (an entry point that runs with a prepared env). */
export function initPlatformRegistry(env: NodeJS.ProcessEnv, cwd: string = process.cwd()): PlatformRegistry {
  current = createPlatformRegistryForEnv(env, cwd)
  return current
}

/** Tests only: replaces the process registry, or forgets it (null) so the next use reloads. */
export function setPlatformRegistryForTests(registry: PlatformRegistry | null): void {
  current = registry
}

export function resetPlatformRegistryForTests(): void {
  current = null
}
