/**
 * `khipu slack login`: show the risk notice, collect session tokens and the d cookie
 * (desktop import or manual browser steps), validate every workspace with Slack, then
 * save or print. Nothing is saved for a workspace that failed validation.
 */
import type Database from 'better-sqlite3-multiple-ciphers'
import { recordAccountHealth } from '../../../account-health'
import { normalizeCookie, parseSlackCredentials, type SlackCredentials } from '../auth'
import type { SlackClient } from '../client'
import { createSlackStateStore } from '../state-store'
import { describeFailure, type SlackIdentity } from '../types'
import { accountNameFor, applyCredentialWrite, planCredentialWrite, type Candidate, type ValidatedWorkspace, type WriterFs } from './credential-writer'
import { readDesktopCookie } from './desktop-cookie'
import { readDesktopTokens } from './desktop-tokens'
import { describeDesktopFailure, type DesktopDeps } from './desktop-types'
import { browserSteps, RISK_NOTICE } from './guide'
import type { LoginIO } from './prompt'

export interface LoginOptions {
  readonly account: string | null
  readonly fromDesktop: boolean
  readonly printOnly: boolean
  readonly envPath: string
  readonly configPath: string
}

export interface LoginDeps {
  readonly io: LoginIO
  readonly db: Database.Database
  readonly makeClient: (credentials: SlackCredentials) => SlackClient
  readonly desktop: DesktopDeps
  readonly writerFs: WriterFs
  /** epoch ms */
  readonly now: () => number
}

const TOKEN = /xox[cp]-[A-Za-z0-9-]+/g

/** The console snippet's JSON array, or any text holding one or more xoxc-/xoxp- tokens. */
export function parsePastedWorkspaces(text: string): readonly Candidate[] {
  const seen = new Set<string>()
  const out: Candidate[] = []
  const add = (token: string, name: string | null, url: string | null): void => {
    if (seen.has(token)) return
    seen.add(token)
    out.push({ token, hintName: name, hintUrl: url })
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('[')) {
    try {
      const items = JSON.parse(trimmed) as unknown
      if (Array.isArray(items)) {
        for (const item of items as Array<Record<string, unknown>>) {
          const token = typeof item?.['token'] === 'string' ? item['token'] : ''
          if (/^xox[cp]-/.test(token)) add(token, typeof item['name'] === 'string' ? item['name'] : null, typeof item['url'] === 'string' ? item['url'] : null)
        }
        return out
      }
    } catch { /* fall back to a token scan */ }
  }
  for (const m of trimmed.matchAll(TOKEN)) add(m[0], null, null)
  return out
}

interface Collected { readonly candidates: readonly Candidate[]; readonly cookie: string }

async function collect(options: LoginOptions, deps: LoginDeps): Promise<Collected | null> {
  const { io } = deps
  if (options.fromDesktop) {
    const tokens = readDesktopTokens(deps.desktop)
    const cookie = tokens.ok ? await readDesktopCookie(deps.desktop) : null
    if (tokens.ok && cookie !== null && cookie.ok) {
      io.print(`Found ${tokens.value.length} session token(s) in the Slack desktop app.`)
      return { candidates: tokens.value.map((token) => ({ token, hintName: null, hintUrl: null })), cookie: cookie.value }
    }
    const failure = !tokens.ok ? tokens.failure : cookie !== null && !cookie.ok ? cookie.failure : 'cookie_unreadable'
    io.printErr(`Desktop import failed: ${describeDesktopFailure(failure)}. Use the browser steps instead.`)
  }
  io.print(browserSteps())
  const pasted = await io.secret('Paste the workspace list (or one xoxc- token): ')
  const candidates = parsePastedWorkspaces(pasted)
  if (candidates.length === 0) {
    io.printErr('No session token found in the pasted text.')
    return null
  }
  const cookie = (await io.secret('Paste the value of the d cookie: ')).trim()
  return { candidates, cookie }
}

interface Checked { readonly candidate: Candidate; readonly credentials: SlackCredentials | null; readonly identity: SlackIdentity | null; readonly error: string | null }

