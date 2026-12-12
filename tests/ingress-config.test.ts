import { describe, it, expect } from 'vitest'
import type { Router } from 'express'
import { formatIngressConfigError, loadIngressConfig, type IngressConfigError } from '../src/ingress/config'
import { INGRESS_CAPABILITY_LOCAL, type IngressConfig, type IngressModule } from '../src/ingress/types'

const MASTER = 'm'.repeat(32)
const PRESENCE = 'p'.repeat(32)
const NOTIFY = 'n'.repeat(40)

function ok(env: NodeJS.ProcessEnv, moduleIds: readonly string[] = []): IngressConfig {
  const result = loadIngressConfig(env, moduleIds)
  if (!result.ok) throw new Error(`expected ok, got ${JSON.stringify(result.error)}`)
  return result.config
}

function err(env: NodeJS.ProcessEnv, moduleIds: readonly string[] = []): IngressConfigError {
  const result = loadIngressConfig(env, moduleIds)
  if (result.ok) throw new Error('expected an error, got a config')
  return result.error
}

describe('loadIngressConfig defaults and settings', () => {
  it('listens on loopback 3334 with no proxy trust, module tokens, or signing key', () => {
    expect(ok({ INGRESS_TOKEN: MASTER })).toEqual({
      host: '127.0.0.1',
      port: 3334,
      trustProxy: false,
      tokens: { master: MASTER, perModule: new Map() },
      signingKey: null,
    })
  })

  it('treats empty host and port as unset', () => {
    const config = ok({ INGRESS_TOKEN: MASTER, INGRESS_HOST: '', INGRESS_PORT: '' })
    expect([config.host, config.port]).toEqual(['127.0.0.1', 3334])
  })

  it('takes the configured host and port', () => {
    const config = ok({ INGRESS_TOKEN: MASTER, INGRESS_HOST: '0.0.0.0', INGRESS_PORT: '8443' })
    expect([config.host, config.port]).toEqual(['0.0.0.0', 8443])
  })

  it.each([['1', 1], ['65535', 65535]])('accepts the port bound %s', (value, port) => {
    expect(ok({ INGRESS_TOKEN: MASTER, INGRESS_PORT: value }).port).toBe(port)
  })

  it.each(['1', 'true'])('trusts the proxy when INGRESS_TRUST_PROXY is %s', (value) => {
    expect(ok({ INGRESS_TOKEN: MASTER, INGRESS_TRUST_PROXY: value }).trustProxy).toBe(true)
  })

  it.each(['', '0', 'false', 'yes'])('does not trust the proxy when INGRESS_TRUST_PROXY is "%s"', (value) => {
    expect(ok({ INGRESS_TOKEN: MASTER, INGRESS_TRUST_PROXY: value }).trustProxy).toBe(false)
  })

  it('does not mutate the env', () => {
    const env = Object.freeze({ INGRESS_TOKEN: MASTER, INGRESS_TOKEN_PRESENCE: PRESENCE })
    expect(() => ok(env, ['presence'])).not.toThrow()
  })
})

describe('loadIngressConfig errors', () => {
  it.each([[{}], [{ INGRESS_TOKEN: '' }]])('reports token-missing for %j', (env) => {
    expect(err(env)).toEqual({ kind: 'token-missing' })
  })

  it('does not accept a module token in place of the master token', () => {
    expect(err({ INGRESS_TOKEN_PRESENCE: PRESENCE }, ['presence'])).toEqual({ kind: 'token-missing' })
  })

  it('rejects a master token shorter than 32 characters', () => {
    expect(err({ INGRESS_TOKEN: 'x'.repeat(31) })).toEqual({
      kind: 'token-too-short',
      name: 'INGRESS_TOKEN',
      minLength: 32,
    })
  })

  it('rejects a short module token, naming the uppercased setting with underscores', () => {
    const env = { INGRESS_TOKEN: MASTER, INGRESS_TOKEN_ACTION_RUNNER: 'short' }
    expect(err(env, ['action-runner'])).toEqual({
      kind: 'token-too-short',
      name: 'INGRESS_TOKEN_ACTION_RUNNER',
      minLength: 32,
    })
  })

  it.each(['0', '65536', 'abc', '80.5', '-1', '3334x', '0x50'])('rejects the port %s', (value) => {
    expect(err({ INGRESS_TOKEN: MASTER, INGRESS_PORT: value })).toEqual({ kind: 'invalid-port', value })
  })
})

