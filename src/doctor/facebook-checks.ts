// Checks for the direct Facebook backend (FACEBOOK_BACKEND=direct). Pure: the
// caller gathers the facts. Never prints a cookie, a message or a name.
import type { BridgeStatus } from '../platforms/facebook/direct/paths'
import type { Finding } from './types'

/** Three missed heartbeats (fbbridge rewrites its status every 10 minutes while running). */
export const FB_STATUS_STALE_MS = 30 * 60_000

export interface FacebookAccountFacts {
  readonly account: string
  readonly stateDir: string
  readonly signedIn: boolean
  readonly status: BridgeStatus | null
  readonly agentLabel: string
}

export interface FacebookFacts {
  readonly backend: 'beeper' | 'direct'
  readonly binary: string
  readonly built: boolean
  /** False when khipu.config.json exists but does not list facebook: the daemon then skips it. */
  readonly listed: boolean
  readonly accounts: readonly FacebookAccountFacts[]
  readonly now: Date
}

const CHECK = 'facebook'

export function checkFacebookDirect(f: FacebookFacts): Finding[] {
  if (f.backend !== 'direct') return []
  const findings: Finding[] = []
  if (!f.built) {
    findings.push({
      status: 'error',
      check: CHECK,
      message: `FACEBOOK_BACKEND=direct but fbbridge is not built (${f.binary})`,
      fix: 'tools/fbbridge/build.sh (needs Go: brew install go)',
    })
  }
  if (!f.listed) {
    findings.push({
      status: 'warn',
      check: CHECK,
      message: 'khipu.config.json does not list facebook, so the sync daemon skips it',
      fix: 'add "facebook": [{ "name": "default" }] to khipu.config.json, then launchctl kickstart -k gui/$(id -u)/com.khipuchat.sync',
    })
  }
  for (const a of f.accounts) findings.push(accountFinding(a, f.now))
  return findings
}

function accountFinding(a: FacebookAccountFacts, now: Date): Finding {
  const subject = `facebook/${a.account}`
  const login = `khipu facebook login --account ${a.account} --cookies <file>`
  const restart = `launchctl kickstart -k gui/$(id -u)/${a.agentLabel}`
  if (!a.signedIn) {
    return { status: 'error', check: CHECK, subject, message: 'not signed in to Messenger', fix: login }
  }
  const st = a.status
  if (st === null) {
    return {
      status: 'warn', check: CHECK, subject,
      message: 'signed in, but fbbridge has never run',
      fix: `khipu facebook agent-plist --account ${a.account} > ~/Library/LaunchAgents/${a.agentLabel}.plist && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${a.agentLabel}.plist`,
    }
  }
  if (st.state === 'logged_out' || st.state === 'checkpoint') {
    return {
      status: 'error', check: CHECK, subject,
      message: st.state === 'checkpoint'
        ? 'fbbridge stopped: Facebook wants you to confirm the account (checkpoint)'
        : 'fbbridge stopped: the Messenger session ended',
      fix: `sign in to facebook.com in a browser and clear any prompt, then ${login}`,
    }
  }
  if (st.state === 'error') {
    return { status: 'warn', check: CHECK, subject, message: `fbbridge reported an error; see ${a.stateDir}/fbbridge.log`, fix: restart }
  }
  if (st.state === 'stopped') {
    return { status: 'warn', check: CHECK, subject, message: 'fbbridge is not running', fix: restart }
  }
  if (st.state === 'running') {
    const age = st.updatedAt === null ? Infinity : now.getTime() - st.updatedAt.getTime()
    if (age > FB_STATUS_STALE_MS) {
      const mins = Number.isFinite(age) ? `${Math.round(age / 60_000)} min` : 'an unknown time'
      return { status: 'warn', check: CHECK, subject, message: `fbbridge says running, but its status is ${mins} old: it may have died`, fix: restart }
    }
    return {
      status: st.e2ee ? 'ok' : 'info', check: CHECK, subject,
      message: st.e2ee ? 'fbbridge running, encrypted chats included' : 'fbbridge running, but encrypted chats are not synced (no registered device)',
      ...(st.e2ee ? {} : { fix: login }),
    }
  }
  return { status: 'info', check: CHECK, subject, message: `signed in, fbbridge state "${st.state}"` }
}
