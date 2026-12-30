import { describe, expect, it } from 'vitest'
import * as path from 'node:path'
import { parseNotifyFile } from '../src/notify/config-parse'
import { loadNotifyFile, notifyConfigPath, resolveNotifyConfig } from '../src/notify/config'
import { openLinkWarnings } from '../src/notify/open-links'
import { BASE_FILE, SIGNING_KEY } from './fixtures/notify-fixtures'

const problemsOf = (raw: unknown): string[] => {
  const r = parseNotifyFile(raw)
  return r.ok ? [] : r.problems.map((p) => `${p.path}: ${p.message}`)
}

describe('notify config: file (Req 4.7, 14.1, 14.2)', () => {
  it('normalizes a complete expedition-style file with every default', () => {
    const r = parseNotifyFile(BASE_FILE)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const c = r.config
    expect(c.public_base_url).toBe('https://ingress.example.test')
    expect(c.targets.map((t) => `${t.id}:${t.channel}`)).toEqual(['laptop:ntfy', 'phone:ntfy', 'critical:pushover', 'tg:telegram'])
    expect(c.targets[0]).toMatchObject({ server: 'https://ntfy.example.test', topic: 'laptop-topic', cache: true, redaction: null })
    expect(c.targets[2]).toMatchObject({ device: null, sound: null, emergency: { retry_s: 60, expire_s: 1800 } })
    expect(c.targets[3]).toMatchObject({ chat_id: '4242', allowed_user_ids: ['4242'] })
    expect(c.collapse).toEqual({ dedupe_window_s: 600, burst_window_s: 300, burst_max: 2, hourly_limit: 20 })
    expect(c.redaction).toEqual({ default: 'standard', patterns: [] })
    expect(c.callback_ttl_s).toBe(86400)
    expect(c.stale_after_s).toBe(21600)
    expect(c.system_alerts).toEqual({ statuses: ['needs_reauth', 'restricted', 'misconfigured'], urgency: 'high', notify_resolved: true })
    expect(c.quiet_hours).toBeNull()
    expect(c.routing.by_urgency).toEqual({})
  })

  it('accepts quiet hours, overrides, patterns, templates and a time zone', () => {
    const r = parseNotifyFile({
      ...BASE_FILE,
      quiet_hours: { start: '22:30', end: '07:30', days: ['mon', 'tue'], timezone: 'Asia/Bangkok' },
      routing: { ...BASE_FILE.routing, by_urgency: { low: { together: ['laptop'], apart: ['tg'], unknown: ['tg'] } } },
      redaction: { default: 'minimal', patterns: ['T-\\d+', { pattern: 'secret', flags: 'i' }] },
      open_links: { telegram: 'tg://openmessage?chat_id={chat_external_id}' },
      default_timezone: 'Europe/Paris',
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.config.quiet_hours).toEqual({ start: '22:30', end: '07:30', days: ['mon', 'tue'], timezone: 'Asia/Bangkok' })
    expect(r.config.redaction.patterns.map((p) => p.flags)).toEqual(['g', 'gi'])
    expect(r.config.open_links.telegram).toContain('{chat_external_id}')
  })

  it('names the path of each invalid field', () => {
    expect(problemsOf({ ...BASE_FILE, version: 2 })).toEqual(['version: must be 1'])
    expect(problemsOf({ ...BASE_FILE, extra: 1 })).toEqual(['extra: unknown setting'])
    expect(problemsOf({ ...BASE_FILE, public_base_url: 'http://example.com' })).toEqual(['public_base_url: must be an https origin'])
    expect(problemsOf({ ...BASE_FILE, public_base_url: 'https://example.com/path' })[0]).toMatch(/^public_base_url: must be an origin/)
    expect(problemsOf({ ...BASE_FILE, targets: { ...BASE_FILE.targets, Bad_Id: { channel: 'ntfy', server: 'https://x.test', topic: 't' } }, routing: BASE_FILE.routing })[0]).toMatch(/^targets.Bad_Id: target id/)
    expect(problemsOf({ ...BASE_FILE, targets: { ...BASE_FILE.targets, laptop: { channel: 'ntfy', server: 'ftp://x', topic: 'a b' } } })).toEqual(['targets.laptop.server: must be an https URL', 'targets.laptop.topic: must be 1 to 64 letters, digits, "_" or "-"'])
    expect(problemsOf({ ...BASE_FILE, targets: { ...BASE_FILE.targets, critical: { channel: 'pushover', emergency: { retry_s: 10 } } } })).toEqual(['targets.critical.emergency.retry_s: must be an integer from 30 to 10800'])
    expect(problemsOf({ ...BASE_FILE, targets: { ...BASE_FILE.targets, tg: { channel: 'telegram', chat_id: '-100123' } } })).toEqual(['targets.tg.allowed_user_ids: is required for a group chat'])
    expect(problemsOf({ ...BASE_FILE, quiet_hours: { start: '25:00', end: '07:00', timezone: 'Mars/Base' } })).toEqual(['quiet_hours.start: must be HH:MM (24 h)', 'quiet_hours.timezone: must be "presence" or an IANA time zone'])
    expect(problemsOf({ ...BASE_FILE, redaction: { patterns: ['('] } })).toEqual(['redaction.patterns[0]: does not compile'])
    expect(problemsOf({ ...BASE_FILE, open_links: { slack: 'javascript:alert(1)' } })).toEqual(['open_links.slack: must start with https:, slack:, tg: or discord:'])
    expect(problemsOf({ ...BASE_FILE, collapse: { burst_max: 0 } })).toEqual(['collapse.burst_max: must be an integer from 1 to 50'])
    expect(problemsOf({ ...BASE_FILE, default_timezone: 'Nowhere/City' })).toEqual(['default_timezone: must be an IANA time zone'])
  })

  it('accepts linkedin as a built-in platform in open_links: no warning, and listed among the known names', () => {
    const template = 'https://example.test/{chat_external_id}'
    const r = parseNotifyFile({ ...BASE_FILE, open_links: { linkedin: template } })
    if (!r.ok) throw new Error(JSON.stringify(r.problems))
    expect({ ...r.config.open_links }).toEqual({ linkedin: template })
    const unread = { prepare: () => { throw new Error('must not read the archive') } } as unknown as Parameters<typeof openLinkWarnings>[0]
    expect(openLinkWarnings(unread, r.config.open_links)).toEqual([])
    expect(problemsOf({ ...BASE_FILE, open_links: { my_space: template } })[0]).toMatch(/^open_links\.my_space: unknown platform; use telegram, .*\blinkedin\b/)
  })

  it('rejects a route naming a missing target, naming the route and target (4.7)', () => {
    expect(problemsOf({ ...BASE_FILE, routing: { ...BASE_FILE.routing, critical: ['pager'] } })).toEqual(['routing.critical[0]: names target "pager", which does not exist'])
  })

  it('reports every problem of a file with several errors', () => {
    const problems = problemsOf({ version: 1, public_base_url: 'nope', targets: { a: { channel: 'fax' } }, routing: { critical: [], default: {} } })
    expect(problems.length).toBeGreaterThanOrEqual(5)
    expect(problems).toEqual(expect.arrayContaining(['public_base_url: must be an https origin', 'targets.a.channel: must be one of ntfy, pushover, telegram', 'routing.critical: must be a non-empty list of target ids']))
  })
})

const file = (raw: unknown) => () => JSON.stringify(raw)
const fullEnv = { KHIPU_NOTIFY_CONFIG: '/data/khipu.notify.json', PUSHOVER_APP_TOKEN: 'a', PUSHOVER_USER_KEY: 'u', TELEGRAM_NOTIFY_BOT_TOKEN: 't', INGRESS_SIGNING_KEY: SIGNING_KEY }

describe('notify config: resolve (Req 1.8, 8.5, 14.3 to 14.6)', () => {
  it('is disabled by KHIPU_NOTIFY=0 and by a missing file', () => {
    expect(resolveNotifyConfig({ ...fullEnv, KHIPU_NOTIFY: '0' }, file(BASE_FILE))).toEqual({ state: 'disabled', reason: 'KHIPU_NOTIFY=0' })
    expect(resolveNotifyConfig(fullEnv, () => null)).toEqual({ state: 'disabled', reason: 'no config file at /data/khipu.notify.json' })
  })

  it('is invalid with the problems', () => {
    const r = resolveNotifyConfig(fullEnv, () => '{nope')
    expect(r).toEqual({ state: 'invalid', path: '/data/khipu.notify.json', problems: [{ path: '', message: 'not valid JSON' }] })
  })

  it('reports each target availability and secrets presence without values', () => {
    const r = resolveNotifyConfig({ KHIPU_NOTIFY_CONFIG: '/x.json', INGRESS_SIGNING_KEY: SIGNING_KEY, PUSHOVER_APP_TOKEN: 'only-app' }, file(BASE_FILE))
    if (r.state !== 'ok') throw new Error(r.state)
    expect(r.config.targets.map((t) => `${t.id}:${t.available}`)).toEqual(['laptop:true', 'phone:true', 'critical:false', 'tg:false'])
    expect(r.config.secrets.pushover).toBeNull()
    expect(r.warnings.join('\n')).not.toContain('only-app')
    expect(r.warnings).toEqual(expect.arrayContaining(['[notify] target critical unavailable (PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY are required)']))
  })

  it('gives every callback availability reason, through readSigningKey', () => {
    const ok = resolveNotifyConfig(fullEnv, file(BASE_FILE))
    expect(ok.state === 'ok' && ok.config.callbacks).toEqual({ available: true, reason: null })
    const unset = resolveNotifyConfig({ ...fullEnv, INGRESS_SIGNING_KEY: undefined }, file(BASE_FILE))
    expect(unset.state === 'ok' && unset.config.callbacks).toEqual({ available: false, reason: 'INGRESS_SIGNING_KEY not set' })
    const short = resolveNotifyConfig({ ...fullEnv, INGRESS_SIGNING_KEY: 'short' }, file(BASE_FILE))
    expect(short.state === 'ok' && short.config.callbacks).toEqual({ available: false, reason: 'INGRESS_SIGNING_KEY too short' })
    expect(short.state === 'ok' && short.warnings.join('\n')).not.toContain('short\n')
    const noBase = resolveNotifyConfig(fullEnv, file({ ...BASE_FILE, public_base_url: undefined }))
    expect(noBase.state === 'ok' && noBase.config.callbacks).toEqual({ available: false, reason: 'public_base_url not set' })
  })

  it('falls back on invalid numbers with a warning naming the setting', () => {
    const r = resolveNotifyConfig({ ...fullEnv, KHIPU_NOTIFY_POLL_MS: '10', KHIPU_NOTIFY_RETENTION_DAYS: '7' }, file(BASE_FILE))
    if (r.state !== 'ok') throw new Error(r.state)
    expect(r.config.pollMs).toBe(5000)
    expect(r.config.retentionDays).toBe(7)
    expect(r.warnings).toContain('[notify] KHIPU_NOTIFY_POLL_MS must be an integer from 1000 to 60000; using 5000')
  })

  it('puts the default config next to the archive regardless of the working directory', () => {
    const env = { KHIPU_DB_PATH: '/srv/khipu/data/khipuchat.db' }
    expect(notifyConfigPath(env)).toBe(path.join('/srv/khipu/data', 'khipu.notify.json'))
    expect(notifyConfigPath({ KHIPU_NOTIFY_CONFIG: '/etc/n.json' })).toBe('/etc/n.json')
  })

  it('loads the file only for the ingress, from the env object passed in', () => {
    const seen: string[] = []
    const r = loadNotifyFile({ KHIPU_NOTIFY_CONFIG: '/ingress/n.json' }, (p) => { seen.push(p); return JSON.stringify(BASE_FILE) })
    expect(r.state).toBe('ok')
    expect(seen).toEqual(['/ingress/n.json'])
    expect(loadNotifyFile({ KHIPU_NOTIFY_CONFIG: '/x', KHIPU_NOTIFY: '0' }, () => '{}')).toEqual({ state: 'disabled', reason: 'KHIPU_NOTIFY=0' })
  })

  it('resolves identically for the local and server deployment profiles (14.6)', () => {
    const local = resolveNotifyConfig({ ...fullEnv, KHIPU_DEPLOYMENT: 'local' }, file(BASE_FILE))
    const server = resolveNotifyConfig({ ...fullEnv, KHIPU_DEPLOYMENT: 'server' }, file(BASE_FILE))
    expect(JSON.stringify(server)).toBe(JSON.stringify(local))
  })
})
