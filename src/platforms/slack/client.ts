/** Slack Web API methods with pagination over the classified transport. */
import type { SlackTransport } from './transport'
import { compareTs } from './ts'
import type { MessageBatch, SlackConversation, SlackFailure, SlackIdentity, SlackMessage, SlackResult } from './types'

export type { SlackConversation, SlackMessage } from './types'

export interface HistoryWindow {
  /** exclusive lower bound */
  readonly oldest?: string
  /** exclusive upper bound */
  readonly latest?: string
  /** undefined => all pages */
  readonly maxPages?: number
}

export interface SlackClient {
  authTest(deadline: number | null): Promise<SlackResult<SlackIdentity>>
  /** users.conversations, all four types, members only, archived excluded, all pages. */
  listMemberConversations(deadline: number | null): Promise<SlackResult<readonly SlackConversation[]>>
  conversationInfo(channelId: string, deadline: number | null): Promise<SlackResult<SlackConversation>>
  fetchHistory(channelId: string, window: HistoryWindow, deadline: number | null): Promise<SlackResult<MessageBatch>>
  /** conversations.replies after `oldest`; the parent message is never included. */
  fetchReplies(channelId: string, threadTs: string, oldest: string | null, deadline: number | null): Promise<SlackResult<MessageBatch>>
  /** users.info with an in-memory cache; returns the user ID when the name cannot be resolved. */
  getUserName(userId: string, deadline: number | null): Promise<string>
}

const PAGE_LIMIT = '200'

interface Paged { ok: boolean; error?: string; response_metadata?: { next_cursor?: string }; has_more?: boolean }
interface AuthTestBody extends Paged { url?: string; team?: string; user?: string; team_id?: string; user_id?: string; enterprise_id?: string }
interface ConversationsBody extends Paged { channels?: SlackConversation[] }
interface InfoBody extends Paged { channel?: SlackConversation }
interface MessagesBody extends Paged { messages?: SlackMessage[] }
interface UserBody extends Paged { user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } } }

function toBatch(messages: Map<string, SlackMessage>, complete: boolean, stoppedBy: SlackFailure | null = null): MessageBatch {
  const sorted = [...messages.values()].sort((a, b) => compareTs(a.ts, b.ts))
  return {
    messages: sorted,
    complete,
    stoppedBy,
    oldestTs: sorted[0]?.ts ?? null,
    newestTs: sorted[sorted.length - 1]?.ts ?? null,
  }
}

export function createSlackClient(transport: SlackTransport, options: { teamId?: string | null } = {}): SlackClient {
  const names = new Map<string, string>()

  /** Pages a message method; stops early on maxPages, deadline or rate limit after at least one page. */
  async function pageMessages(
    method: 'conversations.history' | 'conversations.replies',
    params: Record<string, string>,
    maxPages: number | undefined,
    deadline: number | null,
    keep: (m: SlackMessage) => boolean,
  ): Promise<SlackResult<MessageBatch>> {
    const collected = new Map<string, SlackMessage>()
    let cursor = ''
    let pages = 0
    for (;;) {
      if (maxPages !== undefined && pages >= maxPages) return { ok: true, value: toBatch(collected, false) }
      const res = await transport.call<MessagesBody>(method, { ...params, limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) }, { deadline })
      if (!res.ok) {
        const early = res.failure.kind === 'deadline' || res.failure.kind === 'rate_limited'
        if (pages > 0 && early) return { ok: true, value: toBatch(collected, false, res.failure) }
        return res
      }
      pages++
      for (const m of res.value.messages ?? []) if (typeof m.ts === 'string' && keep(m)) collected.set(m.ts, m)
      cursor = res.value.response_metadata?.next_cursor ?? ''
      if (!cursor) return { ok: true, value: toBatch(collected, true) }
    }
  }

  return {
    async authTest(deadline) {
      const res = await transport.call<AuthTestBody>('auth.test', {}, { deadline })
      if (!res.ok) return res
      const b = res.value
      return {
        ok: true,
        value: {
          teamId: b.team_id ?? '', teamName: b.team ?? '', url: b.url ?? '',
          userId: b.user_id ?? '', userName: b.user ?? '', enterpriseId: b.enterprise_id ?? null,
        },
      }
    },

    async listMemberConversations(deadline) {
      const all = new Map<string, SlackConversation>()
      let cursor = ''
      for (;;) {
        const params: Record<string, string> = {
          types: 'public_channel,private_channel,mpim,im', exclude_archived: 'true', limit: PAGE_LIMIT,
        }
        if (options.teamId) params['team_id'] = options.teamId
        if (cursor) params['cursor'] = cursor
        const res = await transport.call<ConversationsBody>('users.conversations', params, { deadline })
        if (!res.ok) return res
        for (const c of res.value.channels ?? []) if (!c.is_archived) all.set(c.id, c)
        cursor = res.value.response_metadata?.next_cursor ?? ''
        if (!cursor) return { ok: true, value: [...all.values()] }
      }
    },

    async conversationInfo(channelId, deadline) {
      const res = await transport.call<InfoBody>('conversations.info', { channel: channelId }, { deadline })
      if (!res.ok) return res
      if (res.value.channel === undefined) return { ok: false, failure: { kind: 'conversation', code: 'channel_not_found' } }
      return { ok: true, value: res.value.channel }
    },

    fetchHistory(channelId, window, deadline) {
      const params: Record<string, string> = { channel: channelId }
      // Slack rejects a zero ts (invalid_ts_oldest); without the parameter it reads from the start.
      if (window.oldest !== undefined && compareTs(window.oldest, '0') > 0) params['oldest'] = window.oldest
      if (window.latest !== undefined) params['latest'] = window.latest
      const after = window.oldest
      const before = window.latest
      return pageMessages('conversations.history', params, window.maxPages, deadline, (m) =>
        (after === undefined || compareTs(m.ts, after) > 0) && (before === undefined || compareTs(m.ts, before) < 0))
    },

    fetchReplies(channelId, threadTs, oldest, deadline) {
      const params: Record<string, string> = { channel: channelId, ts: threadTs }
      if (oldest !== null) params['oldest'] = oldest
      return pageMessages('conversations.replies', params, undefined, deadline, (m) =>
        m.ts !== threadTs && (oldest === null || compareTs(m.ts, oldest) > 0))
    },

    async getUserName(userId, deadline) {
      const cached = names.get(userId)
      if (cached !== undefined) return cached
      const res = await transport.call<UserBody>('users.info', { user: userId }, { deadline })
      if (!res.ok) {
        // Only a definite answer (unknown user, missing scope) is cached; budget, rate limit
        // and network misses are retried on the next lookup.
        if (res.failure.kind === 'api' || res.failure.kind === 'conversation') names.set(userId, userId)
        return userId
      }
      const u = res.value.user
      const name = u?.profile?.display_name || u?.profile?.real_name || u?.real_name || u?.name || userId
      names.set(userId, name)
      return name
    },
  }
}
