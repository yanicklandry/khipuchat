// `khipu import linkedin-export`: its arguments, usage and output, and the order of its steps.
// No text made here repeats a path, an address or a name the user typed, or the text of a caught error.
// The real ports are wired only in main(); run() takes them injected for tests.
// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../../db-path'
import 'dotenv/config'
import fs from 'node:fs'
import { runCli } from '../../../cli-exit'
import { initDb } from '../../../db'
import { openExport, type ExportSource } from '../../../export-source'
import { buildPlan, type ImportPlan } from './plan'
import type { PlanCounts } from './plan-messages'
import { readExport, type ReadFailure } from './read-export'
import { storePlan, type StoreResult } from './store'

export const USAGE = `Usage: khipu import linkedin-export <folder-or-zip> [--account <name>] [--me <address>]

Imports your LinkedIn messages from LinkedIn's own data export, a zip file or
its unpacked folder. Contacts no LinkedIn server. Re-running never duplicates.
Import exports of different dates one at a time, oldest first, never in one
folder.

Request the export at https://www.linkedin.com/mypreferences/d/download-my-data
and choose "Download larger data archive": the other choice has no messages.

Options:
  --account <name>   Store under this LinkedIn account (default: "default")
  --me <address>     Your profile address, to mark the messages you sent, in the
                     form https://www.linkedin.com/in/... (www, not a country).
                     Usually found automatically from the export itself.
                     Check it: a wrong address marks messages of someone else as
                     sent by you, and importing again cannot correct that.
  -h, --help         Show this help`

export interface CliArgs { readonly input: string | null; readonly account: string; readonly me: string | null; readonly help: boolean }

const ACCOUNT_RE = /^[A-Za-z0-9._-]{1,64}$/
/** The name of an option without anything joined to it; for a short option, its one letter. */
const OPTION_NAME_RE = /^(?:--[\w-]*|-.?)/u

/** Help wins over every error and every other argument, wherever it stands. A repeated option keeps its last value. */
export function parseArgs(argv: readonly string[]): CliArgs | { readonly error: string } {
  if (argv.some((arg) => arg === '-h' || arg === '--help')) return { input: null, account: 'default', me: null, help: true }

  const inputs: string[] = []
  let account = 'default'
  let me: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!
    const option = OPTION_NAME_RE.exec(raw)?.[0]
    if (option === undefined) { inputs.push(raw); continue }
    if (option !== '--account' && option !== '--me') return { error: `Unknown option: ${option}` }
    const value = raw === option ? separateValue(argv[++i]) : joinedValue(raw.slice(option.length))
    if (value.trim() === '') return { error: `${option} needs a value` }
    if (option === '--me') me = value
    else if (ACCOUNT_RE.test(value)) account = value
    else return { error: '--account takes 1 to 64 letters, digits, ".", "_" or "-"' }
  }

  if (inputs.length > 1) return { error: 'Give only one export folder or zip file. Put a path with spaces in quotes.' }
  const input = inputs[0]
  return input ? { input, account, me, help: false } : { error: 'Give the export folder or zip file.' }
}

/** The argument after an option, or '' when there is none or it is the next option. */
const separateValue = (next: string | undefined): string => (next === undefined || next.startsWith('--') ? '' : next)

/** The value in `--name=value`, or '' when something other than "=" follows the name. */
const joinedValue = (rest: string): string => (rest.startsWith('=') ? rest.slice(1) : '')

/** Counts only: never a name, an address, an id or text. */
export function summaryLines(counts: PlanCounts, result: StoreResult, ownerKnown: boolean): readonly string[] {
  const lines = [
    `Done: ${counts.conversations} conversations read, ${result.added} messages added, ${result.present} already present.`,
    `Left out: ${counts.drafts} drafts, ${counts.badDates} rows with an unreadable date, ${counts.empty} empty rows.`,
  ]
  if (counts.noConversation > 0) lines.push(`Skipped: ${counts.noConversation} rows without a conversation id.`)
  if (!result.indexComplete) {
    lines.push('Semantic search does not find all of these messages yet, because the search index could not be ' +
      'completed. Import again to complete it (nothing is duplicated).')
  }
  if (!ownerKnown && result.added + result.present > 0) {
    lines.push('Your profile was not recognised, so this import marked no message as sent by you. ' +
      'Run it again with your profile address: --me https://www.linkedin.com/in/... (nothing is duplicated).')
  }
  return lines
}

