// What the LinkedIn import may show, load, store and touch. The behaviour of the command itself is in
// linkedin-export-cli.test.ts. The words to search for are taken from the test data, so new data is covered by itself.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { format } from 'node:util'
import ts from 'typescript'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli-exit'
import { currentDb, getDb, initDb } from '../src/db'
import { LAUNCH_ENV } from '../src/db-path'
import { embed, EmbeddingsClosedError, embedOne } from '../src/embeddings'
import { main, unexpectedText } from '../src/platforms/linkedin/export/cli'
import { buildPlan } from '../src/platforms/linkedin/export/plan'
import { readMessages } from '../src/platforms/linkedin/export/rows'
import { upsertEmbeddingMeta } from '../src/vec-db'
import {
  cutAfter, messagesCsv, profileCsv, replaceText, writeFolder, writeZip,
  type CsvRows, type ExportFiles, type MessageKey, type ZipOptions,
} from './helpers/linkedin-export'

vi.mock('../src/account-registry', () => { throw new Error('the account registry was loaded') })
vi.mock('dotenv/config', () => ({}))
// Stands in for the model, which is never loaded.
vi.mock('../src/embeddings', async (original) => ({
  ...await original<typeof import('../src/embeddings')>(),
  embed: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array(384).fill(0.1))),
  embedOne: vi.fn(async () => new Float32Array(384).fill(0.1)),
}))
// The real one, except for the test that lets it fail.
vi.mock('../src/platforms/linkedin/export/plan', async (original) => {
  const real = await original<typeof import('../src/platforms/linkedin/export/plan')>()
  return { ...real, buildPlan: vi.fn(real.buildPlan) }
})

const ROOT = path.join(__dirname, '..')

// ── The export ───────────────────────────────────────────────────────────────

type Row = CsvRows<MessageKey>[number]

const ODALYS = 'https://www.linkedin.com/in/odalys-fenwick'
/** Its compared form differs: decoded, in lower case, without the query. */
const JURGEN = 'https://www.linkedin.com/in/J%C3%BCrgen-Quillfeather-4b7Tarn/?trk=Zephyrine'

const FROM_JURGEN: Row = {
  conversationId: '2-Zq7Kestrel==', from: 'Jürgen Quillfeather', senderProfile: JURGEN,
  to: 'Odalys Fenwick', recipientProfiles: ODALYS,
}
const GREETING: Row = { ...FROM_JURGEN, content: 'Pelican breakfast' }
const REPLY: Row = {
  conversationId: '2-Zq7Kestrel==', from: 'Odalys Fenwick', senderProfile: ODALYS,
  to: 'Jürgen Quillfeather', recipientProfiles: JURGEN,
  date: '2024-01-02 03:05:00 UTC', subject: 'Saffron', content: '<p>Walnut &amp; g&#105;nger</p>',
}
const WITH_FILE: Row = {
  ...FROM_JURGEN, date: '2024-01-02 03:06:00 UTC', content: 'Juniper',
  attachments: 'https://media.invalid/dms/Heliotrope-scan.pdf?token=Tamarisk9',
}
const ONLY_FILE: Row = {
  ...FROM_JURGEN, date: '2024-01-02 03:07:00 UTC', content: '', attachments: 'https://media.invalid/dms/Oleander.png',
}
const IN_GROUP: Row = {
  conversationId: '2-Vx9Osprey==', title: 'Bramble committee', from: 'Ximena Brandywine',
  senderProfile: 'https://www.linkedin.com/in/ximena-brandywine', to: 'Odalys Fenwick,Jürgen Quillfeather',
  recipientProfiles: `${ODALYS},${JURGEN}`, date: '2024-01-02 03:08:00 UTC', content: 'Cinnamon, "twice"\nplease',
}
const DRAFT: Row = { ...FROM_JURGEN, content: 'Thistle confession', draft: 'Yes' }
const BAD_DATE: Row = { ...FROM_JURGEN, content: 'Mangrove', date: 'Vendredi' }
const NO_CONVERSATION: Row = { ...FROM_JURGEN, conversationId: '', content: 'Larkspur' }
const NOT_MESSAGES: readonly Row[] = [DRAFT, BAD_DATE, NO_CONVERSATION]

