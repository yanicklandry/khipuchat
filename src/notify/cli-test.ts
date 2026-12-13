// `khipu notify test` (Req 13.1 to 13.5): one test notification through the route for the
// current presence and urgency (or one target), bypassing quiet hours, dedupe and collapse.
// --dry-run renders for each target of the route and stores nothing.
import { randomBytes } from 'node:crypto'
import { getPresence } from '../presence/snapshot'
import type { Urgency } from '../triage/types'
import { offeredActions } from './callback-tokens'
import { createChannelAdapters } from './channels'
import { createHttpPort } from './channels/http'
import { describeProblems, resolveNotifyConfig, type ResolvedNotifyConfig } from './config'
import { buildTestContent } from './content'
import { deliverRow } from './deliver'
import type { NotifyCliCtx } from './cli-shared'
import { CHANNEL_LIMITS, effectiveLevel, render } from './redact'
import { availableTargets, chooseRoute, presenceStateOf, readPresenceSafely } from './routing'
import { getNotification, insertNotification, transition } from './store'
import type { NotificationRow } from './types'

const URGENCY_VALUES: readonly string[] = ['low', 'normal', 'high', 'critical']

function dryRun(ctx: NotifyCliCtx, config: ResolvedNotifyConfig, urgency: Urgency, targetIds: readonly string[], routeName: string, presence: string, nowS: number): number {
  ctx.out(`presence: ${presence}`)
  ctx.out(`route: ${routeName} => ${targetIds.length === 0 ? '(no available target)' : targetIds.join(', ')}`)
  const content = buildTestContent(nowS)
  const row = { kind: 'test', approval: null, decision_id: null, open_url: null } as unknown as NotificationRow
  for (const id of targetIds) {
    const target = config.file.targets.find((t) => t.id === id)
    if (target === undefined) continue
    const linkOk = target.channel === 'telegram' || config.callbacks.available
    const buttons = linkOk ? offeredActions(row, ctx.offer).map((a) => (a === 'do_it' ? 'Do it' : 'Not important')) : []
    const level = effectiveLevel(target, config.file.redaction.default)
    const text = render({ content, urgency, level, patterns: config.file.redaction.patterns, limits: CHANNEL_LIMITS[target.channel], detailsLink: level === 'minimal' && linkOk && target.channel !== 'telegram' })
    ctx.out(`\n[${id}] ${target.channel}`)
    ctx.out(`title: ${text.title}`)
    for (const line of text.body.split('\n')) ctx.out(`body:  ${line}`)
    ctx.out(`buttons: ${buttons.length === 0 ? 'none' : buttons.join(', ')}`)
  }
  ctx.out('\nDry run: nothing was sent or stored.')
  return 0
}

export async function runTest(ctx: NotifyCliCtx): Promise<number> {
  const urgency = (ctx.values['urgency'] ?? 'normal') as string
  if (!URGENCY_VALUES.includes(urgency)) { ctx.err('khipu notify test: --urgency must be low, normal, high, or critical'); return 1 }
  const resolved = resolveNotifyConfig(ctx.env, ctx.options.readFile)
  if (resolved.state === 'invalid') {
    ctx.err(`khipu notify test: invalid config at ${resolved.path}`)
    for (const line of describeProblems(resolved.problems)) ctx.err(line)
    return 1
  }
  if (resolved.state === 'disabled') { ctx.err(`khipu notify test: notifications are disabled (${resolved.reason})`); return 1 }
  const { config } = resolved
  const forced = ctx.values['target'] as string | undefined
  if (forced !== undefined && !config.file.targets.some((t) => t.id === forced)) { ctx.err(`khipu notify test: no target "${forced}" in the config`); return 1 }
  const nowS = (): number => Math.floor(ctx.nowMs() / 1000)
  const readPresence = ctx.options.presence ?? (() => getPresence(ctx.db(), { env: ctx.env, now: () => new Date(ctx.nowMs()) }))
  const snapshot = readPresenceSafely(readPresence)
  const state = presenceStateOf(snapshot)
  const choice = forced !== undefined ? { name: `target ${forced}`, targets: [forced] } : chooseRoute(urgency as Urgency, state, config.file.routing)
  if (ctx.values['dry-run'] === true) {
    const ids = forced !== undefined ? choice.targets : availableTargets(choice, config.targets)
    return dryRun(ctx, config, urgency as Urgency, ids, choice.name, state, nowS())
  }
  const db = ctx.db()
  const content = buildTestContent(nowS())
  const ref = `test:${randomBytes(8).toString('hex')}`
  const { id } = insertNotification(db, { kind: 'test', source_ref: ref, decision_id: null, origin: null, urgency: urgency as Urgency, collapse_key: ref, content, approval: null, open_url: null, status: 'queued', status_reason: null, now: nowS() })
  // Out of the daemon's due list: this command delivers it itself (the claim also guards it).
  transition(db, id, { next_attempt_at: nowS() + 3600 }, nowS())
  const row = getNotification(db, id) as NotificationRow
  const channels = createChannelAdapters(config, createHttpPort(ctx.options.fetchImpl), ctx.out)
  const result = await deliverRow({ db, config, channels, presence: () => snapshot, offer: ctx.offer, nowS, random: randomBytes, log: () => {} }, row, forced === undefined ? {} : { forceTarget: forced })
  const after = getNotification(db, id) as NotificationRow
  ctx.out(`presence: ${state}, route: ${choice.name}`)
  if (result === 'sent') {
    ctx.out(`sent #${id} to ${after.target_id ?? '-'} (${after.channel ?? '-'}) after ${after.attempts} attempt(s)`)
    if (after.channel === 'telegram') ctx.out('Telegram button presses are processed by the running sync daemon.')
    return 0
  }
  if (result === 'retry') ctx.out(`not sent yet #${id}: ${after.status_reason ?? 'temporary failure'} on ${after.target_id ?? '-'}; the sync daemon retries it`)
  else ctx.out(`failed #${id}: ${after.status_reason ?? 'unknown'} (tried ${(after.route ?? []).join(', ') || 'none'})`)
  return 1
}
