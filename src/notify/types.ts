// The notifier vocabulary (notifier design: NotifyTypes). Types and constants only.
import type { BuiltinPlatform, Platform } from '../platforms/types'
import type { JsonValue, Urgency } from '../triage/types'
import type { AccountHealthStatus } from '../account-health'

export type { Urgency, JsonValue } from '../triage/types'

export type ChannelKind = 'ntfy' | 'pushover' | 'telegram'
export const CHANNEL_KINDS: readonly ChannelKind[] = ['ntfy', 'pushover', 'telegram']
export type RedactionLevel = 'full' | 'standard' | 'minimal'
export const REDACTION_LEVELS: readonly RedactionLevel[] = ['full', 'standard', 'minimal']
export type PresenceState = 'together' | 'apart' | 'unknown'
export const PRESENCE_STATES: readonly PresenceState[] = ['together', 'apart', 'unknown']
export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'
export const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']

/** Target ids: ^[a-z][a-z0-9-]{0,31}$ */
export const TARGET_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

interface TargetBase { readonly id: string; readonly redaction: RedactionLevel | null }
export interface NtfyTarget extends TargetBase { readonly channel: 'ntfy'; readonly server: string; readonly topic: string; readonly cache: boolean }
export interface PushoverTarget extends TargetBase {
  readonly channel: 'pushover'; readonly device: string | null; readonly sound: string | null
  /** retry_s 30..10800 (default 60), expire_s 60..10800 (default 1800) */
  readonly emergency: { readonly retry_s: number; readonly expire_s: number }
}
export interface TelegramTarget extends TargetBase { readonly channel: 'telegram'; readonly chat_id: string; readonly allowed_user_ids: readonly string[] }
export type TargetConfig = NtfyTarget | PushoverTarget | TelegramTarget

export interface RouteSet { readonly together: readonly string[]; readonly apart: readonly string[]; readonly unknown: readonly string[] }
export type NonCriticalUrgency = Exclude<Urgency, 'critical'>
export interface RoutingConfig {
  readonly critical: readonly string[]
  readonly default: RouteSet
  readonly by_urgency: Readonly<Partial<Record<NonCriticalUrgency, RouteSet>>>
}
export interface QuietHoursConfig { readonly start: string; readonly end: string; readonly days: readonly Weekday[]; readonly timezone: string }
export interface CollapseConfig { readonly dedupe_window_s: number; readonly burst_window_s: number; readonly burst_max: number; readonly hourly_limit: number }
export type AlertStatus = Exclude<AccountHealthStatus, 'ok'>
export interface SystemAlertConfig { readonly statuses: readonly AlertStatus[]; readonly urgency: Urgency; readonly notify_resolved: boolean }

export interface NotifyFileConfig {
  readonly version: 1
  /** https origin of the ingress, no trailing slash */
  readonly public_base_url: string | null
  readonly targets: readonly TargetConfig[]
  readonly routing: RoutingConfig
  readonly quiet_hours: QuietHoursConfig | null
  readonly collapse: CollapseConfig
  readonly redaction: { readonly default: RedactionLevel; readonly patterns: readonly RegExp[] }
  /** 300..604800, default 86400 */
  readonly callback_ttl_s: number
  /** 60..604800, default 21600 */
  readonly stale_after_s: number
  readonly system_alerts: SystemAlertConfig
  /** Built-in platforms only; a plugin platform gets no template (plugin-system design). */
  readonly open_links: Readonly<Partial<Record<BuiltinPlatform, string>>>
  /** IANA, validated */
  readonly default_timezone: string | null
}

export type NotificationKind = 'verdict' | 'health' | 'request' | 'summary' | 'test'
export type NotificationStatus = 'pending' | 'deferred' | 'queued' | 'sending' | 'sent' | 'failed' | 'suppressed' | 'merged'
export const NOTIFICATION_STATUSES: readonly NotificationStatus[] = ['pending', 'deferred', 'queued', 'sending', 'sent', 'failed', 'suppressed', 'merged']
export type SuppressReason = 'duplicate' | 'stale'
export type DeferBucket = 'quiet' | 'rate' | `burst:${string}`
export type CallbackAction = 'not_important' | 'do_it'
export type CallbackVia = 'ntfy' | 'page' | 'telegram'
export type AckVia = CallbackVia | 'pushover'

