import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

const ROOT = path.join(__dirname, '..')
const GUIDE = fs.readFileSync(path.join(ROOT, 'docs', 'SLACK.md'), 'utf8')
const SCRIPT = path.join(ROOT, 'scripts', 'setup-env.sh')

describe('docs/SLACK.md', () => {
  it('mentions each risk item and how to re-authenticate', () => {
    const text = GUIDE.toLowerCase()
    expect(text).toContain('unofficial')
    expect(text).toContain('terms of use')
    expect(text).toContain('sign out')
    expect(text).toContain('unusual access')
    expect(text).toContain('datacenter')
    expect(text).toContain('enterprise grid')
    expect(text).toContain('re-authenticate')
    expect(GUIDE).toContain('slack login --account <name>')
  })

  it('describes the backends, capture options, multi-workspace config and status', () => {
    expect(GUIDE).toContain('xoxc-')
    expect(GUIDE).toContain('xoxp-')
    for (const option of ['--account', '--from-desktop', '--print']) expect(GUIDE).toContain(option)
    expect(GUIDE).toContain('$SLACK_TOKEN_ACME')
    expect(GUIDE).toContain('$SLACK_COOKIE_ACME')
    expect(GUIDE).toContain('SLACK_TOKEN_ACME_FILE=/run/secrets/')
    expect(GUIDE).toContain('localStorage.localConfig_v2')
    expect(GUIDE).toContain('node bin/khipu slack status')
    for (const state of ['ok', 'degraded', 'needs_reauth', 'restricted', 'misconfigured']) expect(GUIDE).toContain(`\`${state}\``)
  })

  it('documents every watch setting', () => {
    const settings = [
      'SLACK_WATCH_CHANNELS', 'SLACK_EXCLUDE_CHANNELS', 'SLACK_WATCH_DMS', 'SLACK_WATCHED_INTERVAL_MS',
      'SLACK_ACTIVE_INTERVAL_MS', 'SLACK_IDLE_INTERVAL_MS', 'SLACK_ACTIVE_WINDOW_DAYS', 'SLACK_THREAD_WINDOW_DAYS',
      'SLACK_MAX_THREAD_CHECKS', 'SLACK_THREAD_SCAN_MS', 'SLACK_THREAD_SCAN_PAGES', 'SLACK_CONVERSATION_REFRESH_MS', 'SLACK_AUTH_CHECK_MS', 'SLACK_REAUTH_RECHECK_MS',
      'SLACK_CYCLE_BUDGET_MS', 'SLACK_BACKFILL_DAYS', 'SLACK_BACKFILL_PAGES_PER_CYCLE', 'SLACK_DEGRADED_AFTER_CYCLES',
      'SLACK_TEAM_ID',
    ]
    for (const name of settings) expect(GUIDE, name).toContain(`\`${name}\``)
  })

  it('has no em dash, no ascii arrow and no Beeper mention', () => {
    expect(GUIDE).not.toContain('\u2014')
    expect(GUIDE).not.toContain('-' + '>')
    expect(GUIDE.toLowerCase()).not.toContain('beeper')
  })
})

describe('setup-env Slack catalog', () => {
  it('describes the session token first and adds an optional SLACK_COOKIE row', () => {
    const table = fs.readFileSync(SCRIPT, 'utf8').split('\n').filter((line) => line.startsWith('SLACK_'))
    expect(table).toHaveLength(2)
    const [token, cookie] = table.map((line) => line.split('|'))
    expect(token[0]).toBe('SLACK_USER_TOKEN')
    expect(token[2]).toBe('1')
    expect(token[5].indexOf('xoxc-')).toBeLessThan(token[5].indexOf('xoxp-'))
    expect(cookie[0]).toBe('SLACK_COOKIE')
    expect(cookie[2]).toBe('0')
  })

  it('docs/TOKENS.md matches a fresh --emit-docs run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-docs-'))
    try {
      const out = path.join(dir, 'TOKENS.md')
      execFileSync('/bin/bash', [SCRIPT, '--emit-docs'], { cwd: ROOT, env: { ...process.env, SETUP_ENV_DOCS: out }, timeout: 15000 })
      expect(fs.readFileSync(out, 'utf8')).toBe(fs.readFileSync(path.join(ROOT, 'docs', 'TOKENS.md'), 'utf8'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
