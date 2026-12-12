import { createHmac } from 'node:crypto'
import { describe, it, expect } from 'vitest'
import {
  CAPABILITY_KEY_LABEL,
  SIGNING_KEY_MIN_LENGTH,
  capabilityFromLocals,
  readSigningKey,
  redactCapabilityPath,
  signCapability,
  verifyCapability,
  type CapabilityPathSpec,
  type VerifiedCapability,
} from '../src/ingress/capability'
import type { ModuleAuthInfo } from '../src/ingress/types'

const KEY = '0123456789abcdef0123456789abcdef'
const PAYLOAD = 'AbCdEfGhIjKlMnOp_-012345'
const EXP = 1893456000
const NOW = EXP - 600
// Computed independently of the helper for KEY, module 'notify', PAYLOAD and EXP.
const MODULE_KEY_HEX = 'c4f572fd1ecd4e508ec4044708dfa5267ee98e46910524a18852b9b4eaa7fae5'
const SIGNATURE = 'ij4GXjlTg5Va6aYv5uia9YwI-U4srx1kPigY9fJA7Os'

const sign = (over: Partial<Parameters<typeof signCapability>[0]> = {}): string =>
  signCapability({ signingKey: KEY, moduleId: 'notify', payload: PAYLOAD, expiresAt: EXP, ...over })

const verify = (token: string, over: Partial<Parameters<typeof verifyCapability>[0]> = {}) =>
  verifyCapability({ signingKey: KEY, moduleId: 'notify', token, nowS: NOW, ...over })

/** Changes the first character, so the decoded value always differs. */
const flipFirst = (part: string): string => (part.startsWith('A') ? 'B' : 'A') + part.slice(1)

describe('signCapability and verifyCapability', () => {
  it('verifies a signed token for its module and returns what was signed', () => {
    expect(verify(sign())).toEqual({
      ok: true,
      capability: { moduleId: 'notify', payload: PAYLOAD, expiresAt: EXP },
    })
  })

  it('derives the module key from the signing key and the versioned module label', () => {
    expect(CAPABILITY_KEY_LABEL).toBe('khipu-ingress-capability:v1:')
    const moduleKey = createHmac('sha256', KEY).update('khipu-ingress-capability:v1:notify').digest()
    expect(moduleKey.toString('hex')).toBe(MODULE_KEY_HEX)
    expect(createHmac('sha256', moduleKey).update(`${PAYLOAD}.${EXP}`).digest('base64url')).toBe(SIGNATURE)
    expect(sign()).toBe(`${PAYLOAD}.${EXP}.${SIGNATURE}`)
  })

  it.each([16, 64])('accepts a payload of %i characters', (length) => {
    expect(verify(sign({ payload: 'a'.repeat(length) })).ok).toBe(true)
  })

  it('is invalid for another module', () => {
    expect(verify(sign(), { moduleId: 'presence' })).toEqual({ ok: false, reason: 'invalid' })
  })

  it('is invalid under a wrong key', () => {
    expect(verify(sign(), { signingKey: 'f'.repeat(32) })).toEqual({ ok: false, reason: 'invalid' })
  })

  it.each([
    ['payload', `${flipFirst(PAYLOAD)}.${EXP}.${SIGNATURE}`],
    ['expiry', `${PAYLOAD}.${EXP + 1}.${SIGNATURE}`],
    ['signature', `${PAYLOAD}.${EXP}.${flipFirst(SIGNATURE)}`],
  ])('is invalid when the %s is tampered with', (_part, token) => {
    expect(verify(token)).toEqual({ ok: false, reason: 'invalid' })
  })

  it.each([EXP, EXP + 1])('is expired when the time is %i, not before the expiry', (nowS) => {
    expect(verify(sign(), { nowS })).toEqual({ ok: false, reason: 'expired' })
  })

  it('is still valid one second before the expiry', () => {
    expect(verify(sign(), { nowS: EXP - 1 }).ok).toBe(true)
  })

  it('treats an unusable clock as expired', () => {
    expect(verify(sign(), { nowS: Number.NaN })).toEqual({ ok: false, reason: 'expired' })
  })

  it('checks the signature before the expiry', () => {
    const forged = `${PAYLOAD}.${EXP}.${flipFirst(SIGNATURE)}`
    expect(verify(forged, { nowS: EXP + 1 })).toEqual({ ok: false, reason: 'invalid' })
  })

  it.each<[string, string]>([
    ['empty', ''],
    ['two parts', `${PAYLOAD}.${EXP}`],
    ['four parts', `${PAYLOAD}.${EXP}.${SIGNATURE}.x`],
    ['short payload', `${'a'.repeat(15)}.${EXP}.${SIGNATURE}`],
    ['long payload', `${'a'.repeat(65)}.${EXP}.${SIGNATURE}`],
    ['bad payload character', `${'a'.repeat(15)}+.${EXP}.${SIGNATURE}`],
    ['empty expiry', `${PAYLOAD}..${SIGNATURE}`],
    ['leading-zero expiry', `${PAYLOAD}.0${EXP}.${SIGNATURE}`],
    ['signed expiry', `${PAYLOAD}.+${EXP}.${SIGNATURE}`],
    ['exponent expiry', `${PAYLOAD}.1e9.${SIGNATURE}`],
    ['13-digit expiry', `${PAYLOAD}.${'9'.repeat(13)}.${SIGNATURE}`],
    ['padded signature', `${PAYLOAD}.${EXP}.${SIGNATURE}=`],
    ['short signature', `${PAYLOAD}.${EXP}.${SIGNATURE.slice(1)}`],
    ['long signature', `${PAYLOAD}.${EXP}.${SIGNATURE}A`],
    ['standard base64 signature', `${PAYLOAD}.${EXP}.${SIGNATURE.replace('-', '+')}`],
    ['trailing newline', `${PAYLOAD}.${EXP}.${SIGNATURE}\n`],
  ])('is malformed with %s', (_case, token) => {
    expect(verify(token)).toEqual({ ok: false, reason: 'malformed' })
  })

  it.each(['', 'a'.repeat(15), 'a'.repeat(65), `${'a'.repeat(16)}.`, `${'a'.repeat(16)}/`])(
    'refuses to sign the payload "%s"',
    (payload) => {
      expect(() => sign({ payload })).toThrow(RangeError)
    },
  )

  // 1e12 has 13 digits, which verification rejects as malformed.
  it.each([1.5, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, 1e12])(
    'refuses to sign the expiry %s',
    (expiresAt) => {
      expect(() => sign({ expiresAt })).toThrow(RangeError)
    },
  )

  it.each([0, 999_999_999_999])('signs the bound expiry %i, leaving lifetime to the caller', (expiresAt) => {
    expect(verify(sign({ expiresAt }), { nowS: -1 }).ok).toBe(true)
  })
})

