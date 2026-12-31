import * as fs from 'fs'
import * as path from 'path'
import * as dotenv from 'dotenv'
import { withoutImportOnlyKeys, type BuiltinPlatform, type Platform } from './platforms/types'
import { selectedFacebookBackend } from './platforms/facebook/backend-select'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface AccountCredentials {
  readonly name: string
  readonly fields: Readonly<Record<string, string>>
}

export type RegistryError =
  | { kind: 'missing_env'; account: string; platform: Platform; variable: string }
  | { kind: 'duplicate_name'; platform: Platform; name: string }
  | { kind: 'empty_name'; platform: Platform }

export interface AccountRegistry {
  listAccounts(platform: Platform): readonly string[]
  credentialsFor(platform: Platform, account: string): AccountCredentials
}

// ── Legacy env-var mappings per platform ──────────────────────────────────────

/** Platforms that rely purely on the local system (no env vars needed). */
const LOCAL_ONLY_PLATFORMS: ReadonlySet<BuiltinPlatform> = new Set([
  'imessage',
  'whatsapp',
  'zalo',
])

/** Env vars each platform reads from in a legacy (no config file) install. */
export const LEGACY_ENV_VARS: Partial<Record<BuiltinPlatform, readonly string[]>> = {
  telegram: ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_PHONE_NUMBER'],
  discord: ['DISCORD_TOKEN'],
  slack: ['SLACK_USER_TOKEN', 'SLACK_COOKIE'],
  email: ['EMAIL_IMAP_HOST', 'EMAIL_IMAP_USER', 'EMAIL_IMAP_PASS'],
  signal: ['BEEPER_ACCESS_TOKEN'],
  facebook: ['BEEPER_ACCESS_TOKEN'],
}

/**
 * Optional env vars LOCAL_ONLY_PLATFORMS still read (a custom session path, and
 * for zalo the Zalo user id used by `khipu import zalo-history`'s account check),
 * even though their presence/absence never affects whether the platform is
 * considered "configured" (LOCAL_ONLY_PLATFORMS always get a 'default' account).
 */
const LOCAL_ONLY_OPTIONAL_ENV_VARS: Partial<Record<BuiltinPlatform, readonly string[]>> = {
  whatsapp: ['WHATSAPP_SESSION'],
  zalo: ['ZALO_SESSION', 'ZALO_UID'],
}

// ── $VAR resolution ───────────────────────────────────────────────────────────

function resolveField(
  value: string,
  fieldKey: string,
  accountName: string,
  platform: Platform,
  env: NodeJS.ProcessEnv,
): string {
  if (!value.startsWith('$')) return value
  const varName = value.slice(1)
  const resolved = env[varName]
  if (resolved === undefined || resolved === '') {
    const err: RegistryError = {
      kind: 'missing_env',
      account: accountName,
      platform,
      variable: varName,
    }
    throw Object.assign(
      new Error(`Missing env var "${varName}" for account "${accountName}" on platform "${platform}" (field "${fieldKey}")`),
      err,
    )
  }
  return resolved
}

// ── Config shape (JSON) ───────────────────────────────────────────────────────

type RawAccountEntry = Record<string, string>
type RawConfig = Partial<Record<Platform, RawAccountEntry[]>>

// ── Legacy fallback builder ───────────────────────────────────────────────────

function buildLegacyAccounts(
  env: NodeJS.ProcessEnv,
): Map<Platform, AccountCredentials[]> {
  const map = new Map<Platform, AccountCredentials[]>()

  // Local-only platforms always get a 'default' account (no env needed to be
  // "configured"), but still thread through an optional custom session path.
  for (const platform of LOCAL_ONLY_PLATFORMS) {
    const fields: Record<string, string> = {}
    for (const optionalVar of LOCAL_ONLY_OPTIONAL_ENV_VARS[platform] ?? []) {
      const val = env[optionalVar]
      if (val) fields[optionalVar] = val
    }
    map.set(platform, [{ name: 'default', fields }])
  }

  // Env-var platforms: only synthesize if at least one var is set
  for (const [platform, vars] of Object.entries(LEGACY_ENV_VARS) as [BuiltinPlatform, readonly string[]][]) {
    const fields: Record<string, string> = {}
    let anySet = false
    for (const v of vars) {
      const val = env[v]
      if (val) {
        fields[v] = val
        anySet = true
      }
    }
    if (anySet) {
      map.set(platform, [{ name: 'default', fields }])
    }
  }

  // signal-cli backend: synthesize a `default` Signal account even without
  // BEEPER_ACCESS_TOKEN, so the watch loop can pick it up. Additive — never
  // overrides a Beeper-token-derived signal account.
  if ((env['SIGNAL_BACKEND'] ?? '').toLowerCase() === 'cli' && !map.has('signal')) {
    const fields: Record<string, string> = {}
    const socket = env['SIGNAL_CLI_SOCKET']
    if (socket) fields['SIGNAL_CLI_SOCKET'] = socket
    map.set('signal', [{ name: 'default', fields }])
  }

  // Direct Facebook backend: same rule, a `default` account without any Beeper
  // token. No state-dir field: the env FB_DIRECT_STATE_DIR is a base folder that
  // stateDirFor joins with the account, so the folder stays the same whether or
  // not BEEPER_ACCESS_TOKEN is still set.
  if (selectedFacebookBackend(env) === 'direct' && !map.has('facebook')) {
    map.set('facebook', [{ name: 'default', fields: {} }])
  }

  return map
}

