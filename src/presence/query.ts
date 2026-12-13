// The shared presence query behind get_presence (MCP, ask), the CLI and the web route.
import type Database from 'better-sqlite3-multiple-ciphers'
import { getDb } from '../db'
import { resolvePresenceConfig } from './config'
import { getPresence } from './snapshot'
import { PresenceConfigError, type PresencePrecision, type PresenceView } from './types'
import { presenceForLlm, toView } from './views'

export interface GetPresenceArgs {
  readonly precision?: PresencePrecision
  /** llm: MCP and ask (opt-in gate); operator: CLI and web (explicit flag suffices) */
  readonly surface: 'llm' | 'operator'
}

export type GetPresenceResult =
  | PresenceView
  | { readonly error: 'presence_config'; readonly problems: readonly string[] }

export interface PresenceQueryDeps {
  readonly db?: Database.Database
  readonly now?: () => Date
  readonly env?: NodeJS.ProcessEnv
}

export const isPresenceError = (r: GetPresenceResult): r is Extract<GetPresenceResult, { error: string }> =>
  'error' in r

/** Never throws for config problems: returns the error object. Read-only (8.5). */
export function handleGetPresence(args: GetPresenceArgs, deps: PresenceQueryDeps = {}): GetPresenceResult {
  let config
  try {
    config = resolvePresenceConfig(deps.env ?? process.env)
  } catch (err) {
    if (err instanceof PresenceConfigError) return { error: 'presence_config', problems: err.problems }
    throw err
  }
  const snapshot = getPresence(deps.db ?? getDb(), { config, now: deps.now })
  return args.surface === 'llm'
    ? presenceForLlm(snapshot, config, args.precision)
    : toView(snapshot, args.precision ?? 'coarse')
}
