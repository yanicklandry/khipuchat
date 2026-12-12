import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveLlmConfig, type LlmEnv } from '../src/llm-config'
import { ASK_USAGE } from '../src/ask-usage'

// Keeps the operator documentation in step with the settings the LLM layer actually reads (Req 9).

const ROOT = path.resolve(__dirname, '..')
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')
const TEMPLATE = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')

/** Every env name resolveLlmConfig reads, collected through a recording proxy. */
function settingsRead(): string[] {
  const seen = new Set<string>()
  const record = (base: LlmEnv): LlmEnv => new Proxy({ ...base }, {
    get(target, key) {
      if (typeof key !== 'string') return undefined
      seen.add(key)
      return target[key]
    },
  })
  resolveLlmConfig(record({}))
  resolveLlmConfig(record({ KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_BASE_URL: 'https://api.meta.ai/v1', KHIPU_LLM_MODEL: 'm', KHIPU_LLM_FALLBACK: 'ollama' }))
  return [...seen].sort()
}

describe('LLM settings documentation (Req 9.1, 9.4)', () => {
  const settings = settingsRead()
  const khipuSettings = settings.filter((s) => s.startsWith('KHIPU_LLM_'))

  it('reads the ten documented KHIPU_LLM settings plus the legacy Ollama ones', () => {
    expect(khipuSettings).toHaveLength(10)
    expect(settings).toEqual(expect.arrayContaining(['OLLAMA_HOST', 'OLLAMA_MODEL']))
  })

  it.each(settingsRead().filter((s) => s.startsWith('KHIPU_LLM_')))('%s is commented out in .env.example, in the README, and in ask usage', (name) => {
    expect(TEMPLATE).toMatch(new RegExp(`^# ${name}=`, 'm'))
    expect(TEMPLATE).not.toMatch(new RegExp(`^${name}=`, 'm'))
    expect(README).toContain(`\`${name}\``)
    expect(ASK_USAGE).toContain(name)
  })

  it('keeps the template on local-only defaults', () => {
    expect(TEMPLATE).toMatch(/^# KHIPU_LLM_PROVIDER=ollama$/m)
    expect(TEMPLATE).toMatch(/^# KHIPU_LLM_ALLOW_CLOUD=0$/m)
    expect(TEMPLATE).toMatch(/^# KHIPU_LLM_API_KEY=$/m)
  })
})

describe('cloud flow documentation (Req 9.1 to 9.3, 9.5, 9.6)', () => {
  it('documents the Muse Spark endpoint and model', () => {
    expect(README).toContain('https://api.meta.ai/v1')
    expect(README).toContain('muse-spark-1.3')
  })

  it('states what the opt-in sends, the Contributor-mode training warning, and the region caveat', () => {
    expect(README).toMatch(/content that the caller selects/)
    expect(README).toMatch(/Contributor-mode models .* permit Meta to train/)
    expect(README).toMatch(/geographic use policy/)
    expect(README).toContain('KHIPU_LLM_FALLBACK=ollama')
  })

  it('documents the local-hosts format, compose example, and the operator assertion', () => {
    expect(README).toMatch(/Hostnames only/)
    expect(README).toContain('KHIPU_LLM_LOCAL_HOSTS=ollama')
    expect(README).toMatch(/assert that it is a private destination under your control/)
    expect(README).toMatch(/neither gated by `KHIPU_LLM_ALLOW_CLOUD` nor recorded in the call log/)
  })

  it('documents the API key file form', () => {
    expect(README).toContain('KHIPU_LLM_API_KEY_FILE')
    expect(TEMPLATE).toContain('KHIPU_LLM_API_KEY_FILE')
  })
})
