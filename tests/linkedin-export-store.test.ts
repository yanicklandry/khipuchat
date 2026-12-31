import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, initDb, searchMessages } from '../src/db'
import { embed, EmbeddingsClosedError, embedOne } from '../src/embeddings'
import { embedNewChats, embedNewMessages } from '../src/index-embeddings'
import { decideChat } from '../src/platforms/linkedin/export/chat-rules'
import { buildPlan, type ImportPlan } from '../src/platforms/linkedin/export/plan'
import { readMessages } from '../src/platforms/linkedin/export/rows'
import { storePlan, type StoreResult } from '../src/platforms/linkedin/export/store'
import { getUnindexedChats, isIndexed, upsertChatVector, upsertEmbeddingMeta } from '../src/vec-db'
import { messagesCsv, type CsvRows, type MessageKey } from './helpers/linkedin-export'

// Stands in for the model, which is never loaded: vector n holds the number n, the nth text given to it.
const { given, vectorOf } = vi.hoisted(() => {
  const given: string[] = []
  return { given, vectorOf: (text: string) => new Float32Array(384).fill(given.push(text)) }
})
vi.mock('../src/embeddings', async (original) => ({
  ...await original<typeof import('../src/embeddings')>(),
  embed: vi.fn(async (input: string[]) => input.map(vectorOf)),
  embedOne: vi.fn(async (text: string) => vectorOf(text)),
}))
// The real helpers, watched to see the groups they receive.
vi.mock('../src/index-embeddings', async (original) => {
  const real = await original<typeof import('../src/index-embeddings')>()
  return { ...real, embedNewMessages: vi.fn(real.embedNewMessages), embedNewChats: vi.fn(real.embedNewChats) }
})
// The real rules, so that a test can act between the first read and the first write of a conversation.
vi.mock('../src/platforms/linkedin/export/chat-rules', async (original) => {
  const real = await original<typeof import('../src/platforms/linkedin/export/chat-rules')>()
  return { ...real, decideChat: vi.fn(real.decideChat) }
})

type Row = CsvRows<MessageKey>[number]

const SAM = 'https://www.linkedin.com/in/sam-sample'
const JANE = 'https://www.linkedin.com/in/jane-example'
const ALEX = 'https://www.linkedin.com/in/alex-test'

const at = (minute: number): string => `2024-01-02 03:${String(minute).padStart(2, '0')}:00 UTC`
const seconds = (minute: number): number => Date.UTC(2024, 0, 2, 3, minute) / 1000

const fromJane = (minute: number, content: string, more: Row = {}): Row =>
  ({ conversationId: 'c-direct', date: at(minute), content, ...more })
const fromSam = (minute: number, content: string, more: Row = {}): Row => fromJane(minute, content, {
  from: 'Sam Sample', senderProfile: SAM, to: 'Jane Example', recipientProfiles: JANE, ...more,
})
const FROM_ALEX: Row = { from: 'Alex Test', senderProfile: ALEX }

const GREETING = fromJane(1, 'Good morning')
const REPLY = fromSam(2, 'Good evening')
const FILE_ONLY = fromJane(3, '', { attachments: 'https://example.com/file' })
const LUNCH = fromJane(4, 'Team lunch', {
  ...FROM_ALEX, conversationId: 'c-team', to: 'Sam Sample,Jane Example', recipientProfiles: `${SAM},${JANE}`,
})
const ANSWER = fromSam(5, 'Fine by me', {
  conversationId: 'c-team', to: 'Jane Example,Alex Test', recipientProfiles: `${JANE},${ALEX}`,
})
/** Newest first, as LinkedIn writes it. Sam and Jane are equally active, so only an address tells the owner. */
const EXPORT: readonly Row[] = [ANSWER, LUNCH, FILE_ONLY, REPLY, GREETING]

/** The plan of one file. The owner is unknown unless an address is given. */
function planOf(rows: readonly Row[], me: string | null = null): ImportPlan {
  const file = readMessages(Buffer.from(messagesCsv(rows)))
  if (file.kind !== 'ok') throw new Error(file.kind)
  const result = buildPlan([file.rows], null, me)
  if (!result.ok) throw new Error(result.reason)
  expect(result.plan.owner === null).toBe(me === null)
  return result.plan
}

