import * as fs from 'fs'
import {
  getDb,
  searchMessages,
  listArchiveMessages,
  type MessageListRow,
  type MessageResult as ArchiveMessageResult,
  type MessageType,
  type Platform,
} from './db'
import {
  isIndexed,
  semanticFindContacts,
  semanticSearchMessages,
  type SemanticContactResult,
  type SemanticMessageResult,
  type ContactFilters,
  type MessageFilters,
} from './vec-db'
import { embedOne } from './embeddings'

/**
 * Detect temporal keywords in a query and return timestamp filters.
 * Used server-side so both CLI and MCP calls benefit from temporal-aware scanning.
 */
export function parseTemporalFilters(query: string): Pick<MessageFilters, 'after_timestamp' | 'before_timestamp'> {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())

  const rules: Array<{ pattern: RegExp; after: () => Date; before?: () => Date }> = [
    { pattern: /\b(tonight|today)\b/i,    after: () => new Date(today.getTime() - 7 * 86400_000) },
    { pattern: /\byesterday\b/i,           after: () => new Date(today.getTime() - 8 * 86400_000), before: () => today },
    { pattern: /\bthis week\b/i,           after: () => new Date(today.getTime() - 7 * 86400_000) },
    { pattern: /\bthis month\b/i,          after: () => new Date(today.getFullYear(), today.getMonth(), 1) },
    { pattern: /\brecently?\b/i,           after: () => new Date(today.getTime() - 30 * 86400_000) },
  ]

  for (const { pattern, after, before } of rules) {
    if (pattern.test(query)) {
      return {
        after_timestamp: Math.floor(after().getTime() / 1000),
        ...(before ? { before_timestamp: Math.floor(before().getTime() / 1000) } : {}),
      }
    }
  }
  return {}
}

// ── Shared filter type ────────────────────────────────────────────────────────

export interface QueryFilters {
  platform?: Platform
  account?: string
  since?: number
  until?: number
  type?: string
  limit?: number
}

export interface MessageListFilters extends QueryFilters {
  /** Only messages older than this second; with `beforeId`, also the ones in it with a lower id. */
  before?: number
  beforeId?: number
}

// ── Result types ──────────────────────────────────────────────────────────────

export interface ChatResult {
  chat_id: number
  name: string
  type: string
  username: string | null
  message_count: number
  platform: Platform
  account: string
}

export interface MessageResult {
  id: number
  sender_name: string | null
  /** null or empty for media sent without a caption: see `messageText`. */
  text: string | null
  type: string
  timestamp: number
  is_sender: number
  platform: Platform
  account: string
  /** Image messages only: whether `get_image` can return the file. */
  image_available?: boolean
}

export interface SummaryResult {
  name: string
  type: string
  username: string | null
  message_count: number
  first_message_date: number | null
  last_message_date: number | null
  last_5_texts: string[]
  platform: Platform
}

// ── Tool handlers (exported for testing) ─────────────────────────────────────

export function handleListChats(filters?: QueryFilters): ChatResult[] {
  const { platform, account, since, until, type, limit = 200 } = filters ?? {}
  const whereConditions: string[] = []
  const havingConditions: string[] = []
  const args: unknown[] = []
  if (platform !== undefined) { whereConditions.push('c.platform = ?'); args.push(platform) }
  if (account !== undefined) { whereConditions.push('c.account = ?'); args.push(account) }
  if (type !== undefined) { whereConditions.push('c.type = ?'); args.push(type) }
  const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : ''
  if (since !== undefined) { havingConditions.push('MAX(m.timestamp) >= ?'); args.push(since) }
  if (until !== undefined) { havingConditions.push('MAX(m.timestamp) <= ?'); args.push(until) }
  const havingClause = havingConditions.length > 0 ? `HAVING ${havingConditions.join(' AND ')}` : ''
  args.push(limit)
  return getDb().prepare(`
    SELECT c.id AS chat_id, c.name, c.type, c.username, c.platform, c.account,
           COUNT(m.id) AS message_count
    FROM chats c
    LEFT JOIN messages m ON m.chat_id = c.id
    ${whereClause}
    GROUP BY c.id
    ${havingClause}
    ORDER BY MAX(m.timestamp) DESC NULLS LAST
    LIMIT ?
  `).all(...args) as ChatResult[]
}

export function handleFindChatByName(name: string, platform?: Platform, account?: string): ChatResult[] {
  const pattern = `%${name}%`
  const extraClauses: string[] = []
  const args: unknown[] = [pattern, pattern]
  if (platform !== undefined) { extraClauses.push('c.platform = ?'); args.push(platform) }
  if (account !== undefined) { extraClauses.push('c.account = ?'); args.push(account) }
  const extra = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : ''
  return getDb().prepare(`
    SELECT c.id AS chat_id, c.name, c.type, c.username, c.platform, c.account,
           COUNT(m.id) AS message_count
    FROM chats c
    LEFT JOIN messages m ON m.chat_id = c.id
    WHERE (LOWER(c.name) LIKE LOWER(?) OR LOWER(c.username) LIKE LOWER(?)) ${extra}
    GROUP BY c.id
    ORDER BY message_count DESC
  `).all(...args) as ChatResult[]
}

