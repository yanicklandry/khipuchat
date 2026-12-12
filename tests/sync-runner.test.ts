import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest'
import { parseSyncArgs, runPlatformSync, runAllAccountsSync, parseAccountArg, runSyncEntrypoint } from '../src/sync-runner'
import type { PlatformAdapter, AdapterFactory } from '../src/platforms/types'
import type { AccountRegistry, AccountCredentials } from '../src/account-registry'
import Database from 'better-sqlite3-multiple-ciphers'
import { currentOrigin } from '../src/ingest-context'

// ── parseSyncArgs ─────────────────────────────────────────────────────────────

describe('parseSyncArgs', () => {
  let stderrSpy: MockInstance

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    stderrSpy.mockRestore()
  })

  it('returns { force: false } with no flags', () => {
    const result = parseSyncArgs([])
    expect(result).toEqual({ force: false })
    expect(stderrSpy).not.toHaveBeenCalled()
  })

  it('returns { force: true } with --force and no stderr output', () => {
    const result = parseSyncArgs(['--force'])
    expect(result).toEqual({ force: true })
    expect(stderrSpy).not.toHaveBeenCalled()
  })

  it('returns { force: true } with --backfill and emits a deprecation warning to stderr', () => {
    const result = parseSyncArgs(['--backfill'])
    expect(result).toEqual({ force: true })
    expect(stderrSpy).toHaveBeenCalledOnce()
    const written = String(stderrSpy.mock.calls[0][0])
    expect(written).toMatch(/--backfill.*deprecated/i)
  })

  it('returns { force: true } with both --force and --backfill', () => {
    const result = parseSyncArgs(['--force', '--backfill'])
    expect(result).toEqual({ force: true })
  })

  it('deprecation warning for --backfill is exactly one line (ends with newline)', () => {
    parseSyncArgs(['--backfill'])
    const written = String(stderrSpy.mock.calls[0][0])
    expect(written.endsWith('\n')).toBe(true)
    // Only one newline: the trailing one
    expect(written.trimEnd().includes('\n')).toBe(false)
  })
})

// ── runPlatformSync ────────────────────────────────────────────────────────────

function makeInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_state (
      platform       TEXT NOT NULL PRIMARY KEY,
      last_synced_at INTEGER NOT NULL
    )
  `)
  return db
}

describe('runPlatformSync', () => {
  let db: Database.Database
  let stdoutSpy: MockInstance

  beforeEach(() => {
    db = makeInMemoryDb()
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    // Mock the db module so getPlatformLastSyncedAt/setPlatformLastSyncedAt
    // operate on our in-memory db instance directly
    vi.mock('../src/db', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/db')>()
      return {
        ...actual,
        getPlatformLastSyncedAt: vi.fn(),
        setPlatformLastSyncedAt: vi.fn(),
        rebuildFtsIndex: vi.fn(),
      }
    })

    vi.mock('../src/index-embeddings', () => ({
      rebuildEmbeddings: vi.fn().mockResolvedValue(undefined),
    }))
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('routes to backfill and writes sync_state on clean completion (no prior state, no --force)', async () => {
    const { getPlatformLastSyncedAt, setPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    const before = Math.floor(Date.now() / 1000)
    await runPlatformSync(adapter, db, [])
    const after = Math.floor(Date.now() / 1000)

    expect(runBackfill).toHaveBeenCalledOnce()
    expect(setPlatformLastSyncedAt).toHaveBeenCalledOnce()
    const [platform, , ts] = vi.mocked(setPlatformLastSyncedAt).mock.calls[0]
    expect(platform).toBe('telegram')
    expect(ts).toBeGreaterThanOrEqual(before)
    expect(ts).toBeLessThanOrEqual(after)
  })

  it('routes to syncIncremental when since is available and adapter has syncIncremental', async () => {
    const { getPlatformLastSyncedAt, setPlatformLastSyncedAt } = await import('../src/db')
    const since = Math.floor(Date.now() / 1000) - 3600
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(since)

    const syncIncremental = vi.fn().mockResolvedValue(undefined)
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'default',
      runBackfill,
      startListener: vi.fn(),
      syncIncremental,
    }

    await runPlatformSync(adapter, db, [])

    expect(syncIncremental).toHaveBeenCalledOnce()
    expect(runBackfill).not.toHaveBeenCalled()
    // syncIncremental called with the db and a Date
    const [, sinceDate] = vi.mocked(syncIncremental).mock.calls[0]
    expect(sinceDate).toBeInstanceOf(Date)
    expect(sinceDate.getTime()).toBe(since * 1000)
    expect(setPlatformLastSyncedAt).toHaveBeenCalledOnce()
  })

  it('falls back to backfill when since is available but adapter has no syncIncremental', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)

    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await runPlatformSync(adapter, db, [])

    expect(runBackfill).toHaveBeenCalledOnce()
  })

  it('routes to backfill on --force regardless of since', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)

    const syncIncremental = vi.fn().mockResolvedValue(undefined)
    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'default',
      runBackfill,
      startListener: vi.fn(),
      syncIncremental,
    }

    await runPlatformSync(adapter, db, ['--force'])

    expect(runBackfill).toHaveBeenCalledOnce()
    expect(syncIncremental).not.toHaveBeenCalled()
  })

  it('calls rebuildFtsIndex and rebuildEmbeddings on --force success', async () => {
    const { getPlatformLastSyncedAt, rebuildFtsIndex } = await import('../src/db')
    const { rebuildEmbeddings } = await import('../src/index-embeddings')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await runPlatformSync(adapter, db, ['--force'])

    expect(rebuildFtsIndex).toHaveBeenCalledOnce()
    expect(rebuildEmbeddings).toHaveBeenCalledOnce()
    expect(rebuildEmbeddings).toHaveBeenCalledWith('telegram', true)
  })

  it('does NOT call rebuildFtsIndex or rebuildEmbeddings without --force', async () => {
    const { getPlatformLastSyncedAt, rebuildFtsIndex } = await import('../src/db')
    const { rebuildEmbeddings } = await import('../src/index-embeddings')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    const runBackfill = vi.fn().mockResolvedValue(undefined)
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await runPlatformSync(adapter, db, [])

    expect(rebuildFtsIndex).not.toHaveBeenCalled()
    expect(rebuildEmbeddings).not.toHaveBeenCalled()
  })

  it('prints "backfill" to stdout before invoking the adapter on first run', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    const calls: string[] = []
    stdoutSpy.mockImplementation((s) => { calls.push(String(s)); return true })

    let printedBeforeCall = false
    const runBackfill = vi.fn().mockImplementation(async () => {
      printedBeforeCall = calls.includes('backfill\n')
    })
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await runPlatformSync(adapter, db, [])

    expect(printedBeforeCall).toBe(true)
    expect(calls).toContain('backfill\n')
    expect(calls).not.toContain('incremental\n')
  })

  it('prints "incremental" to stdout before invoking syncIncremental', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)

    const calls: string[] = []
    stdoutSpy.mockImplementation((s) => { calls.push(String(s)); return true })

    let printedBeforeCall = false
    const syncIncremental = vi.fn().mockImplementation(async () => {
      printedBeforeCall = calls.includes('incremental\n')
    })
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'default',
      runBackfill: vi.fn(),
      startListener: vi.fn(),
      syncIncremental,
    }

    await runPlatformSync(adapter, db, [])

    expect(printedBeforeCall).toBe(true)
    expect(calls).toContain('incremental\n')
    expect(calls).not.toContain('backfill\n')
  })

  it('does NOT write sync_state when the adapter throws', async () => {
    const { getPlatformLastSyncedAt, setPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    const runBackfill = vi.fn().mockRejectedValue(new Error('adapter boom'))
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await expect(runPlatformSync(adapter, db, [])).rejects.toThrow('adapter boom')
    expect(setPlatformLastSyncedAt).not.toHaveBeenCalled()
  })

  it('runStartedAt snapshot is taken before fetch (not after)', async () => {
    // Verify that the timestamp written is <= the time the adapter was called
    const { getPlatformLastSyncedAt, setPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)

    let adapterCallTime = 0
    const runBackfill = vi.fn().mockImplementation(async () => {
      adapterCallTime = Math.floor(Date.now() / 1000)
    })
    const adapter: PlatformAdapter = { platform: 'telegram', account: 'default', runBackfill, startListener: vi.fn() }

    await runPlatformSync(adapter, db, [])

    const [, , ts] = vi.mocked(setPlatformLastSyncedAt).mock.calls[0]
    expect(ts).toBeLessThanOrEqual(adapterCallTime)
  })
})

// ── runPlatformSync event origin (message-events Req 7.2) ────────────────────

describe('runPlatformSync event origin', () => {
  let db: Database.Database
  let stdoutSpy: MockInstance

  beforeEach(() => {
    db = makeInMemoryDb()
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.restoreAllMocks()
  })

  /** An adapter that records the origin new messages would get during each call. */
  function originAdapter(seen: string[], withIncremental = true): PlatformAdapter {
    const adapter: PlatformAdapter = {
      platform: 'telegram',
      account: 'default',
      runBackfill: vi.fn(async () => { await Promise.resolve(); seen.push(`backfill:${currentOrigin()}`) }),
      startListener: vi.fn(),
    }
    if (withIncremental) adapter.syncIncremental = vi.fn(async () => { await Promise.resolve(); seen.push(`incremental:${currentOrigin()}`) })
    return adapter
  }

  it('runs an incremental sync as live', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)
    const seen: string[] = []
    await runPlatformSync(originAdapter(seen), db, [])
    expect(seen).toEqual(['incremental:live'])
  })

  it('runs a first sync as backfill', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)
    const seen: string[] = []
    await runPlatformSync(originAdapter(seen), db, [])
    expect(seen).toEqual(['backfill:backfill'])
  })

  it('runs a forced re-read as backfill even with a sync point', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)
    const seen: string[] = []
    await runPlatformSync(originAdapter(seen), db, ['--force'])
    expect(seen).toEqual(['backfill:backfill'])
  })

  it('rethrows the adapter error unchanged and leaves no origin behind', async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(Math.floor(Date.now() / 1000) - 3600)
    const boom = new Error('incremental boom')
    const adapter = originAdapter([])
    adapter.syncIncremental = vi.fn().mockRejectedValue(boom)
    await expect(runPlatformSync(adapter, db, [])).rejects.toBe(boom)
    expect(currentOrigin()).toBe('backfill')
  })
})

// ── runAllAccountsSync ────────────────────────────────────────────────────────

function makeRegistry(
  accounts: string[],
  credFields: Record<string, string> = {},
): AccountRegistry {
  return {
    listAccounts: () => accounts,
    credentialsFor: (_platform, account): AccountCredentials => ({
      name: account,
      fields: credFields,
    }),
  }
}

describe('runAllAccountsSync', () => {
  let db: Database.Database
  let stdoutSpy: MockInstance

  beforeEach(() => {
    db = makeInMemoryDb()
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    vi.mock('../src/db', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/db')>()
      return {
        ...actual,
        getPlatformLastSyncedAt: vi.fn().mockReturnValue(null),
        setPlatformLastSyncedAt: vi.fn(),
        rebuildFtsIndex: vi.fn(),
      }
    })

    vi.mock('../src/index-embeddings', () => ({
      rebuildEmbeddings: vi.fn().mockResolvedValue(undefined),
    }))
  })

  afterEach(() => {
    stdoutSpy.mockRestore()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('syncs two accounts in sequence and returns both outcomes as ok:true', async () => {
    const registry = makeRegistry(['work', 'personal'])

    const workBackfill = vi.fn().mockResolvedValue(undefined)
    const personalBackfill = vi.fn().mockResolvedValue(undefined)

    const factory: AdapterFactory = (account) => ({
      platform: 'slack',
      account,
      runBackfill: account === 'work' ? workBackfill : personalBackfill,
      startListener: vi.fn(),
    })

    const outcomes = await runAllAccountsSync('slack', factory, db, [], registry)

    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]).toEqual({ account: 'work', ok: true })
    expect(outcomes[1]).toEqual({ account: 'personal', ok: true })
    expect(workBackfill).toHaveBeenCalledOnce()
    expect(personalBackfill).toHaveBeenCalledOnce()
  })

  it('isolates per-account errors: account 1 throws, account 2 still completes', async () => {
    const registry = makeRegistry(['failing', 'succeeding'])

    const failingBackfill = vi.fn().mockRejectedValue(new Error('network error'))
    const succeedingBackfill = vi.fn().mockResolvedValue(undefined)

    const factory: AdapterFactory = (account) => ({
      platform: 'slack',
      account,
      runBackfill: account === 'failing' ? failingBackfill : succeedingBackfill,
      startListener: vi.fn(),
    })

    const outcomes = await runAllAccountsSync('slack', factory, db, [], registry)

    expect(outcomes).toHaveLength(2)
    expect(outcomes[0]).toMatchObject({ account: 'failing', ok: false })
    expect(outcomes[0].error).toContain('network error')
    expect(outcomes[1]).toEqual({ account: 'succeeding', ok: true })
    expect(succeedingBackfill).toHaveBeenCalledOnce()
  })

  it('runAllAccountsSync itself never throws even when all accounts fail', async () => {
    const registry = makeRegistry(['a', 'b'])
    const factory: AdapterFactory = (account) => ({
      platform: 'slack',
      account,
      runBackfill: vi.fn().mockRejectedValue(new Error('boom')),
      startListener: vi.fn(),
    })

    await expect(runAllAccountsSync('slack', factory, db, [], registry)).resolves.toHaveLength(2)
  })

  it('uses per-account getPlatformLastSyncedAt: null triggers backfill, value triggers incremental', async () => {
    const { getPlatformLastSyncedAt, setPlatformLastSyncedAt } = await import('../src/db')
    const since = Math.floor(Date.now() / 1000) - 3600

    // first account: no prior sync => backfill; second account: has prior sync => incremental
    vi.mocked(getPlatformLastSyncedAt)
      .mockReturnValueOnce(null)     // for 'first'
      .mockReturnValueOnce(since)    // for 'second'

    const registry = makeRegistry(['first', 'second'])
    const firstBackfill = vi.fn().mockResolvedValue(undefined)
    const secondBackfill = vi.fn().mockResolvedValue(undefined)
    const secondIncremental = vi.fn().mockResolvedValue(undefined)

    const factory: AdapterFactory = (account) => ({
      platform: 'slack',
      account,
      runBackfill: account === 'first' ? firstBackfill : secondBackfill,
      startListener: vi.fn(),
      ...(account === 'second' ? { syncIncremental: secondIncremental } : {}),
    })

    await runAllAccountsSync('slack', factory, db, [], registry)

    expect(firstBackfill).toHaveBeenCalledOnce()
    expect(secondIncremental).toHaveBeenCalledOnce()
    expect(secondBackfill).not.toHaveBeenCalled()

    // setPlatformLastSyncedAt called with per-account keys
    expect(vi.mocked(setPlatformLastSyncedAt)).toHaveBeenCalledTimes(2)
    const calls = vi.mocked(setPlatformLastSyncedAt).mock.calls
    expect(calls[0][0]).toBe('slack')
    expect(calls[0][1]).toBe('first')
    expect(calls[1][0]).toBe('slack')
    expect(calls[1][1]).toBe('second')
  })
})

// ── parseAccountArg ─────────────────────────────────────────────────────────────

describe('parseAccountArg', () => {
  it('returns the value following --account', () => {
    expect(parseAccountArg(['node', 'x', '--account', 'work'])).toBe('work')
  })

  it('returns null when --account is absent', () => {
    expect(parseAccountArg(['node', 'x', '--force'])).toBeNull()
    expect(parseAccountArg([])).toBeNull()
  })

  it('returns the account value even when unrelated flags surround it', () => {
    expect(parseAccountArg(['node', 'x', '--force', '--account', 'personal', '--backfill'])).toBe('personal')
  })

  it('returns null when --account is the final token with no value', () => {
    expect(parseAccountArg(['node', 'x', '--account'])).toBeNull()
  })
})

// ── runSyncEntrypoint ───────────────────────────────────────────────────────────

describe('runSyncEntrypoint', () => {
  let db: Database.Database
  let stdoutSpy: MockInstance

  beforeEach(() => {
    db = makeInMemoryDb()
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)

    vi.mock('../src/db', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/db')>()
      return {
        ...actual,
        getPlatformLastSyncedAt: vi.fn().mockReturnValue(null),
        setPlatformLastSyncedAt: vi.fn(),
        rebuildFtsIndex: vi.fn(),
      }
    })

    vi.mock('../src/index-embeddings', () => ({
      rebuildEmbeddings: vi.fn().mockResolvedValue(undefined),
    }))
  })

  afterEach(async () => {
    const { getPlatformLastSyncedAt } = await import('../src/db')
    vi.mocked(getPlatformLastSyncedAt).mockReturnValue(null)
    stdoutSpy.mockRestore()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('named account resolves that account credentials and runs exactly one sync on its adapter', async () => {
    const registry: AccountRegistry = {
      listAccounts: () => ['work', 'personal'],
      credentialsFor: (_platform, account): AccountCredentials => ({
        name: account,
        fields: { SLACK_USER_TOKEN: `${account}-token` },
      }),
    }

    const built: Array<{ account: string; creds: AccountCredentials }> = []
    const workBackfill = vi.fn().mockResolvedValue(undefined)

    const factory: AdapterFactory = (account, credentials) => {
      built.push({ account, creds: credentials })
      return { platform: 'slack', account, runBackfill: workBackfill, startListener: vi.fn() }
    }

    const outcomes = await runSyncEntrypoint(
      'slack', factory, db, ['node', 'x', '--account', 'work'], registry,
    )

    expect(outcomes).toEqual([{ account: 'work', ok: true }])
    expect(built).toHaveLength(1)
    expect(built[0].account).toBe('work')
    expect(built[0].creds.fields['SLACK_USER_TOKEN']).toBe('work-token')
    expect(workBackfill).toHaveBeenCalledOnce()
  })

  it('forwards --force alongside --account to the resolved account sync', async () => {
    const { rebuildFtsIndex } = await import('../src/db')
    const { rebuildEmbeddings } = await import('../src/index-embeddings')
    const registry: AccountRegistry = {
      listAccounts: () => ['work'],
      credentialsFor: (_p, account): AccountCredentials => ({ name: account, fields: {} }),
    }
    const factory: AdapterFactory = (account) => ({
      platform: 'slack', account, runBackfill: vi.fn().mockResolvedValue(undefined), startListener: vi.fn(),
    })

    await runSyncEntrypoint('slack', factory, db, ['node', 'x', '--account', 'work', '--force'], registry)

    // --force triggers the post-sync rebuild path inside runPlatformSync
    expect(rebuildFtsIndex).toHaveBeenCalledOnce()
    expect(rebuildEmbeddings).toHaveBeenCalledWith('slack', true)
  })

  it('no account delegates to runAllAccountsSync across all registry accounts', async () => {
    const registry: AccountRegistry = {
      listAccounts: () => ['work', 'personal'],
      credentialsFor: (_p, account): AccountCredentials => ({ name: account, fields: {} }),
    }
    const backfills: Record<string, ReturnType<typeof vi.fn>> = {
      work: vi.fn().mockResolvedValue(undefined),
      personal: vi.fn().mockResolvedValue(undefined),
    }
    const factory: AdapterFactory = (account) => ({
      platform: 'slack', account, runBackfill: backfills[account], startListener: vi.fn(),
    })

    const outcomes = await runSyncEntrypoint('slack', factory, db, ['node', 'x'], registry)

    expect(outcomes).toEqual([
      { account: 'work', ok: true },
      { account: 'personal', ok: true },
    ])
    expect(backfills['work']).toHaveBeenCalledOnce()
    expect(backfills['personal']).toHaveBeenCalledOnce()
  })

  it('no account, one of several accounts fails: still syncs the rest but rejects overall (non-zero exit)', async () => {
    const registry: AccountRegistry = {
      listAccounts: () => ['work', 'personal'],
      credentialsFor: (_p, account): AccountCredentials => ({ name: account, fields: {} }),
    }
    const personalBackfill = vi.fn().mockResolvedValue(undefined)
    const factory: AdapterFactory = (account) => ({
      platform: 'slack',
      account,
      runBackfill: account === 'work' ? vi.fn().mockRejectedValue(new Error('auth revoked')) : personalBackfill,
      startListener: vi.fn(),
    })

    await expect(
      runSyncEntrypoint('slack', factory, db, ['node', 'x'], registry),
    ).rejects.toThrow(/1 of 2 account\(s\) failed to sync.*work: auth revoked/)

    // The failing account must not abort the others: personal still ran.
    expect(personalBackfill).toHaveBeenCalledOnce()
  })

  it('no account and zero registered accounts builds the default adapter and runs it (legacy fallback)', async () => {
    // Registry with an empty account list mirrors a legacy install with no
    // config file and the legacy env var unset. The entrypoint must still build
    // the `default` adapter and run it, so the adapter's own missing-credential
    // path (message + exit) can fire instead of silently exiting 0.
    const registry: AccountRegistry = {
      listAccounts: () => [],
      credentialsFor: () => {
        throw new Error('credentialsFor should not be called for the zero-account fallback')
      },
    }

    const built: Array<{ account: string; creds: AccountCredentials }> = []
    const defaultBackfill = vi.fn().mockResolvedValue(undefined)
    const factory: AdapterFactory = (account, credentials) => {
      built.push({ account, creds: credentials })
      return { platform: 'slack', account, runBackfill: defaultBackfill, startListener: vi.fn() }
    }

    const outcomes = await runSyncEntrypoint('slack', factory, db, ['node', 'x'], registry)

    expect(built).toHaveLength(1)
    expect(built[0].account).toBe('default')
    expect(built[0].creds).toEqual({ name: 'default', fields: {} })
    expect(defaultBackfill).toHaveBeenCalledOnce()
    expect(outcomes).toEqual([{ account: 'default', ok: true }])
  })

  it('named-but-missing account rejects and never runs a default sync', async () => {
    const registry: AccountRegistry = {
      listAccounts: () => ['work'],
      credentialsFor: (_p, account): AccountCredentials => {
        if (account !== 'work') throw new Error(`Account "${account}" not found for platform "slack"`)
        return { name: account, fields: {} }
      },
    }
    const factory = vi.fn()

    await expect(
      runSyncEntrypoint('slack', factory, db, ['node', 'x', '--account', 'ghost'], registry),
    ).rejects.toThrow(/ghost/)
    expect(factory).not.toHaveBeenCalled()
  })
})
