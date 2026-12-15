// The action-runner vocabulary (design: ActionsTypes). Types only, plus the list of final
// statuses. Imports nothing at runtime.
import type { JsonValue } from '../triage/types'
import type { CallbackVia } from '../notify/types'

export type ActionPolicy = 'ask-first' | 'auto'
export type RunsOn = 'server' | 'laptop'
export type AutoFrom = 'rule' | 'any'
export type ReportLevel = 'all' | 'failures' | 'none'

export type ParamSpec =
  | { readonly type: 'string'; readonly description: string | null; readonly enum: readonly string[] | null; readonly pattern: string | null; readonly maxLength: number }
  | { readonly type: 'integer' | 'number'; readonly description: string | null; readonly minimum: number | null; readonly maximum: number | null }
  | { readonly type: 'boolean'; readonly description: string | null }
/** `order` is the declaration order of the properties. */
export interface ParamsSchema { readonly properties: Readonly<Record<string, ParamSpec>>; readonly order: readonly string[] }
export type ParamValue = string | number | boolean
export type Params = Readonly<Record<string, ParamValue>>

export interface ActionDefinition {
  /** ^[a-z][a-z0-9-]{0,63}$ */
  readonly id: string
  /** 1..300, single line */
  readonly description: string
  /** absolute path */
  readonly command: string
  /** 0..32 templates, each 0..1000 chars, ${name} placeholders */
  readonly args: readonly string[]
  readonly params: ParamsSchema
  readonly policy: ActionPolicy
  /** 1..3600, default 300 */
  readonly timeoutS: number
  readonly runsOn: RunsOn
  /** absolute when set */
  readonly cwd: string | null
  readonly env: Readonly<Record<string, string>>
  readonly envPassthrough: readonly string[]
  readonly enabled: boolean
  /** 1..1000, default 6 */
  readonly maxRunsPerHour: number
  /** 0..86400, default 600 (0 disables) */
  readonly dedupeWindowS: number
  /** 60..86400, default 3600 */
  readonly approvalMaxAgeS: number
  /** 300..604800, default 86400 */
  readonly offerMaxAgeS: number
  readonly autoFrom: AutoFrom
  readonly report: ReportLevel
}
export interface ActionsFileConfig { readonly version: 1; readonly actions: readonly ActionDefinition[] }
export interface ConfigProblem { readonly actionId: string | null; readonly field: string; readonly message: string }

export type RunStatus =
  | 'awaiting_approval' | 'queued' | 'running'
  | 'succeeded' | 'failed' | 'timed_out' | 'interrupted' | 'rejected' | 'skipped' | 'expired' | 'cancelled'
export const FINAL_STATUSES: readonly RunStatus[] = ['succeeded', 'failed', 'timed_out', 'interrupted', 'rejected', 'skipped', 'expired', 'cancelled']
export const RUN_STATUSES: readonly RunStatus[] = ['awaiting_approval', 'queued', 'running', ...FINAL_STATUSES]
export type RunSource = 'verdict' | 'approval' | 'cli'
export type ApprovedBy = 'auto' | CallbackVia | 'cli'
export type DecisionOutcomeRef = 'rule' | 'llm' | 'fallback'
export type RunReason =
  | 'unknown_action' | 'disabled' | 'invalid_params' | 'option_like_value' | 'approval_expired' | 'offer_expired'
  | 'stale_suggestion' | 'rate_limited' | 'duplicate' | 'already_handled' | 'approval_mismatch' | 'laptop_unavailable'
  | 'not_claimed' | 'lost' | 'shutdown' | 'daemon_restart' | 'internal_error' | 'command_not_found' | 'not_executable'
  | 'spawn_failed' | 'exit_nonzero' | 'timeout' | 'cancelled_by_operator' | 'laptop_rejected'
export type ReportState = 'none' | 'pending' | 'sent'

export interface ActionRun {
  readonly id: number
  readonly action_id: string
  /** as received; the validated values once queued */
  readonly params: Readonly<Record<string, JsonValue>>
  /** sha256 hex of the canonical params, first 16 */
  readonly params_hash: string
  readonly source: RunSource
  readonly decision_id: number | null
  readonly decision_outcome: DecisionOutcomeRef | null
  readonly approval_id: number | null
  readonly notification_id: number | null
  readonly policy: ActionPolicy | null
  readonly approved_by: ApprovedBy | null
  readonly approved_at: number | null
  /** verdict created_at when known */
  readonly suggested_at: number | null
  readonly target_host: RunsOn
  /** 'daemon:<host>:<pid>:<nonce>' | 'cli' | 'laptop:<agent id>' */
  readonly executor: string | null
  readonly status: RunStatus
  readonly status_reason: RunReason | null
  /** 0..200, e.g. failing param names; never values */
  readonly status_detail: string | null
  readonly exit_code: number | null
  readonly timeout_s: number
  readonly queued_at: number | null
  readonly started_at: number | null
  readonly finished_at: number | null
  readonly duration_ms: number | null
  readonly stdout_tail: string | null
  readonly stderr_tail: string | null
  readonly result_url: string | null
  readonly result_summary: string | null
  /** registry fingerprint, or 'none' */
  readonly config_version: string
  readonly report_state: ReportState
  readonly report_notification_id: number | null
  /** the command's process group (its leader's pid) while a daemon runs it; never shown in reports */
  readonly proc_pgid: number | null
  /** the leader's start identity (proc.ts), so a reused pid is never mistaken for the command */
  readonly proc_start: string | null
  readonly created_at: number
  readonly updated_at: number
}

export const isFinalStatus = (s: RunStatus): boolean => FINAL_STATUSES.includes(s)
