import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseRules } from '../src/triage/rules-parse'

const ROOT = path.join(__dirname, '..')
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const SETTINGS = [...new Set(read('src/triage/config.ts').match(/KHIPU_TRIAGE(?:_[A-Z_]+)?\b/g) ?? [])].filter((s) => !s.endsWith('_'))

describe('shipped triage example and settings template (Req 2.1 to 2.3)', () => {
  it('parses the example rules file without problems', () => {
    const result = parseRules(read('khipu.triage.example.json'), 'example')
    expect(result.ok ? [] : result.problems).toEqual([])
    if (!result.ok) return
    expect(result.ruleSet.rules.map((r) => r.id)).toEqual(['expedition-transactions', 'lunch-noise', 'direct-messages', 'mentions'])
    expect(result.ruleSet.rules[0]?.action).toEqual({ id: 'adv-report', params: { transaction_id: '${tx}' } })
  })

  it.each(SETTINGS)('%s is commented out in .env.example and documented in docs/TRIAGE.md', (name) => {
    expect(read('.env.example')).toMatch(new RegExp(`^# ${name}=`, 'm'))
    expect(read('docs/TRIAGE.md')).toContain(`\`${name}\``)
  })

  it('lists every setting', () => {
    expect(SETTINGS.sort()).toEqual([
      'KHIPU_TRIAGE', 'KHIPU_TRIAGE_CONFIG', 'KHIPU_TRIAGE_CONTEXT_MESSAGES', 'KHIPU_TRIAGE_LOCAL_ONLY',
      'KHIPU_TRIAGE_MAX_AGE_HOURS', 'KHIPU_TRIAGE_MAX_LLM_PER_HOUR', 'KHIPU_TRIAGE_POLL_MS', 'KHIPU_TRIAGE_RETENTION_DAYS',
    ])
  })

  it('keeps the real rules file out of git and the image', () => {
    expect(read('.gitignore')).toMatch(/^\/khipu\.triage\.json$/m)
    expect(read('.dockerignore')).toContain('khipu.triage.json')
  })
})
