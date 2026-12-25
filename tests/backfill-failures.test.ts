/**
 * A chat that fails during a full sync (first sync, --force) keeps its missing window:
 * the next incremental run reads it from its own position (failing-chat-quarantine spec,
 * "Full syncs"). Everything runs through the two writers of the account sync time,
 * runPlatformSync (one-shot) and runAdapterCycle (daemon), with stub clients.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { TelegramClient } from 'telegram'
import { initDb, getDb, getChats, getMessages, insertMessage, upsertChat, getPlatformLastSyncedAt, setPlatformLastSyncedAt } from '../src/db'
import { listChatFailures } from '../src/platforms/chat-quarantine'
import { ChatSyncFailedError } from '../src/platforms/chat-sync-failures'
import * as signal from '../src/platforms/signal/sync'
import * as telegram from '../src/platforms/telegram/sync'
import type { BeeperChat, BeeperMessage, BeeperSignalClient } from '../src/platforms/signal/client'
import type { PlatformAdapter } from '../src/platforms/types'
import { runPlatformSync } from '../src/sync-runner'
import { runAdapterCycle } from '../src/watch-events'

vi.mock('../src/platforms/telegram/image-sync', () => ({ processImageMessages: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue(null), terminateOcr: vi.fn().mockResolvedValue(undefined) }))
// A --force run rebuilds the embeddings; no model in these tests.
vi.mock('../src/index-embeddings', () => ({ embedNewMessages: vi.fn(), embedNewChats: vi.fn(), rebuildEmbeddings: vi.fn() }))

const H = 3600
const T0 = 1_700_000_000
const ACCOUNT = 'acct'

interface Msg { readonly id: number; readonly at: number }
/** What the fake server holds, and which chats fail after how many messages (0 = at once). */
interface Server {
  chats: Record<string, Msg[]>; failing: Map<string, number>; listFails: boolean; fetched: string[]
  /** Messages whose page never loads (Signal). */
  unreadable: Set<number>
}
let server: Server

// ── Signal (Beeper backend): newest to oldest ────────────────────────────────

async function* signalMessages(chat: string, after: number): AsyncGenerator<BeeperMessage> {
  server.fetched.push(chat)
  const failAfter = server.failing.get(chat)
  let sent = 0
  for (const m of [...server.chats[chat]].sort((a, b) => b.at - a.at)) {
    if (m.at <= after) continue
    if (sent === failAfter) break
    if (server.unreadable.has(m.id)) throw new Error(`cannot load message ${m.id}`)
    sent++
    yield {
      id: String(m.id), chatID: chat, accountID: 's1', senderID: 'u1', senderName: 'Someone', sortKey: String(m.id),
      timestamp: new Date(m.at * 1000).toISOString(), type: 'TEXT', text: `text ${m.id}`, isSender: false,
    } as unknown as BeeperMessage
  }
  if (failAfter !== undefined) throw new Error(`cannot read chat ${chat}`)
}

const signalClient: BeeperSignalClient = {
  signalAccountIds: async () => ['s1'],
  async *listChats() {
    for (const id of Object.keys(server.chats)) {
      yield { id, accountID: 's1', network: 'signal', title: `Chat ${id}`, type: 'single', unreadCount: 0 } as unknown as BeeperChat
    }
    if (server.listFails) throw new Error('chat list timed out')
  },
  listChatMessages: (chat) => signalMessages(chat, -1),
  listNewChatMessages: (chat, since) => signalMessages(chat, since.getTime() / 1000),
}

const signalAdapter: PlatformAdapter = {
  platform: 'signal',
  account: ACCOUNT,
  runBackfill: () => signal.runBackfillImpl(signalClient, ACCOUNT),
  syncIncremental: (_db, since) => signal.runIncrementalImpl(signalClient, since, ACCOUNT),
  startListener: () => undefined,
}

// ── Telegram: newest messages for a first read, then forward from an id ──────

