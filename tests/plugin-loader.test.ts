import { describe, it, expect, afterEach, vi } from 'vitest'
import * as path from 'node:path'
import { describeSkip, loadPlugins, logLoadReport, sanitizeForLog, type LoaderDeps } from '../src/plugins/loader'
import type { HostCapabilities } from '../src/deployment'
import { createPluginRunDir, fixturePath, type FixtureName, type PluginRunDir } from './helpers/plugin-run-dir'

const LOCAL: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const SERVER: HostCapabilities = { profile: 'server', macos: false, localSession: false }

describe('loadPlugins', () => {
  let run: PluginRunDir
  afterEach(() => run.cleanup())

  const deps = (extra: Partial<LoaderDeps> = {}): LoaderDeps => ({ env: run.env, cwd: run.dir, host: LOCAL, ...extra })
  const load = (plugins: readonly (FixtureName | { entry: unknown })[], extra: Partial<LoaderDeps> = {}) => {
    run = createPluginRunDir({ plugins })
    return loadPlugins(deps(extra))
  }

  it('loads nothing and reports no list when the file is absent', () => {
    run = createPluginRunDir()
    const report = loadPlugins(deps())
    expect(report).toEqual({ listPath: run.pluginListPath, listPresent: false, ignoredByProfile: false, loaded: [], skipped: [] })
  })

  it('loads the echo plugin', () => {
    const report = load(['echo'])
    expect(report.listPresent).toBe(true)
    expect(report.skipped).toEqual([])
    expect(report.loaded).toHaveLength(1)
    expect(report.loaded[0]).toMatchObject({ folder: fixturePath('echo'), platform: 'echo-test' })
    expect(report.loaded[0].plugin.requirement).toBe('network')
    expect(report.loaded[0].plugin.isConfigured({ ECHO_TEST_CONFIGURED: '1' })).toBe(true)
  })

  it('produces the expected skip reason for every broken fixture and keeps the valid ones', () => {
    const report = load([
      'echo',
      'bad-version',
      'missing-factory',
      'throws-on-load',
      'builtin-name',
      'echo-duplicate',
      'invalid-name',
      { entry: './does-not-exist' },
      'fails-on-sync',
      'macos-only',
    ])
    expect(report.loaded.map((p) => p.platform)).toEqual(['echo-test', 'fails-on-sync-test', 'macos-only-test'])
    expect(report.skipped.map((s) => [s.folder, s.reason])).toEqual([
      [fixturePath('bad-version'), { kind: 'unsupported-version', declared: 999, supported: [1] }],
      [fixturePath('missing-factory'), { kind: 'invalid-export', missing: ['createAdapter'] }],
      [fixturePath('throws-on-load'), { kind: 'load-error', detail: 'Error: throws-on-load fixture failed at load time' }],
      [fixturePath('builtin-name'), { kind: 'builtin-conflict', name: 'telegram' }],
      [fixturePath('echo-duplicate'), { kind: 'duplicate-name', name: 'echo-test', firstFolder: fixturePath('echo') }],
      [fixturePath('invalid-name'), { kind: 'invalid-name', name: 'Bad_Name' }],
      [path.join(run.dir, 'does-not-exist'), { kind: 'missing-folder' }],
    ])
  })

  it('keeps the first of two plugins with the same name, in list order', () => {
    const report = load(['echo-duplicate', 'echo'])
    expect(report.loaded.map((p) => p.folder)).toEqual([fixturePath('echo-duplicate')])
    expect(report.skipped[0].reason).toEqual({ kind: 'duplicate-name', name: 'echo-test', firstFolder: fixturePath('echo-duplicate') })
  })

  it('turns bad list entries into list-entry skips', () => {
    const report = load([{ entry: 7 }, 'echo'])
    expect(report.loaded).toHaveLength(1)
    expect(report.skipped).toEqual([{ folder: null, reason: { kind: 'list-entry', detail: expect.stringContaining('entry 0 is not a folder path') } }])
  })

  it('under the server profile requires nothing and marks the report ignored', () => {
    const requireModule = vi.fn()
    const report = load(['echo', 'throws-on-load'], { host: SERVER, requireModule })
    expect(requireModule).not.toHaveBeenCalled()
    expect(report).toMatchObject({ ignoredByProfile: true, listPresent: true, loaded: [], skipped: [] })
  })

  it('accepts a default export, and rejects an invalid requirement or a non-object', () => {
    const exportsByFolder: Record<string, unknown> = {
      '/p/default': { default: { apiVersion: 1, platform: 'dflt', requirement: 'network', isConfigured: () => true, createAdapter: () => ({}) } },
      '/p/bad-req': { apiVersion: 1, platform: 'badreq', requirement: 'cloud', isConfigured: () => true, createAdapter: () => ({}) },
      '/p/string': 'not a plugin',
      '/p/float': { apiVersion: 1.5, platform: 'flt', requirement: 'network', isConfigured: () => true, createAdapter: () => ({}) },
    }
    const report = load(Object.keys(exportsByFolder).map((entry) => ({ entry })), {
      requireModule: (folder) => exportsByFolder[folder],
      folderExists: () => true,
    })
    expect(report.loaded.map((p) => p.platform)).toEqual(['dflt'])
    expect(report.skipped.map((s) => s.reason)).toEqual([
      { kind: 'invalid-export', missing: ['requirement'] },
      { kind: 'invalid-export', missing: ['plugin object'] },
      { kind: 'invalid-export', missing: ['apiVersion'] },
    ])
  })

  it('reserves the "all" name used by `khipu sync all`', () => {
    const report = load([{ entry: '/p/all' }], {
      requireModule: () => ({ apiVersion: 1, platform: 'all', requirement: 'network', isConfigured: () => true, createAdapter: () => ({}) }),
      folderExists: () => true,
    })
    expect(report.skipped[0].reason).toEqual({ kind: 'builtin-conflict', name: 'all' })
  })

  it('turns an export whose getters throw into a load error', () => {
    const hostile = Object.defineProperty({}, 'apiVersion', { get: () => { throw new Error('getter\nboom') } })
    const report = load([{ entry: '/p/hostile' }], { requireModule: () => hostile, folderExists: () => true })
    expect(report.skipped[0].reason).toEqual({ kind: 'load-error', detail: 'Error: getter boom' })
  })

  it('freezes the loaded plugin so a later rename of the export has no effect', () => {
    const exported = { apiVersion: 1, platform: 'stable', requirement: 'network', isConfigured: () => true, createAdapter: () => ({}) }
    const report = load([{ entry: '/p/stable' }], { requireModule: () => exported, folderExists: () => true })
    exported.platform = 'telegram'
    expect(report.loaded[0].plugin.platform).toBe('stable')
    expect(Object.isFrozen(report.loaded[0].plugin)).toBe(true)
  })
})

