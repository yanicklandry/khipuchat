// Text output of `khipu action` (Req 10.1 to 10.3): the action list, the run log, one run in
// full. Operator output only; nothing here is logged or sent as a notification.
import type { ActionsSettings } from './settings'
import type { ActionDefinition, ActionRun, ParamSpec } from './types'

/** Terminal-safe: control, bidi and zero-width characters (escape sequences from command output) become '?'. */
const UNSAFE = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g
export const terminalSafe = (line: string): string => line.replace(UNSAFE, '?')

export const formatTime = (s: number | null): string => (s === null ? '-' : new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 19))
export const formatDuration = (ms: number | null): string => (ms === null ? '-' : ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)

/** The effective auto state in words: what a suggestion for this action does without a tap. */
export function autoWording(def: Pick<ActionDefinition, 'policy' | 'autoFrom'>, settings: Pick<ActionsSettings, 'autoEnabled'>): string {
  if (def.policy !== 'auto') return 'no (asks first)'
  if (!settings.autoEnabled) return 'off (KHIPU_ACTIONS_AUTO=0, asks first)'
  return def.autoFrom === 'any' ? 'yes, for any suggestion' : 'yes, for rule suggestions only (model suggestions ask first)'
}

function paramWording(name: string, spec: ParamSpec): string {
  const parts: string[] = [spec.type]
  if (spec.type === 'string') {
    if (spec.enum !== null) parts.push(`one of ${spec.enum.join('|')}`)
    if (spec.pattern !== null) parts.push(`pattern ${spec.pattern}`)
    parts.push(`max ${spec.maxLength}`)
  } else if (spec.type === 'integer' || spec.type === 'number') {
    if (spec.minimum !== null) parts.push(`min ${spec.minimum}`)
    if (spec.maximum !== null) parts.push(`max ${spec.maximum}`)
  }
  return `${name} (${parts.join(', ')})`
}

export function formatActionList(actions: readonly ActionDefinition[], settings: ActionsSettings): string[] {
  if (actions.length === 0) return ['No actions defined.']
  const lines: string[] = []
  for (const a of actions) {
    lines.push(`${a.id}${a.enabled ? '' : ' (disabled)'}`)
    lines.push(`  ${a.description}`)
    lines.push(`  policy: ${a.policy}   auto: ${autoWording(a, settings)}`)
    lines.push(`  runs on: ${a.runsOn}   enabled: ${a.enabled ? 'yes' : 'no'}   timeout: ${a.timeoutS}s   max runs per hour: ${a.maxRunsPerHour}`)
    const params = a.params.order.map((n) => paramWording(n, a.params.properties[n]))
    lines.push(`  params: ${params.length === 0 ? 'none' : params.join('; ')}`)
  }
  return lines
}

const statusText = (r: ActionRun): string => (r.status_reason === null ? r.status : `${r.status} (${r.status_reason})`)

export function formatRunLog(runs: readonly ActionRun[]): string[] {
  if (runs.length === 0) return ['No runs.']
  const rows = runs.map((r) => [String(r.id), formatTime(r.created_at), r.action_id, r.source, statusText(r), formatDuration(r.duration_ms)])
  const header = ['ID', 'TIME (UTC)', 'ACTION', 'SOURCE', 'STATUS', 'DURATION']
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  const line = (cells: readonly string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()
  return [line(header), ...rows.map(line)].map(terminalSafe)
}

export function formatRunDetail(r: ActionRun): string[] {
  const lines = [
    `run ${r.id}: ${r.action_id}`,
    `  status:        ${statusText(r)}${r.status_detail === null ? '' : `: ${r.status_detail}`}`,
    `  source:        ${r.source}${r.decision_id === null ? '' : ` (decision ${r.decision_id}${r.decision_outcome === null ? '' : `, ${r.decision_outcome}`})`}`,
    `  params:        ${JSON.stringify(r.params)}`,
    `  policy:        ${r.policy ?? '-'}`,
    `  approved by:   ${r.approved_by ?? '-'} at ${formatTime(r.approved_at)}${r.approval_id === null ? '' : ` (approval ${r.approval_id})`}`,
    `  host:          ${r.target_host}   executor: ${r.executor ?? '-'}`,
    `  created:       ${formatTime(r.created_at)}   queued: ${formatTime(r.queued_at)}   started: ${formatTime(r.started_at)}   finished: ${formatTime(r.finished_at)}`,
    `  duration:      ${formatDuration(r.duration_ms)}   exit code: ${r.exit_code ?? '-'}   timeout: ${r.timeout_s}s`,
    `  result:        ${r.result_url ?? '-'}${r.result_summary === null ? '' : `  ${r.result_summary}`}`,
    `  report:        ${r.report_state}${r.report_notification_id === null ? '' : ` (notification ${r.report_notification_id})`}`,
    `  config:        ${r.config_version}`,
  ]
  const tail = (name: string, text: string | null): string[] => (text === null || text === '' ? [`  ${name}: (empty)`] : [`  ${name} (last ${text.length} chars):`, ...text.replace(/\n$/, '').split('\n').map((l) => `    ${l}`)])
  return [...lines, ...tail('stdout', r.stdout_tail), ...tail('stderr', r.stderr_tail)].map(terminalSafe)
}
