// Entry for `khipu import signal-daemon-log`: argument parsing, the summary, exit codes.
// The real ports are wired only in main(); run() takes them injected for tests.
// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../../db-path'
import 'dotenv/config'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { loadRegistry } from '../../../account-registry'
import { runCli } from '../../../cli-exit'
import { initDb } from '../../../db'
import { connectSignalCli, type ConnectResult } from '../cli-client'
import { AS_PRINTED, loadDirectory, type Directory } from './directory'
import { numbersIn, parseLog, planImport, receiversIn, storePlan, totals, type ImportPlan, type ParsedLog, type PlanTotals } from './importer'

export const DEFAULT_LOG = path.join(os.homedir(), 'Library', 'Logs', 'signal-cli', 'daemon.log')

export const USAGE = `Usage: khipu import signal-daemon-log [<file>] [--dry-run] [--account <name>]

Recovers Signal messages from the log of a signal-cli daemon: received messages,
your own messages sent from other devices, groups, and the images still in
signal-cli's attachments folder. The log is only read. Re-running never duplicates.

The signal-cli daemon must be running: the log names people by phone number, and
only signal-cli knows the Signal id the archive uses. It is asked for its contacts
and groups, nothing else. No message is taken from it or sent.

Options:
  <file>             The log (default: ~/Library/Logs/signal-cli/daemon.log)
  --dry-run          Print the counts and write nothing; also works without the daemon
  --account <name>   Store under this Signal account (default: "default")
  -h, --help         Show this help`

export interface CliArgs { file: string | null; account: string; dryRun: boolean; help: boolean }

const ACCOUNT_RE = /^[A-Za-z0-9._-]{1,64}$/

export function parseArgs(argv: readonly string[]): CliArgs | { error: string } {
  const args: CliArgs = { file: null, account: 'default', dryRun: false, help: false }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!
    if (raw === '-h' || raw === '--help') args.help = true
    else if (raw === '--dry-run') args.dryRun = true
    else if (raw === '--account' || raw.startsWith('--account=')) {
      const value = raw === '--account' ? argv[++i] : raw.slice('--account='.length)
      if (!value || value.startsWith('--')) return { error: '--account needs a value' }
      if (!ACCOUNT_RE.test(value)) return { error: '--account takes letters, digits, ".", "_" or "-"' }
      args.account = value
    } else if (raw.startsWith('-')) return { error: `Unknown option: ${raw}` }
    else if (args.file !== null) return { error: 'Give one log file.' }
    else args.file = raw
  }
  return args
}

const day = (seconds: number | null): string => (seconds === null ? 'none' : new Date(seconds * 1000).toISOString().slice(0, 10))

/** Counts only: never a name, a number, an id or text. */
export function reportLines(log: ParsedLog, plan: ImportPlan, t: PlanTotals): string[] {
  const lines = [
    `Log: ${log.entries} entries, ${log.messages.length} with message data, ${log.other} receipts and notices, ${log.edits} edits (not kept), ` +
      `${log.undecryptable} that signal-cli could not decrypt.`,
    `Messages: ${t.messages} in ${t.chats} chats (${t.messages - t.sent} received, ${t.sent} sent by you), ${t.images} images, ` +
      `from ${day(t.first)} to ${day(t.last)}.`,
    `Not messages: ${plan.noContent} reactions, deletions and other data without text or attachment. Repeated in the log: ${t.repeated}.`,
    `Unreadable entries: ${log.unreadable}.`,
  ]
  if (plan.noChat > 0) lines.push(`Skipped: ${plan.noChat} messages whose sender or destination the log does not name.`)
  if (plan.unresolved > 0) lines.push(`Skipped: ${plan.unresolved} messages with a phone number that signal-cli does not know.`)
  return lines
}

export interface CliIo {
  out(line: string): void
  err(line: string): void
  readLog(file: string): string
  /** Account names from khipu.config.json or the environment; empty when none is set up. */
  listAccounts(): readonly string[]
  connect(account: string): Promise<ConnectResult>
  openArchive(): void
}

async function readDirectory(io: CliIo, account: string, numbers: ReadonlySet<string>): Promise<Directory | { error: string }> {
  const conn = await io.connect(account)
  if (!conn.ok) return { error: conn.message }
  try {
    return await loadDirectory(conn.client, numbers)
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  } finally {
    conn.client.close()
  }
}

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const args = parseArgs(argv)
  if ('error' in args) { io.err(`${args.error}\n\n${USAGE}`); return 1 }
  if (args.help) { io.out(USAGE); return 0 }
  const accounts = io.listAccounts()
  if (accounts.length > 0 && !accounts.includes(args.account)) {
    io.err(`Signal account "${args.account}" is not configured. Choose one of: ${accounts.join(', ')}.`)
    return 1
  }
  const file = args.file ?? DEFAULT_LOG
  let text: string
  try {
    text = io.readLog(file)
  } catch (err) {
    io.err(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  const log = parseLog(text)
  const numbers = numbersIn(log)
  let directory: Directory = AS_PRINTED
  if (numbers.size > 0) {
    const read = await readDirectory(io, args.account, numbers)
    if (!('error' in read)) directory = read
    else if (args.dryRun) {
      io.out(`The signal-cli daemon did not answer, so ${numbers.size} phone numbers are counted as they are. The import itself needs the daemon.`)
    } else {
      io.err(`Nothing was imported: the log names people by phone number, and only the signal-cli daemon knows their Signal ids. ${read.error}`)
      return 1
    }
  }
  if (receiversIn(log, directory).size > 1) {
    io.err('Nothing was imported: this log holds messages of more than one Signal account.')
    return 1
  }

  const plan = planImport(log, directory)
  for (const l of reportLines(log, plan, totals(plan))) io.out(l)
  if (args.dryRun) { io.out('Dry run: nothing was written.'); return 0 }

  try {
    io.openArchive()
    const s = await storePlan(plan, args.account, directory)
    io.out(`Done: ${s.added} messages added, ${s.present} already present.`)
    io.out(`Images: ${s.images.stored} stored, ${s.images.missing} no longer on disk, ${s.images.failed} failed.`)
    return 0
  } catch (err) {
    io.err(`Import stopped: ${err instanceof Error ? err.message : String(err)}. Re-run it; nothing is duplicated.`)
    return 1
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  // Loaded lazily so --help and argument errors work even with a broken khipu.config.json.
  const registry = () => loadRegistry()
  return run(argv, {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    readLog: (file) => fs.readFileSync(file, 'utf8'),
    listAccounts: () => registry().listAccounts('signal'),
    connect: (account) => {
      const own = registry().listAccounts('signal').includes(account)
        ? registry().credentialsFor('signal', account).fields['SIGNAL_CLI_SOCKET']
        : undefined
      const socketPath = own || process.env['SIGNAL_CLI_SOCKET']
      return connectSignalCli(socketPath ? { socketPath } : {})
    },
    openArchive: () => { initDb(resolveDbPathOrExit({ env: LAUNCH_ENV })) },
  })
}

if (require.main === module) {
  void runCli(() => main(process.argv.slice(2)))
}
