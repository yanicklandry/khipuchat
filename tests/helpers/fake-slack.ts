/**
 * In-memory fake of the Slack Web API methods khipuchat uses, served through an
 * injected fetch. Never touches the network.
 */
import type { SlackConversation, SlackMessage } from '../../src/platforms/slack/types'
import type { Clock } from '../../src/platforms/slack/rate-limiter'

export interface FakeWorkspace {
  token: string
  cookie: string | null
  teamId: string
  teamName: string
  url: string
  userId: string
  userName: string
  conversations: SlackConversation[]
  /** channel id => top-level messages (and broadcasts) */
  history: Map<string, SlackMessage[]>
  /** `${channel}:${threadTs}` => replies (without the parent) */
  replies: Map<string, SlackMessage[]>
  users: Map<string, string>
}

export interface FakeCall {
  readonly method: string
  readonly params: Record<string, string>
  readonly headers: Record<string, string>
  readonly url: string
  readonly team: string | null
}

export type Override = (call: FakeCall) => Response | null

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

export function workspace(partial: Partial<FakeWorkspace> & Pick<FakeWorkspace, 'token' | 'teamId'>): FakeWorkspace {
  return {
    cookie: null, teamName: partial.teamId, url: `https://${partial.teamId.toLowerCase()}.slack.com/`,
    userId: 'USELF', userName: 'me', conversations: [], history: new Map(), replies: new Map(), users: new Map(),
    ...partial,
  }
}

export function channel(id: string, name: string, extra: Partial<SlackConversation> = {}): SlackConversation {
  return { id, name, is_im: false, is_mpim: false, is_channel: true, is_archived: false, is_member: true, ...extra }
}

export function dm(id: string, user: string): SlackConversation {
  return { id, name: null, is_im: true, is_mpim: false, is_archived: false, user }
}

export function msg(ts: string, text = `m${ts}`, extra: Partial<SlackMessage> = {}): SlackMessage {
  return { ts, user: 'UOTHER', text, ...extra }
}

function cmpTs(a: string, b: string): number {
  const [as = '0', af = ''] = a.split('.')
  const [bs = '0', bf = ''] = b.split('.')
  const d = Number(as) - Number(bs)
  if (d !== 0) return d
  return Number(af.padEnd(9, '0')) - Number(bf.padEnd(9, '0'))
}

export class FakeSlack {
  readonly workspaces: FakeWorkspace[] = []
  readonly calls: FakeCall[] = []
  readonly overrides: Override[] = []
  pageSize = 200

  constructor(...ws: FakeWorkspace[]) { this.workspaces.push(...ws) }

  /** Adds a message to a channel's history (or as a thread reply when threadOf is set). */
  post(team: string, channelId: string, m: SlackMessage, threadOf?: string): void {
    const w = this.ws(team)
    if (threadOf !== undefined) {
      const key = `${channelId}:${threadOf}`
      w.replies.set(key, [...(w.replies.get(key) ?? []), { ...m, thread_ts: threadOf }])
      if (m.subtype === 'thread_broadcast') w.history.set(channelId, [...(w.history.get(channelId) ?? []), { ...m, thread_ts: threadOf }])
      return
    }
    w.history.set(channelId, [...(w.history.get(channelId) ?? []), m])
  }

  ws(team: string): FakeWorkspace {
    const w = this.workspaces.find((x) => x.teamId === team)
    if (w === undefined) throw new Error(`no fake workspace ${team}`)
    return w
  }

  callsOf(method: string, team?: string): FakeCall[] {
    return this.calls.filter((c) => c.method === method && (team === undefined || c.team === team))
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    const url = String(input)
    const method = url.split('/').pop() ?? ''
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v
    const params: Record<string, string> = {}
    for (const [k, v] of new URLSearchParams(String(init?.body ?? ''))) params[k] = v
    const token = params['token'] ?? (headers['authorization'] ?? '').replace(/^Bearer /, '')
    const cookie = (headers['cookie'] ?? '').replace(/^d=/, '')
    const w = this.workspaces.find((x) => x.token === token && (x.cookie === null || x.cookie === cookie)) ?? null
    const call: FakeCall = { method, params, headers, url, team: w?.teamId ?? null }
    this.calls.push(call)
    for (const o of this.overrides) {
      const r = o(call)
      if (r !== null) return r
    }
    if (w === null) return json({ ok: false, error: 'invalid_auth' })
    return this.handle(w, method, params)
  }

