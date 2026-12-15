import { describe, it, expect, afterEach, vi } from 'vitest'
import { BUILTIN_PLATFORMS } from '../src/platforms/types'
import {
  createPlatformRegistry,
  getPlatformRegistry,
  registryFromReport,
  resetPlatformRegistryForTests,
  type PlatformRegistry,
} from '../src/plugins/platform-registry'
import { gatePlatform, hostRefusal, isConfigured, requirementFor } from '../src/platform-capabilities'
import { loadRegistry, type AccountRegistry } from '../src/account-registry'
import type { HostCapabilities } from '../src/deployment'
import type { PluginPlatform } from '../src/platforms/types'
import { createPluginRunDir, type FixtureName, type PluginRunDir } from './helpers/plugin-run-dir'

const LOCAL_MAC: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const LOCAL_LINUX: HostCapabilities = { profile: 'local', macos: false, localSession: true }
const NO_ACCOUNTS: AccountRegistry = { listAccounts: () => [], credentialsFor: () => { throw new Error('none') } }

const echo = 'echo-test' as PluginPlatform
const macosOnly = 'macos-only-test' as PluginPlatform

describe('platform registry', () => {
  let run: PluginRunDir
  afterEach(() => {
    run.cleanup()
    resetPlatformRegistryForTests()
    vi.unstubAllEnvs()
  })

  function registryOf(plugins: readonly FixtureName[], host: HostCapabilities = LOCAL_MAC): PlatformRegistry {
    run = createPluginRunDir({ plugins })
    return createPlatformRegistry({ env: run.env, cwd: run.dir, host })
  }

  it('keeps the built-in order and appends plugins in list order', () => {
    const registry = registryOf(['macos-only', 'throws-on-load', 'echo'])
    expect(registry.builtinPlatforms()).toEqual(BUILTIN_PLATFORMS)
    expect(registry.pluginPlatforms()).toEqual(['macos-only-test', 'echo-test'])
    expect(registry.allPlatforms()).toEqual([...BUILTIN_PLATFORMS, 'macos-only-test', 'echo-test'])
  })

  it('parses built-in and loaded plugin names, and nothing else', () => {
    const registry = registryOf(['echo', 'invalid-name'])
    expect(registry.parsePlatform('telegram')).toBe('telegram')
    expect(registry.parsePlatform('echo-test')).toBe('echo-test')
    expect(registry.parsePlatform('Bad_Name')).toBeNull()
    expect(registry.parsePlatform('nope')).toBeNull()
    expect(registry.isPluginPlatform('echo-test')).toBe(true)
    expect(registry.isPluginPlatform('telegram')).toBe(false)
    expect(() => registry.pluginFor('nope' as PluginPlatform)).toThrow('unknown platform "nope"')
    expect(registry.loadedPlugin('echo-test')?.folder).toMatch(/fixtures\/plugins\/echo$/)
  })

  it('has only the built-ins when nothing is listed', () => {
    const registry = registryOf([])
    expect(registry.allPlatforms()).toEqual(BUILTIN_PLATFORMS)
    expect(registry.pluginPlatforms()).toEqual([])
  })

  describe('gating plugin platforms', () => {
    it('runs echo when its env flag is set, and reports it not configured otherwise', () => {
      const platforms = registryOf(['echo'])
      expect(gatePlatform(echo, { env: { ECHO_TEST_CONFIGURED: '1' }, host: LOCAL_LINUX, registry: NO_ACCOUNTS, platforms })).toEqual({ kind: 'run' })
      expect(gatePlatform(echo, { env: {}, host: LOCAL_LINUX, registry: NO_ACCOUNTS, platforms })).toEqual({ kind: 'not-configured' })
    })

    it('reports a macOS plugin unsupported off macOS and runs it on a local Mac', () => {
      const platforms = registryOf(['macos-only'])
      expect(requirementFor(macosOnly, {}, platforms)).toBe('macos')
      expect(gatePlatform(macosOnly, { env: {}, host: LOCAL_LINUX, registry: NO_ACCOUNTS, platforms })).toEqual({
        kind: 'unsupported',
        requirement: 'macos',
        profile: 'local',
      })
      expect(gatePlatform(macosOnly, { env: {}, host: LOCAL_MAC, registry: NO_ACCOUNTS, platforms })).toEqual({ kind: 'run' })
      expect(hostRefusal(macosOnly, { env: {}, host: LOCAL_LINUX, platforms })).toMatch(/macos-only-test requires macos/)
    })

    it('counts a khipu.config.json account alone as configured', () => {
      const platforms = registryOf(['echo'])
      run.writePluginList([])
      const accounts = loadRegistry(run.configPath, {})
      expect(isConfigured(echo, accounts, {}, platforms)).toBe(false)
      const withConfig = createPluginRunDir({ config: { 'echo-test': [{ name: 'work' }] } })
      try {
        expect(isConfigured(echo, loadRegistry(withConfig.configPath, {}), {}, platforms)).toBe(true)
      } finally {
        withConfig.cleanup()
      }
    })

    it('treats a plugin whose isConfigured throws as not configured', () => {
      const platforms = registryFromReport({
        listPath: '/x',
        listPresent: true,
        ignoredByProfile: false,
        skipped: [],
        loaded: [
          {
            folder: '/p/throwing',
            platform: 'throwing' as PluginPlatform,
            plugin: {
              apiVersion: 1,
              platform: 'throwing',
              requirement: 'network',
              isConfigured: () => { throw new Error('boom') },
              createAdapter: () => ({ runBackfill: async () => {} }),
            },
          },
        ],
      })
      expect(isConfigured('throwing' as PluginPlatform, NO_ACCOUNTS, {}, platforms)).toBe(false)
    })

    it('throws "unknown platform" for a name that is neither built in nor loaded', () => {
      const platforms = registryOf([])
      expect(() => requirementFor('nope' as PluginPlatform, {}, platforms)).toThrow('unknown platform "nope"')
    })
  })

  describe('process registry', () => {
    it('is built once from process.env and the current folder, and reset for tests', () => {
      run = createPluginRunDir({ plugins: ['echo'] })
      vi.stubEnv('KHIPU_DB_PATH', run.dbPath)
      vi.stubEnv('KHIPU_DEPLOYMENT', 'local')
      vi.stubEnv('KHIPU_PLUGINS_CONFIG', run.pluginListPath)
      const first = getPlatformRegistry()
      expect(first.pluginPlatforms()).toEqual(['echo-test'])
      expect(getPlatformRegistry()).toBe(first)
      resetPlatformRegistryForTests()
      vi.stubEnv('KHIPU_DEPLOYMENT', 'server')
      expect(getPlatformRegistry().pluginPlatforms()).toEqual([])
      expect(getPlatformRegistry().report.ignoredByProfile).toBe(true)
    })

    it('loads nothing under an unknown deployment profile', () => {
      run = createPluginRunDir({ plugins: ['echo'] })
      vi.stubEnv('KHIPU_PLUGINS_CONFIG', run.pluginListPath)
      vi.stubEnv('KHIPU_DEPLOYMENT', 'cloud')
      expect(getPlatformRegistry().pluginPlatforms()).toEqual([])
    })
  })
})
