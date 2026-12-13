// Composes and starts triage inside the daemon process (Req 1.10 to 1.12, 8.5, 9.4, 9.5,
// 13.1, 13.5). Called only by the triage service entry and by tests, never by watch.ts.
import { getDb } from '../db'
import * as eventBus from '../event-bus'
import type { LlmFactoryDeps } from '../llm-factory'
import { defaultActionCatalog, type ActionCatalog } from './action-catalog'
import { getChatInfo } from './archive-reads'
import { resolveTriageConfig } from './config'
import { createTriageConsumer, type EventBusPort } from './consumer'
import { createPresenceProvider } from './context'
import { pruneDecisions } from './decision-store'
import { createJudgeClients, createLlmJudge } from './judge'
import { createLlmBudget } from './llm-budget'
import { evaluateMessage, type PipelineDeps } from './pipeline'
import { formatProblem } from './rules-parse'
import { createRulesSource, loadRulesFile } from './rules-source'
import type { ChatInfo, DecisionDraft } from './types'

export interface StartTriageOptions {
  readonly env?: NodeJS.ProcessEnv
  /** ctx.shared.actionCatalog from the triage service entry (D12); default defaultActionCatalog() (empty) */
  readonly actionCatalog?: ActionCatalog
  readonly llmDeps?: LlmFactoryDeps
  /** default the event-bus module */
  readonly bus?: EventBusPort
  readonly log?: (line: string) => void
  readonly nowMs?: () => number
  /** default 10000 */
  readonly stopGraceMs?: number
}

export interface TriageHandle {
  readonly rulesPath: string
  readonly rulesVersion: () => string
  drain(): Promise<number>
  /** idempotent; consumer stop (in-flight evaluation awaited at most graceMs) plus retention timer cleared */
  stop(graceMs?: number): Promise<void>
}

export const TRIAGE_RETENTION_INTERVAL_MS = 3_600_000
const DAY_S = 86_400

/** One line per decision: ids, source, outcome, timing. Never message text, answers, or presence. */
export function formatDecisionLogLine(draft: DecisionDraft, decisionId: number, chat: ChatInfo | null): string {
  const where = chat === null ? 'unknown chat' : `${chat.platform}/${chat.account} ${chat.name}`
  const v = draft.verdict
  return `[triage] event ${draft.event_id ?? '-'} ${where}: ${draft.outcome} ${v.important ? 'important' : 'not important'} ${v.urgency}`
    + ` rule=${draft.rule_id ?? 'default'} model=${draft.llm?.model ?? 'none'} ${Math.round(draft.latency_ms)} ms decision=${decisionId}`
}

export function startTriage(options: StartTriageOptions = {}): TriageHandle | null {
  const env = options.env ?? process.env
  const log = options.log ?? ((line: string) => { console.log(line) })
  const nowMs = options.nowMs ?? Date.now
  const { config, warnings } = resolveTriageConfig(env)
  for (const w of warnings) log(w)
  if (config.disabled) {
    log('[triage] disabled (KHIPU_TRIAGE=0)')
    return null
  }
  const load = loadRulesFile(config.rulesPath)
  if (!load.ok && load.missing) {
    log(`[triage] disabled (no rules file at ${config.rulesPath})`)
    return null
  }
  if (!load.ok) {
    for (const p of load.problems) log(`[triage] rules problem ${formatProblem(p)}`)
    log('[triage] disabled (invalid rules file)')
    return null
  }
  const database = getDb()
  const rules = createRulesSource(config.rulesPath, load.ruleSet, { log })
  const clients = createJudgeClients(env, config, options.llmDeps)
  for (const problem of clients.problems) log(`[triage] llm unavailable: ${problem}`)
  const deps: PipelineDeps = {
    database,
    rules: () => rules.current(),
    catalog: options.actionCatalog ?? defaultActionCatalog(),
    judge: createLlmJudge(clients, createLlmBudget(config.maxLlmPerHour)),
    presence: createPresenceProvider(database, env),
    config,
    nowMs,
  }
  const consumer = createTriageConsumer({
    bus: options.bus ?? eventBus,
    database,
    evaluate: (input) => evaluateMessage(input, deps),
    onDecision: (draft, id) => { log(formatDecisionLogLine(draft, id, chatOfMessage(draft.message_id))) },
    pollMs: config.pollMs,
    nowS: () => Math.floor(nowMs() / 1000),
    log,
    rulesVersion: () => rules.current().fingerprint,
    stopGraceMs: options.stopGraceMs,
  })
  function chatOfMessage(messageId: number): ChatInfo | null {
    const row = database.prepare('SELECT chat_id FROM messages WHERE id = ?').get(messageId) as { chat_id: number } | undefined
    return row === undefined ? null : getChatInfo(database, row.chat_id)
  }
  const prune = (): void => {
    try {
      const n = pruneDecisions(database, Math.floor(nowMs() / 1000) - config.retentionDays * DAY_S)
      if (n > 0) log(`[triage] pruned ${n} decisions older than ${config.retentionDays} days`)
    } catch (err) {
      log(`[triage] retention error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  prune()
  const timer = setInterval(prune, TRIAGE_RETENTION_INTERVAL_MS)
  timer.unref()
  consumer.start()
  log(`[triage] started: rules ${config.rulesPath} version ${load.ruleSet.fingerprint}, ${load.ruleSet.rules.length} rules`)
  let stopped: Promise<void> | null = null
  return {
    rulesPath: config.rulesPath,
    rulesVersion: () => rules.current().fingerprint,
    drain: () => consumer.drain(),
    stop(graceMs) {
      if (stopped === null) {
        clearInterval(timer)
        stopped = consumer.stop(graceMs)
      }
      return stopped
    },
  }
}
