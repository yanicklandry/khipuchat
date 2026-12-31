import { describe, it, expect, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { loadRegistry, type AccountRegistry } from '../src/account-registry'
import { detectHostCapabilities } from '../src/deployment'
import {
  PLATFORM_REQUIREMENTS,
  describeSkip,
  exitIfHostUnsupported,
  gatePlatform,
  hostMeets,
  hostRefusal,
  isConfigured,
  requirementFor,
} from '../src/platform-capabilities'
import type { Platform } from '../src/platforms/types'
import { PLATFORMS } from '../src/sync-all'

// The gate's default registry reads khipu.config.json from the cwd. Tests must
// never read the real one, so every load is redirected to a missing file.
vi.mock('../src/account-registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/account-registry')>()
  return {
    ...actual,
    loadRegistry: vi.fn((_configPath?: string, env?: NodeJS.ProcessEnv) =>
      actual.loadRegistry('/nonexistent/khipu.config.json', env),
    ),
  }
})

const ALL: readonly Platform[] = PLATFORMS
const LOCAL_MAC = detectHostCapabilities({}, 'darwin')
const LOCAL_LINUX = detectHostCapabilities({}, 'linux')
const SERVER_LINUX = detectHostCapabilities({ KHIPU_DEPLOYMENT: 'server' }, 'linux')
const SERVER_MAC = detectHostCapabilities({ KHIPU_DEPLOYMENT: 'server' }, 'darwin')

const FULL_ENV: NodeJS.ProcessEnv = {
  TELEGRAM_API_ID: '1',
  TELEGRAM_API_HASH: 'hash',
  TELEGRAM_PHONE_NUMBER: '+10000000000',
  DISCORD_TOKEN: 'token',
  SLACK_USER_TOKEN: 'token',
  EMAIL_IMAP_HOST: 'host',
  EMAIL_IMAP_USER: 'user',
  EMAIL_IMAP_PASS: 'pass',
  BEEPER_ACCESS_TOKEN: 'token',
}

function registryWith(accounts: Partial<Record<Platform, string[]>>): AccountRegistry {
  return {
    listAccounts: (platform) => accounts[platform] ?? [],
    credentialsFor: (_platform, name) => ({ name, fields: {} }),
  }
}