const load = (rows: readonly Row[], me: string | null = null, account = 'default'): Promise<StoreResult> =>
  storePlan(planOf(rows, me), account)

interface ChatRow { id: number; external_id: string; name: string; type: string }

const chats = (account = 'default'): ChatRow[] => getDb()
  .prepare("SELECT id, external_id, name, type FROM chats WHERE platform = 'linkedin' AND account = ? ORDER BY id")
  .all(account) as ChatRow[]
const names = (account?: string): string[] => chats(account).map(({ name }) => name)

/** Texts of an account in the order they were stored. */
const texts = (account = 'default', onlySent = false): Array<string | null> => getDb()
  .prepare(`
    SELECT m.text FROM messages m JOIN chats c ON c.id = m.chat_id
    WHERE c.account = ? AND m.is_sender >= ? ORDER BY m.id
  `)
  .pluck().all(account, onlySent ? 1 : 0) as Array<string | null>
const sentTexts = (account?: string): Array<string | null> => texts(account, true)

const origins = (): string[] =>
  getDb().prepare('SELECT origin FROM message_events ORDER BY id').pluck().all() as string[]

/** Everything the import may write. */
const snapshot = (): unknown[] => ['chats', 'messages', 'message_events']
  .map((table) => getDb().prepare(`SELECT * FROM ${table} ORDER BY id`).all())

const giveVectors = (): void => {
  for (const { id } of chats()) upsertChatVector(id, new Float32Array(384).fill(0.1))
}
const withoutVector = (): string[] => getUnindexedChats().map(({ name }) => name)

beforeEach(() => {
  initDb(':memory:')
})