const MESSAGES = messagesCsv([IN_GROUP, ONLY_FILE, WITH_FILE, REPLY, GREETING, ...NOT_MESSAGES])
const HEADLINE = 'Lighthouse keeper'
/** None of this may be stored. */
const OTHER_FILES: ExportFiles = {
  'Marigold Tillinghast/Connections.csv': 'First Name,Company\nWolfgang,Periwinkle Ltd\n',
  'Marigold Tillinghast/learning_coach_messages.csv': messagesCsv([{ conversationId: 'Foxglove', content: 'Snapdragon' }]),
  'Marigold Tillinghast/Hollyhock.png': Buffer.from('\u0089PNG Edelweiss'),
}
const EXPORT: ExportFiles = {
  'Marigold Tillinghast/messages.csv': MESSAGES,
  'Marigold Tillinghast/Profile.csv': profileCsv([{ firstName: 'Odalys', lastName: 'Fenwick', headline: HEADLINE }]),
  ...OTHER_FILES,
}
/** One conversation in which both wrote once: nothing tells who the owner is. */
const OWNER_UNKNOWN: ExportFiles = { 'messages.csv': messagesCsv([REPLY, GREETING]) }

// ── Its private words ────────────────────────────────────────────────────────

const comparable = (text: string): string => text.normalize('NFC').toLowerCase()
/** Words of four characters or more. A number alone is left out: every output holds counts. */
const wordsOf = (text: string): string[] =>
  comparable(text).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 4 && !/^\d+$/.test(word))

/** Words that say nothing about the member: LinkedIn's column and file names, addresses, and the kinds in a plan. */
const PUBLIC = new Set(wordsOf(
  `${messagesCsv([])} ${profileCsv([])} messages.csv Profile.csv https://www.linkedin.com INBOX export: text other`))
const privateWords = (...texts: readonly string[]): string[] =>
  [...new Set(texts.flatMap(wordsOf))].filter((word) => !PUBLIC.has(word))

const stringsIn = (value: unknown): string[] => {
  if (typeof value === 'string') return [value]
  return typeof value === 'object' && value !== null ? Object.values(value).flatMap(stringsIn) : []
}
/** The values the import computes: message ids, compared addresses, converted text. */
function plannedStrings(): string[] {
  const read = readMessages(Buffer.from(MESSAGES))
  if (read.kind !== 'ok') throw new Error(read.kind)
  const planned = buildPlan([read.rows], null, ODALYS)
  if (!planned.ok) throw new Error(planned.reason)
  const ids = planned.plan.conversations.flatMap(({ messages }) => messages.map(({ externalId }) => externalId))
  // The start of an id too, for an output that shortens it.
  return [...stringsIn(planned.plan.conversations), ...ids.map((id) => id.slice(0, 'export:'.length + 8))]
}
const PRIVATE = privateWords(...Object.entries(EXPORT).flat().map(String), ...plannedStrings())

const wordsIn = (text: string, words: readonly string[]): string[] => {
  const searched = comparable(text)
  return words.filter((word) => searched.includes(word))
}

// ── Running an import ────────────────────────────────────────────────────────

const launched = LAUNCH_ENV['KHIPU_DB_PATH']
let dir: string
let input: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-'))
  input = path.join(dir, 'input')
  fs.mkdirSync(input)
  vi.stubEnv('DB_KEY', 'test-key') // otherwise the archive key is looked up in the .env of this checkout
  LAUNCH_ENV['KHIPU_DB_PATH'] = path.join(dir, 'data', 'archive.db')
})
afterEach(() => {
  closeArchive()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  if (launched === undefined) delete LAUNCH_ENV['KHIPU_DB_PATH']
  else LAUNCH_ENV['KHIPU_DB_PATH'] = launched
  fs.rmSync(dir, { recursive: true, force: true })
})

function closeArchive(): void {
  if (currentDb()?.open) getDb().close()
}

