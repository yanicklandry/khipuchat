// `khipu action run|approve|cancel` (Req 4.12, 6.4, 10.4 to 10.7). Runs go through the same run
// service and admission as verdicts and approvals; a foreground run executes here as executor
// 'cli' and refuses while another run is in progress on this host.
import type Database from 'better-sqlite3-multiple-ciphers'
import { queueNotification, type NotificationRequest, type RequestResult } from '../notify/requests'
import { formatDuration } from './cli-format'
import type { Execute } from './executor'
import { buildInvocation, paramEnvName } from './invocation'
import { validateParams } from './params-schema'
import type { RegistrySource } from './registry'
import { createReporter } from './reporter'
import { createRunService, RunServiceError, type RunService } from './run-service'
import { executesHere } from './settings'
import type { ActionDefinition, ActionRun, ParamValue } from './types'

export interface RunCliContext {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly env: Readonly<Record<string, string | undefined>>
  readonly registry: RegistrySource
  readonly openDb: () => Database.Database
  readonly nowS: () => number
  readonly execute: Execute
  readonly queue?: (request: NotificationRequest, db: Database.Database) => RequestResult
  readonly signal?: AbortSignal
  readonly platform?: NodeJS.Platform
}

export const CLI_EXECUTOR = 'cli'

/** Parses repeated `--param name=value` by the declared type; returns an actionable message on error. */
export function parseParamArgs(def: ActionDefinition, pairs: readonly string[]): { readonly ok: true; readonly params: Record<string, ParamValue> } | { readonly ok: false; readonly message: string } {
  const params: Record<string, ParamValue> = {}
  const declared = def.params.order.length === 0 ? 'none' : def.params.order.join(', ')
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) return { ok: false, message: `--param needs name=value (got "${pair}")` }
    const name = pair.slice(0, eq)
    const raw = pair.slice(eq + 1)
    const spec = Object.hasOwn(def.params.properties, name) ? def.params.properties[name] : undefined
    if (spec === undefined) return { ok: false, message: `action "${def.id}" has no parameter "${name}"; declared: ${declared}` }
    if (Object.hasOwn(params, name)) return { ok: false, message: `parameter "${name}" given twice` }
    if (spec.type === 'string') params[name] = raw
    else if (spec.type === 'boolean') {
      if (raw !== 'true' && raw !== 'false') return { ok: false, message: `parameter "${name}" must be true or false` }
      params[name] = raw === 'true'
    } else {
      const n = spec.type === 'integer' ? (/^-?\d{1,15}$/.test(raw) ? Number(raw) : NaN) : (raw.trim() === '' ? NaN : Number(raw))
      if (!Number.isFinite(n)) return { ok: false, message: `parameter "${name}" must be ${spec.type === 'integer' ? 'an integer' : 'a number'}` }
      params[name] = n
    }
  }
  return { ok: true, params }
}

const reason = (r: ActionRun): string => (r.status_reason === null ? '' : ` (${r.status_reason}${r.status_detail === null ? '' : `: ${r.status_detail}`})`)

export function outcomeLine(r: ActionRun): string {
  const exit = r.exit_code === null ? '' : `, exit code ${r.exit_code}`
  const dur = r.duration_ms === null ? '' : `, ${formatDuration(r.duration_ms)}`
  return `run ${r.id} ${r.action_id}: ${r.status}${reason(r)}${exit}${dur}`
}

function reportPass(ctx: RunCliContext, db: Database.Database): void {
  const queue = ctx.queue ?? ((req: NotificationRequest, d: Database.Database) => queueNotification(req, d, ctx.nowS()))
  try {
    createReporter({ db, registry: ctx.registry, queue: (req) => queue(req, db), nowS: ctx.nowS, log: ctx.err }).tick()
  } catch {
    ctx.err('[actions] report pass failed; the daemon will retry')
  }
}

function service(ctx: RunCliContext, db: Database.Database): RunService {
  return createRunService({ db, registry: ctx.registry, nowS: ctx.nowS, log: () => undefined })
}

function guarded(ctx: RunCliContext, fn: () => number | Promise<number>): Promise<number> {
  return Promise.resolve().then(fn).catch((err: unknown) => {
    if (err instanceof RunServiceError) { ctx.err(err.message); return 1 }
    throw err
  })
}

