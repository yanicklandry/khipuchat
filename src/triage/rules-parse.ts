// Validates the triage rules file (version 1) into a normalized TriageRuleSet, or returns
// every problem found (Req 2.1 to 2.4, 2.7, 8.3). Pure; never throws. Never reads the
// Slack watch list (Req 2.9).
import {
  FAILURE_BEHAVIORS, POLICIES, ROUTINGS, URGENCIES,
  type FailureBehavior, type JsonValue, type LlmRouting, type RuleActionMapping, type TriageIdentity,
  type TriagePolicy, type TriageRule, type TriageRuleSet, type Urgency,
} from './types'
import {
  Problems, checkKeys, isObj, readConditions, readEnum, readList, readText,
  type Obj, type RulesProblem,
} from './rules-parse-fields'

export type { RulesProblem } from './rules-parse-fields'

export type ParseRulesResult =
  | { readonly ok: true; readonly ruleSet: TriageRuleSet }
  | { readonly ok: false; readonly problems: readonly RulesProblem[] }

export const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const TOP_KEYS = ['version', 'default_policy', 'default_llm', 'default_on_failure', 'default_urgency', 'identity', 'rules', '$comment']
const RULE_KEYS = ['id', 'description', 'match', 'policy', 'urgency', 'hint', 'action', 'llm', 'on_failure', '$comment']

function isJsonValue(v: unknown, depth = 0): v is JsonValue {
  if (depth > 20) return false
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
  if (typeof v === 'number') return Number.isFinite(v)
  if (Array.isArray(v)) return v.every((x) => isJsonValue(x, depth + 1))
  if (isObj(v)) return Object.values(v).every((x) => isJsonValue(x, depth + 1))
  return false
}

function readAction(o: Obj, path: string, p: Problems): RuleActionMapping | null {
  const raw = o['action']
  if (raw === undefined) return null
  const at = `${path}.action`
  if (!isObj(raw)) {
    p.add(at, 'must be an object { id, params? }')
    return null
  }
  checkKeys(raw, ['id', 'params'], at, p)
  const id = raw['id']
  const params = raw['params'] ?? {}
  let ok = true
  if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
    p.add(`${at}.id`, 'must be an action id (lowercase letters, digits, hyphens, starting with a letter)')
    ok = false
  }
  if (!isObj(params) || !isJsonValue(params)) {
    p.add(`${at}.params`, 'must be an object of JSON values')
    ok = false
  }
  return ok ? { id: id as string, params: params as Readonly<Record<string, JsonValue>> } : null
}

function resolveOnFailure(explicit: FailureBehavior | null, urgency: Urgency | null): FailureBehavior {
  if (explicit !== null) return explicit
  return urgency === 'high' || urgency === 'critical' ? 'notify' : 'skip'
}

function readRule(raw: unknown, index: number, seen: Set<string>, p: Problems): TriageRule | null {
  const idRaw = isObj(raw) ? raw['id'] : undefined
  const path = `rules[${index}]${typeof idRaw === 'string' ? `(${idRaw})` : ''}`
  if (!isObj(raw)) {
    p.add(path, 'must be an object')
    return null
  }
  const before = p.list.length
  checkKeys(raw, RULE_KEYS, path, p)
  if (typeof idRaw !== 'string' || !RULE_ID_PATTERN.test(idRaw)) {
    p.add(`${path}.id`, 'is required: 1 to 64 lowercase letters, digits, or hyphens, starting with a letter or digit')
  } else if (seen.has(idRaw)) {
    p.add(`${path}.id`, `duplicate rule id "${idRaw}"`)
  } else {
    seen.add(idRaw)
  }
  const policy = readEnum<TriagePolicy>(raw, 'policy', POLICIES, path, p)
  if (raw['policy'] === undefined) p.add(`${path}.policy`, `is required: one of ${POLICIES.join(', ')}`)
  const urgency = readEnum<Urgency>(raw, 'urgency', URGENCIES, path, p)
  const rule: TriageRule = {
    id: typeof idRaw === 'string' ? idRaw : '',
    index,
    description: readText(raw, 'description', 300, path, p),
    match: readConditions(raw['match'], `${path}.match`, p),
    policy: policy ?? 'skip',
    urgency,
    hint: readText(raw, 'hint', 1000, path, p),
    action: readAction(raw, path, p),
    llm: readEnum<LlmRouting>(raw, 'llm', ROUTINGS, path, p) ?? 'any',
    on_failure: resolveOnFailure(readEnum<FailureBehavior>(raw, 'on_failure', FAILURE_BEHAVIORS, path, p), urgency),
  }
  return p.list.length === before ? rule : null
}

function readIdentity(raw: unknown, p: Problems): TriageIdentity {
  if (raw === undefined) return { names: [], ids: [] }
  if (!isObj(raw)) {
    p.add('identity', 'must be an object { names?, ids? }')
    return { names: [], ids: [] }
  }
  checkKeys(raw, ['names', 'ids'], 'identity', p)
  return {
    names: (readList(raw, 'names', 'identity', p) ?? []).map((n) => n.replace(/^@/, '').toLowerCase()),
    ids: readList(raw, 'ids', 'identity', p) ?? [],
  }
}

export function parseRules(text: string, fingerprint: string): ParseRulesResult {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch (err) {
    return { ok: false, problems: [{ path: '(file)', message: `is not valid JSON: ${err instanceof Error ? err.message : String(err)}` }] }
  }
  if (!isObj(doc)) return { ok: false, problems: [{ path: '(file)', message: 'must be a JSON object' }] }
  const p = new Problems()
  checkKeys(doc, TOP_KEYS, '', p)
  if (doc['version'] !== 1) p.add('version', 'is required and must be 1')
  const defaultPolicy = readEnum<TriagePolicy>(doc, 'default_policy', POLICIES, '', p)
  const defaultLlm = readEnum<LlmRouting>(doc, 'default_llm', ROUTINGS, '', p)
  const defaultOnFailure = readEnum<FailureBehavior>(doc, 'default_on_failure', FAILURE_BEHAVIORS, '', p)
  const defaultUrgency = readEnum<Urgency>(doc, 'default_urgency', URGENCIES, '', p)
  const identity = readIdentity(doc['identity'], p)
  const rawRules = doc['rules'] ?? []
  const rules: TriageRule[] = []
  if (!Array.isArray(rawRules)) {
    p.add('rules', 'must be a list')
  } else {
    const seen = new Set<string>()
    rawRules.forEach((raw: unknown, i: number) => {
      const rule = readRule(raw, i, seen, p)
      if (rule !== null) rules.push(rule)
    })
  }
  if (p.list.length > 0) return { ok: false, problems: p.list.map((x) => ({ ...x, path: x.path.replace(/^\./, '') })) }
  return {
    ok: true,
    ruleSet: {
      version: 1,
      default_policy: defaultPolicy ?? 'skip',
      default_llm: defaultLlm ?? 'any',
      default_on_failure: defaultOnFailure ?? 'skip',
      default_urgency: defaultUrgency ?? 'normal',
      identity,
      rules,
      fingerprint,
    },
  }
}

/** One line per problem, for logs and the rules test command. */
export function formatProblem(problem: RulesProblem): string {
  return `${problem.path}: ${problem.message}`
}
