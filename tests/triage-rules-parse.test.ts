import { describe, it, expect } from 'vitest'
import { parseRules, type ParseRulesResult } from '../src/triage/rules-parse'
import { platformLintWarnings } from '../src/triage/rules-platforms'
import { EXPEDITION_RULES } from './fixtures/triage-fixtures'

const parse = (doc: unknown): ParseRulesResult => parseRules(JSON.stringify(doc), 'fp0123456789')
const problemsOf = (doc: unknown): Array<{ path: string; message: string }> => {
  const r = parse(doc)
  if (r.ok) throw new Error('expected problems')
  return [...r.problems]
}

describe('parseRules (Req 2.1 to 2.4, 2.7, 8.3)', () => {
  it('normalizes the expedition file', () => {
    const r = parse({ version: 1, ...EXPEDITION_RULES })
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    const set = r.ruleSet
    expect(set.default_policy).toBe('skip')
    expect(set.default_llm).toBe('any')
    expect(set.default_on_failure).toBe('skip')
    expect(set.default_urgency).toBe('normal')
    expect(set.identity).toEqual({ names: ['me-user'], ids: ['U0ME'] })
    expect(set.fingerprint).toBe('fp0123456789')
    const [exp, noise] = set.rules
    expect(exp.match.platform).toEqual(['slack'])
    expect(exp.match.account).toEqual(['work'])
    expect(exp.match.chat).toEqual([{ kind: 'name_or_external', value: '08-expedition' }])
    expect(exp.match.regex?.flags).toBe('i')
    expect(exp.on_failure).toBe('notify')
    expect(exp.llm).toBe('any')
    expect(exp.action).toEqual({ id: 'adv-report', params: { transaction: '${tx}' } })
    expect(noise.match.keywords).toEqual(['lunch'])
    expect(noise.on_failure).toBe('skip')
    expect(noise.index).toBe(1)
  })

  it('accepts lists, id:<n> chats, flags, booleans, and explicit defaults', () => {
    const r = parse({
      version: 1, default_policy: 'llm', default_llm: 'local-only', default_on_failure: 'notify', default_urgency: 'high',
      identity: { names: '@Me', ids: ['U1', 'U2'] },
      rules: [{
        id: 'r1', policy: 'always-notify', urgency: 'low', on_failure: 'notify', llm: 'local-only',
        match: { chat: ['id:42', 'C123'], chat_type: ['User'], sender: ['Boss', 'U9'], keywords: 'URGENT', regex: 'x', regex_flags: 'ms', dm_to_me: true, mention: false },
      }],
    })
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    const rule = r.ruleSet.rules[0]
    expect(r.ruleSet.identity).toEqual({ names: ['me'], ids: ['U1', 'U2'] })
    expect(rule.match.chat).toEqual([{ kind: 'archive_id', id: 42 }, { kind: 'name_or_external', value: 'C123' }])
    expect(rule.match.chat_type).toEqual(['user'])
    expect(rule.match.sender).toEqual(['Boss', 'U9'])
    expect(rule.match.keywords).toEqual(['urgent'])
    expect(rule.match.regex?.flags).toBe('ms')
    expect(rule.match.dm_to_me).toBe(true)
    expect(rule.match.mention).toBe(false)
    expect(r.ruleSet.default_policy).toBe('llm')
  })

  it('defaults on_failure from urgency: notify for high and critical, skip otherwise', () => {
    const r = parse({ version: 1, rules: ['low', 'normal', 'high', 'critical'].map((u) => ({ id: `r-${u}`, policy: 'llm', urgency: u })).concat([{ id: 'none', policy: 'llm' } as never]) })
    if (!r.ok) throw new Error('invalid')
    expect(r.ruleSet.rules.map((x) => x.on_failure)).toEqual(['skip', 'skip', 'notify', 'notify', 'skip'])
  })

  it.each([
    [{ version: 2 }, 'version'],
    [{ version: 1, default_policy: 'maybe' }, 'default_policy'],
    [{ version: 1, extra: 1 }, 'extra'],
    [{ version: 1, rules: {} }, 'rules'],
    [{ version: 1, rules: [{ policy: 'skip' }] }, 'rules[0].id'],
    [{ version: 1, rules: [{ id: 'Bad', policy: 'skip' }] }, 'rules[0](Bad).id'],
    [{ version: 1, rules: [{ id: 'a' }] }, 'rules[0](a).policy'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', urgency: 'meh' }] }, 'rules[0](a).urgency'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', colour: 'red' }] }, 'rules[0](a).colour'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { colour: 'red' } }] }, 'rules[0](a).match.colour'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { platform: 'my_space' } }] }, 'rules[0](a).match.platform'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { keywords: [] } }] }, 'rules[0](a).match.keywords'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { regex: '(' } }] }, 'rules[0](a).match.regex'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { regex: 'a'.repeat(501) } }] }, 'rules[0](a).match.regex'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { regex: 'a', regex_flags: 'g' } }] }, 'rules[0](a).match.regex_flags'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', match: { dm_to_me: 'yes' } }] }, 'rules[0](a).match.dm_to_me'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', action: { id: 'Bad' } }] }, 'rules[0](a).action.id'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', action: { id: 'ok', params: [1] } }] }, 'rules[0](a).action.params'],
    [{ version: 1, rules: [{ id: 'a', policy: 'skip', hint: 'h'.repeat(1001) }] }, 'rules[0](a).hint'],
    [{ version: 1, identity: { names: 5 } }, 'identity.names'],
  ])('names the offending field %#', (doc, path) => {
    expect(problemsOf(doc).map((p) => p.path)).toContain(path)
  })

  it('accepts linkedin as a built-in platform: no warning, no archive read, and listed among the accepted names', () => {
    const r = parse({ version: 1, rules: [{ id: 'r', policy: 'skip', match: { platform: 'LinkedIn' } }] })
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect(r.ruleSet.rules[0].match.platform).toEqual(['linkedin'])
    expect(platformLintWarnings(r.ruleSet, () => { throw new Error('must not open the archive') })).toEqual([])
    const [problem] = problemsOf({ version: 1, rules: [{ id: 'r', policy: 'skip', match: { platform: 'my_space' } }] })
    expect(problem.message).toMatch(/accepted: telegram, .*\blinkedin\b/)
  })

  it('reports duplicate ids', () => {
    const problems = problemsOf({ version: 1, rules: [{ id: 'a', policy: 'skip' }, { id: 'a', policy: 'llm' }] })
    expect(problems).toEqual([{ path: 'rules[1](a).id', message: 'duplicate rule id "a"' }])
  })

  it('reports every problem of a file with several errors in one result', () => {
    const problems = problemsOf({
      version: 3,
      default_policy: 'x',
      rules: [{ id: 'a', policy: 'nope' }, { id: 'b', policy: 'skip', match: { regex: '[' } }, 'not-a-rule'],
    })
    expect(problems.map((p) => p.path)).toEqual(['version', 'default_policy', 'rules[0](a).policy', 'rules[1](b).match.regex', 'rules[2]'])
  })

  it('rejects text that is not JSON without throwing', () => {
    const r = parseRules('{ nope', 'fp')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problems[0].path).toBe('(file)')
  })
})