function runnable(env: NodeJS.ProcessEnv, host = LOCAL_MAC, registry?: AccountRegistry): Platform[] {
  return ALL.filter((platform) => gatePlatform(platform, { env, host, registry }).kind === 'run')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('requirementFor', () => {
  it('classifies every platform and nothing else', () => {
    expect(Object.keys(PLATFORM_REQUIREMENTS).sort()).toEqual([...ALL].sort())
  })

  it.each([
    ['imessage', 'macos'],
    ['whatsapp', 'local-session'],
    ['zalo', 'local-session'],
    ['facebook', 'local-session'],
    ['telegram', 'network'],
    ['discord', 'network'],
    ['slack', 'network'],
    ['email', 'network'],
  ] as const)('%s requires %s', (platform, requirement) => {
    expect(requirementFor(platform, {})).toBe(requirement)
  })

  it('makes Signal network-only with the signal-cli backend', () => {
    expect(requirementFor('signal', { SIGNAL_BACKEND: 'cli' })).toBe('network')
    expect(requirementFor('signal', { SIGNAL_BACKEND: 'CLI' })).toBe('network')
  })

  it('makes Signal need a desktop-local session with the Beeper backend', () => {
    expect(requirementFor('signal', {})).toBe('local-session')
    expect(requirementFor('signal', { SIGNAL_BACKEND: 'beeper' })).toBe('local-session')
  })

  it('reads the process environment by default', () => {
    vi.stubEnv('SIGNAL_BACKEND', 'cli')
    expect(requirementFor('signal')).toBe('network')
  })
})

describe('hostMeets', () => {
  it.each([
    ['local macOS', LOCAL_MAC, true, true],
    ['local Linux', LOCAL_LINUX, false, true],
    ['server Linux', SERVER_LINUX, false, false],
    ['server macOS', SERVER_MAC, false, false],
  ] as const)('%s', (_name, host, macos, localSession) => {
    expect(hostMeets('macos', host)).toBe(macos)
    expect(hostMeets('local-session', host)).toBe(localSession)
    expect(hostMeets('network', host)).toBe(true)
  })
})

describe('isConfigured', () => {
  const empty = registryWith({})

  it('is true by default only for iMessage, WhatsApp and Zalo', () => {
    expect(ALL.filter((p) => isConfigured(p, empty, {}))).toEqual(['imessage', 'whatsapp', 'zalo'])
  })

  it.each([
    ['telegram', 'TELEGRAM_API_ID'],
    ['telegram', 'TELEGRAM_API_HASH'],
    ['telegram', 'TELEGRAM_PHONE_NUMBER'],
    ['discord', 'DISCORD_TOKEN'],
    ['slack', 'SLACK_USER_TOKEN'],
    ['email', 'EMAIL_IMAP_HOST'],
    ['email', 'EMAIL_IMAP_USER'],
    ['email', 'EMAIL_IMAP_PASS'],
    ['signal', 'BEEPER_ACCESS_TOKEN'],
    ['facebook', 'BEEPER_ACCESS_TOKEN'],
  ] as const)('is true for %s when %s is set', (platform, name) => {
    expect(isConfigured(platform, empty, { [name]: 'x' })).toBe(true)
    expect(isConfigured(platform, empty, { [name]: '' })).toBe(false)
  })

  it('is true for a platform with registry accounts only', () => {
    expect(isConfigured('discord', registryWith({ discord: ['work'] }), {})).toBe(true)
  })

  it('never configures signal-cli Signal through a Beeper token', () => {
    const env = { SIGNAL_BACKEND: 'cli', BEEPER_ACCESS_TOKEN: 'token' }

    expect(isConfigured('signal', empty, env)).toBe(false)
    expect(isConfigured('signal', registryWith({ signal: ['default'] }), env)).toBe(true)
    expect(isConfigured('facebook', empty, env)).toBe(true)
  })

  it('defaults to the process environment and the loaded registry', () => {
    vi.stubEnv('DISCORD_TOKEN', 'token')
    expect(isConfigured('discord')).toBe(true)
    vi.stubEnv('DISCORD_TOKEN', '')
    expect(isConfigured('discord')).toBe(false)
  })
})

describe('gatePlatform on a local macOS host', () => {
  // The expected sets are what the daemon starts today.
  it('runs only the local platforms without credentials', () => {
    expect(runnable({})).toEqual(['imessage', 'whatsapp', 'zalo'])
  })

  it('runs every platform with full credentials', () => {
    expect(runnable(FULL_ENV)).toEqual([...ALL])
  })

  it('runs signal-cli Signal without a Beeper token', () => {
    expect(runnable({ SIGNAL_BACKEND: 'cli' })).toEqual(['imessage', 'whatsapp', 'signal', 'zalo'])
  })

  it('runs registry-configured platforms', () => {
    const registry = registryWith({ slack: ['work'], facebook: ['default'] })

    expect(runnable({}, LOCAL_MAC, registry)).toEqual(['imessage', 'slack', 'whatsapp', 'facebook', 'zalo'])
  })

  it('refuses no platform', () => {
    for (const env of [{}, FULL_ENV, { SIGNAL_BACKEND: 'cli' }]) {
      for (const platform of ALL) {
        expect(gatePlatform(platform, { env, host: LOCAL_MAC }).kind).not.toBe('unsupported')
        expect(hostRefusal(platform, { env, host: LOCAL_MAC })).toBeNull()
      }
    }
  })
})

describe('gatePlatform on a server Linux host', () => {
  const server = { ...FULL_ENV, KHIPU_DEPLOYMENT: 'server' }

  it('runs only network platforms', () => {
    expect(runnable(server, SERVER_LINUX)).toEqual(['telegram', 'discord', 'slack', 'email'])
  })

  it('also runs signal-cli Signal', () => {
    expect(runnable({ ...server, SIGNAL_BACKEND: 'cli' }, SERVER_LINUX)).toEqual([
      'telegram', 'discord', 'slack', 'email', 'signal',
    ])
  })

  it.each([
    ['imessage', 'macos'],
    ['whatsapp', 'local-session'],
    ['signal', 'local-session'],
    ['facebook', 'local-session'],
    ['zalo', 'local-session'],
  ] as const)('refuses %s naming the platform and %s', (platform, requirement) => {
    expect(gatePlatform(platform, { env: server, host: SERVER_LINUX })).toEqual({
      kind: 'unsupported', requirement, profile: 'server',
    })
    expect(hostRefusal(platform, { env: server, host: SERVER_LINUX })).toBe(
      `khipu sync ${platform}: ${platform} requires ${requirement}, which this host does not provide (deployment: server)`,
    )
  })

  it('reports the requirement before the missing configuration', () => {
    const decision = gatePlatform('facebook', { env: {}, host: SERVER_LINUX, registry: registryWith({}) })

    expect(decision.kind).toBe('unsupported')
  })

  it('does not load the registry for an unsupported platform', () => {
    vi.mocked(loadRegistry).mockClear()
    gatePlatform('imessage', { env: server, host: SERVER_LINUX })

    expect(loadRegistry).not.toHaveBeenCalled()
  })

  it('reports an unconfigured supported platform as not configured', () => {
    expect(gatePlatform('discord', { env: {}, host: SERVER_LINUX })).toEqual({ kind: 'not-configured' })
  })

  it('ignores configuration in the one-shot refusal', () => {
    expect(hostRefusal('discord', { env: {}, host: SERVER_LINUX })).toBeNull()
  })

  it('derives the host from the injected environment', () => {
    expect(gatePlatform('whatsapp', { env: server }).kind).toBe('unsupported')
    expect(hostRefusal('whatsapp', { env: server })).toContain('whatsapp requires local-session')
  })
})

describe('describeSkip', () => {
  it('names the platform, requirement, host and deployment', () => {
    const decision = gatePlatform('imessage', { env: {}, host: SERVER_LINUX })

    expect(describeSkip('imessage', decision, 'linux')).toBe(
      '[imessage] skipped: requires macos (host: linux, deployment: server)',
    )
  })

  it('keeps the existing text for a platform that is not configured', () => {
    expect(describeSkip('discord', { kind: 'not-configured' })).toBe(
      '[discord] skipped: not configured (missing credentials)',
    )
  })

  it('rejects a decision that is not a skip', () => {
    expect(() => describeSkip('discord', { kind: 'run' })).toThrow('discord is not skipped')
  })
})

describe('exitIfHostUnsupported', () => {
  function spies() {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    return { exit, error }
  }

  it('prints the refusal and exits 1 on an unsupported host', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'server')
    const { exit, error } = spies()

    exitIfHostUnsupported('whatsapp')

    expect(error).toHaveBeenCalledWith(
      'khipu sync whatsapp: whatsapp requires local-session, which this host does not provide (deployment: server)',
    )
    expect(exit).toHaveBeenCalledWith(1)
  })

  it('does nothing on a host that meets the requirement', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', '')
    const { exit, error } = spies()

    exitIfHostUnsupported('whatsapp')

    expect(error).not.toHaveBeenCalled()
    expect(exit).not.toHaveBeenCalled()
  })

  it('prints one line and exits 1 on an unknown deployment profile', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'cloud')
    const { exit, error } = spies()

    exitIfHostUnsupported('discord')

    expect(error).toHaveBeenCalledTimes(1)
    expect(error).toHaveBeenCalledWith('KHIPU_DEPLOYMENT "cloud" is not recognized; use "local" or "server"')
    expect(exit).toHaveBeenCalledWith(1)
  })
})

