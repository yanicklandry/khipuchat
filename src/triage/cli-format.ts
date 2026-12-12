// Human formatting for `khipu triage` (Req 12.3, 12.4, 12.7 to 12.9). Pure.
import type { ChatInfo, DecisionOutcome, TriageDecision } from './types'
import type { RulePreview } from './pipeline'

const when = (s: number): string => new Date(s * 1000).toISOString().replace('T', ' ').slice(0, 16) + 'Z'
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const importance = (d: TriageDecision): string => (d.verdict.important ? 'important' : 'not important')

export function chatLabel(chat: ChatInfo | null): string {
  return chat === null ? 'unknown chat' : `${chat.platform}/${chat.account} ${chat.name}`
}

/** One line for `log`. */
export function decisionLine(d: TriageDecision): string {
  const kind = d.kind === 'replay' ? ` replay of ${d.replay_of ?? '-'}` : ` event ${d.event_id ?? '-'}`
  return `#${d.id} ${when(d.created_at)}${kind} message ${d.message_id}: ${d.outcome} ${importance(d)} ${d.verdict.urgency}`
    + ` rule=${d.rule_id ?? 'default'} model=${d.llm?.model ?? 'none'}${d.feedback === null ? '' : ` feedback=${d.feedback}`}`
    + ` | ${cut(d.verdict.reason.replace(/\s+/g, ' '), 100)}`
}

/** The full decision for `show` and for replay output. */
export function decisionBlock(d: Omit<TriageDecision, 'id' | 'created_at' | 'feedback' | 'feedback_source' | 'feedback_at'> & Partial<TriageDecision>): string[] {
  const v = d.verdict
  const lines = [
    d.id === undefined ? 'decision (not stored)' : `decision #${d.id} (${d.kind}${d.replay_of === null ? '' : ` of #${d.replay_of}`}) created ${d.created_at === undefined ? '-' : when(d.created_at)}`,
    `  message ${d.message_id}${d.event_id === null ? '' : `, event ${d.event_id}`}`,
    `  outcome: ${d.outcome}${d.skip_reason === null ? '' : ` (${d.skip_reason})`}, rule: ${d.rule_id ?? 'default'}, policy: ${d.policy ?? '-'}`,
    `  verdict: ${v.important ? 'important' : 'not important'}, urgency ${v.urgency}`,
    `  reason: ${v.reason}`,
    `  summary: ${v.summary === '' ? '-' : v.summary}`,
    `  suggested action: ${v.suggested_action === null ? 'none' : `${v.suggested_action.id} ${JSON.stringify(v.suggested_action.params)}`}`,
    `  presence: ${v.presence_snapshot?.summary ?? 'none'}`,
    `  model: ${d.llm === null ? 'none' : `${d.llm.provider} ${d.llm.model} (${d.llm.destination}), attempts ${d.llm.attempts}, tokens ${d.llm.prompt_tokens ?? '?'}/${d.llm.completion_tokens ?? '?'}`}`,
  ]
  if (d.failure !== null) lines.push(`  failure: ${d.failure}`)
  lines.push(`  latency: ${Math.round(d.latency_ms)} ms, rules ${d.rules_version}, prompt ${d.prompt_version ?? '-'}`)
  if (d.notes.length > 0) lines.push(`  notes: ${d.notes.join('; ')}`)
  if (d.feedback !== undefined) lines.push(`  feedback: ${d.feedback === null ? 'none' : `${d.feedback} (${d.feedback_source ?? '-'}, ${d.feedback_at == null ? '-' : when(d.feedback_at)})`}`)
  return lines
}

export interface PreviewRow {
  readonly message_id: number
  readonly chat: string
  readonly sender: string
  readonly rule: string | null
  readonly policy: string | null
  readonly skip_reason: string | null
  readonly asks_model: boolean
}

export function previewRow(p: RulePreview, sender: string | null): PreviewRow {
  return {
    message_id: p.message_id,
    chat: chatLabel(p.chat),
    sender: sender ?? '-',
    rule: p.match === null ? null : (p.match.rule?.id ?? 'default'),
    policy: p.match?.policy ?? null,
    skip_reason: p.skip_reason,
    asks_model: p.asks_model,
  }
}

export function previewLine(r: PreviewRow): string {
  const decision = r.skip_reason !== null ? `skipped (${r.skip_reason})` : `rule ${r.rule ?? 'default'} => ${r.policy ?? '-'}`
  return `message ${r.message_id} ${r.chat} from ${r.sender}: ${decision}; ${r.asks_model ? 'would ask model' : 'no model'}`
}

export function countsLine(counts: Readonly<Record<DecisionOutcome, number>>): string {
  return Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(', ')
}
