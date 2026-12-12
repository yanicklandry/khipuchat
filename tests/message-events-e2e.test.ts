import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { PlatformAdapter } from '../src/platforms/types'

let dir: string
let file: string

beforeEach(() => {
  vi.resetModules()
  vi.stubEnv('DB_KEY', '')
  vi.spyOn(console, 'log').mockImplementation(() => undefined)
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-events-e2e-'))
  file = path.join(dir, 'khipuchat.db')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Loads a fresh copy of the archive modules (a process restart) on the same archive file. */
async function boot() {
  const db = await import('../src/db')
  const bus = await import('../src/event-bus')
  const watchEvents = await import('../src/watch-events')
  const database = db.initDb(file)
  return { db, bus, watchEvents, database }
}

/** A fake adapter that stores `perCall` new messages per call, yielding between inserts. */
function fakeAdapter(db: typeof import('../src/db'), platform: 'discord' | 'slack', account: string, perCall: number): PlatformAdapter {
  let seq = 0
  const run = async (): Promise<void> => {
    const chatId = db.upsertChat({ external_id: `chan-${account}`, account, name: account, type: 'group', username: null, platform })
    for (let i = 0; i < perCall; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      db.insertMessage({
        external_id: `${account}-${++seq}`, chat_id: chatId, sender_id: 'u', sender_name: 'U', text: `hi ${seq}`,
        type: 'text', timestamp: 1_700_000_000 + seq, is_sender: 0, reply_to_external_id: null, platform,
      })
    }
  }
  return { platform, account, runBackfill: run, syncIncremental: async () => run(), startListener: () => undefined }
}

describe('message-events end to end', () => {
  it('runs the consumer loop across daemon cycles, a restart, and retention', async () => {
    let { db, bus, watchEvents, database } = await boot()
    const discord = fakeAdapter(db, 'discord', 'alice', 2)
    const slack = fakeAdapter(db, 'slack', 'work', 3)

    bus.registerConsumer('triage-agent')
    bus.registerConsumer('slow-reader', { startFrom: 'beginning' })

    // Cycle 1, concurrent: no sync point yet, so both accounts take the full path (backfill).
    await Promise.all([watchEvents.runAdapterCycle(discord, database), watchEvents.runAdapterCycle(slack, database)])
    const afterFirst = bus.readEvents('triage-agent', { includeBackfill: true }).events
    expect(afterFirst.map(e => e.origin)).toEqual(Array(5).fill('backfill'))
    expect(bus.readEvents('triage-agent').events).toEqual([])

    // The consumer catches up past the backfill, then waits; cycle 2 wakes it.
    const caughtUp = bus.readEvents('triage-agent')
    bus.ack('triage-agent', caughtUp.ackId as number)
    expect(bus.readEvents('triage-agent').ackId).toBeNull()
    const woken = bus.waitForEvents({ timeoutMs: 60_000 })

    // A one-shot `khipu sync` records the sync time (the daemon write, decision D1, waits for the owner).
    db.setPlatformLastSyncedAt('discord', 'alice', 1)
    db.setPlatformLastSyncedAt('slack', 'work', 1)
    // Cycle 2 takes the incremental path.
    await Promise.all([watchEvents.runAdapterCycle(discord, database), watchEvents.runAdapterCycle(slack, database)])
    await expect(woken).resolves.toBe('signalled')

    const batch = bus.readEvents('triage-agent')
    expect(batch.events).toHaveLength(5)
    expect(batch.events.every(e => e.origin === 'live')).toBe(true)
    // The two accounts' origins never mixed: each account has its backfill and its live events.
    const byAccount = database.prepare('SELECT account, origin, COUNT(*) AS n FROM message_events GROUP BY account, origin ORDER BY account, origin').all()
    expect(byAccount).toEqual([
      { account: 'alice', origin: 'backfill', n: 2 }, { account: 'alice', origin: 'live', n: 2 },
      { account: 'work', origin: 'backfill', n: 3 }, { account: 'work', origin: 'live', n: 3 },
    ])
    bus.ack('triage-agent', batch.ackId as number)

    // The slow reader reads without acknowledging, then the process restarts.
    const unacked = bus.readEvents('slow-reader', { includeBackfill: true })
    expect(unacked.events).toHaveLength(10)
    database.close()
    vi.resetModules()
    ;({ db, bus, watchEvents, database } = await boot())
    expect(bus.readEvents('slow-reader', { includeBackfill: true })).toEqual(unacked)
    expect(bus.readEvents('triage-agent')).toEqual({ events: [], ackId: null })

    // Retention deletes only what every consumer has passed.
    database.prepare('UPDATE message_events SET created_at = 0').run()
    bus.ack('slow-reader', 4)
    expect(bus.pruneEvents({ retentionDays: 7 })).toBe(4)
    expect(bus.readEvents('slow-reader', { includeBackfill: true }).events.map(e => e.id)).toEqual([5, 6, 7, 8, 9, 10])
    database.close()
  })
})
