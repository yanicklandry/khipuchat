// Where khipuchat is deployed and what that host can do. Everything here reads an
// injected env (defaulting to the process env) so callers and tests can vary it.

import { archiveKeyConfigured } from './archive-key'
import type { ReadProjectEnv } from './archive-key'

const SETTING = 'KHIPU_DEPLOYMENT'

export type DeploymentProfile = 'local' | 'server'

export interface HostCapabilities {
  readonly profile: DeploymentProfile
  readonly macos: boolean
  /** Whether desktop-local sessions (signed-in apps, QR sessions) can exist here. */
  readonly localSession: boolean
}

export class DeploymentConfigError extends Error {
  constructor(value: string) {
    super(`${SETTING} "${value}" is not recognized; use "local" or "server"`)
    this.name = 'DeploymentConfigError'
  }
}

/** Reads KHIPU_DEPLOYMENT; unset or empty means 'local'. Throws DeploymentConfigError. */
export function readDeploymentProfile(env: NodeJS.ProcessEnv = process.env): DeploymentProfile {
  const value = env[SETTING]
  if (!value) return 'local'
  if (value === 'local' || value === 'server') return value
  throw new DeploymentConfigError(value)
}

export function detectHostCapabilities(
  env: NodeJS.ProcessEnv = process.env,
  os: NodeJS.Platform = process.platform,
): HostCapabilities {
  const profile = readDeploymentProfile(env)
  return { profile, macos: os === 'darwin', localSession: profile !== 'server' }
}

/** Human-readable startup warnings. They name settings, never their values. */
export function startupWarnings(
  env: NodeJS.ProcessEnv = process.env,
  readProjectEnv?: ReadProjectEnv,
): readonly string[] {
  const unencryptedServer = readDeploymentProfile(env) === 'server' && !archiveKeyConfigured(env, readProjectEnv)
  return unencryptedServer ? ['archive stored unencrypted (DB_KEY is not set)'] : []
}

export function logStartupWarnings(service: string, env: NodeJS.ProcessEnv = process.env): void {
  for (const warning of startupWarnings(env)) {
    console.warn(`[${service}] warning: ${warning}`)
  }
}
