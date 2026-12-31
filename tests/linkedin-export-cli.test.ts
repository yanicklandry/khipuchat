import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, initDb } from '../src/db'
import { LAUNCH_ENV } from '../src/db-path'
import { openExport } from '../src/export-source'
import { main, parseArgs, run, summaryLines, unexpectedText, USAGE, type CliArgs, type CliIo } from '../src/platforms/linkedin/export/cli'
import type { ImportPlan } from '../src/platforms/linkedin/export/plan'
import type { PlanCounts } from '../src/platforms/linkedin/export/plan-messages'
import { storePlan } from '../src/platforms/linkedin/export/store'
import {
  cutAfter, messagesCsv, profileCsv, replaceText, writeFolder, writeZip,
  type CsvRows, type ExportFiles, type MessageKey, type ZipOptions,
} from './helpers/linkedin-export'

// The import needs no account set up: loading the registry fails every test of this file.
vi.mock('../src/account-registry', () => { throw new Error('the account registry was loaded') })
// The entry loads the .env of the run directory: never the one of this checkout.
vi.mock('dotenv/config', () => ({}))

const ME = 'https://www.linkedin.com/in/sam-sample'

const args = (over: Partial<CliArgs> = {}): CliArgs => ({ input: 'export.zip', account: 'default', me: null, help: false, ...over })

const NO_INPUT = { error: 'Give the export folder or zip file.' }
const SEVERAL_INPUTS = { error: 'Give only one export folder or zip file. Put a path with spaces in quotes.' }
const BAD_ACCOUNT = { error: '--account takes 1 to 64 letters, digits, ".", "_" or "-"' }

describe('parseArgs', () => {
  it('reads one input, with the default account and no owner address', () => {
    expect(parseArgs(['export.zip'])).toEqual(args())
  })

  it.each([
    ['separate values', ['--account', 'work', '--me', ME, 'export.zip']],
    ['values after =', ['--account=work', `--me=${ME}`, 'export.zip']],
    ['the input first', ['export.zip', '--account', 'work', `--me=${ME}`]],
    ['the input between', ['--me', ME, 'export.zip', '--account=work']],
  ])('reads both options: %s', (_name, argv) => {
    expect(parseArgs(argv)).toEqual(args({ account: 'work', me: ME }))
  })

  it('cuts at the first = only, and keeps the address as typed', () => {
    expect(parseArgs(['export.zip', `--me=${ME}/?a=b`])).toEqual(args({ me: `${ME}/?a=b` }))
  })

  it('takes the last value of a repeated option', () => {
    expect(parseArgs(['export.zip', '--account', 'one', '--account=two'])).toEqual(args({ account: 'two' }))
  })

  it.each([[[]], [['--account', 'work']], [['']]])('refuses a command without an input: %j', (argv) => {
    expect(parseArgs(argv)).toEqual(NO_INPUT)
  })

  it('refuses several inputs without repeating them', () => {
    expect(parseArgs(['jane-one.zip', 'jane-two.zip'])).toEqual(SEVERAL_INPUTS)
    expect(parseArgs(['jane-one.zip', '--account', 'work', 'jane-two.zip'])).toEqual(SEVERAL_INPUTS)
  })

  it.each([
    ['--foo', '--foo'],
    ['--foo=secret', '--foo'],
    ['--foo:secret', '--foo'],
    ['--foo secret', '--foo'],
    ['--me-too=secret', '--me-too'],
    ['--ME=secret', '--ME'],
    ['-x', '-x'],
    ['-xsecret', '-x'],
    ['-x=secret', '-x'],
    // No standard input and no end-of-options mark: a path that starts with "-" is given as ./-x.
    ['-', '-'],
    ['--', '--'],
  ])('names the unknown option %s as %s', (given, named) => {
    expect(parseArgs([given, 'export.zip'])).toEqual({ error: `Unknown option: ${named}` })
  })

  it('does not show the value that follows an unknown option', () => {
    expect(parseArgs(['export.zip', '--foo', 'secret'])).toEqual({ error: 'Unknown option: --foo' })
    expect(parseArgs(['export.zip', '-x', 'secret'])).toEqual({ error: 'Unknown option: -x' })
  })

  it('takes an input that starts with "-" when it is given with its folder', () => {
    expect(parseArgs(['./-x'])).toEqual(args({ input: './-x' }))
  })

  describe.each(['--account', '--me'])('%s without a value', (option) => {
    it.each([
      ['at the end', ['export.zip', option]],
      ['empty after =', [`${option}=`, 'export.zip']],
      ['empty', [option, '', 'export.zip']],
      ['blank', [option, '   ', 'export.zip']],
      ['blank after =', [`${option}=  `, 'export.zip']],
      ['before another option', ['export.zip', option, '--account=work']],
      ['joined by another character', [`${option}:secret`, 'export.zip']],
    ])('is refused: %s', (_name, argv) => {
      expect(parseArgs(argv)).toEqual({ error: `${option} needs a value` })
    })
  })

  it.each(['a', 'A.b_c-9', '-work', 'x'.repeat(64)])('takes the account name %s', (name) => {
    expect(parseArgs(['export.zip', '--account', name])).toEqual(args({ account: name }))
    expect(parseArgs(['export.zip', `--account=${name}`])).toEqual(args({ account: name }))
  })

  it.each(['jane doe', 'jane/doe', 'jane@example.com', 'zoé', 'work\n', ' work', 'x'.repeat(65)])(
    'refuses the account name %j without repeating it', (name) => {
      expect(parseArgs(['export.zip', '--account', name])).toEqual(BAD_ACCOUNT)
      expect(parseArgs(['export.zip', `--account=${name}`])).toEqual(BAD_ACCOUNT)
    })

  it.each([
    [['--help']],
    [['-h']],
    [['export.zip', '--account', 'work', '--help']],
    [['--help', '--foo']],
    [['--foo', '--help']],
    [['one.zip', 'two.zip', '-h']],
    [['--account', 'not valid', '-h']],
    [['--account', '-h']],
    [['--me', '--help']],
  ])('gives help wherever it is asked, before any error: %j', (argv) => {
    expect(parseArgs(argv)).toEqual(args({ input: null, help: true }))
  })

  it('does not take a value after = as a request for help', () => {
    expect(parseArgs(['export.zip', '--me=--help'])).toEqual(args({ me: '--help' }))
  })
})

