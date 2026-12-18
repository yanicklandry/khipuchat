// Composes and starts triage inside the daemon process (Req 1.10 to 1.12, 8.5, 9.4, 9.5,
// 13.1, 13.5). Called only by the triage service entry and by tests, never by watch.ts.
import { getDb } from '../db'
import * as eventBus from '../event-bus'
import type { LlmFactoryDeps } from '../llm-factory'
import { defaultActionCatalog, snapshotCatalog, type ActionCatalog, type ActionDescriptor } from './action-catalog'
import { getChatInfo } from './archive-reads'
import { resolveTriageConfig } from './config'
import { TRIAGE_CONSUMER, createTriageConsumer, type EventBusPort } from './consumer'
import { createPresenceProvider } from './context'
import { pruneDecisions } from './decision-store'
import { createJudgeClients, createLlmJudge } from './judge'
import { createLlmBudget } from './llm-budget'
import { evaluateMessage, type PipelineDeps } from './pipeline'
import { formatProblem } from './rules-parse'
import { archivePluginPlatforms, namesPluginPlatforms, unknownPlatformWarnings } from './rules-platforms'
import { createRulesSource, loadRulesFile } from './rules-source'
import type { ChatInfo, DecisionDraft, TriageRuleSet } from './types'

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

/**
 * Logs catalog problems once each (Req 8.6): a read failure or a dropped descriptor would
 * otherwise only show up as decision notes.
 */
export function loggingCatalog(inner: ActionCatalog, log: (line: string) => void): ActionCatalog {
  const seen = new Set<string>()
  const once = (problem: string): void => {
    if (seen.has(problem)) return
    seen.add(problem)
    log(`[triage] ${problem}`)
  }
  return {
    listActions(): readonly ActionDescriptor[] {
      let list: readonly ActionDescriptor[]
      try {
        list = inner.listActions()
      } catch (err) {
        once(`action catalog could not be read: ${err instanceof Error ? err.message : String(err)}`)
        throw err
      }
      for (const problem of snapshotCatalog({ listActions: () => list }).problems) once(problem)
      return list
    },
  }
}

/**
 * Logs unknown plugin platform ids once per rules version (at start and after each reload).
 * A lookup error is logged once per rules version, the rules are used as they are, and the next
 * call checks again quietly.
 */
export function platformWarningLogger(knownPlugins: () => ReadonlySet<string>, log: (line: string) => void): (set: TriageRuleSet) => void {
  let checked: string | null = null
  let failedFor: string | null = null
  return (set) => {
    if (set.fingerprint === checked) return
    if (!namesPluginPlatforms(set)) { checked = set.fingerprint; return }
    try {
      const warnings = unknownPlatformWarnings(set, knownPlugins())
      checked = set.fingerprint
      for (const w of warnings) log(`[triage] warning: ${w}`)
    } catch (err) {
      if (failedFor === set.fingerprint) return
      failedFor = set.fingerprint
      log(`[triage] could not check rule platforms: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

export function startTriage(options: StartTriageOptions = {}): TriageHandle | null {
  const env = options.env ?? process.env
  const log = options.log ?? ((line: string) => { console.log(line) })
  const nowMs = options.nowMs ?? Date.now
  const bus = options.bus ?? eventBus
  const { config, warnings } = resolveTriageConfig(env)
  for (const w of warnings) log(w)
  /** Off: drop the triage cursor so event retention is not held back (Req 13.1). */
  const disabled = (why: string): null => {
    log(`[triage] disabled (${why})`)
    try {
      if (bus.removeConsumer?.(TRIAGE_CONSUMER) === true) log('[triage] released its event cursor; triage starts from new events when enabled again')
    } catch (err) {
      log(`[triage] could not release its event cursor: ${err instanceof Error ? err.message : String(err)}`)
    }
    return null
  }
  if (config.disabled) return disabled('KHIPU_TRIAGE=0')
  const load = loadRulesFile(config.rulesPath)
  if (!load.ok && load.missing) return disabled(`no rules file at ${config.rulesPath}`)
  if (!load.ok) {
    for (const p of load.problems) log(`[triage] rules problem ${formatProblem(p)}`)
    return disabled('invalid rules file')
  }
  const database = getDb()
  const rules = createRulesSource(config.rulesPath, load.ruleSet, { log })
  const checkPlatforms = platformWarningLogger(() => archivePluginPlatforms(database), log)
  const currentRules = (): TriageRuleSet => {
    const set = rules.current()
    checkPlatforms(set)
    return set
  }
  checkPlatforms(load.ruleSet)
  const clients = createJudgeClients(env, config, options.llmDeps)
  for (const problem of clients.problems) log(`[triage] llm unavailable: ${problem}`)
  const deps: PipelineDeps = {
    database,
    rules: currentRules,
    catalog: loggingCatalog(options.actionCatalog ?? defaultActionCatalog(), log),
    judge: createLlmJudge(clients, createLlmBudget(config.maxLlmPerHour)),
    presence: createPresenceProvider(database, env),
    config,
    nowMs,
  }
  const consumer = createTriageConsumer({
    bus,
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