describe('capabilityFromLocals', () => {
  const capability: VerifiedCapability = { moduleId: 'notify', payload: PAYLOAD, expiresAt: EXP }

  it('returns the verified capability stored by the auth step', () => {
    expect(capabilityFromLocals({ locals: { ingressCapability: capability } })).toEqual(capability)
  })

  it('returns null when absent', () => {
    expect(capabilityFromLocals({ locals: {} })).toBeNull()
  })

  it.each<[unknown]>([
    [undefined],
    [null],
    ['token'],
    [7],
    [{}],
    [{ moduleId: 'notify', payload: PAYLOAD }],
    [{ moduleId: 'notify', expiresAt: EXP }],
    [{ payload: PAYLOAD, expiresAt: EXP }],
    [{ moduleId: 1, payload: PAYLOAD, expiresAt: EXP }],
    [{ moduleId: 'notify', payload: 1, expiresAt: EXP }],
    [{ moduleId: 'notify', payload: PAYLOAD, expiresAt: String(EXP) }],
    [{ moduleId: 'notify', payload: PAYLOAD, expiresAt: 1.5 }],
  ])('returns null for the malformed value %j', (value) => {
    expect(capabilityFromLocals({ locals: { ingressCapability: value } })).toBeNull()
  })
})

describe('readSigningKey', () => {
  it('requires 32 characters', () => {
    expect(SIGNING_KEY_MIN_LENGTH).toBe(32)
  })

  it.each<[NodeJS.ProcessEnv]>([[{}], [{ INGRESS_SIGNING_KEY: '' }]])('gives a null key for %j', (env) => {
    expect(readSigningKey(env)).toEqual({ ok: true, signingKey: null })
  })

  it('gives the set key', () => {
    expect(readSigningKey({ INGRESS_SIGNING_KEY: KEY })).toEqual({ ok: true, signingKey: KEY })
  })

  it('rejects a key shorter than 32 characters without carrying it', () => {
    expect(readSigningKey({ INGRESS_SIGNING_KEY: 'k'.repeat(31) })).toEqual({
      ok: false,
      name: 'INGRESS_SIGNING_KEY',
      minLength: 32,
    })
  })
})

describe('redactCapabilityPath', () => {
  const spec: CapabilityPathSpec = { prefix: '/a', methods: ['GET'] }
  const modules: readonly ModuleAuthInfo[] = [
    { id: 'presence' },
    { id: 'notify', capabilityPaths: spec },
  ]
  const token = `${PAYLOAD}.${EXP}.${SIGNATURE}`

  it.each([
    [`/v1/notify/a/${token}`, '/v1/notify/a/<capability>'],
    [`/v1/notify/a/${token}/`, '/v1/notify/a/<capability>/'],
    [`/v1/notify/a/${token}/do-it`, '/v1/notify/a/<capability>/do-it'],
    ['/v1/notify/a/garbage', '/v1/notify/a/<capability>'],
    [`/v1/notify/a/${token}?x=1`, '/v1/notify/a/<capability>?x=1'],
  ])('redacts the capability segment of %s', (path, redacted) => {
    expect(redactCapabilityPath(path, modules)).toBe(redacted)
  })

  it.each([
    '/v1/notify/a',
    '/v1/notify/a/',
    '/v1/notify/a//do-it',
    '/v1/notify/ab/segment',
    '/v1/notify/b/segment',
    '/v1/presence/a/segment',
    '/v1/other/a/segment',
    '/x/v1/notify/a/segment',
    '/v1/ping',
  ])('leaves %s unchanged', (path) => {
    expect(redactCapabilityPath(path, modules)).toBe(path)
  })

  it('leaves every path unchanged with no modules', () => {
    expect(redactCapabilityPath(`/v1/notify/a/${token}`, [])).toBe(`/v1/notify/a/${token}`)
  })
})
