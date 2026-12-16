import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createRequire } from 'node:module'
import { initDb, upsertChat } from '../src/db'
import { pluginAdapterFactory } from '../src/plugins/adapter-wrapper'
import type { KhipuPlugin, PluginAdapterContext } from '../src/plugins/contract'
import type { PluginPlatform } from '../src/platforms/types'
import { fixturePath } from './helpers/plugin-run-dir'

const nodeRequire = createRequire(__filename)
const echoPlugin = nodeRequire(fixturePath('echo')) as KhipuPlugin
const echo = 'echo-test' as PluginPlatform

function count(db: Database.Database, sql: string, ...params: unknown[]): number {
  return (db.prepare(sql).get(...params) as { n: number }).n
}

function pluginWith(createAdapter: KhipuPlugin['createAdapter']): KhipuPlugin {
  return { apiVersion: 1, platform: 'stub-test', requirement: 'network', isConfigured: () => true, createAdapter }
}

describe('pluginAdapterFactory', () => {
  let db: Database.Database
  beforeEach(() => {
    db = initDb(':memory:')
  })
  afterEach(() => db.close())

  it('stores the echo chat and messages under the plugin platform and the account', async () => {
    const adapter = pluginAdapterFactory(echo, echoPlugin, {})('work', { name: 'work', fields: { label: 'Work' } })
    expect(adapter.platform).toBe('echo-test')
    expect(adapter.account).toBe('work')
    await adapter.runBackfill(db)

    const chat = db.prepare('SELECT id, platform, account, name, type, username, external_id FROM chats').get() as Record<string, unknown>
    expect(chat).toMatchObject({ platform: 'echo-test', account: 'work', name: 'Echo Work', type: 'user', username: 'echo', external_id: 'echo-chat' })
    const rows = db.prepare('SELECT external_id, platform, is_sender, reply_to_external_id FROM messages ORDER BY external_id').all()
    expect(rows).toEqual([
      { external_id: 'echo-1', platform: 'echo-test', is_sender: 0, reply_to_external_id: null },
      { external_id: 'echo-2', platform: 'echo-test', is_sender: 1, reply_to_external_id: null },
      { external_id: 'echo-3', platform: 'echo-test', is_sender: 0, reply_to_external_id: 'echo-2' },
    ])
    expect(count(db, 'SELECT COUNT(*) AS n FROM message_events WHERE platform = ?', 'echo-test')).toBe(3)
  })

  it('inserts no duplicates on a second run (incremental or backfill)', async () => {
    const adapter = pluginAdapterFactory(echo, echoPlugin, {})('default', { name: 'default', fields: {} })
    await adapter.runBackfill(db)
    await adapter.syncIncremental!(db, new Date(0))
    await adapter.runBackfill(db)
    expect(count(db, 'SELECT COUNT(*) AS n FROM messages')).toBe(3)
    expect(count(db, 'SELECT COUNT(*) AS n FROM chats')).toBe(1)
    expect(count(db, 'SELECT COUNT(*) AS n FROM message_events')).toBe(3)
  })

  it('passes the plugin default poll interval through, and drops an invalid one', () => {
    expect(pluginAdapterFactory(echo, echoPlugin, {})('a', { name: 'a', fields: {} }).pollIntervalMs).toBe(120_000)
    for (const bad of [0, -5, Number.NaN, '60000']) {
      const plugin = pluginWith(() => ({ runBackfill: async () => {}, pollIntervalMs: bad as number }))
      expect(pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} }).pollIntervalMs).toBeUndefined()
    }
  })

  it('gives the plugin the account, a copy of its credential fields and the env', () => {
    let seen: PluginAdapterContext | null = null
    const plugin = pluginWith((context) => {
      seen = context
      return { runBackfill: async () => {} }
    })
    const fields = { token: 'secret-value' }
    pluginAdapterFactory('stub-test' as PluginPlatform, plugin, { FOO: 'bar' })('acct', { name: 'acct', fields })
    expect(seen).not.toBeNull()
    expect(seen!.account).toBe('acct')
    expect(seen!.credentials).toEqual({ token: 'secret-value' })
    expect(seen!.credentials).not.toBe(fields)
    expect(seen!.env).toEqual({ FOO: 'bar' })
    expect(Object.isFrozen(seen!.archive)).toBe(true)
  })

  it('creates the plugin adapter once per internal adapter', async () => {
    let created = 0
    const plugin = pluginWith(() => {
      created += 1
      return { runBackfill: async () => {} }
    })
    const adapter = pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} })
    await adapter.runBackfill(db)
    await adapter.runBackfill(db)
    expect(created).toBe(1)
    expect(adapter.syncIncremental).toBeUndefined()
  })

  it('propagates errors thrown by the plugin during a sync', async () => {
    const failing = nodeRequire(fixturePath('fails-on-sync')) as KhipuPlugin
    const adapter = pluginAdapterFactory('fails-on-sync-test' as PluginPlatform, failing, {})('a', { name: 'a', fields: {} })
    await expect(adapter.runBackfill(db)).rejects.toThrow('fails-on-sync fixture: backfill failed')
    await expect(adapter.syncIncremental!(db, new Date())).rejects.toThrow('incremental sync failed')
  })

  it('defers a createAdapter failure to the sync calls instead of throwing from the factory', async () => {
    const plugin = pluginWith(() => {
      throw new Error('cannot create')
    })
    const adapter = pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} })
    await expect(adapter.runBackfill(db)).rejects.toThrow('cannot create')
    const notAnAdapter = pluginAdapterFactory('stub-test' as PluginPlatform, pluginWith(() => ({}) as never), {})('a', { name: 'a', fields: {} })
    await expect(notAnAdapter.runBackfill(db)).rejects.toThrow('did not return an adapter with runBackfill')
  })

  it('refuses a message into a chat of another platform or account', async () => {
    const telegramChat = upsertChat({ external_id: 't1', account: 'default', name: 'T', type: 'user', username: null, platform: 'telegram' })
    const plugin = pluginWith((context) => ({
      runBackfill: async () => {
        context.archive.insertMessage(telegramChat, {
          externalId: 'x', senderId: null, senderName: null, text: 'hijack', type: 'text', timestamp: 1, isSender: false,
        })
      },
    }))
    const adapter = pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} })
    await expect(adapter.runBackfill(db)).rejects.toThrow(/is not a stub-test chat of this account/)
    expect(count(db, 'SELECT COUNT(*) AS n FROM messages')).toBe(0)
  })

  it('accepts a chat of its own platform and account created earlier', async () => {
    const own = upsertChat({ external_id: 'c', account: 'a', name: 'C', type: 'group', username: null, platform: 'stub-test' as PluginPlatform })
    const plugin = pluginWith((context) => ({
      runBackfill: async () => {
        context.archive.insertMessage(own, { externalId: 'm', senderId: 's', senderName: 'S', text: 'hi', type: 'text', timestamp: 5, isSender: false })
      },
    }))
    await pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} }).runBackfill(db)
    expect(count(db, 'SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?', own)).toBe(1)
  })

  it('refuses archive use outside a sync call', async () => {
    let context: PluginAdapterContext | null = null
    const plugin = pluginWith((c) => {
      context = c
      return { runBackfill: async () => {} }
    })
    pluginAdapterFactory('stub-test' as PluginPlatform, plugin, {})('a', { name: 'a', fields: {} })
    expect(() => context!.archive.upsertChat({ externalId: 'x', name: 'x', type: 'user' })).toThrow('archive used outside a sync call')
  })
})