describe('USAGE', () => {
  const text = USAGE.replace(/\s+/g, ' ')

  it.each([
    'khipu import linkedin-export <folder-or-zip>',
    'https://www.linkedin.com/mypreferences/d/download-my-data',
    '"Download larger data archive"',
    '--account <name>',
    '(default: "default")',
    '--me <address>',
    'https://www.linkedin.com/in/...',
    '-h, --help',
    'a wrong address marks messages of someone else as sent by you, and importing again cannot correct that',
  ])('says: %s', (part) => {
    expect(text).toContain(part)
  })

  it('fits a terminal of 80 columns after its first line', () => {
    expect(USAGE.split('\n').slice(1).filter((line) => line.length > 80)).toEqual([])
  })
})

describe('summaryLines', () => {
  const counts: PlanCounts = { conversations: 12, drafts: 3, badDates: 4, empty: 5, noConversation: 0 }
  const DONE = 'Done: 12 conversations read, 340 messages added, 56 already present.'
  const LEFT_OUT = 'Left out: 3 drafts, 4 rows with an unreadable date, 5 empty rows.'
  const NOTE = 'Your profile was not recognised, so this import marked no message as sent by you. ' +
    'Run it again with your profile address: --me https://www.linkedin.com/in/... (nothing is duplicated).'

  it('gives the counts in two lines', () => {
    expect(summaryLines(counts, { added: 340, present: 56, indexComplete: true }, true)).toEqual([DONE, LEFT_OUT])
  })

  it('adds the rows without a conversation id only when there are any', () => {
    expect(summaryLines({ ...counts, noConversation: 1 }, { added: 340, present: 56, indexComplete: true }, true))
      .toEqual([DONE, LEFT_OUT, 'Skipped: 1 rows without a conversation id.'])
  })

  it('ends with the note when the owner is unknown', () => {
    expect(summaryLines({ ...counts, noConversation: 7 }, { added: 340, present: 56, indexComplete: true }, false))
      .toEqual([DONE, LEFT_OUT, 'Skipped: 7 rows without a conversation id.', NOTE])
  })

  it('says that the search index is not complete', () => {
    expect(summaryLines(counts, { added: 340, present: 56, indexComplete: false }, true))
      .toEqual([DONE, LEFT_OUT, expect.stringMatching(/^Semantic search does not find all .* Import again/)])
  })

  it.each([{ added: 1, present: 0 }, { added: 0, present: 1 }])('gives the note for any message: %j', (result) => {
    expect(summaryLines(counts, { ...result, indexComplete: true }, false)).toContain(NOTE)
  })

  it('gives only zeros and no note when there was no message', () => {
    const none: PlanCounts = { conversations: 0, drafts: 0, badDates: 0, empty: 0, noConversation: 0 }
    expect(summaryLines(none, { added: 0, present: 0, indexComplete: true }, false)).toEqual([
      'Done: 0 conversations read, 0 messages added, 0 already present.',
      'Left out: 0 drafts, 0 rows with an unreadable date, 0 empty rows.',
    ])
  })
})

