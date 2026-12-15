import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { createPluginRunDir, fixturePath, FIXTURE_NAMES, type PluginRunDir } from './helpers/plugin-run-dir'

const nodeRequire = createRequire(__filename)

describe('plugin fixtures', () => {
  let run: PluginRunDir | null = null
  afterEach(() => {
    run?.cleanup()
    run = null
  })

  it.each(FIXTURE_NAMES.filter((name) => name !== 'throws-on-load'))('%s loads as a module', (name) => {
    const plugin = nodeRequire(fixturePath(name)) as Record<string, unknown>
    expect(typeof plugin).toBe('object')
    expect(typeof plugin['platform']).toBe('string')
  })

  it('throws-on-load throws when loaded', () => {
    expect(() => nodeRequire(fixturePath('throws-on-load'))).toThrow(/failed at load time/)
  })

  it('builds a run directory with a plugin list, a config and a local env', () => {
    run = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'acct' }] } })
    const list = JSON.parse(fs.readFileSync(run.pluginListPath, 'utf8')) as { plugins: string[] }
    expect(list.plugins).toEqual([fixturePath('echo')])
    expect(fs.existsSync(run.configPath)).toBe(true)
    expect(run.env['KHIPU_DB_PATH']).toBe(run.dbPath)
    expect(run.env['KHIPU_DEPLOYMENT']).toBe('local')
  })

  it('writes no list file when no plugins are given', () => {
    run = createPluginRunDir()
    expect(fs.existsSync(run.pluginListPath)).toBe(false)
  })
})