const telegramClient = {
  async getDialogs() {
    return Object.entries(server.chats).map(([id, msgs]) => ({
      entity: { className: 'User', id: BigInt(id), firstName: `Chat ${id}`, lastName: null, username: null },
      date: Math.max(...msgs.map((m) => m.at)),
    }))
  },
  async getMessages(entity: { id: bigint }, opts: { limit: number; offsetId?: number; reverse?: boolean }) {
    const chat = String(entity.id)
    server.fetched.push(chat)
    if (server.failing.has(chat)) throw new Error(`cannot read chat ${chat}`)
    const newestFirst = [...server.chats[chat]].sort((a, b) => b.id - a.id)
    const page = opts.reverse
      ? newestFirst.reverse().filter((m) => m.id > (opts.offsetId ?? 0)).slice(0, opts.limit)
      : newestFirst.slice(0, opts.limit)
    return page.map((m) => ({ className: 'Message', id: m.id, message: `text ${m.id}`, date: m.at, out: false }))
  },
} as unknown as TelegramClient

const noSleep = async (): Promise<void> => undefined
const telegramAccount = (account: string): PlatformAdapter => ({
  platform: 'telegram',
  account,
  runBackfill: () => telegram.runBackfill(telegramClient, noSleep, 100, 200, account),
  syncIncremental: (_db, since) => telegram.syncIncrementalImpl(telegramClient, since, noSleep, 100, 200, account),
  startListener: () => undefined,
})
const telegramAdapter = telegramAccount(ACCOUNT)

// ── Helpers ──────────────────────────────────────────────────────────────────

