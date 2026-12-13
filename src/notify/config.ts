// Notifier settings: env switches, the config file, secrets presence, target and callback
// availability (Req 1.8, 8.5, 14.1 to 14.6). Reads env only from the argument it is given
// (no process.env), so the ingress module can use loadNotifyFile safely. Secret values never
// appear in warnings, problems, or availability reasons.
import * as fs from 'node:fs'
import { resolveDataFile } from '../db-path'
import { readSigningKey } from '../ingress/capability'
import { formatProblem, parseNotifyFile, type ConfigProblem } from './config-parse'
import type { ChannelKind, NotifyFileConfig } from './types'

type Env = Readonly<Record<string, string | undefined>>

export interface NotifySecrets {
  readonly ntfyToken: string | null
  readonly pushover: { readonly appToken: string; readonly userKey: string } | null
  readonly telegramBotToken: string | null
  /** from readSigningKey(env); null when unset or too short */
  readonly signingKey: string | null
}
export interface TargetAvailability { readonly id: string; readonly channel: ChannelKind; readonly available: boolean; readonly reason: string | null }
export interface CallbackAvailability { readonly available: boolean; readonly reason: string | null }
export interface ResolvedNotifyConfig {
  readonly path: string
  readonly file: NotifyFileConfig
  /** never logged or printed */
  readonly secrets: NotifySecrets
  readonly targets: readonly TargetAvailability[]
  readonly callbacks: CallbackAvailability
  readonly pollMs: number
  readonly healthPollMs: number
  readonly retentionDays: number
}
export type NotifyConfigResult =
  | { readonly state: 'disabled'; readonly reason: string }
  | { readonly state: 'invalid'; readonly path: string; readonly problems: readonly ConfigProblem[] }
  | { readonly state: 'ok'; readonly config: ResolvedNotifyConfig; readonly warnings: readonly string[] }
export type NotifyFileResult =
  | { readonly state: 'disabled' | 'invalid'; readonly reason: string }
  | { readonly state: 'ok'; readonly file: NotifyFileConfig }

export const DEFAULT_POLL_MS = 5000
export const DEFAULT_HEALTH_POLL_MS = 30000
export const DEFAULT_RETENTION_DAYS = 30

export function defaultReadFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** resolveDataFile('khipu.notify.json', 'KHIPU_NOTIFY_CONFIG', { env }) on the env passed in (D5, D15). */
export function notifyConfigPath(env: Env): string {
  return resolveDataFile('khipu.notify.json', 'KHIPU_NOTIFY_CONFIG', { env: env as NodeJS.ProcessEnv })
}

const secret = (env: Env, name: string): string | null => {
  const v = env[name]
  return v !== undefined && v.trim() !== '' ? v.trim() : null
}

function intSetting(env: Env, name: string, min: number, max: number, fallback: number, warnings: string[]): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    warnings.push(`[notify] ${name} must be an integer from ${min} to ${max}; using ${fallback}`)
    return fallback
  }
  return n
}

type FileLoad = { readonly kind: 'disabled' | 'invalid'; readonly reason: string; readonly problems: readonly ConfigProblem[] } | { readonly kind: 'ok'; readonly file: NotifyFileConfig }

function loadFile(env: Env, path: string, readFile: (path: string) => string | null): FileLoad {
  if (env['KHIPU_NOTIFY'] === '0') return { kind: 'disabled', reason: 'KHIPU_NOTIFY=0', problems: [] }
  let text: string | null
  try {
    text = readFile(path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'read error'
    return { kind: 'invalid', reason: `cannot read ${path}`, problems: [{ path: '', message: `cannot read the file (${code})` }] }
  }
  if (text === null) return { kind: 'disabled', reason: `no config file at ${path}`, problems: [] }
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { kind: 'invalid', reason: `invalid config at ${path}`, problems: [{ path: '', message: 'not valid JSON' }] } }
  const parsed = parseNotifyFile(raw)
  return parsed.ok ? { kind: 'ok', file: parsed.config } : { kind: 'invalid', reason: `invalid config at ${path}`, problems: parsed.problems }
}

