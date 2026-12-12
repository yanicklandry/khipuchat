import { readSigningKey } from './capability'
import type { IngressConfig } from './types'

// Parses and validates the ingress settings from an injected env. Errors name
// settings and never carry a token or key.

export type IngressConfigError =
  | { readonly kind: 'token-missing' }
  | { readonly kind: 'token-too-short'; readonly name: string; readonly minLength: 32 }
  | { readonly kind: 'invalid-port'; readonly value: string }

export type IngressConfigResult =
  | { readonly ok: true; readonly config: IngressConfig }
  | { readonly ok: false; readonly error: IngressConfigError }

const MASTER_TOKEN = 'INGRESS_TOKEN'
const PORT = 'INGRESS_PORT'
const MIN_TOKEN_LENGTH = 32
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 3334

const fail = (error: IngressConfigError): IngressConfigResult => ({ ok: false, error })
const tooShort = (name: string): IngressConfigResult =>
  fail({ kind: 'token-too-short', name, minLength: MIN_TOKEN_LENGTH })

const moduleTokenName = (moduleId: string): string =>
  `${MASTER_TOKEN}_${moduleId.toUpperCase().replace(/-/g, '_')}`

/** The default when unset or blank; null when the value is not a port from 1 to 65535. */
function parsePort(raw: string): number | null {
  const trimmed = raw.trim()
  if (trimmed === '') return DEFAULT_PORT
  const port = /^\d+$/.test(trimmed) ? Number(trimmed) : 0
  return port >= 1 && port <= 65535 ? port : null
}

/** Per-module tokens are read only for the given (registered) module ids. */
export function loadIngressConfig(env: NodeJS.ProcessEnv, moduleIds: readonly string[]): IngressConfigResult {
  const master = env[MASTER_TOKEN]
  if (!master) return fail({ kind: 'token-missing' })
  if (master.length < MIN_TOKEN_LENGTH) return tooShort(MASTER_TOKEN)

  const perModule = new Map<string, string>()
  for (const moduleId of moduleIds) {
    const name = moduleTokenName(moduleId)
    const token = env[name]
    if (!token) continue
    if (token.length < MIN_TOKEN_LENGTH) return tooShort(name)
    perModule.set(moduleId, token)
  }

  const signing = readSigningKey(env)
  if (!signing.ok) return tooShort(signing.name)

  const rawPort = env[PORT] ?? ''
  const port = parsePort(rawPort)
  if (port === null) return fail({ kind: 'invalid-port', value: rawPort })

  const trustProxy = env['INGRESS_TRUST_PROXY']
  return {
    ok: true,
    config: {
      host: env['INGRESS_HOST']?.trim() || DEFAULT_HOST,
      port,
      trustProxy: trustProxy === '1' || trustProxy === 'true',
      tokens: { master, perModule },
      signingKey: signing.signingKey,
    },
  }
}

export function formatIngressConfigError(error: IngressConfigError): string {
  switch (error.kind) {
    case 'token-missing':
      return `Ingress: ${MASTER_TOKEN} is required (at least ${MIN_TOKEN_LENGTH} characters).`
    case 'token-too-short':
      return `Ingress: ${error.name} must be at least ${error.minLength} characters long.`
    case 'invalid-port':
      return `Ingress: ${PORT} must be an integer from 1 to 65535 (got ${JSON.stringify(error.value)}).`
  }
}
