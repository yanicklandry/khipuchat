import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseActionsFile } from '../src/actions/config-parse'
import { ACTIONS_SETTING_NAMES } from '../src/actions/settings'

// Operator material (Req 14.1 to 14.3).
const ROOT = path.join(__dirname, '..')
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8')

describe('actions example and documentation', () => {
  it('the example parses on both profiles, with adv-report disabled and marked as waiting for OQ-1', () => {
    const text = read('khipu.actions.example.json')
    for (const profile of ['server', 'local'] as const) {
      const parsed = parseActionsFile(text, { profile, laptopEnabled: false })
      expect(parsed.ok, JSON.stringify(parsed)).toBe(true)
      if (!parsed.ok) continue
      expect(parsed.config.actions.map((a) => [a.id, a.enabled, a.policy, a.command])).toEqual([['adv-report', false, 'ask-first', '/app/data/actions/adv-report']])
      expect(parsed.config.actions[0].params.order).toEqual(['transaction_id'])
    }
    expect(text).toContain('OQ-1')
  })

  it('every setting the runner reads is in the environment template and the guide', () => {
    const env = read('.env.example')
    const guide = read('docs/ACTIONS.md')
    for (const name of ACTIONS_SETTING_NAMES) {
      expect(env, name).toMatch(new RegExp(`^# ${name}=`, 'm'))
      expect(guide, name).toContain(`\`${name}\``)
    }
    expect(read('README.md')).toContain('(docs/ACTIONS.md)')
  })
})
