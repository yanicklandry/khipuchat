import { describe, expect, it } from 'vitest'
import { describeProblem, isForbiddenPassthrough, parseActionsFile } from '../src/actions/config-parse'
import { effectivePolicy } from '../src/actions/policy'
import type { ConfigProblem } from '../src/actions/types'
import { configText, rawAction } from './fixtures/actions-fixtures'

const LOCAL = { profile: 'local', laptopEnabled: false } as const
function problems(actions: Record<string, unknown>[], ctx: { profile: 'local' | 'server'; laptopEnabled: boolean } = LOCAL): ConfigProblem[] {
  const r = parseActionsFile(configText(actions), ctx)
  return r.ok ? [] : [...r.problems]
}
const fieldsOf = (actions: Record<string, unknown>[]): string[] => problems(actions).map((p) => `${p.actionId ?? '-'}:${p.field}`)

describe('config file parsing (Req 1.2 to 1.4)', () => {
  it('applies defaults, ask-first first among them, and fingerprints the content', () => {
    const r = parseActionsFile(configText([rawAction()]), LOCAL)
    if (!r.ok) throw new Error('expected ok')
    expect(r.fingerprint).toMatch(/^[0-9a-f]{12}$/)
    expect(r.config.actions[0]).toMatchObject({
      id: 'example-report', policy: 'ask-first', timeoutS: 300, runsOn: 'server', cwd: null, env: {}, envPassthrough: [], enabled: true,
      maxRunsPerHour: 6, dedupeWindowS: 600, approvalMaxAgeS: 3600, offerMaxAgeS: 86_400, autoFrom: 'rule', report: 'all',
      args: ['--id', '${transaction_id}'],
    })
  })

  it('reports every problem with action id and field', () => {
    const list = problems([rawAction({ timeout_s: 0, policy: 'sometimes', report: 'loud', extra: 1 })])
    expect(list.map((p) => `${p.actionId}:${p.field}`).sort()).toEqual(['example-report:extra', 'example-report:policy', 'example-report:report', 'example-report:timeout_s'])
    expect(describeProblem(list[0])).toMatch(/^action example-report: /)
  })

  it('rejects bad JSON, a wrong version, and unknown top-level keys', () => {
    expect(parseActionsFile('{', LOCAL).ok).toBe(false)
    expect(parseActionsFile(JSON.stringify({ version: 2, actions: [] }), LOCAL)).toMatchObject({ ok: false, problems: [{ field: 'version' }] })
    expect(parseActionsFile(JSON.stringify({ version: 1, actions: [], other: 1 }), LOCAL)).toMatchObject({ ok: false, problems: [{ field: 'other' }] })
    expect(parseActionsFile(JSON.stringify({ version: 1, actions: [], $comment: 'ok' }), LOCAL).ok).toBe(true)
  })
})

