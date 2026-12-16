import { stateDirFor } from '../src/platforms/facebook/direct/paths'
import { describe, it, expect } from 'vitest'
import { resolveFacebookFactory, selectedFacebookBackend } from '../src/platforms/facebook/backend'
import { createFacebookAdapter } from '../src/platforms/facebook/sync'
import { createFacebookDirectAdapter } from '../src/platforms/facebook/direct/sync'
import { isConfigured, gatePlatform } from '../src/platform-capabilities'
import { loadRegistry } from '../src/account-registry'

const noConfig = '/nonexistent/khipu.config.json'

describe('FACEBOOK_BACKEND selection', () => {
  it('defaults to beeper and selects direct case-insensitively', () => {
    expect(selectedFacebookBackend({})).toBe('beeper')
    expect(selectedFacebookBackend({ FACEBOOK_BACKEND: 'beeper' })).toBe('beeper')
    expect(selectedFacebookBackend({ FACEBOOK_BACKEND: ' Direct ' })).toBe('direct')
    expect(selectedFacebookBackend({ FACEBOOK_BACKEND: 'other' })).toBe('beeper')
    expect(resolveFacebookFactory({})).toBe(createFacebookAdapter)
    expect(resolveFacebookFactory({ FACEBOOK_BACKEND: 'direct' })).toBe(createFacebookDirectAdapter)
  })

  it('direct adapters still report the facebook platform', () => {
    const a = createFacebookDirectAdapter('default', { name: 'default', fields: { FB_DIRECT_STATE_DIR: '/tmp/none' } })
    expect(a.platform).toBe('facebook')
  })
})

describe('direct backend configuration', () => {
  it('synthesizes a default facebook account without a Beeper token', () => {
    const env = { FACEBOOK_BACKEND: 'direct', FB_DIRECT_STATE_DIR: '/srv/fb' }
    const registry = loadRegistry(noConfig, env)
    expect(registry.listAccounts('facebook')).toEqual(['default'])
    expect(registry.credentialsFor('facebook', 'default').fields).toEqual({})
    expect(isConfigured('facebook', registry, env)).toBe(true)
  })

  it('keeps the same state folder whether or not the Beeper token is still set', () => {
    const base = { FACEBOOK_BACKEND: 'direct', FB_DIRECT_STATE_DIR: '/base' }
    for (const env of [base, { ...base, BEEPER_ACCESS_TOKEN: 'tok' }]) {
      const registry = loadRegistry(noConfig, env)
      expect(stateDirFor('default', registry.credentialsFor('facebook', 'default').fields, env)).toBe('/base/default')
    }
  })

  it('keeps the beeper rule unchanged and ignores a Beeper token for direct', () => {
    expect(isConfigured('facebook', loadRegistry(noConfig, {}), {})).toBe(false)
    expect(loadRegistry(noConfig, {}).listAccounts('facebook')).toEqual([])
    const env = { BEEPER_ACCESS_TOKEN: 'tok' }
    expect(isConfigured('facebook', loadRegistry(noConfig, env), env)).toBe(true)
  })

  it('direct still needs a local session host', () => {
    const env = { FACEBOOK_BACKEND: 'direct' }
    const decision = gatePlatform('facebook', {
      env,
      host: { macos: false, localSession: false, profile: 'server' },
      registry: loadRegistry(noConfig, env),
    })
    expect(decision.kind).toBe('unsupported')
  })
})
