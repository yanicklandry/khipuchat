// Pure validation of khipu.notify.json (version 1) into NotifyFileConfig (Req 4.7, 14.1, 14.2).
// Every problem is reported with its setting path; nothing throws.
import { BUILTIN_PLATFORMS, checkPlatformName } from '../platforms/types'
import {
  Problems, bool, intIn, isHttpsOrLoopback, isObj, isTimeZone, level, parseTarget, unknownKeys, urgency,
  type ConfigProblem, type Obj,
} from './config-fields'
import {
  WEEKDAYS, type AlertStatus, type NonCriticalUrgency, type NotifyFileConfig, type QuietHoursConfig, type RouteSet,
  type RoutingConfig, type TargetConfig, type Weekday,
} from './types'

export type { ConfigProblem } from './config-fields'

const TOP_KEYS = ['version', 'public_base_url', 'targets', 'routing', 'quiet_hours', 'collapse', 'redaction',
  'callback_ttl_s', 'stale_after_s', 'system_alerts', 'open_links', 'default_timezone', '$comment']
const LINK_PLACEHOLDERS = ['chat_external_id', 'message_external_id', 'account', 'chat_id', 'message_id']
const ALERT_STATUSES: readonly AlertStatus[] = ['degraded', 'needs_reauth', 'restricted', 'misconfigured']
const HHMM = /^([01][0-9]|2[0-3]):[0-5][0-9]$/

function baseUrl(p: Problems, value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !isHttpsOrLoopback(value)) { p.add('public_base_url', 'must be an https origin'); return null }
  const url = new URL(value)
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') { p.add('public_base_url', 'must be an origin without a path, query or fragment'); return null }
  return url.origin
}

function idList(p: Problems, path: string, value: unknown, ids: ReadonlySet<string>): string[] {
  if (!Array.isArray(value) || value.length === 0) { p.add(path, 'must be a non-empty list of target ids'); return [] }
  const out: string[] = []
  value.forEach((v, i) => {
    if (typeof v !== 'string' || !ids.has(v)) p.add(`${path}[${i}]`, `names target ${JSON.stringify(v)}, which does not exist`)
    else out.push(v)
  })
  return out
}

function routeSet(p: Problems, path: string, value: unknown, ids: ReadonlySet<string>): RouteSet {
  if (!isObj(value)) { p.add(path, 'must be an object with together, apart and unknown'); return { together: [], apart: [], unknown: [] } }
  unknownKeys(p, path, value, ['together', 'apart', 'unknown'])
  return {
    together: idList(p, `${path}.together`, value['together'], ids),
    apart: idList(p, `${path}.apart`, value['apart'], ids),
    unknown: idList(p, `${path}.unknown`, value['unknown'], ids),
  }
}

function routing(p: Problems, value: unknown, ids: ReadonlySet<string>): RoutingConfig {
  const empty: RouteSet = { together: [], apart: [], unknown: [] }
  if (!isObj(value)) { p.add('routing', 'must be an object'); return { critical: [], default: empty, by_urgency: {} } }
  unknownKeys(p, 'routing', value, ['critical', 'default', 'by_urgency'])
  const byUrgency: Partial<Record<NonCriticalUrgency, RouteSet>> = {}
  const raw = value['by_urgency']
  if (raw !== undefined) {
    if (!isObj(raw)) p.add('routing.by_urgency', 'must be an object')
    else {
      unknownKeys(p, 'routing.by_urgency', raw, ['low', 'normal', 'high'])
      for (const u of ['low', 'normal', 'high'] as const) {
        if (raw[u] !== undefined) byUrgency[u] = routeSet(p, `routing.by_urgency.${u}`, raw[u], ids)
      }
    }
  }
  return { critical: idList(p, 'routing.critical', value['critical'], ids), default: routeSet(p, 'routing.default', value['default'], ids), by_urgency: byUrgency }
}