export interface ApprovalSubject {
  /** ^[a-z][a-z0-9-]{0,63}$ (same as ActionDescriptor.id) */
  readonly action_id: string
  /** JSON, max 4000 chars serialized */
  readonly params: Readonly<Record<string, JsonValue>>
  readonly decision_id: number | null
}

export interface NotificationContent {
  readonly platform: Platform | null
  /** chat name and account, or alert title, 1..120 */
  readonly headline: string
  readonly sender: string | null
  /** 0..200 */
  readonly summary: string
  /** 0..500 */
  readonly reason: string | null
  /** action id text only */
  readonly suggested_action: string | null
  /** 0..280, shown only at full level */
  readonly excerpt: string | null
  /** remedy or count line, 0..200 */
  readonly footer: string | null
  /** summary member lines, max 5 */
  readonly items: readonly string[]
  /** summary member count */
  readonly total: number | null
}

export interface NotificationRow {
  readonly id: number
  readonly kind: NotificationKind
  readonly source_ref: string
  readonly decision_id: number | null
  readonly origin: string | null
  readonly urgency: Urgency
  readonly collapse_key: string
  /** sha256 hex of the lowercased, whitespace-collapsed summary (or headline) */
  readonly dedupe_hash: string
  readonly content: NotificationContent
  /** verdict: the suggested action; request: the approval subject */
  readonly approval: ApprovalSubject | null
  readonly open_url: string | null
  readonly status: NotificationStatus
  readonly status_reason: string | null
  readonly bucket: DeferBucket | null
  readonly release_at: number | null
  /** re-entered from a bucket: skip dedupe, burst, rate */
  readonly released: boolean
  readonly summary_id: number | null
  readonly presence_state: PresenceState | null
  readonly route: readonly string[] | null
  readonly route_pos: number
  readonly target_id: string | null
  readonly channel: ChannelKind | null
  /** total send attempts */
  readonly attempts: number
  /** attempts on the current target */
  readonly target_attempts: number
  readonly next_attempt_at: number | null
  readonly provider_ref: string | null
  readonly rendered_title: string | null
  readonly rendered_body: string | null
  readonly action_taken: CallbackAction | null
  readonly acked_at: number | null
  readonly ack_via: AckVia | null
  readonly followup: 'receipt' | 'cancel' | null
  /** unix seconds */
  readonly created_at: number
  readonly due_at: number
  readonly sent_at: number | null
  readonly updated_at: number
}

export type ButtonSpec =
  | { readonly kind: 'open'; readonly label: 'Open'; readonly url: string }
  | { readonly kind: 'action'; readonly action: CallbackAction; readonly label: 'Do it' | 'Not important'; readonly url: string | null; readonly telegramData: string | null }

export interface ChannelMessage {
  readonly title: string
  readonly body: string
  readonly urgency: Urgency
  readonly openUrl: string | null
  /** response page, when callbacks are available */
  readonly menuUrl: string | null
  readonly buttons: readonly ButtonSpec[]
  /** 'khipu-n<id>' */
  readonly tag: string
}

export type SendOutcome =
  | { readonly ok: true; readonly providerRef: string | null; readonly receipt: string | null }
  /** detail: status code and short code, never bodies or secrets */
  | { readonly ok: false; readonly kind: 'transient' | 'permanent'; readonly retryAfterS: number | null; readonly detail: string }

export interface ChannelAdapter {
  readonly channel: ChannelKind
  send(target: TargetConfig, message: ChannelMessage): Promise<SendOutcome>
}

export const URGENCY_PRIORITY: Readonly<Record<Urgency, { readonly ntfy: 1 | 2 | 3 | 4 | 5; readonly pushover: -1 | 0 | 1 | 2; readonly telegramSilent: boolean }>> = {
  low: { ntfy: 2, pushover: -1, telegramSilent: true },
  normal: { ntfy: 3, pushover: 0, telegramSilent: false },
  high: { ntfy: 4, pushover: 1, telegramSilent: false },
  critical: { ntfy: 5, pushover: 2, telegramSilent: false },
}

export const URGENCY_RANK: Readonly<Record<Urgency, number>> = { low: 0, normal: 1, high: 2, critical: 3 }
