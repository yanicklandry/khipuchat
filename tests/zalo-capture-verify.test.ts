/**
 * End-to-end name resolution through full and incremental sync, checked against
 * the stored rows. Simulated client only; zca-js is never loaded or contacted.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { initDb, getDb, upsertChat, insertMessage } from '../src/db'
import { mapChat, mapMessage, runBackfillImpl, runIncrementalImpl } from '../src/platforms/zalo/sync'
import { ZaloThreadType, type ZaloClient, type ZaloMessage } from '../src/platforms/zalo/client'
import type { ZaloUserProfile } from '../src/platforms/zalo/user-info'

const UID_A = '1000000000000000001'
const UID_B = '1000000000000000002'

const profile = (uid: string): ZaloUserProfile => ({ uid, displayName: 'Khánh An', zaloName: null })
const answers = async (uids: readonly string[]) => uids.map(profile)
const offline = async (): Promise<ZaloUserProfile[]> => { throw new Error('offline') }

function makeClient(lookup: ZaloClient['lookupProfiles'], events: ZaloMessage[] = []) {
  let handler: ((m: ZaloMessage) => void) | null = null
  return {
    getFriends: async () => [],
    getNicknames: async () => new Map(),
    lookupProfiles: vi.fn(lookup),
    onMessage: (h: (m: ZaloMessage) => void) => { handler = h },
    start: () => { for (const e of events) handler?.(e) },
    stop: async () => {},
  } satisfies ZaloClient
}

function message(msgId: string, threadId: string, isSelf = false, senderName: string | null = null): ZaloMessage {
  return {
    msgId, threadId, isSelf, senderName,
    threadType: ZaloThreadType.User,
    senderId: isSelf ? 'me' : threadId,
    content: `text of ${msgId}`,
    ts: 1_700_000_000_000,
  }
}

/** A stored DM with two earlier messages and a recorded message count. */
function seed(uid: string, { account = 'default', name = uid } = {}): void {
  const id = upsertChat({ ...mapChat({ threadId: uid, name }, account), message_count: 2 })
  for (const n of [1, 2]) insertMessage(mapMessage(message(`old-${id}-${n}`, uid), id))
}

const chatRows = () => getDb().prepare('SELECT * FROM chats ORDER BY id').all() as Array<Record<string, unknown>>
const messageRows = () => getDb().prepare('SELECT * FROM messages ORDER BY id').all()
const storedTexts = () => getDb().prepare(
  'SELECT c.external_id AS uid, m.text FROM messages m JOIN chats c ON c.id = m.chat_id ORDER BY m.id',
).all()

const noPause = { sleep: async () => {} }
type Sync = (client: ZaloClient, account?: string, batchSize?: number) => Promise<void>
const MODES: Array<[string, Sync]> = [
  ['full', (c, account = 'default', batchSize) => runBackfillImpl(c, account, 0, { ...noPause, batchSize })],
  ['incremental', (c, account = 'default', batchSize) =>
    runIncrementalImpl(c, new Date(0), account, 0, { ...noPause, batchSize })],
]

let logs: string[]
const linesWith = (text: string) => logs.filter((l) => l.includes(text))

beforeEach(() => {
  initDb(':memory:')
  logs = []
  const record = (...args: unknown[]) => { logs.push(args.join(' ')) }
  vi.spyOn(console, 'log').mockImplementation(record)
  vi.spyOn(console, 'error').mockImplementation(record)
})
afterEach(() => { vi.restoreAllMocks() })

describe.each(MODES)('name resolution through a %s sync', (_mode, sync) => {
  it('changes only the name of a renamed chat, keeping its id, account, count and messages', async () => {
    seed(UID_A, { account: 'work' })
    seed(UID_A) // same contact in another account
    const chats = chatRows()
    const messages = messageRows()

    await sync(makeClient(answers), 'work')

    expect(chats[0]).toMatchObject({ account: 'work', message_count: 2, name: UID_A })
    expect(chatRows()).toEqual([{ ...chats[0], name: 'Khánh An' }, chats[1]])
    expect(messageRows()).toEqual(messages)
  })

  it('requests a failed uid again on the next run and renames it', async () => {
    seed(UID_A)
    const client = makeClient(offline)

    await sync(client)
    expect(chatRows()[0]).toMatchObject({ name: UID_A })

    client.lookupProfiles.mockImplementation(answers)
    await sync(client)

    expect(client.lookupProfiles.mock.calls).toEqual([[[UID_A]], [[UID_A]]])
    expect(chatRows()[0]).toMatchObject({ name: 'Khánh An' })
    expect(linesWith('Chat names:')).toEqual([
      '[zalo] Chat names: 0 renamed, 1 still named by uid (1 of 1 lookups failed).',
      '[zalo] Chat names: 1 renamed, 0 still named by uid.',
    ])
  })

  it('stores every captured message and succeeds when every lookup fails', async () => {
    seed(UID_A)
    const events = [message('m-1', UID_A), message('m-2', UID_B, true, 'Me'), message('m-3', UID_B)]
    const client = makeClient(offline, events)

    // One uid per request, so that two separate lookups both fail.
    await expect(sync(client, 'default', 1)).resolves.toBeUndefined()

    expect(client.lookupProfiles).toHaveBeenCalledTimes(2)
    expect(storedTexts().slice(2)).toEqual([
      { uid: UID_A, text: 'text of m-1' },
      { uid: UID_B, text: 'text of m-2' },
      { uid: UID_B, text: 'text of m-3' },
    ])
    expect(chatRows().map((c) => c['name'])).toEqual([UID_A, UID_B])
    expect(linesWith('Chat names:')).toEqual([
      '[zalo] Chat names: 0 renamed, 2 still named by uid (2 of 2 lookups failed).',
    ])
  })

  it('names a new thread whose first message is outgoing by lookup in the same run', async () => {
    const client = makeClient(answers, [message('m-1', UID_A, true, 'Me')])

    await sync(client)

    expect(client.lookupProfiles.mock.calls).toEqual([[[UID_A]]])
    expect(chatRows()).toMatchObject([{ external_id: UID_A, name: 'Khánh An' }])
    expect(storedTexts()).toEqual([{ uid: UID_A, text: 'text of m-1' }])
    expect(linesWith('Chat names:')).toEqual(['[zalo] Chat names: 1 renamed, 0 still named by uid.'])
  })

  it('logs a batch with no matching profile and changes nothing', async () => {
    seed(UID_A)
    seed(UID_B)
    const chats = chatRows()
    const messages = messageRows()

    await sync(makeClient(async () => []))

    expect(linesWith('Name lookup')).toEqual([
      '[zalo] Name lookup batch 1 of 1 returned no matching profiles (2 contacts).',
    ])
    expect(chatRows()).toEqual(chats)
    expect(messageRows()).toEqual(messages)
    expect(linesWith('Chat names:')).toEqual(['[zalo] Chat names: 0 renamed, 2 still named by uid.'])
  })

  it('makes no request and logs no name report when no chat is uid-named', async () => {
    seed(UID_A, { name: 'Minh Chau' })
    seed(UID_B, { account: 'work' }) // uid-named, but not the synced account
    const client = makeClient(answers, [message('m-1', UID_A, false, 'Minh Chau')])

    await sync(client)

    expect(client.lookupProfiles).not.toHaveBeenCalled()
    expect(storedTexts()).toHaveLength(5)
    expect(linesWith('Chat names:')).toEqual([])
    expect(linesWith('Name lookup')).toEqual([])
  })
})
