import { createHmac, timingSafeEqual } from 'node:crypto'
import { INGRESS_CAPABILITY_LOCAL, type ModuleAuthInfo, type VerifiedCapability } from './types'

// Signed capability tokens "<payload>.<exp>.<sig>", shared by the ingress
// (verify) and by minting processes (sign). Config-helper layer: callers pass
// the key and the time; nothing here reads settings or logs.

export type { CapabilityPathSpec, VerifiedCapability } from './types'
export type CapabilityFailure = 'malformed' | 'invalid' | 'expired'

export const CAPABILITY_KEY_LABEL = 'khipu-ingress-capability:v1:'
export const SIGNING_KEY_MIN_LENGTH = 32

const SIGNING_KEY = 'INGRESS_SIGNING_KEY'
const PAYLOAD = /^[A-Za-z0-9_-]{16,64}$/
/** Unix seconds in decimal, no leading zero, at most 12 digits. */
const EXPIRY = /^(0|[1-9][0-9]{0,11})$/
const MAX_EXPIRY = 999_999_999_999
/** Unpadded base64url of 32 bytes. */
const SIGNATURE = /^[A-Za-z0-9_-]{43}$/

/** HMAC of "<payload>.<exp>" under the key derived for one module. */
function signatureOf(signingKey: string, moduleId: string, signed: string): Buffer {
  const moduleKey = createHmac('sha256', signingKey).update(CAPABILITY_KEY_LABEL + moduleId).digest()
  return createHmac('sha256', moduleKey).update(signed).digest()
}

/** The caller chooses the lifetime: a past expiry is signed as given. */
export function signCapability(input: {
  readonly signingKey: string
  readonly moduleId: string
  readonly payload: string
  readonly expiresAt: number
}): string {
  const { signingKey, moduleId, payload, expiresAt } = input
  if (!PAYLOAD.test(payload)) {
    throw new RangeError('capability payload must be 16 to 64 characters of A-Z, a-z, 0-9, "_" or "-"')
  }
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > MAX_EXPIRY) {
    throw new RangeError(`capability expiry must be an integer from 0 to ${MAX_EXPIRY} (unix seconds)`)
  }
  const signed = `${payload}.${expiresAt}`
  return `${signed}.${signatureOf(signingKey, moduleId, signed).toString('base64url')}`
}

/** The signature is checked before the expiry, so 'expired' means authentic. */
export function verifyCapability(input: {
  readonly signingKey: string
  readonly moduleId: string
  readonly token: string
  readonly nowS: number
}):
  | { readonly ok: true; readonly capability: VerifiedCapability }
  | { readonly ok: false; readonly reason: CapabilityFailure } {
  const { signingKey, moduleId, token, nowS } = input
  const parts = token.split('.')
  const [payload = '', exp = '', sig = ''] = parts
  if (parts.length !== 3 || !PAYLOAD.test(payload) || !EXPIRY.test(exp) || !SIGNATURE.test(sig)) {
    return { ok: false, reason: 'malformed' }
  }
  // Both buffers are 32 bytes: SIGNATURE guarantees it for the presented one.
  const expected = signatureOf(signingKey, moduleId, `${payload}.${exp}`)
  if (!timingSafeEqual(Buffer.from(sig, 'base64url'), expected)) return { ok: false, reason: 'invalid' }
  const expiresAt = Number(exp)
  // Written so that a NaN clock fails closed.
  if (!(expiresAt > nowS)) return { ok: false, reason: 'expired' }
  return { ok: true, capability: { moduleId, payload, expiresAt } }
}

function isVerifiedCapability(value: unknown): value is VerifiedCapability {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as Partial<Record<keyof VerifiedCapability, unknown>>
  return (
    typeof candidate.moduleId === 'string' &&
    typeof candidate.payload === 'string' &&
    Number.isSafeInteger(candidate.expiresAt)
  )
}

/** The capability the auth step stored, or null when absent or not of that shape. */
export function capabilityFromLocals(res: { readonly locals: Record<string, unknown> }): VerifiedCapability | null {
  const value = res.locals[INGRESS_CAPABILITY_LOCAL]
  return isVerifiedCapability(value) ? value : null
}

/** Unset or empty means no signed links. The ingress and minting processes share this rule. */
export function readSigningKey(env: NodeJS.ProcessEnv):
  | { readonly ok: true; readonly signingKey: string | null }
  | { readonly ok: false; readonly name: 'INGRESS_SIGNING_KEY'; readonly minLength: 32 } {
  const key = env[SIGNING_KEY]
  if (!key) return { ok: true, signingKey: null }
  if (key.length < SIGNING_KEY_MIN_LENGTH) {
    return { ok: false, name: SIGNING_KEY, minLength: SIGNING_KEY_MIN_LENGTH }
  }
  return { ok: true, signingKey: key }
}

/**
 * Replaces the segment after "/v1/<id><prefix>/" with "<capability>" for any
 * module declaring capability paths, whatever the method or the segment holds.
 */
export function redactCapabilityPath(path: string, modules: readonly ModuleAuthInfo[]): string {
  for (const { id, capabilityPaths } of modules) {
    if (!capabilityPaths) continue
    const base = `/v1/${id}${capabilityPaths.prefix}/`
    if (!path.startsWith(base)) continue
    const rest = path.slice(base.length)
    const end = rest.search(/[/?#]/)
    const length = end === -1 ? rest.length : end
    if (length > 0) return `${base}<capability>${rest.slice(length)}`
  }
  return path
}
