// Stays above dotenv: LAUNCH_ENV must be captured before the project .env is loaded.
import { LAUNCH_ENV, PROJECT_ROOT, resolveDbPathOrExit } from '../db-path'
import * as dotenv from 'dotenv'
import * as path from 'node:path'
import * as readline from 'node:readline/promises'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../db'
import { agentLogPath, agentStatus, installAgent, uninstallAgent, type AgentDeps, type AgentResult } from './launch-agent'
import { handleGetPresence, isPresenceError } from './query'
import { describeReporterError, runLaptopReport, type ReporterDeps } from './reporter'
import { forgetAll } from './store'
import { formatAge } from './views'
import type { CoarseDevice, DevicePresence, PresenceView } from './types'

// `khipu presence`: status, report, install-agent, uninstall-agent, forget.

export const PRESENCE_USAGE = `Usage: khipu presence [status] [--json] [--precise]
       khipu presence report [--corelocation <path>]
       khipu presence install-agent
       khipu presence uninstall-agent
       khipu presence forget [--yes]

  status            Where the phone and laptop are: together or apart, place, local time,
                    and how fresh each device's last fix is (the default). Coarse by default.
    --json          Print the same structure the get_presence tool returns
    --precise       Include coordinates and accuracy (operator output only)
  report            Send one laptop location fix to the server (macOS, needs CoreLocationCLI,
                    KHIPU_PRESENCE_URL and KHIPU_PRESENCE_TOKEN)
  install-agent     Install the macOS agent that reports the laptop every 5 minutes and on wake
  uninstall-agent   Stop and remove that agent
  forget            Delete every stored location fix (asks first; --yes to skip the question)

See docs/PRESENCE.md.`

export interface PresenceCliDeps {
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  readonly env?: NodeJS.ProcessEnv
  readonly openDb?: () => Database.Database
  readonly now?: () => Date
  readonly platform?: NodeJS.Platform
  readonly isTTY?: boolean
  readonly ask?: (question: string) => Promise<string>
  readonly reporter?: ReporterDeps
  readonly agent?: AgentDeps
  readonly report?: typeof runLaptopReport
  readonly install?: typeof installAgent
  readonly uninstall?: typeof uninstallAgent
  readonly status?: typeof agentStatus
}

function togetherText(view: PresenceView): string {
  if (view.together === true) return 'together'
  if (view.together === false) return 'apart'
  return `unknown (${view.unknown_reasons.join(', ')})`
}

function deviceLine(name: string, d: CoarseDevice | DevicePresence | null): string {
  if (d === null) return `${name}: no fix`
  const state = d.stale ? 'stale' : 'fresh'
  const place = d.place === null ? '' : `, at ${d.place}`
  const coords = 'lat' in d ? `, ${d.lat}, ${d.lon}${d.accuracy_m === null ? '' : ` (+/- ${Math.round(d.accuracy_m)} m)`}` : ''
  return `${name}: last fix ${formatAge(d.age_s)} ago (${state})${place}${coords}`
}

export function formatStatus(view: PresenceView): string[] {
  return [
    `Together: ${togetherText(view)}`,
    `Distance: ${view.distance_m === null ? 'unknown' : `${view.distance_m} m`}`,
    `Place: ${view.place ?? 'no known place'}`,
    `Local time: ${view.local_time.display} (${view.local_time.timezone}, from ${view.local_time.source})`,
    deviceLine('Phone', view.phone),
    deviceLine('Laptop', view.laptop),
    ...(view.note ? [`Note: ${view.note}`] : []),
  ]
}

function agentLine(action: AgentResult): string {
  if (!action.ok) return action.message
  switch (action.action) {
    case 'installed':
      return 'Laptop agent installed.'
    case 'replaced':
      return 'Laptop agent replaced and restarted.'
    case 'removed':
      return 'Laptop agent stopped and removed.'
    case 'absent':
      return 'No laptop agent was installed.'
  }
}

async function askOnTerminal(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await rl.question(question)
  } finally {
    rl.close()
  }
}

