// Entry for `khipu import facebook-export`: argument parsing, the summary, exit codes.
// The real ports are wired only in main(); run() takes them injected for tests.
// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../../db-path'
import 'dotenv/config'
import fs from 'fs'
import { initDb } from '../../../db'
import { importExport, type ImportOptions, type ImportSummary } from './importer'
import { openExport, type ExportSource } from '../../../export-source'
import { readContacts, stateDirFor } from '../direct/paths'
import { loadRegistry } from '../../../account-registry'

export const USAGE = `Usage: khipu import facebook-export <folder-or-zip> [<more zips>...] [--account <name>] [--me "<your name>"]

Imports Messenger history from Facebook's own exports. Contacts no Facebook server.
Accepts the "Download Your Information" export in JSON format (a folder, or one
or more zip files: pass every part of a split export) and the Messenger
end-to-end encrypted chats export (secure storage). Re-running never duplicates.

Request the export at https://accountscenter.facebook.com/info_and_permissions
(Download your information, Messages, Format JSON, Date range All time).

Options:
  --account <name>   Store under this Facebook account (default: "default")
  --me "<name>"      Your name as shown in the export, to mark the messages you sent.
                     Usually found automatically from the export itself.
  -h, --help         Show this help`

export interface ExportCliArgs { paths: string[]; account: string; me: string | null; help: boolean }

const ACCOUNT_RE = /^[A-Za-z0-9._-]{1,64}$/

export function parseExportArgs(argv: readonly string[]): ExportCliArgs | { error: string } {
  const args: ExportCliArgs = { paths: [], account: 'default', me: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!
    if (raw === '-h' || raw === '--help') { args.help = true; continue }
    if (!raw.startsWith('--')) { args.paths.push(raw); continue }
    const eq = raw.indexOf('=')
    const flag = eq >= 0 ? raw.slice(0, eq) : raw
    if (flag !== '--account' && flag !== '--me') return { error: `Unknown option: ${raw}` }
    const value = eq >= 0 ? raw.slice(eq + 1) : argv[++i]
    if (value === undefined || value === '' || value.startsWith('--')) return { error: `${flag} needs a value` }
    if (flag === '--account') {
      if (!ACCOUNT_RE.test(value)) return { error: '--account takes letters, digits, ".", "_" or "-"' }
      args.account = value
    } else {
      args.me = value
    }
  }
  if (!args.help && args.paths.length === 0) return { error: 'Give the export folder or zip file.' }
  return args
}

export function summaryLines(s: ImportSummary): string[] {
  const lines = [
    `Done: ${s.conversations} conversations, ${s.messagesAdded} messages added, ${s.messagesPresent} already present.`,
    `Photos: ${s.photosStored} stored, ${s.photosMissing} not in the export, ${s.photosFailed} failed. Files skipped: ${s.skippedFiles}.`,
  ]
  if (s.alreadyLive > 0) lines.push(`${s.alreadyLive} messages were already stored by live capture and were not added again.`)
  if (s.ownerSource !== 'none' && s.ownerMessages === 0 && s.messagesAdded + s.messagesPresent > 0) {
    lines.push('No message matched your name, so none is marked as sent by you. Re-run with --me "<your name as shown in the export>" (nothing is duplicated).')
  }
  if (s.ownerSource === 'none') {
    lines.push('Could not tell which participant is you, so no message is marked as sent by you. Re-run with --me "<your name as shown in the export>" (nothing is duplicated).')
  }
  if (s.conversations === 0) {
    lines.push('No conversation was found. Check that the export is in JSON format and includes Messages.')
  }
  return lines
}

export interface ExportCliIo {
  out(line: string): void
  err(line: string): void
  exists(p: string): boolean
  openArchive(): void
  open(paths: readonly string[]): Promise<ExportSource>
  importExport(source: ExportSource, opts: ImportOptions): Promise<ImportSummary>
}

export async function run(argv: readonly string[], io: ExportCliIo): Promise<number> {
  const args = parseExportArgs(argv)
  if ('error' in args) { io.err(`${args.error}\n\n${USAGE}`); return 1 }
  if (args.help) { io.out(USAGE); return 0 }
  const missing = args.paths.filter((p) => !io.exists(p))
  if (missing.length > 0) { io.err(`Not found: ${missing.join(', ')}`); return 1 }

  let source: ExportSource
  try {
    source = await io.open(args.paths)
  } catch (err) {
    io.err(`Could not open the export: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }
  io.openArchive()
  io.out(`Importing Facebook export into account "${args.account}"...`)
  try {
    const summary = await io.importExport(source, { account: args.account, me: args.me, log: (l) => io.out(l) })
    for (const l of summaryLines(summary)) io.out(l)
    return 0
  } catch (err) {
    io.err(`Import stopped: ${err instanceof Error ? err.message : String(err)}. Re-run to continue; nothing is duplicated.`)
    return 1
  }
}

/** Contact names live capture knows for the account; none when it never ran. */
function contactNames(account: string): string[] {
  let fields: Readonly<Record<string, string>> = {}
  try {
    const registry = loadRegistry()
    if (registry.listAccounts('facebook').includes(account)) fields = registry.credentialsFor('facebook', account).fields
  } catch {
    // An import needs no account set up: use the default folder.
  }
  return [...readContacts(stateDirFor(account, fields)).values()]
}

export async function main(argv: readonly string[]): Promise<number> {
  return run(argv, {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    exists: (p) => fs.existsSync(p),
    openArchive: () => { initDb(resolveDbPathOrExit({ env: LAUNCH_ENV })) },
    open: openExport,
    importExport: (source, opts) => importExport(source, { ...opts, contactNames: contactNames(opts.account) }),
  })
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
