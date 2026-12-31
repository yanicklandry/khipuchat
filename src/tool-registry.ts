import { type MessageType, type Platform } from './db'
import { BUILTIN_PLATFORMS } from './platforms/types'
import {
  handleListChats,
  handleFindChatByName,
  handleListMessages,
  handleListArchiveMessages,
  handleSearchMessages,
  handleGetChatSummary,
  handleSemanticFindContacts,
  handleSemanticSearchMessages,
  messageText,
  type MessageListFilters,
} from './query-handlers'
import { handleGetImage } from './image-handlers'
import { handleGetPresence } from './presence/query'
import { dateArg, withIsoDates } from './tool-dates'

// ── Tool definition type ────────────────────────────────────────────────────────

export interface ToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown> // JSON Schema, shared verbatim by MCP and Ollama
}

/** Schema of a date filter read by `dateArg`. The model sees only this text, so it says how a bare date is read. */
function dateFilter(meaning: string, bareDate: 'start' | 'whole day' = 'start'): { type: string[]; description: string } {
  const day = bareDate === 'start' ? 'means the start of that day' : 'includes that whole day'
  return {
    type: ['number', 'string'],
    description: `${meaning}. Unix seconds, or ISO 8601 such as 2026-12-01 or 2026-12-01T09:15:00+08:00. A date without a time ${day}; without an offset it is in the server's time zone.`,
  }
}

// ── Tool definitions (moved verbatim from mcp.ts ListTools) ──────────────────────

