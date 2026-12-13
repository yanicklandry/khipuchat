// Field-level validators for khipu.notify.json. Pure; every problem is collected with its
// setting path, nothing throws.
import type { Urgency } from '../triage/types'
import {
  TARGET_ID_PATTERN, type PushoverTarget, type RedactionLevel, type TargetConfig, REDACTION_LEVELS,
} from './types'

export interface ConfigProblem { readonly path: string; readonly message: string }

export class Problems {
  readonly list: ConfigProblem[] = []
  add(path: string, message: string): void { this.list.push({ path, message }) }
}

export type Obj = Record<string, unknown>
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

export const URGENCY_VALUES: readonly Urgency[] = ['low', 'normal', 'high', 'critical']

/** Reports keys not in `allowed`. */
export function unknownKeys(p: Problems, path: string, value: Obj, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) p.add(path === '' ? key : `${path}.${key}`, 'unknown setting')
  }
}

export function intIn(p: Problems, path: string, value: unknown, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    p.add(path, `must be an integer from ${min} to ${max}`)
    return fallback
  }
  return value
}

export function bool(p: Problems, path: string, value: unknown, fallback: boolean): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') { p.add(path, 'must be true or false'); return fallback }
  return value
}

export function optString(p: Problems, path: string, value: unknown, pattern: RegExp, hint: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !pattern.test(value)) { p.add(path, hint); return null }
  return value
}

export function level(p: Problems, path: string, value: unknown, fallback: RedactionLevel | null): RedactionLevel | null {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string' || !(REDACTION_LEVELS as readonly string[]).includes(value)) {
    p.add(path, `must be one of ${REDACTION_LEVELS.join(', ')}`)
    return fallback
  }
  return value as RedactionLevel
}

export function urgency(p: Problems, path: string, value: unknown, fallback: Urgency): Urgency {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !(URGENCY_VALUES as readonly string[]).includes(value)) {
    p.add(path, `must be one of ${URGENCY_VALUES.join(', ')}`)
    return fallback
  }
  return value as Urgency
}

export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/** https URL, or http on a loopback host (local testing). */
export function isHttpsOrLoopback(raw: string): boolean {
  let url: URL
  try { url = new URL(raw) } catch { return false }
  if (url.username !== '' || url.password !== '') return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

const NTFY_KEYS = ['channel', 'redaction', 'server', 'topic', 'cache']
const PUSHOVER_KEYS = ['channel', 'redaction', 'device', 'sound', 'emergency']
const TELEGRAM_KEYS = ['channel', 'redaction', 'chat_id', 'allowed_user_ids']
const CHAT_ID = /^-?[0-9]{1,20}$/
const USER_ID = /^[0-9]{1,20}$/

export function parseTarget(p: Problems, id: string, raw: unknown): TargetConfig | null {
  const path = `targets.${id}`
  if (!TARGET_ID_PATTERN.test(id)) p.add(path, 'target id must be 1 to 32 lowercase letters, digits or hyphens, starting with a letter')
  if (!isObj(raw)) { p.add(path, 'must be an object'); return null }
  const redaction = level(p, `${path}.redaction`, raw['redaction'], null)
  switch (raw['channel']) {
    case 'ntfy': {
      unknownKeys(p, path, raw, NTFY_KEYS)
      const server = raw['server']
      if (typeof server !== 'string' || !isHttpsOrLoopback(server)) p.add(`${path}.server`, 'must be an https URL')
      const topic = raw['topic']
      if (typeof topic !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(topic)) p.add(`${path}.topic`, 'must be 1 to 64 letters, digits, "_" or "-"')
      return { id, channel: 'ntfy', redaction, server: String(server ?? '').replace(/\/+$/, ''), topic: String(topic ?? ''), cache: bool(p, `${path}.cache`, raw['cache'], true) }
    }
    case 'pushover': {
      unknownKeys(p, path, raw, PUSHOVER_KEYS)
      const em = raw['emergency'] === undefined ? {} : raw['emergency']
      if (!isObj(em)) p.add(`${path}.emergency`, 'must be an object')
      const e = isObj(em) ? em : {}
      if (isObj(em)) unknownKeys(p, `${path}.emergency`, em, ['retry_s', 'expire_s'])
      const target: PushoverTarget = {
        id, channel: 'pushover', redaction,
        device: optString(p, `${path}.device`, raw['device'], /^[A-Za-z0-9_-]{1,25}$/, 'must be 1 to 25 letters, digits, "_" or "-"'),
        sound: optString(p, `${path}.sound`, raw['sound'], /^[a-z0-9_-]{1,32}$/, 'must be a Pushover sound name'),
        emergency: { retry_s: intIn(p, `${path}.emergency.retry_s`, e['retry_s'], 30, 10800, 60), expire_s: intIn(p, `${path}.emergency.expire_s`, e['expire_s'], 60, 10800, 1800) },
      }
      return target
    }
    case 'telegram': {
      unknownKeys(p, path, raw, TELEGRAM_KEYS)
      const chat = raw['chat_id']
      const chatId = typeof chat === 'number' && Number.isSafeInteger(chat) ? String(chat) : chat
      if (typeof chatId !== 'string' || !CHAT_ID.test(chatId)) { p.add(`${path}.chat_id`, 'must be a numeric Telegram chat id'); return null }
      const users = raw['allowed_user_ids']
      let allowed: string[]
      if (users === undefined) {
        if (chatId.startsWith('-')) p.add(`${path}.allowed_user_ids`, 'is required for a group chat')
        allowed = chatId.startsWith('-') ? [] : [chatId]
      } else if (!Array.isArray(users) || users.length === 0) {
        p.add(`${path}.allowed_user_ids`, 'must be a non-empty list of numeric user ids')
        allowed = []
      } else {
        allowed = users.map((u) => (typeof u === 'number' && Number.isSafeInteger(u) ? String(u) : u)).filter((u): u is string => typeof u === 'string' && USER_ID.test(u))
        if (allowed.length !== users.length) p.add(`${path}.allowed_user_ids`, 'must contain numeric user ids only')
      }
      return { id, channel: 'telegram', redaction, chat_id: chatId, allowed_user_ids: allowed }
    }
    default:
      p.add(`${path}.channel`, 'must be one of ntfy, pushover, telegram')
      return null
  }
}
