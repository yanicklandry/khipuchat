// Wraps a plugin's adapter into khipuchat's internal PlatformAdapter. The plugin gets
// archive operations bound to (platform, account) and to the database of the current
// call; it never sees the database handle. Plugin errors reach the sync runner or the
// daemon cycle, which isolate them per account, as one sanitized log line. Building an
// adapter never throws: a plugin problem surfaces in that account's sync calls.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { AccountCredentials } from '../account-registry'
import { upsertChat, type Message } from '../db'
import { insertMessageWithEvent } from '../message-insert'
import type { AdapterFactory, PlatformAdapter, PluginPlatform } from '../platforms/types'
import type { KhipuPlugin, PluginAdapter, PluginArchive, PluginChat, PluginMessage } from './contract'
import { errorMessage } from './loader'

const CHAT_OWNER_SQL = 'SELECT 1 FROM chats WHERE id = ? AND platform = ? AND account = ?'

function toMessage(platform: PluginPlatform, chatId: number, message: PluginMessage): Message {
  return {
    external_id: message.externalId,
    chat_id: chatId,
    sender_id: message.senderId,
    sender_name: message.senderName,
    text: message.text,
    type: message.type,
    timestamp: message.timestamp,
    is_sender: message.isSender ? 1 : 0,
    reply_to_external_id: message.replyToExternalId ?? null,
    platform,
  }
}

/** Bounds for a plugin's own daemon interval: at least a second, at most what setInterval accepts. */
export const MIN_PLUGIN_INTERVAL_MS = 1_000
export const MAX_PLUGIN_INTERVAL_MS = 2_147_483_647

/** A whole interval within the bounds, or undefined (the daemon then uses its own default). */
function readPollInterval(adapter: PluginAdapter): number | undefined {
  try {
    const value = adapter.pollIntervalMs
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    const ms = Math.floor(value)
    return ms >= MIN_PLUGIN_INTERVAL_MS && ms <= MAX_PLUGIN_INTERVAL_MS ? ms : undefined
  } catch {
    return undefined
  }
}

/** A plugin error as an Error with one sanitized line, so it cannot forge log lines. */
function asSafeError(err: unknown): Error {
  return new Error(errorMessage(err))
}

export function pluginAdapterFactory(platform: PluginPlatform, plugin: KhipuPlugin, env: NodeJS.ProcessEnv): AdapterFactory {
  return (account: string, credentials: AccountCredentials): PlatformAdapter => {
    // Set by each adapter call before the plugin runs; the archive refuses use outside a call.
    let database: Database.Database | null = null
    let activeCalls = 0
    const ownChats = new Set<number>()

    const bound = (): Database.Database => {
      if (database === null) throw new Error(`[${platform}/${account}] archive used outside a sync call`)
      return database
    }

    const archive: PluginArchive = Object.freeze({
      upsertChat(chat: PluginChat): number {
        bound()
        const id = upsertChat({
          external_id: chat.externalId,
          account,
          name: chat.name,
          type: chat.type,
          username: chat.username ?? null,
          platform,
        })
        ownChats.add(id)
        return id
      },
      insertMessage(chatId: number, message: PluginMessage) {
        const db = bound()
        // A plugin writes only into chats of its own platform and account.
        if (!ownChats.has(chatId)) {
          if (db.prepare(CHAT_OWNER_SQL).get(chatId, platform, account) === undefined) {
            throw new Error(`[${platform}/${account}] chat ${String(chatId)} is not a ${platform} chat of this account`)
          }
          ownChats.add(chatId)
        }
        const { outcome } = insertMessageWithEvent(db, toMessage(platform, chatId, message))
        return { outcome }
      },
    })

    // Created once per internal adapter. A plugin that cannot create its adapter fails
    // every sync of this account instead of the caller that built it.
    let created: PluginAdapter | null = null
    let creationError: Error | null = null
    let hasIncremental = false
    let pollIntervalMs: number | undefined
    try {
      created = plugin.createAdapter({ account, credentials: { ...credentials.fields }, archive, env })
      if (typeof created !== 'object' || created === null || typeof created.runBackfill !== 'function') {
        throw new Error(`${platform}: createAdapter did not return an adapter with runBackfill`)
      }
      hasIncremental = typeof created.syncIncremental === 'function'
      pollIntervalMs = readPollInterval(created)
    } catch (err) {
      created = null
      creationError = asSafeError(err)
    }

    const pluginAdapter = (): PluginAdapter => {
      if (created === null) throw creationError ?? new Error(`${platform}: no adapter`)
      return created
    }

    const withDatabase = async (db: Database.Database, run: (adapter: PluginAdapter) => Promise<void>): Promise<void> => {
      database = db
      activeCalls += 1
      try {
        await run(pluginAdapter())
      } catch (err) {
        throw asSafeError(err)
      } finally {
        activeCalls -= 1
        if (activeCalls === 0) database = null
      }
    }

    const adapter: PlatformAdapter = {
      platform,
      account,
      runBackfill: (db) => withDatabase(db, (a) => a.runBackfill()),
      startListener: () => {
        try {
          pluginAdapter().startListener?.()
        } catch (err) {
          throw asSafeError(err)
        }
      },
      ...(hasIncremental
        ? { syncIncremental: (db: Database.Database, since: Date) => withDatabase(db, (a) => a.syncIncremental!(since)) }
        : {}),
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    }
    return adapter
  }
}