function chatRow(platform: string, chat: string): number | undefined {
  return getChats().find((c) => c.platform === platform && c.external_id === chat)?.id as number | undefined
}
function stored(platform: string, chat: string): number[] {
  const id = chatRow(platform, chat)
  return id === undefined ? [] : getMessages(id, 1000).map((m) => Number(m.external_id)).sort((a, b) => a - b)
}
function record(platform: string, chat: string) {
  return listChatFailures(platform, ACCOUNT).find((r) => r.chatExternalId === chat)
}
/** Resolves true when the run resolved, false when it rejected because of its chats. */
async function run(work: () => Promise<unknown>, hour: number): Promise<boolean> {
  vi.setSystemTime((T0 + hour * H) * 1000)
  server.fetched = []
  try {
    await work()
    return true
  } catch (err) {
    expect(err).toBeInstanceOf(ChatSyncFailedError)
    return false
  }
}
const syncAt = (adapter: PlatformAdapter, hour: number, argv: string[] = []) => run(() => runPlatformSync(adapter, getDb(), argv), hour)
const cycleAt = (adapter: PlatformAdapter, hour: number) => run(() => runAdapterCycle(adapter, getDb()), hour)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  initDb(':memory:')
  server = {
    chats: {
      1: [{ id: 11, at: T0 - 30 * H }, { id: 12, at: T0 - 20 * H }, { id: 13, at: T0 - 10 * H }],
      2: [{ id: 21, at: T0 - 5 * H }],
    },
    failing: new Map(),
    listFails: false,
    fetched: [],
    unreadable: new Set(),
  }
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe.each([
  ['signal', signalAdapter],
  ['telegram', telegramAdapter],
] as const)('%s: a chat that fails in a full sync', (platform, adapter) => {
  it.each([
    ['one-shot', syncAt],
    ['daemon', cycleAt],
  ] as const)('first sync (%s): the next incremental run reads the chat from the start', async (_name, sync) => {
    server.failing.set('1', 2)
    expect(await sync(adapter, 0)).toBe(true)
    expect(getPlatformLastSyncedAt(platform, ACCOUNT)).toBe(T0)
    expect(stored(platform, '2')).toEqual([21])
    const failed = record(platform, '1')

    server.failing.clear()
    expect(await sync(adapter, 1)).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13])
    expect(failed).toMatchObject({ consecutiveFailures: 1, sinceAt: 0, quarantinedAt: null })
  })

  it('--force: the next incremental run reads the chat from the previous sync time', async () => {
    expect(await syncAt(adapter, 0)).toBe(true)
    server.chats[1].push({ id: 14, at: T0 + 2 * H })
    server.failing.set('1', 0)
    expect(await syncAt(adapter, 3, ['--force'])).toBe(true)
    expect(getPlatformLastSyncedAt(platform, ACCOUNT)).toBe(T0 + 3 * H)
    const failed = record(platform, '1')

    server.failing.clear()
    expect(await syncAt(adapter, 4)).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13, 14])
    expect(failed?.sinceAt).toBe(T0)
  })

  it('--force: a chat never read before is retried from the start', async () => {
    expect(await syncAt(adapter, 0)).toBe(true)
    server.chats[3] = [{ id: 31, at: T0 - 40 * H }, { id: 32, at: T0 + 2 * H }]
    server.failing.set('3', 1)
    expect(await syncAt(adapter, 3, ['--force'])).toBe(true)
    const failed = record(platform, '3')

    server.failing.clear()
    expect(await syncAt(adapter, 4)).toBe(true)
    expect(stored(platform, '3')).toEqual([31, 32])
    expect(failed?.sinceAt).toBe(0)
  })

  it('loses nothing with quarantine off (KHIPU_QUARANTINE_AFTER_RUNS=0)', async () => {
    vi.stubEnv('KHIPU_QUARANTINE_AFTER_RUNS', '0')
    server.failing.set('1', 0)
    expect(await syncAt(adapter, 0)).toBe(true)
    // Still failing in an incremental run: that run rejects, as without quarantine.
    expect(await syncAt(adapter, 1)).toBe(false)
    expect(getPlatformLastSyncedAt(platform, ACCOUNT)).toBe(T0)
    server.failing.clear()
    expect(await syncAt(adapter, 2)).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13])
  })

  it('a full sync in which every chat fails rejects, counts toward nothing and keeps the sync time', async () => {
    server.failing.set('1', 0).set('2', 0)
    expect(await syncAt(adapter, 0)).toBe(false)
    expect(getPlatformLastSyncedAt(platform, ACCOUNT)).toBeNull()
    expect(listChatFailures(platform, ACCOUNT)).toEqual([])

    server.failing.clear()
    expect(await syncAt(adapter, 1)).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13])
    expect(stored(platform, '2')).toEqual([21])
  })

  it('rejects when the failure cannot be recorded, so the sync time does not move', async () => {
    getDb().exec("CREATE TRIGGER no_record BEFORE INSERT ON chat_sync_failures BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    server.failing.set('1', 0)
    expect(await syncAt(adapter, 0)).toBe(false)
    expect(getPlatformLastSyncedAt(platform, ACCOUNT)).toBeNull()
  })

  it('a failure in a full sync continues the streak and can quarantine the chat', async () => {
    expect(await syncAt(adapter, 0)).toBe(true)
    server.chats[1].push({ id: 14, at: T0 + H / 2 })
    server.failing.set('1', 0)
    for (const hour of [1, 7, 13, 19]) {
      server.chats[2].push({ id: 100 + hour, at: T0 + (hour - 0.5) * H })
      expect(await syncAt(adapter, hour)).toBe(false)
    }
    server.chats[2].push({ id: 125, at: T0 + 24.5 * H })
    expect(await syncAt(adapter, 25, ['--force'])).toBe(true)
    expect(record(platform, '1')).toMatchObject({ consecutiveFailures: 5, sinceAt: T0 })
    expect(record(platform, '1')?.quarantinedAt).not.toBeNull()

    server.failing.clear()
    expect(await syncAt(adapter, 26, ['--retry-quarantined'])).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13, 14])
  })

  it('a full sync that reads a quarantined chat ends the quarantine with nothing missing', async () => {
    expect(await syncAt(adapter, 0)).toBe(true)
    server.chats[1].push({ id: 14, at: T0 + 2 * H })
    getDb().prepare(`INSERT INTO chat_sync_failures (platform, account, chat_external_id, chat_label, consecutive_failures,
      first_failed_at, last_attempt_at, last_error, since_at, quarantined_at, updated_at)
      VALUES (?, ?, '1', 'Chat 1', 5, ?, ?, 'gone', ?, ?, ?)`).run(platform, ACCOUNT, T0 + H, T0 + 39 * H, T0, T0 + 39 * H, T0 + 39 * H)
    setPlatformLastSyncedAt(platform, ACCOUNT, T0 + 39 * H)
    expect(await syncAt(adapter, 40)).toBe(true)
    expect(server.fetched).not.toContain('1')

    expect(await syncAt(adapter, 41, ['--force'])).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13, 14])
    expect(record(platform, '1')).toMatchObject({ consecutiveFailures: 0, quarantinedAt: null, sinceAt: T0 + 41 * H })

    // Read once more from the recovering fetch, then the record is gone.
    server.chats[1].push({ id: 15, at: T0 + 41.5 * H })
    expect(await syncAt(adapter, 42)).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13, 14, 15])
    expect(record(platform, '1')).toBeUndefined()
  })

  it('a second full sync adds no duplicates and leaves no record', async () => {
    expect(await syncAt(adapter, 0)).toBe(true)
    expect(await syncAt(adapter, 1, ['--force'])).toBe(true)
    expect(stored(platform, '1')).toEqual([11, 12, 13])
    expect(stored(platform, '2')).toEqual([21])
    expect(listChatFailures(platform, ACCOUNT)).toEqual([])
  })
})

