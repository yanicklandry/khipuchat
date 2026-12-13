// Stays above dotenv: LAUNCH_ENV must be captured before the project .env is loaded.
import { LAUNCH_ENV, PROJECT_ROOT, resolveDbPathOrExit } from '../db-path'
import * as dotenv from 'dotenv'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../db'
import type { NotificationRequest, RequestResult } from '../notify/requests'
import { ACTIONS_USAGE } from './usage'
import { formatActionList, formatRunDetail, formatRunLog } from './cli-format'
import { approveRun, cancelRun, runAction, type RunCliContext } from './cli-run'
import { describeProblem } from './config-parse'
import { executeInvocation, preflight, type Execute } from './executor'
import { createRegistrySource, loadActionsFile } from './registry'
import { listRuns } from './run-queries'
import { getRun } from './run-store'
import { executesHere, resolveActionsSettings, type ActionsSettings } from './settings'
import { RUN_STATUSES, type RunStatus } from './types'

// `khipu action`: check, list, log, show, run, approve, cancel.

export { ACTIONS_USAGE }

export interface ActionsCliDeps {
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly openDb?: () => Database.Database
  readonly nowS?: () => number
  readonly execute?: Execute
  readonly queue?: (request: NotificationRequest, db: Database.Database) => RequestResult
  readonly signal?: AbortSignal
  readonly platform?: NodeJS.Platform
}

interface Flags { readonly positional: string[]; readonly params: string[]; readonly opts: Map<string, string | true> }
const VALUE_FLAGS = new Set(['--action', '--status', '--limit', '--param'])
const BOOL_FLAGS = new Set(['--queue', '--dry-run'])

function parseFlags(args: readonly string[]): Flags | string {
  const positional: string[] = []
  const params: string[] = []
  const opts = new Map<string, string | true>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { positional.push(...args.slice(i + 1)); break }
    if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1]
      if (v === undefined) return `${a} needs a value`
      i += 1
      if (a === '--param') params.push(v)
      else opts.set(a, v)
    } else if (BOOL_FLAGS.has(a)) opts.set(a, true)
    else if (a.startsWith('--')) return `unknown option ${a}`
    else positional.push(a)
  }
  return { positional, params, opts }
}

const runIdOf = (s: string | undefined): number | null => (s !== undefined && /^\d{1,12}$/.test(s) && Number(s) > 0 ? Number(s) : null)

function check(settings: ActionsSettings, out: (l: string) => void, err: (l: string) => void): number {
  if (settings.disabled) out('note: actions are disabled (KHIPU_ACTIONS=0); checking the file anyway')
  const load = loadActionsFile(settings)
  if (!load.ok) {
    for (const p of load.problems) err(`problem: ${describeProblem(p)}`)
    err(`${settings.configPath}: ${load.missing ? 'missing' : `${load.problems.length} problem(s)`}`)
    return 1
  }
  let problems = 0
  for (const a of load.snapshot.actions) {
    if (!executesHere(a.runsOn, settings)) { out(`${a.id}: runs on the ${a.runsOn}; command not checked on this host`); continue }
    const failed = preflight(a.command, a.cwd)
    if (failed === null) { out(`${a.id}: ok (${a.command})`); continue }
    const what = failed.reason === 'command_not_found' ? 'command not found' : failed.reason === 'not_executable' ? 'command is not executable' : failed.detail
    if (a.enabled) { problems += 1; err(`${a.id}: problem: ${what} (${a.command})`) } else out(`${a.id}: disabled; ${what} (${a.command})`)
  }
  out(`${settings.configPath}: ${load.snapshot.actions.length} action(s), version ${load.snapshot.fingerprint ?? 'none'}, ${problems === 0 ? 'ok' : `${problems} problem(s)`}`)
  return problems === 0 ? 0 : 1
}

