// Which runs are reported and what the result notification says (Req 9.1 to 9.6, 9.8, 13.4).
// Pure. A notification carries fixed phrases, parameter names (never values), the command's own
// summary line, and its https link; never output tails or parameter values.
import type { NotificationRequest } from '../notify/requests'
import type { ActionDefinition, ActionRun, RunReason, RunStatus } from './types'
import { formatAge } from './admission'

export const REPORT_ORIGIN = 'action-runner'

/** Final, not cancelled, approved by someone (auto, a channel, or the operator), and allowed by the report level. */
export function isReportable(run: Pick<ActionRun, 'status' | 'approved_by'>, definition: Pick<ActionDefinition, 'report'> | null): boolean {
  if (['awaiting_approval', 'queued', 'running', 'cancelled'].includes(run.status)) return false
  if (run.approved_by === null) return false
  const level = definition?.report ?? 'all'
  if (level === 'none') return false
  return level === 'all' || run.status !== 'succeeded'
}

const OUTCOME: Readonly<Partial<Record<RunStatus, string>>> = {
  succeeded: 'succeeded', failed: 'failed', timed_out: 'timed out', interrupted: 'interrupted',
}

const REASON: Readonly<Record<RunReason, string>> = {
  unknown_action: 'The action is not configured.', disabled: 'The action is disabled.',
  invalid_params: 'Invalid parameters', option_like_value: 'A parameter value looks like a command option',
  approval_expired: 'Approval expired', offer_expired: 'The suggestion expired before it was approved.',
  stale_suggestion: 'The suggestion was too old to run automatically.', rate_limited: 'Hourly run limit reached',
  duplicate: 'The same run is already queued, running, or done recently.', already_handled: 'This suggestion was already handled.',
  approval_mismatch: 'The approval does not match the suggestion.', laptop_unavailable: 'The laptop is not available.',
  not_claimed: 'The laptop agent did not pick it up.', lost: 'No result arrived in time.',
  shutdown: 'khipuchat stopped while it ran.', daemon_restart: 'khipuchat restarted while it ran.', internal_error: 'Internal error.',
  command_not_found: 'The command is missing.', not_executable: 'The command is not executable.', spawn_failed: 'The command could not start.',
  exit_nonzero: 'The command failed.', timeout: 'The command ran too long and was stopped.', cancelled_by_operator: 'Cancelled.',
  laptop_rejected: 'The laptop agent refused the run.',
}

/** Only details made of names (parameter names, counts, ages, limits) are shown. */
const SAFE_DETAIL = /^[a-z0-9_(), ]{0,200}$/i

function reasonLine(run: ActionRun): string | null {
  if (run.status_reason === null) return null
  const phrase = REASON[run.status_reason]
  const detail = run.status_detail !== null && SAFE_DETAIL.test(run.status_detail) ? run.status_detail : null
  return detail === null ? phrase : `${phrase.replace(/\.$/, '')}: ${detail}`
}

const seconds = (ms: number): string => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : formatAge(ms / 1000))

export function buildResultRequest(run: ActionRun): NotificationRequest {
  const ran = OUTCOME[run.status]
  const title = `${run.action_id} run ${run.id}: ${ran ?? 'not run'}`
  const lines: string[] = []
  if (ran !== undefined && run.duration_ms !== null) lines.push(`Ran ${seconds(run.duration_ms)} on ${run.target_host}`)
  if (run.status === 'failed' && run.exit_code !== null) lines.push(`Exit code ${run.exit_code}`)
  if (run.status !== 'succeeded') { const r = reasonLine(run); if (r !== null) lines.push(r) }
  if (run.result_summary !== null) lines.push(run.result_summary)
  return {
    origin: REPORT_ORIGIN, key: `run:${run.id}`, urgency: run.status === 'succeeded' ? 'normal' : 'high',
    title: title.slice(0, 120), body: lines.join('\n').slice(0, 1000), open_url: run.result_url, collapse_key: `run:${run.id}`,
  }
}
