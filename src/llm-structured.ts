// Structured output: compile caller JSON Schemas once, validate answers, and build the corrective
// turn for the single retry (llm-provider Req 3.2 to 3.5). The only importer of ajv.
import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020'
import { LlmError } from './llm-errors'
import type { LlmResponseSchema, LlmUserMessage } from './llm-types'

export interface CompiledSchema<T> {
  readonly name: string
  validate(raw: string): { ok: true; value: T } | { ok: false; problems: readonly string[] }
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/
const MAX_PROBLEMS = 10

// addUsedSchema: false keeps a schema's $id out of the instance registry, so a fresh schema object
// with the same $id compiles again instead of failing with "already exists".
const AJV_OPTIONS = { allErrors: true, strict: false, addUsedSchema: false } as const
const ajv = new Ajv(AJV_OPTIONS)
const ajv2020 = new Ajv2020(AJV_OPTIONS)
// Keyed by schema content, not identity: a caller that rebuilds the same schema per call (a triage
// loop) compiles it once instead of growing the validator caches on every call.
const cache = new Map<string, ValidateFunction>()

function compile(schema: object, name: string): ValidateFunction {
  const key = JSON.stringify(schema)
  const cached = cache.get(key)
  if (cached) return cached
  const dialect = (schema as Record<string, unknown>)['$schema']
  const instance = typeof dialect === 'string' && dialect.includes('2020-12') ? ajv2020 : ajv
  let fn: ValidateFunction
  try {
    fn = instance.compile(schema)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new LlmError('schema_invalid', `response schema '${name}' is not a valid JSON Schema: ${reason}`)
  }
  cache.set(key, fn)
  return fn
}

function formatErrors(errors: readonly ErrorObject[] | null | undefined): string[] {
  return (errors ?? []).slice(0, MAX_PROBLEMS).map((e) => `${e.instancePath === '' ? '/' : e.instancePath} ${e.message ?? 'is invalid'}`)
}

/** Remove one surrounding Markdown code fence (```json ... ```) if the whole answer is fenced. */
function stripFence(raw: string): string {
  const match = /^\s*```[A-Za-z0-9_-]*[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```\s*$/.exec(raw)
  return match ? match[1] : raw
}

/** Compile a caller schema; throws LlmError('schema_invalid') before any provider is contacted (Req 3.5). */
export function compileResponseSchema<T>(schema: LlmResponseSchema<T>): CompiledSchema<T> {
  if (typeof schema.name !== 'string' || !NAME.test(schema.name)) {
    throw new LlmError('schema_invalid', `response schema name must match ${NAME.source}`)
  }
  const root: unknown = schema.schema
  if (typeof root !== 'object' || root === null || Array.isArray(root) || (root as Record<string, unknown>)['type'] !== 'object') {
    throw new LlmError('schema_invalid', `response schema '${schema.name}' must have an object root (type: 'object')`)
  }
  const validateFn = compile(root, schema.name)
  return {
    name: schema.name,
    validate(raw: string) {
      let value: unknown
      try {
        value = JSON.parse(stripFence(raw))
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        return { ok: false, problems: [`answer is not valid JSON: ${reason.slice(0, 200)}`] }
      }
      if (validateFn(value)) return { ok: true, value: value as T }
      const problems = formatErrors(validateFn.errors)
      return { ok: false, problems: problems.length > 0 ? problems : ['/ does not match the schema'] }
    },
  }
}

/** The user turn sent before the single corrective retry (Req 3.3). */
export function correctiveTurn(name: string, problems: readonly string[]): LlmUserMessage {
  return {
    role: 'user',
    content: `Your previous answer did not match the JSON schema '${name}': ${problems.join('; ')}. ` +
      'Reply again with only a JSON value that matches the schema, no prose.',
  }
}