describe('gate module imports', () => {
  function runtimeImports(file: string): string[] {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8')
    return [...source.matchAll(/^(?:import|export)(?! type)[^'\n]*?from '([^']+)'/gm)].map((m) => m[1] as string)
  }

  it('pulls in no platform adapter or serial-sync module', () => {
    expect(runtimeImports('platform-capabilities.ts').sort()).toEqual([
      './account-registry',
      './deployment',
      './platforms/facebook/backend-select',
      './platforms/signal/backend-select',
      './platforms/types',
      './plugins/platform-registry',
    ])
    expect(runtimeImports('platforms/types.ts')).toEqual([])
  })

  it('keeps the plugin registry chain free of platform adapters and serial sync', () => {
    expect(runtimeImports('plugins/platform-registry.ts').sort()).toEqual(['../deployment', '../platforms/types', './loader', './run-dir-env'])
    expect(runtimeImports('plugins/run-dir-env.ts').sort()).toEqual(['dotenv', 'node:fs', 'node:path'])
    expect(runtimeImports('plugins/loader.ts').sort()).toEqual([
      '../platforms/types',
      './contract',
      './plugin-list-file',
      'node:fs',
      'node:module',
    ])
    expect(runtimeImports('plugins/plugin-list-file.ts').sort()).toEqual(['../db-path', 'node:fs', 'node:path'])
  })

  it('keeps the Signal backend selector free of runtime imports', () => {
    expect(runtimeImports('platforms/signal/backend-select.ts')).toEqual([])
  })

  it('keeps the Facebook backend selector free of runtime imports', () => {
    expect(runtimeImports('platforms/facebook/backend-select.ts')).toEqual([])
  })
})
