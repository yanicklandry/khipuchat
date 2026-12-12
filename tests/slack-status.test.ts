import { describe, it, expect } from 'vitest'
import * as path from 'node:path'
import { initDb, upsertChat } from '../src/db'
import { recordAccountHealth } from '../src/account-health'
import { createSlackStateStore } from '../src/platforms/slack/state-store'
import { collectSlackStatus, renderSlackStatus } from '../src/platforms/slack/status'
import { parseSlackCliArgs } from '../src/platforms/slack/cli'
import { resolveCommand } from '../src/khipu'
import type { AccountRegistry } from '../src/account-registry'

const TOKEN = 'xoxc-1-2-3-statusfake'
const COOKIE = 'xoxd-statuscookie'
const registry: AccountRegistry = {
  listAccounts: (p) => (p === 'slack' ? ['healthy', 'broken', 'fresh'] : []),
  credentialsFor: (_p, a) => ({ name: a, fields: { SLACK_USER_TOKEN: TOKEN, SLACK_COOKIE: COOKIE, SLACK_WATCH_CHANNELS: 'ops' } }),
}

describe('khipu slack status', () => {
  it('renders health, tiers and history progress for healthy, needs re-auth and unchecked accounts without secrets', () => {
    const db = initDb(':memory:')
    const store = createSlackStateStore(db)
    const now = 1_700_000_000_000
    store.saveIdentity({ account: 'healthy', teamId: 'T1', teamName: 'Acme', url: '', userId: 'U', userName: 'me', enterpriseId: null, backend: 'session', fingerprint: 'f', verifiedAt: now })
    for (const [id, name] of [['C1', 'ops'], ['C2', 'random']]) {
      const chatId = upsertChat({ external_id: id, account: 'healthy', name, type: 'channel', username: null, platform: 'slack' })
      store.upsertChannel('healthy', id, chatId, { cursorTs: '1690000000.000000', backfillDone: id === 'C1' })
    }
    recordAccountHealth(db, { platform: 'slack', account: 'healthy', status: 'ok', now: now / 1000 })
    recordAccountHealth(db, { platform: 'slack', account: 'broken', status: 'needs_reauth', reason: 'invalid_auth', now: now / 1000 })
    const rows = collectSlackStatus(db, registry, now, {})
    expect(rows[0]).toMatchObject({ workspace: 'Acme', backend: 'session', tiers: { watched: 1, active: 0, idle: 1, excluded: 0 }, backfill: { done: 1, total: 2 } })
    const text = renderSlackStatus(rows)
    expect(text).toContain('healthy: Acme [session]')
    expect(text).toContain('health:      ok')
    expect(text).toContain('needs_reauth (invalid_auth)')
    expect(text).toContain('fix:         khipu slack login --account broken')
    expect(text).toContain('health:      not yet checked')
    expect(text).toContain('1 of 2 conversations imported')
    expect(text).not.toContain(TOKEN)
    expect(text).not.toContain(COOKIE)
    expect(text).not.toContain('fingerprint')
    expect(renderSlackStatus(rows, true)).toMatch(/fingerprint: [0-9a-f]{12}/)
  })
})

describe('slack CLI arguments', () => {
  it('parses every supported form', () => {
    expect(parseSlackCliArgs([])).toEqual({ kind: 'help' })
    expect(parseSlackCliArgs(['status'])).toEqual({ kind: 'status', verbose: false })
    expect(parseSlackCliArgs(['status', '--verbose'])).toEqual({ kind: 'status', verbose: true })
    expect(parseSlackCliArgs(['login'])).toMatchObject({ kind: 'login', options: { account: null, fromDesktop: false, printOnly: false } })
    expect(parseSlackCliArgs(['login', '--account', 'acme', '--from-desktop', '--print'])).toMatchObject({ kind: 'login', options: { account: 'acme', fromDesktop: true, printOnly: true } })
    expect(parseSlackCliArgs(['login', '--account'])).toMatchObject({ kind: 'error' })
    expect(parseSlackCliArgs(['login', '--bogus'])).toMatchObject({ kind: 'error' })
    expect(parseSlackCliArgs(['nope'])).toMatchObject({ kind: 'error' })
  })

  it('routes khipu slack to the Slack command script', () => {
    const r = resolveCommand(['slack', 'status'])
    expect(r).toMatchObject({ kind: 'run', args: ['status'] })
    if (r.kind === 'run') expect(String(r.script).endsWith(path.join('platforms', 'slack', 'cli.ts'))).toBe(true)
  })
})

describe('Slack secret files (D2)', () => {
  it('resolves the Slack _FILE settings and ignores an unrelated SLACK_ name', async () => {
    const { resolveSecretFiles } = await import('../src/secret-files')
    const files: Record<string, string> = { '/s/t': 'tok\n', '/s/c': 'cookie\n', '/s/a': 'acme\n', '/s/o': 'other\n' }
    const r = resolveSecretFiles(
      { SLACK_USER_TOKEN_FILE: '/s/t', SLACK_COOKIE_FILE: '/s/c', SLACK_TOKEN_ACME_FILE: '/s/a', SLACK_OTHER_FILE: '/s/o' },
      (p) => files[p],
    )
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.env).toMatchObject({ SLACK_USER_TOKEN: 'tok', SLACK_COOKIE: 'cookie', SLACK_TOKEN_ACME: 'acme' })
    expect(r.env['SLACK_OTHER']).toBeUndefined()
  })
})