describe('signal: a full history that stops part way', () => {
  it('first sync: keeps what was read, and the retry reads the rest', async () => {
    server.failing.set('1', 2)
    expect(await syncAt(signalAdapter, 0)).toBe(true)
    expect(stored('signal', '1')).toEqual([12, 13])

    server.failing.clear()
    expect(await syncAt(signalAdapter, 1)).toBe(true)
    expect(stored('signal', '1')).toEqual([11, 12, 13])
  })

  it('an old page that never loads does not stop the new messages of the chat', async () => {
    server.unreadable.add(11)
    expect(await syncAt(signalAdapter, 0)).toBe(true)
    expect(stored('signal', '1')).toEqual([12, 13])
    server.chats[1].push({ id: 14, at: T0 + H / 2 })
    expect(await syncAt(signalAdapter, 1)).toBe(false)
    expect(stored('signal', '1')).toEqual([12, 13, 14])
    for (const hour of [7, 13, 19, 25]) await syncAt(signalAdapter, hour)
    expect(record('signal', '1')?.quarantinedAt).not.toBeNull()

    // Quarantined: the daily retry stores what is new, and the position still marks the gap.
    server.chats[1].push({ id: 15, at: T0 + 30 * H })
    expect(await syncAt(signalAdapter, 60)).toBe(true)
    expect(stored('signal', '1')).toEqual([12, 13, 14, 15])
    expect(record('signal', '1')?.sinceAt).toBe(0)

    server.unreadable.clear()
    expect(await syncAt(signalAdapter, 61, ['--retry-quarantined'])).toBe(true)
    expect(stored('signal', '1')).toEqual([11, 12, 13, 14, 15])
  })

  it.each([[[3], 4], [[1, 7, 13, 19, 25, 26], 51]])('--force (at %j h) rescues what is readable of a chat never read whose old page never loads', async (hours, retryHour) => {
    expect(await syncAt(signalAdapter, 0)).toBe(true)
    server.chats[3] = [{ id: 31, at: T0 - 40 * H }, { id: 32, at: T0 + H / 2 }]
    server.unreadable.add(31)
    // Incremental runs first (until quarantine in the second case), then the --force.
    for (const hour of hours.slice(0, -1)) await syncAt(signalAdapter, hour)
    expect(await syncAt(signalAdapter, hours.at(-1)!, ['--force'])).toBe(true)
    expect(record('signal', '3')?.sinceAt).toBe(0)

    server.chats[3].push({ id: 33, at: T0 + (retryHour - 0.5) * H })
    await syncAt(signalAdapter, retryHour)
    expect(stored('signal', '3')).toEqual([32, 33])
    expect(record('signal', '3')?.sinceAt).toBe(0)

    server.unreadable.clear()
    expect(await syncAt(signalAdapter, retryHour + 1, ['--retry-quarantined'])).toBe(true)
    expect(stored('signal', '3')).toEqual([31, 32, 33])
  })

  it.each(['every chat fails', 'the chat list fails'])('--force, a chat never read, then %s: the chat stays first-time', async (reason) => {
    expect(await syncAt(signalAdapter, 0)).toBe(true)
    server.chats = { 3: [{ id: 31, at: T0 - 40 * H }, { id: 32, at: T0 + 2 * H }], ...server.chats }
    server.failing.set('3', 1)
    if (reason === 'every chat fails') server.failing.set('1', 0).set('2', 0)
    else server.listFails = true
    vi.setSystemTime((T0 + 3 * H) * 1000)
    await expect(runPlatformSync(signalAdapter, getDb(), ['--force'])).rejects.toThrow()
    expect(getPlatformLastSyncedAt('signal', ACCOUNT)).toBe(T0)

    server.failing.clear()
    server.listFails = false
    expect(await syncAt(signalAdapter, 4)).toBe(true)
    expect(stored('signal', '3')).toEqual([31, 32])
  })
})

