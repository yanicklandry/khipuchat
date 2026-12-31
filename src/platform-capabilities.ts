// Which platforms this host can run, and which of those are configured.
//
// Every platform sync entry imports this module, so it must not import a
// platform adapter or the serial sync (that would be an import cycle).

import { loadRegistry, type AccountRegistry } from './account-registry'
import { DeploymentConfigError, detectHostCapabilities, type DeploymentProfile, type HostCapabilities } from './deployment'
import { selectedSignalBackend } from './platforms/signal/backend-select'
import { selectedFacebookBackend } from './platforms/facebook/backend-select'
import { isImportOnlyPlatform, type Platform, type PlatformRequirement, type PluginPlatform, type SyncedPlatform } from './platforms/types'
import { getPlatformRegistry, type PlatformRegistry } from './plugins/platform-registry'

type RunnablePlatform = SyncedPlatform | PluginPlatform

function isBuiltin(platform: RunnablePlatform): platform is SyncedPlatform {
  return Object.prototype.hasOwnProperty.call(PLATFORM_REQUIREMENTS, platform)
}

/** Nothing runs an import-only platform, so it has no rules here and asking for them is a mistake. */
function assertRunnable(platform: Platform): asserts platform is RunnablePlatform {
  if (isImportOnlyPlatform(platform)) throw new Error(`${platform} is imported, not synced: it has no host or credential rules`)
}

/** 'signal-backend' means the requirement depends on the selected Signal backend. */
export const PLATFORM_REQUIREMENTS: Readonly<Record<SyncedPlatform, PlatformRequirement | 'signal-backend'>> = {
  telegram: 'network',
  discord: 'network',
  slack: 'network',
  email: 'network',
  imessage: 'macos',
  whatsapp: 'local-session',
  zalo: 'local-session',
  facebook: 'local-session',
  signal: 'signal-backend',
}

/** Platforms that count as configured without any credential. */
const CONFIGURED_BY_DEFAULT: ReadonlySet<SyncedPlatform> = new Set(['imessage', 'whatsapp', 'zalo'])

/** Env vars of which any one marks the platform as configured. */
const CREDENTIAL_ENV_VARS: Partial<Record<SyncedPlatform, readonly string[]>> = {
  telegram: ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_PHONE_NUMBER'],
  discord: ['DISCORD_TOKEN'],
  slack: ['SLACK_USER_TOKEN'],
  email: ['EMAIL_IMAP_HOST', 'EMAIL_IMAP_USER', 'EMAIL_IMAP_PASS'],
  signal: ['BEEPER_ACCESS_TOKEN'],
  facebook: ['BEEPER_ACCESS_TOKEN'],
}

export type GateDecision =
  | { readonly kind: 'run' }
  | { readonly kind: 'unsupported'; readonly requirement: PlatformRequirement; readonly profile: DeploymentProfile }
  | { readonly kind: 'not-configured' }

export interface GateDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly host?: HostCapabilities
  readonly registry?: AccountRegistry
  /** Platform registry for plugin platforms; defaults to the process registry. */
  readonly platforms?: PlatformRegistry
}

export function requirementFor(
  platform: Platform,
  env: NodeJS.ProcessEnv = process.env,
  platforms?: PlatformRegistry,
): PlatformRequirement {
  assertRunnable(platform)
  // A plugin platform: its declared requirement (pluginFor throws for an unknown name).
  if (!isBuiltin(platform)) return (platforms ?? getPlatformRegistry()).pluginFor(platform).requirement
  const requirement = PLATFORM_REQUIREMENTS[platform]
  if (requirement !== 'signal-backend') return requirement
  return selectedSignalBackend(env) === 'cli' ? 'network' : 'local-session'
}

export function hostMeets(requirement: PlatformRequirement, host: HostCapabilities): boolean {
  switch (requirement) {
    case 'network':
      return true
    case 'local-session':
      return host.localSession
    case 'macos':
      // A server deployment never starts macOS platforms, even on a Mac.
      return host.macos && host.profile !== 'server'
  }
}

/** Configuration check only; the host requirement is checked by gatePlatform. */
export function isConfigured(
  platform: Platform,
  registry?: AccountRegistry,
  env: NodeJS.ProcessEnv = process.env,
  platforms?: PlatformRegistry,
): boolean {
  assertRunnable(platform)
  if (!isBuiltin(platform)) {
    // Same OR rule as the built-ins: the plugin's own check, or an account in khipu.config.json.
    const plugin = (platforms ?? getPlatformRegistry()).pluginFor(platform)
    if (pluginSaysConfigured(plugin, env)) return true
    return (registry ?? loadRegistry(undefined, env)).listAccounts(platform).length > 0
  }
  if (CONFIGURED_BY_DEFAULT.has(platform)) return true
  // A Beeper token says nothing about the signal-cli or direct Facebook backends.
  const signalCli = platform === 'signal' && selectedSignalBackend(env) === 'cli'
  const facebookDirect = platform === 'facebook' && selectedFacebookBackend(env) === 'direct'
  const vars = signalCli || facebookDirect ? [] : (CREDENTIAL_ENV_VARS[platform] ?? [])
  if (vars.some(name => (env[name] ?? '').length > 0)) return true
  return (registry ?? loadRegistry(undefined, env)).listAccounts(platform).length > 0
}

/** A plugin's isConfigured that throws counts as not configured. */
function pluginSaysConfigured(plugin: { isConfigured(env: NodeJS.ProcessEnv): boolean }, env: NodeJS.ProcessEnv): boolean {
  try {
    return plugin.isConfigured(env) === true
  } catch {
    return false
  }
}

/** Requirement first, then configuration. */
export function gatePlatform(platform: Platform, deps: GateDeps = {}): GateDecision {
  const env = deps.env ?? process.env
  const host = deps.host ?? detectHostCapabilities(env)
  const requirement = requirementFor(platform, env, deps.platforms)
  if (!hostMeets(requirement, host)) return { kind: 'unsupported', requirement, profile: host.profile }
  return isConfigured(platform, deps.registry, env, deps.platforms) ? { kind: 'run' } : { kind: 'not-configured' }
}

/** The one log line for a platform that is not started. */
export function describeSkip(platform: Platform, decision: GateDecision, os: NodeJS.Platform = process.platform): string {
  switch (decision.kind) {
    case 'unsupported':
      return `[${platform}] skipped: requires ${decision.requirement} (host: ${os}, deployment: ${decision.profile})`
    case 'not-configured':
      return `[${platform}] skipped: not configured (missing credentials)`
    case 'run':
      throw new Error(`${platform} is not skipped`)
  }
}

/** Requirement check only, for one-shot paths: the refusal message, or null. */
export function hostRefusal(platform: Platform, deps: Omit<GateDeps, 'registry'> = {}): string | null {
  const env = deps.env ?? process.env
  const host = deps.host ?? detectHostCapabilities(env)
  const requirement = requirementFor(platform, env, deps.platforms)
  if (hostMeets(requirement, host)) return null
  return `khipu sync ${platform}: ${platform} requires ${requirement}, which this host does not provide (deployment: ${host.profile})`
}

/** For platform sync scripts: prints the refusal and exits 1 on an unsupported host. */
export function exitIfHostUnsupported(platform: Platform): void {
  let message: string | null
  try {
    message = hostRefusal(platform)
  } catch (err) {
    if (!(err instanceof DeploymentConfigError)) throw err
    message = err.message
  }
  if (message === null) return
  console.error(message)
  process.exit(1)
}
