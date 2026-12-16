/**
 * `khipu facebook login|status|agent-plist`: the owner's commands for the
 * direct Facebook backend. khipuchat never contacts Facebook itself: `login`
 * runs the separately built fbbridge program, which does. The rest only reads
 * local files and never prints cookies, names, ids or message text.
 */

import 'dotenv/config'
import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import { loadRegistry, type AccountRegistry } from '../../../account-registry'
import { selectedFacebookBackend } from '../backend-select'
import { BUILD_HINT, bridgeBinary, needsOwner, readBridgeStatus, stateDirFor, stateFiles } from './paths'
import { loadOffset } from './spool'

export const FACEBOOK_USAGE = `Usage: khipu facebook <command>

Commands for the direct (Beeper-free) Facebook backend, FACEBOOK_BACKEND=direct.

  login --cookies <file> [--account <name>]
                 Sign fbbridge in with cookies copied from messenger.com (c_user, xs, datr)
                 and register its encrypted-chat device. Runs tools/fbbridge/bin/fbbridge.
  status         Show each account's bridge state and what is waiting to be synced
  agent-plist [--account <name>]
                 Print a launchd agent that keeps "fbbridge run" going (save it, then load it)`

export type FacebookCliCommand =
  | { kind: 'login'; account: string; cookies: string }
  | { kind: 'status' }
  | { kind: 'agent-plist'; account: string }
  | { kind: 'help' }
  | { kind: 'error'; message: string }

export function parseFacebookCliArgs(argv: readonly string[]): FacebookCliCommand {
  const [cmd, ...rest] = argv
  if (cmd === undefined || cmd === 'help' || cmd === '--help' || cmd === '-h') return { kind: 'help' }
  if (cmd !== 'login' && cmd !== 'status' && cmd !== 'agent-plist') return { kind: 'error', message: `Unknown facebook command: ${cmd}` }
  let account = 'default'
  let cookies: string | null = null
  for (let i = 0; i < rest.length; i++) {
    const raw = rest[i]!
    const eq = raw.indexOf('=')
    const flag = eq >= 0 ? raw.slice(0, eq) : raw
    const allowed = cmd === 'login' ? ['--account', '--cookies'] : cmd === 'agent-plist' ? ['--account'] : []
    if (!allowed.includes(flag)) return { kind: 'error', message: `Unknown option for facebook ${cmd}: ${raw}` }
    const value = eq >= 0 ? raw.slice(eq + 1) : rest[++i]
    if (!value || value.startsWith('--')) return { kind: 'error', message: `${flag} needs a value` }
    if (flag === '--account') account = value
    else cookies = value
  }
  if (cmd === 'status') return { kind: 'status' }
  if (cmd === 'agent-plist') return { kind: 'agent-plist', account }
  if (cookies === null) return { kind: 'error', message: 'facebook login needs --cookies <file>' }
  return { kind: 'login', account, cookies }
}

export interface FacebookCliDeps {
  env: NodeJS.ProcessEnv
  registry: AccountRegistry
  exists(file: string): boolean
  /** Runs a program with inherited stdio; resolves to its exit code. */
  run(bin: string, args: string[]): Promise<number>
  now(): Date
  out(line: string): void
  err(line: string): void
}

function fieldsFor(deps: FacebookCliDeps, account: string): Readonly<Record<string, string>> {
  return deps.registry.listAccounts('facebook').includes(account) ? deps.registry.credentialsFor('facebook', account).fields : {}
}

function accountsOf(deps: FacebookCliDeps): string[] {
  const listed = deps.registry.listAccounts('facebook')
  return listed.length > 0 ? [...listed] : ['default']
}