describe('telegram: positions and partial reads', () => {
  it('a chat whose last good read is older than the sync time is retried from that read', async () => {
    // An archive from before this fix: a full sync skipped chat 1 and moved the sync time past it.
    expect(await syncAt(telegramAdapter, 0)).toBe(true)
    server.chats[1].push({ id: 14, at: T0 + 2 * H })
    setPlatformLastSyncedAt('telegram', ACCOUNT, T0 + 5 * H)
    server.failing.set('1', 0)
    server.chats[2].push({ id: 22, at: T0 + 5.5 * H })
    expect(await syncAt(telegramAdapter, 6, ['--force'])).toBe(true)

    server.failing.clear()
    expect(await syncAt(telegramAdapter, 7)).toBe(true)
    expect(stored('telegram', '1')).toEqual([11, 12, 13, 14])
  })

  it('a chat shared with another account is read, and retried, by what this account read', async () => {
    const other = telegramAccount('other')
    expect(await syncAt(other, 0)).toBe(true)
    // First sync of this account: the other account's reads must not make its chats look read.
    expect(await syncAt(telegramAdapter, 1)).toBe(true)
    expect(getDb().prepare("SELECT COUNT(*) FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.account = ?").pluck().get(ACCOUNT)).toBe(4)

    server.chats[1].push({ id: 14, at: T0 + 2 * H })
    expect(await syncAt(other, 4)).toBe(true)
    setPlatformLastSyncedAt('telegram', ACCOUNT, T0 + 5 * H)
    server.failing.set('1', 0)
    server.chats[2].push({ id: 22, at: T0 + 5.5 * H })
    expect(await syncAt(telegramAdapter, 6, ['--force'])).toBe(true)
    expect(record('telegram', '1')?.sinceAt).toBe(T0 + H)
  })

  it('a message that arrives during the image work of a full sync is read by a following --force', async () => {
    const { processImageMessages } = await import('../src/platforms/telegram/image-sync')
    vi.mocked(processImageMessages).mockImplementationOnce(async () => {
      server.chats[1].push({ id: 14, at: T0 + 20 })
      vi.setSystemTime((T0 + 60) * 1000)
    })
    expect(await syncAt(telegramAdapter, 0)).toBe(true)
    expect(await syncAt(telegramAdapter, 1, ['--force'])).toBe(true)
    expect(stored('telegram', '1')).toEqual([11, 12, 13, 14])
  })

  it('a first read that cannot be stored whole stores nothing, so the retry reads it all', async () => {
    getDb().exec("CREATE TRIGGER bad_row BEFORE INSERT ON messages WHEN NEW.external_id = '11' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    expect(await syncAt(telegramAdapter, 0)).toBe(true)
    expect(stored('telegram', '1')).toEqual([])
    getDb().exec('DROP TRIGGER bad_row')
    expect(await syncAt(telegramAdapter, 1)).toBe(true)
    expect(stored('telegram', '1')).toEqual([11, 12, 13])
  })

  it('a failure after the messages were stored is not recorded', async () => {
    const { processImageMessages } = await import('../src/platforms/telegram/image-sync')
    vi.mocked(processImageMessages).mockRejectedValueOnce(new Error('image download failed'))
    expect(await syncAt(telegramAdapter, 0)).toBe(true)
    expect(stored('telegram', '1')).toEqual([11, 12, 13])
    expect(listChatFailures('telegram', ACCOUNT)).toEqual([])
  })

  it('a dialog with nothing new is not attempted and keeps its record', async () => {
    const id = upsertChat({ external_id: '1', account: ACCOUNT, name: 'Chat 1', type: 'user', username: null, platform: 'telegram' })
    insertMessage({ external_id: '13', chat_id: id, sender_id: null, sender_name: null, text: 'x', type: 'text', timestamp: T0 - 10 * H, is_sender: 0, reply_to_external_id: null, platform: 'telegram' })
    getDb().prepare('UPDATE chats SET last_synced_at = ? WHERE id = ?').run(T0, id)
    getDb().prepare(`INSERT INTO chat_sync_failures (platform, account, chat_external_id, chat_label, consecutive_failures,
      first_failed_at, last_attempt_at, last_error, since_at, quarantined_at, updated_at)
      VALUES ('telegram', ?, '1', 'Chat 1', 2, ?, ?, 'x', ?, NULL, ?)`).run(ACCOUNT, T0, T0, T0 - 11 * H, T0)
    expect(await syncAt(telegramAdapter, 1, ['--force'])).toBe(true)
    expect(server.fetched).toEqual(['2'])
    expect(record('telegram', '1')).toMatchObject({ consecutiveFailures: 2, sinceAt: T0 - 11 * H })
  })
})
