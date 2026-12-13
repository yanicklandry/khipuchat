import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseNotifyFile } from '../src/notify/config-parse'

const root = path.join(__dirname, '..')
const guide = fs.readFileSync(path.join(root, 'docs/NOTIFY.md'), 'utf8')
const envExample = fs.readFileSync(path.join(root, '.env.example'), 'utf8')

describe('docs/NOTIFY.md and .env.example (Req 15.1 to 15.4)', () => {
  it('has every section the design lists', () => {
    for (const heading of ['## Privacy: what leaves the machine', '## ntfy', '## Pushover', '## Telegram bot', '## Configuration file', '## Callback links', '## Trying it: khipu notify test', '## For action-runner: approvals']) {
      expect(guide).toContain(heading)
    }
    for (const topic of ['upstream-base-url', 'Critical Alerts', 'BotFather', 'getUpdates', 'INGRESS_SIGNING_KEY', 'openssl rand -hex 32', 'single use', '--dry-run']) {
      expect(guide).toContain(topic)
    }
    expect(guide).toMatch(/without them, ntfy and Pushover alerts carry only the Open link/i)
  })

  it('has a configuration example that parseNotifyFile accepts, covering every route', () => {
    const section = guide.slice(guide.indexOf('## Configuration file'))
    const match = /```json\n([\s\S]*?)\n```/.exec(section)
    expect(match).not.toBeNull()
    const parsed = parseNotifyFile(JSON.parse(match![1]!))
    expect(parsed.ok ? [] : parsed.problems).toEqual([])
    if (!parsed.ok) return
    expect(Object.keys(parsed.config.routing.default)).toEqual(['together', 'apart', 'unknown'])
    expect(parsed.config.routing.critical.length).toBeGreaterThan(0)
    expect(parsed.config.quiet_hours).toMatchObject({ start: '22:30', end: '07:30' })
    expect(parsed.config.targets.find((t) => t.channel === 'telegram')!.redaction).toBe('minimal')
    expect(parsed.config.redaction.patterns.length).toBeGreaterThan(0)
  })

  it('lists every notifier setting and secret name without values', () => {
    for (const name of ['KHIPU_NOTIFY', 'KHIPU_NOTIFY_CONFIG', 'KHIPU_NOTIFY_POLL_MS', 'KHIPU_NOTIFY_HEALTH_POLL_MS', 'KHIPU_NOTIFY_RETENTION_DAYS', 'NTFY_TOKEN', 'PUSHOVER_APP_TOKEN', 'PUSHOVER_USER_KEY', 'TELEGRAM_NOTIFY_BOT_TOKEN', 'INGRESS_SIGNING_KEY']) {
      expect(envExample).toMatch(new RegExp(`^#? ?${name}=$`, 'm'))
    }
  })

  it('uses no em dash or arrow', () => {
    expect(guide).not.toMatch(/\u2014|-\u003e/)
  })
})
