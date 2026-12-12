// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../db-path'
import 'dotenv/config'
import { initDb } from '../../db'
import { loadRegistry } from '../../account-registry'
import { createSlackClient } from './client'
import { createRateLimiter, systemClock } from './rate-limiter'
import { createSlackTransport } from './transport'
import { collectSlackStatus, renderSlackStatus } from './status'
import type { LoginOptions } from './login/flow'
import { redactSecrets } from './redact'

export const SLACK_USAGE = `Usage: khipu slack <command>

Commands:
  login [--account <name>] [--from-desktop] [--print]
                 Capture and validate Slack session tokens (all signed-in workspaces)
  status [--verbose]
                 Show each Slack workspace's health, tiers and history import progress`

export type SlackCliCommand =
  | { readonly kind: 'login'; readonly options: LoginOptions }
  | { readonly kind: 'status'; readonly verbose: boolean }
  | { readonly kind: 'help' }
  | { readonly kind: 'error'; readonly message: string }

export function parseSlackCliArgs(argv: readonly string[]): SlackCliCommand {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') return { kind: 'help' }
  if (cmd === 'status') {
    const unknown = rest.find((a) => a !== '--verbose' && a !== '-v')
    if (unknown !== undefined) return { kind: 'error', message: `Unknown option for slack status: ${unknown}` }
    return { kind: 'status', verbose: rest.length > 0 }
  }
  if (cmd === 'login') {
    let account: string | null = null
    let fromDesktop = false
    let printOnly = false
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]
      if (a === '--from-desktop') fromDesktop = true
      else if (a === '--print') printOnly = true
      else if (a === '--account') {
        const v = rest[++i]
        if (v === undefined || v.startsWith('--') || v.trim() === '') return { kind: 'error', message: '--account needs an account name' }
        account = v
      } else return { kind: 'error', message: `Unknown option for slack login: ${a}` }
    }
    return { kind: 'login', options: { account, fromDesktop, printOnly, envPath: '.env', configPath: 'khipu.config.json' } }
  }
  return { kind: 'error', message: `Unknown slack command: ${cmd}` }
}

async function main(argv: readonly string[]): Promise<number> {
  const cmd = parseSlackCliArgs(argv)
  if (cmd.kind === 'help') { console.log(SLACK_USAGE); return 0 }
  if (cmd.kind === 'error') { console.error(`${cmd.message}\n\n${SLACK_USAGE}`); return 1 }
  const db = initDb(resolveDbPathOrExit({ env: LAUNCH_ENV }))
  if (cmd.kind === 'status') {
    console.log(renderSlackStatus(collectSlackStatus(db, loadRegistry(), Date.now()), cmd.verbose))
    return 0
  }
  // Loaded only for login: desktop import pulls in child_process and the keychain reader.
  const { runLogin } = await import('./login/flow')
  const { createTerminalIO } = await import('./login/prompt')
  const { defaultDesktopDeps } = await import('./login/desktop-types')
  const { nodeWriterFs } = await import('./login/credential-writer')
  return runLogin(cmd.options, {
    io: createTerminalIO(),
    db,
    makeClient: (credentials) => createSlackClient(createSlackTransport(credentials, {
      fetch: globalThis.fetch, clock: systemClock, limiter: createRateLimiter(systemClock),
    })),
    desktop: defaultDesktopDeps(),
    writerFs: nodeWriterFs,
    now: () => Date.now(),
  })
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code)).catch((err: unknown) => {
    console.error(redactSecrets(err instanceof Error ? err.message : String(err), []))
    process.exit(1)
  })
}
