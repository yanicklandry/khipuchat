import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { recordFeedback } from '../src/triage/feedback'
import { NO_APPROVAL_OFFER } from '../src/notify/approval-offer'
import { planButtons } from '../src/notify/callback-tokens'
import type { TelegramApi, TelegramUpdate } from '../src/notify/channels/telegram-api'
import { TELEGRAM_OFFSET_KEY, pollOnce, runTelegramPoller, type TelegramPollerDeps } from '../src/notify/telegram-poller'
import { getState } from '../src/notify/state'
import { getNotification, insertNotification } from '../src/notify/store'
import type { TelegramTarget } from '../src/notify/types'
import { BASE_URL, NOW_S, SIGNING_KEY, fileConfig, openArchive, seedExpeditionVerdict, seqRandom } from './fixtures/notify-fixtures'

const target = fileConfig().targets.find((t) => t.id === 'tg') as TelegramTarget
let db: Database.Database
let lines: string[]
beforeEach(() => { db = openArchive(); lines = [] })

function fakeApi(batches: Array<readonly TelegramUpdate[] | 'conflict' | 'fail'>) {
  const calls: Array<[string, unknown]> = []
  let i = 0
  const api: TelegramApi = {
    async sendMessage() { return { messageId: 1 } },
    async getUpdates(input) {
      calls.push(['getUpdates', input.offset])
      const b = batches[i++] ?? []
      if (b === 'conflict') return { conflict: true }
      if (b === 'fail') return { kind: 'transient', retryAfterS: null, detail: 'network', status: null, json: null }
      return b
    },
    async answerCallbackQuery(input) { calls.push(['answer', input.text]) },
    async editMessageReplyMarkup(input) { calls.push(['edit', input.keyboard]) },
  }
  return { api, calls }
}
const deps = (api: TelegramApi): TelegramPollerDeps => ({ db, api, targets: [target], redeem: { recordFeedback, nowS: () => NOW_S }, log: (l) => lines.push(l), nowS: () => NOW_S })

function sentVerdict(): { id: number; data: string; decisionId: number } {
  const { decisionId } = seedExpeditionVerdict()
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `decision:${decisionId}`, decision_id: decisionId, origin: null, urgency: 'high', collapse_key: 'c',
    content: { headline: 'h', summary: 's', platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
    approval: null, open_url: null, status: 'pending', status_reason: null, now: NOW_S,
  }).id
  const plan = planButtons(db, {
    row: getNotification(db, id)!, target, callbacks: { available: true, reason: null }, signingKey: SIGNING_KEY, publicBaseUrl: BASE_URL,
    offer: NO_APPROVAL_OFFER, ttlS: 86400, nowS: NOW_S, random: seqRandom(),
  })
  return { id, decisionId, data: (plan.buttons[0] as { telegramData: string }).telegramData }
}
const press = (updateId: number, data: string, from = 4242, chat = 4242): TelegramUpdate => ({
  update_id: updateId, callback_query: { id: `q${updateId}`, from: { id: from }, data, message: { message_id: 77, chat: { id: chat } } },
})

describe('telegram poller (Req 9.8, 9.9)', () => {
  it('accepts a press from the allowed user, records feedback, answers and replaces the keyboard', async () => {
    const { id, decisionId, data } = sentVerdict()
    const { api, calls } = fakeApi([[press(10, data)]])
    expect(await pollOnce(deps(api), new AbortController().signal)).toEqual({ kind: 'ok', updates: 1 })
    expect(db.prepare('SELECT feedback FROM triage_decisions WHERE id = ?').pluck().get(decisionId)).toBe('not_important')
    expect(getNotification(db, id)).toMatchObject({ action_taken: 'not_important', ack_via: 'telegram' })
    expect(calls).toEqual([['getUpdates', 0], ['answer', 'Marked not important'], ['edit', [[{ text: 'Marked not important', callback_data: 'n1.done' }]]]])
    expect(getState(db, TELEGRAM_OFFSET_KEY)).toBe('11')
    expect(lines).toEqual([`[notify] pressed #${id} not_important via=telegram outcome=feedback_recorded`])
  })

  it('rejects a foreign user or chat without redeeming', async () => {
    const { id, data } = sentVerdict()
    const { api, calls } = fakeApi([[press(1, data, 999), press(2, data, 4242, 555)]])
    await pollOnce(deps(api), new AbortController().signal)
    expect(getNotification(db, id)!.action_taken).toBeNull()
    expect(calls.filter((c) => c[0] === 'answer')).toEqual([['answer', 'Not allowed'], ['answer', 'Not allowed']])
    expect(lines).toEqual(['[notify] rejected telegram press: not allowed', '[notify] rejected telegram press: not allowed'])
  })

  it('answers a repeated press as already handled', async () => {
    const { data } = sentVerdict()
    const { api, calls } = fakeApi([[press(1, data), press(2, data), press(3, 'n1.done')]])
    await pollOnce(deps(api), new AbortController().signal)
    expect(calls.filter((c) => c[0] === 'answer').map((c) => c[1])).toEqual(['Marked not important', 'Already handled: Marked not important', 'Already handled'])
  })

  it('persists the offset across restarts', async () => {
    const { data } = sentVerdict()
    await pollOnce(deps(fakeApi([[press(41, data)]]).api), new AbortController().signal)
    const { api, calls } = fakeApi([[]])
    await pollOnce(deps(api), new AbortController().signal)
    expect(calls[0]).toEqual(['getUpdates', 42])
  })

  it('logs a webhook conflict once and backs off on failures until aborted', async () => {
    const { api } = fakeApi(['conflict', 'conflict', 'fail', 'fail'])
    const ctrl = new AbortController()
    const sleeps: number[] = []
    await runTelegramPoller(deps(api), ctrl.signal, async (ms) => { sleeps.push(ms); if (sleeps.length === 4) ctrl.abort() })
    expect(lines.filter((l) => l.includes('conflict'))).toHaveLength(1)
    expect(sleeps).toEqual([300_000, 300_000, 5_000, 15_000])
  })

  it('pauses after an empty answer that came back early', async () => {
    const { api } = fakeApi([[], []])
    const ctrl = new AbortController()
    const sleeps: number[] = []
    await runTelegramPoller(deps(api), ctrl.signal, async (ms) => { sleeps.push(ms); if (sleeps.length === 2) ctrl.abort() })
    expect(sleeps).toEqual([1_000, 1_000])
  })
})
