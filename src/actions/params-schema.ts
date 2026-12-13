// The parameter schema subset and parameter validation (Req 2.1 to 2.6, 3.1). Pure.
import { createHash } from 'node:crypto'
import type { Params, ParamSpec, ParamsSchema, ParamValue } from './types'

export interface SchemaProblem { readonly field: string; readonly message: string }
export type SchemaParse = { readonly ok: true; readonly schema: ParamsSchema } | { readonly ok: false; readonly problems: readonly SchemaProblem[] }
export type ParamsCheck = { readonly ok: true; readonly params: Params } | { readonly ok: false; readonly reason: 'invalid_params'; readonly failing: readonly string[] }

export const PARAM_NAME_PATTERN = /^[a-z][a-z0-9_]{0,31}$/
export const MAX_PARAMS = 10
export const DEFAULT_MAX_LENGTH = 256
export const EMPTY_SCHEMA: ParamsSchema = { properties: {}, order: [] }
// eslint-disable-next-line no-control-regex
/** C0, DEL and C1 controls, zero-width and bidi formatting characters, line and paragraph separators. */
export const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/

const ROOT_KEYS = ['type', 'additionalProperties', 'required', 'properties']
const KEYS: Readonly<Record<ParamSpec['type'], readonly string[]>> = {
  string: ['type', 'description', 'enum', 'pattern', 'maxLength'],
  integer: ['type', 'description', 'minimum', 'maximum'],
  number: ['type', 'description', 'minimum', 'maximum'],
  boolean: ['type', 'description'],
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Matches the whole value even when the pattern uses alternation (`^a|b$`). */
export function compilePattern(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`, 'u')
}

/** Ends with an unescaped `$`. */
const anchoredEnd = (p: string): boolean => /(^|[^\\])(\\\\)*\$$/.test(p)

function stringSpec(name: string, raw: Record<string, unknown>, add: (key: string, m: string) => void): ParamSpec | null {
  const field = (k: string): string => `params.${name}.${k}`
  let en: string[] | null = null
  if (raw['enum'] !== undefined) {
    const e = raw['enum']
    if (!Array.isArray(e) || e.length < 1 || e.length > 50 || e.some((x) => typeof x !== 'string' || x.length < 1 || x.length > 256 || CONTROL_CHARS.test(x)) || new Set(e).size !== e.length) {
      add(field('enum'), 'enum must list 1 to 50 distinct strings of 1 to 256 characters')
    } else en = e as string[]
  }
  let pattern: string | null = null
  if (raw['pattern'] !== undefined) {
    const p = raw['pattern']
    if (typeof p !== 'string' || p.length > 200 || !p.startsWith('^') || !anchoredEnd(p)) add(field('pattern'), 'pattern must start with ^, end with $, and be at most 200 characters')
    else {
      try { compilePattern(p); pattern = p } catch { add(field('pattern'), 'pattern does not compile') }
    }
  }
  if (raw['enum'] === undefined && raw['pattern'] === undefined) add(field('enum'), 'a string parameter needs an enum or an anchored pattern')
  let maxLength = DEFAULT_MAX_LENGTH
  if (raw['maxLength'] !== undefined) {
    const m = raw['maxLength']
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 1 || m > DEFAULT_MAX_LENGTH) add(field('maxLength'), 'maxLength must be a whole number from 1 to 256')
    else maxLength = m
  }
  return { type: 'string', description: descriptionOf(raw), enum: en, pattern, maxLength }
}

function descriptionOf(raw: Record<string, unknown>): string | null {
  return typeof raw['description'] === 'string' ? raw['description'] : null
}

function numberSpec(name: string, type: 'integer' | 'number', raw: Record<string, unknown>, add: (key: string, m: string) => void): ParamSpec {
  const bound = (k: 'minimum' | 'maximum'): number | null => {
    const v = raw[k]
    if (v === undefined) return null
    if (typeof v !== 'number' || !Number.isFinite(v)) { add(`params.${name}.${k}`, `${k} must be a finite number`); return null }
    return v
  }
  const minimum = bound('minimum')
  const maximum = bound('maximum')
  if (minimum !== null && maximum !== null && minimum > maximum) add(`params.${name}.minimum`, 'minimum is greater than maximum')
  return { type, description: descriptionOf(raw), minimum, maximum }
}

function propertySpec(name: string, raw: unknown, add: (key: string, m: string) => void): ParamSpec | null {
  if (!isObject(raw)) { add(`params.${name}`, 'property must be an object'); return null }
  const type = raw['type']
  if (type === 'object' || type === 'array') { add(`params.${name}.type`, `nested ${type} parameters are not supported`); return null }
  if (type !== 'string' && type !== 'integer' && type !== 'number' && type !== 'boolean') { add(`params.${name}.type`, 'type must be string, integer, number, or boolean'); return null }
  for (const k of Object.keys(raw)) if (!KEYS[type].includes(k)) add(`params.${name}.${k}`, `keyword "${k}" is not supported for ${type} parameters`)
  const d = raw['description']
  if (d !== undefined && (typeof d !== 'string' || d.length > 300)) add(`params.${name}.description`, 'description must be a string of at most 300 characters')
  if (type === 'string') return stringSpec(name, raw, add)
  if (type === 'boolean') return { type, description: descriptionOf(raw) }
  return numberSpec(name, type, raw, add)
}

export function parseParamsSchema(raw: unknown): SchemaParse {
  const problems: SchemaProblem[] = []
  const add = (field: string, message: string): void => { problems.push({ field, message }) }
  if (raw === undefined) return { ok: true, schema: EMPTY_SCHEMA }
  if (!isObject(raw)) return { ok: false, problems: [{ field: 'params', message: 'params must be an object schema' }] }
  for (const k of Object.keys(raw)) if (!ROOT_KEYS.includes(k)) add(`params.${k}`, `keyword "${k}" is not supported`)
  if (raw['type'] !== 'object') add('params.type', 'type must be "object"')
  if (raw['additionalProperties'] !== false) add('params.additionalProperties', 'additionalProperties must be false')
  const props = raw['properties'] ?? {}
  if (!isObject(props)) return { ok: false, problems: [...problems, { field: 'params.properties', message: 'properties must be an object' }] }
  const names = Object.keys(props)
  if (names.length > MAX_PARAMS) add('params.properties', `at most ${MAX_PARAMS} parameters`)
  const required = raw['required'] ?? []
  if (!Array.isArray(required) || required.length !== names.length || !names.every((n) => required.includes(n))) add('params.required', 'required must list every property')
  const properties: Record<string, ParamSpec> = {}
  for (const name of names) {
    if (!PARAM_NAME_PATTERN.test(name)) { add(`params.${name}`, 'parameter names use lowercase letters, digits, and underscores, starting with a letter (at most 32)'); continue }
    const spec = propertySpec(name, props[name], add)
    if (spec !== null) properties[name] = spec
  }
  if (problems.length > 0) return { ok: false, problems }
  return { ok: true, schema: { properties, order: names } }
}

/** The JSON schema given to triage: no maxLength (enforced locally). */
export function toDescriptorSchema(schema: ParamsSchema): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const name of schema.order) {
    const s = schema.properties[name]
    const p: Record<string, unknown> = { type: s.type }
    if (s.description !== null) p['description'] = s.description
    if (s.type === 'string') {
      if (s.enum !== null) p['enum'] = [...s.enum]
      if (s.pattern !== null) p['pattern'] = s.pattern
    } else if (s.type !== 'boolean') {
      if (s.minimum !== null) p['minimum'] = s.minimum
      if (s.maximum !== null) p['maximum'] = s.maximum
    }
    properties[name] = p
  }
  return { type: 'object', additionalProperties: false, required: [...schema.order], properties }
}

function valueOk(spec: ParamSpec, v: unknown): boolean {
  switch (spec.type) {
    case 'boolean': return typeof v === 'boolean'
    case 'string':
      if (typeof v !== 'string' || v.length > spec.maxLength || CONTROL_CHARS.test(v)) return false
      if (spec.enum !== null && !spec.enum.includes(v)) return false
      return spec.pattern === null || compilePattern(spec.pattern).test(v)
    default: {
      if (typeof v !== 'number' || !Number.isFinite(v)) return false
      if (spec.type === 'integer' && !Number.isSafeInteger(v)) return false
      return (spec.minimum === null || v >= spec.minimum) && (spec.maximum === null || v <= spec.maximum)
    }
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  isObject(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

/** Failing names are declared parameter names only; extra keys are counted, never named (they come from outside). */
export function validateParams(schema: ParamsSchema, value: unknown): ParamsCheck {
  if (!isPlainObject(value)) return { ok: false, reason: 'invalid_params', failing: ['(not an object)'] }
  const failing: string[] = []
  const params: Record<string, ParamValue> = {}
  for (const name of schema.order) {
    const has = Object.prototype.hasOwnProperty.call(value, name)
    const v = has ? value[name] : undefined
    if (!has || !valueOk(schema.properties[name], v)) failing.push(name)
    else params[name] = v as ParamValue
  }
  failing.sort()
  const extra = Object.keys(value).filter((k) => !schema.order.includes(k)).length
  if (extra > 0) failing.push(`(${extra} extra)`)
  return failing.length > 0 ? { ok: false, reason: 'invalid_params', failing } : { ok: true, params }
}

/** Stable JSON: object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

export const canonicalParams = (params: Params): string => canonicalJson(params)
export const paramsHash = (params: unknown): string => createHash('sha256').update(canonicalJson(params)).digest('hex').slice(0, 16)
