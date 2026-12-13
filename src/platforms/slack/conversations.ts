/**
 * Cached member conversation list for one account: discovery, watch and exclude
 * matching, chat rows (types corrected), DM names, and read position initialization.
 */
import { getChatName, getLastSyncedId, upsertChat } from '../../db'
import type { SlackClient } from './client'
import { mapChat } from './mapping'
import type { ConversationView } from './scheduler'
import type { SlackSettings } from './settings'
import type { SlackStateStore } from './state-store'
import { describeFailure, type SlackConversation, type SlackResult } from './types'

export interface DirectoryDeps {
  readonly client: SlackClient
  readonly store: SlackStateStore
  readonly account: string
  readonly settings: SlackSettings
  readonly log: (line: string) => void
}

export interface ConversationDirectory {
  /** Refreshes when never refreshed or older than conversationRefreshMs; returns the current views. */
  refreshIfDue(now: number, deadline: number | null): Promise<SlackResult<readonly ConversationView[]>>
  views(): readonly ConversationView[]
  /** Forces a refresh on the next refreshIfDue (new credentials). */
  invalidate(): void
  /** Logs a line at most once per refresh, keyed by `key`. */
  logOnce(key: string, line: string): void
}

const IS_ID = /^[CDG][A-Z0-9]{6,}$/

function kindOf(conv: SlackConversation): ConversationView['kind'] {
  if (conv.is_im) return 'im'
  if (conv.is_mpim) return 'mpim'
  return 'channel'
}

function nameOf(conv: SlackConversation): string | null {
  return conv.is_im || conv.name === null || conv.name === undefined ? null : conv.name.toLowerCase()
}

export function createConversationDirectory(deps: DirectoryDeps): ConversationDirectory {
  const { client, store, account, settings, log } = deps
  let lastRefresh: number | null = null
  let current: ConversationView[] = []
  let logged = new Set<string>()
  const prefix = `[slack/${account}]`

  const logOnce = (key: string, line: string): void => {
    if (logged.has(key)) return
    logged.add(key)
    log(line)
  }

  /** DM names are resolved only for new chats or chats still named after the user ID (8.4). */
  async function displayNameFor(conv: SlackConversation, deadline: number | null): Promise<string | null> {
    if (!conv.is_im || conv.user === undefined) return null
    const stored = getChatName('slack', account, conv.id)
    if (stored !== null && stored !== conv.user && stored !== conv.id) return stored
    const name = await client.getUserName(conv.user, deadline)
    return name
  }

  async function addWatchedOutsideMembership(list: SlackConversation[], deadline: number | null): Promise<SlackResult<null>> {
    for (const entry of settings.watch) {
      if (!IS_ID.test(entry) || list.some((c) => c.id === entry)) continue
      const info = await client.conversationInfo(entry, deadline)
      if (info.ok) {
        if (!info.value.is_archived) list.push(info.value)
        continue
      }
      if (info.failure.kind === 'auth' || info.failure.kind === 'restricted' || info.failure.kind === 'deadline') return info
      logOnce(`watch-info:${entry}`, `${prefix} watched conversation ${entry} is not readable (${describeFailure(info.failure)})`)
    }
    return { ok: true, value: null }
  }

  function warnUnmatched(list: readonly SlackConversation[]): void {
    const ids = new Set(list.map((c) => c.id))
    const names = new Set(list.map(nameOf).filter((n): n is string => n !== null))
    for (const [label, entries] of [['watch', settings.watch], ['exclude', settings.exclude]] as const) {
      for (const entry of entries) {
        if (ids.has(entry) || names.has(entry)) continue
        logOnce(`unmatched:${label}:${entry}`, `${prefix} ${label} entry "${entry}" matches no conversation`)
      }
    }
  }

  async function refresh(now: number, deadline: number | null): Promise<SlackResult<readonly ConversationView[]>> {
    const listed = await client.listMemberConversations(deadline)
    if (!listed.ok) return listed
    logged = new Set()
    const list = [...listed.value]
    const extra = await addWatchedOutsideMembership(list, deadline)
    if (!extra.ok) return extra
    warnUnmatched(list)
    const views: ConversationView[] = []
    for (const conv of list) {
      const chatId = upsertChat(mapChat(conv, account, await displayNameFor(conv, deadline)))
      let state = store.getChannel(account, conv.id)
      if (state === null) {
        // A chat synced by an earlier version continues from its newest message (7.5).
        const newest = getLastSyncedId(chatId)
        state = store.upsertChannel(account, conv.id, chatId, { cursorTs: newest, backfillDone: newest !== null })
      } else {
        state = store.upsertChannel(account, conv.id, chatId, {})
      }
      views.push({ id: conv.id, name: nameOf(conv), kind: kindOf(conv), state })
    }
    store.markMembership(account, list.map((c) => c.id))
    current = views
    lastRefresh = now
    return { ok: true, value: views }
  }

  return {
    async refreshIfDue(now, deadline) {
      if (lastRefresh === null || now - lastRefresh >= settings.conversationRefreshMs) return refresh(now, deadline)
      // Reuse the cached list with fresh read positions.
      current = current.map((v) => ({ ...v, state: store.getChannel(account, v.id) ?? v.state }))
      return { ok: true, value: current }
    },
    views: () => current,
    invalidate: () => { lastRefresh = null },
    logOnce,
  }
}