/** Returns the exit code. */
export async function runPresenceCli(argv: readonly string[], deps: PresenceCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`))
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`))
  const env = deps.env ?? process.env
  const openDb = deps.openDb ?? (() => initDb(resolveDbPathOrExit({ env: LAUNCH_ENV })))
  const [first, ...rest] = argv
  const command = first === undefined || first.startsWith('--') ? 'status' : first
  const flags = first === undefined || first.startsWith('--') ? argv : rest
  const unknown = (allowed: readonly string[]): string | undefined => flags.find((f) => !allowed.includes(f))

  if (command === 'status') {
    const bad = unknown(['--json', '--precise'])
    if (bad !== undefined) return usageError(err, `Unknown option: ${bad}`)
    const result = handleGetPresence(
      { surface: 'operator', precision: flags.includes('--precise') ? 'precise' : 'coarse' },
      { db: openDb(), now: deps.now, env },
    )
    if (isPresenceError(result)) {
      if (flags.includes('--json')) out(JSON.stringify(result, null, 2))
      else err(`Invalid presence settings:\n${result.problems.map((p) => `  - ${p}`).join('\n')}`)
      return 1
    }
    if (flags.includes('--json')) {
      out(JSON.stringify(result, null, 2))
      return 0
    }
    for (const line of formatStatus(result)) out(line)
    if ((deps.platform ?? process.platform) === 'darwin') {
      const status = (deps.status ?? agentStatus)(deps.agent)
      out(`Laptop agent: ${status.installed ? `installed (log: ${agentLogPath(deps.agent?.home)})` : 'not installed'}`)
    }
    return 0
  }

  if (command === 'report') {
    let coreLocationBin: string | undefined
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--corelocation' && flags[i + 1] !== undefined) coreLocationBin = flags[++i]
      else return usageError(err, `Unknown option: ${flags[i]}`)
    }
    const outcome = await (deps.report ?? runLaptopReport)({ ...deps.reporter, env, coreLocationBin })
    if (!outcome.ok) {
      err(describeReporterError(outcome.error))
      return outcome.error.kind === 'config' || outcome.error.kind === 'insecure-url' ? 2 : 1
    }
    const when = new Date(outcome.at * 1000).toISOString()
    out(outcome.recorded ? `report recorded at=${when}` : `report already stored at=${when}`)
    return 0
  }

  if (command === 'install-agent' || command === 'uninstall-agent') {
    const bad = unknown([])
    if (bad !== undefined) return usageError(err, `Unknown option: ${bad}`)
    const agentDeps: AgentDeps = { ...deps.agent, env, platform: deps.platform ?? deps.agent?.platform }
    const result =
      command === 'install-agent'
        ? await (deps.install ?? installAgent)(agentDeps)
        : (deps.uninstall ?? uninstallAgent)(agentDeps)
    if (!result.ok) {
      err(result.message)
      return 1
    }
    out(agentLine(result))
    if (command === 'install-agent') out(`Log: ${agentLogPath(deps.agent?.home)}`)
    return 0
  }

  if (command === 'forget') {
    const bad = unknown(['--yes'])
    if (bad !== undefined) return usageError(err, `Unknown option: ${bad}`)
    if (!flags.includes('--yes')) {
      const tty = deps.isTTY ?? (process.stdin.isTTY === true && process.stdout.isTTY === true)
      if (!tty) {
        err('Refusing to delete location data without confirmation: run "khipu presence forget --yes".')
        return 1
      }
      const answer = await (deps.ask ?? askOnTerminal)('Delete every stored location fix? Type "yes" to confirm: ')
      if (answer.trim().toLowerCase() !== 'yes') {
        out('Nothing deleted.')
        return 1
      }
    }
    const deleted = forgetAll(openDb())
    out(`Deleted ${deleted} location fix${deleted === 1 ? '' : 'es'}.`)
    return 0
  }

  return usageError(err, `Unknown presence command: ${command}`)
}

function usageError(err: (line: string) => void, message: string): number {
  err(`${message}\n\n${PRESENCE_USAGE}`)
  return 1
}

if (require.main === module) {
  dotenv.config({ path: path.join(PROJECT_ROOT, '.env'), quiet: true })
  void runPresenceCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    },
  )
}
