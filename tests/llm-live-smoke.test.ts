import { describe, it, expect } from 'vitest'
import { createLlmClientFromEnv } from '../src/llm-factory'
import type { CallLogEntry } from '../src/llm-call-log'

// Opt-in live smoke test against the configured OpenAI-compatible provider (llm-provider task 5.2).
// SKIPPED unless KHIPU_LLM_LIVE_TEST=1 and a real key are set: it sends two tiny synthetic prompts
// (no archive content) to the real provider. Owner gate: run it yourself, for example
//   KHIPU_LLM_LIVE_TEST=1 KHIPU_LLM_PROVIDER=openai-compatible KHIPU_LLM_BASE_URL=https://api.meta.ai/v1 \
//   KHIPU_LLM_MODEL=muse-spark-1.3 KHIPU_LLM_API_KEY=... KHIPU_LLM_ALLOW_CLOUD=1 \
//   npx vitest run tests/llm-live-smoke.test.ts
// It settles the design's open items: usage field names and whether max_tokens is accepted.

const live = process.env['KHIPU_LLM_LIVE_TEST'] === '1' && (process.env['KHIPU_LLM_API_KEY'] ?? '') !== ''

describe.skipIf(!live)('live provider smoke test (opt-in)', () => {
  const entries: CallLogEntry[] = []
  const client = live ? createLlmClientFromEnv(process.env, { sink: { write: (e) => { entries.push(e) } } }) : null

  it('answers a tiny chat with an output-token limit and reports usage', async () => {
    const res = await client!.chat({ messages: [{ role: 'user', content: 'Reply with the single word: pong' }], maxOutputTokens: 16, purpose: 'live-smoke' })
    expect(res.message.content.toLowerCase(), 'max_tokens accepted and an answer returned').toContain('pong')
    expect(res.usage.promptTokens, 'usage.prompt_tokens populated').not.toBeNull()
    expect(res.usage.completionTokens, 'usage.completion_tokens populated').not.toBeNull()
  }, 60_000)

  it('returns a schema-valid structured answer', async () => {
    const res = await client!.chatStructured<{ ok: boolean }>({
      messages: [{ role: 'user', content: 'Return a JSON object with ok set to true.' }],
      schema: { name: 'smoke', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
      purpose: 'live-smoke',
    })
    expect(res.value.ok).toBe(true)
    expect(entries.length).toBeGreaterThan(0)
  }, 60_000)
})
