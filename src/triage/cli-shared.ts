// Shared types and helpers of the `khipu triage` subcommands.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { LlmFactoryDeps } from '../llm-factory'
import type { ActionCatalog } from './action-catalog'
import type { TriageConfig } from './config'
import type { LlmJudge } from './judge'
import type { SlackWatchLookup } from './rules-lint'

export interface RunTriageCliOptions {
  /** from the entry script (shared.actionCatalog); default defaultActionCatalog() (empty) */
  readonly catalog?: ActionCatalog
  /** default process.env */
  readonly env?: NodeJS.ProcessEnv
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  /** test seams */
  readonly openDb?: () => Database.Database
  readonly judge?: LlmJudge
  readonly llmDeps?: LlmFactoryDeps
  readonly slack?: SlackWatchLookup
  readonly nowMs?: () => number
}

export interface CliCtx {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly env: NodeJS.ProcessEnv
  readonly config: TriageConfig
  readonly catalog: ActionCatalog
  readonly db: () => Database.Database
  readonly nowMs: () => number
  readonly options: RunTriageCliOptions
}

export interface ParsedArgs {
  readonly positionals: readonly string[]
  readonly values: Readonly<Record<string, string | boolean | string[] | undefined>>
}

export type Handler = (args: ParsedArgs, ctx: CliCtx) => Promise<number> | number

/** Prints the not-found error and returns exit status 1 (Req 12.12). */
export function notFound(ctx: CliCtx, what: 'message' | 'decision', id: string | number): number {
  ctx.err(`khipu triage: no ${what} ${id}`)
  return 1
}

export function printJson(ctx: CliCtx, value: unknown): void {
  ctx.out(JSON.stringify(value, null, 2))
}

/** A positive integer id, or null. */
export function parseId(raw: string | undefined): number | null {
  return raw !== undefined && /^\d+$/.test(raw) && Number(raw) > 0 && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

