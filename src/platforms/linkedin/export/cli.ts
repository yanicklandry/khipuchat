// `khipu import linkedin-export`: its arguments, usage and summary.
// No text made here repeats a path, an address or a name the user typed.
import type { PlanCounts } from './plan-messages'
import type { StoreResult } from './store'

export const USAGE = `Usage: khipu import linkedin-export <folder-or-zip> [--account <name>] [--me <address>]

Imports your LinkedIn messages from LinkedIn's own data export, a zip file or
its unpacked folder. Contacts no LinkedIn server. Re-running never duplicates.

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
  if (!ownerKnown && result.added + result.present > 0) {
    lines.push('Your profile was not recognised, so this import marked no message as sent by you. ' +
      'Run it again with your profile address: --me https://www.linkedin.com/in/... (nothing is duplicated).')
  }
  return lines
}
