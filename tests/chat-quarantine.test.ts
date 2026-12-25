import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  initDb,
  getDb,
  getChats,
  getMessages,
  insertMessage,
  upsertChat,
  getPlatformLastSyncedAt,
  setPlatformLastSyncedAt,
} from '../src/db'
import {
  beginChatRun,
  forgetQuarantined,
  listChatFailures,
  quarantineSettings,
  type ChatPlan,
  type ChatRunOptions,
  type QuarantineSettings,
} from '../src/platforms/chat-quarantine'
import { ChatSyncFailedError } from '../src/platforms/chat-sync-failures'
import { SCHEMA_MODULES } from '../src/schema-registry'
import { applyChatQuarantineSchema } from '../src/chat-quarantine-schema'
import { mapChat, mapMessage, runIncrementalImpl } from '../src/platforms/signal/sync'
import type { BeeperChat, BeeperMessage, BeeperSignalClient } from '../src/platforms/signal/client'
import { runPlatformSync } from '../src/sync-runner'
import type { PlatformAdapter } from '../src/platforms/types'

const H = 3600
const T0 = 1_700_000_000
const SETTINGS: QuarantineSettings = { afterRuns: 5, afterHours: 24, retryHours: 24 }

let clock = T0

type Outcome = 'ok' | 'fail'

/** One tracked run over the given chats; returns whether it rejected and each chat's plan. */
function cycle(
  since: number,
  outcomes: Record<string, Outcome>,
  opts: { settings?: QuarantineSettings; options?: ChatRunOptions } = {},
): { threw: boolean; plans: Record<string, ChatPlan> } {
  const run = beginChatRun('signal', 'acct', new Date(since * 1000), {
    now: () => clock,
    settings: opts.settings ?? SETTINGS,
    options: opts.options ?? { retryQuarantined: false },
    log: () => undefined,
  })
  const plans: Record<string, ChatPlan> = {}
  for (const [chat, outcome] of Object.entries(outcomes)) {
    const plan = run.plan(chat)
    plans[chat] = plan
    if (plan.skip) continue
    if (outcome === 'ok') run.succeeded(chat, clock)
    else run.failed(chat, `Chat ${chat}`, new Error('chat is gone'))
  }
  try {
    run.finish()
    return { threw: false, plans }
  } catch (err) {
    expect(err).toBeInstanceOf(ChatSyncFailedError)
    return { threw: true, plans }
  }
}

function record(chat: string) {
  return listChatFailures('signal', 'acct').find((r) => r.chatExternalId === chat)
}

beforeEach(() => {
  initDb(':memory:')
  clock = T0
})