// ── Config-file builder ───────────────────────────────────────────────────────

function buildConfigAccounts(
  raw: RawConfig,
  env: NodeJS.ProcessEnv,
): Map<Platform, AccountCredentials[]> {
  const map = new Map<Platform, AccountCredentials[]>()

  for (const [platformKey, entries] of Object.entries(raw)) {
    const platform = platformKey as Platform
    if (!Array.isArray(entries) || entries.length === 0) continue

    const seenNames = new Set<string>()
    const accounts: AccountCredentials[] = []

    for (const entry of entries) {
      const { name, ...rest } = entry as RawAccountEntry & { name?: string }

      if (!name) {
        const err: RegistryError = { kind: 'empty_name', platform }
        throw Object.assign(new Error(`Empty account name on platform "${platform}"`), err)
      }

      if (seenNames.has(name)) {
        const err: RegistryError = { kind: 'duplicate_name', platform, name }
        throw Object.assign(new Error(`Duplicate account name "${name}" on platform "${platform}"`), err)
      }
      seenNames.add(name)

      const fields: Record<string, string> = {}
      for (const [k, v] of Object.entries(rest)) {
        fields[k] = resolveField(String(v), k, name, platform, env)
      }

      accounts.push({ name, fields })
    }

    map.set(platform, accounts)
  }

  return map
}

// ── .env beside the config file ───────────────────────────────────────────────

/**
 * What the `.env` beside the config file defines, for `$VAR` references that the
 * environment lacks. The sync daemon loads `.env` itself, but the one-shot platform
 * scripts and the router do not, and every `$VAR` of the file is resolved when it
 * loads: without this, `khipu sync zalo` would fail on a Slack variable. Only used
 * for `$VAR` resolution; the no-file fallback still reads the environment alone.
 * Parsed, never loaded into process.env; a value in the environment wins, as with dotenv.
 */
function dotEnvBeside(configPath: string): Record<string, string> {
  try {
    return dotenv.parse(fs.readFileSync(path.join(path.dirname(configPath), '.env'), 'utf8'))
  } catch {
    return {}
  }
}

// ── loadRegistry ──────────────────────────────────────────────────────────────

export function loadRegistry(
  configPath: string = 'khipu.config.json',
  env: NodeJS.ProcessEnv = process.env,
): AccountRegistry {
  let accountMap: Map<Platform, AccountCredentials[]>

  let raw: RawConfig | null = null
  if (fs.existsSync(configPath)) {
    const text = fs.readFileSync(configPath, 'utf8')
    const parsed = JSON.parse(text) as Record<string, RawAccountEntry[]> | null
    // Before any other test: a file that lists only import-only platforms counts as empty.
    raw = parsed === null ? null : (withoutImportOnlyKeys(parsed) as RawConfig)
  }

  if (raw && Object.keys(raw).length > 0) {
    accountMap = buildConfigAccounts(raw, { ...dotEnvBeside(configPath), ...env })
  } else {
    accountMap = buildLegacyAccounts(env)
  }

  return {
    listAccounts(platform: Platform): readonly string[] {
      return (accountMap.get(platform) ?? []).map((a) => a.name)
    },

    credentialsFor(platform: Platform, account: string): AccountCredentials {
      const accounts = accountMap.get(platform)
      if (!accounts) {
        throw new Error(`No accounts configured for platform "${platform}"`)
      }
      const found = accounts.find((a) => a.name === account)
      if (!found) {
        throw new Error(`Account "${account}" not found for platform "${platform}"`)
      }
      return found
    },
  }
}
