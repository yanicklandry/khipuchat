/** Saves validated Slack credentials: .env upsert (0600), khipu.config.json entry upsert, print mode, account naming. */
import * as nodeFs from 'node:fs'
import type { SlackIdentity } from '../types'

export interface Candidate {
  readonly token: string
  readonly hintName: string | null
  readonly hintUrl: string | null
}

export interface ValidatedWorkspace {
  readonly candidate: Candidate
  readonly identity: SlackIdentity
  readonly account: string
}

/** One `slack` entry of khipu.config.json; values are "$VAR" references. */
export interface SlackAccountEntry {
  readonly name: string
  readonly SLACK_USER_TOKEN: string
  readonly SLACK_COOKIE: string
}

export type WritePlan =
  | { readonly kind: 'config'; readonly env: Readonly<Record<string, string>>; readonly entries: readonly SlackAccountEntry[] }
  | { readonly kind: 'legacy'; readonly env: Readonly<Record<string, string>> }
  | { readonly kind: 'snippet'; readonly env: Readonly<Record<string, string>>; readonly entries: readonly SlackAccountEntry[] }
  | { readonly kind: 'print'; readonly env: Readonly<Record<string, string>>; readonly entries: readonly SlackAccountEntry[] }

export interface WriterFs {
  existsSync(path: string): boolean
  readFileSync(path: string, encoding: 'utf8'): string
  writeFileSync(path: string, data: string, options: { mode: number }): void
  renameSync(from: string, to: string): void
  chmodSync(path: string, mode: number): void
}

export const nodeWriterFs: WriterFs = {
  existsSync: (path) => nodeFs.existsSync(path),
  readFileSync: (path, encoding) => nodeFs.readFileSync(path, encoding),
  writeFileSync: (path, data, options) => nodeFs.writeFileSync(path, data, options),
  renameSync: (from, to) => nodeFs.renameSync(from, to),
  chmodSync: (path, mode) => nodeFs.chmodSync(path, mode),
}

const OWNER_ONLY = 0o600

