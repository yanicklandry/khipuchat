// `khipu triage replay <message-id>` (Req 12.4 to 12.6, 12.11): the stored decision next to
// a new evaluation with the current rules, presence and model. Stores nothing unless --save,
// and a saved replay is kind 'replay', so it never enters the hand-off feed.
import { getMessage } from './archive-reads'
import { decisionBlock, previewLine, previewRow } from './cli-format'
import { notFound, parseId, printJson, type CliCtx, type Handler } from './cli-shared'
import { createPresenceProvider } from './context'
import { insertDecision, latestEventDecisionForMessage } from './decision-store'
import { createJudgeClients, createLlmJudge, type LlmJudge } from './judge'
import { createLlmBudget } from './llm-budget'
import { evaluateMessage, previewRules } from './pipeline'
import { formatProblem } from './rules-parse'
import { loadRulesFile } from './rules-source'
import type { TriageRuleSet } from './types'

function judgeFor(ctx: CliCtx): LlmJudge {
  if (ctx.options.judge !== undefined) return ctx.options.judge
  const clients = createJudgeClients(ctx.env, ctx.config, ctx.options.llmDeps)
  for (const p of clients.problems) ctx.err(`khipu triage: llm unavailable: ${p}`)
  return createLlmJudge(clients, createLlmBudget(ctx.config.maxLlmPerHour))
}

function loadRules(ctx: CliCtx): TriageRuleSet | null {
  const load = loadRulesFile(ctx.config.rulesPath)
  if (load.ok) return load.ruleSet
  ctx.err(load.missing ? `khipu triage: no rules file at ${ctx.config.rulesPath}` : `khipu triage: invalid rules file ${ctx.config.rulesPath}`)
  for (const p of load.problems) ctx.err(`  ${formatProblem(p)}`)
  return null
}

export const runReplay: Handler = async (args, ctx) => {
  const json = args.values['json'] === true
  const raw = args.positionals[0]
  const messageId = parseId(raw)
  if (messageId === null || getMessage(ctx.db(), messageId) === null) return notFound(ctx, 'message', raw ?? '(none)')
  const rulesOnly = args.values['rules-only'] === true
  if (rulesOnly && args.values['save'] === true) {
    ctx.err('khipu triage replay: --save needs a full replay; drop --rules-only')
    return 1
  }
  const set = loadRules(ctx)
  if (set === null) return 1
  const stored = latestEventDecisionForMessage(ctx.db(), messageId)
  const database = ctx.db()
  if (rulesOnly) {
    const message = getMessage(database, messageId)
    const row = previewRow(previewRules(messageId, { database, rules: () => set, config: ctx.config, nowMs: ctx.nowMs }, { skipAgeCheck: true }), message?.sender_name ?? null)
    if (json) printJson(ctx, { message_id: messageId, stored, rules_only: row })
    else {
      ctx.out(stored === null ? 'stored: no decision for this message' : ['stored:', ...decisionBlock(stored)].join('\n'))
      ctx.out(`rules only: ${previewLine(row)}`)
    }
    return 0
  }
  const replay = await evaluateMessage(
    { kind: 'replay', event_id: null, message_id: messageId, replay_of: stored?.id ?? null, skipAgeCheck: true },
    {
      database, rules: () => set, catalog: ctx.catalog, judge: judgeFor(ctx),
      presence: createPresenceProvider(database, ctx.env), config: ctx.config, nowMs: ctx.nowMs,
    },
  )
  const savedId = args.values['save'] === true ? insertDecision(database, replay, Math.floor(ctx.nowMs() / 1000)) : null
  if (json) {
    printJson(ctx, { message_id: messageId, stored, replay, saved_id: savedId })
    return 0
  }
  ctx.out(stored === null ? 'stored: no decision for this message' : ['stored:', ...decisionBlock(stored)].join('\n'))
  ctx.out(['replay:', ...decisionBlock(replay)].join('\n'))
  if (savedId !== null) ctx.out(`saved as decision #${savedId}`)
  return 0
}
