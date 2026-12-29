import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, initDb, insertMessage, rebuildFtsIndex, upsertChat } from '../src/db'
import { dispatchTool, TOOL_DEFINITIONS, toToolContent } from '../src/tool-registry'
import { dateArg, toIsoLocal, withIsoDates } from '../src/tool-dates'
import { upsertChatVector, upsertEmbeddingMeta, upsertMessageVector } from '../src/vec-db'

vi.mock('../src/embeddings', () => ({ embedOne: vi.fn().mockResolvedValue(new Float32Array(384).fill(0.9)) }))

const savedZone = process.env['TZ']
const setZone = (zone: string): void => { process.env['TZ'] = zone }

afterEach(() => {
  if (savedZone === undefined) delete process.env['TZ']
  else process.env['TZ'] = savedZone
})

const seconds = (iso: string): number => Date.parse(iso) / 1000
const read = (value: unknown, endOfDay = false): number | undefined => dateArg({ since: value }, 'since', endOfDay)

describe('dateArg', () => {
  beforeEach(() => setZone('America/New_York'))

  it('keeps Unix seconds, as a number or as text', () => {
    expect(read(1764565200)).toBe(1764565200)
    expect(read('1764565200')).toBe(1764565200)
    expect(read(0)).toBe(0)
  })

  it('takes absent and null as not given', () => {
    expect(read(undefined)).toBeUndefined()
    expect(read(null)).toBeUndefined()
  })

  it.each([
    ['2026-12-01T09:15:00+08:00', '2026-12-01T01:15:00Z'],
    ['2026-12-01T09:15:00-0330', '2026-12-01T12:45:00Z'],
    ['2026-12-01T09:15:00+08', '2026-12-01T01:15:00Z'],
    ['2026-12-01T09:15Z', '2026-12-01T09:15:00Z'],
    ['2026-12-01T09:15:30.250Z', '2026-12-01T09:15:30Z'],
    ['2026-12-01T09:15:00', '2026-12-01T14:15:00Z'], // no offset: New York, winter
    ['2026-07-01 09:15', '2026-07-01T13:15:00Z'], // no offset: New York, summer
    ['2026-12-01', '2026-12-01T05:00:00Z'],
  ])('reads %s as %s', (value, expected) => {
    expect(read(value)).toBe(seconds(expected))
  })

  it('takes a date as the whole day with endOfDay, also when the clock changes', () => {
    expect(read('2026-12-01', true)).toBe(seconds('2026-12-02T04:59:59Z'))
    expect(read('2026-03-08', true)! - read('2026-03-08')! + 1).toBe(23 * 3600)
    expect(read('2026-11-01', true)! - read('2026-11-01')! + 1).toBe(25 * 3600)
    expect(read('2026-12-31', true)).toBe(seconds('2027-01-01T04:59:59Z'))
    expect(read('2026-12-01T10:00:00Z', true)).toBe(seconds('2026-12-01T10:00:00Z'))
  })

  it.each([
    'yesterday', '', ' ', '2026', '20261201', '2026-12', '2026-13-01', '2026-02-30', '2026-12-01T24:00', '2026-12-01T10:60',
    '2026-12-01T10:00+25:00', '2026-12-01T10:00+08:75', '2026-12-01 and more', '12/01/2026', 2026, 20261201, NaN, Infinity, true, {}, [2026],
  ])('refuses %j and names the argument', (value) => {
    expect(() => read(value)).toThrow('since must be Unix seconds or an ISO 8601 date')
  })
})

describe('toIsoLocal and withIsoDates', () => {
  it.each([
    ['UTC', '2026-12-26T01:15:00+00:00'],
    ['Asia/Singapore', '2026-12-26T09:15:00+08:00'],
    ['America/New_York', '2026-12-25T20:15:00-05:00'],
    ['Asia/Kolkata', '2026-12-26T06:45:00+05:30'],
  ])('writes the server time zone %s with its offset, and reads it back', (zone, expected) => {
    setZone(zone)
    const at = seconds('2026-12-26T01:15:00Z')
    expect(toIsoLocal(at)).toBe(expected)
    expect(read(expected)).toBe(at)
  })

  it('adds an ISO form beside every date field, at any depth, and changes nothing else', () => {
    setZone('UTC')
    const result = { messages: [{ id: 5, timestamp: 0, text: 'x' }], first_message_date: null, last_message_date: 60 }
    const before = structuredClone(result)
    expect(withIsoDates(result)).toEqual({
      messages: [{ id: 5, timestamp: 0, timestamp_iso: '1970-01-01T00:00:00+00:00', text: 'x' }],
      first_message_date: null, first_message_date_iso: null,
      last_message_date: 60, last_message_date_iso: '1970-01-01T00:01:00+00:00',
    })
    expect(result).toEqual(before)
  })

  it('leaves a value that is not a usable date alone', () => {
    expect(withIsoDates({ timestamp: 'soon' })).toEqual({ timestamp: 'soon' })
    expect(withIsoDates({ timestamp: 1e18 })).toEqual({ timestamp: 1e18, timestamp_iso: null })
  })
})

