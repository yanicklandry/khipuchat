import Database from 'better-sqlite3-multiple-ciphers'
import { initDb, upsertChat, insertMessage, type Chat, type Message } from '../../db'
import { exitIfHostUnsupported } from '../../platform-capabilities'
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../db-path'
import { runSyncEntrypoint } from '../../sync-runner'
import { runCli } from '../../cli-exit'
import { loadProjectEnv } from '../../project-env'
import { MissingCredentialsError } from '../missing-credentials'
import { isIndexed } from '../../vec-db'
import { embedNewMessages, embedNewChats } from '../../index-embeddings'
import type { Platform, PlatformAdapter } from '../types'
import type { AccountCredentials } from '../../account-registry'
import { createDiscordClient, type DiscordClient, type DiscordChannel, type DiscordMessage } from './client'

export function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = (h * 16777619) >>> 0
  }
  return h === 0 ? 1 : h
}

export function mapChat(channel: DiscordChannel, account = 'default'): Chat {
  const isGroup = channel.type === 0 || channel.type === 3
  const name = channel.name ?? channel.recipients?.[0]?.username ?? channel.id
  return {
    external_id: channel.id,
    account,
    name,
    type: isGroup ? 'group' : 'private',
    username: null,
    platform: 'discord' as Platform,
  }
}

export function mapMessage(msg: DiscordMessage, chatId: number): Message {
  return {
    external_id: msg.id,
    chat_id: chatId,
    sender_id: msg.author.id,
    sender_name: msg.author.username,
    text: msg.content || null,
    type: msg.content ? 'text' : 'other',
    timestamp: Math.floor(Date.parse(msg.timestamp) / 1000),
    is_sender: 0,
    reply_to_external_id: msg.message_reference?.message_id ?? null,
    platform: 'discord' as Platform,
  }
}

const ALLOWED_TYPES = new Set([0, 1, 3])

export function dateToDiscordSnowflake(date: Date): string {
  return ((BigInt(date.getTime()) - 1420070400000n) << 22n).toString()
}

export async function runBackfillImpl(client: DiscordClient, account = 'default'): Promise<void> {
  const channels: DiscordChannel[] = []

  const dms = await client.getDirectMessageChannels()
  for (const ch of dms) {
    if (ALLOWED_TYPES.has(ch.type)) channels.push(ch)
  }

  const guilds = await client.getGuilds()
  for (const guild of guilds) {
    const guildChannels = await client.getGuildChannels(guild.id)
    for (const ch of guildChannels) {
      if (ALLOWED_TYPES.has(ch.type)) channels.push(ch)
    }
  }

  let totalMessages = 0
  for (const channel of channels) {
    const chatId = upsertChat(mapChat(channel, account))
    let before: string | undefined
    while (true) {
      const messages = await client.getMessages(channel.id, before)
      if (messages.length === 0) break
      for (const msg of messages) {
        insertMessage(mapMessage(msg, chatId))
      }
      totalMessages += messages.length
      if (messages.length < 100) break
      before = messages[messages.length - 1]!.id
    }
    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }
  console.log(`[discord] Sync complete: ${channels.length} channels, ${totalMessages} messages imported.`)
}

export async function runIncrementalImpl(client: DiscordClient, since: Date, account = 'default'): Promise<void> {
  const after = dateToDiscordSnowflake(since)
  const channels: DiscordChannel[] = []

  const dms = await client.getDirectMessageChannels()
  for (const ch of dms) {
    if (ALLOWED_TYPES.has(ch.type)) channels.push(ch)
  }

  const guilds = await client.getGuilds()
  for (const guild of guilds) {
    const guildChannels = await client.getGuildChannels(guild.id)
    for (const ch of guildChannels) {
      if (ALLOWED_TYPES.has(ch.type)) channels.push(ch)
    }
  }

  let totalMessages = 0
  for (const channel of channels) {
    const chatId = upsertChat(mapChat(channel, account))
    let afterCursor: string | undefined = after
    while (true) {
      const messages = await client.getMessages(channel.id, undefined, afterCursor)
      if (messages.length === 0) break
      for (const msg of messages) {
        insertMessage(mapMessage(msg, chatId))
      }
      totalMessages += messages.length
      if (messages.length < 100) break
      afterCursor = messages[messages.length - 1]!.id
    }
    if (isIndexed('messages')) await embedNewMessages([chatId])
    if (isIndexed('chats')) await embedNewChats([chatId])
  }
  console.log(`[discord] Incremental sync complete: ${channels.length} channels, ${totalMessages} messages imported.`)
}

function missingToken(): MissingCredentialsError {
  return new MissingCredentialsError('discord', ['DISCORD_TOKEN'], 'DISCORD_TOKEN is not set. Export it and re-run.')
}

export function createDiscordAdapter(account: string, credentials: AccountCredentials): PlatformAdapter {
  return {
    platform: 'discord' as Platform,
    account,
    async runBackfill(_db: Database.Database): Promise<void> {
      const token = credentials.fields['DISCORD_TOKEN'] ?? ''
      if (!token) throw missingToken()
      await runBackfillImpl(createDiscordClient(token), account)
    },
    async syncIncremental(_db: Database.Database, since: Date): Promise<void> {
      const token = credentials.fields['DISCORD_TOKEN'] ?? ''
      if (!token) throw missingToken()
      await runIncrementalImpl(createDiscordClient(token), since, account)
    },
    startListener(_db: Database.Database): void {},
  }
}

export const discordAdapter: PlatformAdapter = createDiscordAdapter('default', {
  name: 'default',
  fields: { DISCORD_TOKEN: process.env['DISCORD_TOKEN'] ?? '' },
})

async function main(): Promise<void> {
  // A hand-run sync loads no .env of its own; without it the credentials below stay empty.
  loadProjectEnv()
  exitIfHostUnsupported('discord')
  const db = initDb(resolveDbPathOrExit({ env: LAUNCH_ENV }))
  await runSyncEntrypoint('discord', createDiscordAdapter, db, process.argv)
}

if (require.main === module) {
  void runCli(main)
}
