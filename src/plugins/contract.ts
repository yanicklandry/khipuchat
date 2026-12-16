// The khipuchat plugin contract: the only khipuchat file a plugin depends on.
// It imports nothing, so a plugin author can `import type` it by path or copy it.
// Changing any exported shape below requires a new PLUGIN_API_VERSION.
// See docs/PLUGINS.md.

/** The contract version this khipuchat writes against. */
export const PLUGIN_API_VERSION = 1

/** Every contract version this khipuchat loads. */
export const SUPPORTED_PLUGIN_API_VERSIONS: readonly number[] = [1]

/** What the host must provide: a Mac, a desktop session, or only the network. */
export type HostRequirement = 'macos' | 'local-session' | 'network'

/** Account fields from khipu.config.json, $VAR values already resolved. */
export type PluginCredentials = Readonly<Record<string, string>>

export interface PluginChat {
  readonly externalId: string
  readonly name: string
  readonly type: 'user' | 'group' | 'channel' | 'private'
  readonly username?: string | null
}

export interface PluginMessage {
  readonly externalId: string
  readonly senderId: string | null
  readonly senderName: string | null
  readonly text: string | null
  readonly type: 'text' | 'voice' | 'video' | 'image' | 'sticker' | 'reaction' | 'notice' | 'other'
  /** Unix seconds. */
  readonly timestamp: number
  readonly isSender: boolean
  readonly replyToExternalId?: string | null
}

export interface PluginInsertResult {
  readonly outcome: 'inserted' | 'updated' | 'unchanged'
}

/** Archive operations bound to the open database and to (platform, account). */
export interface PluginArchive {
  /** Creates or updates the chat; returns its archive id. */
  upsertChat(chat: PluginChat): number
  /** Idempotent per (externalId, chatId): a second insert of the same message is 'unchanged'. */
  insertMessage(chatId: number, message: PluginMessage): PluginInsertResult
}

export interface PluginAdapter {
  runBackfill(): Promise<void>
  startListener?(): void
  syncIncremental?(since: Date): Promise<void>
  /** Default daemon interval in ms; WATCH_INTERVAL_<PLATFORM>_MS still wins. */
  readonly pollIntervalMs?: number
}

export interface PluginAdapterContext {
  readonly account: string
  readonly credentials: PluginCredentials
  readonly archive: PluginArchive
  readonly env: NodeJS.ProcessEnv
}

export interface KhipuPlugin {
  readonly apiVersion: number
  /** Lowercase letters, digits, hyphens; starts with a letter. */
  readonly platform: string
  readonly requirement: HostRequirement
  isConfigured(env: NodeJS.ProcessEnv): boolean
  createAdapter(context: PluginAdapterContext): PluginAdapter
}
