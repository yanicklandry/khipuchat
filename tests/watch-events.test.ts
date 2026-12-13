import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb, getDb, getPlatformLastSyncedAt, setPlatformLastSyncedAt } from '../src/db'
import { subscribeEvents, type EventsRecordedSignal } from '../src/event-bus'
import { eventRetentionService, runAdapterCycle, runRetention, RETENTION_INTERVAL_MS } from '../src/watch-events'
import type { DaemonServiceContext } from '../src/daemon-services'
import type { PlatformAdapter } from '../src/platforms/types'
import { chat, store } from './helpers/message-events'

const DAY = 86_400
const NOW = 1_800_000_000

let db: Database.Database
let seq = 0
let unsubscribe: () => void = () => undefined
let signals: EventsRecordedSignal[] = []

interface FakeOptions {
  account?: string
  incremental?: boolean
  inserts?: number
  fail?: Error
  onIncremental?: (since: Date) => void
  onBackfill?: () => void
}

/** A discord adapter that stores `inserts` new messages per call, then optionally fails. */
function fakeAdapter(options: FakeOptions = {}): PlatformAdapter {
  const account = options.account ?? 'a'
  const run = async (): Promise<void> => {
    const chatId = chat('discord', account, `chan-${account}`)
    for (let i = 0; i < (options.inserts ?? 0); i++) {
      await Promise.resolve()
      store(chatId, `m${++seq}`)
    }
    if (options.fail) throw options.fail
  }
  const adapter: PlatformAdapter = {
    platform: 'discord',
    account,
    runBackfill: async () => { options.onBackfill?.(); await run() },
    startListener: () => undefined,
  }
  if (options.incremental !== false) {
    adapter.syncIncremental = async (_db, since) => { options.onIncremental?.(since); await run() }
  }
  return adapter
}

const origins = (): string[] => db.prepare('SELECT origin FROM message_events ORDER BY id').pluck().all() as string[]

