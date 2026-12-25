import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue('ocr text') }))
vi.mock('../src/media-storage', () => ({ storeMedia: vi.fn().mockReturnValue('/media/signal/stored.jpg') }))

import { initDb, getDb } from '../src/db'
import { storeEnvelope } from '../src/platforms/signal/cli-ingest'
import type { ConnectResult } from '../src/platforms/signal/cli-client'
import type { SignalEnvelope } from '../src/platforms/signal/cli-types'
import { parseArgs, run, type CliIo } from '../src/platforms/signal/log-import/cli'
import { parseLog } from '../src/platforms/signal/log-import/importer'

// Invented people, numbers, ids and texts, in the format of signal-cli 0.14.11.
const ME = { number: '+15550000000', uuid: '00000000-0000-4000-8000-000000000000' }
const ALICE = { number: '+15550000001', uuid: '00000000-0000-4000-8000-000000000001' }
const BOB = '00000000-0000-4000-8000-000000000002'
const GROUP = 'R3JvdXBFeGFtcGxlR3JvdXBFeGFtcGxlR3JvdXBFeGE='
const T = 1_700_000_000_000

const time = (ms: number): string => `${ms} (${new Date(ms).toISOString()})`
const entry = (from: string, ts: number, lines: string[]): string =>
  [`Envelope from: ${from} (device: 1) to ${ME.number}`, `Timestamp: ${time(ts)}`, `Server timestamps: received: ${time(ts + 5)} delivered: ${time(ts + 9)}`,
    'Sent by unidentified/sealed sender', ...lines, '', ''].join('\n')
const alice = `“Alice Example” ${ALICE.number}`
const me = `“Me Example” ${ME.number}`
const received = (from: string, ts: number, lines: string[]): string => entry(from, ts, [`Message timestamp: ${time(ts)}`, ...lines])
const sent = (to: string, ts: number, lines: string[]): string =>
  entry(me, ts, ['Received a sync message', 'Received sync sent message', `  To: ${to}`, `  Timestamp: ${time(ts)}`, `  Message timestamp: ${time(ts)}`, ...lines])
const image = (indent: string, id: string): string[] => [
  `${indent}Attachments:`, `${indent}- Attachment:`, `${indent}  Content-Type: image/jpeg`, `${indent}  Type: Pointer`, `${indent}  Id: ${id}`,
  `${indent}  Upload timestamp: ${time(T)}`, `${indent}  Size: 12 bytes`, `${indent}  Dimensions: 640x480`, `${indent}  Stored plaintext in: /tmp/${id}`]
const groupInfo = (indent: string): string[] => [
  `${indent}Group info:`, `${indent}  Id: ${GROUP}`, `${indent}  Name: Example Group`, `${indent}  Revision: 3`, `${indent}  Type: DELIVER`]

const LOG = [
  'INFO  DaemonCommand - Starting daemon in multi-account mode\n',
  received(alice, T + 1000, ['Body: hello', 'With profile key']),
  entry(alice, T + 2000, ['Received a typing message', '  Action: STARTED', `  Timestamp: ${time(T + 2000)}`]),
  'WARN  ReceiveHelper - Connection closed\njava.net.SocketException: gone\n\tat a.b.C(D.java:1)\nCaused by: java.io.IOException: x\n\t... 3 more\n',
  sent(alice, T + 3000, [`  Expiration started at: ${time(T)}`, '  Body: first line', '', 'third line', '  With profile key'].slice(1)),
  received(`“Bob Example” ${BOB}`, T + 4000, ['Body: to the group', ...groupInfo(''), 'With profile key']),
  sent('<unknown>', T + 5000, ['  Body: me to the group', ...groupInfo('  '), '  With profile key']),
  received(alice, T + 6000, ['With profile key', ...image('', 'pic1.jpg')]),
  received(alice, T + 7000, ['With profile key', 'Reaction:', '  Emoji: 👍', `  Target author: ${me}`, `  Target timestamp: ${time(T)}`, '  Is remove: false']),
  entry(alice, T + 8000, ['Received a receipt message', `  When: ${time(T)}`, '  Is read receipt', '  Timestamps:', `  - ${time(T)}`]),
  entry(alice, T + 9000, ['Exception: message decrypt failed (ProtocolException)']),
].join('')

let dir: string
let out: string[]
let daemon: () => ConnectResult