/** File-only load for the ingress process: parses the file and reads no secret names. */
export function loadNotifyFile(env: Env, readFile: (path: string) => string | null = defaultReadFile): NotifyFileResult {
  const loaded = loadFile(env, notifyConfigPath(env), readFile)
  return loaded.kind === 'ok' ? { state: 'ok', file: loaded.file } : { state: loaded.kind, reason: loaded.reason }
}

function readSecrets(env: Env, warnings: string[]): { secrets: NotifySecrets; signingReason: string | null } {
  const appToken = secret(env, 'PUSHOVER_APP_TOKEN')
  const userKey = secret(env, 'PUSHOVER_USER_KEY')
  const signing = readSigningKey(env as NodeJS.ProcessEnv)
  let signingKey: string | null = null
  let signingReason: string | null = null
  if (!signing.ok) {
    signingReason = 'INGRESS_SIGNING_KEY too short'
    warnings.push(`[notify] INGRESS_SIGNING_KEY is shorter than ${signing.minLength} characters; callback links are disabled`)
  } else if (signing.signingKey === null) signingReason = 'INGRESS_SIGNING_KEY not set'
  else signingKey = signing.signingKey
  return {
    secrets: {
      ntfyToken: secret(env, 'NTFY_TOKEN'),
      pushover: appToken !== null && userKey !== null ? { appToken, userKey } : null,
      telegramBotToken: secret(env, 'TELEGRAM_NOTIFY_BOT_TOKEN'),
      signingKey,
    },
    signingReason,
  }
}

export function availabilityOf(file: NotifyFileConfig, secrets: NotifySecrets): TargetAvailability[] {
  return file.targets.map((t): TargetAvailability => {
    if (t.channel === 'pushover' && secrets.pushover === null) return { id: t.id, channel: t.channel, available: false, reason: 'PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY are required' }
    if (t.channel === 'telegram' && secrets.telegramBotToken === null) return { id: t.id, channel: t.channel, available: false, reason: 'TELEGRAM_NOTIFY_BOT_TOKEN not set' }
    return { id: t.id, channel: t.channel, available: true, reason: null }
  })
}

export function resolveNotifyConfig(env: Env, readFile: (path: string) => string | null = defaultReadFile): NotifyConfigResult {
  const path = notifyConfigPath(env)
  const loaded = loadFile(env, path, readFile)
  if (loaded.kind !== 'ok') {
    return loaded.kind === 'disabled' ? { state: 'disabled', reason: loaded.reason } : { state: 'invalid', path, problems: loaded.problems }
  }
  const warnings: string[] = []
  const { secrets, signingReason } = readSecrets(env, warnings)
  const targets = availabilityOf(loaded.file, secrets)
  for (const t of targets) if (!t.available) warnings.push(`[notify] target ${t.id} unavailable (${t.reason})`)
  const callbackReason = loaded.file.public_base_url === null ? 'public_base_url not set' : signingReason
  return {
    state: 'ok',
    warnings,
    config: {
      path,
      file: loaded.file,
      secrets,
      targets,
      callbacks: { available: callbackReason === null, reason: callbackReason },
      pollMs: intSetting(env, 'KHIPU_NOTIFY_POLL_MS', 1000, 60000, DEFAULT_POLL_MS, warnings),
      healthPollMs: intSetting(env, 'KHIPU_NOTIFY_HEALTH_POLL_MS', 5000, 60000, DEFAULT_HEALTH_POLL_MS, warnings),
      retentionDays: intSetting(env, 'KHIPU_NOTIFY_RETENTION_DAYS', 1, 3650, DEFAULT_RETENTION_DAYS, warnings),
    },
  }
}

export function describeProblems(problems: readonly ConfigProblem[]): string[] {
  return problems.map((p) => `[notify] config problem: ${formatProblem(p)}`)
}
