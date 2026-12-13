import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createHttpPort } from '../src/notify/channels/http'
import { createTelegramApi } from '../src/notify/channels/telegram-api'
import { createTelegramAdapter, telegramKeyboard } from '../src/notify/channels/telegram'
import type { ChannelMessage, TelegramTarget } from '../src/notify/types'
import { fakeFetch, fileConfig, happyChannels } from './fixtures/notify-fixtures'

const target = fileConfig().targets.find((t) => t.id === 'tg') as TelegramTarget
const msg = (over: Partial<ChannelMessage> = {}): ChannelMessage => ({ title: 'T', body: 'B', urgency: 'normal', openUrl: null, menuUrl: null, buttons: [], tag: 'khipu-n1', ...over })
const BUTTONS: ChannelMessage['buttons'] = [
  { kind: 'open', label: 'Open', url: 'https://acme.slack.com/x' },
  { kind: 'action', action: 'do_it', label: 'Do it', url: null, telegramData: 'n1.AAAA.d' },
  { kind: 'action', action: 'not_important', label: 'Not important', url: null, telegramData: 'n1.AAAA.x' },
]

describe('telegram bot (Req 2.2, 7.4)', () => {
  it('sends plain text with link previews off, silent for low urgency, with the keyboard', async () => {
    const f = fakeFetch(happyChannels)
    const tg = createTelegramAdapter(createTelegramApi(createHttpPort(f), '123:tok'))
    expect(await tg.send(target, msg({ buttons: BUTTONS }))).toEqual({ ok: true, providerRef: '4242:77', receipt: null })
    await tg.send(target, msg({ urgency: 'low' }))
    expect(f.requests[0]!.url).toBe('https://api.telegram.org/bot123:tok/sendMessage')
    expect(JSON.parse(f.requests[0]!.body!)).toEqual({
      chat_id: '4242', text: 'T\n\nB', disable_notification: false, link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: 'Open', url: 'https://acme.slack.com/x' }], [{ text: 'Do it', callback_data: 'n1.AAAA.d' }, { text: 'Not important', callback_data: 'n1.AAAA.x' }]] },
    })
    expect(JSON.parse(f.requests[1]!.body!)).toMatchObject({ disable_notification: true, reply_markup: { inline_keyboard: [] } })
    expect(telegramKeyboard(msg())).toEqual([])
  })

  it('honours retry_after and never puts the token in a failure detail', async () => {
    const f = fakeFetch(() => ({ status: 429, json: { ok: false, parameters: { retry_after: 17 } } }))
    const res = await createTelegramAdapter(createTelegramApi(createHttpPort(f), '123:tok')).send(target, msg())
    expect(res).toEqual({ ok: false, kind: 'transient', retryAfterS: 17, detail: 'http 429' })
    const bad = await createTelegramAdapter(createTelegramApi(createHttpPort(fakeFetch(() => ({ status: 400, json: { ok: false, description: 'chat not found' } }))), '123:tok')).send(target, msg())
    expect(bad).toEqual({ ok: false, kind: 'permanent', retryAfterS: null, detail: 'http 400' })
  })

  it('long-polls callback queries only, reports a conflict, answers and edits', async () => {
    const f = fakeFetch((req, i) => {
      if (req.url.endsWith('/getUpdates')) return i === 0 ? { json: { ok: true, result: [{ update_id: 5 }] } } : { status: 409, json: { ok: false } }
      return { json: { ok: true, result: true } }
    })
    const api = createTelegramApi(createHttpPort(f), '123:tok')
    const signal = new AbortController().signal
    expect(await api.getUpdates({ offset: 3, timeoutS: 25, signal })).toEqual([{ update_id: 5 }])
    expect(JSON.parse(f.requests[0]!.body!)).toEqual({ offset: 3, timeout: 25, allowed_updates: ['callback_query'] })
    expect(await api.getUpdates({ offset: 6, timeoutS: 25, signal })).toEqual({ conflict: true })
    await api.answerCallbackQuery({ id: 'q1', text: 'x'.repeat(300) })
    expect(JSON.parse(f.requests[2]!.body!)).toEqual({ callback_query_id: 'q1', text: 'x'.repeat(200) })
    await api.editMessageReplyMarkup({ chatId: '4242', messageId: 77, keyboard: [[], []] })
    expect(JSON.parse(f.requests[3]!.body!)).toEqual({ chat_id: '4242', message_id: 77, reply_markup: { inline_keyboard: [] } })
  })

  it('never imports the Telegram sync client from notifier code', () => {
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name)
        if (statSync(p).isDirectory()) walk(p)
        else if (p.endsWith('.ts')) files.push(p)
      }
    }
    walk(join(__dirname, '../src/notify'))
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/from ['"][^'"]*(platforms\/telegram|telegram\/client|gramjs|['"]telegram['"])/)
    }
  })
})
