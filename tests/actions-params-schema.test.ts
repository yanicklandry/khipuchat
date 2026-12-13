import { describe, expect, it } from 'vitest'
import { canonicalParams, paramsHash, parseParamsSchema, toDescriptorSchema, validateParams } from '../src/actions/params-schema'
import type { ParamsSchema } from '../src/actions/types'

const root = (properties: Record<string, unknown>, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties, ...over })

function schemaOf(properties: Record<string, unknown>): ParamsSchema {
  const r = parseParamsSchema(root(properties))
  if (!r.ok) throw new Error(JSON.stringify(r.problems))
  return r.schema
}
const fields = (raw: unknown): string[] => {
  const r = parseParamsSchema(raw)
  return r.ok ? [] : r.problems.map((p) => p.field)
}

const SCHEMA = schemaOf({
  tx: { type: 'string', pattern: '^[A-Z]-[0-9]{1,5}$' },
  kind: { type: 'string', enum: ['adv', 'other'], description: 'Report kind' },
  count: { type: 'integer', minimum: 1, maximum: 10 },
  ratio: { type: 'number', minimum: 0 },
  draft: { type: 'boolean' },
})

describe('parameter schema subset (Req 2.1 to 2.3)', () => {
  it('accepts flat scalar schemas in declaration order and an omitted schema as no parameters', () => {
    expect(SCHEMA.order).toEqual(['tx', 'kind', 'count', 'ratio', 'draft'])
    expect(SCHEMA.properties['tx']).toMatchObject({ type: 'string', maxLength: 256 })
    expect(parseParamsSchema(undefined)).toEqual({ ok: true, schema: { properties: {}, order: [] } })
  })

  it('rejects nested objects, arrays, combinators, and unknown keywords by name', () => {
    expect(fields(root({ a: { type: 'object' } }))).toEqual(['params.a.type'])
    expect(fields(root({ a: { type: 'array' } }))).toEqual(['params.a.type'])
    expect(fields(root({ a: { type: 'string', enum: ['x'], format: 'date' } }))).toEqual(['params.a.format'])
    expect(fields(root({}, { anyOf: [] }))).toEqual(['params.anyOf'])
    expect(fields(root({ a: { $ref: '#/x' } }))).toEqual(['params.a.type'])
    expect(fields(root({ a: { type: 'integer', pattern: '^1$' } }))).toEqual(['params.a.pattern'])
  })

  it('requires strict roots: object type, no extra properties, every property required, at most 10', () => {
    expect(fields(root({ a: { type: 'boolean' } }, { additionalProperties: true }))).toEqual(['params.additionalProperties'])
    expect(fields(root({ a: { type: 'boolean' }, b: { type: 'boolean' } }, { required: ['a'] }))).toEqual(['params.required'])
    expect(fields(root({}, { type: 'array' }))).toEqual(['params.type'])
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${i}`, { type: 'boolean' }]))
    expect(fields(root(eleven))).toEqual(['params.properties'])
    expect(fields(root({ 'Bad-Name': { type: 'boolean' } }))).toEqual(['params.Bad-Name'])
  })

  it('requires an enum or an anchored, compiling pattern for strings, and caps maxLength', () => {
    expect(fields(root({ a: { type: 'string' } }))).toEqual(['params.a.enum'])
    expect(fields(root({ a: { type: 'string', pattern: '[a-z]+' } }))).toEqual(['params.a.pattern'])
    expect(fields(root({ a: { type: 'string', pattern: '^[a-z]+\\$' } }))).toEqual(['params.a.pattern'])
    expect(fields(root({ a: { type: 'string', pattern: '^(a$' } }))).toEqual(['params.a.pattern'])
    expect(fields(root({ a: { type: 'string', enum: ['x', 'x'] } }))).toEqual(['params.a.enum'])
    expect(fields(root({ a: { type: 'string', enum: ['x'], maxLength: 257 } }))).toEqual(['params.a.maxLength'])
  })
})

describe('parameter validation (Req 2.4 to 2.6)', () => {
  const good = { tx: 'T-123', kind: 'adv', count: 3, ratio: 0.5, draft: false }

  it('accepts valid values and returns only declared names', () => {
    expect(validateParams(SCHEMA, good)).toEqual({ ok: true, params: good })
  })

  it('names each failing parameter, never its value', () => {
    const r = validateParams(SCHEMA, { tx: 't-123', kind: 'nope', count: 1.5, ratio: Infinity, draft: 'yes' })
    expect(r).toEqual({ ok: false, reason: 'invalid_params', failing: ['count', 'draft', 'kind', 'ratio', 'tx'] })
    expect(validateParams(SCHEMA, { ...good, count: 11 })).toMatchObject({ failing: ['count'] })
    expect(validateParams(SCHEMA, { kind: 'adv', count: 3, ratio: 0.5, draft: false })).toMatchObject({ failing: ['tx'] })
  })

  it('counts extra keys without naming them (their names come from outside)', () => {
    const r = validateParams(SCHEMA, { ...good, 'rm -rf': 1, other: 2 })
    expect(r).toEqual({ ok: false, reason: 'invalid_params', failing: ['(2 extra)'] })
  })

  it('rejects control characters, too-long values, and non-objects', () => {
    const s = schemaOf({ note: { type: 'string', pattern: '^[\\s\\S]*$', maxLength: 5 } })
    expect(validateParams(s, { note: 'a\nb' })).toMatchObject({ failing: ['note'] })
    expect(validateParams(s, { note: 'a\u007fb' })).toMatchObject({ failing: ['note'] })
    expect(validateParams(s, { note: 'abcdef' })).toMatchObject({ failing: ['note'] })
    expect(validateParams(s, ['x'])).toMatchObject({ ok: false })
    expect(validateParams(s, null)).toMatchObject({ ok: false })
  })

  it('matches the whole value even for a pattern with alternation', () => {
    const s = schemaOf({ a: { type: 'string', pattern: '^abc|def$' } })
    expect(validateParams(s, { a: 'abc' }).ok).toBe(true)
    expect(validateParams(s, { a: 'abc; rm -rf /' }).ok).toBe(false)
    expect(validateParams(s, { a: 'xxdef' }).ok).toBe(false)
  })

  it('rejects unsafe integers', () => {
    const s = schemaOf({ n: { type: 'integer' } })
    expect(validateParams(s, { n: 2 ** 60 }).ok).toBe(false)
  })
})

describe('descriptor schema and canonical params (Req 3.1)', () => {
  it('gives triage a strict schema without maxLength', () => {
    const d = toDescriptorSchema(SCHEMA)
    expect(d).toMatchObject({ type: 'object', additionalProperties: false, required: ['tx', 'kind', 'count', 'ratio', 'draft'] })
    expect(JSON.stringify(d)).not.toContain('maxLength')
    expect((d['properties'] as Record<string, unknown>)['kind']).toEqual({ type: 'string', description: 'Report kind', enum: ['adv', 'other'] })
  })

  it('canonicalizes key order and hashes to 16 hex characters', () => {
    expect(canonicalParams({ b: 1, a: 'x' })).toBe('{"a":"x","b":1}')
    expect(paramsHash({ b: 1, a: 'x' })).toBe(paramsHash({ a: 'x', b: 1 }))
    expect(paramsHash({ a: 'x' })).toMatch(/^[0-9a-f]{16}$/)
  })
})
