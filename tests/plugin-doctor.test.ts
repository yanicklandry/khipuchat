import { describe, it, expect, afterEach } from 'vitest'
import { pluginFindings, withPluginDefaultAccounts } from '../src/doctor/plugin-checks'
import { checkCredentials } from '../src/doctor/environment-checks'
import { checkFreshness, listConfiguredAccounts, type ArchiveAccount } from '../src/doctor/archive-checks'
import type { Platform } from '../src/platforms/types'
import { runDoctor, type ArchiveChecks, type DoctorDeps } from '../src/doctor'
import { createPlatformRegistry, createPlatformRegistryForEnv, registryFromReport } from '../src/plugins/platform-registry'
import type { LoadReport } from '../src/plugins/loader'
import type { HostCapabilities } from '../src/deployment'
import { createPluginRunDir, fixturePath, type PluginRunDir } from './helpers/plugin-run-dir'

const LOCAL: HostCapabilities = { profile: 'local', macos: true, localSession: true }
const SERVER: HostCapabilities = { profile: 'server', macos: false, localSession: false }

let r: PluginRunDir
afterEach(() => r?.cleanup())

function reportOf(plugins: NonNullable<Parameters<typeof createPluginRunDir>[0]>['plugins'], host: HostCapabilities = LOCAL): LoadReport {
  r = createPluginRunDir({ plugins })
  return createPlatformRegistry({ env: r.env, cwd: r.dir, host }).report
}

describe('pluginFindings', () => {
  it('is one info line when no plugin list exists', () => {
    expect(pluginFindings(reportOf(null))).toEqual([{ status: 'info', check: 'plugins', message: 'no plugins configured' }])
  })

  it('says once that the server deployment ignores a present list', () => {
    const report = reportOf(['echo'], SERVER)
    expect(pluginFindings(report)).toEqual([
      { status: 'info', check: 'plugins', message: `plugins are ignored in the server deployment (${r.pluginListPath})` },
    ])
  })

  it('is one info line for an empty list', () => {
    const report = reportOf([])
    expect(pluginFindings(report)).toEqual([{ status: 'info', check: 'plugins', message: `${r.pluginListPath} lists no plugin` }])
  })

  it('gives an ok finding per loaded plugin and a warning with a fix per skipped entry', () => {
    const findings = pluginFindings(reportOf(['echo', 'bad-version', { entry: 5 }]))
    expect(findings).toEqual([
      {
        status: 'ok',
        check: 'plugins',
        subject: 'echo-test',
        message: `loaded from ${fixturePath('echo')} (contract version 1)`,
      },
      {
        status: 'warn',
        check: 'plugins',
        message: `skipped: ${fixturePath('bad-version')}: plugin contract version 999 is not supported (supported: 1)`,
        fix: 'fix the plugin or remove it from khipu.plugins.json',
      },
      {
        status: 'warn',
        check: 'plugins',
        message: expect.stringContaining('entry 2 is not a folder path'),
        fix: 'fix the plugin or remove it from khipu.plugins.json',
      },
    ])
    expect(findings.some((f) => f.status === 'error')).toBe(false)
  })
})

describe('doctor checks with plugin platforms', () => {
  it('accepts a loaded plugin name as a khipu.config.json key', () => {
    const configText = JSON.stringify({ 'echo-test': [{ name: 'a', token: '$ECHO_TOKEN' }], otherchat: [{ name: 'b' }] })
    const findings = checkCredentials({ configText, configReadError: null, env: { ECHO_TOKEN: 'set' }, pluginPlatforms: ['echo-test'] })
    expect(findings).toEqual([
      {
        status: 'warn',
        check: 'credentials',
        subject: 'otherchat',
        message: '"otherchat" in khipu.config.json is not a known platform, so its accounts never sync',
        fix: 'use one of: telegram, discord, slack, email, imessage, whatsapp, zalo, facebook, signal, echo-test',
      },
    ])
    const withoutPlugins = checkCredentials({ configText, configReadError: null, env: { ECHO_TOKEN: 'set' } })
    expect(withoutPlugins.map((f) => f.subject)).toEqual(['echo-test', 'otherchat'])
  })

  it('checks freshness of plugin accounts from khipu.config.json', () => {
    r = createPluginRunDir({ plugins: ['echo'], config: { 'echo-test': [{ name: 'a' }], telegram: [{ name: 't' }] } })
    const platforms = createPlatformRegistry({ env: r.env, cwd: r.dir, host: LOCAL })
    const accounts = listConfiguredAccounts(r.configPath, {}, platforms.allPlatforms())
    expect(accounts).toEqual([
      { platform: 'telegram', account: 't' },
      { platform: 'echo-test', account: 'a' },
    ])
    const findings = checkFreshness({
      accounts,
      reader: { recordedSyncAt: () => null, newestMessageAt: () => null },
      now: new Date(),
      staleMs: 3_600_000,
      hostRefusal: () => null,
      logStatus: () => undefined,
    })
    expect(findings.map((f) => f.subject)).toEqual(['telegram/t', 'echo-test/a'])
  })
})