async function validate(candidates: readonly Candidate[], cookie: string, deps: LoginDeps): Promise<Checked[]> {
  const out: Checked[] = []
  for (const candidate of candidates) {
    const parsed = parseSlackCredentials({ SLACK_USER_TOKEN: candidate.token, SLACK_COOKIE: cookie })
    if (!parsed.ok) { out.push({ candidate, credentials: null, identity: null, error: parsed.message }); continue }
    const res = await deps.makeClient(parsed.credentials).authTest(null)
    out.push(res.ok
      ? { candidate, credentials: parsed.credentials, identity: res.value, error: null }
      : { candidate, credentials: parsed.credentials, identity: null, error: describeFailure(res.failure) })
  }
  return out
}

function existingNames(options: LoginOptions, fs: WriterFs): Set<string> {
  if (!fs.existsSync(options.configPath)) return new Set()
  try {
    const raw = JSON.parse(fs.readFileSync(options.configPath, 'utf8')) as { slack?: Array<{ name?: string }> }
    return new Set((raw.slack ?? []).map((e) => e.name).filter((n): n is string => typeof n === 'string'))
  } catch {
    return new Set()
  }
}

/** Returns the exit code. */
export async function runLogin(options: LoginOptions, deps: LoginDeps): Promise<number> {
  const { io } = deps
  io.print(RISK_NOTICE)
  const collected = await collect(options, deps)
  if (collected === null) return 1
  if (collected.cookie === '') { io.printErr('The d cookie is required with session tokens.'); return 1 }
  const cookie = normalizeCookie(collected.cookie)

  const checked = await validate(collected.candidates, cookie, deps)
  io.print('\nWorkspace                       URL                                  User            Result')
  for (const c of checked) {
    const name = c.identity?.teamName ?? c.candidate.hintName ?? '(unknown)'
    const url = c.identity?.url ?? c.candidate.hintUrl ?? ''
    io.print(`${name.padEnd(31)} ${url.padEnd(36)} ${(c.identity?.userName ?? '').padEnd(15)} ${c.error === null ? 'ok' : `failed: ${c.error}`}`)
  }
  const valid = checked.filter((c): c is Checked & { credentials: SlackCredentials; identity: SlackIdentity } => c.error === null && c.identity !== null && c.credentials !== null)
  if (valid.length === 0) { io.printErr('No workspace could be validated; nothing was saved.'); return 1 }

  if (!options.printOnly) {
    const answer = (await io.ask(`Save ${valid.length} workspace(s)? [y/N] `)).trim().toLowerCase()
    if (answer !== 'y' && answer !== 'yes') { io.print('Nothing was saved.'); return 1 }
  }

  const store = createSlackStateStore(deps.db)
  const configExists = deps.writerFs.existsSync(options.configPath)
  // The legacy variables hold the default account: never point them at another workspace,
  // and honor --account naming another account (review finding 5).
  const legacyIdentity = store.getIdentity('default')
  const legacyAllowed = (options.account === null || options.account === 'default')
    && (legacyIdentity === null || valid.length !== 1 || legacyIdentity.teamId === valid[0].identity.teamId)
  const legacy = !options.printOnly && !configExists && valid.length === 1 && legacyAllowed
  const taken = existingNames(options, deps.writerFs)
  if (!configExists && legacyIdentity !== null) taken.add('default')
  const workspaces: ValidatedWorkspace[] = valid.map((c) => {
    const existing = legacy ? 'default'
      : options.account !== null && valid.length === 1 ? options.account
        : store.findAccountByTeam(c.identity.teamId)
    const account = accountNameFor(c.identity, existing, taken)
    taken.add(account)
    return { candidate: c.candidate, identity: c.identity, account }
  })

  const plan = planCredentialWrite({ workspaces, cookie, configExists, printOnly: options.printOnly, legacyAllowed: legacy || valid.length !== 1 })
  const written = applyCredentialWrite(plan, { envPath: options.envPath, configPath: options.configPath }, deps.writerFs)
  for (const line of written.lines) io.print(line)
  for (const line of written.errLines) io.printErr(line)
  // Printed credentials may be used on another host: record nothing for them.
  if (options.printOnly) return 0

  const nowMs = deps.now()
  workspaces.forEach((w, i) => {
    const credentials = valid[i].credentials
    store.saveIdentity({ ...w.identity, account: w.account, backend: credentials.backend, fingerprint: credentials.fingerprint, verifiedAt: nowMs })
    recordAccountHealth(deps.db, { platform: 'slack', account: w.account, status: 'ok', fingerprint: credentials.fingerprint, now: Math.floor(nowMs / 1000) })
  })
  return 0
}
