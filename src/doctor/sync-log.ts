// Reads the end of the Sync log: the latest result per platform account (from the
// daemon, src/watch.ts) and the supervisor's restart history (src/sync-agent/supervisor.ts).
// Pure: the entry reads the tail, these functions only parse it.
import { SYNC_AGENT_LABEL } from '../sync-agent/settings'
import type { Finding } from './types'

/** Only this much of the end of the log is read, whatever its size. */
export const TAIL_BYTES = 512 * 1024
/** Longest log excerpt printed. */
export const MAX_EXCERPT_CHARS = 300

const LOG_CHECK = 'sync log'
const AGENT_CHECK = 'sync agent'
const DAEMON_START = '[sync-agent] started daemon pid '
const ACCOUNT_LINE = /^\[([a-z]+)\/(.+?)\] (?:error: (.*)|up to date|synced \d+ new messages)$/
const SUPERVISOR_LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) \[sync-agent\] (.*)$/

export type AccountStatus = { readonly kind: 'ok' } | { readonly kind: 'error'; readonly message: string }

/**
 * The latest result per "platform/account". Only lines after the last daemon start
 * count when there is one, so an account dropped from the config keeps no old error.
 */
export function parseAccountStatuses(tail: string): Map<string, AccountStatus> {
  const lines = tail.split('\n').map((line) => line.replace(/\r$/, ''))
  let start = 0
  lines.forEach((line, index) => {
    if (line.includes(DAEMON_START)) start = index + 1
  })
  const statuses = new Map<string, AccountStatus>()
  for (const line of lines.slice(start)) {
    const match = ACCOUNT_LINE.exec(line)
    if (!match) continue
    const [, platform, account, error] = match
    statuses.set(`${platform}/${account}`, error === undefined ? { kind: 'ok' } : { kind: 'error', message: error })
  }
  return statuses
}

export interface AccountErrorContext {
  /** The Node binary the sync agent runs, which needs Full Disk Access for iMessage. */
  readonly agentNodePath: string
  readonly uid: number
}

/** One error per account whose latest result failed, with a fix when the cause is known. */
export function checkAccountErrors(statuses: ReadonlyMap<string, AccountStatus>, ctx: AccountErrorContext): Finding[] {
  const findings: Finding[] = []
  for (const [subject, status] of statuses) {
    if (status.kind !== 'error') continue
    const platform = subject.slice(0, subject.indexOf('/'))
    const fix = fixFor(platform, status.message, ctx)
    findings.push({
      status: 'error',
      check: LOG_CHECK,
      subject,
      message: `the last sync failed: ${sanitizeLogMessage(status.message)}`,
      ...(fix === null ? {} : { fix }),
    })
  }
  if (statuses.size === 0) {
    findings.push({ status: 'info', check: LOG_CHECK, message: 'no sync results since the daemon last started' })
  }
  return findings
}

/** The known remedies for errors seen on real installs; null otherwise. */
export function fixFor(platform: string, message: string, ctx: AccountErrorContext): string | null {
  const zalo = /Saved Zalo session at (.+?) was rejected/.exec(message)
  if (platform === 'zalo' && zalo) {
    return `remove ${zalo[1]}, then run "khipu sync zalo" in a terminal and scan the new QR code`
  }
  if (platform === 'imessage' && message.includes('unable to open database file')) {
    return (
      `grant Full Disk Access to ${ctx.agentNodePath} (System Settings > Privacy & Security > ` +
      `Full Disk Access), then restart the agent: launchctl kickstart -k gui/${ctx.uid}/${SYNC_AGENT_LABEL}`
    )
  }
  return null
}

/** A run of 20 or more token characters that does not continue a path or a word. */
const TOKEN_CANDIDATE = /(?<![\w/.\\-])[A-Za-z0-9_+=%-][A-Za-z0-9_+=%./-]{19,}/g
const SECRET_ASSIGNMENT = /\b(token|key|secret|password|passwd|pwd|cookie|auth|session)(\s*[=:]\s*)[^\s,;)]+/gi

/**
 * Masks token-like text, replaces control characters (so an excerpt cannot forge or
 * garble report lines) and cuts the line, so no credential is printed from the log.
 * A candidate is masked when it mixes letters and digits, or has no dot or slash
 * (so file paths and host names stay readable).
 */
export function sanitizeLogMessage(text: string): string {
  const masked = text
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\bxox[a-z]-[A-Za-z0-9%-]+/g, '[redacted]')
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(SECRET_ASSIGNMENT, (_match, name: string, separator: string) => `${name}${separator}[redacted]`)
    .replace(TOKEN_CANDIDATE, (candidate) => {
      const mixed = /\d/.test(candidate) && /[A-Za-z]/.test(candidate)
      return mixed || !/[./]/.test(candidate) ? '[redacted]' : candidate
    })
  return masked.length > MAX_EXCERPT_CHARS ? `${masked.slice(0, MAX_EXCERPT_CHARS)}...` : masked
}

export type SupervisorEventKind = 'started' | 'exited' | 'stop-requested' | 'gave-up' | 'cannot-start' | 'other'

export interface SupervisorEvent {
  readonly at: Date
  readonly kind: SupervisorEventKind
  readonly text: string
}

/** The supervisor's and the start guard's stamped lines, oldest first. */
export function parseSupervisorEvents(tail: string): SupervisorEvent[] {
  const events: SupervisorEvent[] = []
  for (const line of tail.split('\n')) {
    const match = SUPERVISOR_LINE.exec(line.replace(/\r$/, ''))
    if (!match) continue
    const at = new Date(match[1])
    if (Number.isNaN(at.getTime())) continue
    events.push({ at, kind: classify(match[2]), text: match[2] })
  }
  return events
}

function classify(text: string): SupervisorEventKind {
  if (text.startsWith('started daemon pid ')) return 'started'
  if (text.startsWith('daemon exited ')) return 'exited'
  if (text === 'stop requested') return 'stop-requested'
  if (text.startsWith('gave up after ')) return 'gave-up'
  if (text.startsWith('cannot start')) return 'cannot-start'
  return 'other'
}

/**
 * An error when the supervisor gave up (or could not start the daemon) and nothing
 * started since; a warning for daemon exits inside the window that no stop requested.
 */
export function checkSupervisorHistory(events: readonly SupervisorEvent[], now: Date, windowMs: number): Finding[] {
  const findings: Finding[] = []
  const last = [...events].reverse().find((event) => ['started', 'gave-up', 'cannot-start'].includes(event.kind))
  if (last !== undefined && last.kind !== 'started') {
    findings.push({
      status: 'error',
      check: AGENT_CHECK,
      message: `at ${last.at.toISOString()} the supervisor stopped: ${sanitizeLogMessage(last.text)}`,
      fix: 'fix the error logged just before it in the Sync log, then run khipu setup-sync',
    })
  }

  let stopRequested = false
  let unexpectedExits = 0
  for (const event of events) {
    if (event.kind === 'started') stopRequested = false
    else if (event.kind === 'stop-requested') stopRequested = true
    else if (event.kind === 'exited' && !stopRequested && now.getTime() - event.at.getTime() <= windowMs) {
      unexpectedExits += 1
    }
  }
  if (unexpectedExits > 0) {
    const hours = Math.round(windowMs / 3_600_000)
    findings.push({
      status: 'warn',
      check: AGENT_CHECK,
      message: `the daemon exited unexpectedly ${unexpectedExits} time${unexpectedExits === 1 ? '' : 's'} in the last ${hours} h`,
    })
  }
  return findings
}
