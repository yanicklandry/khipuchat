// Model routing and error mapping for the judgment (Req 5.9, 6.3, 7.2 to 7.7, 8.4, 8.5).
// Clients come only from llm-provider's factory; a local-only client is built from
// localOnlyLlmEnv(env) so no OpenAI-compatible setting or fallback can reach it.
import { createLlmClientFromEnv, localOnlyLlmEnv, type LlmFactoryDeps } from '../llm-factory'
import type { LlmEnv } from '../llm-config'
import { isLlmError } from '../llm-errors'
import type { LlmClient, LlmProviderInfo } from '../llm-types'
import type { TriageConfig } from './config'
import type { TriageContext } from './context'
import type { LlmBudget } from './llm-budget'
import { buildJudgeMessages } from './prompt'
import type { JudgeFailure, LlmRouting, LlmServedInfo } from './types'
import { buildVerdictSchema, type LlmVerdictAnswer } from './verdict-schema'

export interface JudgeClients {
  /** null when global local-only is set or construction failed */
  readonly default: LlmClient | null
  readonly localOnly: LlmClient | null
  /** KHIPU_TRIAGE_LOCAL_ONLY: every judgment uses the local-only client */
  readonly forceLocalOnly: boolean
  /** construction problems, no secrets */
  readonly problems: readonly string[]
}

export type JudgeOutcome =
  | { readonly ok: true; readonly answer: LlmVerdictAnswer; readonly raw: string; readonly served: LlmServedInfo }
  | { readonly ok: false; readonly failure: JudgeFailure; readonly served: LlmServedInfo | null }

export interface LlmJudge {
  judge(ctx: TriageContext, routing: LlmRouting, nowMs: number): Promise<JudgeOutcome>
}

function build(label: string, env: LlmEnv, deps: LlmFactoryDeps | undefined, problems: string[]): LlmClient | null {
  try {
    return createLlmClientFromEnv(env, deps)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    problems.push(`${label} model client: ${message}`)
    return null
  }
}

export function createJudgeClients(env: LlmEnv, config: TriageConfig, deps?: LlmFactoryDeps): JudgeClients {
  const problems: string[] = []
  const localOnly = build('local-only', localOnlyLlmEnv(env), deps, problems)
  const fallback = config.localOnly ? null : build('default', env, deps, problems)
  return { default: fallback, localOnly, forceLocalOnly: config.localOnly, problems }
}

const failedInfo = (info: LlmProviderInfo | undefined): LlmServedInfo | null => info === undefined ? null : {
  provider: info.provider, model: info.model, destination: info.destination, attempts: 0, prompt_tokens: null, completion_tokens: null,
}

export function createLlmJudge(clients: JudgeClients, budget: LlmBudget): LlmJudge {
  return {
    async judge(ctx, routing, nowMs) {
      const client = clients.forceLocalOnly || routing === 'local-only' ? clients.localOnly : clients.default
      if (client === null) return { ok: false, failure: 'llm_unavailable', served: null }
      if (!budget.tryConsume(nowMs)) return { ok: false, failure: 'budget_exceeded', served: null }
      try {
        const result = await client.chatStructured<LlmVerdictAnswer>({
          messages: buildJudgeMessages(ctx),
          schema: buildVerdictSchema(ctx.actions),
          purpose: 'triage',
          temperature: 0,
        })
        const s = result.servedBy
        return {
          ok: true,
          answer: result.value,
          raw: result.raw,
          served: {
            provider: s.provider, model: s.model, destination: s.destination, attempts: result.attempts,
            prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens,
          },
        }
      } catch (err) {
        if (isLlmError(err)) return { ok: false, failure: err.kind, served: failedInfo(err.details.info ?? client.info) }
        return { ok: false, failure: 'server', served: failedInfo(client.info) }
      }
    },
  }
}
