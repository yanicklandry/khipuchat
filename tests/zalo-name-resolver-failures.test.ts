import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb, getDb, upsertChat, getChats } from '../src/db'
import { resolveUidChatNames, uidNamedChatIds, formatNameReport } from '../src/platforms/zalo/names'
import type { ZaloUserProfile } from '../src/platforms/zalo/user-info'

// Zalo is only ever the simulated `lookupProfiles` below: nothing is contacted (6.1).
const uid = (n: number) => String(7_000_000_000 + n)
const answer = async (uids: readonly string[]): Promise<ZaloUserProfile[]> =>
  uids.map(id => ({ uid: id, displayName: `Name ${id.slice(-3)}`, zaloName: null }))
const seedMany = (count: number) => Array.from({ length: count }, (_, i) => ({
  uid: uid(i),
  id: upsertChat({
    external_id: uid(i), account: 'default', platform: 'zalo', type: 'private', username: null, name: uid(i),
  }),
}))
const unnamed = () => getChats().filter(c => c.name === c.external_id).map(c => c.id!).sort((a, b) => a - b)
const options = { batchSize: 2, sleep: async () => {} }
const logged: string[] = []

beforeEach(() => {
  initDb(':memory:')
  logged.length = 0
  const record = (...args: unknown[]) => { logged.push(args.join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
})
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('resolveUidChatNames failures', () => {
  it('keeps only the chats of a rejected and a timed-out batch, without retrying', async () => {
    vi.useFakeTimers()
    const chats = seedMany(6)
    const lookupProfiles = vi.fn(answer)
      .mockImplementationOnce(answer)
      .mockImplementationOnce(async uids => { throw new Error(`rate limited for ${uids[0]}_0`) })
      .mockImplementationOnce(() => new Promise<ZaloUserProfile[]>(() => {}))

    const pending = resolveUidChatNames({ lookupProfiles }, 'default', options)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(logged).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    const report = await pending

    expect(lookupProfiles).toHaveBeenCalledTimes(3)
    expect(unnamed()).toEqual(chats.slice(2).map(c => c.id))
    expect(report).toMatchObject({ candidates: 6, remaining: 4, failedBatches: 2, batches: 3 })
    expect(formatNameReport(report))
      .toBe('[zalo] Chat names: 2 renamed, 4 still named by uid (2 of 3 lookups failed).')
    expect(logged).toEqual([
      '[zalo] Name lookup failed for batch 2 of 3 (2 contacts): rate limited for <redacted>',
      '[zalo] Name lookup failed for batch 3 of 3 (2 contacts): timed out',
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reports all lookups failed without leaking uids or quoted names', async () => {
    const chats = seedMany(3)
    const report = await resolveUidChatNames({
      lookupProfiles: async () => { throw new Error(`bad entry "Lan Nguyen" 'Minh'\n  uid ${chats[2].uid} 9988776655`) },
    }, 'default', { ...options, requestTimeoutMs: 50 })

    expect(report).toMatchObject({ candidates: 3, renamed: [], remaining: 3, failedBatches: 2, batches: 2 })
    expect(formatNameReport(report))
      .toBe('[zalo] Chat names: 0 renamed, 3 still named by uid (2 of 2 lookups failed).')
    expect(logged[0]).toBe(
      '[zalo] Name lookup failed for batch 1 of 2 (2 contacts): bad entry <redacted> <redacted> uid <redacted> <redacted>')
    expect(logged.join()).not.toMatch(/Lan|Minh|\d{6}/)
  })

  it('logs a successful batch with no matching profile, by counts only', async () => {
    seedMany(3)
    const report = await resolveUidChatNames({
      lookupProfiles: async () => [{ uid: uid(99), displayName: 'Stranger', zaloName: null }],
    }, 'default', options)

    expect(report).toMatchObject({ remaining: 3, failedBatches: 0, batches: 2 })
    expect(logged).toEqual([
      '[zalo] Name lookup batch 1 of 2 returned no matching profiles (2 contacts).',
      '[zalo] Name lookup batch 2 of 2 returned no matching profiles (1 contacts).',
    ])
  })

  it('carries on past a rename that the database rejects', async () => {
    const chats = seedMany(3)
    getDb().exec(`CREATE TRIGGER block_rename BEFORE UPDATE OF name ON chats
      WHEN old.id = ${chats[0].id} BEGIN SELECT RAISE(ABORT, 'disk full'); END`)

    const report = await resolveUidChatNames({ lookupProfiles: answer }, 'default', options)

    expect(unnamed()).toEqual([chats[0].id])
    expect(report).toMatchObject({ candidates: 3, remaining: 1, failedBatches: 0 })
    expect(report.renamed.map(r => r.chatId)).toEqual([chats[1].id, chats[2].id])
    expect(logged).toEqual([`[zalo] Name update failed for chat ${chats[0].id}: disk full`])
  })

  it('never throws when detection or the pause fails', async () => {
    seedMany(3)
    const paused = await resolveUidChatNames({ lookupProfiles: answer }, 'default', {
      batchSize: 2, sleep: () => { throw new Error('no timer') },
    })
    expect(paused).toMatchObject({ candidates: 3, remaining: 1 })

    getDb().close()
    logged.length = 0
    const lookupProfiles = vi.fn(answer)
    const report = await resolveUidChatNames({ lookupProfiles }, 'default', options)

    expect(report).toEqual({ candidates: 0, renamed: [], remaining: 0, failedBatches: 0, batches: 0 })
    expect(uidNamedChatIds('default')).toEqual([])
    expect(lookupProfiles).not.toHaveBeenCalled()
    expect(logged).toHaveLength(2)
    expect(logged[0]).toMatch(/^\[zalo\] Could not list uid-named chats: /)
  })
})

describe('formatNameReport', () => {
  const none = { candidates: 0, renamed: [], remaining: 0, failedBatches: 0, batches: 0 }

  it('counts chats named by capture, even with no candidates left', () => {
    expect(formatNameReport(none, 2)).toBe('[zalo] Chat names: 2 renamed, 0 still named by uid.')
    const renamed = [{ chatId: 1, uid: uid(1), name: 'Lan' }]
    expect(formatNameReport({ ...none, candidates: 3, renamed, remaining: 2, batches: 1 }, 2))
      .toBe('[zalo] Chat names: 3 renamed, 2 still named by uid.')
  })
})