export async function runActionsCli(argv: readonly string[], deps: ActionsCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => { process.stdout.write(`${l}\n`) })
  const err = deps.err ?? ((l: string) => { process.stderr.write(`${l}\n`) })
  const env = deps.env ?? {}
  const [sub, ...rest] = argv
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') { out(ACTIONS_USAGE); return 0 }
  const flags = parseFlags(rest)
  if (typeof flags === 'string') { err(flags); err(ACTIONS_USAGE); return 1 }
  const { settings, warnings } = resolveActionsSettings(env)
  for (const w of warnings) err(w)
  let db: Database.Database | null = null
  const openDb = (): Database.Database => (db ??= (deps.openDb ?? (() => initDb(resolveDbPathOrExit({ env: LAUNCH_ENV }))))())
  const nowS = deps.nowS ?? (() => Math.floor(Date.now() / 1000))

  switch (sub) {
    case 'check': return check(settings, out, err)
    case 'log': {
      const status = flags.opts.get('--status')
      if (typeof status === 'string' && !RUN_STATUSES.includes(status as RunStatus)) { err(`unknown status "${status}"; one of ${RUN_STATUSES.join(', ')}`); return 1 }
      const limitRaw = flags.opts.get('--limit')
      const limit = typeof limitRaw === 'string' ? Number(limitRaw) : 20
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000) { err('--limit must be an integer from 1 to 1000'); return 1 }
      const action = flags.opts.get('--action')
      for (const l of formatRunLog(listRuns(openDb(), { actionId: typeof action === 'string' ? action : undefined, status: typeof status === 'string' ? status as RunStatus : undefined, limit }))) out(l)
      return 0
    }
    case 'show': {
      const id = runIdOf(flags.positional[0])
      if (id === null) { err('usage: khipu action show <run id>'); return 1 }
      const run = getRun(openDb(), id)
      if (run === null) { err(`run ${id} does not exist (see khipu action log)`); return 1 }
      for (const l of formatRunDetail(run)) out(l)
      return 0
    }
    case 'approve':
    case 'cancel': {
      const id = runIdOf(flags.positional[0])
      if (id === null) { err(`usage: khipu action ${sub} <run id>`); return 1 }
      const ctx = runContext()
      if (ctx === null) return 1
      return sub === 'approve' ? approveRun(ctx, id) : cancelRun(ctx, id)
    }
    case 'list':
    case 'run': {
      const ctx = runContext()
      if (ctx === null) return 1
      if (sub === 'list') { for (const l of formatActionList(ctx.registry.current().actions, settings)) out(l); return 0 }
      const actionId = flags.positional[0]
      if (actionId === undefined) { err('usage: khipu action run <action id> [--param name=value]... [--queue] [--dry-run]'); return 1 }
      if (settings.disabled && flags.opts.get('--dry-run') !== true) { err('actions are disabled (KHIPU_ACTIONS=0)'); return 1 }
      return runAction(ctx, { actionId, params: flags.params, queue: flags.opts.get('--queue') === true, dryRun: flags.opts.get('--dry-run') === true })
    }
    default:
      err(`unknown subcommand "${sub}"`)
      err(ACTIONS_USAGE)
      return 1
  }

  function runContext(): RunCliContext | null {
    const load = loadActionsFile(settings)
    if (!load.ok) {
      for (const p of load.problems) err(`problem: ${describeProblem(p)}`)
      err(`no valid action configuration at ${settings.configPath} (see khipu action check)`)
      return null
    }
    return {
      out, err, env, registry: createRegistrySource(settings, { log: err }), openDb, nowS,
      execute: deps.execute ?? executeInvocation, queue: deps.queue, signal: deps.signal, platform: deps.platform,
    }
  }
}

if (require.main === module) {
  dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true })
  const controller = new AbortController()
  process.once('SIGINT', () => { controller.abort() })
  process.once('SIGTERM', () => { controller.abort() })
  void runActionsCli(process.argv.slice(2), { env: process.env, signal: controller.signal }).then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