export interface RunOptions { readonly actionId: string; readonly params: readonly string[]; readonly queue: boolean; readonly dryRun: boolean }

export function runAction(ctx: RunCliContext, o: RunOptions): Promise<number> {
  return guarded(ctx, async () => {
    const snap = ctx.registry.current()
    const def = snap.get(o.actionId)
    if (def === null) {
      const known = snap.actions.map((a) => a.id).join(', ') || 'none'
      ctx.err(`unknown action "${o.actionId}"; defined actions: ${known} (see khipu action list)`)
      return 1
    }
    const parsed = parseParamArgs(def, o.params)
    if (!parsed.ok) { ctx.err(parsed.message); return 1 }
    if (o.dryRun) return dryRun(ctx, def, parsed.params)
    const db = ctx.openDb()
    const svc = service(ctx, db)
    const run = svc.createFromCli(def.id, parsed.params, o.queue ? 'queue' : 'foreground')
    if (run.status === 'running') {
      const done = await executeForeground(ctx, svc, def, run)
      ctx.out(outcomeLine(done))
      if (done.result_url !== null) ctx.out(`result: ${done.result_url}`)
      if (done.result_summary !== null) ctx.out(`summary: ${done.result_summary}`)
      reportPass(ctx, db)
      return done.status === 'succeeded' ? 0 : 1
    }
    reportPass(ctx, db)
    if (run.status === 'queued') {
      ctx.out(`run ${run.id} ${run.action_id}: queued for ${executesHere(run.target_host, snap.settings) ? 'the daemon' : 'the laptop agent'}`)
      return 0
    }
    ctx.err(outcomeLine(run))
    return 1
  })
}

async function executeForeground(ctx: RunCliContext, svc: RunService, def: ActionDefinition, run: ActionRun): Promise<ActionRun> {
  const check = validateParams(def.params, run.params)
  const built = check.ok ? buildInvocation(def, check.params, { runId: run.id, processEnv: ctx.env, platform: ctx.platform ?? process.platform }) : null
  if (built === null || !built.ok) {
    return svc.failClaimed(run.id, CLI_EXECUTOR, built === null ? 'invalid_params' : 'option_like_value', null) ?? run
  }
  const outcome = await ctx.execute(built.invocation, { runId: run.id, timeoutS: def.timeoutS, signal: ctx.signal })
  return svc.finalize(run.id, CLI_EXECUTOR, outcome) ?? run
}

function dryRun(ctx: RunCliContext, def: ActionDefinition, raw: Record<string, ParamValue>): number {
  const check = validateParams(def.params, raw)
  if (!check.ok) { ctx.err(`invalid parameters for "${def.id}": ${check.failing.join(', ')}`); return 1 }
  const built = buildInvocation(def, check.params, { runId: 0, processEnv: {}, platform: ctx.platform ?? process.platform })
  if (!built.ok) { ctx.err(`parameter values that start with "-" are refused here: ${built.failing.join(', ')}`); return 1 }
  ctx.out(`dry run: nothing is executed or recorded${def.enabled ? '' : ' (this action is disabled)'}`)
  ctx.out(`command: ${built.invocation.file}`)
  ctx.out(`args:    ${JSON.stringify(built.invocation.args)}`)
  ctx.out(`cwd:     ${built.invocation.cwd ?? '(a private temporary directory)'}`)
  ctx.out(`timeout: ${def.timeoutS}s   runs on: ${def.runsOn}`)
  const names = def.params.order.filter((n) => n in check.params)
  ctx.out(names.length === 0 ? 'param env: none' : 'param env:')
  for (const n of names) ctx.out(`  ${paramEnvName(n)}=${String(check.params[n])}`)
  return 0
}

export function approveRun(ctx: RunCliContext, runId: number): Promise<number> {
  return guarded(ctx, () => {
    const db = ctx.openDb()
    const run = service(ctx, db).approveAwaiting(runId)
    reportPass(ctx, db)
    if (run.status === 'queued') { ctx.out(`run ${run.id} ${run.action_id}: approved and queued for the daemon`); return 0 }
    ctx.err(outcomeLine(run))
    return 1
  })
}

export function cancelRun(ctx: RunCliContext, runId: number): Promise<number> {
  return guarded(ctx, () => {
    const run = service(ctx, ctx.openDb()).cancel(runId)
    ctx.out(`run ${run.id} ${run.action_id}: cancelled`)
    return 0
  })
}