function folder(files: ExportFiles, name = 'Quillfeather Petunia'): string {
  writeFolder(path.join(input, name), files)
  return path.join(input, name)
}
function zip(files: ExportFiles, options: ZipOptions = {}): string {
  const file = path.join(input, 'Complete_Fenwick.zip')
  writeZip(file, files, options)
  return file
}
function file(name: string, content: string): string {
  fs.writeFileSync(path.join(input, name), content)
  return path.join(input, name)
}

/** Everything in the input folder, itself included: a file added and removed again changes the time of its folder. */
function inputState(): unknown[] {
  const names = ['', ...fs.readdirSync(input, { recursive: true }).map(String).sort()]
  return names.map((name) => {
    const full = path.join(input, name)
    const { mode, size, mtimeNs, ctimeNs } = fs.statSync(full, { bigint: true })
    const bytes = fs.statSync(full).isFile() ? createHash('sha256').update(fs.readFileSync(full)).digest('hex') : null
    return { name, mode, size, mtimeNs, ctimeNs, bytes }
  })
}

/** Runs `action` and returns all it prints, in any way, without the path of this checkout (it is in every stack). */
async function printedBy(action: () => Promise<unknown>): Promise<string> {
  const printed: string[] = []
  const print = (...parts: unknown[]): void => { printed.push(format(...parts)) }
  const spies = [
    ...(['log', 'error', 'warn', 'info', 'debug', 'trace', 'dir', 'table'] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(print)),
    ...[process.stdout, process.stderr].map((stream) =>
      vi.spyOn(stream, 'write').mockImplementation((chunk) => { print(chunk); return true })),
  ]
  try {
    await action()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  return printed.join('\n').replaceAll(ROOT, '')
}

/** The command with its real ports. Whatever its outcome, it must be private and offline, and leave its input alone. */
async function importRun(argv: readonly string[], command = main): Promise<{ status: unknown; printed: string }> {
  closeArchive()
  const connect = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(() => { throw new Error('offline') })
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  const before = inputState()

  let status: unknown
  const printed = await printedBy(async () => { status = await command(argv) })

  // The arguments too: the name of the input, its temporary folder, and the values of the options.
  const given = [path.basename(dir), ...argv.filter((arg) => !arg.startsWith('--')).map((arg) => arg.replace(input, ''))]
  expect(printed).not.toBe('')
  expect(wordsIn(printed, [...PRIVATE, ...privateWords(...given)]), 'private words in the output').toEqual([])
  expect(inputState(), 'the input files').toEqual(before)
  expect([connect.mock.calls, request.mock.calls], 'network use').toEqual([[], []])
  return { status, printed }
}

const chatNames = (): unknown[] => getDb().prepare('SELECT name FROM chats ORDER BY id').pluck().all()

/** An archive with a semantic index, so that an import adds to it. */
function createIndex(): void {
  initDb(LAUNCH_ENV['KHIPU_DB_PATH']!)
  for (const table of ['messages', 'chats']) upsertEmbeddingMeta(table, 1)
}

describe('the private words of the test data', () => {
  it.each([
    ['a name', 'Hello Quillfeather'],
    ['a name in decomposed letters', 'Jürgen'.normalize('NFD')],
    ['an address as in the file', JURGEN],
    ['an address in its compared form', 'linkedin.com/in/jürgen'],
    ['a conversation id', '2-Zq7Kestrel=='],
    ['a message id', plannedStrings().find((text) => /^export:\w{32}$/.test(text))!],
    ['a shortened message id', plannedStrings().find((text) => /^export:\w{8}$/.test(text))!],
    ['text', 'pelican'],
    ['text after conversion', 'ginger'],
    ['a title', 'the Bramble chat'],
    ['an attachment address', 'dms/Heliotrope'],
    ['the text of a draft', 'Thistle'],
    ['a folder inside the export', 'Marigold Tillinghast/messages.csv'],
    ['another file', 'Periwinkle'],
  ])('include %s', (_name, shown) => {
    expect(wordsIn(shown, PRIVATE)).not.toEqual([])
  })
})

describe('an import shows nothing private, stays offline and leaves its input as it was', () => {
  it('when it stores, when all is present, and when it renames a chat', async () => {
    const guessed = await importRun([folder(OWNER_UNKNOWN, 'Fenwick Verbena')])
    expect(guessed).toMatchObject({ status: 0, printed: expect.stringMatching(/ 2 messages added(.|\n)*not recognised/) })
    expect(chatNames()).toEqual(['Jürgen Quillfeather, Odalys Fenwick'])

    const stored = await importRun([zip(EXPORT)])
    expect(stored).toMatchObject({ status: 0, printed: expect.stringContaining(' 3 messages added, 2 already present') })
    expect(chatNames()).toEqual(['Jürgen Quillfeather', 'Bramble committee'])

    const again = await importRun([folder(EXPORT), '--me', ODALYS])
    expect(again).toMatchObject({ status: 0, printed: expect.stringContaining(' 0 messages added, 5 already present') })
  })

  it('when a text and a chat cannot be indexed, on errors that hold a path and the text', async () => {
    createIndex()
    const error = new Error(`Load model from ${dir}/Fenwick/model.onnx failed: Pelican breakfast`)
    vi.mocked(embed).mockRejectedValueOnce(error)
    vi.mocked(embedOne).mockRejectedValueOnce(error)
    const { status, printed } = await importRun([folder(EXPORT)])
    expect(status).toBe(0)
    expect(printed).toMatch(/^Done: .* 5 messages added(.|\n)*Semantic search does not find all/)
    expect(printed).not.toContain('model.onnx')
  })

  const narrow = messagesCsv([GREETING], { columns: ['from', 'to', 'title', 'content'] })
  it.each<[string, RegExp, () => readonly string[]]>([
    ['no input', /^Give the export/, () => []],
    ['two inputs', /^Give only one/, () => [folder(EXPORT), zip(EXPORT)]],
    ['an unknown option with a value', /^Unknown option: --name\n/, () => [folder(EXPORT), '--name=Quillfeather']],
    ['an option without a value', /^--me needs/, () => [folder(EXPORT), '--me']],
    ['an invalid account name', /^--account takes/, () => [folder(EXPORT), '--account', 'Odalys Fenwick']],
    ['a missing input', /does not exist/, () => [path.join(input, 'Quillfeather.zip')]],
    ['an input that is not a zip', /cannot be opened as/, () => [file('Fenwick.zip', 'Pelican breakfast')]],
    ['no messages.csv', /^No messages\.csv/, () => [zip(OTHER_FILES)]],
    ['missing columns', /^Missing columns in messages\.csv: CONVERSATION ID, DATE\./, () => [folder({ 'messages.csv': narrow })]],
    ['missing columns in one of two files', /\(file 2 of 2\)/, () => [zip({ ...EXPORT, 'Zinnia/messages.csv': narrow })]],
    ['a file cut inside a text', /is damaged/, () => [folder({ ...EXPORT, 'messages.csv': cutAfter('Cinnamon')(MESSAGES) })]],
    ['a zip with changed bytes', /is damaged/, () => [
      zip(EXPORT, { alter: { 'Marigold Tillinghast/messages.csv': replaceText('Pelican', 'Penguin') } })]],
    ['an owner address of nobody', /address given with --me/, () => [
      folder(EXPORT), '--me', 'https://www.linkedin.com/in/nightjar-nobody']],
  ])('when it fails before storing: %s', async (_name, reason, argv) => {
    expect(await importRun(argv())).toEqual({ status: 1, printed: expect.stringMatching(reason) })
    expect(fs.existsSync(path.join(dir, 'data'))).toBe(false)
  })

  it('when the archive cannot be opened', async () => {
    fs.mkdirSync(path.join(dir, 'data'))
    fs.writeFileSync(LAUNCH_ENV['KHIPU_DB_PATH']!, 'Pelican breakfast. '.repeat(100))
    expect(await importRun([folder(EXPORT)]))
      .toEqual({ status: 1, printed: 'The archive cannot be opened (error code: SQLITE_NOTADB). Nothing was imported.' })
  })

  it('when storing fails part way, on an error that holds the text of the message', async () => {
    initDb(LAUNCH_ENV['KHIPU_DB_PATH']!)
      .exec("CREATE TRIGGER failing BEFORE INSERT ON messages WHEN NEW.text = 'Juniper' BEGIN SELECT RAISE(ABORT, 'Juniper'); END")
    expect(await importRun([folder(EXPORT)]))
      .toEqual({ status: 1, printed: expect.stringMatching(/^Import stopped \(error code: SQLITE_CONSTRAINT_TRIGGER\)/) })
  })

  it('when indexing is stopped', async () => {
    createIndex()
    vi.mocked(embed).mockRejectedValueOnce(new EmbeddingsClosedError())
    expect(await importRun([folder(EXPORT)])).toEqual({ status: 1, printed: expect.stringMatching(/^Import stopped/) })
  })

  // Wired here as at the end of cli.ts. That wiring itself is tested with the real command, in linkedin-export-cli.test.ts.
  it('when an error occurs that nobody expected', async () => {
    vi.mocked(buildPlan).mockImplementationOnce(() => { throw new Error('Pelican breakfast of Jürgen Quillfeather') })
    const command = (argv: readonly string[]): Promise<number> =>
      runCli(() => main(argv), { formatError: unexpectedText, release: async () => {}, end: () => {} })
    expect(await importRun([folder(EXPORT)], command))
      .toEqual({ status: 1, printed: expect.stringMatching(/^The import failed on an unexpected error/) })
  })
})

describe('the archive after an import', () => {
  /** Every table with rows, the internal ones of the search and vector tables included, with all its values as text. */
  function contents(): Map<string, string> {
    const tables = getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]
    const dumped = tables.map((table): [string, unknown[][]] =>
      [table, getDb().prepare(`SELECT * FROM "${table}"`).raw().all() as unknown[][]])
    return new Map(dumped.filter(([, rows]) => rows.length > 0).map(([table, rows]) => [table, rows.flat().map(String).join('\n')]))
  }

  it('holds conversations and their messages, and nothing else of the export', async () => {
    createIndex()
    const empty = contents()
    expect(await importRun([folder(EXPORT)])).toMatchObject({ status: 0 })
    const filled = contents()

    const everything = [...filled.values()].join('\n')
    // The same search finds what is stored.
    const stored = privateWords('Jürgen Quillfeather', 'Pelican breakfast', 'Juniper', 'Bramble committee', '2-Zq7Kestrel==')
    expect(wordsIn(everything, stored)).toEqual(stored)

    const unwanted = privateWords(
      ...[WITH_FILE, ONLY_FILE].map(({ attachments }) => attachments!),
      ...NOT_MESSAGES.map(({ content }) => content!), BAD_DATE.date!, HEADLINE,
      ...Object.entries(OTHER_FILES).flat().map(String), ...Object.keys(EXPORT),
    )
    expect(wordsIn(everything, unwanted)).toEqual([])

    const internal = /^(sqlite_|messages_fts_|vec_(chats|messages)_)/
    expect([...filled.keys()].filter((table) => !internal.test(table) && filled.get(table) !== empty.get(table)).sort())
      .toEqual(['chats', 'message_events', 'messages', 'messages_fts', 'vec_chats', 'vec_messages'])
  })
})

