// Findings about the host and the configuration: Node version, Sync log size and
// credentials. Pure: the entry reads the files and runs `node --version`.
import { LEGACY_ENV_VARS } from '../account-registry'
import { PLATFORM_REQUIREMENTS } from '../platform-capabilities'
import { withoutImportOnlyKeys } from '../platforms/types'
import type { Finding } from './types'

const REQUIRED_NODE_MAJOR = '24'
const MB = 1_000_000
/** The 325 MB log that went unnoticed for weeks was far above this. */
export const LOG_ERROR_BYTES = 100 * MB
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]*$/

function majorOf(version: string): string {
  return version.replace(/^v/, '').split('.')[0]
}

export function checkNodeVersion(version: string): Finding {
  if (majorOf(version) === REQUIRED_NODE_MAJOR) {
    return { status: 'ok', check: 'node', message: `Node ${version} (the native SQLite module is built for Node 24)` }
  }
  return {
    status: 'error',
    check: 'node',
    message: `Node ${version} is running, but the native SQLite module is locked to Node 24`,
    fix: 'switch to Node 24 (nvm use 24), then run npm ci in the project',
  }
}

/** The Node the sync agent runs, from `<nodePath> --version`; nothing when unknown. */
export function checkAgentNode(nodePath: string, version: string | null): Finding[] {
  if (version === null) return []
  const clean = version.trim().replace(/^v/, '')
  if (majorOf(clean) === REQUIRED_NODE_MAJOR) {
    return [{ status: 'ok', check: 'node', subject: 'sync agent', message: `Node ${clean} (${nodePath})` }]
  }
  return [
    {
      status: 'error',
      check: 'node',
      subject: 'sync agent',
      message: `the agent runs Node ${clean} (${nodePath}), but the native SQLite module is locked to Node 24`,
      fix: 'run khipu setup-sync under Node 24',
    },
  ]
}

export interface LogSizeInput {
  readonly logPath: string
  /** Null when the file does not exist. */
  readonly logBytes: number | null
  readonly rotatedBytes: number | null
  /** The sync agent's bound for the log plus its rotated copy. */
  readonly totalLimitBytes: number
}

export function checkLogSize(input: LogSizeInput): Finding {
  const { logPath, logBytes, rotatedBytes, totalLimitBytes } = input
  if (logBytes === null && rotatedBytes === null) {
    return { status: 'info', check: 'log size', message: `no Sync log at ${logPath}` }
  }
  const total = (logBytes ?? 0) + (rotatedBytes ?? 0)
  const size = `${(total / MB).toFixed(1)} MB (${logPath} and its rotated copy)`
  if (total > LOG_ERROR_BYTES) {
    return {
      status: 'error',
      check: 'log size',
      message: `${size}, far above the ${totalLimitBytes / MB} MB bound`,
      fix: 'khipu setup-sync (it archives the oversized log and installs the rotating supervisor)',
    }
  }
  if (total > totalLimitBytes) {
    return {
      status: 'warn',
      check: 'log size',
      message: `${size}, above the ${totalLimitBytes / MB} MB bound: rotation is not keeping up`,
    }
  }
  return { status: 'ok', check: 'log size', message: size }
}

export interface CredentialsInput {
  /** khipu.config.json; null when it does not exist. */
  readonly configText: string | null
  /** Why khipu.config.json exists but cannot be read, for example "EACCES". */
  readonly configReadError: string | null
  /** The process environment plus the project .env. */
  readonly env: NodeJS.ProcessEnv
  /** Loaded plugin platform names: known config keys besides the built-ins. */
  readonly pluginPlatforms?: readonly string[]
}