describe('loadIngressConfig signing key', () => {
  it.each<[NodeJS.ProcessEnv]>([[{}], [{ INGRESS_SIGNING_KEY: '' }]])(
    'gives a null signing key for %j',
    (signing) => {
      expect(ok({ INGRESS_TOKEN: MASTER, ...signing }).signingKey).toBeNull()
    },
  )

  it('takes a signing key of at least 32 characters', () => {
    const key = 's'.repeat(32)
    expect(ok({ INGRESS_TOKEN: MASTER, INGRESS_SIGNING_KEY: key }).signingKey).toBe(key)
  })

  it('rejects a short signing key, naming the setting and not the key', () => {
    const error = err({ INGRESS_TOKEN: MASTER, INGRESS_SIGNING_KEY: 'secretvalue' })
    expect(error).toEqual({ kind: 'token-too-short', name: 'INGRESS_SIGNING_KEY', minLength: 32 })
    expect(formatIngressConfigError(error)).toContain('INGRESS_SIGNING_KEY')
    expect(formatIngressConfigError(error)).not.toContain('secretvalue')
  })
})

describe('loadIngressConfig per-module tokens', () => {
  it('reads tokens for registered module ids only, keyed by module id', () => {
    const env = {
      INGRESS_TOKEN: MASTER,
      INGRESS_TOKEN_PRESENCE: PRESENCE,
      INGRESS_TOKEN_NOTIFY: NOTIFY,
      INGRESS_TOKEN_ACTION_RUNNER: NOTIFY,
    }
    expect(ok(env, ['presence', 'action-runner']).tokens.perModule).toEqual(
      new Map([['presence', PRESENCE], ['action-runner', NOTIFY]]),
    )
  })

  it('ignores a short token of an unregistered module', () => {
    const env = { INGRESS_TOKEN: MASTER, INGRESS_TOKEN_NOTIFY: 'short' }
    expect(ok(env, ['presence']).tokens.perModule.size).toBe(0)
  })

  it('omits a registered module whose token is unset or empty', () => {
    const env = { INGRESS_TOKEN: MASTER, INGRESS_TOKEN_NOTIFY: '' }
    expect(ok(env, ['presence', 'notify']).tokens.perModule.size).toBe(0)
  })
})

describe('formatIngressConfigError', () => {
  it.each<[NodeJS.ProcessEnv, string]>([
    [{}, 'INGRESS_TOKEN'],
    [{ INGRESS_TOKEN: 'secretvalue' }, 'INGRESS_TOKEN'],
    [{ INGRESS_TOKEN: MASTER, INGRESS_TOKEN_NOTIFY: 'secretvalue' }, 'INGRESS_TOKEN_NOTIFY'],
    [{ INGRESS_TOKEN: MASTER, INGRESS_PORT: 'abc' }, 'INGRESS_PORT'],
  ])('names the invalid setting for %j without its token', (env, setting) => {
    const message = formatIngressConfigError(err(env, ['notify']))
    expect(message).toContain(setting)
    expect(message).not.toContain('secretvalue')
  })
})

describe('ingress contracts', () => {
  it('stores the verified capability under the documented locals key', () => {
    expect(INGRESS_CAPABILITY_LOCAL).toBe('ingressCapability')
  })

  it('accepts a module declaring every optional field (checked by the type check)', () => {
    const module: IngressModule = {
      id: 'notify',
      tokenHeader: 'x-notify-token',
      bodyLimitBytes: 1024,
      capabilityPaths: { prefix: '/a', methods: ['GET', 'POST'] },
      mount(_router: Router, ctx) {
        ctx.log.error(`${ctx.now().toISOString()} ${ctx.env['X']} ${ctx.db.name}`, new Error('x'))
      },
    }
    expect(module.id).toBe('notify')
  })
})
