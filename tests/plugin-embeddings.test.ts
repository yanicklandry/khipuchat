// A one-shot plugin sync embeds what the plugin stored, as built-in adapters do.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { createRequire } from 'node:module'

vi.mock('../src/embeddings', () => {
  const vec = () => new Float32Array(384).fill(0.1)
  return {
    embed: vi.fn(async (texts: string[]) => texts.map(vec)),
    embedOne: vi.fn(async () => vec()),
    EmbeddingsClosedError: class extends Error {},
  }
})

import { initDb } from '../src/db'
import { embed } from '../src/embeddings'
import { upsertEmbeddingMeta } from '../src/vec-db'
import { pluginAdapterFactory } from '../src/plugins/adapter-wrapper'
import { syncPluginPlatform } from '../src/plugins/sync-entry'
import type { AccountRegistry } from '../src/account-registry'
import type { KhipuPlugin } from '../src/plugins/contract'
import type { PluginPlatform } from '../src/platforms/types'
import { fixturePath } from './helpers/plugin-run-dir'

const echoPlugin = createRequire(__filename)(fixturePath('echo')) as KhipuPlugin
const echo = 'echo-test' as PluginPlatform
const noAccounts = { listAccounts: () => [] } as unknown as AccountRegistry

describe('syncPluginPlatform embeddings', () => {
  let db: Database.Database
  const vectors = (table: string) => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get() as number
  const sync = (plugin: KhipuPlugin) =>
    syncPluginPlatform(echo, pluginAdapterFactory(echo, plugin, {}), db, [], noAccounts)

  beforeEach(() => {
    db = initDb(':memory:')
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.mocked(embed).mockClear()
    db.close()
  })

  it('embeds the new messages and chats of an archive that is already indexed', async () => {
    upsertEmbeddingMeta('messages', 1)
    upsertEmbeddingMeta('chats', 1)
    await sync(echoPlugin)
    expect(vectors('vec_messages')).toBe(3)
    expect(vectors('vec_chats')).toBe(1)
  })

  it('leaves a never indexed archive alone', async () => {
    await sync(echoPlugin)
    expect(embed).not.toHaveBeenCalled()
    expect(vectors('vec_messages')).toBe(0)
  })

  it('embeds what was stored before a failing sync, and still reports the failure', async () => {
    upsertEmbeddingMeta('messages', 1)
    const failing: KhipuPlugin = {
      ...echoPlugin,
      createAdapter: (context) => {
        const real = echoPlugin.createAdapter(context)
        return {
          runBackfill: async () => {
            await real.runBackfill()
            throw new Error('boom')
          },
        }
      },
    }
    await expect(sync(failing)).rejects.toThrow('boom')
    expect(vectors('vec_messages')).toBe(3)
  })
})
