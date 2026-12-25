// Slack conversations the sync keeps skipping (slack_skips rows, written by the Slack
// cycle). The account itself stays healthy while single conversations fail.
import type { ArchiveFreshnessReader } from '../db-readonly'
import type { SlackSkip, SkipStage } from '../platforms/slack/skips'
import type { ArchiveAccount } from './archive-checks'
import { formatAge } from './format'
import { sanitizeLogMessage } from './sync-log'
import type { Finding } from './types'

const CHECK = 'slack conversations'
/** A warning needs this many failures in a row, over at least this long: one network cut is not one. */
export const SKIP_WARN_FAILURES = 3
export const SKIP_WARN_SPAN_S = 30 * 60
const MAX_LISTED = 5

/** Most serious first: a failing read means no new message arrives at all. */
const STAGES: readonly SkipStage[] = ['read', 'history', 'scan', 'scan_older']
const STAGE: Record<SkipStage, string> = {
  read: '', history: 'history import, ', scan: 'thread scan, ', scan_older: 'thread scan of older messages, ',
}
/** Slack's codes for a conversation this account can no longer read. */
const GONE = /: (channel_not_found|not_in_channel|is_archived)$/
/** A channel name or a Slack error code: words of letters, short numbers or both (q4), as no token or ID is. */
const PLAIN = /^(?!.*xox)(?:[a-z]{1,19}|[a-z]{0,4}\d{1,4})(?:[._-]+(?:[a-z]{1,19}|[a-z]{0,4}\d{1,4}))*$/

/** sanitizeLogMessage masks any run of 20 characters, which would hide most long channel names. */
function printable(text: string): string {
  return PLAIN.test(text) ? text : sanitizeLogMessage(text)
}

function printableReason(reason: string): string {
  const code = /^(api|conversation): (.*)$/.exec(reason)
  return code === null ? sanitizeLogMessage(reason) : `${code[1]}: ${printable(code[2])}`
}

export interface SlackSkipInput {
  readonly accounts: readonly ArchiveAccount[]
  readonly reader: Partial<Pick<ArchiveFreshnessReader, 'slackSkips'>>
  readonly now: Date
}

/** One entry per conversation: its most serious kind of read that keeps failing. */
function lasting(skips: readonly SlackSkip[]): SlackSkip[] {
  const byChannel = new Map<string, SlackSkip>()
  for (const skip of skips) {
    if (skip.failures < SKIP_WARN_FAILURES || skip.lastFailedAt - skip.firstFailedAt < SKIP_WARN_SPAN_S) continue
    const known = byChannel.get(skip.channelId)
    if (known === undefined || STAGES.indexOf(skip.stage) < STAGES.indexOf(known.stage)) byChannel.set(skip.channelId, skip)
  }
  return [...byChannel.values()].sort((a, b) => a.firstFailedAt - b.firstFailedAt)
}

function describe(skip: SlackSkip, now: Date): string {
  const name = skip.name === null ? skip.channelId : printable(skip.name)
  const id = name.includes('[redacted]') ? ` ${skip.channelId}` : ''
  const since = `${new Date(skip.firstFailedAt * 1000).toISOString().slice(0, 16).replace('T', ' ')}Z`
  const age = formatAge(now.getTime() - skip.firstFailedAt * 1000)
  return `${name}${id} (since ${since}, ${age}: ${STAGE[skip.stage]}${printableReason(skip.reason)})`
}

/** A warning per account with conversations failing again and again. */
export function checkSlackSkips(input: SlackSkipInput): Finding[] {
  const findings: Finding[] = []
  for (const { platform, account } of input.accounts) {
    if (platform !== 'slack') continue
    const subject = `${platform}/${account}`
    let skips: SlackSkip[]
    try {
      skips = lasting(input.reader.slackSkips?.(account) ?? [])
    } catch (err) {
      findings.push({ status: 'warn', check: CHECK, subject, message: `not checked: ${err instanceof Error ? err.message : String(err)}` })
      continue
    }
    if (skips.length === 0) continue
    const more = skips.length > MAX_LISTED ? `; and ${skips.length - MAX_LISTED} more` : ''
    const gone = skips.filter((s) => GONE.test(s.reason)).map((s) => s.channelId)
    findings.push({
      status: 'warn',
      check: CHECK,
      subject,
      message:
        `${skips.length} conversation(s) skipped by the sync because reading them keeps failing: ` +
        `${skips.slice(0, MAX_LISTED).map((s) => describe(s, input.now)).join('; ')}${more}`,
      ...(gone.length === 0 ? {} : { fix: `if you no longer need them, add ${gone.join(',')} to SLACK_EXCLUDE_CHANNELS in the account's khipu.config.json entry, or in .env without one (docs/SLACK.md)` }),
    })
  }
  return findings
}
