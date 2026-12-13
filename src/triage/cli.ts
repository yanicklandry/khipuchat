// Stays above dotenv: LAUNCH_ENV must be captured before the project .env is loaded.
import { DbPathError, LAUNCH_ENV, PROJECT_ROOT, resolveDbPath } from '../db-path'
import * as dotenv from 'dotenv'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../db'
import { defaultActionCatalog } from './action-catalog'
import { resolveTriageConfig } from './config'
import { runFeedback, runLog, runShow, runStatus } from './cli-inspect'
import { runReplay } from './cli-replay'
import type { CliCtx, Handler, ParsedArgs, RunTriageCliOptions } from './cli-shared'
import { runTest } from './cli-test'
import { TRIAGE_USAGE } from './usage'

export type { RunTriageCliOptions } from './cli-shared'

// `khipu triage`: test --rules, replay, log, show, status, feedback (Req 12.1 to 12.12).
// The action catalog arrives only through options.catalog, injected by the entry script
// src/cli-entries/triage-cli.ts (D14); no file here imports the daemon wiring.

export { TRIAGE_USAGE } from './usage'

const OPTIONS = {
  json: { type: 'boolean' }, rules: { type: 'boolean' }, file: { type: 'string' }, message: { type: 'string', multiple: true },
  recent: { type: 'string' }, 'rules-only': { type: 'boolean' }, save: { type: 'boolean' }, important: { type: 'boolean' },
  rule: { type: 'string' }, limit: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} as const

const handlers: Record<string, Handler> = { test: runTest, replay: runReplay, log: runLog, show: runShow, status: runStatus, feedback: runFeedback }

/** Loads the project .env for the entry script, after db-path captured LAUNCH_ENV. */
export function loadTriageCliEnv(): void {
  dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true })
}

export async function runTriageCli(argv: readonly string[], options: RunTriageCliOptions = {}): Promise<number> {
  const out = options.out ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const err = options.err ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const [sub, ...rest] = argv
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    out(TRIAGE_USAGE)
    return sub === undefined ? 1 : 0
  }
  const handler = handlers[sub]
  if (handler === undefined) {
    err(`khipu triage: unknown command "${sub}"\n\n${TRIAGE_USAGE}`)
    return 1
  }
  let args: ParsedArgs
  try {
    const parsed = parseArgs({ args: [...rest], options: OPTIONS, allowPositionals: true, strict: true })
    args = { positionals: parsed.positionals, values: parsed.values }
  } catch (e) {
    err(`khipu triage ${sub}: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  if (args.values['help'] === true) {
    out(TRIAGE_USAGE)
    return 0
  }
  const env = options.env ?? process.env
  const { config, warnings } = resolveTriageConfig(env)
  for (const w of warnings) err(w)
  let opened: Database.Database | null = null
  const ctx: CliCtx = {
    out, err, env, config, options,
    catalog: options.catalog ?? defaultActionCatalog(),
    nowMs: options.nowMs ?? Date.now,
    db: () => (opened ??= options.openDb ? options.openDb() : initDb(resolveDbPath({ env: LAUNCH_ENV }))),
  }
  try {
    return await handler(args, ctx)
  } catch (e) {
    if (e instanceof DbPathError) {
      err(e.message)
      return 1
    }
    throw e
  }
}
