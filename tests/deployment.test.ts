import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  DeploymentConfigError,
  detectHostCapabilities,
  logStartupWarnings,
  readDeploymentProfile,
  startupWarnings,
} from '../src/deployment'

const UNENCRYPTED = 'archive stored unencrypted (DB_KEY is not set)'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('readDeploymentProfile', () => {
  it('is local by default', () => {
    expect(readDeploymentProfile({})).toBe('local')
  })

  it('is local when the setting is empty', () => {
    expect(readDeploymentProfile({ KHIPU_DEPLOYMENT: '' })).toBe('local')
  })

  it('accepts local and server', () => {
    expect(readDeploymentProfile({ KHIPU_DEPLOYMENT: 'local' })).toBe('local')
    expect(readDeploymentProfile({ KHIPU_DEPLOYMENT: 'server' })).toBe('server')
  })

  it.each(['cloud', 'Server', 'server ', ' '])('rejects the unknown value %j', (value) => {
    const read = () => readDeploymentProfile({ KHIPU_DEPLOYMENT: value })

    expect(read).toThrow(DeploymentConfigError)
    expect(read).toThrow(`KHIPU_DEPLOYMENT "${value}" is not recognized; use "local" or "server"`)
  })

  it('reads the process environment by default', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'server')

    expect(readDeploymentProfile()).toBe('server')
  })
})

describe('detectHostCapabilities', () => {
  it.each([
    { setting: undefined, os: 'darwin', profile: 'local', macos: true, localSession: true },
    { setting: undefined, os: 'linux', profile: 'local', macos: false, localSession: true },
    { setting: 'server', os: 'darwin', profile: 'server', macos: true, localSession: false },
    { setting: 'server', os: 'linux', profile: 'server', macos: false, localSession: false },
  ] as const)(
    'derives capabilities for the $profile profile on $os',
    ({ setting, os, profile, macos, localSession }) => {
      expect(detectHostCapabilities({ KHIPU_DEPLOYMENT: setting }, os)).toEqual({
        profile,
        macos,
        localSession,
      })
    },
  )

  it('reads the process environment and OS by default', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'server')

    expect(detectHostCapabilities()).toEqual({
      profile: 'server',
      macos: process.platform === 'darwin',
      localSession: false,
    })
  })

  it('rejects an unknown profile', () => {
    expect(() => detectHostCapabilities({ KHIPU_DEPLOYMENT: 'cloud' }, 'linux')).toThrow(
      DeploymentConfigError,
    )
  })
})

const NO_ENV_FILE = (): string | null => null

describe('startupWarnings', () => {
  it('warns that the archive is unencrypted on a server without a database key', () => {
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'server' }, NO_ENV_FILE)).toEqual([UNENCRYPTED])
  })

  it('treats an empty database key as no key', () => {
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'server', DB_KEY: '' }, NO_ENV_FILE)).toEqual([UNENCRYPTED])
  })

  it('is silent on a server with a database key', () => {
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'server', DB_KEY: 'k3y' })).toEqual([])
  })

  it('is silent on a server with a database key file, in the env or in the project .env', () => {
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'server', DB_KEY_FILE: '/run/secrets/db_key' }, NO_ENV_FILE)).toEqual([])
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'server' }, () => 'DB_KEY_FILE=/run/secrets/db_key\n')).toEqual([])
  })

  it('is silent in a local deployment without a database key', () => {
    expect(startupWarnings({})).toEqual([])
    expect(startupWarnings({ KHIPU_DEPLOYMENT: 'local' })).toEqual([])
  })

  it('rejects an unknown profile', () => {
    expect(() => startupWarnings({ KHIPU_DEPLOYMENT: 'cloud' })).toThrow(DeploymentConfigError)
  })

  it('reads the process environment by default', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'server')
    vi.stubEnv('DB_KEY', '')

    expect(startupWarnings()).toEqual([UNENCRYPTED])
  })

  it('contains no secret values', () => {
    const env = {
      KHIPU_DEPLOYMENT: 'server',
      INGRESS_TOKEN: 'ingress-secret-value',
      WEB_PASS: 'web-secret-value',
      TELEGRAM_SESSION_STRING: 'session-secret-value',
    }

    expect(startupWarnings(env).join('\n')).not.toContain('secret-value')
  })
})

describe('logStartupWarnings', () => {
  it('logs each warning prefixed by the service name', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    logStartupWarnings('ingress', { KHIPU_DEPLOYMENT: 'server' })

    expect(warn.mock.calls).toEqual([[`[ingress] warning: ${UNENCRYPTED}`]])
  })

  it('logs nothing when there is nothing to warn about', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    logStartupWarnings('web', {})

    expect(warn).not.toHaveBeenCalled()
  })

  it('reads the process environment by default', () => {
    vi.stubEnv('KHIPU_DEPLOYMENT', 'server')
    vi.stubEnv('DB_KEY', '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    logStartupWarnings('sync')

    expect(warn.mock.calls).toEqual([[`[sync] warning: ${UNENCRYPTED}`]])
  })
})