describe('strict checks (Req 1.5 to 1.7)', () => {
  it('rejects bad and duplicate ids', () => {
    expect(fieldsOf([rawAction({ id: 'Bad_Id' })])).toEqual(['-:actions[0].id'])
    expect(fieldsOf([rawAction(), rawAction()])).toEqual(['example-report:id'])
  })

  it('rejects a relative command or working directory and NUL bytes', () => {
    expect(fieldsOf([rawAction({ command: 'bin/report' })])).toEqual(['example-report:command'])
    expect(fieldsOf([rawAction({ command: '/bin/x\u0000y' })])).toEqual(['example-report:command'])
    expect(fieldsOf([rawAction({ cwd: 'tmp' })])).toEqual(['example-report:cwd'])
  })

  it('rejects placeholders of undeclared parameters and stray ${', () => {
    expect(fieldsOf([rawAction({ args: ['${other}'] })])).toEqual(['example-report:args[0]'])
    expect(fieldsOf([rawAction({ args: ['${transaction_id'] })])).toEqual(['example-report:args[0]'])
    expect(fieldsOf([rawAction({ args: ['x\ny'] })])).toEqual(['example-report:args[0]'])
    expect(fieldsOf([rawAction({ args: ['--id=${transaction_id}', 'literal'] })])).toEqual([])
  })

  it('forbids passing through khipuchat secrets, platform credentials, and reserved names', () => {
    for (const name of ['DB_KEY', 'INGRESS_TOKEN_X', 'SLACK_USER_TOKEN', 'KHIPU_LLM_API_KEY', 'TELEGRAM_NOTIFY_BOT_TOKEN', 'MCP_TOKEN_CLAUDE', 'PUSHOVER_USER_KEY', 'KHIPU_DB_PATH', 'DB_KEY_FILE']) {
      expect(isForbiddenPassthrough(name), name).toBe(true)
      expect(fieldsOf([rawAction({ env_passthrough: [name] })]), name).toEqual(['example-report:env_passthrough'])
    }
    expect(isForbiddenPassthrough('ADV_TOOL_TOKEN')).toBe(false)
    expect(fieldsOf([rawAction({ env_passthrough: ['ADV_TOOL_TOKEN'] })])).toEqual([])
  })

  it('rejects env names the runner sets and invalid env entries', () => {
    expect(fieldsOf([rawAction({ env: { KHIPU_PARAM_TRANSACTION_ID: 'x' } })])).toEqual(['example-report:env.KHIPU_PARAM_TRANSACTION_ID'])
    expect(fieldsOf([rawAction({ env: { KHIPU_RUN_ID: '1' } })])).toEqual(['example-report:env.KHIPU_RUN_ID'])
    expect(fieldsOf([rawAction({ env: { lower: 'x' } })])).toEqual(['example-report:env.lower'])
    expect(fieldsOf([rawAction({ env: { MODE: 'fast' } })])).toEqual([])
  })

  it('reports parameter schema problems under the action', () => {
    expect(fieldsOf([rawAction({ params: { type: 'object', additionalProperties: false, required: ['a'], properties: { a: { type: 'string' } } }, args: ['${a}'] })]))
      .toEqual(['example-report:params.a.enum'])
  })

  it('rejects an enabled laptop action on a server without the milestone, with the explanation (Req 12.9)', () => {
    const list = problems([rawAction({ runs_on: 'laptop' })], { profile: 'server', laptopEnabled: false })
    expect(list).toHaveLength(1)
    expect(list[0].message).toMatch(/laptop milestone/)
    expect(problems([rawAction({ runs_on: 'laptop', enabled: false })], { profile: 'server', laptopEnabled: false })).toEqual([])
    expect(problems([rawAction({ runs_on: 'laptop' })])).toEqual([])
  })
})

describe('effective policy (Req 5.1 to 5.4)', () => {
  const cases: Array<[policy: 'ask-first' | 'auto', auto: boolean, from: 'rule' | 'any', outcome: 'rule' | 'llm' | 'fallback' | null, expected: string]> = [
    ['ask-first', true, 'any', 'rule', 'ask-first'],
    ['auto', true, 'rule', 'rule', 'auto'],
    ['auto', true, 'rule', 'fallback', 'auto'],
    ['auto', true, 'rule', 'llm', 'ask-first'],
    ['auto', true, 'rule', null, 'ask-first'],
    ['auto', true, 'any', 'llm', 'auto'],
    ['auto', true, 'any', 'rule', 'auto'],
    ['auto', true, 'any', null, 'ask-first'],
    ['auto', false, 'any', 'rule', 'ask-first'],
    ['auto', false, 'rule', 'rule', 'ask-first'],
  ]
  it.each(cases)('%s auto-switch=%s from=%s outcome=%s => %s', (policy, auto, from, outcome, expected) => {
    expect(effectivePolicy({ policy, autoFrom: from }, { autoEnabled: auto }, outcome)).toBe(expected)
  })
})