describe('a first import', () => {
  it('stores one chat per conversation, each with its messages oldest first', async () => {
    expect(await load(EXPORT, SAM)).toEqual({ added: 5, present: 0, indexComplete: true })

    expect(chats()).toMatchObject([
      { external_id: 'c-direct', name: 'Jane Example', type: 'private' },
      { external_id: 'c-team', name: 'Alex Test, Jane Example', type: 'group' },
    ])
    expect(texts()).toEqual(['Good morning', 'Good evening', null, 'Team lunch', 'Fine by me'])
    expect(sentTexts()).toEqual(['Good evening', 'Fine by me'])
  })

  it('fills the archive fields of a chat and its messages', async () => {
    const plan = planOf([{ ...REPLY, from: '', senderProfile: '' }, FILE_ONLY, GREETING], JANE)
    await storePlan(plan, 'work')

    const chat = getDb().prepare('SELECT * FROM chats').get() as { id: number }
    expect(chat).toMatchObject({
      platform: 'linkedin', account: 'work', external_id: 'c-direct', username: null, last_synced_at: null,
    })
    const common = {
      chat_id: chat.id, platform: 'linkedin', reply_to_external_id: null, media_file_path: null, media_url: null,
    }
    const jane = { ...common, sender_id: 'linkedin.com/in/jane-example', sender_name: 'Jane Example', is_sender: 1 }
    const ids = plan.conversations[0].messages.map(({ externalId }) => externalId)
    expect(getDb().prepare('SELECT * FROM messages ORDER BY id').all()).toMatchObject([
      { ...jane, external_id: ids[0], text: 'Good morning', type: 'text', timestamp: seconds(1) },
      {
        ...common, external_id: ids[1], sender_id: null, sender_name: null, is_sender: 0,
        text: 'Good evening', type: 'text', timestamp: seconds(2),
      },
      { ...jane, external_id: ids[2], text: null, type: 'other', timestamp: seconds(3) },
    ])
  })

  it('makes the messages searchable', async () => {
    await load(EXPORT)
    expect(searchMessages('lunch', { platform: 'linkedin', account: 'default' })).toMatchObject([{ text: 'Team lunch' }])
  })

  it('writes chats, messages and past events only, so no sync time', async () => {
    const tables = getDb().prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'messages_fts%'
    `).pluck().all() as string[]
    expect(tables).toContain('sync_state')
    const rowsOf = (table: string): unknown => getDb().prepare(`SELECT count(*) FROM "${table}"`).pluck().get()
    const before = new Map(tables.map((table) => [table, rowsOf(table)]))

    await load(EXPORT, SAM)

    expect(tables.filter((table) => rowsOf(table) !== before.get(table)).sort())
      .toEqual(['chats', 'message_events', 'messages'])
    expect(origins()).toEqual(Array(5).fill('backfill'))
  })

  it('stores nothing for a plan without a conversation', async () => {
    expect(await load([{ ...GREETING, draft: 'Yes' }])).toEqual({ added: 0, present: 0, indexComplete: true })
    expect(chats()).toEqual([])
  })

  it('prints nothing', async () => {
    const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
    const spies = methods.map((method) => vi.spyOn(console, method).mockImplementation(() => {}))
    try {
      await load(EXPORT)
      await load(EXPORT, SAM)
      for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

describe('another import', () => {
  it.each([['known', SAM], ['unknown', null]])('of the same export changes nothing, owner %s', async (_case, me) => {
    await load(EXPORT, me)
    const before = snapshot()

    expect(await load(EXPORT, me)).toEqual({ added: 0, present: 5, indexComplete: true })
    expect(snapshot()).toEqual(before)
  })

  it('of a newer export adds what is new or edited and keeps what is missing', async () => {
    await load(EXPORT, SAM)

    const newer = [
      fromJane(9, 'See you', { conversationId: 'c-new' }),
      fromJane(8, 'Any news?'),
      { ...LUNCH, content: 'Team dinner' },
      // Jane has a new name and address: still the same message.
      { ...GREETING, from: 'Jane Newname', senderProfile: `${JANE}-newname` },
    ]
    expect(await load(newer, SAM)).toEqual({ added: 3, present: 1, indexComplete: true })

    expect(chats().map(({ external_id }) => external_id)).toEqual(['c-direct', 'c-team', 'c-new'])
    expect(texts()).toEqual([
      'Good morning', 'Good evening', null, 'Team lunch', 'Fine by me', 'Any news?', 'Team dinner', 'See you',
    ])
    expect(origins()).toEqual(Array(8).fill('backfill'))
  })

  it('into another account keeps the two apart', async () => {
    await load(EXPORT, SAM)
    expect(await load(EXPORT, null, 'work')).toEqual({ added: 5, present: 0, indexComplete: true })

    // Neither the names nor the marks come from the chats of the other account.
    expect(names()).toEqual(['Jane Example', 'Alex Test, Jane Example'])
    expect(names('work')).toEqual(['Jane Example, Sam Sample', 'Alex Test, Sam Sample, Jane Example'])
    expect(texts('work')).toEqual(texts())
    expect(sentTexts()).toEqual(['Good evening', 'Fine by me'])
    expect(sentTexts('work')).toEqual([])
  })
})

describe('the owner known in only one of two imports', () => {
  it('adds the marks and corrects the names when it is the later one', async () => {
    expect(await load(EXPORT)).toEqual({ added: 5, present: 0, indexComplete: true })
    expect(names()).toEqual(['Jane Example, Sam Sample', 'Alex Test, Sam Sample, Jane Example'])
    expect(sentTexts()).toEqual([])
    const ids = chats().map(({ id }) => id)

    expect(await load(EXPORT, SAM)).toEqual({ added: 0, present: 5, indexComplete: true })

    expect(names()).toEqual(['Jane Example', 'Alex Test, Jane Example'])
    expect(chats().map(({ id }) => id)).toEqual(ids)
    expect(sentTexts()).toEqual(['Good evening', 'Fine by me'])
    expect(origins()).toEqual(Array(5).fill('backfill'))
  })

  it('removes no mark and changes no chat when it is the earlier one', async () => {
    await load(EXPORT, SAM)
    const before = snapshot()

    expect(await load(EXPORT)).toEqual({ added: 0, present: 5, indexComplete: true })
    expect(snapshot()).toEqual(before)
  })
})

describe('the search vector of a chat', () => {
  it('is removed when the chat gets another name', async () => {
    await load(EXPORT)
    giveVectors()

    await load(EXPORT, SAM)
    expect(withoutVector()).toEqual(['Jane Example', 'Alex Test, Jane Example'])
  })

  it('stays when the name stays, also with new messages and another type', async () => {
    const titled = EXPORT.map((row) => ({ ...row, title: 'Lunch plans' }))
    await load(titled, SAM)
    giveVectors()

    const joining = fromJane(9, 'Count me in', { ...FROM_ALEX, title: 'Lunch plans' })
    expect(await load([joining, ...titled], SAM)).toEqual({ added: 1, present: 5, indexComplete: true })
    expect(chats()[0].type).toBe('group')
    expect(withoutVector()).toEqual([])
  })
})

describe('a failure inside a conversation', () => {
  it('undoes that conversation, keeps the earlier one, and the next import completes it', async () => {
    await load(EXPORT)
    giveVectors()
    const [, teamBefore] = chats()
    getDb().exec(`
      CREATE TEMP TRIGGER failing BEFORE INSERT ON main.messages WHEN NEW.text = 'Second'
      BEGIN SELECT RAISE(ABORT, 'disk trouble'); END
    `)
    const newer = [
      { ...LUNCH, date: at(9), content: 'Second' }, { ...LUNCH, date: at(8), content: 'First' },
      fromJane(7, 'Before'), ...EXPORT,
    ]

    await expect(load(newer, SAM)).rejects.toThrow('disk trouble')

    expect(chats()).toEqual([expect.objectContaining({ name: 'Jane Example' }), teamBefore])
    expect(withoutVector()).toEqual(['Jane Example'])
    expect(texts()).toEqual(['Good morning', 'Good evening', null, 'Team lunch', 'Fine by me', 'Before'])
    expect(sentTexts()).toEqual(['Good evening'])
    expect(origins()).toHaveLength(6)

    getDb().exec('DROP TRIGGER failing')
    expect(await load(newer, SAM)).toEqual({ added: 2, present: 6, indexComplete: true })
    expect(names()).toEqual(['Jane Example', 'Alex Test, Jane Example'])
    expect(sentTexts()).toEqual(['Good evening', 'Fine by me'])
  })

  it('leaves no chat behind when the chat was new', async () => {
    getDb().exec(`
      CREATE TEMP TRIGGER failing BEFORE INSERT ON main.messages WHEN NEW.text = 'Fine by me'
      BEGIN SELECT RAISE(ABORT, 'disk trouble'); END
    `)
    await expect(load(EXPORT, SAM)).rejects.toThrow('disk trouble')
    expect(names()).toEqual(['Jane Example'])
    expect(origins()).toHaveLength(3)
  })
})

it('a sync that writes during the import waits, and does not make it fail', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkedin-store-'))
  const file = path.join(dir, 'archive.db')
  initDb(file)
  const sync = new Database(file, { timeout: 0 })
  const { decideChat: decide } = await vi.importActual<typeof import('../src/platforms/linkedin/export/chat-rules')>(
    '../src/platforms/linkedin/export/chat-rules')
  let blocked: unknown
  vi.mocked(decideChat).mockImplementationOnce((...args) => {
    try {
      sync.prepare("INSERT INTO chats (name, type, platform, external_id) VALUES ('x', 'private', 'telegram', 'x')").run()
    } catch (err) {
      blocked = err
    }
    return decide(...args)
  })
  try {
    expect(await load(EXPORT, SAM)).toMatchObject({ added: 5 })
    expect(blocked).toMatchObject({ code: 'SQLITE_BUSY' })
  } finally {
    sync.close()
    initDb(':memory:')
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('the semantic index', () => {
  type Index = 'chats' | 'messages'
  const MESSAGE_TEXTS = ['Good morning', 'Good evening', 'Team lunch', 'Fine by me']
  const CHAT_TEXTS = [
    'Jane Example. Good evening. Good morning',
    'Alex Test, Jane Example. Fine by me. Team lunch',
  ]

  const createIndex = (...tables: Index[]): void => {
    for (const table of tables) upsertEmbeddingMeta(table, 1)
  }
  /** The text behind each stored vector, in the order of the rows. */
  const indexed = (table: Index): string[] => (getDb()
    .prepare(`SELECT embedding FROM vec_${table} ORDER BY rowid`).pluck().all() as Buffer[])
    .map((vector) => given[vector.readFloatLE(0) - 1] ?? 'an earlier text')

  beforeEach(() => {
    given.length = 0
    vi.clearAllMocks()
  })

  it('gets the new messages with a text and the new chats, and the counts stay the same', async () => {
    createIndex('messages', 'chats')
    expect(await load(EXPORT, SAM)).toEqual({ added: 5, present: 0, indexComplete: true })

    expect(indexed('messages')).toEqual(MESSAGE_TEXTS)
    expect(indexed('chats')).toEqual(CHAT_TEXTS)
  })

  it('is not created where there is none', async () => {
    await load(EXPORT)
    await load(EXPORT, SAM)

    expect([isIndexed('messages'), isIndexed('chats')]).toEqual([false, false])
    expect([indexed('messages'), indexed('chats')]).toEqual([[], []])
    expect(given).toEqual([])
  })

  it.each<[Index, string[], Index]>([
    ['messages', MESSAGE_TEXTS, 'chats'],
    ['chats', CHAT_TEXTS, 'messages'],
  ])('of %s alone is updated without creating the other one', async (existing, expected, missing) => {
    createIndex(existing)
    await load(EXPORT, SAM)

    expect(indexed(existing)).toEqual(expected)
    expect(isIndexed(missing)).toBe(false)
    expect(indexed(missing)).toEqual([])
  })

  it('holds a renamed chat under its new name, also when no other chat vector is left', async () => {
    createIndex('messages', 'chats')
    await load([GREETING, REPLY])
    expect(indexed('chats')).toEqual(['Jane Example, Sam Sample. Good evening. Good morning'])

    given.length = 0
    expect(await load([GREETING, REPLY], SAM)).toEqual({ added: 0, present: 2, indexComplete: true })
    expect(given).toEqual([CHAT_TEXTS[0]])
    expect(indexed('chats')).toEqual([CHAT_TEXTS[0]])
  })

  it('is left alone by an import that brings nothing new', async () => {
    createIndex('messages', 'chats')
    await load(EXPORT, SAM)
    given.length = 0

    await load(EXPORT, SAM)
    expect(given).toEqual([])
  })

  it('is completed by the next import when one stops after a rename and before indexing', async () => {
    createIndex('messages', 'chats')
    await load([GREETING, REPLY])
    getDb().exec(`
      CREATE TEMP TRIGGER failing BEFORE INSERT ON main.messages WHEN NEW.text = 'Team lunch'
      BEGIN SELECT RAISE(ABORT, 'disk trouble'); END
    `)
    await expect(load(EXPORT, SAM)).rejects.toThrow('disk trouble')
    expect(names()).toEqual(['Jane Example'])
    expect(indexed('chats')).toEqual([])

    getDb().exec('DROP TRIGGER failing')
    await load(EXPORT, SAM)
    expect(indexed('messages')).toEqual(MESSAGE_TEXTS)
    expect(indexed('chats')).toEqual(CHAT_TEXTS)
  })

  it.each([['messages', embed], ['chats', embedOne]])(
    'is completed by the next import when one stops while indexing %s, with everything stored',
    async (_case, step) => {
      await load(EXPORT)
      createIndex('messages', 'chats')
      giveVectors()
      vi.mocked<(input: never) => Promise<unknown>>(step).mockRejectedValueOnce(new EmbeddingsClosedError())

      const newer = [fromJane(9, 'Any news?'), ...EXPORT]
      await expect(load(newer, SAM)).rejects.toThrow(EmbeddingsClosedError)
      expect(names()).toEqual(['Jane Example', 'Alex Test, Jane Example'])
      expect(texts()).toHaveLength(6)
      expect(indexed('chats')).toEqual([])

      expect(await load(newer, SAM)).toEqual({ added: 0, present: 6, indexComplete: true })
      expect(indexed('messages')).toEqual([...MESSAGE_TEXTS, 'Any news?'])
      expect(indexed('chats')).toEqual(['Jane Example. Any news?. Good evening. Good morning', CHAT_TEXTS[1]])
    },
  )

  it('misses only the texts that fail, until the next import', async () => {
    createIndex('messages', 'chats')
    vi.mocked(embed).mockRejectedValueOnce(new Error('no vector'))
    vi.mocked(embedOne).mockRejectedValueOnce(new Error('no vector'))
    expect(await load(EXPORT, SAM)).toEqual({ added: 5, present: 0, indexComplete: false })
    expect(indexed('messages')).toEqual(MESSAGE_TEXTS.slice(1))
    expect(indexed('chats')).toEqual(CHAT_TEXTS.slice(1))

    await load(EXPORT, SAM)
    expect(indexed('messages')).toEqual(MESSAGE_TEXTS)
    expect(indexed('chats')).toEqual(CHAT_TEXTS)
  })

  it('gets all other texts when many of the first ones fail', async () => {
    createIndex('messages', 'chats')
    vi.mocked(embed).mockImplementation(async (input: string[]) => {
      if (input[0]!.startsWith('Bad')) throw new Error('no vector')
      return input.map(vectorOf)
    })
    const rows = Array.from({ length: 30 }, (_, n) => fromJane(n, `${n < 20 ? 'Bad' : 'Good'} ${n}`))
    try {
      expect(await load(rows)).toEqual({ added: 30, present: 0, indexComplete: false })
    } finally {
      vi.mocked(embed).mockImplementation(async (input: string[]) => input.map(vectorOf))
    }
    expect(indexed('messages')).toEqual(Array.from({ length: 10 }, (_, n) => `Good ${n + 20}`))
    expect(withoutVector()).toEqual([])
  })

  it('is given up without a word when the model does not work, with everything stored', async () => {
    createIndex('messages', 'chats')
    vi.mocked(embed).mockRejectedValue(new Error('Load model from /home/sam/model.onnx failed'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const rows = Array.from({ length: 40 }, (_, n) => fromJane(n, `Hello ${n}`))
    try {
      expect(await load(rows)).toEqual({ added: 40, present: 0, indexComplete: false })
      // The first message, and then a plain text to see that it is the model.
      expect(embed).toHaveBeenCalledTimes(2)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
      vi.mocked(embed).mockImplementation(async (input: string[]) => input.map(vectorOf))
    }
    expect(await load(rows)).toEqual({ added: 0, present: 40, indexComplete: true })
    expect(indexed('messages')).toHaveLength(40)
  })

  it('receives all chats of the plan in groups of 500', async () => {
    createIndex('messages', 'chats')
    const rows = Array.from({ length: 1001 }, (_, n) => fromJane(1, `Hello ${n}`, { conversationId: `c-${n}` }))
    await load(rows)

    const ids = chats().map(({ id }) => id)
    const groups = [[ids.slice(0, 500)], [ids.slice(500, 1000)], [ids.slice(1000)]]
    expect(vi.mocked(embedNewMessages).mock.calls.map(([ids]) => [ids])).toEqual(groups)
    expect(vi.mocked(embedNewChats).mock.calls.map(([ids]) => [ids])).toEqual(groups)
    expect(indexed('messages')).toHaveLength(1001)
    expect(withoutVector()).toEqual([])
  })

  it('is not touched for a plan without a conversation', async () => {
    createIndex('messages', 'chats')
    await load([{ ...GREETING, draft: 'Yes' }])
    expect(embedNewMessages).not.toHaveBeenCalled()
    expect(embedNewChats).not.toHaveBeenCalled()
  })
})
