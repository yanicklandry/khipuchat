import { describe, it, expect } from 'vitest'
import * as path from 'node:path'
import { resolveTriageConfig } from '../src/triage/config'

const fakeResolve = (name: string, envVar: string, opts: { env: NodeJS.ProcessEnv }): string =>
  opts.env[envVar] ?? path.join('/archive/dir', name)

describe('resolveTriageConfig (Req 1.4, 1.12, 1.13, 2.1, 5.3, 7.3, 7.6, 9.5)', () => {
  it('uses every default with no settings', () => {
    const { config, warnings } = resolveTriageConfig({}, { resolveDataFile: fakeResolve })
    expect(config).toEqual({
      disabled: false,
      rulesPath: '/archive/dir/khipu.triage.json',
      pollMs: 30_000,
      maxAgeS: 24 * 3600,
      contextMessages: 10,
      maxLlmPerHour: 120,
      localOnly: false,
      retentionDays: 90,
    })
    expect(warnings).toEqual([])
  })

  it('applies each valid override', () => {
    const { config, warnings } = resolveTriageConfig({
      KHIPU_TRIAGE: '0',
      KHIPU_TRIAGE_CONFIG: '/etc/rules.json',
      KHIPU_TRIAGE_POLL_MS: '5000',
      KHIPU_TRIAGE_MAX_AGE_HOURS: '2',
      KHIPU_TRIAGE_CONTEXT_MESSAGES: '0',
      KHIPU_TRIAGE_MAX_LLM_PER_HOUR: '0',
      KHIPU_TRIAGE_LOCAL_ONLY: '1',
      KHIPU_TRIAGE_RETENTION_DAYS: '7',
    }, { resolveDataFile: fakeResolve })
    expect(config).toEqual({
      disabled: true, rulesPath: '/etc/rules.json', pollMs: 5000, maxAgeS: 7200, contextMessages: 0,
      maxLlmPerHour: 0, localOnly: true, retentionDays: 7,
    })
    expect(warnings).toEqual([])
  })

  it('warns once per invalid value, naming the setting, and keeps the default', () => {
    const { config, warnings } = resolveTriageConfig({
      KHIPU_TRIAGE_POLL_MS: '10',
      KHIPU_TRIAGE_MAX_AGE_HOURS: 'abc',
      KHIPU_TRIAGE_CONTEXT_MESSAGES: '51',
      KHIPU_TRIAGE_MAX_LLM_PER_HOUR: '-1',
      KHIPU_TRIAGE_LOCAL_ONLY: 'maybe',
      KHIPU_TRIAGE_RETENTION_DAYS: '1.5',
    }, { resolveDataFile: fakeResolve })
    expect(config.pollMs).toBe(30_000)
    expect(config.maxAgeS).toBe(86_400)
    expect(config.contextMessages).toBe(10)
    expect(config.maxLlmPerHour).toBe(120)
    expect(config.localOnly).toBe(false)
    expect(config.retentionDays).toBe(90)
    expect(warnings).toHaveLength(6)
    for (const name of ['POLL_MS', 'MAX_AGE_HOURS', 'CONTEXT_MESSAGES', 'MAX_LLM_PER_HOUR', 'LOCAL_ONLY', 'RETENTION_DAYS']) {
      expect(warnings.filter((w) => w.includes(`KHIPU_TRIAGE_${name}=`))).toHaveLength(1)
    }
  })

  it('resolves the rules file next to the archive, not the working directory, through resolveDataFile', () => {
    const env = { KHIPU_DB_PATH: '/srv/khipu/data/khipuchat.db' }
    const { config } = resolveTriageConfig(env)
    expect(config.rulesPath).toBe('/srv/khipu/data/khipu.triage.json')
    expect(config.rulesPath.startsWith(process.cwd())).toBe(false)
  })

  it('lets KHIPU_TRIAGE_CONFIG win over the default and ignores the former KHIPU_TRIAGE_RULES', () => {
    const env = { KHIPU_DB_PATH: '/srv/khipu/data/khipuchat.db', KHIPU_TRIAGE_CONFIG: '/opt/my-rules.json', KHIPU_TRIAGE_RULES: '/old.json' }
    expect(resolveTriageConfig(env).config.rulesPath).toBe('/opt/my-rules.json')
    expect(resolveTriageConfig({ KHIPU_DB_PATH: '/a/b.db', KHIPU_TRIAGE_RULES: '/old.json' }).config.rulesPath).toBe('/a/khipu.triage.json')
  })
})