describe('chat_sync_failures schema', () => {
  it('comes right after action-runner in the schema registry (D15 order kept)', () => {
    const names = SCHEMA_MODULES.map((m) => m.name)
    expect(names.indexOf('failing-chat-quarantine')).toBe(names.indexOf('action-runner') + 1)
  })

  it('applying it twice changes nothing', () => {
    const db = new Database(':memory:')
    applyChatQuarantineSchema(db)
    const before = db.prepare('SELECT sql FROM sqlite_master').all()
    applyChatQuarantineSchema(db)
    expect(db.prepare('SELECT sql FROM sqlite_master').all()).toEqual(before)
  })

  // The only test here on a real file: 10 ms locally, but it waits for the disk (two opens of
  // a WAL archive, each with synced commits) and took 9.1 s on a busy CI runner.
  it('an archive created before the table gains it on open, its messages intact', { timeout: 60_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'khipu-quarantine-'))
    try {
      const file = join(dir, 'archive.db')
      initDb(file)
      const chatId = upsertChat({ external_id: 'c1', account: 'acct', name: 'Old chat', type: 'private', username: null, platform: 'signal' })
      insertMessage({ external_id: 'm1', chat_id: chatId, sender_id: null, sender_name: null, text: 'kept', type: 'text', timestamp: T0, is_sender: 0, reply_to_external_id: null, platform: 'signal' })
      getDb().exec('DROP TABLE chat_sync_failures')
      getDb().close()

      initDb(file)
      const tables = getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chat_sync_failures'").all()
      expect(tables).toHaveLength(1)
      expect(getMessages(chatId, 10).map((m) => m.text)).toEqual(['kept'])
      getDb().close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('quarantineSettings', () => {
  it('defaults to 5 runs, 24 h and a 24 h retry', () => {
    expect(quarantineSettings({})).toEqual({ afterRuns: 5, afterHours: 24, retryHours: 24 })
  })

  it('reads the environment and ignores invalid values', () => {
    expect(quarantineSettings({ KHIPU_QUARANTINE_AFTER_RUNS: '0', KHIPU_QUARANTINE_AFTER_HOURS: '2', KHIPU_QUARANTINE_RETRY_HOURS: 'x' }))
      .toEqual({ afterRuns: 0, afterHours: 2, retryHours: 24 })
    expect(quarantineSettings({ KHIPU_QUARANTINE_AFTER_RUNS: '-3' }).afterRuns).toBe(5)
  })
})

describe('the no-gap rule for chats that fail only sometimes', () => {
  it('never quarantines a chat that fails every other run for three days, and every failing run rejects', () => {
    for (let hour = 0; hour < 72; hour++) {
      clock = T0 + hour * H
      const outcome: Outcome = hour % 2 === 0 ? 'fail' : 'ok'
      const { threw } = cycle(T0, { flaky: outcome, other: 'ok' })
      expect(threw).toBe(outcome === 'fail')
      expect(record('flaky')?.quarantinedAt ?? null).toBeNull()
    }
  })

  it('never quarantines four failures, a success, then four more over two days', () => {
    const outcomes: Outcome[] = ['fail', 'fail', 'fail', 'fail', 'ok', 'fail', 'fail', 'fail', 'fail']
    outcomes.forEach((outcome, i) => {
      clock = T0 + i * 6 * H
      expect(cycle(T0, { flaky: outcome }).threw).toBe(outcome === 'fail')
    })
    expect(record('flaky')).toMatchObject({ consecutiveFailures: 4, quarantinedAt: null })
  })

  it('does not quarantine five failures within one hour: the 24 h floor holds', () => {
    for (let i = 0; i < 12; i++) {
      clock = T0 + i * 5 * 60
      expect(cycle(T0, { bad: 'fail' }).threw).toBe(true)
    }
    expect(record('bad')).toMatchObject({ consecutiveFailures: 12, quarantinedAt: null })
  })

  it('is off with KHIPU_QUARANTINE_AFTER_RUNS=0', () => {
    for (let day = 0; day < 10; day++) {
      clock = T0 + day * 24 * H
      expect(cycle(T0, { bad: 'fail' }, { settings: { ...SETTINGS, afterRuns: 0 } }).threw).toBe(true)
    }
    expect(record('bad')?.quarantinedAt).toBeNull()
  })
})

describe('what must not quarantine a chat', () => {
  it('a few quick failures after a long pause start a new streak instead of meeting the 24 h floor', () => {
    clock = T0
    expect(cycle(T0, { bad: 'fail', good: 'ok' }).threw).toBe(true)
    // the Mac sleeps for two days, then four failures within 20 minutes
    for (let i = 0; i < 4; i++) {
      clock = T0 + 48 * H + i * 5 * 60
      expect(cycle(T0, { bad: 'fail', good: 'ok' }).threw).toBe(true)
    }
    expect(record('bad')).toMatchObject({ consecutiveFailures: 4, firstFailedAt: T0 + 48 * H, quarantinedAt: null, sinceAt: T0 })
  })

  it('an account-wide outage (every attempted chat fails) quarantines nothing, for days', () => {
    for (let hour = 0; hour < 72; hour++) {
      clock = T0 + hour * H
      expect(cycle(T0, { a: 'fail', b: 'fail', c: 'fail' }).threw).toBe(true)
    }
    expect(listChatFailures('signal', 'acct')).toEqual([])
  })

  it('a success in a run that saw no record still ends a streak another run started meanwhile', () => {
    const deps = { now: () => clock, settings: SETTINGS, log: () => undefined }
    const late = beginChatRun('signal', 'acct', new Date(T0 * 1000), deps) // snapshot: nothing
    const other = beginChatRun('signal', 'acct', new Date(T0 * 1000), deps)
    other.failed('bad', 'Bad', new Error('x'))
    expect(() => other.finish()).toThrow(ChatSyncFailedError)
    late.succeeded('bad', clock)
    late.finish()
    expect(record('bad')).toMatchObject({ consecutiveFailures: 0, quarantinedAt: null, sinceAt: T0 })
  })

  it('a failed bookkeeping write after a stored fetch only logs', () => {
    clock = T0
    cycle(T0, { bad: 'fail' })
    const lines: string[] = []
    const run = beginChatRun('signal', 'acct', new Date(T0 * 1000), { now: () => clock, settings: SETTINGS, log: (l) => lines.push(l) })
    getDb().exec('DROP TABLE chat_sync_failures')
    expect(() => run.succeeded('bad', clock)).not.toThrow()
    expect(lines[0]).toContain('could not record the success of chat bad')
  })
})

describe('quarantine', () => {
  /** Fails `bad` every 6 h from T0 until it is quarantined; returns the quarantining time. */
  function failUntilQuarantined(since = T0): number {
    for (let i = 0; i < 10; i++) {
      clock = T0 + i * 6 * H
      const { threw } = cycle(since, { bad: 'fail', good: 'ok' })
      if (!threw) return clock
    }
    throw new Error('never quarantined')
  }

  it('quarantines on the failure that meets both thresholds, and that run resolves', () => {
    const at = failUntilQuarantined()
    // failures at 0, 6, 12, 18 h reject; the fifth, at 24 h, meets 5 runs and 24 h
    expect(at).toBe(T0 + 24 * H)
    expect(record('bad')).toMatchObject({ consecutiveFailures: 5, quarantinedAt: at, sinceAt: T0, firstFailedAt: T0 })
  })

  it('skips a quarantined chat and keeps its position while the account sync time moves', () => {
    failUntilQuarantined()
    clock = T0 + 30 * H
    const { threw, plans } = cycle(T0 + 24 * H, { bad: 'fail', good: 'ok' })
    expect(threw).toBe(false)
    expect(plans.bad.skip).toBe(true)
    expect(plans.bad.since.getTime() / 1000).toBe(T0)
    expect(record('bad')?.sinceAt).toBe(T0)
  })

  it('retries after the back-off; a failed retry does not reject and keeps the position', () => {
    failUntilQuarantined()
    clock = T0 + 48 * H
    const { threw, plans } = cycle(T0 + 40 * H, { bad: 'fail' })
    expect(plans.bad).toMatchObject({ skip: false, retry: true })
    expect(plans.bad.since.getTime() / 1000).toBe(T0)
    expect(threw).toBe(false)
    expect(record('bad')).toMatchObject({ sinceAt: T0, lastAttemptAt: T0 + 48 * H, consecutiveFailures: 6 })
    expect(record('bad')?.quarantinedAt).not.toBeNull()
    // not due again one hour later
    clock = T0 + 49 * H
    expect(cycle(T0 + 48 * H, { bad: 'fail' }).plans.bad.skip).toBe(true)
  })

  it('retries at once with --retry-quarantined', () => {
    failUntilQuarantined()
    clock = T0 + 25 * H
    const { plans } = cycle(T0 + 24 * H, { bad: 'ok' }, { options: { retryQuarantined: true } })
    expect(plans.bad).toMatchObject({ skip: false, retry: true })
  })

  it('a recovered chat is read from its old position, kept once more from the recovering fetch, then removed', () => {
    failUntilQuarantined()
    clock = T0 + 50 * H
    const recovery = cycle(T0 + 40 * H, { bad: 'ok' })
    expect(recovery.plans.bad.since.getTime() / 1000).toBe(T0)
    expect(record('bad')).toMatchObject({ consecutiveFailures: 0, quarantinedAt: null, sinceAt: T0 + 50 * H })

    clock = T0 + 51 * H
    const next = cycle(T0 + 50.5 * H, { bad: 'ok' })
    expect(next.plans.bad.since.getTime() / 1000).toBe(T0 + 50 * H)
    expect(record('bad')).toBeUndefined()
  })

  it('a failure after recovery starts a new streak at 1 and rejects again', () => {
    failUntilQuarantined()
    clock = T0 + 50 * H
    cycle(T0 + 40 * H, { bad: 'ok' })
    clock = T0 + 51 * H
    expect(cycle(T0 + 50 * H, { bad: 'fail' }).threw).toBe(true)
    expect(record('bad')).toMatchObject({ consecutiveFailures: 1, firstFailedAt: T0 + 51 * H, sinceAt: T0 + 50 * H, quarantinedAt: null })
  })

  it('forgetQuarantined drops quarantined and failing chats (an orphan record too), and keeps recovered ones', () => {
    failUntilQuarantined()
    clock = T0 + 30 * H
    cycle(T0 + 24 * H, { other: 'fail', good: 'ok' })
    clock = T0 + 31 * H
    cycle(T0 + 24 * H, { back: 'fail', good: 'ok' })
    clock = T0 + 32 * H
    cycle(T0 + 24 * H, { back: 'ok' })
    expect(forgetQuarantined('signal', 'acct')).toBe(2)
    expect(listChatFailures('signal', 'acct').map((r) => r.chatExternalId)).toEqual(['back'])
  })

  it('with KHIPU_QUARANTINE_AFTER_RUNS=0 a chat quarantined earlier is fetched again and its failure rejects', () => {
    failUntilQuarantined()
    clock = T0 + 25 * H
    const { threw, plans } = cycle(T0 + 24 * H, { bad: 'fail', good: 'ok' }, { settings: { ...SETTINGS, afterRuns: 0 } })
    expect(plans.bad).toMatchObject({ skip: false })
    expect(plans.bad.since.getTime() / 1000).toBe(T0)
    expect(threw).toBe(true)
  })

  it('logs one summary line for the skipped chats of a run', () => {
    failUntilQuarantined()
    const lines: string[] = []
    clock = T0 + 30 * H
    const run = beginChatRun('signal', 'acct', new Date((T0 + 24 * H) * 1000), { now: () => clock, settings: SETTINGS, log: (l) => lines.push(l) })
    run.plan('bad')
    run.finish()
    expect(lines).toEqual(['[signal] skipped 1 quarantined chat(s): Chat bad; retry: node bin/khipu sync signal@acct --retry-quarantined'])
  })
})

describe('a daemon cycle and a one-shot sync at the same time', () => {
  it('loses no failure count when two runs fail the same chat', () => {
    const a = beginChatRun('signal', 'acct', new Date(T0 * 1000), { now: () => clock, settings: SETTINGS, log: () => undefined })
    const b = beginChatRun('signal', 'acct', new Date(T0 * 1000), { now: () => clock, settings: SETTINGS, log: () => undefined })
    a.failed('bad', 'Bad', new Error('x'))
    b.failed('bad', 'Bad', new Error('y'))
    expect(() => a.finish()).toThrow(ChatSyncFailedError)
    expect(() => b.finish()).toThrow(ChatSyncFailedError)
    expect(record('bad')?.consecutiveFailures).toBe(2)
  })

  it('a run that skipped the chat while another recovered it leaves no gap', () => {
    // quarantine `bad`
    for (let i = 0; i < 5; i++) {
      clock = T0 + i * 6 * H
      cycle(T0, { bad: 'fail' })
    }
    clock = T0 + 30 * H
    const deps = { now: () => clock, settings: SETTINGS, log: () => undefined }
    // Y (daemon) snapshots first and will skip `bad`
    const y = beginChatRun('signal', 'acct', new Date((T0 + 24 * H) * 1000), deps)
    // X (one-shot --retry-quarantined) fetches `bad` and finishes before Y starts its account clock
    const x = beginChatRun('signal', 'acct', new Date((T0 + 24 * H) * 1000), { ...deps, options: { retryQuarantined: true } })
    expect(x.plan('bad').skip).toBe(false)
    const xFetchStart = clock
    x.succeeded('bad', xFetchStart)
    x.finish()
    expect(y.plan('bad').skip).toBe(true)
    y.finish()
    // Y's start time becomes the account sync time, later than X's fetch
    const accountSince = T0 + 31 * H
    clock = T0 + 32 * H
    const next = cycle(accountSince, { bad: 'ok' })
    expect(next.plans.bad.since.getTime() / 1000).toBe(xFetchStart)
    expect(record('bad')).toBeUndefined()
  })

  it('a stale snapshot does not delete a record another run put back into a failure streak', () => {
    clock = T0
    cycle(T0, { bad: 'fail' })
    clock = T0 + H
    cycle(T0, { bad: 'ok' }) // recovered
    const deps = { now: () => clock, settings: SETTINGS, log: () => undefined }
    const stale = beginChatRun('signal', 'acct', new Date(T0 * 1000), deps) // sees recovered
    const other = beginChatRun('signal', 'acct', new Date(T0 * 1000), deps)
    other.failed('bad', 'Bad', new Error('again'))
    expect(() => other.finish()).toThrow(ChatSyncFailedError)
    stale.succeeded('bad', clock)
    expect(record('bad')).toMatchObject({ consecutiveFailures: 1, sinceAt: T0 })
  })
})

// ── Signal, end to end through runPlatformSync with a fake clock ─────────────

function signalChat(id: string, title: string): BeeperChat {
  return { id, accountID: 'signal-acct-1', network: 'signal', title, type: 'single', unreadCount: 0, participants: { hasMore: false, items: [], total: 1 } }
}

function signalMessage(id: string, chatID: string, at: number): BeeperMessage {
  return {
    id, chatID, accountID: 'signal-acct-1', senderID: 'u1', senderName: 'Someone', timestamp: new Date(at * 1000).toISOString(),
    sortKey: id, type: 'TEXT', text: `text ${id}`, isSender: false, isDeleted: false, isHidden: false, linkedMessageID: undefined,
  } as unknown as BeeperMessage
}

async function* asyncGen<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item
}

describe('Signal incremental sync with a chat that is gone', () => {
  const account = 'acct'
  let broken = true
  const calls: Array<{ chat: string; since: number }> = []
  // A message the broken chat receives two hours after the last good sync.
  const missed = signalMessage('missed-1', 'bad', T0 + 2 * H)

  const client: BeeperSignalClient = {
    signalAccountIds: vi.fn().mockResolvedValue(['signal-acct-1']),
    listChats: vi.fn(() => asyncGen([signalChat('bad', 'Gone chat'), signalChat('good', 'Fine chat')])),
    listChatMessages: vi.fn(() => asyncGen([])),
    listNewChatMessages: vi.fn((chat: string, since: Date) => {
      calls.push({ chat, since: since.getTime() / 1000 })
      if (chat === 'bad') {
        if (broken) return (async function* () { throw new Error('chat not found') })()
        return asyncGen([missed].filter((m) => Date.parse(m.timestamp) / 1000 > since.getTime() / 1000))
      }
      return asyncGen([])
    }),
  }
  const adapter: PlatformAdapter = {
    platform: 'signal',
    account,
    runBackfill: async () => undefined,
    syncIncremental: async (_db: unknown, since: Date) => runIncrementalImpl(client, since, account),
  } as unknown as PlatformAdapter

  async function syncAt(hour: number, argv: string[] = []): Promise<boolean> {
    vi.setSystemTime((T0 + hour * H) * 1000)
    calls.length = 0
    try {
      await runPlatformSync(adapter, getDb(), argv)
      return true
    } catch (err) {
      expect(err).toBeInstanceOf(ChatSyncFailedError)
      return false
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    broken = true
    for (const c of [signalChat('bad', 'Gone chat'), signalChat('good', 'Fine chat')]) {
      const id = upsertChat(mapChat(c, account))
      insertMessage(mapMessage(signalMessage(`prior-${c.id}`, c.id, T0 - H), id))
    }
    setPlatformLastSyncedAt('signal', account, T0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('freezes the sync time during the streak, moves it once quarantined, and fetches the missed window on recovery', async () => {
    for (const hour of [1, 7, 13, 19]) {
      expect(await syncAt(hour)).toBe(false)
      expect(getPlatformLastSyncedAt('signal', account)).toBe(T0)
    }
    // fifth failure, 24 h after the first: quarantined, the run resolves
    expect(await syncAt(25)).toBe(true)
    expect(getPlatformLastSyncedAt('signal', account)).toBe(T0 + 25 * H)

    // skipped while quarantined; the sync time keeps moving
    expect(await syncAt(31)).toBe(true)
    expect(calls.map((c) => c.chat)).toEqual(['good'])
    expect(getPlatformLastSyncedAt('signal', account)).toBe(T0 + 31 * H)

    // the chat comes back; the automatic retry (24 h after the last attempt) reads it from T0
    broken = false
    expect(await syncAt(50)).toBe(true)
    expect(calls.find((c) => c.chat === 'bad')?.since).toBe(T0)
    const bad = getChats().find((c) => c.external_id === 'bad')!
    expect(getMessages(bad.id as unknown as number, 10).map((m) => m.external_id)).toContain('missed-1')

    // one more read from the recovery fetch, then the record is gone
    expect(await syncAt(51)).toBe(true)
    expect(calls.find((c) => c.chat === 'bad')?.since).toBe(T0 + 50 * H)
    expect(listChatFailures('signal', account)).toEqual([])
  })

  it('--retry-quarantined retries at once, --forget-quarantined drops the chat', async () => {
    for (const hour of [1, 7, 13, 19, 25]) await syncAt(hour)
    expect(await syncAt(26)).toBe(true)
    expect(calls.map((c) => c.chat)).toEqual(['good'])

    expect(await syncAt(27, ['--retry-quarantined'])).toBe(true)
    expect(calls.map((c) => c.chat)).toEqual(['bad', 'good'])

    expect(await syncAt(28, ['--forget-quarantined'])).toBe(false)
    expect(listChatFailures('signal', account)).toMatchObject([{ chatExternalId: 'bad', consecutiveFailures: 1, sinceAt: T0 + 27 * H }])
  })

  it('a chat that fails only sometimes never moves the sync time past its failures', async () => {
    let hour = 1
    for (let i = 0; i < 12; i++) {
      broken = i % 3 !== 2
      const ok = await syncAt(hour)
      expect(ok).toBe(!broken)
      hour += 6
    }
    expect(listChatFailures('signal', account).every((r) => r.quarantinedAt === null)).toBe(true)
  })
})