function fakeDaemon(contacts: unknown[] = [{ ...ALICE, name: 'Alice Now' }]): ConnectResult {
  return {
    ok: true,
    client: {
      async request<T>(method: string): Promise<T> {
        if (method === 'listAccounts') return [{ number: ME.number, aci: ME.uuid }] as T
        if (method === 'listContacts') return contacts as T
        if (method === 'listGroups') return [{ id: GROUP, name: 'Group Now', members: [{ number: null, uuid: BOB }] }] as T
        throw new Error(`the importer must not call ${method}`)
      },
      onReceive: () => {},
      close: () => {},
    },
  }
}

const io = (log: string): CliIo => ({
  out: (l) => out.push(l),
  err: (l) => out.push(l),
  readLog: () => log,
  listAccounts: () => ['default'],
  connect: async () => daemon(),
  openArchive: () => { initDb(path.join(dir, 'a.db')) },
})
const rows = (): unknown[] => getDb().prepare(
  `SELECT c.external_id AS chat, c.name, c.type AS chatType, m.external_id AS id, m.sender_id AS sender, m.text, m.type, m.is_sender AS mine, m.timestamp AS ts
   FROM messages m JOIN chats c ON c.id = m.chat_id ORDER BY m.timestamp`).all()

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-log-'))
  process.env['SIGNAL_CLI_ATTACHMENTS_DIR'] = dir
  fs.writeFileSync(path.join(dir, 'pic1.jpg'), 'jpeg bytes')
  out = []
  daemon = () => fakeDaemon()
})
afterEach(() => {
  delete process.env['SIGNAL_CLI_ATTACHMENTS_DIR']
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('khipu import signal-daemon-log', () => {
  it('stores received, sent, group and image messages with the live identities', async () => {
    expect(await run([], io(LOG))).toBe(0)
    const direct = { chat: ALICE.uuid, name: 'Alice Now', chatType: 'private' }
    const group = { chat: `group.${GROUP}`, name: 'Group Now', chatType: 'group' }
    const s = T / 1000
    expect(rows()).toEqual([
      { ...direct, id: `${ALICE.uuid}.${T + 1000}`, sender: ALICE.uuid, text: 'hello', type: 'text', mine: 0, ts: s + 1 },
      { ...direct, id: `self.${T + 3000}`, sender: ME.uuid, text: 'first line\n\nthird line', type: 'text', mine: 1, ts: s + 3 },
      { ...group, id: `${BOB}.${T + 4000}`, sender: BOB, text: 'to the group', type: 'text', mine: 0, ts: s + 4 },
      { ...group, id: `self.${T + 5000}`, sender: ME.uuid, text: 'me to the group', type: 'text', mine: 1, ts: s + 5 },
      { ...direct, id: `${ALICE.uuid}.${T + 6000}`, sender: ALICE.uuid, text: null, type: 'image', mine: 0, ts: s + 6 },
    ])
    expect(getDb().prepare("SELECT media_file_path AS f, media_width AS w, ocr_text AS o FROM messages WHERE type = 'image'").get())
      .toEqual({ f: '/media/signal/stored.jpg', w: 640, o: 'ocr text' })
    expect(out.join('\n')).toContain('Done: 5 messages added, 0 already present.')
  })

  it('adds nothing on a second run', async () => {
    await run([], io(LOG))
    const before = rows()
    out = []
    expect(await run([], io(LOG))).toBe(0)
    expect(rows()).toEqual(before)
    expect(out.join('\n')).toContain('Done: 0 messages added, 5 already present.')
  })

  it('stores a message once when the live sync has it too', async () => {
    initDb(path.join(dir, 'a.db'))
    const none = { groupName: () => undefined, contactName: () => undefined }
    // What signal-cli's JSON holds for the first two messages of the log.
    const live: SignalEnvelope[] = [
      { source: ALICE.number, sourceNumber: ALICE.number, sourceUuid: ALICE.uuid, sourceName: 'Alice', timestamp: T + 1000, dataMessage: { message: 'hello' } },
      {
        source: ME.number, sourceNumber: ME.number, sourceUuid: ME.uuid, sourceName: 'Me', timestamp: T + 3000,
        syncMessage: { sentMessage: { destination: ALICE.number, destinationNumber: ALICE.number, destinationUuid: ALICE.uuid, timestamp: T + 3000, message: 'first line\n\nthird line' } },
      },
    ]
    for (const env of live) storeEnvelope(env, 'default', none)
    await run([], io(LOG))
    expect(rows()).toHaveLength(5)
    expect(out.join('\n')).toContain('Done: 3 messages added, 2 already present.')
  })

  it('writes nothing in a dry run, with or without the daemon', async () => {
    const openArchive = vi.fn()
    expect(await run(['--dry-run'], { ...io(LOG), openArchive })).toBe(0)
    daemon = () => ({ ok: false, reason: 'unreachable', message: 'daemon down' })
    expect(await run(['--dry-run'], { ...io(LOG), openArchive })).toBe(0)
    expect(openArchive).not.toHaveBeenCalled()
    expect(fs.readdirSync(dir)).toEqual(['pic1.jpg'])
    expect(out.filter((l) => l.startsWith('Messages: 5 in 2 chats (3 received, 2 sent by you), 1 images, from 2023-11-14 to 2023-11-14.'))).toHaveLength(2)
    expect(out.join('\n')).toContain('Unreadable entries: 0.')
  })

  it('prints counts only: no name, number, id or text', async () => {
    await run(['--dry-run'], io(LOG))
    for (const secret of ['Alice', 'Bob', 'Example', '+1555', ALICE.uuid, GROUP, 'hello']) expect(out.join('\n')).not.toContain(secret)
  })

  it('counts an entry it cannot read and imports the others', async () => {
    const odd = received(alice, T + 10_000, ['Body: fine', 'With profile key', 'Hologram: unknown field'])
    expect(await run([], io(LOG + odd))).toBe(0)
    expect(rows()).toHaveLength(5)
    expect(out.join('\n')).toContain('Unreadable entries: 1.')
  })

  it('writes nothing when the daemon is needed and does not answer', async () => {
    daemon = () => ({ ok: false, reason: 'unreachable', message: 'daemon down' })
    const openArchive = vi.fn()
    expect(await run([], { ...io(LOG), openArchive })).toBe(1)
    expect(openArchive).not.toHaveBeenCalled()
    expect(out.join('\n')).toContain('daemon down')
  })

  it('skips and reports messages with a number signal-cli does not know', async () => {
    daemon = () => fakeDaemon([])
    expect(await run([], io(LOG))).toBe(0)
    // Only the group messages: their senders are known.
    expect(rows()).toHaveLength(2)
    expect(out.join('\n')).toContain('Skipped: 3 messages with a phone number that signal-cli does not know.')
  })

  it('names a chat after the contact, never after the owner', async () => {
    daemon = () => fakeDaemon([ALICE])
    await run([], io(sent(ALICE.number, T, ['  Body: hi']) + received(alice, T + 1, ['Body: hello']) + sent(ALICE.number, T + 2, ['  Body: bye'])))
    expect(getDb().prepare('SELECT name FROM chats').pluck().all()).toEqual(['Alice Example'])
  })

  it('skips and reports an own message without a destination', async () => {
    expect(await run([], io(sent('<unknown>', T, ['  Body: hi'])))).toBe(0)
    expect(rows()).toEqual([])
    expect(out.join('\n')).toMatch(/1 messages? .*(sender|destination)/)
  })

  it('refuses a log of two receiving accounts', async () => {
    const other = LOG.replaceAll(`to ${ME.number}`, 'to +15550009999')
    expect(await run(['--dry-run'], io(LOG + other))).toBe(1)
  })
})

describe('reading the log', () => {
  const bodies = (log: string): (string | null)[] => parseLog(log).messages.map((m) => m.data.body)

  const read = (log: string) => { const { messages, unreadable, other } = parseLog(log); return { bodies: messages.map((m) => m.data.body), unreadable, other } }

  it('takes logger lines out where they cannot be text', () => {
    expect(read(received(alice, T, ['Body: one', 'With profile key', 'WARN  HikariPool - slow', ...image('', 'a.jpg')]))).toEqual({ bodies: ['one'], unreadable: 0, other: 0 })
    expect(read(received(alice, T, ['WARN  HikariPool - slow', ...image('', 'a.jpg')]))).toEqual({ bodies: [null], unreadable: 0, other: 0 })
  })

  it('never drops a line of a text that looks like a logger line: the entry is unreadable', () => {
    const pasted = ['Body: see this error:', 'ERROR PaymentJob - card refused', 'what do I do?', 'With profile key']
    expect(read(received(alice, T, pasted))).toEqual({ bodies: [], unreadable: 1, other: 0 })
    expect(read(received(alice, T, pasted.slice(0, 2)))).toEqual({ bodies: [], unreadable: 1, other: 0 })
  })

  it('drops what the program prints after an entry', () => {
    const one = received(alice, T, ['Body: one', 'With profile key'])
    for (const noise of [
      'ERROR Job - failed\njava.lang.Error: x\n\tat a.b.C(D.java:1)\n',
      'ERROR Job - failed\njava.io.IOException: first\nsecond line\n\tat a.b.C(D.java:1)\n',
      '2025-01-02T03:04:05.678+0100 [main] INFO  o.a.s.Main - verbose\n',
      'WARNING: A restricted method in java.lang.System has been called\nWARNING: java.lang.System::load has been called by a.B\nWARNING: Restricted methods will be blocked in a future release\n\nINFO  App - go\n',
    ]) expect(read(one + noise + received(alice, T + 1, ['Body: two']))).toEqual({ bodies: ['one', 'two'], unreadable: 0, other: 0 })
  })

  it('takes a runtime warning at the end of a text for neither', () => {
    const pasted = received(alice, T, ['Body: I get this:', '', 'WARNING: A restricted method in java.lang.System has been called'])
    expect(read(pasted + 'INFO  App - go\n')).toEqual({ bodies: [], unreadable: 1, other: 0 })
  })

  it('keeps an entry whose text is the same with or without the logger line', () => {
    const [heading, item, ...fields] = image('', 'a.jpg')
    const lines = ['Body: x', 'With profile key', heading!, item!, ...fields.slice(0, 4), '  Filename: a.jpg', 'WARN  Pool - slow', ...fields.slice(4)]
    expect(read(received(alice, T, lines))).toEqual({ bodies: ['x'], unreadable: 0, other: 0 })
  })

  it('gives up fast on an unreadable album', () => {
    const file = image('', 'a.jpg').slice(1)
    const album = Array.from({ length: 20 }, () => [...file.slice(0, 5), '  Filename: a.jpg', ...file.slice(5)]).flat()
    const good = ['Body: x', 'With profile key', 'Attachments:', ...album]
    const start = Date.now()
    expect(read(received(alice, T, good) + 'SLF4J: x\n')).toEqual({ bodies: [], unreadable: 1, other: 0 })
    expect(Date.now() - start).toBeLessThan(2000)
    expect(parseLog(received(alice, T, good)).messages[0]!.data.attachments).toHaveLength(20)
  })

  it('reads polls, and keeps a text that only starts like one', () => {
    const poll = ['Body: x', 'Poll Create: "Where', 'to?" (single)', '- here', '- there']
    expect(read(received(alice, T, poll)).bodies).toEqual(['x'])
    const words = ['team', 'Poll Create: where do we eat?', '- sushi', 'Poll Vote: please all answer']
    expect(read(received(alice, T, [`Body: ${words[0]}`, ...words.slice(1)])).bodies).toEqual([words.join('\n')])
  })

  it('never stores a field it cannot read as text', () => {
    const odd: string[][] = [
      ['Body: x', 'With profile key', 'Hologram: unknown'],
      ['Body: x', ...groupInfo('').slice(0, 3), '  Colour: red', '  Type: DELIVER'],
      ['Body: x', ...image('', 'a.jpg'), '  Colour: red'],
      ['Body: x', 'Quote:', `  Id: ${T}`, '  Colour: red'],
      ['Body: x', 'Envelope from: “Al'],
      ['Body: x', 'Mentions:', '- “Al', `ice” ${ALICE.number}: 0 (length: 1)`],
    ]
    for (const lines of odd) expect(read(received(alice, T, lines)), lines.join('|')).toEqual({ bodies: [], unreadable: 1, other: 0 })
  })

  it('reads names that hold line breaks', () => {
    const lines = ['Body: x', ...groupInfo('')].map((l) => l.replace('Example Group', 'Example\nGroup\u2028Three'))
    const { messages } = parseLog(received(alice, T, ['Body: before']) + received(`“Al\nice” ${ALICE.number}`, T + 1, lines) + sent(`“Al\nice” ${ALICE.number}`, T + 2, ['  Body: y']))
    expect(messages.map((m) => [m.data.body, m.from!.name, m.data.groupId, m.data.groupName])).toEqual([
      ['before', 'Alice Example', null, null], ['x', 'Al\nice', GROUP, 'Example\nGroup\u2028Three'], ['y', 'Me Example', null, null]])
    expect(messages[2]!.sent!.to).toEqual({ id: ALICE.number, name: 'Al\nice' })
  })

  it('keeps a list under a word that is also a field name', () => {
    expect(bodies(received(alice, T, ['Body: todo', 'Mentions:', '- eggs']))).toEqual(['todo\nMentions:\n- eggs'])
  })

  it('counts stories, received and own, with the other notices', () => {
    const story = ['  Story: with replies: true', '  Body: a day out']
    const own = entry(me, T, ['Received a sync message', 'Received sync sent message', '  To: <unknown>', `  Timestamp: ${time(T)}`, ...story])
    expect(read(entry(alice, T, story) + own)).toEqual({ bodies: [], unreadable: 0, other: 2 })
  })

  it('keeps field names and empty lines that belong to the text', () => {
    const body = 'Attachments:\nTimestamp: soon\n\nBody: x\nQuote: y\n'
    expect(bodies(received(alice, T, [`Body: ${body}`, 'With profile key']))).toEqual([body])
    expect(bodies(received(alice, T, [`Body: ${body}`]))).toEqual([body])
  })

  it('reads a reply, with a quoted text of several lines and a quoted image', () => {
    const quoted = ['Quote:', `  Id: ${T}`, `  Author: ${me}`, '  Text: what', 'was it', '  Attachments:', '  - Attachment:', '    Content-Type: image/png', '    Type: Pointer', '    Id: other.png']
    const { messages } = parseLog(received(alice, T + 1, ['Body: that', 'With profile key', ...quoted, ...image('', 'mine.jpg')]))
    expect(messages[0]!.data).toMatchObject({ body: 'that', quoteId: T, quoteAuthor: ME.number })
    expect(messages[0]!.data.attachments.map((a) => a.id)).toEqual(['mine.jpg'])
  })

  it('reads previews, mentions, text styles and a second attachment', () => {
    const lines = ['Body: see', 'https://example.org', 'Previews:', '- Preview', '  Title: A title', '  Description: line', 'more', `  Date: ${time(0)}`, '  Url: https://example.org',
      'Expires in: 60 seconds', 'With profile key', 'Mentions:', `- ${alice}: 0 (length: 1)`, 'Text styles:', '- BOLD: 0 (length: 3)',
      ...image('', 'a.jpg'), ...image('', 'b.jpg').slice(1)]
    const { messages, unreadable } = parseLog(received(alice, T, lines))
    expect(unreadable).toBe(0)
    expect(messages[0]!.data.body).toBe('see\nhttps://example.org')
    expect(messages[0]!.data.attachments.map((a) => a.id)).toEqual(['a.jpg', 'b.jpg'])
  })

  it('counts edits apart and never takes them for messages', () => {
    const edit = entry(alice, T, [`Edit: Target message timestamp: ${time(T - 1)}`, `  Message timestamp: ${time(T)}`, '  Body: new text'])
    const ownEdit = entry(me, T, ['Received a sync message', 'Received sync sent message', `  To: ${alice}`, `  Timestamp: ${time(T)}`])
    expect(parseLog(edit + ownEdit)).toMatchObject({ edits: 2, messages: [], unreadable: 0 })
  })

  it('does not import an entry cut short at the end of the log', () => {
    expect(parseLog(received(alice, T, ['Body: half']).slice(0, -2))).toMatchObject({ messages: [], unreadable: 1 })
  })
})

describe('arguments', () => {
  it('reads the file, the account and the dry run', () => {
    expect(parseArgs(['x.log', '--dry-run', '--account', 'work'])).toEqual({ file: 'x.log', account: 'work', dryRun: true, help: false })
  })
  it('refuses unknown options, two files and a bad account', () => {
    for (const argv of [['--dryrun'], ['a', 'b'], ['--account'], ['--account', '../x']]) expect(parseArgs(argv)).toHaveProperty('error')
  })
  it('refuses an account that is not set up', async () => {
    expect(await run(['--account', 'nope'], io(LOG))).toBe(1)
  })
})