  private page<T>(items: T[], params: Record<string, string>, key: string): Response {
    const start = Number(params['cursor'] ?? '0') || 0
    const size = Math.min(Number(params['limit'] ?? '200') || 200, this.pageSize)
    const slice = items.slice(start, start + size)
    const next = start + size < items.length ? String(start + size) : ''
    return json({ ok: true, [key]: slice, has_more: next !== '', response_metadata: { next_cursor: next } })
  }

  private decorate(w: FakeWorkspace, channelId: string, m: SlackMessage): SlackMessage {
    const replies = w.replies.get(`${channelId}:${m.ts}`)
    if (replies === undefined || replies.length === 0 || m.subtype === 'thread_broadcast') return m
    const latest = [...replies].sort((a, b) => cmpTs(a.ts, b.ts)).pop()!.ts
    return { ...m, thread_ts: m.ts, reply_count: replies.length, latest_reply: latest }
  }

  private handle(w: FakeWorkspace, method: string, params: Record<string, string>): Response {
    switch (method) {
      case 'auth.test':
        return json({ ok: true, url: w.url, team: w.teamName, user: w.userName, team_id: w.teamId, user_id: w.userId })
      case 'users.conversations':
        return this.page(w.conversations.filter((c) => !(params['exclude_archived'] === 'true' && c.is_archived) && c.is_member !== false), params, 'channels')
      case 'conversations.info': {
        const c = w.conversations.find((x) => x.id === params['channel'])
        return c === undefined ? json({ ok: false, error: 'channel_not_found' }) : json({ ok: true, channel: c })
      }
      case 'conversations.history': {
        const ch = params['channel'] ?? ''
        if (!w.conversations.some((c) => c.id === ch)) return json({ ok: false, error: 'channel_not_found' })
        const oldest = params['oldest']
        const latest = params['latest']
        // The live API rejects a zero ts.
        if (oldest !== undefined && cmpTs(oldest, '0') <= 0) return json({ ok: false, error: 'invalid_ts_oldest' })
        const items = (w.history.get(ch) ?? [])
          .filter((m) => (oldest === undefined || cmpTs(m.ts, oldest) > 0) && (latest === undefined || cmpTs(m.ts, latest) < 0))
          .sort((a, b) => cmpTs(b.ts, a.ts))
          .map((m) => this.decorate(w, ch, m))
        return this.page(items, params, 'messages')
      }
      case 'conversations.replies': {
        const ch = params['channel'] ?? ''
        const ts = params['ts'] ?? ''
        const parent = (w.history.get(ch) ?? []).find((m) => m.ts === ts)
        if (parent === undefined) return json({ ok: false, error: 'thread_not_found' })
        const oldest = params['oldest']
        const replies = (w.replies.get(`${ch}:${ts}`) ?? [])
          .filter((m) => oldest === undefined || cmpTs(m.ts, oldest) > 0)
          .sort((a, b) => cmpTs(a.ts, b.ts))
        return this.page([this.decorate(w, ch, parent), ...replies], params, 'messages')
      }
      case 'users.info': {
        const name = w.users.get(params['user'] ?? '')
        return name === undefined ? json({ ok: false, error: 'user_not_found' }) : json({ ok: true, user: { profile: { display_name: name } } })
      }
      default:
        return json({ ok: false, error: 'unknown_method' })
    }
  }
}

/** A manual clock: sleep advances time instantly. */
export class FakeClock implements Clock {
  constructor(public t = 1_700_000_000_000) {}
  now(): number { return this.t }
  async sleep(ms: number): Promise<void> { this.t += Math.max(0, ms) }
  advance(ms: number): void { this.t += ms }
}