describe('describeSkip and logLoadReport', () => {
  it('names the folder and the reason for each kind', () => {
    expect(describeSkip({ folder: '/x', reason: { kind: 'missing-folder' } })).toBe('/x: folder not found')
    expect(describeSkip({ folder: '/x', reason: { kind: 'invalid-export', missing: ['platform', 'createAdapter'] } })).toBe(
      '/x: does not export a valid plugin (missing or invalid: platform, createAdapter)',
    )
    expect(describeSkip({ folder: '/x', reason: { kind: 'unsupported-version', declared: 999, supported: [1] } })).toBe(
      '/x: plugin contract version 999 is not supported (supported: 1)',
    )
    expect(describeSkip({ folder: '/x', reason: { kind: 'invalid-name', name: 'Bad_Name' } })).toContain(
      '"Bad_Name" is invalid (use lowercase letters, digits and hyphens, starting with a letter)',
    )
    expect(describeSkip({ folder: '/x', reason: { kind: 'builtin-conflict', name: 'telegram' } })).toContain('"telegram" is a built-in platform')
    expect(describeSkip({ folder: '/b', reason: { kind: 'duplicate-name', name: 'echo-test', firstFolder: '/a' } })).toBe(
      '/b: platform name "echo-test" is already used by /a',
    )
    expect(describeSkip({ folder: null, reason: { kind: 'list-entry', detail: 'f: entry 0 is not a folder path' } })).toBe(
      'f: entry 0 is not a folder path',
    )
  })

  it('keeps a hostile name on one bounded line', () => {
    const name = `evil\n[telegram/default] error: forged${'x'.repeat(500)}`
    const line = describeSkip({ folder: '/x', reason: { kind: 'invalid-name', name } })
    expect(line).not.toMatch(/[\n\r]/)
    expect(line.length).toBeLessThan(250)
    expect(sanitizeForLog('a b\u0007c')).toBe('a b c')
  })

  it('logs nothing without a list, loaded and skipped lines otherwise', () => {
    const lines: string[] = []
    logLoadReport({ listPath: '/r/khipu.plugins.json', listPresent: false, ignoredByProfile: false, loaded: [], skipped: [] }, (l) => lines.push(l))
    expect(lines).toEqual([])
    logLoadReport(
      {
        listPath: '/r/khipu.plugins.json',
        listPresent: true,
        ignoredByProfile: false,
        loaded: [{ folder: '/p/echo', platform: 'echo-test' as never, plugin: {} as never }],
        skipped: [{ folder: '/p/bad', reason: { kind: 'missing-folder' } }],
      },
      (l) => lines.push(l),
    )
    expect(lines).toEqual(['[plugins] loaded echo-test from /p/echo', '[plugins] skipped: /p/bad: folder not found'])
  })

  it('logs the server-profile line once, only when a list exists', () => {
    const lines: string[] = []
    const base = { listPath: '/r/khipu.plugins.json', ignoredByProfile: true, loaded: [], skipped: [] }
    logLoadReport({ ...base, listPresent: false }, (l) => lines.push(l))
    expect(lines).toEqual([])
    logLoadReport({ ...base, listPresent: true }, (l) => lines.push(l))
    expect(lines).toEqual(['[plugins] plugins are ignored in the server deployment (/r/khipu.plugins.json)'])
  })
})
