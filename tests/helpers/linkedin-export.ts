// Synthetic LinkedIn exports for tests. Invented data only: never a real export.
import fs from 'node:fs'
import path from 'node:path'
import { damage } from './zip-writer'

export { writeZip, type ZipOptions } from './zip-writer'

/** Column keys with their headers, in the order of a current export. */
const MESSAGE_HEADERS = {
  conversationId: 'CONVERSATION ID',
  title: 'CONVERSATION TITLE',
  from: 'FROM',
  senderProfile: 'SENDER PROFILE URL',
  to: 'TO',
  recipientProfiles: 'RECIPIENT PROFILE URLS',
  date: 'DATE',
  subject: 'SUBJECT',
  content: 'CONTENT',
  folder: 'FOLDER',
  attachments: 'ATTACHMENTS',
  draft: 'IS MESSAGE DRAFT',
}
export type MessageKey = keyof typeof MESSAGE_HEADERS
export const MESSAGE_COLUMNS = Object.keys(MESSAGE_HEADERS) as readonly MessageKey[]

const MESSAGE_DEFAULTS: Readonly<Record<MessageKey, string>> = {
  conversationId: 'conversation-1',
  title: '',
  from: 'Jane Example',
  senderProfile: 'https://www.linkedin.com/in/jane-example',
  to: 'Sam Sample',
  recipientProfiles: 'https://www.linkedin.com/in/sam-sample',
  date: '2024-01-02 03:04:05 UTC',
  subject: '',
  content: 'Hello',
  folder: 'INBOX',
  attachments: '',
  draft: 'No',
}

const PROFILE_HEADERS = { firstName: 'First Name', lastName: 'Last Name', headline: 'Headline' }
export type ProfileKey = keyof typeof PROFILE_HEADERS
const PROFILE_DEFAULTS: Readonly<Record<ProfileKey, string>> = {
  firstName: 'Sam', lastName: 'Sample', headline: 'Tester of samples',
}

/** Rows as plain values by column key. */
export type CsvRows<K extends string> = ReadonlyArray<Readonly<Partial<Record<K, string>>>>

export interface CsvOptions<K extends string> {
  /** The columns to write, in this order. Default: all, in the order of a current export. */
  readonly columns?: readonly K[]
  /** Other header names. */
  readonly headers?: Readonly<Partial<Record<K, string>>>
  /** Lines above the header, written as they are. */
  readonly preamble?: readonly string[]
  /** End of each line. Line breaks inside a cell stay as they are. */
  readonly eol?: '\n' | '\r\n'
}

const quoted = (cell: string): string => (/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell)

function csv<K extends string>(
  headers: Readonly<Record<K, string>>,
  defaults: Readonly<Record<K, string>>,
  rows: CsvRows<K>,
  options: CsvOptions<K>,
): string {
  const { columns = Object.keys(headers) as K[], preamble = [], eol = '\n' } = options
  const line = (cell: (key: K) => string): string => columns.map((key) => quoted(cell(key))).join(',')
  const lines = [
    ...preamble,
    line((key) => options.headers?.[key] ?? headers[key]),
    ...rows.map((row) => line((key) => row[key] ?? defaults[key])),
  ]
  return lines.map((text) => text + eol).join('')
}

/** A `messages.csv`. A cell left out of a row gets a plain valid value: Jane Example writes to Sam Sample. */
export function messagesCsv(rows: CsvRows<MessageKey>, options: CsvOptions<MessageKey> = {}): string {
  return csv(MESSAGE_HEADERS, MESSAGE_DEFAULTS, rows, options)
}

/** A `Profile.csv`. By default the member is Sam Sample. */
export function profileCsv(rows: CsvRows<ProfileKey>, options: CsvOptions<ProfileKey> = {}): string {
  return csv(PROFILE_HEADERS, PROFILE_DEFAULTS, rows, options)
}

/** Contents by `/`-separated path: any depth, any number of message files. */
export type ExportFiles = Readonly<Record<string, Buffer | string>>

/** Write the files below `root`, which is created. */
export function writeFolder(root: string, files: ExportFiles): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content)
  }
}

function find(data: Buffer, text: string): number {
  const at = data.indexOf(text)
  if (at < 0) throw new Error('no such text to damage')
  return at
}

/**
 * Damage: the content up to and including the first `text`, without the rest.
 * Use the result as a file's content, or the function in `ZipOptions.alter`.
 */
export function cutAfter(text: string): (intact: Buffer | string) => Buffer {
  return (intact) => damage(intact, (data) => data.subarray(0, find(data, text) + Buffer.byteLength(text)))
}

/** Damage: the first `from` becomes `to`. Used like `cutAfter`. */
export function replaceText(from: string, to: string): (intact: Buffer | string) => Buffer {
  return (intact) => damage(intact, (data) => {
    const at = find(data, from)
    return Buffer.concat([data.subarray(0, at), Buffer.from(to), data.subarray(at + Buffer.byteLength(from))])
  })
}