/** What to show for a message: its text or caption, else a placeholder such as `[image]`. */
export function messageText(message: { text: string | null; type: string }): string {
  // iMessage stores U+FFFC in place of an attachment, so a photo alone has only that as its text.
  if (message.text?.includes('\uFFFC') && message.text.replace(/\uFFFC/g, '').trim() === '') return '[attachment]'
  if (message.text) return message.text
  return message.type === 'text' ? '[empty message]' : `[${message.type}]`
}

/** Replaces the stored media path, which clients must not see, with whether the image can be fetched. */
function toListed({ media_file_path, ...message }: MessageListRow): ArchiveMessageResult & { image_available?: boolean } {
  if (message.type !== 'image') return message
  return { ...message, image_available: media_file_path !== null && fs.existsSync(media_file_path) }
}

/** One chat's messages of every type: the newest `limit` that match, in chronological order. */
export function handleListMessages(
  chatId: number,
  opts?: MessageListFilters,
): { messages: MessageResult[]; has_more: boolean } {
  const { messages, has_more } = listArchiveMessages({ ...opts, type: opts?.type as MessageType | undefined, chatId })
  return {
    messages: messages.map((row) => {
      const { chat_id: _chatId, chat_name: _chatName, ...message } = toListed(row)
      return message
    }).reverse(),
    has_more,
  }
}

export function handleSearchMessages(query: string, filters?: QueryFilters): ReturnType<typeof searchMessages> {
  return searchMessages(query, {
    platform: filters?.platform,
    account: filters?.account,
    since: filters?.since,
    until: filters?.until,
    type: filters?.type as import('./db').MessageType | undefined,
    limit: filters?.limit,
  })
}

/** Messages of every type across the archive, newest first. */
export function handleListArchiveMessages(
  filters?: MessageListFilters,
): { messages: (ArchiveMessageResult & { image_available?: boolean })[]; has_more: boolean } {
  const { messages, has_more } = listArchiveMessages({ ...filters, type: filters?.type as MessageType | undefined })
  return { messages: messages.map(toListed), has_more }
}

export function handleGetChatSummary(chatId: number): SummaryResult {
  const row = getDb().prepare(`
    SELECT c.name, c.type, c.username, c.platform,
           COUNT(m.id) AS message_count,
           MIN(m.timestamp) AS first_message_date,
           MAX(m.timestamp) AS last_message_date
    FROM chats c
    LEFT JOIN messages m ON m.chat_id = c.id
    WHERE c.id = ?
    GROUP BY c.id
  `).get(chatId) as {
    name: string; type: string; username: string | null; platform: Platform
    message_count: number; first_message_date: number | null; last_message_date: number | null
  } | undefined

  if (!row) throw new Error(`Chat ${chatId} not found`)

  const texts = getDb().prepare(`
    SELECT text FROM messages
    WHERE chat_id = ? AND type = 'text' AND text IS NOT NULL AND text != ''
    ORDER BY timestamp DESC LIMIT 5
  `).all(chatId).map((r) => (r as { text: string }).text).reverse()

  return { ...row, last_5_texts: texts }
}

export function listArchiveAccounts(): { platform: string; account: string }[] {
  return getDb().prepare(`
    SELECT DISTINCT platform, account FROM chats ORDER BY platform, account
  `).all() as { platform: string; account: string }[]
}

const INDEX_NOT_BUILT_MSG = 'Embedding index not built. Run: khipu index'

export async function handleSemanticFindContacts(
  query: string,
  filters: ContactFilters,
): Promise<SemanticContactResult[] | { error: string }> {
  if (!isIndexed('chats')) return { error: INDEX_NOT_BUILT_MSG }
  const vector = await embedOne(query)
  return semanticFindContacts(vector, filters)
}

export async function handleSemanticSearchMessages(
  query: string,
  filters: MessageFilters,
): Promise<SemanticMessageResult[] | { error: string }> {
  if (!isIndexed('messages')) return { error: INDEX_NOT_BUILT_MSG }
  const vector = await embedOne(query)
  // Merge caller-supplied filters with temporal hints inferred from the query.
  // When a time window is active, default min_similarity to 0.45 to suppress noise —
  // callers can override by passing min_similarity explicitly.
  const temporal = parseTemporalFilters(query)
  const hasTemporalFilter = temporal.after_timestamp !== undefined
  const mergedFilters: MessageFilters = {
    ...(hasTemporalFilter ? { min_similarity: 0.45 } : {}),
    ...temporal,
    ...filters,
  }
  return semanticSearchMessages(vector, mergedFilters)
}
