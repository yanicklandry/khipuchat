// `khipu notify status` and `khipu notify log` (Req 8.5, 12.2, 12.3). Credentials are shown as
// set or missing, never their values; the log shows no message text unless --text is given.
import { getVerdictConsumerStatus } from '../triage/outbox'
import { getApprovalConsumerStatus } from './approvals'
import { describeProblems, notifyConfigPath, resolveNotifyConfig } from './config'
import { openLinkWarnings } from './open-links'
import { iso, type NotifyCliCtx } from './cli-shared'
import { toRow } from './store'
import { NOTIFICATION_STATUSES, type NotificationStatus } from './types'

const has = (env: NodeJS.ProcessEnv, name: string): string => ((env[name] ?? '').trim() !== '' ? 'set' : 'missing')

function credentials(env: NodeJS.ProcessEnv, channel: string): string {
  if (channel === 'ntfy') return `NTFY_TOKEN ${has(env, 'NTFY_TOKEN')} (optional)`
  if (channel === 'pushover') return `PUSHOVER_APP_TOKEN ${has(env, 'PUSHOVER_APP_TOKEN')}, PUSHOVER_USER_KEY ${has(env, 'PUSHOVER_USER_KEY')}`
  return `TELEGRAM_NOTIFY_BOT_TOKEN ${has(env, 'TELEGRAM_NOTIFY_BOT_TOKEN')}`
}

export function runStatus(ctx: NotifyCliCtx): number {
  const { out, env } = ctx
  const resolved = resolveNotifyConfig(env, ctx.options.readFile)
  out(`config: ${notifyConfigPath(env)}`)
  if (resolved.state === 'disabled') { out(`notifications: disabled (${resolved.reason})`); return 0 }
  if (resolved.state === 'invalid') {
    out('notifications: disabled (invalid config)')
    for (const line of describeProblems(resolved.problems)) out(line)
    return 1
  }
  const { config } = resolved
  out('notifications: enabled')
  for (const t of config.targets) {
    out(`target ${t.id} ${t.channel} ${t.available ? 'available' : `unavailable (${t.reason ?? ''})`}; ${credentials(env, t.channel)}`)
  }
  out(`callbacks: ${config.callbacks.available ? 'enabled' : `disabled (${config.callbacks.reason ?? ''})`}`)
  const db = ctx.db()
  for (const w of openLinkWarnings(db, config.file.open_links)) out(w)
  const feed = getVerdictConsumerStatus().find((c) => c.consumer === 'notifier')
  out(feed === undefined ? 'verdict feed: notifier not registered yet (starts with the sync daemon)' : `verdict feed: position ${feed.last_decision_id}, ${feed.pending_important} important pending`)
  const since = Math.floor(ctx.nowMs() / 1000) - 86_400
  const counts = db.prepare('SELECT status, COUNT(*) AS n FROM notifications WHERE created_at >= ? GROUP BY status ORDER BY status').all(since) as { status: string; n: number }[]
  out(`last 24 h: ${counts.length === 0 ? 'none' : counts.map((c) => `${c.status}=${c.n}`).join(' ')}`)
  const failures = db.prepare(`SELECT target_id, status_reason, MAX(updated_at) AS at FROM notifications
    WHERE status = 'failed' AND target_id IS NOT NULL GROUP BY target_id ORDER BY target_id`).all() as { target_id: string; status_reason: string | null; at: number }[]
  for (const f of failures) out(`last failure ${f.target_id}: ${iso(f.at)} ${f.status_reason ?? ''}`.trimEnd())
  const approvals = getApprovalConsumerStatus(db)
  out(`approval consumers: ${approvals.length === 0 ? 'none' : approvals.map((a) => `${a.consumer} position ${a.last_approval_id}, ${a.pending} pending`).join('; ')}`)
  return 0
}

export function runLog(ctx: NotifyCliCtx): number {
  const rawLimit = ctx.values['limit']
  const limit = rawLimit === undefined ? 20 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) { ctx.err('khipu notify log: --limit must be an integer from 1 to 500'); return 1 }
  const status = ctx.values['status']
  if (status !== undefined && !(NOTIFICATION_STATUSES as readonly unknown[]).includes(status)) {
    ctx.err(`khipu notify log: --status must be one of ${NOTIFICATION_STATUSES.join(', ')}`)
    return 1
  }
  const db = ctx.db()
  const rows = (status === undefined
    ? db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?').all(limit)
    : db.prepare('SELECT * FROM notifications WHERE status = ? ORDER BY id DESC LIMIT ?').all(status as NotificationStatus, limit)) as Record<string, unknown>[]
  if (rows.length === 0) { ctx.out('no notifications'); return 0 }
  ctx.out('id\tcreated\tkind\turgency\tstatus\treason\tpresence\ttarget\tchannel\tattempts\tacked')
  for (const r of rows.map(toRow)) {
    const acked = r.acked_at === null ? '-' : `${iso(r.acked_at)} ${r.ack_via ?? ''}${r.action_taken === null ? '' : ` ${r.action_taken}`}`
    ctx.out([r.id, iso(r.created_at), r.kind, r.urgency, r.status, r.status_reason ?? '-', r.presence_state ?? '-', r.target_id ?? '-', r.channel ?? '-', r.attempts, acked].join('\t'))
    if (ctx.values['text'] === true && r.rendered_title !== null) {
      ctx.out(`  title: ${r.rendered_title}`)
      for (const line of (r.rendered_body ?? '').split('\n')) ctx.out(`  | ${line}`)
    }
  }
  return 0
}
