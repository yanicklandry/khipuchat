import { describe, it, expect } from 'vitest'
import { classifyDestination, endpointHost, parseLocalHosts, resolveLlmConfig, type LlmEnv } from '../src/llm-config'
import { LlmError } from '../src/llm-errors'

const KEY = 'sk-secret-key-value-123'

function configError(env: LlmEnv): LlmError {
  try {
    resolveLlmConfig(env)
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected a config error')
}

const muse: LlmEnv = {
  KHIPU_LLM_PROVIDER: 'openai-compatible',
  KHIPU_LLM_BASE_URL: 'https://api.meta.ai/v1/',
  KHIPU_LLM_MODEL: 'muse-spark-1.3',
  KHIPU_LLM_API_KEY: KEY,
}

describe('resolveLlmConfig defaults and precedence (Req 1.1 to 1.4)', () => {
  it('uses local Ollama defaults with an empty env', () => {
    const cfg = resolveLlmConfig({})
    expect(cfg.primary.provider).toBe('ollama')
    expect(cfg.primary.baseUrl).toBe('http://127.0.0.1:11434')
    expect(cfg.primary.model).toBe('qwen2.5')
    expect(cfg.primary.timeoutMs).toBe(60_000)
    expect(cfg.primary.info).toEqual({ provider: 'ollama', model: 'qwen2.5', endpointHost: '127.0.0.1:11434', destination: 'local' })
    expect(cfg.fallback).toBeNull()
    expect(cfg.allowCloud).toBe(false)
    expect(cfg.localHosts).toEqual([])
    expect(cfg.callLog).toEqual({ filePath: null, includeContent: false })
  })

  it('treats empty strings as unset', () => {
    expect(resolveLlmConfig({ KHIPU_LLM_PROVIDER: '', OLLAMA_HOST: '', KHIPU_LLM_MODEL: '  ' }).primary.model).toBe('qwen2.5')
  })

  it('honors OLLAMA_HOST and OLLAMA_MODEL', () => {
    const cfg = resolveLlmConfig({ OLLAMA_HOST: 'http://localhost:9999', OLLAMA_MODEL: 'llama3.1' })
    expect(cfg.primary.baseUrl).toBe('http://localhost:9999')
    expect(cfg.primary.model).toBe('llama3.1')
  })

  it('lets KHIPU_LLM_BASE_URL and KHIPU_LLM_MODEL win over the Ollama settings', () => {
    const cfg = resolveLlmConfig({ OLLAMA_HOST: 'http://localhost:9999', OLLAMA_MODEL: 'llama3.1', KHIPU_LLM_BASE_URL: 'http://127.0.0.1:7000', KHIPU_LLM_MODEL: 'phi4' })
    expect(cfg.primary.baseUrl).toBe('http://127.0.0.1:7000')
    expect(cfg.primary.model).toBe('phi4')
  })

  it('accepts Ollama host forms without a scheme like the ollama client does', () => {
    expect(resolveLlmConfig({ OLLAMA_HOST: 'localhost' }).primary.baseUrl).toBe('http://localhost:11434')
    expect(resolveLlmConfig({ OLLAMA_HOST: ':8080' }).primary.baseUrl).toBe('http://127.0.0.1:8080')
    expect(resolveLlmConfig({ OLLAMA_HOST: '127.0.0.1:11435' }).primary.info.endpointHost).toBe('127.0.0.1:11435')
  })

  it('ignores the API key for Ollama', () => {
    expect(resolveLlmConfig({ KHIPU_LLM_API_KEY: KEY }).primary.apiKey).toBeNull()
  })

  it('builds an openai-compatible cloud endpoint with host-only info', () => {
    const cfg = resolveLlmConfig(muse)
    expect(cfg.primary.provider).toBe('openai-compatible')
    expect(cfg.primary.baseUrl).toBe('https://api.meta.ai/v1')
    expect(cfg.primary.apiKey).toBe(KEY)
    expect(cfg.primary.info).toEqual({ provider: 'openai-compatible', model: 'muse-spark-1.3', endpointHost: 'api.meta.ai', destination: 'cloud' })
  })

  it('reads opt-in, timeout, and call-log settings', () => {
    const cfg = resolveLlmConfig({ ...muse, KHIPU_LLM_ALLOW_CLOUD: '1', KHIPU_LLM_TIMEOUT_MS: '5000', KHIPU_LLM_CALL_LOG: '/tmp/x.jsonl', KHIPU_LLM_LOG_CONTENT: '1' })
    expect(cfg.allowCloud).toBe(true)
    expect(cfg.primary.timeoutMs).toBe(5000)
    expect(cfg.callLog).toEqual({ filePath: '/tmp/x.jsonl', includeContent: true })
  })

  it('treats any opt-in value other than exactly 1 as disabled', () => {
    for (const v of ['true', 'yes', '0', ' 1', '']) {
      expect(resolveLlmConfig({ ...muse, KHIPU_LLM_ALLOW_CLOUD: v }).allowCloud).toBe(false)
    }
  })

  it('wires the Ollama fallback from OLLAMA_* only', () => {
    const cfg = resolveLlmConfig({ ...muse, KHIPU_LLM_FALLBACK: 'ollama', OLLAMA_MODEL: 'llama3.1' })
    expect(cfg.fallback?.provider).toBe('ollama')
    expect(cfg.fallback?.baseUrl).toBe('http://127.0.0.1:11434')
    expect(cfg.fallback?.model).toBe('llama3.1')
    expect(cfg.fallback?.apiKey).toBeNull()
    expect(cfg.fallback?.info.destination).toBe('local')
  })
})

describe('resolveLlmConfig problems (Req 1.5, 1.6, 1.7)', () => {
  it('reports both missing settings for openai-compatible', () => {
    const err = configError({ KHIPU_LLM_PROVIDER: 'openai-compatible' })
    expect(err.kind).toBe('config')
    expect(err.details.problems).toHaveLength(2)
    expect(err.message).toContain('KHIPU_LLM_BASE_URL')
    expect(err.message).toContain('KHIPU_LLM_MODEL')
  })

  it('lists accepted values for an unknown provider', () => {
    const err = configError({ KHIPU_LLM_PROVIDER: 'anthropic' })
    expect(err.message).toContain('ollama')
    expect(err.message).toContain('openai-compatible')
  })

  it.each([
    [{ ...muse, KHIPU_LLM_BASE_URL: 'not a url' }, 'KHIPU_LLM_BASE_URL'],
    [{ ...muse, KHIPU_LLM_BASE_URL: 'ftp://api.meta.ai/v1' }, 'http or https'],
    [{ ...muse, KHIPU_LLM_BASE_URL: `https://user:${KEY}@api.meta.ai/v1` }, 'credentials'],
    [{ ...muse, KHIPU_LLM_TIMEOUT_MS: '0' }, 'KHIPU_LLM_TIMEOUT_MS'],
    [{ ...muse, KHIPU_LLM_TIMEOUT_MS: '1.5' }, 'KHIPU_LLM_TIMEOUT_MS'],
    [{ ...muse, KHIPU_LLM_TIMEOUT_MS: 'abc' }, 'KHIPU_LLM_TIMEOUT_MS'],
    [{ ...muse, KHIPU_LLM_FALLBACK: 'openai' }, 'KHIPU_LLM_FALLBACK'],
    [{ KHIPU_LLM_FALLBACK: 'ollama' }, 'only valid'],
    [{ OLLAMA_HOST: 'ftp://box' }, 'OLLAMA_HOST'],
    [{ ...muse, KHIPU_LLM_BASE_URL: 'https://x.example/openai/v1?api-version=2024-10-21' }, 'query string'],
    [{ ...muse, KHIPU_LLM_BASE_URL: 'https://x.example/v1#frag' }, 'query string'],
  ])('reports a problem for %j', (env, expected) => {
    const err = configError(env)
    expect(err.message).toContain(expected)
  })

  it('collects every problem before throwing', () => {
    const err = configError({ KHIPU_LLM_PROVIDER: 'openai-compatible', KHIPU_LLM_TIMEOUT_MS: '-1', KHIPU_LLM_LOCAL_HOSTS: '*.x' })
    expect(err.details.problems).toHaveLength(4)
  })

  it('never includes the API key in any problem text', () => {
    const envs: LlmEnv[] = [
      { ...muse, KHIPU_LLM_BASE_URL: `https://u:${KEY}@api.meta.ai` },
      { ...muse, KHIPU_LLM_MODEL: undefined },
      { ...muse, KHIPU_LLM_PROVIDER: 'bad' },
      { ...muse, KHIPU_LLM_BASE_URL: `${KEY}` },
    ]
    for (const env of envs) {
      const err = configError(env)
      expect(err.message).not.toContain(KEY)
      for (const p of err.details.problems ?? []) expect(p).not.toContain(KEY)
    }
  })
})

describe('classifyDestination (Req 4.1)', () => {
  it.each([
    ['http://localhost:11434', 'local'],
    ['http://127.0.0.5:11434', 'local'],
    ['http://[::1]:11434', 'local'],
    ['http://10.0.0.2:11434', 'cloud'],
    ['http://192.168.1.4', 'cloud'],
    ['http://ollama:11434', 'cloud'],
    ['https://api.meta.ai/v1', 'cloud'],
    ['http://localhost.evil.com', 'cloud'],
  ])('%s is %s', (url, expected) => {
    expect(classifyDestination(url)).toBe(expected)
  })

  it('endpointHost returns host and port only', () => {
    expect(endpointHost('https://api.meta.ai/v1?x=1')).toBe('api.meta.ai')
    expect(endpointHost('http://127.0.0.1:11434/')).toBe('127.0.0.1:11434')
  })
})

describe('KHIPU_LLM_LOCAL_HOSTS (Req 4.6, 4.7, 7.5)', () => {
  it('parses, lowercases, dedupes, and drops empty entries', () => {
    expect(parseLocalHosts(' Ollama, gpu-box ,,OLLAMA, ')).toEqual({ hosts: ['ollama', 'gpu-box'], problems: [] })
    expect(parseLocalHosts(undefined)).toEqual({ hosts: [], problems: [] })
    expect(parseLocalHosts(' , ')).toEqual({ hosts: [], problems: [] })
  })

  it.each(['*.local', '10.0.0.2', 'ollama:11434', 'http://ollama', 'a..b', 'host/path', '-bad', 'ollama.', '::1', '0x7f.1', '0x08.8.8.8', '2130706433', '127'])(
    'rejects %s with one problem naming the setting',
    (entry) => {
      const { hosts, problems } = parseLocalHosts(`ollama,${entry}`)
      expect(hosts).toEqual(['ollama'])
      expect(problems).toHaveLength(1)
      expect(problems[0]).toContain('KHIPU_LLM_LOCAL_HOSTS')
    },
  )

  it('classifies listed hosts as local regardless of case, exact match only', () => {
    const hosts = ['ollama', 'gpu-box']
    expect(classifyDestination('http://ollama:11434', hosts)).toBe('local')
    expect(classifyDestination('http://GPU-BOX:11434', hosts)).toBe('local')
    expect(classifyDestination('http://ollama.example.com:11434', hosts)).toBe('cloud')
    expect(classifyDestination('https://api.meta.ai/v1', hosts)).toBe('cloud')
    expect(classifyDestination('http://other:11434', hosts)).toBe('cloud')
  })

  it('marks localByOperator only for listed hosts', () => {
    const listed = resolveLlmConfig({ OLLAMA_HOST: 'http://Ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' })
    expect(listed.primary.info.destination).toBe('local')
    expect(listed.primary.localByOperator).toBe(true)
    const loopback = resolveLlmConfig({ KHIPU_LLM_LOCAL_HOSTS: 'ollama' })
    expect(loopback.primary.localByOperator).toBe(false)
    const unlisted = resolveLlmConfig({ OLLAMA_HOST: 'http://ollama:11434' })
    expect(unlisted.primary.info.destination).toBe('cloud')
    expect(unlisted.primary.localByOperator).toBe(false)
  })

  it('applies to the fallback endpoint too', () => {
    const cfg = resolveLlmConfig({ ...muse, KHIPU_LLM_FALLBACK: 'ollama', OLLAMA_HOST: 'http://ollama:11434', KHIPU_LLM_LOCAL_HOSTS: 'ollama' })
    expect(cfg.fallback?.info.destination).toBe('local')
    expect(cfg.fallback?.localByOperator).toBe(true)
    expect(cfg.primary.info.destination).toBe('cloud')
    const without = resolveLlmConfig({ ...muse, KHIPU_LLM_FALLBACK: 'ollama', OLLAMA_HOST: 'http://ollama:11434' })
    expect(without.fallback?.info.destination).toBe('cloud')
  })

  it('reports invalid entries among the configuration problems', () => {
    const err = configError({ KHIPU_LLM_LOCAL_HOSTS: 'ollama,*.lan,10.1.1.1' })
    expect(err.details.problems).toHaveLength(2)
    expect(err.message).toContain("'*.lan'")
    expect(err.message).toContain("'10.1.1.1'")
  })
})
