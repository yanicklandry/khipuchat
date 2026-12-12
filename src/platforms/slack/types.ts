/** Slack wire and result types shared by every Slack module. Types only. */

export type SlackBackend = 'session' | 'app'

export interface SlackConversation {
  readonly id: string
  readonly name: string | null
  readonly is_im: boolean
  readonly is_mpim: boolean
  readonly is_channel?: boolean
  readonly is_group?: boolean
  readonly is_private?: boolean
  readonly is_archived: boolean
  readonly is_member?: boolean
  /** DM counterpart user ID */
  readonly user?: string
}

export interface SlackMessage {
  readonly ts: string
  readonly user?: string
  readonly text: string
  readonly subtype?: string
  readonly thread_ts?: string
  readonly reply_count?: number
  readonly latest_reply?: string
  readonly bot_id?: string
  readonly username?: string
  readonly bot_profile?: { readonly name?: string }
}

export interface SlackIdentity {
  readonly teamId: string
  readonly teamName: string
  readonly url: string
  readonly userId: string
  readonly userName: string
  readonly enterpriseId: string | null
}

export type SlackFailure =
  | { readonly kind: 'auth'; readonly code: string }
  | { readonly kind: 'restricted'; readonly code: string }
  | { readonly kind: 'conversation'; readonly code: string }
  | { readonly kind: 'rate_limited'; readonly retryAfterMs: number }
  | { readonly kind: 'deadline' }
  | { readonly kind: 'transient'; readonly detail: string }
  | { readonly kind: 'api'; readonly code: string }

export type SlackResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: SlackFailure }

export interface MessageBatch {
  /** ascending ts, deduplicated */
  readonly messages: readonly SlackMessage[]
  /** false when paging stopped early (maxPages, deadline or rate limit) */
  readonly complete: boolean
  /** why paging stopped early: a deadline or rate limit, null for maxPages or a complete read */
  readonly stoppedBy?: SlackFailure | null
  readonly oldestTs: string | null
  readonly newestTs: string | null
}

/** Short, secret-free text for a failure, for logs. */
export function describeFailure(failure: SlackFailure): string {
  switch (failure.kind) {
    case 'auth':
    case 'restricted':
    case 'conversation':
    case 'api':
      return `${failure.kind}: ${failure.code}`
    case 'rate_limited':
      return `rate limited (retry after ${Math.ceil(failure.retryAfterMs / 1000)} s)`
    case 'deadline':
      return 'cycle time budget used'
    case 'transient':
      return `transient: ${failure.detail}`
  }
}
