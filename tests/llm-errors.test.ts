import { describe, it, expect } from 'vitest'
import { LlmError, LLM_ERROR_KINDS, describeLlmError, isFallbackEligible, isLlmError, type LlmErrorKind } from '../src/llm-errors'
import type { LlmProviderInfo } from '../src/llm-types'

const cloud: LlmProviderInfo = { provider: 'openai-compatible', model: 'muse-spark-1.3', endpointHost: 'api.meta.ai', destination: 'cloud' }
const local: LlmProviderInfo = { provider: 'ollama', model: 'qwen2.5', endpointHost: '127.0.0.1:11434', destination: 'local' }

describe('LlmError', () => {
  it('carries exactly one kind and its details', () => {
    const err = new LlmError('rate_limited', 'slow down', { status: 429 })
    expect(err).toBeInstanceOf(Error)
    expect(isLlmError(err)).toBe(true)
    expect(err.kind).toBe('rate_limited')
    expect(err.details.status).toBe(429)
    expect(isLlmError(new Error('x'))).toBe(false)
  })

  it('defines the thirteen categories of Req 6.1', () => {
    expect(LLM_ERROR_KINDS).toHaveLength(13)
  })
})

describe('isFallbackEligible (Req 7.1, 7.2)', () => {
  const eligible: LlmErrorKind[] = ['unreachable', 'timeout', 'server', 'rate_limited', 'auth', 'permission_denied']
  it.each(LLM_ERROR_KINDS)('%s', (kind) => {
    expect(isFallbackEligible(kind)).toBe(eligible.includes(kind))
  })
})

describe('describeLlmError (Req 6.5, 1.7)', () => {
  it.each(LLM_ERROR_KINDS)('%s names provider, host, and model for cloud and local', (kind) => {
    for (const info of [cloud, local]) {
      const msg = describeLlmError(new LlmError(kind, 'boom'), info)
      expect(msg).toContain(info.provider)
      expect(msg).toContain(info.endpointHost)
      expect(msg).toContain(info.model)
    }
  })

  it('lists config problems each naming the setting', () => {
    const err = new LlmError('config', 'invalid LLM settings', { problems: ['KHIPU_LLM_MODEL: required', 'KHIPU_LLM_BASE_URL: required'] })
    const msg = describeLlmError(err, cloud)
    expect(msg).toContain('KHIPU_LLM_MODEL')
    expect(msg).toContain('KHIPU_LLM_BASE_URL')
  })

  it('cloud_not_allowed names the opt-in and, for Ollama, the remote OLLAMA_HOST migration (Req 4.5)', () => {
    const remoteOllama: LlmProviderInfo = { ...local, endpointHost: 'gpu-box:11434', destination: 'cloud' }
    expect(describeLlmError(new LlmError('cloud_not_allowed', 'blocked'), cloud)).toContain('KHIPU_LLM_ALLOW_CLOUD=1')
    const msg = describeLlmError(new LlmError('cloud_not_allowed', 'blocked'), remoteOllama)
    expect(msg).toContain('KHIPU_LLM_ALLOW_CLOUD=1')
    expect(msg).toContain('OLLAMA_HOST')
    expect(msg).toContain('gpu-box:11434')
  })

  it('gives a concrete next step for unreachable, auth, region, and model-not-found', () => {
    expect(describeLlmError(new LlmError('unreachable', 'x'), local)).toContain('ollama serve')
    expect(describeLlmError(new LlmError('unreachable', 'x'), cloud)).toContain('KHIPU_LLM_BASE_URL')
    expect(describeLlmError(new LlmError('auth', 'x'), cloud)).toContain('KHIPU_LLM_API_KEY')
    const region = describeLlmError(new LlmError('permission_denied', 'x'), cloud)
    expect(region).toContain('region')
    expect(region).toContain('KHIPU_LLM_FALLBACK=ollama')
    expect(describeLlmError(new LlmError('model_not_found', 'x'), local)).toContain('ollama pull qwen2.5')
    expect(describeLlmError(new LlmError('model_not_found', 'x'), cloud)).toContain('KHIPU_LLM_MODEL')
  })

  it('mentions the primary failure on a fallback failure', () => {
    const msg = describeLlmError(new LlmError('unreachable', 'fallback failed', { primaryKind: 'server' }), local)
    expect(msg).toMatch(/primary/i)
    expect(msg).toContain('server error')
  })

  it('describes the provider that failed, not the client, when the error carries info (review finding 3)', () => {
    const msg = describeLlmError(new LlmError('unreachable', 'fallback failed', { info: local, primaryKind: 'server' }), cloud)
    expect(msg).toContain('ollama at 127.0.0.1:11434')
    expect(msg).toContain('ollama serve')
    expect(msg).not.toContain('api.meta.ai')
  })

  it('gives a usable hint for an IP OLLAMA_HOST (review finding 9)', () => {
    const ip: LlmProviderInfo = { ...local, endpointHost: '0.0.0.0:11434', destination: 'cloud' }
    const msg = describeLlmError(new LlmError('cloud_not_allowed', 'blocked'), ip)
    expect(msg).toContain('OLLAMA_HOST=http://127.0.0.1:11434')
    expect(msg).toContain('IP addresses cannot be listed')
  })

  it('wraps a non-LlmError as a server error', () => {
    const msg = describeLlmError(new Error('weird'), cloud)
    expect(msg).toContain('weird')
    expect(msg).toContain('server error')
  })
})
