import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb, getDb, upsertChat, getChats, insertMessage, getMessages, type Chat } from '../src/db'
import {
  resolveUidChatNames, uidNamedChatIds, formatNameReport,
  type NameResolutionOptions, type NameResolutionReport,
} from '../src/platforms/zalo/names'
import type { ZaloUserProfile } from '../src/platforms/zalo/user-info'

// Zalo is only ever the simulated `lookupProfiles` below: nothing is contacted (6.1).
const uid = (n: number) => String(7_000_000_000 + n)
const profile = (id: string): ZaloUserProfile => ({ uid: id, displayName: `Name ${id.slice(-3)}`, zaloName: null })
const answer = async (uids: readonly string[]) => uids.map(profile)
const seed = (externalId: string, overrides: Partial<Chat> = {}) => upsertChat({
  external_id: externalId, account: 'default', platform: 'zalo', type: 'private',
  username: null, name: externalId, ...overrides,
})
const seedMany = (count: number) => Array.from({ length: count }, (_, i) => ({ uid: uid(i), id: seed(uid(i)) }))
const nameOf = (id: number) => getChats().find(c => c.id === id)?.name
const sleep = vi.fn(async (_ms: number) => {})
const run = (lookupProfiles: typeof answer, options: NameResolutionOptions = {}) =>
  resolveUidChatNames({ lookupProfiles }, 'default', { sleep, ...options })
const logged: string[] = []

beforeEach(() => {
  initDb(':memory:')
  sleep.mockClear()
  logged.length = 0
  const record = (...args: unknown[]) => { logged.push(args.join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('resolveUidChatNames detection and rename', () => {
  it('requests and renames only the uid-named Zalo DMs of the account', async () => {
    const target = seed(uid(1))
    insertMessage({
      external_id: 'm1', chat_id: target, sender_id: uid(1), sender_name: null, text: 'hi', type: 'text',
      timestamp: 1, is_sender: 0, reply_to_external_id: null, platform: 'zalo',
      media_file_path: null, media_url: null, media_width: null, media_height: null, ocr_text: null,
    })
    const others = [
      seed(uid(2), { account: 'work' }), seed(uid(3), { platform: 'telegram' }),
      seed(uid(4), { type: 'group' }), seed(uid(5), { name: 'Lan' }),
    ]
    const snapshot = () => getChats().filter(c => c.id !== target)
    const before = snapshot()
    const row = getChats().find(c => c.id === target)
    const messages = getMessages(target, 10)
    const lookup = vi.fn(answer)

    const report = await run(lookup)

    expect(lookup.mock.calls).toEqual([[[uid(1)]]])
    expect(report).toEqual({
      candidates: 1, remaining: 0, failedBatches: 0, batches: 1,
      renamed: [{ chatId: target, uid: uid(1), name: 'Name 001' }],
    })
    expect(getChats().find(c => c.id === target)).toEqual({ ...row, name: 'Name 001' })
    expect(getMessages(target, 10)).toEqual(messages)
    expect(snapshot()).toEqual(before)
    expect(others).toHaveLength(before.length)
  })

  it('prefers the display name and leaves chats without a real name for a later run', async () => {
    const [a, b, c, d] = seedMany(4)
    const lookup = vi.fn(async (): Promise<ZaloUserProfile[]> => [
      { uid: a.uid, displayName: ' Lan ', zaloName: 'lan.n' },
      { uid: b.uid, displayName: '', zaloName: 'minh' },
      { uid: c.uid, displayName: c.uid, zaloName: '  ' },
      { uid: uid(99), displayName: 'Stranger', zaloName: null },
    ])

    const report = await run(lookup)

    expect([a, b, c, d].map(x => nameOf(x.id))).toEqual(['Lan', 'minh', c.uid, d.uid])
    expect(report).toMatchObject({ candidates: 4, remaining: 2, failedBatches: 0 })
    expect(formatNameReport(report)).toBe('[zalo] Chat names: 2 renamed, 2 still named by uid.')
    expect(uidNamedChatIds('default')).toEqual([c.id, d.id])
    lookup.mockClear()
    await run(lookup)
    expect(lookup.mock.calls).toEqual([[[c.uid, d.uid]]])
  })

  it('makes no request and reports nothing when no chat is uid-named', async () => {
    seed(uid(1), { name: 'Lan' })
    const lookup = vi.fn(answer)
    const report = await run(lookup)

    expect(lookup).not.toHaveBeenCalled()
    expect(report).toEqual({ candidates: 0, renamed: [], remaining: 0, failedBatches: 0, batches: 0 })
    expect(formatNameReport(report)).toBeNull()
    expect(formatNameReport(report, 0)).toBeNull()
    expect(logged).toEqual([])
  })
})

describe('resolveUidChatNames batching', () => {
  it('sends 45 contacts as 20, 20, 5, one at a time, with two pauses', async () => {
    const chats = seedMany(45)
    const events: string[] = []
    sleep.mockImplementation(async ms => { events.push(`pause ${ms}`) })
    const lookup = vi.fn(async (uids: readonly string[]) => {
      events.push(`start ${uids.length}`)
      await new Promise(resolve => setImmediate(resolve))
      events.push(`end ${uids.length}`)
      return uids.map(profile)
    })

    const report = await run(lookup)

    expect(events).toEqual([
      'start 20', 'end 20', 'pause 1500', 'start 20', 'end 20', 'pause 1500', 'start 5', 'end 5',
    ])
    expect(lookup.mock.calls.flatMap(([uids]) => uids)).toEqual(chats.map(c => c.uid))
    expect(report).toMatchObject({ candidates: 45, remaining: 0, batches: 3 })
  })

  it.each([[500, [20, 1]], [0, Array(21).fill(1)], [-3, Array(21).fill(1)], [8, [8, 8, 5]], [NaN, [20, 1]]])(
    'clamps batch size %s', async (batchSize, sizes) => {
      seedMany(21)
      const lookup = vi.fn(answer)
      await run(lookup, { batchSize, pauseMs: 7 })
      expect(lookup.mock.calls.map(([uids]) => uids.length)).toEqual(sizes)
      expect(sleep.mock.calls).toEqual(Array(sizes.length - 1).fill([7]))
    })
})
