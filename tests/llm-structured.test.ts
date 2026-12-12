import { describe, it, expect } from 'vitest'
import { compileResponseSchema, correctiveTurn } from '../src/llm-structured'
import { LlmError } from '../src/llm-errors'
import type { LlmResponseSchema } from '../src/llm-types'

interface Verdict { important: boolean; reason: string }
const verdict: LlmResponseSchema<Verdict> = {
  name: 'triage_verdict',
  schema: {
    type: 'object',
    properties: { important: { type: 'boolean' }, reason: { type: 'string' } },
    required: ['important', 'reason'],
    additionalProperties: false,
  },
}

function schemaError(schema: LlmResponseSchema<unknown>): LlmError {
  try {
    compileResponseSchema(schema)
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected schema_invalid')
}

describe('compileResponseSchema (Req 3.5)', () => {
  it.each(['', 'has space', 'x'.repeat(65), 'bad.name'])('rejects the name %j', (name) => {
    expect(schemaError({ ...verdict, name }).kind).toBe('schema_invalid')
  })

  it('rejects a non-object root', () => {
    expect(schemaError({ name: 'x', schema: { type: 'array', items: {} } }).kind).toBe('schema_invalid')
    expect(schemaError({ name: 'x', schema: {} }).kind).toBe('schema_invalid')
  })

  it('rejects a schema the validator refuses', () => {
    const err = schemaError({ name: 'x', schema: { type: 'object', properties: { a: { type: 'not-a-type' } } } })
    expect(err.kind).toBe('schema_invalid')
    expect(err.message).toContain("'x'")
  })

  it('reuses the compiled validator for the same schema', () => {
    const a = compileResponseSchema(verdict)
    const b = compileResponseSchema(verdict)
    expect(a.validate('{"important":true,"reason":"r"}')).toEqual(b.validate('{"important":true,"reason":"r"}'))
  })
})

describe('review fixes (finding 5)', () => {
  it('compiles a fresh schema object with the same $id again', () => {
    const make = (): LlmResponseSchema<unknown> => ({ name: 'v', schema: { $id: 'https://khipu.local/verdict.json', type: 'object', properties: { a: { type: 'string' } } } })
    expect(compileResponseSchema(make()).validate('{"a":"x"}').ok).toBe(true)
    expect(compileResponseSchema(make()).validate('{"a":1}').ok).toBe(false)
  })

  it('accepts a draft 2020-12 schema', () => {
    const compiled = compileResponseSchema({ name: 'v2020', schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } })
    expect(compiled.validate('{"a":"x"}').ok).toBe(true)
    expect(compiled.validate('{}').ok).toBe(false)
  })
})

describe('validate (Req 3.2 to 3.4)', () => {
  const compiled = compileResponseSchema(verdict)

  it('returns the typed value for a conforming answer', () => {
    const result = compiled.validate('{"important":true,"reason":"boss"}')
    expect(result).toEqual({ ok: true, value: { important: true, reason: 'boss' } })
  })

  it('accepts an answer wrapped in one code fence', () => {
    expect(compiled.validate('```json\n{"important":false,"reason":"spam"}\n```').ok).toBe(true)
    expect(compiled.validate('  ```\n{"important":false,"reason":"spam"}\n```  ').ok).toBe(true)
  })

  it('reports a non-JSON answer', () => {
    const result = compiled.validate('Sure! It is important.')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.problems[0]).toMatch(/not valid JSON/)
  })

  it('reports schema violations with paths, at most ten', () => {
    const result = compiled.validate('{"important":"yes","extra":1}')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.problems.some((p) => p.startsWith('/important '))).toBe(true)
      expect(result.problems.some((p) => p.startsWith('/ '))).toBe(true)
    }
    const many = compileResponseSchema({
      name: 'many',
      schema: { type: 'object', properties: Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, { type: 'string' }])) },
    })
    const bad = JSON.stringify(Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`k${i}`, i])))
    const out = many.validate(bad)
    expect(out.ok).toBe(false)
    if (!out.ok) expect(out.problems).toHaveLength(10)
  })
})

describe('correctiveTurn (Req 3.3)', () => {
  it('names the schema and lists the problems', () => {
    const turn = correctiveTurn('triage_verdict', ['/important must be boolean', '/ must have required property reason'])
    expect(turn.role).toBe('user')
    expect(turn.content).toContain("'triage_verdict'")
    expect(turn.content).toContain('/important must be boolean; / must have required property reason')
    expect(turn.content).toContain('only a JSON value')
  })
})