describe('run', () => {
  type Row = CsvRows<MessageKey>[number]

  const JANE = 'https://www.linkedin.com/in/jane-example'
  const FROM_JANE: Row = { conversationId: 'c-jane', content: 'Good morning' }
  const FROM_SAM: Row = {
    conversationId: 'c-jane', from: 'Sam Sample', senderProfile: ME, to: 'Jane Example', recipientProfiles: JANE,
    date: '2024-01-02 03:05:00 UTC', content: 'Good evening',
  }
  const FROM_ALEX: Row = {
    conversationId: 'c-alex', from: 'Alex Test', senderProfile: 'https://www.linkedin.com/in/alex-test',
    date: '2024-01-02 03:06:00 UTC', content: 'Team lunch',
  }
  const DRAFT: Row = { conversationId: 'c-draft', content: 'Not sent yet', draft: 'Yes' }

  const MESSAGES = messagesCsv([FROM_ALEX, FROM_SAM, FROM_JANE, DRAFT])
  /** Two conversations with three messages, and one draft. The profile file tells that Sam is the owner. */
  const EXPORT: ExportFiles = { 'messages.csv': MESSAGES, 'Profile.csv': profileCsv([{}]) }
  const ONLY_DRAFTS: ExportFiles = { 'messages.csv': messagesCsv([DRAFT, DRAFT]) }

  const DONE = 'Done: 3 conversations read, 3 messages added, 0 already present.'
  const LEFT_OUT = 'Left out: 1 drafts, 0 rows with an unreadable date, 0 empty rows.'
  const NOTHING = [
    'Done: 1 conversations read, 0 messages added, 0 already present.',
    'Left out: 2 drafts, 0 rows with an unreadable date, 0 empty rows.',
  ]
  const stopped = (code: string): string =>
    `Import stopped (error code: ${code}). Run it again to continue: nothing is duplicated.`

  /** Parts of the names, addresses, ids and texts above, in lower case. */
  const PRIVATE = ['jane', 'sam', 'alex', 'c-draft', 'good', 'lunch', 'not sent']

  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkedin-cli-')) })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function folder(files: ExportFiles, name = 'jane-folder'): string {
    writeFolder(path.join(dir, name), files)
    return path.join(dir, name)
  }
  function zip(files: ExportFiles, options: ZipOptions = {}): string {
    const file = path.join(dir, 'jane-export.zip')
    writeZip(file, files, options)
    return file
  }

  interface Outcome {
    readonly status: number
    readonly out: readonly string[]
    readonly err: readonly string[]
    /** The ports in the order they were called; "read" for each file of the export. */
    readonly calls: readonly string[]
    readonly stored: ReadonlyArray<{ readonly plan: ImportPlan; readonly account: string }>
  }

  /** Runs with the real reader. The store only counts, unless a port is replaced. Every run is checked for private data. */
  async function start(argv: readonly string[], ports: Partial<CliIo> = {}): Promise<Outcome> {
    const out: string[] = []
    const err: string[] = []
    const calls: string[] = []
    const stored: Array<{ plan: ImportPlan; account: string }> = []
    const io: CliIo = {
      out: (line) => { out.push(line) },
      err: (line) => { err.push(line) },
      exists: (input) => { calls.push('exists'); return (ports.exists ?? fs.existsSync)(input) },
      open: async (input) => {
        calls.push('open')
        const source = await (ports.open ?? ((file) => openExport([file], { verify: true })))(input)
        return { ...source, read: (rel) => { calls.push('read'); return source.read(rel) } }
      },
      openArchive: () => { calls.push('openArchive'); ports.openArchive?.() },
      store: async (plan, account) => {
        calls.push('store')
        stored.push({ plan, account })
        if (ports.store) return ports.store(plan, account)
        return { added: plan.conversations.reduce((sum, conv) => sum + conv.messages.length, 0), present: 0, indexComplete: true }
      },
    }
    const status = await run(argv, io)

    const shown = [...out, ...err].join('\n').toLowerCase()
    expect([...PRIVATE, dir.toLowerCase()].filter((part) => shown.includes(part))).toEqual([])
    return { status, out, err, calls, stored }
  }

  const failure = (text: string, calls: readonly string[]): Outcome =>
    ({ status: 1, out: [], err: [text], calls, stored: [] })

  describe('a valid export', () => {
    it('reads and plans everything before it opens the archive, then stores and prints the counts', async () => {
      const outcome = await start([folder(EXPORT)])
      expect(outcome).toMatchObject({
        status: 0, out: [DONE, LEFT_OUT], err: [], calls: ['exists', 'open', 'read', 'read', 'openArchive', 'store'],
      })
      expect(outcome.stored.map(({ account }) => account)).toEqual(['default'])
    })

    it('gives the same lines and the same plan for a folder and a zip', async () => {
      const [fromFolder, fromZip] = [await start([folder(EXPORT)]), await start([zip(EXPORT)])]
      expect(fromZip).toEqual(fromFolder)
      expect(fromZip.stored).toHaveLength(1)
    })

    it('passes on the account and the owner address', async () => {
      const { status, stored } = await start([folder({ 'messages.csv': MESSAGES }), '--account', 'work', '--me', JANE])
      expect(status).toBe(0)
      expect(stored.map(({ plan, account }) => [plan.owner?.profile, account]))
        .toEqual([['linkedin.com/in/jane-example', 'work']])
    })

    it('stores with status 0 when the owner is unknown, and ends with the note', async () => {
      // Without a member name, Sam and Jane are equally likely: both are in the only conversation.
      const outcome = await start([folder({ 'messages.csv': messagesCsv([FROM_JANE, FROM_SAM]) })])
      expect(outcome).toMatchObject({ status: 0, err: [] })
      expect(outcome.stored.map(({ plan }) => plan.owner)).toEqual([null])
      expect(outcome.out).toHaveLength(3)
      expect(outcome.out[2]).toMatch(/^Your profile was not recognised.*--me/)
    })
  })

  describe('nothing to store', () => {
    it.each([
      ['only drafts', []],
      ['only drafts, with an owner address of nobody', ['--me', 'https://www.linkedin.com/in/jane-nobody']],
    ])('prints the counts and leaves the archive closed: %s', async (_name, options) => {
      expect(await start([folder(ONLY_DRAFTS), ...options]))
        .toEqual({ status: 0, out: NOTHING, err: [], calls: ['exists', 'open', 'read'], stored: [] })
    })

    it('does the same for a file with a header only', async () => {
      const outcome = await start([zip({ 'messages.csv': messagesCsv([]) })])
      expect(outcome).toMatchObject({ status: 0, err: [], stored: [] })
      expect(outcome.out[0]).toBe('Done: 0 conversations read, 0 messages added, 0 already present.')
      expect(outcome.calls).not.toContain('openArchive')
    })
  })

  it.each([[['--help']], [['jane-export.zip', '-h', '--foo']]])('prints the usage and calls no port: %j', async (argv) => {
    expect(await start(argv)).toEqual({ status: 0, out: [USAGE], err: [], calls: [], stored: [] })
  })

  describe('a failure before storing leaves the archive closed', () => {
    it.each([
      ['no input', [], 'Give the export folder or zip file.'],
      ['two inputs', ['jane-one.zip', 'jane-two.zip'], SEVERAL_INPUTS.error],
      ['an unknown option', ['jane.zip', '--foo=jane'], 'Unknown option: --foo'],
      ['an option without a value', ['jane.zip', '--me'], '--me needs a value'],
      ['an invalid account name', ['jane.zip', '--account', 'jane doe'], BAD_ACCOUNT.error],
    ])('argument error, with the usage: %s', async (_name, argv, reason) => {
      expect(await start(argv)).toEqual(failure(`${reason}\n\n${USAGE}`, []))
    })

    it('input missing', async () => {
      const text = 'The export folder or zip file does not exist. Check the path.'
      expect(await start([path.join(dir, 'jane-missing.zip')])).toEqual(failure(text, ['exists']))
      expect(await start([' '])).toEqual(failure(text, ['exists']))
    })

    const notOpened = (code: string): string =>
      `The input cannot be opened as a folder or zip file (error code: ${code}).`

    it.each([['text', 'Jane Example wrote this'], ['an empty file', '']])('input not a zip: %s', async (_name, content) => {
      const file = path.join(dir, 'jane.zip')
      fs.writeFileSync(file, content)
      expect(await start([file])).toEqual(failure(notOpened('unknown'), ['exists', 'open']))
    })

    it('input that may not be read: only the code of the error', async () => {
      const open = async (): Promise<never> => {
        throw Object.assign(new Error("EACCES: permission denied, open 'jane.zip'"), { code: 'EACCES' })
      }
      expect(await start([zip(EXPORT)], { open })).toEqual(failure(notOpened('EACCES'), ['exists', 'open']))
    })

    it('no messages.csv', async () => {
      expect(await start([zip({ 'Profile.csv': profileCsv([{}]), 'jane/notes.csv': MESSAGES })])).toEqual(failure(
        'No messages.csv found: this file holds no messages. ' +
        'LinkedIn may deliver the export in several parts, and the messages may be in another one.',
        ['exists', 'open']))
    })

    it('missing columns, each one named', async () => {
      const file = messagesCsv([FROM_JANE], { columns: ['title', 'from', 'to', 'subject'] })
      expect(await start([folder({ 'messages.csv': file })])).toEqual(failure(
        'Missing columns in messages.csv: CONVERSATION ID, DATE, CONTENT. Nothing was imported.',
        ['exists', 'open', 'read']))
    })

    const damaged = (where = ''): string => `messages.csv${where} is damaged: it cannot be read to its end as a table. ` +
      'Nothing was imported. Download the export again.'
    const LAST: Row = { content: 'Good, "very" good' }

    it('damaged messages.csv in a folder', async () => {
      const file = cutAfter('Good, ')(messagesCsv([FROM_JANE, LAST]))
      expect(await start([folder({ 'messages.csv': file })])).toEqual(failure(damaged(), ['exists', 'open', 'read']))
    })

    it('damaged messages.csv in a zip: valid as a table, but not the bytes that were packed', async () => {
      const file = zip(EXPORT, { alter: { 'messages.csv': replaceText('Good morning', 'Good evening') } })
      expect(await start([file])).toEqual(failure(damaged(), ['exists', 'open', 'read']))
    })

    it('tells which of several files is bad, by number and never by path', async () => {
      const others = { 'jane/a/messages.csv': MESSAGES, 'jane/c/Messages.CSV': MESSAGES }
      const cut = cutAfter('Good, ')(messagesCsv([LAST]))
      expect(await start([folder({ ...others, 'jane/b/messages.csv': cut }, 'one')]))
        .toEqual(failure(damaged(' (file 2 of 3)'), ['exists', 'open', 'read', 'read']))
      const narrow = messagesCsv([FROM_JANE], { columns: ['conversationId', 'from', 'date'] })
      expect(await start([folder({ ...others, 'jane/d/messages.csv': narrow }, 'two')])).toEqual(failure(
        'Missing columns in messages.csv (file 3 of 3): CONTENT. Nothing was imported.',
        ['exists', 'open', 'read', 'read', 'read']))
    })

    it('--me matches nothing', async () => {
      expect(await start([folder(EXPORT), '--me', 'https://www.linkedin.com/in/jane-nobody'])).toEqual(failure(
        'No profile in this export has the address given with --me. Nothing was imported. ' +
        'Give it as https://www.linkedin.com/in/...',
        ['exists', 'open', 'read', 'read']))
    })
  })

  // An error as each library throws it, or worse, and the code that may be shown.
  const CAUGHT: ReadonlyArray<readonly [string, unknown, string]> = [
    ['a code', Object.assign(new Error('Jane Example'), { code: 'SQLITE_CANTOPEN' }), 'SQLITE_CANTOPEN'],
    ['no code', new Error('Jane Example'), 'unknown'],
    ['a number', Object.assign(new Error('Jane Example'), { code: 14 }), 'unknown'],
    ['lower case text', Object.assign(new Error('Jane Example'), { code: 'jane' }), 'unknown'],
    ['a code with more text', Object.assign(new Error('Jane Example'), { code: 'SQLITE_ERROR\njane' }), 'unknown'],
    ['an empty code', { code: '' }, 'unknown'],
    ['a text', 'Jane Example', 'unknown'],
    ['nothing', undefined, 'unknown'],
    ['null', null, 'unknown'],
  ]
  const READ_ALL = ['exists', 'open', 'read', 'read', 'openArchive']

  it.each(CAUGHT)('shows only a code when the archive cannot be opened: %s', async (_name, thrown, code) => {
    const outcome = await start([folder(EXPORT)], { openArchive: () => { throw thrown } })
    expect(outcome).toEqual(failure(`The archive cannot be opened (error code: ${code}). Nothing was imported.`, READ_ALL))
  })

  it.each(CAUGHT)('says that running again continues when storing fails: %s', async (_name, thrown, code) => {
    const outcome = await start([folder(EXPORT)], { store: () => Promise.reject(thrown) })
    expect(outcome).toMatchObject({ status: 1, out: [], err: [stopped(code)], calls: [...READ_ALL, 'store'] })
  })

  it.each(CAUGHT)('shows only a code of an error nobody expected: %s', (_name, thrown, code) => {
    expect(unexpectedText(thrown))
      .toBe(`The import failed on an unexpected error (error code: ${code}). Run it again: nothing is duplicated.`)
  })

  describe('with a real archive', () => {
    const openArchive = (): void => { initDb(':memory:') }
    const count = (table: 'chats' | 'messages'): unknown =>
      getDb().prepare(`SELECT COUNT(*) FROM ${table} WHERE platform = 'linkedin'`).pluck().get()

    it('stores the export, and finds all of it present the second time', async () => {
      expect(await start([folder(EXPORT)], { openArchive, store: storePlan })).toMatchObject({ status: 0, out: [DONE, LEFT_OUT] })
      expect([count('chats'), count('messages')]).toEqual([2, 3])
      expect(await start([zip(EXPORT)], { store: storePlan })).toMatchObject({
        status: 0, out: ['Done: 3 conversations read, 0 messages added, 3 already present.', LEFT_OUT],
      })
      expect([count('chats'), count('messages')]).toEqual([2, 3])
    })

    it('keeps the conversations stored before a failure, and the next run adds the rest', async () => {
      const failing: CliIo['store'] = async (plan, account) => {
        await storePlan({ ...plan, conversations: plan.conversations.slice(0, 1) }, account)
        throw Object.assign(new Error('Good morning'), { code: 'SQLITE_FULL' })
      }
      expect(await start([folder(EXPORT)], { openArchive, store: failing }))
        .toMatchObject({ status: 1, out: [], err: [stopped('SQLITE_FULL')] })
      expect([count('chats'), count('messages')]).toEqual([1, 2])
      expect(await start([folder(EXPORT)], { store: storePlan })).toMatchObject({
        status: 0, out: ['Done: 3 conversations read, 1 messages added, 2 already present.', LEFT_OUT],
      })
      expect([count('chats'), count('messages')]).toEqual([2, 3])
    })
  })

  describe('main, with the real ports', () => {
    const launched = LAUNCH_ENV['KHIPU_DB_PATH']
    beforeEach(() => { fs.mkdirSync(path.join(dir, 'data')) })
    afterEach(() => {
      vi.restoreAllMocks()
      if (launched === undefined) delete LAUNCH_ENV['KHIPU_DB_PATH']
      else LAUNCH_ENV['KHIPU_DB_PATH'] = launched
    })

    it('creates no archive file when there are only drafts', async () => {
      LAUNCH_ENV['KHIPU_DB_PATH'] = path.join(dir, 'data', 'archive.db')
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      expect(await main([folder(ONLY_DRAFTS)])).toBe(0)
      expect(log.mock.calls).toEqual(NOTHING.map((line) => [line]))
      expect(fs.readdirSync(path.join(dir, 'data'))).toEqual([])
    })

    it('ends like every other command when the archive setting is a directory', async () => {
      const occupied = path.join(dir, 'data')
      LAUNCH_ENV['KHIPU_DB_PATH'] = occupied
      const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit') })
      const written = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await main([folder(EXPORT)])
      expect(exit.mock.calls).toEqual([[1]])
      expect(written.mock.calls).toEqual([
        [`KHIPU_DB_PATH "${occupied}" is a directory; set it to a file path such as ${path.join(occupied, 'khipuchat.db')}\n`],
      ])
      expect(fs.readdirSync(occupied)).toEqual([])
    })
  })

  // Spawned from a copy of the project, so that its .env, its default archive and the run directory are temporary.
  describe('the real command', () => {
    const ROOT = path.join(__dirname, '..')
    /** Generous: a loaded machine needs more than 30 s to start the command. */
    const TIMEOUT_MS = 90_000

    let project: string
    let runDir: string
    let archive: string
    beforeEach(() => {
      project = path.join(dir, 'project')
      runDir = path.join(dir, 'run')
      archive = path.join(dir, 'data', 'archive.db')
      fs.mkdirSync(runDir)
      fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
      for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
      fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
    })

    function khipu(argv: readonly string[], env: NodeJS.ProcessEnv = {}) {
      const tsx = path.join(ROOT, 'node_modules', '.bin', 'tsx')
      const { status, stdout, stderr } = spawnSync(process.execPath, [tsx, path.join(project, 'src', 'khipu.ts'), ...argv], {
        cwd: runDir,
        env: { PATH: process.env['PATH'], HOME: dir, KHIPU_DB_PATH: archive, ...env },
        input: '',
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
      })
      return { status, stdout, stderr }
    }

    /** Neither the project nor the run directory may get an archive of its own. */
    const strayArchives = (): readonly string[] =>
      [project, runDir].flatMap((place) => fs.readdirSync(place)).filter((name) => name.includes('.db'))

    it('stores an export given by a relative path, on a server, next to a broken account configuration', () => {
      writeFolder(path.join(runDir, 'my export'), EXPORT)
      fs.writeFileSync(path.join(runDir, 'khipu.config.json'), '{ not json')
      // The project .env names the archive. The one of the run directory is loaded too, and must not redirect it.
      fs.writeFileSync(path.join(project, '.env'), `KHIPU_DB_PATH=${archive}\n`)
      fs.writeFileSync(path.join(runDir, '.env'), 'KHIPU_DB_PATH=stray.db\n')
      const env = { KHIPU_DEPLOYMENT: 'server', KHIPU_DB_PATH: undefined }
      expect(khipu(['import', 'linkedin-export', 'my export', '--account', 'work'], env))
        .toEqual({ status: 0, stdout: `${DONE}\n${LEFT_OUT}\n`, stderr: '' })

      const db = new Database(archive, { readonly: true })
      try {
        expect(db.prepare(`
          SELECT c.platform, c.account, m.text, m.is_sender FROM messages m JOIN chats c ON c.id = m.chat_id
          ORDER BY m.timestamp`).raw().all()).toEqual([
          ['linkedin', 'work', 'Good morning', 0],
          ['linkedin', 'work', 'Good evening', 1],
          ['linkedin', 'work', 'Team lunch', 0],
        ])
      } finally {
        db.close()
      }
      expect(strayArchives()).toEqual([])
    }, TIMEOUT_MS + 5_000)

    it('refuses a zip with one changed letter and creates no archive, with a LinkedIn account that lacks its variable', () => {
      const file = zip(EXPORT, { alter: { 'messages.csv': replaceText('Good morning', 'Good mornins') } })
      fs.writeFileSync(path.join(runDir, 'khipu.config.json'),
        JSON.stringify({ accounts: { linkedin: { default: { TOKEN: '${LINKEDIN_UNSET_VARIABLE}' } } } }))
      expect(khipu(['import', 'linkedin-export', file])).toEqual({
        status: 1,
        stdout: '',
        stderr: 'messages.csv is damaged: it cannot be read to its end as a table. Nothing was imported. Download the export again.\n',
      })
      expect(fs.existsSync(path.dirname(archive))).toBe(false)
      expect(strayArchives()).toEqual([])
    }, TIMEOUT_MS + 5_000)

    it('prints no text and no stack of an unexpected error', () => {
      fs.writeFileSync(path.join(project, 'src', 'platforms', 'linkedin', 'export', 'plan.ts'),
        "export function buildPlan() { throw Object.assign(new Error('Good morning'), { code: 'ERR_TEST' }) }\n")
      expect(khipu(['import', 'linkedin-export', folder(EXPORT)]))
        .toEqual({ status: 1, stdout: '', stderr: `${unexpectedText({ code: 'ERR_TEST' })}\n` })
      expect(fs.existsSync(path.dirname(archive))).toBe(false)
    }, TIMEOUT_MS + 5_000)
  })
})
