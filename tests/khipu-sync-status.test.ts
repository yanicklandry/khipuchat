import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Platform } from '../src/db'
import { loadRegistry } from '../src/account-registry'
import type { AccountRegistry } from '../src/account-registry'
import type { ArchiveFreshnessReader } from '../src/db-readonly'

// We import printSyncStatus dynamically after mocking console.log
import {
  printSyncStatus,
  resolveFreshness,
  formatFreshness,
  renderSyncStatus,
  describeConfigError,
  NEWEST_MESSAGE_LABEL,
  type Freshness,
} from '../src/khipu-sync-status'

function makeRegistry(map: Partial<Record<Platform, string[]>>): AccountRegistry {
  return {
    listAccounts(platform: Platform): readonly string[] {
      return map[platform] ?? []
    },
    credentialsFor(_platform: Platform, _account: string) {
      throw new Error('not needed in tests')
    },
  }
}

describe('printSyncStatus', () => {
  let logLines: string[]

  beforeEach(() => {
    logLines = []
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logLines.push(args.join(' '))
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('omits platforms with no configured accounts', () => {
    const registry = makeRegistry({ telegram: ['alice'] })
    const getLastSynced = (_p: Platform, _a: string): number | null => null

    printSyncStatus(registry, getLastSynced)

    const output = logLines.join('\n')
    // imessage, etc. have no accounts — should not appear
    expect(output).not.toContain('imessage')
    expect(output).not.toContain('discord')
    expect(output).not.toContain('slack')
    expect(output).not.toContain('email')
    expect(output).not.toContain('whatsapp')
  })

  it('shows platforms that have configured accounts', () => {
    const registry = makeRegistry({ telegram: ['alice'], discord: ['bot'] })
    const getLastSynced = (_p: Platform, _a: string): number | null => null

    printSyncStatus(registry, getLastSynced)

    const output = logLines.join('\n')
    expect(output).toContain('telegram')
    expect(output).toContain('alice')
    expect(output).toContain('discord')
    expect(output).toContain('bot')
  })

  it('shows "never" for accounts that have never been synced (null timestamp)', () => {
    const registry = makeRegistry({ telegram: ['alice'] })
    const getLastSynced = (_p: Platform, _a: string): number | null => null

    printSyncStatus(registry, getLastSynced)

    const output = logLines.join('\n')
    expect(output).toContain('never')
  })

  it('shows a formatted date string for accounts with a sync timestamp', () => {
    const registry = makeRegistry({ telegram: ['alice'] })
    // Unix timestamp for 2024-01-15 12:00:00 UTC
    const fixedTs = 1705320000
    const getLastSynced = (_p: Platform, _a: string): number | null => fixedTs

    printSyncStatus(registry, getLastSynced)

    const output = logLines.join('\n')
    // Should NOT show 'never'
    expect(output).not.toContain('never')
    // Should show some date/time string (locale-dependent, but not raw number)
    expect(output).toContain('alice')
    // The formatted string should be a non-empty, non-"never" string
    const aliceLine = logLines.find(l => l.includes('alice'))
    expect(aliceLine).toBeDefined()
    expect(aliceLine).not.toMatch(/alice:\s*$/)
    expect(aliceLine).not.toContain('never')
  })

  it('handles multiple accounts on the same platform', () => {
    const registry = makeRegistry({ slack: ['workspace-a', 'workspace-b'] })
    const syncMap: Record<string, number | null> = {
      'workspace-a': 1705320000,
      'workspace-b': null,
    }
    const getLastSynced = (_p: Platform, account: string): number | null =>
      syncMap[account] ?? null

    printSyncStatus(registry, getLastSynced)

    const output = logLines.join('\n')
    expect(output).toContain('slack')
    expect(output).toContain('workspace-a')
    expect(output).toContain('workspace-b')
    // workspace-b has no sync => 'never'
    const bLine = logLines.find(l => l.includes('workspace-b'))
    expect(bLine).toContain('never')
    // workspace-a has a timestamp => not 'never'
    const aLine = logLines.find(l => l.includes('workspace-a'))
    expect(aLine).not.toContain('never')
  })

  it('outputs nothing when all platforms have no accounts', () => {
    const registry = makeRegistry({})
    const getLastSynced = (_p: Platform, _a: string): number | null => null

    printSyncStatus(registry, getLastSynced)

    expect(logLines).toHaveLength(0)
  })
})

const AT = 1705320000
const TIME = new Date(AT * 1000).toLocaleString()
const NEVER = (): Freshness => ({ kind: 'never' })

describe('resolveFreshness', () => {
  function makeReader(recorded: number | null, newest: number | null): ArchiveFreshnessReader {
    return { recordedSyncAt: () => recorded, newestMessageAt: () => newest, close: () => {} }
  }

  it.each([
    ['recorded time over a newer message', AT, AT + 60, { kind: 'recorded', at: AT }],
    ['recorded time over an older message', AT, AT - 60, { kind: 'recorded', at: AT }],
    ['a recorded time of zero', 0, AT, { kind: 'recorded', at: 0 }],
    ['newest message without a record', null, AT, { kind: 'newest_message', at: AT }],
    ['never without a record or message', null, null, { kind: 'never' }],
  ])('resolves %s', (_name, recorded, newest, expected) => {
    expect(resolveFreshness(makeReader(recorded, newest), 'slack', 'default')).toEqual(expected)
  })

  it('looks up the exact platform and account', () => {
    const reader = makeReader(null, null)
    const recorded = vi.spyOn(reader, 'recordedSyncAt')
    const newest = vi.spyOn(reader, 'newestMessageAt')
    resolveFreshness(reader, 'slack', 'work')
    expect(recorded).toHaveBeenCalledWith('slack', 'work')
    expect(newest).toHaveBeenCalledWith('slack', 'work')
  })
})

describe('formatFreshness', () => {
  it('formats never, recorded and fallback values with one time format', () => {
    expect(NEWEST_MESSAGE_LABEL).toBe('(newest message, no sync recorded)')
    expect(formatFreshness({ kind: 'never' })).toBe('never')
    expect(formatFreshness({ kind: 'recorded', at: AT })).toBe(TIME)
    expect(formatFreshness({ kind: 'newest_message', at: AT })).toBe(
      `${TIME} (newest message, no sync recorded)`,
    )
  })
})

describe('renderSyncStatus', () => {
  it('renders headings and one line per account, byte for byte', () => {
    const values: Record<string, Freshness> = {
      'workspace-a': { kind: 'recorded', at: AT },
      'workspace-b': { kind: 'never' },
      'workspace-c': { kind: 'newest_message', at: AT },
    }
    const registry = makeRegistry({ slack: Object.keys(values) })
    const lines = renderSyncStatus(registry, (_p, account) => values[account])
    expect(lines).toEqual([
      '',
      'slack:',
      `  workspace-a: ${TIME}`,
      '  workspace-b: never',
      `  workspace-c: ${TIME} (newest message, no sync recorded)`,
    ])
  })

  it('keeps the platform order and omits platforms without accounts', () => {
    const registry = makeRegistry({ zalo: ['z'], discord: [], slack: ['s'], telegram: ['alice'] })
    expect(renderSyncStatus(registry, NEVER)).toEqual([
      '', 'telegram:', '  alice: never',
      '', 'slack:', '  s: never',
      '', 'zalo:', '  z: never',
    ])
  })

  it('asks for the freshness of each listed platform and account', () => {
    const getFreshness = vi.fn(NEVER)
    renderSyncStatus(makeRegistry({ telegram: ['alice'], discord: ['bot'] }), getFreshness)
    expect(getFreshness.mock.calls).toEqual([['telegram', 'alice'], ['discord', 'bot']])
  })

  it('returns no lines when no platform has accounts', () => {
    expect(renderSyncStatus(makeRegistry({}), NEVER)).toEqual([])
  })
})

describe('describeConfigError', () => {
  let dir: string
  let configPath: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-status-'))
    configPath = path.join(dir, 'khipu.config.json')
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** Describes the error the real registry throws for this config file text. */
  function describeFor(text?: string): string {
    if (text !== undefined) fs.writeFileSync(configPath, text)
    try {
      loadRegistry(configPath, {})
    } catch (err) {
      return describeConfigError(err)
    }
    throw new Error('loadRegistry did not throw')
  }

  const slack = (...entries: Array<Record<string, string> | null>) =>
    JSON.stringify({ slack: entries })

  it('passes duplicate and empty name messages through', () => {
    expect(describeFor(slack({ name: 'a' }, { name: 'a' }))).toBe(
      'Duplicate account name "a" on platform "slack"',
    )
    expect(describeFor(slack({ name: '' }))).toBe('Empty account name on platform "slack"')
  })

  it('names an unset variable that looks like a variable name', () => {
    expect(describeFor(slack({ name: 'work', token: '$SLACK_USER_TOKEN' }))).toBe(
      'Missing env var "SLACK_USER_TOKEN" for account "work" on platform "slack" (field "token")',
    )
  })

  it.each(['$FAKEsecretValue', '$$FAKE_SECRET', '$FAKE-SECRET', '$1FAKESECRET'])(
    'does not echo the literal value %s',
    (value) => {
      expect(describeFor(slack({ name: 'work', token: value }))).toBe(
        'a "$" value for account "work" on platform "slack" does not name a set variable',
      )
    },
  )

  it('reports invalid JSON without parser text', () => {
    expect(describeFor('FAKEsecretValue')).toBe('khipu.config.json is not valid JSON')
  })

  it('reports an unreadable config file with its error code', () => {
    fs.mkdirSync(configPath)
    expect(describeFor()).toBe('cannot read khipu.config.json (EISDIR)')
  })

  it('uses a fixed text for any other failure', () => {
    const fixed = 'invalid account configuration in khipu.config.json'
    expect(describeFor(slack(null))).toBe(fixed)
    expect(describeConfigError(new Error('FAKEsecretValue'))).toBe(fixed)
    expect(describeConfigError('FAKEsecretValue')).toBe(fixed)
  })
})