function quietHours(p: Problems, value: unknown): QuietHoursConfig | null {
  if (value === undefined || value === null) return null
  if (!isObj(value)) { p.add('quiet_hours', 'must be an object'); return null }
  unknownKeys(p, 'quiet_hours', value, ['start', 'end', 'days', 'timezone'])
  const { start, end, days, timezone } = value
  if (typeof start !== 'string' || !HHMM.test(start)) p.add('quiet_hours.start', 'must be HH:MM (24 h)')
  if (typeof end !== 'string' || !HHMM.test(end)) p.add('quiet_hours.end', 'must be HH:MM (24 h)')
  if (start === end) p.add('quiet_hours.end', 'must differ from start')
  let dayList: Weekday[] = [...WEEKDAYS]
  if (days !== undefined) {
    if (!Array.isArray(days) || days.length === 0 || !days.every((d) => (WEEKDAYS as readonly unknown[]).includes(d))) {
      p.add('quiet_hours.days', `must be a non-empty list of ${WEEKDAYS.join(', ')}`)
    } else dayList = [...new Set(days as Weekday[])]
  }
  let zone = 'presence'
  if (timezone !== undefined) {
    if (typeof timezone !== 'string' || (timezone !== 'presence' && !isTimeZone(timezone))) p.add('quiet_hours.timezone', 'must be "presence" or an IANA time zone')
    else zone = timezone
  }
  return { start: String(start), end: String(end), days: dayList, timezone: zone }
}

function patterns(p: Problems, value: unknown): RegExp[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20) { p.add('redaction.patterns', 'must be a list of at most 20 patterns'); return [] }
  const out: RegExp[] = []
  value.forEach((entry, i) => {
    const path = `redaction.patterns[${i}]`
    const source = isObj(entry) ? entry['pattern'] : entry
    const flags = isObj(entry) ? (entry['flags'] ?? '') : ''
    if (isObj(entry)) unknownKeys(p, path, entry, ['pattern', 'flags'])
    if (typeof source !== 'string' || source === '' || source.length > 200) { p.add(path, 'must be a pattern of 1 to 200 characters'); return }
    if (flags !== '' && flags !== 'i') { p.add(`${path}.flags`, 'only "i" is allowed'); return }
    try { out.push(new RegExp(source, `g${flags}`)) } catch { p.add(path, 'does not compile') }
  })
  return out
}

/**
 * Keyed by a built-in platform name or a plugin platform id. Whether a plugin id is known is a
 * startup warning (openLinkWarnings), not a config error. A null-prototype object, so a key can
 * never reach Object.prototype.
 */
function openLinks(p: Problems, value: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (value === undefined) return out
  if (!isObj(value)) { p.add('open_links', 'must be an object keyed by platform'); return out }
  for (const [key, tpl] of Object.entries(value)) {
    const path = `open_links.${key}`
    const check = checkPlatformName(key)
    if (check.kind === 'reserved') { p.add(path, 'is a reserved name, not a platform'); continue }
    if (check.kind === 'invalid') { p.add(path, `unknown platform; use ${BUILTIN_PLATFORMS.join(', ')}, or a plugin platform id (lowercase letters, digits and hyphens)`); continue }
    if (typeof tpl !== 'string' || tpl.length > 512 || !/^(https|slack|tg|discord):/.test(tpl)) { p.add(path, 'must start with https:, slack:, tg: or discord:'); continue }
    const bad = [...tpl.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]).filter((n) => !LINK_PLACEHOLDERS.includes(n))
    if (bad.length > 0) { p.add(path, `unknown placeholder {${bad[0]}}`); continue }
    out[check.name] = tpl
  }
  return out
}

