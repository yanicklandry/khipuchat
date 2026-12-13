import { describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { initDb, insertMessage, insertMessagesAtomically, getMessages, getMessageById, getDb, type Message } from '../src/db'
import { runIngest } from '../src/ingest-context'
import { chat, msg, store, T } from './helpers/message-events'

const events = (): Array<Record<string, unknown>> => getDb().prepare('SELECT * FROM message_events ORDER BY id').all() as Array<Record<string, unknown>>

/** The upsert insertMessage ran before message-events, kept here as the reference behaviour. */
const LEGACY_UPSERT = `
  INSERT INTO messages
    (external_id, chat_id, sender_id, sender_name, text, type, timestamp,
     is_sender, reply_to_external_id, platform,
     media_file_path, media_url, media_width, media_height, ocr_text)
  VALUES
    (@external_id, @chat_id, @sender_id, @sender_name, @text, @type, @timestamp,
     @is_sender, @reply_to_external_id, @platform,
     @media_file_path, @media_url, @media_width, @media_height, @ocr_text)
  ON CONFLICT(external_id, chat_id) DO UPDATE SET
    is_sender = CASE WHEN excluded.is_sender = 1 THEN 1 ELSE messages.is_sender END`

beforeEach(() => {
  initDb(':memory:')
})

describe('insertMessage outcome', () => {
  it('reports inserted with the message id and exactly one event', () => {
    const chatId = chat()
    const result = store(chatId, 'm1')
    expect(result.outcome).toBe('inserted')
    expect(result.eventId).toBe(1)
    expect(getMessageById(result.messageId)?.external_id).toBe('m1')
    expect(events()).toHaveLength(1)
    expect(events()[0]['message_id']).toBe(result.messageId)
  })

  it('reports unchanged on a re-insert and records no event', () => {
    const chatId = chat()
    const first = store(chatId, 'm1')
    const again = store(chatId, 'm1', { text: 'edited text is ignored, as before' })
    expect(again).toEqual({ outcome: 'unchanged', messageId: first.messageId, eventId: null })
    expect(events()).toHaveLength(1)
  })

  it('reports updated when is_sender goes from 0 to 1, unchanged from 1 to 0', () => {
    const chatId = chat()
    const first = store(chatId, 'm1', { is_sender: 0 })
    expect(store(chatId, 'm1', { is_sender: 1 })).toEqual({ outcome: 'updated', messageId: first.messageId, eventId: null })
    expect(getMessageById(first.messageId)?.is_sender).toBe(1)
    expect(store(chatId, 'm1', { is_sender: 0 })).toEqual({ outcome: 'unchanged', messageId: first.messageId, eventId: null })
    expect(getMessageById(first.messageId)?.is_sender).toBe(1)
    expect(events()).toHaveLength(1)
  })

  it('stores rows identical to the pre-feature upsert for a table of inputs', () => {
    const chatId = chat()
    const legacy = new Database(':memory:')
    const ddl = getDb().prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'").pluck().get() as string
    legacy.exec(ddl)
    const inputs: Message[] = [
      msg(chatId, 'a'),
      msg(chatId, 'b', { is_sender: 1, media_url: 'https://x/y.png', type: 'image', text: null }),
      msg(chatId, 'a', { is_sender: 1, text: 'changed' }),
      msg(chatId, 'b', { is_sender: 0 }),
      msg(chatId, 'c', { media_file_path: '/m/c.jpg', media_width: 10, media_height: 20, ocr_text: 'ocr' }),
      msg(chatId, 'c', { ocr_text: 'other' }),
      msg(chatId + 1, 'a', { reply_to_external_id: 'b', sender_id: null, sender_name: null }),
    ]
    const legacyInsert = legacy.prepare(LEGACY_UPSERT)
    for (const input of inputs) {
      insertMessage(input)
      legacyInsert.run({
        ...input,
        media_file_path: input.media_file_path ?? null, media_url: input.media_url ?? null,
        media_width: input.media_width ?? null, media_height: input.media_height ?? null, ocr_text: input.ocr_text ?? null,
      })
    }
    const rows = (d: Database.Database): unknown[] => d.prepare('SELECT * FROM messages ORDER BY external_id, chat_id').all()
    expect(rows(getDb())).toEqual(rows(legacy))
    legacy.close()
  })

  it('records the event fields from the chat row and the message', async () => {
    const chatId = chat('slack', 'work', 'C9')
    const out = await runIngest('live', async () => store(chatId, 'm1', { platform: 'slack', timestamp: T + 42 }))
    const before = Math.floor(Date.now() / 1000)
    const [event] = events()
    expect(event).toMatchObject({
      id: 1, message_id: out.ok ? out.result.messageId : -1, platform: 'slack', account: 'work',
      chat_id: chatId, message_timestamp: T + 42, origin: 'live',
    })
    expect(Math.abs((event['created_at'] as number) - before)).toBeLessThanOrEqual(2)
  })

  it('tags an insert outside any scope as backfill', () => {
    store(chat(), 'm1')
    expect(events()[0]['origin']).toBe('backfill')
  })

  it('still stores a message whose chat row is missing', () => {
    const result = store(999, 'orphan', { platform: 'email' })
    expect(result.outcome).toBe('inserted')
    expect(events()[0]).toMatchObject({ chat_id: 999, platform: 'email', account: 'default' })
  })

  it('rolls the message back and propagates the error when the event append fails', () => {
    const chatId = chat()
    getDb().exec('DROP TABLE message_events')
    expect(() => store(chatId, 'm1')).toThrow(/message_events/)
    expect(getDb().prepare('SELECT COUNT(*) FROM messages').pluck().get()).toBe(0)
  })
})

describe('getMessageById', () => {
  it('returns the stored row, or null for an unknown id', () => {
    const result = store(chat(), 'm1', { text: 'hello' })
    expect(getMessageById(result.messageId)).toMatchObject({ id: result.messageId, external_id: 'm1', text: 'hello' })
    expect(getMessageById(424242)).toBeNull()
  })
})

describe('insertMessagesAtomically', () => {
  beforeEach(() => { initDb(':memory:') })

  it('stores every message, each with its event', () => {
    const c = chat()
    insertMessagesAtomically([msg(c, 'a'), msg(c, 'b')])
    expect(getMessages(c, 10).map((m) => m.external_id).sort()).toEqual(['a', 'b'])
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM message_events').get() as { n: number }).n).toBe(2)
  })

  it('stores nothing, events included, when one message fails', () => {
    const c = chat()
    const bad = msg(c, 'b', { timestamp: null as unknown as number })
    expect(() => insertMessagesAtomically([msg(c, 'a'), bad])).toThrow()
    expect(getMessages(c, 10)).toHaveLength(0)
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM message_events').get() as { n: number }).n).toBe(0)
  })
})