describe('date filters of the tools', () => {
  let chat: number

  beforeEach(() => {
    setZone('Asia/Singapore')
    initDb(':memory:')
    chat = upsertChat({ external_id: 'c', account: 'default', name: 'Tony', type: 'user', username: null, platform: 'telegram' })
    const other = upsertChat({ external_id: 'd', account: 'default', name: 'Old', type: 'user', username: null, platform: 'telegram' })
    const add = (id: string, chatId: number, iso: string): void => {
      insertMessage({ external_id: id, chat_id: chatId, sender_id: '1', sender_name: 'Tony', text: `hello ${id}`, type: 'text', timestamp: seconds(iso), is_sender: 0, reply_to_external_id: null, platform: 'telegram' })
    }
    add('old', other, '2026-11-20T12:00:00+08:00')
    add('eve', chat, '2026-11-30T23:59:59+08:00')
    add('first', chat, '2026-12-01T00:00:00+08:00')
    add('last', chat, '2026-12-01T23:59:59+08:00')
    add('next', chat, '2026-12-02T00:00:00+08:00')
    rebuildFtsIndex()
  })

  const texts = (rows: unknown): string[] => (rows as { text: string }[]).map((row) => row.text.replace('hello ', '')).sort()
  const day = { since: '2026-12-01', until: '2026-12-01' }

  it('list_messages and search_messages return one whole local day', async () => {
    for (const args of [{ chat_id: chat }, {}]) {
      const { messages } = await dispatchTool('list_messages', { ...args, ...day }) as { messages: unknown }
      expect(texts(messages)).toEqual(['first', 'last'])
    }
    expect(texts(await dispatchTool('search_messages', { query: 'hello', ...day }))).toEqual(['first', 'last'])
  })

  it('list_messages pages with an ISO before_timestamp', async () => {
    const { messages } = await dispatchTool('list_messages', { chat_id: chat, before_timestamp: '2026-12-01T00:00:00+08:00' }) as { messages: unknown }
    expect(texts(messages)).toEqual(['eve'])
  })

  it('list_chats filters on the last activity', async () => {
    const names = async (args: Record<string, unknown>): Promise<string[]> =>
      (await dispatchTool('list_chats', args) as { name: string }[]).map((row) => row.name)
    expect(await names({ since: '2026-12-01' })).toEqual(['Tony'])
    expect(await names({ until: '2026-11-20' })).toEqual(['Old'])
    expect(await names({ until: null })).toEqual(['Tony', 'Old'])
  })

  it('the semantic tools filter with ISO dates', async () => {
    const vector = new Float32Array(384).fill(0.9)
    for (const { id } of getDb().prepare('SELECT id FROM chats').all() as { id: number }[]) upsertChatVector(id, vector)
    for (const { id } of getDb().prepare('SELECT id FROM messages').all() as { id: number }[]) upsertMessageVector(id, vector)
    upsertEmbeddingMeta('chats', 1)
    upsertEmbeddingMeta('messages', 1)
    const contacts = await dispatchTool('semantic_find_contacts', { query: 'friend', before: '2026-12-01' })
    expect((contacts as { name: string }[]).map((row) => row.name)).toEqual(['Old'])
    const found = await dispatchTool('semantic_search_messages', { query: 'hello', after_timestamp: '2026-11-30', before_timestamp: '2026-12-01' })
    expect(texts(found)).toEqual(['eve'])
  })

  it.each([
    ['list_chats', 'since'], ['list_chats', 'until'], ['list_messages', 'since'], ['list_messages', 'until'],
    ['list_messages', 'before_timestamp'], ['search_messages', 'since'], ['search_messages', 'until'],
    ['semantic_find_contacts', 'before'], ['semantic_find_contacts', 'after'],
    ['semantic_search_messages', 'before_timestamp'], ['semantic_search_messages', 'after_timestamp'],
  ])('%s says that %s takes both forms, and refuses a broken one', async (tool, name) => {
    const schema = TOOL_DEFINITIONS.find((definition) => definition.name === tool)?.inputSchema as { properties: Record<string, { type: unknown; description?: string }> }
    expect(schema.properties[name]?.type).toEqual(['number', 'string'])
    const description = schema.properties[name]?.description
    expect(description).toContain('ISO 8601')
    expect(description).toContain("server's time zone")
    expect(description).toContain(name === 'until' ? 'includes that whole day' : 'means the start of that day')
    await expect(dispatchTool(tool, { query: 'hello', [name]: '2026-02-30' })).rejects.toThrow(`${name} must be Unix seconds or an ISO 8601 date`)
  })

  it('results carry the ISO form in the server time zone', async () => {
    const summary = toToolContent(await dispatchTool('get_chat_summary', { chat_id: chat })).content[0]?.text ?? ''
    expect(JSON.parse(summary)).toMatchObject({ first_message_date_iso: '2026-11-30T23:59:59+08:00', last_message_date_iso: '2026-12-02T00:00:00+08:00' })
    const hits = JSON.parse(toToolContent(await dispatchTool('search_messages', { query: 'first' })).content[0]?.text ?? '') as unknown[]
    expect(hits).toMatchObject([{ timestamp: seconds('2026-12-01T00:00:00+08:00'), timestamp_iso: '2026-12-01T00:00:00+08:00' }])
  })
})
