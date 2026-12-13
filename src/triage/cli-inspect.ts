// `khipu triage log | show | status | feedback` (Req 12.7 to 12.12).
import { getConsumerStatus } from '../event-bus'
import { countsLine, decisionBlock, decisionLine } from './cli-format'
import { notFound, parseId, printJson, type Handler } from './cli-shared'
import { TRIAGE_CONSUMER } from './consumer'
import { countDecisionsSince, getDecision, listDecisions } from './decision-store'
import { recordFeedback } from './feedback'
import { createJudgeClients } from './judge'
import { getVerdictConsumerStatus } from './outbox'
import { loadRulesFile } from './rules-source'

export const runLog: Handler = (args, ctx) => {
  const rawLimit = args.values['limit'] as string | undefined
  const limit = rawLimit === undefined ? 20 : parseId(rawLimit)
  if (limit === null || limit > 1000) {
    ctx.err('khipu triage log: --limit needs a count from 1 to 1000')
    return 1
  }
  const rule = typeof args.values['rule'] === 'string' ? args.values['rule'] : undefined
  const decisions = listDecisions(ctx.db(), { limit, importantOnly: args.values['important'] === true, ruleId: rule })
  if (args.values['json'] === true) printJson(ctx, decisions)
  else if (decisions.length === 0) ctx.out('no decisions')
  else for (const d of decisions) ctx.out(decisionLine(d))
  return 0
}

export const runShow: Handler = (args, ctx) => {
  const raw = args.positionals[0]
  const id = parseId(raw)
  const decision = id === null ? null : getDecision(ctx.db(), id)
  if (decision === null) return notFound(ctx, 'decision', raw ?? '(none)')
  if (args.values['json'] === true) printJson(ctx, decision)
  else for (const line of decisionBlock(decision)) ctx.out(line)
  return 0
}

const FEEDBACK: Record<string, 'not_important' | 'important'> = { 'not-important': 'not_important', not_important: 'not_important', important: 'important' }

export const runFeedback: Handler = (args, ctx) => {
  ctx.db() // recordFeedback writes through the archive opened here
  const [rawId, rawValue] = args.positionals
  const id = parseId(rawId)
  if (id === null) return notFound(ctx, 'decision', rawId ?? '(none)')
  const value = rawValue === undefined ? undefined : FEEDBACK[rawValue]
  if (value === undefined) {
    ctx.err('khipu triage feedback: give not-important or important')
    return 1
  }
  const result = recordFeedback({ decisionId: id, value, source: 'cli', at: Math.floor(ctx.nowMs() / 1000) })
  if (!result.ok) return result.error === 'unknown_decision' ? notFound(ctx, 'decision', id) : (ctx.err(`khipu triage: ${result.message}`), 1)
  if (args.values['json'] === true) printJson(ctx, result)
  else ctx.out(`decision #${id}: feedback ${result.value} (was ${result.previous ?? 'none'})`)
  return 0
}

export const runStatus: Handler = (args, ctx) => {
  ctx.db() // the consumer status readers use the archive opened here
  const load = ctx.config.disabled ? null : loadRulesFile(ctx.config.rulesPath)
  const enabled = load !== null && load.ok
  const reason = ctx.config.disabled ? 'KHIPU_TRIAGE=0' : load === null || load.ok ? null : load.missing ? 'no rules file' : 'invalid rules file'
  const clients = createJudgeClients(ctx.env, ctx.config, { writeStderr: () => {}, ...ctx.options.llmDeps })
  const info = (c: typeof clients.default) => (c === null ? null : { provider: c.info.provider, model: c.info.model, destination: c.info.destination })
  const lag = getConsumerStatus().find((s) => s.consumer === TRIAGE_CONSUMER) ?? null
  const status = {
    enabled,
    disabled_reason: reason,
    rules_path: ctx.config.rulesPath,
    rules_version: load !== null && load.ok ? load.ruleSet.fingerprint : null,
    rules_count: load !== null && load.ok ? load.ruleSet.rules.length : null,
    model: { default: info(clients.default), local_only: info(clients.localOnly), forced_local_only: clients.forceLocalOnly, problems: clients.problems },
    consumer: lag === null ? null : { last_event_id: lag.last_event_id, pending_live: lag.pending_live, updated_at: lag.updated_at },
    last_24h: countDecisionsSince(ctx.db(), Math.floor(ctx.nowMs() / 1000) - 86_400),
    downstream: getVerdictConsumerStatus(),
  }
  if (args.values['json'] === true) {
    printJson(ctx, status)
    return 0
  }
  const m = (x: ReturnType<typeof info>): string => (x === null ? 'unavailable' : `${x.provider} ${x.model} (${x.destination})`)
  ctx.out(`triage: ${enabled ? 'enabled' : `disabled (${reason})`}`)
  ctx.out(`rules: ${status.rules_path}${status.rules_version === null ? '' : `, version ${status.rules_version}, ${status.rules_count} rules`}`)
  ctx.out(`model: ${status.model.forced_local_only ? 'local only' : m(status.model.default)}; local-only rules: ${m(status.model.local_only)}`)
  for (const p of clients.problems) ctx.out(`  problem: ${p}`)
  ctx.out(`consumer ${TRIAGE_CONSUMER}: ${lag === null ? 'not registered' : `at event ${lag.last_event_id}, ${lag.pending_live} live events pending`}`)
  ctx.out(`last 24 h: ${countsLine(status.last_24h)}`)
  if (status.downstream.length === 0) ctx.out('downstream consumers: none')
  for (const d of status.downstream) ctx.out(`downstream ${d.consumer}: at decision ${d.last_decision_id}, ${d.pending_important} important pending`)
  return 0
}