export const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  { name: 'list_chats', description: 'List all synced chats sorted by most recent activity. Use this to discover available chats before querying messages.', inputSchema: { type: 'object', properties: { platform: { type: 'string', description: `Filter by platform: ${BUILTIN_PLATFORMS.join(', ')}` }, account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' }, since: dateFilter('Only chats last active at or after this time'), until: dateFilter('Only chats last active at or before this time', 'whole day'), type: { type: 'string', description: 'Filter by chat type: user, group' }, limit: { type: 'number', description: 'Max chats to return (default 200)' } } } },
  { name: 'find_chat_by_name', description: 'Find chats by name or username', inputSchema: { type: 'object', properties: { name: { type: 'string' }, platform: { type: 'string' }, account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' } }, required: ['name'] } },
  { name: 'list_messages', description: 'List messages of every type in a chat (oldest first), or archive-wide when chat_id is omitted (newest first). Returns the newest messages that match. A message without text shows a placeholder such as [image], [voice] or [other]; image messages have image_available, true when get_image can return the file. When has_more is true, get older messages by passing the timestamp and id of the oldest message returned as before_timestamp and before_id.', inputSchema: { type: 'object', properties: { chat_id: { type: 'number', description: 'Chat ID to scope results. When omitted, returns archive-wide messages.' }, limit: { type: 'number', description: 'Max messages to return (default 50, max 200)' }, before_timestamp: dateFilter('For paging: only messages older than this'), before_id: { type: 'number', description: 'Message ID for paging, used with before_timestamp: also returns the messages of that same second with a lower ID, so none is skipped' }, platform: { type: 'string', description: 'Filter by platform' }, account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' }, since: dateFilter('Only messages at or after this time'), until: dateFilter('Only messages at or before this time', 'whole day'), type: { type: 'string', description: 'Filter by message type: text, image, voice, video, sticker, reaction, notice (Telegram documents, link previews and other attachments) or other. Omit for all types: several platforms (WhatsApp, Discord, Slack, iMessage, email, live Zalo) store photos and files as other, or as text when they have a caption, so type image does not find them.' } } } },
  { name: 'search_messages', description: 'Full-text search across messages', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Keywords, all required in any order. Uppercase OR, AND or NOT between words combines them, "..." matches an exact phrase, and a trailing * matches a prefix. Other punctuation is plain text.' }, platform: { type: 'string' }, account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' }, since: dateFilter('Only messages at or after this time'), until: dateFilter('Only messages at or before this time', 'whole day'), type: { type: 'string', description: 'Filter by message type' }, limit: { type: 'number', description: 'Max results to return' } }, required: ['query'] } },
  { name: 'get_chat_summary', description: 'Get summary and recent texts for a chat', inputSchema: { type: 'object', properties: { chat_id: { type: 'number' } }, required: ['chat_id'] } },
  { name: 'semantic_find_contacts', description: 'Find contacts by meaning (e.g. "old friend from Shanghai around 2019"). Requires khipu index first.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Natural-language description of the contact or relationship' }, limit: { type: 'number', description: 'Max results (default 10, max 50)' }, before: dateFilter('Only chats last active before this time'), after: dateFilter('Only chats last active after this time'), platform: { type: 'string', description: 'Filter by platform' }, account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' } }, required: ['query'] } },
  { name: 'semantic_search_messages', description: 'Search messages by meaning rather than exact keywords. Requires khipu index first.', inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Natural-language description of the message content' }, limit: { type: 'number', description: 'Max results (default 20, max 100)' }, chat_id: { type: 'number' }, platform: { type: 'string' }, before_timestamp: dateFilter('Only messages before this time'), after_timestamp: dateFilter('Only messages after this time'), account: { type: 'string', description: 'Filter results to a specific account name. Omit to return results from all accounts.' } }, required: ['query'] } },
  { name: 'get_image', description: 'Retrieve a stored image by message ID. Returns the image as base64-encoded content along with its file path and OCR text if available.', inputSchema: { type: 'object', properties: { message_id: { type: 'number', description: 'The internal message ID of the image message' } }, required: ['message_id'] } },
  { name: 'get_presence', description: 'Where the user is: whether phone and laptop are together, named place, local time, and data freshness. Coarse by default; never includes coordinates unless the operator enabled precise mode.', inputSchema: { type: 'object', properties: { precision: { type: 'string', enum: ['coarse', 'precise'] } } } },
]

/** A numeric argument; absent or null is undefined. NaN would match nothing without saying why. */
function numberArg(args: Record<string, unknown>, name: string): number | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  const parsed = typeof value === 'string' && value.trim() === '' ? NaN : Number(value)
  if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`)
  return parsed
}

/** A text argument; absent or null is undefined. */
function stringArg(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${name} must be a string`)
  return value
}

const MESSAGE_TYPES: readonly MessageType[] = ['text', 'voice', 'video', 'image', 'sticker', 'reaction', 'notice', 'other']

function messageTypeArg(args: Record<string, unknown>): MessageType | undefined {
  const value = stringArg(args, 'type')
  const type = MESSAGE_TYPES.find((known) => known === value)
  if (value !== undefined && type === undefined) throw new Error(`type must be one of: ${MESSAGE_TYPES.join(', ')}`)
  return type
}

// ── Dispatch (moved verbatim from mcp.ts CallTool) ───────────────────────────────

export async function dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const platform = args['platform'] !== undefined && args['platform'] !== null ? String(args['platform']) as Platform : undefined
  const account = typeof args['account'] === 'string' ? args['account'] : undefined
  const since = dateArg(args, 'since')
  const until = dateArg(args, 'until', true)
  const type = typeof args['type'] === 'string' ? args['type'] : undefined
  const limit = args['limit'] !== undefined ? Number(args['limit']) : undefined
  let result: unknown
  if (name === 'list_chats')
    result = handleListChats({ platform, account, since, until, type, limit })
  else if (name === 'find_chat_by_name')
    result = handleFindChatByName(String(args['name']), platform, account)
  else if (name === 'list_messages') {
    const chatId = numberArg(args, 'chat_id')
    const filters: MessageListFilters = {
      platform,
      account: stringArg(args, 'account'),
      type: messageTypeArg(args),
      since,
      until,
      before: dateArg(args, 'before_timestamp'),
      beforeId: numberArg(args, 'before_id'),
      limit: numberArg(args, 'limit'),
    }
    if (filters.limit !== undefined && filters.limit < 1) throw new Error('limit must be at least 1')
    if (filters.beforeId !== undefined && filters.before === undefined) throw new Error('before_id needs before_timestamp')
    const { messages, has_more } = chatId !== undefined ? handleListMessages(chatId, filters) : handleListArchiveMessages(filters)
    result = { messages: messages.map((message) => ({ ...message, text: messageText(message) })), has_more }
  } else if (name === 'search_messages')
    result = handleSearchMessages(String(args['query']), { platform, account, since, until, type, limit })
  else if (name === 'get_chat_summary')
    result = handleGetChatSummary(Number(args['chat_id']))
  else if (name === 'semantic_find_contacts')
    result = await handleSemanticFindContacts(String(args['query']), {
      limit: args['limit'] !== undefined ? Number(args['limit']) : undefined,
      before: dateArg(args, 'before'),
      after: dateArg(args, 'after'),
      platform,
      account,
    })
  else if (name === 'semantic_search_messages')
    result = await handleSemanticSearchMessages(String(args['query']), {
      limit: args['limit'] !== undefined ? Number(args['limit']) : undefined,
      chat_id: args['chat_id'] !== undefined ? Number(args['chat_id']) : undefined,
      platform,
      before_timestamp: dateArg(args, 'before_timestamp'),
      after_timestamp: dateArg(args, 'after_timestamp'),
      account,
    })
  else if (name === 'get_image')
    result = await handleGetImage(Number(args['message_id']))
  else if (name === 'get_presence') {
    const precision = args['precision'] === 'coarse' || args['precision'] === 'precise' ? args['precision'] : undefined
    result = handleGetPresence({ precision, surface: 'llm' })
  }
  else throw new Error(`Unknown tool: ${name}`)
  return result
}

// ── Result formatter (shared by stdio and remote MCP) ───────────────────────────

// A type alias (not an interface) so it stays assignable to the SDK's open ServerResult type.
export type ToolContent = { content: { type: 'text'; text: string }[] }

/** Wrap a tool result as a single MCP text content item: its JSON, with an ISO form beside each date. */
export function toToolContent(result: unknown): ToolContent {
  return { content: [{ type: 'text', text: JSON.stringify(withIsoDates(result)) }] }
}