/** Never prints a value: only platforms, accounts, fields and variable names. */
export function checkCredentials(input: CredentialsInput): Finding[] {
  if (input.configReadError !== null) {
    return [{ status: 'error', check: 'credentials', message: `cannot read khipu.config.json (${input.configReadError})` }]
  }
  if (input.configText !== null) {
    let raw: unknown
    try {
      raw = JSON.parse(input.configText)
    } catch {
      return [{ status: 'error', check: 'credentials', message: 'khipu.config.json is not valid JSON' }]
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return [{ status: 'error', check: 'credentials', message: 'khipu.config.json must hold an object of platforms' }]
    }
    // As loadRegistry does: import-only platforms are ignored, then an empty file falls back to the legacy .env setup.
    const config = withoutImportOnlyKeys(raw as Record<string, unknown>)
    if (Object.keys(config).length > 0) return checkConfigReferences(config, input.env, input.pluginPlatforms ?? [])
  }
  return checkLegacyVariables(input.env)
}

function checkConfigReferences(raw: Record<string, unknown>, env: NodeJS.ProcessEnv, pluginPlatforms: readonly string[]): Finding[] {
  const findings: Finding[] = []
  let accounts = 0
  for (const [platform, entries] of Object.entries(raw)) {
    const known = Object.prototype.hasOwnProperty.call(PLATFORM_REQUIREMENTS, platform) || pluginPlatforms.includes(platform)
    if (!known) {
      findings.push({
        status: 'warn',
        check: 'credentials',
        subject: platform,
        message: `"${platform}" in khipu.config.json is not a known platform, so its accounts never sync`,
        fix: `use one of: ${[...Object.keys(PLATFORM_REQUIREMENTS), ...pluginPlatforms].join(', ')}`,
      })
      continue
    }
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null) continue
      accounts += 1
      const fields = entry as Record<string, unknown>
      const account = typeof fields.name === 'string' && fields.name !== '' ? fields.name : '(unnamed)'
      for (const [field, value] of Object.entries(fields)) {
        if (field === 'name' || typeof value !== 'string' || !value.startsWith('$')) continue
        const variable = value.slice(1)
        if ((env[variable] ?? '') !== '') continue
        findings.push({
          status: 'error',
          check: 'credentials',
          subject: `${platform}/${account}`,
          message: VARIABLE_NAME.test(variable)
            ? `field "${field}" needs ${variable}, which is not set in the environment or .env`
            : `field "${field}" has a "$" value that does not name a set variable`,
          fix: 'add the variable to .env (khipu setup-env), or fix khipu.config.json',
        })
      }
    }
  }
  if (findings.length > 0) return findings
  if (accounts === 0) return [noAccounts('khipu.config.json lists no account')]
  return [{ status: 'ok', check: 'credentials', message: `${accounts} account${accounts === 1 ? '' : 's'} in khipu.config.json, every variable set` }]
}

function checkLegacyVariables(env: NodeJS.ProcessEnv): Finding[] {
  const findings: Finding[] = []
  let configured = 0
  for (const [platform, variables] of Object.entries(LEGACY_ENV_VARS)) {
    const present = (variables ?? []).filter((name) => (env[name] ?? '') !== '')
    if (present.length === 0) continue
    configured += 1
    const missing = (variables ?? []).filter((name) => !present.includes(name))
    if (missing.length > 0) {
      findings.push({
        status: 'warn',
        check: 'credentials',
        subject: platform,
        message: `set in .env without ${missing.join(', ')}`,
        fix: 'khipu setup-env',
      })
    }
  }
  if (findings.length > 0) return findings
  if (configured === 0) return [noAccounts('no khipu.config.json and no platform credentials in .env')]
  return [{ status: 'ok', check: 'credentials', message: `legacy .env setup (no accounts in khipu.config.json): ${configured} platform${configured === 1 ? '' : 's'} configured in .env` }]
}

/** Usually a doctor run from the wrong folder; nothing would sync but the local platforms. */
function noAccounts(why: string): Finding {
  return {
    status: 'warn',
    check: 'credentials',
    message: `${why}: only the local platforms (iMessage, WhatsApp, Zalo) can sync`,
    fix: 'run khipu doctor from the khipuchat project folder, or configure accounts (khipu setup-env)',
  }
}