export interface CliIo {
  out(line: string): void
  err(line: string): void
  exists(path: string): boolean
  /** Must verify zip checksums: damaged data can still be a valid table. */
  open(path: string): Promise<ExportSource>
  /** Creates and migrates the archive file, so it is called only when there is something to store. */
  openArchive(): void
  store(plan: ImportPlan, account: string): Promise<StoreResult>
}

/** Returns the exit status. The whole export is read, checked and planned before the archive is opened. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const fail = (line: string): number => { io.err(line); return 1 }

  const args = parseArgs(argv)
  if ('error' in args) return fail(`${args.error}\n\n${USAGE}`)
  if (args.help || args.input === null) { io.out(USAGE); return 0 }
  if (!io.exists(args.input)) return fail('The export folder or zip file does not exist. Check the path.')

  let source: ExportSource
  try {
    source = await io.open(args.input)
  } catch (err) {
    return fail(`The input cannot be opened as a folder or zip file (${errorCode(err)}).`)
  }
  const read = await readExport(source)
  if (!read.ok) return fail(failureText(read.failure))
  const planned = buildPlan(read.files, read.memberName, args.me)
  if (!planned.ok) {
    return fail('No profile in this export has the address given with --me. Nothing was imported. ' +
      'Give it as https://www.linkedin.com/in/...')
  }

  const { plan } = planned
  let result: StoreResult = { added: 0, present: 0, indexComplete: true }
  if (plan.conversations.length > 0) {
    try {
      io.openArchive()
    } catch (err) {
      return fail(`The archive cannot be opened (${errorCode(err)}). Nothing was imported.`)
    }
    try {
      result = await io.store(plan, args.account)
    } catch (err) {
      return fail(`Import stopped (${errorCode(err)}). Run it again to continue: nothing is duplicated.`)
    }
  }
  for (const line of summaryLines(plan.counts, result, plan.owner !== null)) io.out(line)
  return 0
}

function failureText(failure: ReadFailure): string {
  if (failure.kind === 'no-messages-file' && failure.zips) {
    return 'No messages.csv found: this folder holds zip files, which are not opened. Give one of them instead. ' +
      'If it holds no messages, they are in another part of the export.'
  }
  if (failure.kind === 'no-messages-file') {
    return 'No messages.csv found: this file holds no messages. ' +
      'LinkedIn may deliver the export in several parts, and the messages may be in another one.'
  }
  const file = failure.files > 1 ? `messages.csv (file ${failure.file} of ${failure.files})` : 'messages.csv'
  return failure.kind === 'missing-columns'
    ? `Missing columns in ${file}: ${failure.columns.join(', ')}. Nothing was imported.`
    : `${file} is damaged: it cannot be read to its end as a table. Nothing was imported. Download the export again.`
}

/** All that may be shown of a caught error: its text can hold a path or the text of a message. */
function errorCode(err: unknown): string {
  const code = (err as { readonly code?: unknown } | null | undefined)?.code
  return `error code: ${typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'unknown'}`
}

/** For an error that run() does not expect: printed whole, it could show the text of a message. */
export function unexpectedText(err: unknown): string {
  return `The import failed on an unexpected error (${errorCode(err)}). Run it again: nothing is duplicated.`
}

export async function main(argv: readonly string[]): Promise<number> {
  return run(argv, {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    exists: (input) => fs.existsSync(input),
    open: (input) => openExport([input], { verify: true }),
    openArchive: () => { initDb(resolveDbPathOrExit({ env: LAUNCH_ENV })) },
    store: storePlan,
  })
}

if (require.main === module) {
  void runCli(() => main(process.argv.slice(2)), { formatError: unexpectedText })
}
