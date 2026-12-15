import { describe, it, expect, afterEach } from 'vitest'
import { initDb, setPlatformLastSyncedAt } from '../src/db'
import { runSyncStatus, formatFreshness } from '../src/khipu-sync-status'
import { pluginAdapterFactory } from '../src/plugins/adapter-wrapper'
import type { KhipuPlugin } from '../src/plugins/contract'
import type { PluginPlatform } from '../src/platforms/types'
import { createRequire } from 'node:module'
import { createPluginRunDir, fixturePath, type PluginRunDir } from './helpers/plugin-run-dir'

const nodeRequire = createRequire(__filename)
const echo = 'echo-test' as PluginPlatform
const SYNCED_AT = 1_700_000_500

async function seed(r: PluginRunDir, account: string, recordSync: boolean): Promise<void> {
  const db = initDb(r.dbPath)
  try {
    const plugin = nodeRequire(fixturePath('echo')) as KhipuPlugin
    await pluginAdapterFactory(echo, plugin, {})(account, { name: account, fields: {} }).runBackfill(db)
    if (recordSync) setPlatformLastSyncedAt(echo, account, SYNCED_AT)
  } finally {
    db.close()
  }
}

function status(r: PluginRunDir, env: NodeJS.ProcessEnv = {}) {
  let out = ''
  let err = ''
  const code = runSyncStatus({
    cwd: r.dir,
    dbPath: r.dbPath,
    env: { ...r.env, ...env },
    out: (text) => { out += text },
    err: (text) => { err += text },
  })
  return { code, out, err }
}

describe('khipu sync (status) with plugin platforms', () => {
  let r: PluginRunDir
  afterEach(() => r.cleanup())

  it('lists a configured plugin account with its last sync time', async () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'work' }] } })
    await seed(r, 'work', true)
    const result = status(r)
    expect(result.code).toBe(0)
    expect(result.out).toContain(`echo-test:\n  work: ${formatFreshness({ kind: 'recorded', at: SYNCED_AT })}`)
  })

  it('lists the default account of a configured plugin without config accounts, after the built-ins', async () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { telegram: [{ name: 'me', apiId: '1' }] } })
    await seed(r, 'default', false)
    const result = status(r, { ECHO_TEST_CONFIGURED: '1' })
    expect(result.code).toBe(0)
    const lines = result.out.split('\n')
    expect(lines.indexOf('telegram:')).toBeLessThan(lines.indexOf('echo-test:'))
    expect(result.out).toContain(`echo-test:\n  default: ${formatFreshness({ kind: 'newest_message', at: 1_700_000_120 })}`)
  })

  it('shows never for a configured plugin account that never synced', () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'fresh' }] } })
    initDb(r.dbPath).close()
    expect(status(r).out).toContain('echo-test:\n  fresh: never')
  })

  it('omits an unconfigured plugin and reports skipped plugins on stderr', () => {
    r = createPluginRunDir({ plugins: ['echo', 'bad-version'], config: { telegram: [{ name: 'me', apiId: '1' }] } })
    initDb(r.dbPath).close()
    const result = status(r)
    expect(result.code).toBe(0)
    expect(result.out).not.toContain('echo-test')
    expect(result.err).toContain('[plugins] skipped: ')
    expect(result.err).toContain('plugin contract version 999 is not supported (supported: 1)')
  })
})
