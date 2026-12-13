import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { executesHere, resolveActionsSettings } from '../src/actions/settings'
import { OK_SCRIPT, FAIL_SCRIPT, SLOW_SCRIPT, NOISY_SCRIPT, openArchive, fakeQueue } from './fixtures/actions-fixtures'

describe('actions settings (Req 1.1, 1.11, 5.4, 11.1)', () => {
  it('has defaults and puts the config next to the archive, independent of the working directory', () => {
    const env = { KHIPU_DB_PATH: '/srv/khipu/data/khipuchat.db' }
    const { settings, warnings } = resolveActionsSettings(env)
    expect(warnings).toEqual([])
    expect(settings).toMatchObject({ disabled: false, autoEnabled: true, pollMs: 5000, retentionDays: 90, profile: 'local', laptopEnabled: false, laptopClaimTtlS: 3600 })
    expect(settings.configPath).toBe('/srv/khipu/data/khipu.actions.json')
  })

  it('takes KHIPU_ACTIONS_CONFIG over the default', () => {
    expect(resolveActionsSettings({ KHIPU_ACTIONS_CONFIG: '/etc/khipu/a.json' }).settings.configPath).toBe('/etc/khipu/a.json')
  })

  it('reads switches and falls back from bad values with a warning naming the setting', () => {
    const { settings, warnings } = resolveActionsSettings({
      KHIPU_ACTIONS: '0', KHIPU_ACTIONS_AUTO: 'off', KHIPU_ACTIONS_POLL_MS: '10', KHIPU_ACTIONS_RETENTION_DAYS: 'x', KHIPU_ACTIONS_LAPTOP_CLAIM_TTL_S: '99999999',
    })
    expect(settings.disabled).toBe(true)
    expect(settings.autoEnabled).toBe(false)
    expect(settings.pollMs).toBe(5000)
    expect(settings.retentionDays).toBe(90)
    expect(settings.laptopClaimTtlS).toBe(3600)
    expect(warnings.join('\n')).toMatch(/KHIPU_ACTIONS_POLL_MS/)
    expect(warnings.join('\n')).toMatch(/KHIPU_ACTIONS_RETENTION_DAYS/)
    expect(warnings.join('\n')).toMatch(/KHIPU_ACTIONS_LAPTOP_CLAIM_TTL_S/)
  })

  it('never puts a secret value in a warning', () => {
    const { warnings } = resolveActionsSettings({ KHIPU_ACTIONS_POLL_MS: 'secret-token-value' })
    expect(warnings.join('\n')).not.toContain('secret-token-value')
  })

  it('ignores KHIPU_ACTIONS_LAPTOP: the laptop milestone is not built', () => {
    const { settings, warnings } = resolveActionsSettings({ KHIPU_ACTIONS_LAPTOP: '1' })
    expect(settings.laptopEnabled).toBe(false)
    expect(warnings.join('\n')).toMatch(/not built yet/)
  })

  it('reads the deployment profile; an unknown one is treated as a server', () => {
    expect(resolveActionsSettings({ KHIPU_DEPLOYMENT: 'server' }).settings.profile).toBe('server')
    const bad = resolveActionsSettings({ KHIPU_DEPLOYMENT: 'cloud' })
    expect(bad.settings.profile).toBe('server')
    expect(bad.warnings).toHaveLength(1)
  })

  it('executes laptop runs only on the local profile (Req 12.1, 12.2)', () => {
    expect(executesHere('server', { profile: 'server' })).toBe(true)
    expect(executesHere('laptop', { profile: 'server' })).toBe(false)
    expect(executesHere('laptop', { profile: 'local' })).toBe(true)
  })
})

describe('action fixtures', () => {
  it('ships executable fixture scripts and runs the success script', () => {
    for (const f of [OK_SCRIPT, FAIL_SCRIPT, SLOW_SCRIPT, NOISY_SCRIPT]) {
      expect(fs.statSync(f).mode & 0o111, path.basename(f)).not.toBe(0)
    }
    const out = execFileSync(OK_SCRIPT, ['a b'], { env: { PATH: '/usr/bin:/bin', KHIPU_RUN_ID: '1' } }).toString()
    expect(out).toContain('ARG=a b')
    expect(out).toContain('KHIPU_RUN_ID=1')
    expect(out).toContain('KHIPU_RESULT_URL=https://example.test/report/1')
  })

  it('opens an archive with the action_runs table and a fake queue', () => {
    const db = openArchive()
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'action_runs'").get()).toBeTruthy()
    const q = fakeQueue()
    expect(q({ origin: 'action-runner', key: 'run:1', urgency: 'normal', title: 't', body: '' })).toMatchObject({ ok: true, created: true })
    expect(q({ origin: 'action-runner', key: 'run:1', urgency: 'normal', title: 't', body: '' })).toMatchObject({ ok: true, created: false })
  })
})