async function login(deps: FacebookCliDeps, account: string, cookies: string): Promise<number> {
  const bin = bridgeBinary(deps.env)
  if (!deps.exists(bin)) {
    deps.err(`fbbridge is not built (${bin}). ${BUILD_HINT}`)
    return 1
  }
  const cookieFile = path.resolve(cookies)
  if (!deps.exists(cookieFile)) {
    deps.err(`Cookie file not found: ${cookieFile}`)
    return 1
  }
  const stateDir = stateDirFor(account, fieldsFor(deps, account), deps.env)
  const code = await deps.run(bin, ['login', '--state-dir', stateDir, '--cookies', cookieFile])
  if (code !== 0) {
    deps.err(`fbbridge login failed (exit ${code}). Nothing was changed in the archive.`)
    return code
  }
  deps.out(`Signed in. State folder: ${stateDir}`)
  deps.out('Delete the cookie file now; fbbridge keeps its own copy (owner-only permissions).')
  deps.out(`Next: keep fbbridge running with: khipu facebook agent-plist --account ${account}`)
  if (selectedFacebookBackend(deps.env) !== 'direct') deps.out('Then set FACEBOOK_BACKEND=direct in .env so the sync uses it.')
  return 0
}

function ago(from: Date, now: Date): string {
  const minutes = Math.round((now.getTime() - from.getTime()) / 60_000)
  if (minutes < 120) return `${minutes} min ago`
  return `${Math.round(minutes / 60)} h ago`
}

function status(deps: FacebookCliDeps): number {
  const bin = bridgeBinary(deps.env)
  deps.out(`backend: ${selectedFacebookBackend(deps.env)} (FACEBOOK_BACKEND)`)
  deps.out(`fbbridge: ${deps.exists(bin) ? 'built' : `not built. ${BUILD_HINT}`}`)
  for (const account of accountsOf(deps)) {
    const dir = stateDirFor(account, fieldsFor(deps, account), deps.env)
    const files = stateFiles(dir)
    const signedIn = deps.exists(files.cookies)
    const st = readBridgeStatus(dir)
    let pending = 0
    try {
      pending = Math.max(0, fs.statSync(files.spool).size - loadOffset(dir))
    } catch {
      pending = 0
    }
    const state = st ? `${st.state}${st.updatedAt ? ` (${ago(st.updatedAt, deps.now())})` : ''}${st.e2ee ? ', encrypted chats on' : ''}` : 'never ran'
    deps.out(`facebook/${account}: ${signedIn ? 'signed in' : 'not signed in'}, bridge ${state}, ${pending} bytes waiting for sync`)
    if (st && needsOwner(st.state)) deps.out(`  fix: sign in to messenger.com in a browser, then khipu facebook login --account ${account} --cookies <file>`)
  }
  return 0
}

const xml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * A launchd agent for `fbbridge run`. Exit 3 (the session needs the owner) is
 * mapped to 0 so launchd does not restart it; other failures restart at most
 * every 5 minutes.
 */
export function agentPlist(label: string, bin: string, stateDir: string, logFile: string): string {
  const command = `${sh(bin)} run --state-dir ${sh(stateDir)}; c=$?; [ "$c" -eq 3 ] && exit 0; exit "$c"`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>-c</string>
    <string>${xml(command)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>300</integer>
  <key>StandardOutPath</key><string>${xml(logFile)}</string>
  <key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict>
</plist>
`
}

export async function runFacebookCli(argv: readonly string[], deps: FacebookCliDeps): Promise<number> {
  const cmd = parseFacebookCliArgs(argv)
  switch (cmd.kind) {
    case 'help':
      deps.out(FACEBOOK_USAGE)
      return 0
    case 'error':
      deps.err(`${cmd.message}\n\n${FACEBOOK_USAGE}`)
      return 1
    case 'login':
      return login(deps, cmd.account, cmd.cookies)
    case 'status':
      return status(deps)
    case 'agent-plist': {
      const dir = stateDirFor(cmd.account, fieldsFor(deps, cmd.account), deps.env)
      deps.out(agentPlist(`com.khipuchat.fbbridge.${cmd.account.replace(/[^A-Za-z0-9.-]/g, '-')}`, bridgeBinary(deps.env), dir, path.join(dir, 'fbbridge.log')))
      return 0
    }
  }
}

async function main(): Promise<void> {
  const code = await runFacebookCli(process.argv.slice(2), {
    env: process.env,
    registry: loadRegistry(),
    exists: (f) => fs.existsSync(f),
    run: (bin, args) =>
      new Promise((resolve) => {
        const child = spawn(bin, args, { stdio: 'inherit' })
        child.on('error', () => resolve(1))
        child.on('exit', (code) => resolve(code ?? 1))
      }),
    now: () => new Date(),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
  })
  process.exitCode = code
}

if (require.main === module) {
  void main()
}
