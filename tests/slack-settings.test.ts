import { describe, it, expect } from 'vitest'
import { resolveSlackSettings, normalizeEntry } from '../src/platforms/slack/settings'

describe('resolveSlackSettings', () => {
  it('uses defaults when nothing is set', () => {
    const { settings, warnings } = resolveSlackSettings({}, {})
    expect(warnings).toEqual([])
    expect(settings).toMatchObject({
      watch: [], exclude: [], watchDms: false, watchedIntervalMs: 60_000, activeIntervalMs: 300_000,
      idleIntervalMs: 3_600_000, activeWindowMs: 7 * 86_400_000, threadWindowMs: 7 * 86_400_000,
      maxThreadChecks: 20, threadScanMs: 120_000, threadScanPages: 1, conversationRefreshMs: 1_800_000, authCheckMs: 1_800_000, recheckMs: 3_600_000,
      cycleBudgetMs: 45_000, backfillDays: null, backfillPagesPerCycle: 5, degradedAfterCycles: 3, teamId: null,
    })
  })

  it('lets the account field win over env and env win over the default', () => {
    const env = { SLACK_WATCHED_INTERVAL_MS: '90000', SLACK_ACTIVE_INTERVAL_MS: '600000' }
    const { settings } = resolveSlackSettings({ SLACK_WATCHED_INTERVAL_MS: '30000' }, env)
    expect(settings.watchedIntervalMs).toBe(30_000)
    expect(settings.activeIntervalMs).toBe(600_000)
    expect(settings.idleIntervalMs).toBe(3_600_000)
  })

  it('normalizes watch and exclude entries', () => {
    const { settings } = resolveSlackSettings({ SLACK_WATCH_CHANNELS: '#08-Expedition, C0123ABCD ,,General', SLACK_EXCLUDE_CHANNELS: '#Random' }, {})
    expect(settings.watch).toEqual(['08-expedition', 'C0123ABCD', 'general'])
    expect(settings.exclude).toEqual(['random'])
    expect(normalizeEntry('D0ABCDEF1')).toBe('D0ABCDEF1')
  })

  it('reads the watch-DMs flag, backfill depth and team ID', () => {
    const { settings } = resolveSlackSettings({ SLACK_WATCH_DMS: 'yes', SLACK_BACKFILL_DAYS: '30', SLACK_TEAM_ID: 'T123' }, {})
    expect(settings.watchDms).toBe(true)
    expect(settings.backfillDays).toBe(30)
    expect(settings.teamId).toBe('T123')
    expect(resolveSlackSettings({ SLACK_BACKFILL_DAYS: '0' }, {}).settings.backfillDays).toBeNull()
  })

  it('falls back to the default and warns for an invalid value', () => {
    const { settings, warnings } = resolveSlackSettings({}, { SLACK_IDLE_INTERVAL_MS: 'abc', SLACK_MAX_THREAD_CHECKS: '-2' })
    expect(settings.idleIntervalMs).toBe(3_600_000)
    expect(settings.maxThreadChecks).toBe(20)
    expect(warnings).toContain('[slack] SLACK_IDLE_INTERVAL_MS=abc is invalid; using 3600000')
    expect(warnings.some((w) => w.includes('SLACK_MAX_THREAD_CHECKS'))).toBe(true)
  })
})
