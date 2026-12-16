// Field readers for the rules parser: each reads one value, records a problem on error,
// and never throws. Pure.
import type { BuiltinPlatform } from '../platforms/types'
import type { ChatType } from '../db'
import type { ChatSelector, RuleConditions } from './types'

export interface RulesProblem { readonly path: string; readonly message: string }

export type Obj = Readonly<Record<string, unknown>>

export const PLATFORM_NAMES = [
  'telegram', 'imessage', 'discord', 'slack', 'whatsapp', 'email', 'signal', 'facebook', 'zalo',
] as const satisfies readonly BuiltinPlatform[]
export const CHAT_TYPES = ['user', 'group', 'channel', 'private'] as const satisfies readonly ChatType[]
export const REGEX_MAX = 500

export class Problems {
  readonly list: RulesProblem[] = []
  add(path: string, message: string): void { this.list.push({ path, message }) }
}

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function checkKeys(o: Obj, allowed: readonly string[], path: string, p: Problems): void {
  for (const key of Object.keys(o)) {
    if (!allowed.includes(key)) p.add(path === '' ? key : `${path}.${key}`, `unknown key "${key}"`)
  }
}

export function readEnum<T extends string>(o: Obj, key: string, values: readonly T[], path: string, p: Problems): T | null {
  const v = o[key]
  if (v === undefined) return null
  if (typeof v === 'string' && (values as readonly string[]).includes(v)) return v as T
  p.add(`${path}.${key}`, `must be one of ${values.join(', ')}`)
  return null
}

export function readText(o: Obj, key: string, max: number, path: string, p: Problems): string | null {
  const v = o[key]
  if (v === undefined) return null
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
    p.add(`${path}.${key}`, `must be a non-empty string of at most ${max} characters`)
    return null
  }
  return v
}

export function readBool(o: Obj, key: string, path: string, p: Problems): boolean | null {
  const v = o[key]
  if (v === undefined) return null
  if (typeof v === 'boolean') return v
  p.add(`${path}.${key}`, 'must be true or false')
  return null
}

/** A string or a non-empty list of non-empty strings; null when absent or invalid. */
export function readList(o: Obj, key: string, path: string, p: Problems): string[] | null {
  const v = o[key]
  if (v === undefined) return null
  const list = typeof v === 'string' ? [v] : v
  if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === 'string' && x.trim() !== '')) {
    p.add(`${path}.${key}`, 'must be a non-empty string or a non-empty list of non-empty strings')
    return null
  }
  return list.map((x: string) => x.trim())
}

function readEnumList<T extends string>(o: Obj, key: string, values: readonly T[], path: string, p: Problems): T[] | null {
  const list = readList(o, key, path, p)
  if (list === null) return null
  const bad = list.filter((x) => !(values as readonly string[]).includes(x.toLowerCase()))
  if (bad.length > 0) {
    p.add(`${path}.${key}`, `unknown value ${bad.map((b) => JSON.stringify(b)).join(', ')}; accepted: ${values.join(', ')}`)
    return null
  }
  return list.map((x) => x.toLowerCase() as T)
}

function toChatSelector(entry: string): ChatSelector {
  const id = /^id:(\d+)$/i.exec(entry)
  if (id) return { kind: 'archive_id', id: Number(id[1]) }
  return { kind: 'name_or_external', value: entry.replace(/^#/, '') }
}

function readRegex(o: Obj, path: string, p: Problems): RegExp | null {
  const source = o['regex']
  const flagsRaw = o['regex_flags']
  if (flagsRaw !== undefined && (typeof flagsRaw !== 'string' || !/^[imsu]*$/.test(flagsRaw) || new Set(flagsRaw).size !== flagsRaw.length)) {
    p.add(`${path}.regex_flags`, 'must be a subset of the flags i, m, s, u')
    return null
  }
  if (source === undefined) {
    if (flagsRaw !== undefined) p.add(`${path}.regex_flags`, 'needs a regex')
    return null
  }
  if (typeof source !== 'string' || source === '' || source.length > REGEX_MAX) {
    p.add(`${path}.regex`, `must be a non-empty string of at most ${REGEX_MAX} characters`)
    return null
  }
  try {
    return new RegExp(source, typeof flagsRaw === 'string' ? flagsRaw : 'i')
  } catch (err) {
    p.add(`${path}.regex`, `is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

const MATCH_KEYS = [
  'platform', 'account', 'chat', 'chat_type', 'sender', 'keywords', 'regex', 'regex_flags', 'dm_to_me', 'mention',
] as const

export function readConditions(raw: unknown, path: string, p: Problems): RuleConditions {
  const o: Obj = raw === undefined ? {} : isObj(raw) ? raw : {}
  if (raw !== undefined && !isObj(raw)) p.add(path, 'must be an object')
  checkKeys(o, MATCH_KEYS, path, p)
  const chat = readList(o, 'chat', path, p)
  const sender = readList(o, 'sender', path, p)
  const keywords = readList(o, 'keywords', path, p)
  return {
    platform: readEnumList(o, 'platform', PLATFORM_NAMES, path, p),
    account: readList(o, 'account', path, p),
    chat: chat === null ? null : chat.map(toChatSelector),
    chat_type: readEnumList(o, 'chat_type', CHAT_TYPES, path, p),
    sender,
    keywords: keywords === null ? null : keywords.map((k) => k.toLowerCase()),
    regex: readRegex(o, path, p),
    dm_to_me: readBool(o, 'dm_to_me', path, p),
    mention: readBool(o, 'mention', path, p),
  }
}
