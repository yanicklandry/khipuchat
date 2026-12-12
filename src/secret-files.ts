import * as fs from 'node:fs'

// <NAME>_FILE secret loading. This is the one allowlist for every Phase 5
// secret; other features only consume the resolved values. Nothing here logs,
// and no error carries a secret value or file contents.

const FILE_SUFFIX = '_FILE'

export const SECRET_NAMES: readonly string[] = [
  'DB_KEY',
  'INGRESS_TOKEN',
  'INGRESS_SIGNING_KEY',
  'WEB_USER',
  'WEB_PASS',
  'MCP_SECRET',
  'KHIPU_LLM_API_KEY',
  'TELEGRAM_API_HASH',
  'TELEGRAM_SESSION_STRING',
  'DISCORD_TOKEN',
  'SLACK_USER_TOKEN',
  'SLACK_COOKIE',
  'EMAIL_IMAP_PASS',
  'NTFY_TOKEN',
  'PUSHOVER_APP_TOKEN',
  'PUSHOVER_USER_KEY',
  'TELEGRAM_NOTIFY_BOT_TOKEN',
]

export const SECRET_NAME_PATTERNS: readonly RegExp[] = [
  /^INGRESS_TOKEN_[A-Z0-9_]+$/,
  /^SLACK_(TOKEN|COOKIE)_[A-Z0-9_]+$/,
  /^MCP_TOKEN_[A-Z0-9_]+$/,
]

export type SecretFileError =
  | { readonly kind: 'conflict'; readonly name: string }
  | { readonly kind: 'unreadable'; readonly name: string; readonly path: string }
  | { readonly kind: 'empty'; readonly name: string; readonly path: string }

export type SecretFileResult =
  | { readonly ok: true; readonly env: NodeJS.ProcessEnv }
  | { readonly ok: false; readonly error: SecretFileError }

/** A key ending in _FILE is always a companion setting, never a secret itself. */
export function isSecretName(name: string): boolean {
  if (name.endsWith(FILE_SUFFIX)) return false
  return SECRET_NAMES.includes(name) || SECRET_NAME_PATTERNS.some((pattern) => pattern.test(name))
}

function readSecretFile(file: string): string {
  return fs.readFileSync(file, 'utf8')
}

/**
 * Returns a copy of env in which every allowlisted <NAME>_FILE setting has
 * supplied <NAME>, minus one trailing newline. Empty settings count as not set,
 * but a file with nothing left after that newline is an error: an empty value
 * would silently turn off what the secret protects.
 * The input is never mutated.
 */
export function resolveSecretFiles(
  env: NodeJS.ProcessEnv,
  readFile: (path: string) => string = readSecretFile,
): SecretFileResult {
  const resolved: NodeJS.ProcessEnv = { ...env }

  for (const [setting, file] of Object.entries(env)) {
    if (!file || !setting.endsWith(FILE_SUFFIX)) continue
    const name = setting.slice(0, -FILE_SUFFIX.length)
    if (!isSecretName(name)) continue
    if (env[name]) return { ok: false, error: { kind: 'conflict', name } }
    let value: string
    try {
      value = readFile(file).replace(/\r?\n$/, '')
    } catch {
      // The cause is dropped on purpose: only the setting and path are reported.
      return { ok: false, error: { kind: 'unreadable', name, path: file } }
    }
    if (!value) return { ok: false, error: { kind: 'empty', name, path: file } }
    resolved[name] = value
  }
  return { ok: true, env: resolved }
}

/** One actionable line naming settings and paths, never values. */
export function formatSecretFileError(error: SecretFileError): string {
  const setting = `${error.name}${FILE_SUFFIX}`
  if (error.kind === 'conflict') {
    return `${error.name} and ${setting} are both set; set only one of them`
  }
  if (error.kind === 'empty') {
    return `${setting}: the file "${error.path}" is empty`
  }
  return `${setting}: cannot read the file "${error.path}"`
}
