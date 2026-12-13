// The Telegram channel adapter (Req 2.2, 7.4): plain text (title, blank line, body; no
// parse_mode), link previews off, silent for low urgency, inline keyboard with Open on row 1
// and Do it / Not important on row 2.
import { URGENCY_PRIORITY, type ChannelAdapter, type ChannelMessage, type SendOutcome } from '../types'
import { isFailure } from './http'
import type { TelegramApi, TelegramButton } from './telegram-api'

export const TELEGRAM_TEXT_MAX = 4096

export function telegramKeyboard(m: ChannelMessage): TelegramButton[][] {
  const open: TelegramButton[] = []
  const actions: TelegramButton[] = []
  for (const b of m.buttons) {
    if (b.kind === 'open') open.push({ text: 'Open', url: b.url })
    else if (b.telegramData !== null) actions.push({ text: b.label, callback_data: b.telegramData })
  }
  return [open, actions].filter((row) => row.length > 0)
}

export function createTelegramAdapter(api: TelegramApi): ChannelAdapter {
  return {
    channel: 'telegram',
    async send(target, message): Promise<SendOutcome> {
      if (target.channel !== 'telegram') return { ok: false, kind: 'permanent', retryAfterS: null, detail: 'wrong channel' }
      const text = `${message.title}\n\n${message.body}`.slice(0, TELEGRAM_TEXT_MAX)
      const res = await api.sendMessage({ chatId: target.chat_id, text, silent: URGENCY_PRIORITY[message.urgency].telegramSilent, keyboard: telegramKeyboard(message) })
      if (isFailure(res)) return { ok: false, kind: res.kind, retryAfterS: res.retryAfterS, detail: res.detail }
      return { ok: true, providerRef: `${target.chat_id}:${res.messageId}`, receipt: null }
    },
  }
}
