// Telegram button presses by long-polling the bot (Req 9.8, 9.9): no public endpoint needed.
// Accepts presses only from an allowed user in the target's chat, redeems, answers the press,
// replaces the keyboard with the outcome, and stores the offset after each update.
import type Database from 'better-sqlite3-multiple-ciphers'
import { redeemCallback, type RedeemDeps, type RedeemResult } from './callbacks'
import { isFailure } from './channels/http'
import type { TelegramApi, TelegramUpdate } from './channels/telegram-api'
import { getState, setState } from './state'
import type { CallbackAction, TelegramTarget } from './types'

export const TELEGRAM_OFFSET_KEY = 'telegram_offset'
export const TELEGRAM_POLL_TIMEOUT_S = 25
export const BACKOFF_MS: readonly number[] = [5_000, 15_000, 60_000]
export const CONFLICT_RETRY_MS = 60_000
export const EMPTY_POLL_MIN_MS = 1_000
const DATA = /^n1\.([A-Za-z0-9_-]{16,64})\.([xd])$/

export interface TelegramPollerDeps {
  readonly db: Database.Database
  readonly api: TelegramApi
  readonly targets: readonly TelegramTarget[]
  readonly redeem: Omit<RedeemDeps, 'db'>
  readonly log: (line: string) => void
  readonly nowS: () => number
}

const OUTCOME_LABEL: Readonly<Record<string, string>> = {
  feedback_recorded: 'Marked not important', feedback_unavailable: 'Marked not important', approval_recorded: 'Approved',
  test_acknowledged: 'Acknowledged', acknowledged: 'Acknowledged',
}
const TAKEN_LABEL: Readonly<Record<CallbackAction, string>> = { not_important: 'Marked not important', do_it: 'Approved' }

function answerText(r: RedeemResult): string {
  if (r.ok) return OUTCOME_LABEL[r.outcome] ?? 'Done'
  if (r.error === 'already_handled') return `Already handled: ${r.taken === null ? 'done' : TAKEN_LABEL[r.taken]}`
  return r.error === 'expired' ? 'This button has expired' : 'This button is no longer valid'
}

/** Handles one update; never throws for a bad press. */
export async function handleUpdate(deps: TelegramPollerDeps, update: TelegramUpdate): Promise<void> {
  const q = update.callback_query
  if (q === undefined) return
  const chatId = q.message === undefined ? null : String(q.message.chat.id)
  const target = deps.targets.find((t) => t.chat_id === chatId)
  const fromAllowed = target !== undefined && target.allowed_user_ids.includes(String(q.from.id))
  const match = DATA.exec(q.data ?? '')
  if (!fromAllowed) {
    deps.log('[notify] rejected telegram press: not allowed')
    await deps.api.answerCallbackQuery({ id: q.id, text: 'Not allowed' })
    return
  }
  if (match === null) {
    await deps.api.answerCallbackQuery({ id: q.id, text: q.data === 'n1.done' ? 'Already handled' : 'This button is no longer valid' })
    return
  }
  const action: CallbackAction = match[2] === 'd' ? 'do_it' : 'not_important'
  const result = redeemCallback({ db: deps.db, ...deps.redeem }, { nonce: match[1], action, via: 'telegram' })
  deps.log(result.ok
    ? `[notify] pressed #${result.notificationId} ${action} via=telegram outcome=${result.outcome}`
    : `[notify] rejected ${result.error} via=telegram`)
  const text = answerText(result)
  await deps.api.answerCallbackQuery({ id: q.id, text })
  if ((result.ok || result.error === 'already_handled') && q.message !== undefined && chatId !== null) {
    await deps.api.editMessageReplyMarkup({ chatId, messageId: q.message.message_id, keyboard: [[{ text, callback_data: 'n1.done' }]] })
  }
}

export interface PollOnceResult { readonly kind: 'ok' | 'failure' | 'conflict'; readonly updates: number }

/** One getUpdates round from the stored offset; the offset is persisted after each update. */
export async function pollOnce(deps: TelegramPollerDeps, signal: AbortSignal, timeoutS: number = TELEGRAM_POLL_TIMEOUT_S): Promise<PollOnceResult> {
  const offset = Number(getState(deps.db, TELEGRAM_OFFSET_KEY) ?? '0') || 0
  const res = await deps.api.getUpdates({ offset, timeoutS, signal })
  if ('conflict' in res) return { kind: 'conflict', updates: 0 }
  if (isFailure(res)) return { kind: 'failure', updates: 0 }
  for (const update of res) {
    try {
      await handleUpdate(deps, update)
    } catch {
      deps.log('[notify] telegram press handling error')
    }
    setState(deps.db, TELEGRAM_OFFSET_KEY, String(update.update_id + 1), deps.nowS())
  }
  return { kind: 'ok', updates: res.length }
}

/** The poll loop until the signal aborts. Backs off on failures; logs a webhook conflict once. */
export async function runTelegramPoller(deps: TelegramPollerDeps, signal: AbortSignal, sleep: (ms: number, signal: AbortSignal) => Promise<void>): Promise<void> {
  let failures = 0
  let conflictLogged = false
  while (!signal.aborted) {
    const started = performance.now()
    const r = await pollOnce(deps, signal)
    if (signal.aborted) return
    if (r.kind === 'ok') {
      failures = 0
      // A long poll returns early only with updates; an empty early answer would spin.
      if (r.updates === 0 && performance.now() - started < EMPTY_POLL_MIN_MS) await sleep(EMPTY_POLL_MIN_MS, signal)
      continue
    }
    if (r.kind === 'conflict') {
      if (!conflictLogged) deps.log('[notify] telegram getUpdates conflict: a webhook is set on this bot, or another process polls it (deleteWebhook, or stop the other poller)')
      conflictLogged = true
      await sleep(CONFLICT_RETRY_MS, signal)
      continue
    }
    await sleep(BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)], signal)
    failures += 1
  }
}
