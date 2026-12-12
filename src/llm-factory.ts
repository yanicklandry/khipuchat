// The only public constructor of a configured LLM client (llm-provider Req 1.1 to 1.6, 4.8, 7.5).
// Configuration errors throw here; gate errors throw at call time so `info` is known for messages.
//
// Downstream contract (triage-agent): `createLlmClientFromEnv()` then
// `chatStructured<Verdict>({ messages, schema: { name: 'triage_verdict', schema }, purpose: 'triage' })`,
// branching on `LlmError.kind`. A local-only rule builds a second client with
// `createLlmClientFromEnv(localOnlyLlmEnv(env))`; a compose sibling (`OLLAMA_HOST=http://ollama:11434`)
// is local only when `KHIPU_LLM_LOCAL_HOSTS=ollama` is set (decision D10).
import { createCallLogSink, type CallLogSink } from './llm-call-log'
import { createLlmClient, type LlmClientOptions } from './llm-client'
import { resolveLlmConfig, type LlmEndpointConfig, type LlmEnv } from './llm-config'
import { withFallback } from './llm-fallback'
import { createOllamaTransport, type OllamaChatPort } from './llm-ollama'
import { createOpenAiCompatibleTransport } from './llm-openai-compatible'
import type { LlmClient, LlmTransport } from './llm-types'

export interface LlmFactoryDeps {
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly ollamaClient?: OllamaChatPort
  readonly sink?: CallLogSink
  readonly writeStderr?: (line: string) => void
}

/**
 * The env for a local-only client: the Ollama provider on OLLAMA_HOST / OLLAMA_MODEL, with every
 * setting that could point it elsewhere removed. Overriding only KHIPU_LLM_PROVIDER is NOT enough:
 * KHIPU_LLM_BASE_URL / KHIPU_LLM_MODEL win over OLLAMA_* (Req 1.3) and would reach the cloud model,
 * and KHIPU_LLM_ALLOW_CLOUD would let it through. Without the opt-in, a non-local OLLAMA_HOST is
 * refused by the gate unless listed in KHIPU_LLM_LOCAL_HOSTS.
 */
export function localOnlyLlmEnv(env: LlmEnv = process.env): LlmEnv {
  const out: Record<string, string | undefined> = { ...env, KHIPU_LLM_PROVIDER: 'ollama' }
  for (const name of ['KHIPU_LLM_BASE_URL', 'KHIPU_LLM_MODEL', 'KHIPU_LLM_API_KEY', 'KHIPU_LLM_FALLBACK', 'KHIPU_LLM_ALLOW_CLOUD']) {
    delete out[name]
  }
  return out
}

export function createLlmClientFromEnv(env: LlmEnv = process.env, deps: LlmFactoryDeps = {}): LlmClient {
  const config = resolveLlmConfig(env)
  const writeStderr = deps.writeStderr ?? ((line: string) => { process.stderr.write(line) })
  const sink = deps.sink ?? createCallLogSink({ filePath: config.callLog.filePath }, { writeStderr })
  const options: LlmClientOptions = { allowCloud: config.allowCloud, sink, includeContent: config.callLog.includeContent }

  const transportFor = (endpoint: LlmEndpointConfig): LlmTransport =>
    endpoint.provider === 'ollama'
      ? createOllamaTransport(endpoint, { client: deps.ollamaClient, fetch: deps.fetch })
      : createOpenAiCompatibleTransport(endpoint, { fetch: deps.fetch, sleep: deps.sleep })

  // Req 4.8: announce every endpoint that is local only because the operator listed its host.
  for (const endpoint of [config.primary, config.fallback]) {
    if (endpoint?.localByOperator) {
      writeStderr(`khipu: llm endpoint ${endpoint.info.endpointHost} treated as local via KHIPU_LLM_LOCAL_HOSTS (no cloud opt-in, no call log)\n`)
    }
  }

  const primary = createLlmClient(transportFor(config.primary), options)
  if (config.fallback === null) return primary
  return withFallback(primary, createLlmClient(transportFor(config.fallback), options), { writeStderr })
}