describe('runDoctor with plugins', () => {
  function deps(overrides: Partial<DoctorDeps>): DoctorDeps {
    const archive: ArchiveChecks = {
      listConfiguredAccounts,
      checkFreshness,
      checkQuarantine: () => [],
      openArchive: () => ({ kind: 'open', reader: { recordedSyncAt: () => null, newestMessageAt: () => null, close: () => {} } }) as never,
    }
    return {
      platform: 'linux',
      nodeVersion: '24.15.0',
      execPath: '/usr/bin/node',
      uid: 1000,
      projectRoot: r.dir,
      homeDir: r.dir,
      cwd: r.dir,
      env: r.env,
      launchEnv: r.env,
      now: () => new Date(),
      readFile: () => null,
      fileSize: () => null,
      readTail: () => null,
      exists: () => false,
      run: () => { throw new Error('no command expected') },
      loadArchiveChecks: async () => archive,
      loadPlatforms: (env) => createPlatformRegistryForEnv(env, r.dir),
      ...overrides,
    }
  }

  async function doctor(d: DoctorDeps): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = []
    const code = await runDoctor([], d, { out: (line) => lines.push(line), err: (line) => lines.push(line) })
    return { code, lines }
  }

  it('lists the plugin section, warns for a skipped plugin, and does not fail because of it', async () => {
    r = createPluginRunDir({ plugins: ['echo', 'throws-on-load'], config: { 'echo-test': [{ name: 'a' }] } })
    const { code, lines } = await doctor(deps({}))
    const text = lines.join('\n')
    expect(text).toMatch(/ok +plugins echo-test: loaded from .*fixtures\/plugins\/echo \(contract version 1\)/)
    expect(text).toMatch(/warn +plugins: skipped: .*throws-on-load: failed to load/)
    expect(text).not.toContain('not a known platform')
    expect(text).toMatch(/freshness echo-test\/a/)
    expect(code).toBe(0)
  })

  it('prints a single "no plugins configured" line without a list', async () => {
    r = createPluginRunDir({ config: { telegram: [{ name: 't' }] } })
    const { lines } = await doctor(deps({}))
    expect(lines.filter((line) => /^ +\w+ +plugins\b/.test(line))).toEqual([expect.stringMatching(/^ +info +plugins: no plugins configured$/)])
  })

  it('reports a loader that throws as a check failure and keeps running the other checks', async () => {
    r = createPluginRunDir()
    const { lines } = await doctor(deps({ loadPlatforms: () => { throw new Error('boom') } }))
    const text = lines.join('\n')
    expect(text).toMatch(/error +plugins: check failed: boom/)
    expect(text).toMatch(/credentials/)
  })

})

describe('withPluginDefaultAccounts', () => {
  const plugin = (platform: string, isConfigured: () => boolean) => ({
    folder: `/p/${platform}`,
    platform: platform as never,
    plugin: { apiVersion: 1, platform, requirement: 'network' as const, isConfigured, createAdapter: () => ({ runBackfill: async () => {} }) },
  })
  const registry = registryFromReport({
    listPath: '/x',
    listPresent: true,
    ignoredByProfile: false,
    loaded: [
      plugin('yes-test', () => true),
      plugin('no-test', () => false),
      plugin('throws-test', () => { throw new Error('boom') }),
      plugin('listed-test', () => true),
    ],
    skipped: [],
  })

  it('adds `default` only for a configured plugin with no listed account', () => {
    const listed: ArchiveAccount[] = [{ platform: 'telegram', account: 't' }, { platform: 'listed-test' as Platform, account: 'work' }]
    expect(withPluginDefaultAccounts(listed, registry, {})).toEqual([
      { platform: 'telegram', account: 't' },
      { platform: 'listed-test', account: 'work' },
      { platform: 'yes-test', account: 'default' },
    ])
  })
})