function systemAlerts(p: Problems, value: unknown): NotifyFileConfig['system_alerts'] {
  const v: Obj = isObj(value) ? value : {}
  if (value !== undefined && !isObj(value)) p.add('system_alerts', 'must be an object')
  unknownKeys(p, 'system_alerts', v, ['statuses', 'urgency', 'notify_resolved'])
  let statuses: AlertStatus[] = ['needs_reauth', 'restricted', 'misconfigured']
  if (v['statuses'] !== undefined) {
    const s = v['statuses']
    if (!Array.isArray(s) || !s.every((x) => (ALERT_STATUSES as readonly unknown[]).includes(x))) p.add('system_alerts.statuses', `must list only ${ALERT_STATUSES.join(', ')}`)
    else statuses = [...new Set(s as AlertStatus[])]
  }
  return { statuses, urgency: urgency(p, 'system_alerts.urgency', v['urgency'], 'high'), notify_resolved: bool(p, 'system_alerts.notify_resolved', v['notify_resolved'], true) }
}

export function parseNotifyFile(raw: unknown): { readonly ok: true; readonly config: NotifyFileConfig } | { readonly ok: false; readonly problems: readonly ConfigProblem[] } {
  const p = new Problems()
  if (!isObj(raw)) return { ok: false, problems: [{ path: '', message: 'must be a JSON object' }] }
  unknownKeys(p, '', raw, TOP_KEYS)
  if (raw['version'] !== 1) p.add('version', 'must be 1')
  const targets: TargetConfig[] = []
  if (!isObj(raw['targets']) || Object.keys(raw['targets']).length === 0) p.add('targets', 'must define at least one target')
  else for (const [id, t] of Object.entries(raw['targets'])) { const parsed = parseTarget(p, id, t); if (parsed) targets.push(parsed) }
  const ids = new Set(targets.map((t) => t.id))
  const col: Obj = isObj(raw['collapse']) ? raw['collapse'] : {}
  if (raw['collapse'] !== undefined && !isObj(raw['collapse'])) p.add('collapse', 'must be an object')
  unknownKeys(p, 'collapse', col, ['dedupe_window_s', 'burst_window_s', 'burst_max', 'hourly_limit'])
  const red: Obj = isObj(raw['redaction']) ? raw['redaction'] : {}
  if (raw['redaction'] !== undefined && !isObj(raw['redaction'])) p.add('redaction', 'must be an object')
  unknownKeys(p, 'redaction', red, ['default', 'patterns'])
  const tz = raw['default_timezone']
  if (tz !== undefined && tz !== null && (typeof tz !== 'string' || !isTimeZone(tz))) p.add('default_timezone', 'must be an IANA time zone')
  const config: NotifyFileConfig = {
    version: 1,
    public_base_url: baseUrl(p, raw['public_base_url']),
    targets,
    routing: routing(p, raw['routing'], ids),
    quiet_hours: quietHours(p, raw['quiet_hours']),
    collapse: {
      dedupe_window_s: intIn(p, 'collapse.dedupe_window_s', col['dedupe_window_s'], 0, 86400, 600),
      burst_window_s: intIn(p, 'collapse.burst_window_s', col['burst_window_s'], 0, 3600, 300),
      burst_max: intIn(p, 'collapse.burst_max', col['burst_max'], 1, 50, 2),
      hourly_limit: intIn(p, 'collapse.hourly_limit', col['hourly_limit'], 1, 1000, 20),
    },
    redaction: { default: level(p, 'redaction.default', red['default'], 'standard') ?? 'standard', patterns: patterns(p, red['patterns']) },
    callback_ttl_s: intIn(p, 'callback_ttl_s', raw['callback_ttl_s'], 300, 604800, 86400),
    stale_after_s: intIn(p, 'stale_after_s', raw['stale_after_s'], 60, 604800, 21600),
    system_alerts: systemAlerts(p, raw['system_alerts']),
    open_links: openLinks(p, raw['open_links']),
    default_timezone: typeof tz === 'string' && isTimeZone(tz) ? tz : null,
  }
  return p.list.length > 0 ? { ok: false, problems: p.list } : { ok: true, config }
}

export function formatProblem(problem: ConfigProblem): string {
  return problem.path === '' ? problem.message : `${problem.path}: ${problem.message}`
}