beforeEach(() => {
  db = initDb(':memory:')
  signals = []
  unsubscribe = subscribeEvents((signal) => { signals.push(signal) })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
  unsubscribe()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('runAdapterCycle', () => {
  it('tags the incremental path live and signals once with the counts and newest id', async () => {
    setPlatformLastSyncedAt('discord', 'a', 1_000)
    const stats = await runAdapterCycle(fakeAdapter({ inserts: 2 }), db)
    expect(origins()).toEqual(['live', 'live'])
    expect(stats).toMatchObject({ inserted: 2, liveEvents: 2, backfillEvents: 0, maxEventId: 2 })
    expect(signals).toEqual([{ platform: 'discord', account: 'a', live: 2, backfill: 0, maxEventId: 2 }])
    expect(console.log).toHaveBeenCalledWith('[discord/a] recorded 2 live, 0 backfill events')
  })

  it('tags the full path backfill (no sync time, or no incremental support)', async () => {
    await runAdapterCycle(fakeAdapter({ inserts: 1 }), db)
    setPlatformLastSyncedAt('discord', 'b', 1_000)
    await runAdapterCycle(fakeAdapter({ account: 'b', inserts: 1, incremental: false }), db)
    expect(origins()).toEqual(['backfill', 'backfill'])
    expect(signals.map(s => [s.account, s.backfill])).toEqual([['a', 1], ['b', 1]])
  })

  it('sends no signal and logs nothing when nothing new was stored', async () => {
    await runAdapterCycle(fakeAdapter({ inserts: 0 }), db)
    expect(signals).toEqual([])
    expect(console.log).not.toHaveBeenCalled()
  })

  it('signals the committed events and rethrows when the adapter inserts then fails', async () => {
    const boom = new Error('network down')
    await expect(runAdapterCycle(fakeAdapter({ inserts: 2, fail: boom }), db)).rejects.toBe(boom)
    expect(signals).toHaveLength(1)
    expect(signals[0]).toMatchObject({ backfill: 2, maxEventId: 2 })
    expect(origins()).toHaveLength(2)
  })

  it('records the cycle start time when the adapter call resolves, so the next cycle is incremental and live', async () => {
    const clock = vi.fn().mockReturnValueOnce(5_000).mockReturnValueOnce(6_000)
    const seen: number[] = []
    const adapter = fakeAdapter({ inserts: 1, onIncremental: (since) => { seen.push(since.getTime()) } })
    await runAdapterCycle(adapter, db, { nowSeconds: clock })
    expect(getPlatformLastSyncedAt('discord', 'a')).toBe(5_000)
    await runAdapterCycle(adapter, db, { nowSeconds: clock })
    expect(seen).toEqual([5_000_000])
    expect(origins()).toEqual(['backfill', 'live'])
    expect(getPlatformLastSyncedAt('discord', 'a')).toBe(6_000)
  })

  it('leaves the sync time unchanged when the adapter call rejects, so the next cycle repeats the full path', async () => {
    let backfills = 0
    const failing = fakeAdapter({ fail: new Error('auth'), onBackfill: () => { backfills++ } })
    await expect(runAdapterCycle(failing, db, { nowSeconds: () => 7_000 })).rejects.toThrow('auth')
    expect(getPlatformLastSyncedAt('discord', 'a')).toBeNull()
    await expect(runAdapterCycle(failing, db, { nowSeconds: () => 8_000 })).rejects.toThrow('auth')
    expect(backfills).toBe(2)
    expect(getPlatformLastSyncedAt('discord', 'a')).toBeNull()
  })

  it('advances the sync time when the adapter logs a problem but resolves (Slack auth-failed cycle)', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const adapter: PlatformAdapter = {
      platform: 'slack', account: 'ws', startListener: () => undefined,
      runBackfill: async () => { console.error('[slack/ws] auth failed') },
    }
    await runAdapterCycle(adapter, db, { nowSeconds: () => 9_000 })
    expect(errSpy).toHaveBeenCalled()
    expect(getPlatformLastSyncedAt('slack', 'ws')).toBe(9_000)
  })
  it('still signals the recorded events when the sync time write fails', async () => {
    getDb().exec('DROP TABLE sync_state')
    getDb().exec('CREATE TABLE sync_state (platform TEXT NOT NULL, account TEXT NOT NULL, last_synced_at INTEGER NOT NULL, CHECK (last_synced_at < 0))')
    await expect(runAdapterCycle(fakeAdapter({ inserts: 1 }), db)).rejects.toThrow(/CHECK/)
    expect(signals).toHaveLength(1)
  })
})

describe('runRetention', () => {
  function oldEvents(n: number): void {
    const chatId = chat()
    for (let i = 0; i < n; i++) store(chatId, `old${++seq}`)
    getDb().prepare('UPDATE message_events SET created_at = ?').run(NOW - 30 * DAY)
  }

  it('prunes with the configured period and logs the count', () => {
    oldEvents(3)
    expect(runRetention({ EVENT_RETENTION_DAYS: '10' }, NOW)).toBe(3)
    expect(console.log).toHaveBeenCalledWith('[events] pruned 3 events older than 10 days')
  })

  it('warns on an invalid setting and uses the default', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    oldEvents(1)
    expect(runRetention({ EVENT_RETENTION_DAYS: 'soon' }, NOW)).toBe(1)
    expect(warnSpy.mock.calls[0][0]).toMatch(/EVENT_RETENTION_DAYS/)
    expect(console.log).toHaveBeenCalledWith('[events] pruned 1 events older than 7 days')
  })

  it('logs and survives a failure', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    getDb().exec('DROP TABLE message_events')
    expect(runRetention({}, NOW)).toBe(0)
    expect(errSpy.mock.calls[0][0]).toMatch(/^\[events\] retention error: /)
  })
})

describe('eventRetentionService', () => {
  const remaining = (): number => getDb().prepare('SELECT COUNT(*) FROM message_events').pluck().get() as number

  function addOldEvent(): void {
    store(chat(), `old${++seq}`)
    getDb().prepare('UPDATE message_events SET created_at = ?').run(NOW - 30 * DAY)
  }

  const ctx = (mode: 'watch' | 'once'): DaemonServiceContext => ({ db, env: {}, mode, shared: {} })

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW * 1000 })
  })

  it('is named event-retention and never declines', () => {
    expect(eventRetentionService.name).toBe('event-retention')
    const handle = eventRetentionService.start(ctx('once'))
    expect(handle).not.toBeNull()
    handle?.stop()
  })

  it('runs at start and hourly in watch mode; the watch drain runs nothing; stop clears the interval', async () => {
    addOldEvent()
    const handle = eventRetentionService.start(ctx('watch'))!
    expect(remaining()).toBe(0)
    addOldEvent()
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS - 1)
    expect(remaining()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(remaining()).toBe(0)
    addOldEvent()
    await handle.drain(25_000)
    expect(remaining()).toBe(1)
    handle.stop()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(RETENTION_INTERVAL_MS * 2)
    expect(remaining()).toBe(1)
  })

  it('runs at start and once on drain in single-pass mode, with no interval', async () => {
    const handle = eventRetentionService.start(ctx('once'))!
    expect(vi.getTimerCount()).toBe(0)
    addOldEvent()
    await handle.drain(120_000)
    expect(remaining()).toBe(0)
    handle.stop()
  })
})