describe('the source files of the importer', () => {
  const SRC = path.join(ROOT, 'src')
  const HOME = path.join(SRC, 'platforms', 'linkedin')
  const DATABASE = [path.join(SRC, 'db.ts'), 'better-sqlite3-multiple-ciphers']
  /** The allowed dependencies of the design: a new one belongs there first. */
  const ALLOWED = new Set([
    ...['db', 'embeddings', 'index-embeddings', 'vec-db', 'db-path', 'cli-exit', 'export-source'].map((name) => path.join(SRC, `${name}.ts`)),
    'csv-parse/sync', 'entities', 'dotenv/config', 'node:fs', 'node:crypto',
  ])
  const NETWORK_MODULE = /^(node:)?(https?|http2|net|tls|dgram|dns|undici|axios|got|ws|node-fetch|cross-fetch)(\/|$)/
  const NETWORK_NAMES = new Set(['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'getBuiltinModule'])

  const FILES = fs.readdirSync(HOME, { recursive: true }).map(String)
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name)).map((name) => path.join(HOME, name))
  /** Every file decides, also a new one, except the two that are there to use the archive. */
  const DECIDING = FILES.filter((name) => !['store.ts', 'cli.ts'].includes(path.basename(name)))
  const shown = (file: string): string => path.relative(SRC, file)

  interface Uses { readonly imports: readonly string[]; readonly network: readonly string[] }

  /** Reads the syntax, so a comment or a message text never counts. An import of our own files gives their path. */
  function usesOf(file: string, code: string): Uses {
    const imports: string[] = []
    const network: string[] = []
    const add = (node: ts.Node | undefined): void => {
      if (node === undefined || !ts.isStringLiteralLike(node)) { imports.push('a computed name'); return }
      if (!node.text.startsWith('.')) { imports.push(node.text); return }
      const target = path.resolve(path.dirname(file), node.text)
      imports.push([target, `${target}.ts`, path.join(target, 'index.ts')].find((name) => /\.ts$/.test(name) && fs.existsSync(name)) ?? target)
    }
    const visit = (node: ts.Node): void => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) add(node.moduleSpecifier)
      else if (ts.isExternalModuleReference(node)) add(node.expression)
      else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined)
      else if (ts.isCallExpression(node) && ['import', 'require'].includes(node.expression.getText())) add(node.arguments[0])
      else if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && NETWORK_NAMES.has(node.text)) network.push(node.text)
      ts.forEachChild(node, visit)
    }
    visit(ts.createSourceFile(file, code, ts.ScriptTarget.ES2022, true))
    return { imports, network: [...network, ...imports.filter((name) => NETWORK_MODULE.test(name))] }
  }

  /** What is left when the types are removed, as when the command runs. */
  const atRunTime = (file: string): Uses => usesOf(file, ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText)

  /** The files and all they load, directly or not. Packages are named, not followed. */
  function loadedBy(files: readonly string[]): Map<string, Uses> {
    const loaded = new Map<string, Uses>()
    const load = (name: string): void => {
      if (loaded.has(name)) return
      const uses = path.isAbsolute(name) ? atRunTime(name) : { imports: [], network: [] }
      loaded.set(name, uses)
      uses.imports.forEach(load)
    }
    files.forEach(load)
    return loaded
  }

  it('import only their own folder and the allowed dependencies, types included', () => {
    expect(FILES.map((name) => path.basename(name))).toEqual(expect.arrayContaining(['cli.ts', 'plan.ts', 'store.ts']))
    const refused = FILES.flatMap((name) => usesOf(name, fs.readFileSync(name, 'utf8')).imports
      .filter((target) => !ALLOWED.has(target) && !FILES.includes(target))
      .map((target) => `${shown(name)}: ${path.isAbsolute(target) ? shown(target) : target}`))
    expect(refused).toEqual([])
  })

  it('load no network client and no account registry, not even through another file', () => {
    const loaded = loadedBy(FILES)
    expect([...loaded].flatMap(([name, { network }]) => network.map((used) => `${shown(name)}: ${used}`))).toEqual([])
    expect([...loaded.keys()].filter((name) => path.basename(name) === 'account-registry.ts')).toEqual([])
  })

  it('load the database only to store: no deciding module does, not even through another file', () => {
    const reaches = (name: string): boolean => DATABASE.some((target) => loadedBy([name]).has(target))
    expect(DECIDING.filter(reaches).map(shown)).toEqual([])
    // The same search finds it where it belongs.
    expect(FILES.filter(reaches).map((name) => path.basename(name)).sort()).toEqual(['cli.ts', 'store.ts'])
  })
})

// Whether the invented data looks like a real person's is for a reader to judge; this keeps out the files themselves.
it('no export file is kept among the tests: each one is built in code', () => {
  const kept = fs.readdirSync(__dirname, { recursive: true }).map(String).filter((name) => /\.(csv|zip)$/i.test(name))
  expect(kept).toEqual([])
})
