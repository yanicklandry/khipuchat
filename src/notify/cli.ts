// Stays above dotenv: LAUNCH_ENV must be captured before the project .env is loaded.
import { DbPathError, LAUNCH_ENV, PROJECT_ROOT, resolveDbPath } from '../db-path'
import * as dotenv from 'dotenv'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../db'
import { defaultApprovalOffer } from './approval-offer'
import type { NotifyCliCtx, RunNotifyCliOptions } from './cli-shared'
import { runLog, runStatus } from './cli-status'
import { runTest } from './cli-test'
import { NOTIFY_USAGE } from './usage'

// `khipu notify`: status, log, test (Req 12.2, 12.3, 13.1 to 13.5). The approval offer arrives
// only through options.offer, injected by the entry script src/cli-entries/notify-cli.ts (D14);
// no file here imports the daemon wiring.

export type { RunNotifyCliOptions } from './cli-shared'
export { NOTIFY_USAGE } from './usage'

const OPTIONS = {
  limit: { type: 'string' }, status: { type: 'string' }, text: { type: 'boolean' }, target: { type: 'string' },
  urgency: { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const

type Handler = (ctx: NotifyCliCtx) => number | Promise<number>
const handlers: Record<string, Handler> = { status: runStatus, log: runLog, test: runTest }

/** Loads the project .env for the entry script, after db-path captured LAUNCH_ENV. */
export function loadNotifyCliEnv(): void {
  dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true })
}

export async function runNotifyCli(argv: readonly string[], options: RunNotifyCliOptions = {}): Promise<number> {
  const out = options.out ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const err = options.err ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const [sub, ...rest] = argv
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    out(NOTIFY_USAGE)
    return sub === undefined ? 1 : 0
  }
  const handler = handlers[sub]
  if (handler === undefined) { err(`khipu notify: unknown command "${sub}"\n\n${NOTIFY_USAGE}`); return 1 }
  let values: Record<string, string | boolean | undefined>
  try {
    const parsed = parseArgs({ args: [...rest], options: OPTIONS, allowPositionals: false, strict: true })
    values = parsed.values as Record<string, string | boolean | undefined>
  } catch (e) {
    err(`khipu notify ${sub}: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
  if (values['help'] === true) { out(NOTIFY_USAGE); return 0 }
  const env = options.env ?? process.env
  let opened: Database.Database | null = null
  const ctx: NotifyCliCtx = {
    out, err, env, options, values,
    offer: options.offer ?? defaultApprovalOffer(),
    nowMs: options.nowMs ?? Date.now,
    db: () => (opened ??= options.openDb ? options.openDb() : initDb(resolveDbPath({ env: LAUNCH_ENV }))),
  }
  try {
    return await handler(ctx)
  } catch (e) {
    if (e instanceof DbPathError) { err(e.message); return 1 }
    throw e
  }
}
