import { describe, it, expect, afterEach, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { parseQueryFilters } from '../src/cli-filters'
import { initDb } from '../src/db'
import { listArchivePlatforms } from '../src/db-readonly'
import { pluginAdapterFactory } from '../src/plugins/adapter-wrapper'
import type { KhipuPlugin } from '../src/plugins/contract'
import type { PluginPlatform } from '../src/platforms/types'
import { createPluginRunDir, fixturePath, type PluginRunDir } from './helpers/plugin-run-dir'

const ROOT = path.join(__dirname, '..')
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const KHIPU = path.join(ROOT, 'src', 'khipu.ts')
const TEST_TIMEOUT_MS = 60_000
const nodeRequire = createRequire(__filename)

describe('parseQueryFilters --platform', () => {
  it('accepts a name from knownPlatforms and asks only for a name that is not built in', () => {
    const knownPlatforms = vi.fn(() => ['echo-test'])
    expect(parseQueryFilters(['--platform', 'telegram'], { knownPlatforms })).toMatchObject({ ok: true, filters: { platform: 'telegram' } })
    expect(knownPlatforms).not.toHaveBeenCalled()
    expect(parseQueryFilters(['--platform', 'echo-test'], { knownPlatforms })).toMatchObject({ ok: true, filters: { platform: 'echo-test' } })
    expect(knownPlatforms).toHaveBeenCalledTimes(1)
  })

  it('keeps the unknown platform error, listing the extra names after the built-ins', () => {
    expect(parseQueryFilters(['--platform', 'nope'])).toEqual({
      ok: false,
      error: 'Invalid platform "nope". Valid platforms: telegram, imessage, discord, slack, email, whatsapp, signal, facebook, zalo, linkedin',
    })
    expect(parseQueryFilters(['--platform', 'nope'], { knownPlatforms: () => ['echo-test', 'telegram'] })).toEqual({
      ok: false,
      error: 'Invalid platform "nope". Valid platforms: telegram, imessage, discord, slack, email, whatsapp, signal, facebook, zalo, linkedin, echo-test',
    })
  })
})

describe('khipu list and search with plugin platforms', () => {
  let r: PluginRunDir
  afterEach(() => r.cleanup())

  async function seedEcho(): Promise<void> {
    const db = initDb(r.dbPath)
    try {
      const plugin = nodeRequire(fixturePath('echo')) as KhipuPlugin
      await pluginAdapterFactory('echo-test' as PluginPlatform, plugin, {})('default', { name: 'default', fields: {} }).runBackfill(db)
      expect(listArchivePlatforms(db)).toEqual(['echo-test'])
    } finally {
      db.close()
    }
  }

  const khipu = (args: readonly string[]) =>
    spawnSync(process.execPath, [TSX, KHIPU, ...args], { cwd: r.dir, env: r.env, encoding: 'utf8', timeout: 30_000 })

  it('filters by a listed plugin, and still after the plugin is removed while its messages remain', { timeout: TEST_TIMEOUT_MS }, async () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    await seedEcho()

    const listed = khipu(['list', 'messages', '--platform', 'echo-test'])
    expect(listed.stderr).toBe('')
    expect(listed.status).toBe(0)
    expect(listed.stdout).toContain('echo hello from the plugin')

    r.writePluginList([])
    const removed = khipu(['list', 'messages', '--platform', 'echo-test'])
    expect(removed.status).toBe(0)
    expect(removed.stdout).toContain('echo reply marmalade')

    const search = khipu(['search', 'marmalade', '--platform', 'echo-test'])
    expect(search.status).toBe(0)
    expect(search.stdout).toContain('echo reply marmalade')
  })

  it('accepts a loaded plugin with nothing archived yet', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    initDb(r.dbPath).close()
    const result = khipu(['list', 'chats', '--platform', 'echo-test'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('No chats found.')
  })

  it('errors for a name that is neither built in, loaded nor archived', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    initDb(r.dbPath).close()
    const result = khipu(['list', 'messages', '--platform', 'nope'])
    expect(result.status).toBe(1)
    expect(result.stderr.trim()).toBe(
      'Invalid platform "nope". Valid platforms: telegram, imessage, discord, slack, email, whatsapp, signal, facebook, zalo, linkedin, echo-test',
    )
  })
})