function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Workspace URL subdomain slug (https://acme-corp.slack.com/ => "acme-corp"), else the team name slug. */
export function accountSlug(identity: SlackIdentity): string {
  try {
    const host = new URL(identity.url).hostname.toLowerCase()
    const match = /^([^.]+)\.(?:enterprise\.)?slack\.com$/.exec(host)
    const fromUrl = match ? slugify(match[1]) : ''
    if (fromUrl) return fromUrl
  } catch {
    // not a URL: fall back to the team name
  }
  return slugify(identity.teamName) || slugify(identity.teamId) || 'slack'
}

/** The existing account name wins; else the slug, de-duplicated with "-2", "-3"... against taken names. */
export function accountNameFor(identity: SlackIdentity, existing: string | null, taken: ReadonlySet<string>): string {
  if (existing) return existing
  const base = accountSlug(identity)
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`
    if (!taken.has(candidate)) return candidate
  }
}

export function envVarNames(account: string): { token: string; cookie: string } {
  const upper = account.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  return { token: `SLACK_TOKEN_${upper}`, cookie: `SLACK_COOKIE_${upper}` }
}

export function planCredentialWrite(input: {
  workspaces: readonly ValidatedWorkspace[]
  cookie: string
  configExists: boolean
  printOnly: boolean
  /** false when the legacy default account belongs to another workspace; default true */
  legacyAllowed?: boolean
}): WritePlan {
  const { workspaces, cookie } = input
  if (!input.printOnly && !input.configExists && workspaces.length === 1 && input.legacyAllowed !== false) {
    return { kind: 'legacy', env: { SLACK_USER_TOKEN: workspaces[0].candidate.token, SLACK_COOKIE: cookie } }
  }
  const env: Record<string, string> = {}
  const entries: SlackAccountEntry[] = []
  for (const workspace of workspaces) {
    const names = envVarNames(workspace.account)
    env[names.token] = workspace.candidate.token
    env[names.cookie] = cookie
    entries.push({ name: workspace.account, SLACK_USER_TOKEN: `$${names.token}`, SLACK_COOKIE: `$${names.cookie}` })
  }
  if (input.printOnly) return { kind: 'print', env, entries }
  if (input.configExists) return { kind: 'config', env, entries }
  return { kind: 'snippet', env, entries }
}

function formatEnvLine(key: string, value: string): string {
  if (/^[A-Za-z0-9_\-.%:/+=~]*$/.test(value)) return `${key}=${value}`
  return `${key}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Replaces the line of each key (dropping later duplicates), appends new keys, keeps every other line. */
function upsertEnvContent(content: string, env: Readonly<Record<string, string>>): string {
  const lines = content === '' ? [] : content.replace(/\n$/, '').split('\n')
  for (const [key, value] of Object.entries(env)) {
    const pattern = new RegExp(`^\\s*(?:export\\s+)?${escapeRegExp(key)}\\s*=`)
    const line = formatEnvLine(key, value)
    let replaced = false
    for (let i = 0; i < lines.length; i++) {
      if (!pattern.test(lines[i])) continue
      if (replaced) {
        lines.splice(i, 1)
        i--
      } else {
        lines[i] = line
        replaced = true
      }
    }
    if (!replaced) lines.push(line)
  }
  return `${lines.join('\n')}\n`
}

function writeEnv(envPath: string, env: Readonly<Record<string, string>>, fs: WriterFs): void {
  const current = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : ''
  fs.writeFileSync(envPath, upsertEnvContent(current, env), { mode: OWNER_ONLY })
  fs.chmodSync(envPath, OWNER_ONLY)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Builds the new config text: slack entries matched by name are updated (other fields kept) or appended. */
function nextConfigContent(current: string, entries: readonly SlackAccountEntry[]): string {
  const raw: unknown = JSON.parse(current)
  if (!isRecord(raw)) throw new Error('khipu.config.json must contain a JSON object')
  const slack: unknown = raw['slack'] ?? []
  if (!Array.isArray(slack)) throw new Error('the "slack" field of khipu.config.json must be an array')
  const next: unknown[] = [...slack]
  for (const entry of entries) {
    const index = next.findIndex((item) => isRecord(item) && item['name'] === entry.name)
    const existing = index >= 0 ? next[index] : null
    if (isRecord(existing)) {
      next[index] = { ...existing, SLACK_USER_TOKEN: entry.SLACK_USER_TOKEN, SLACK_COOKIE: entry.SLACK_COOKIE }
    } else {
      next.push({ name: entry.name, SLACK_USER_TOKEN: entry.SLACK_USER_TOKEN, SLACK_COOKIE: entry.SLACK_COOKIE })
    }
  }
  return `${JSON.stringify({ ...raw, slack: next }, null, 2)}\n`
}

function entriesJson(entries: readonly SlackAccountEntry[]): string[] {
  return JSON.stringify(entries, null, 2).split('\n')
}

/** Applies a plan. Returned lines never contain token or cookie values, except in print mode (by design). */
export function applyCredentialWrite(
  plan: WritePlan,
  paths: { envPath: string; configPath: string },
  fs: WriterFs,
): { readonly lines: readonly string[]; readonly errLines: readonly string[] } {
  switch (plan.kind) {
    case 'print':
      return {
        lines: [...Object.entries(plan.env).map(([key, value]) => formatEnvLine(key, value)), '', ...entriesJson(plan.entries)],
        errLines: ['warning: the output contains secrets (session tokens and cookie): do not share it or store it in logs'],
      }
    case 'legacy':
      writeEnv(paths.envPath, plan.env, fs)
      return { lines: [`saved the default Slack account to ${paths.envPath} (SLACK_USER_TOKEN, SLACK_COOKIE)`], errLines: [] }
    case 'snippet':
      writeEnv(paths.envPath, plan.env, fs)
      return {
        lines: [
          ...plan.entries.map((entry) => `saved ${entry.name} to ${paths.envPath}`),
          '',
          `Add these entries to the "slack" array of ${paths.configPath}:`,
          ...entriesJson(plan.entries),
          '',
          `Note: creating ${paths.configPath} switches every platform to file-based configuration: each platform then needs its own entries in that file.`,
        ],
        errLines: [],
      }
    case 'config': {
      const config = nextConfigContent(fs.readFileSync(paths.configPath, 'utf8'), plan.entries)
      writeEnv(paths.envPath, plan.env, fs)
      const tmp = `${paths.configPath}.tmp`
      fs.writeFileSync(tmp, config, { mode: OWNER_ONLY })
      fs.renameSync(tmp, paths.configPath)
      return { lines: plan.entries.map((entry) => `saved ${entry.name} to ${paths.envPath} and ${paths.configPath}`), errLines: [] }
    }
  }
}
