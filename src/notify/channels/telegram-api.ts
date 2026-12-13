// Raw Telegram Bot API calls with the dedicated notification bot token (Req 7.4, 9.8). Never
// the Telegram sync session. The URL contains the token, so it never reaches a log line or a
// failure detail.
import { isFailure, type HttpFailure, type HttpPort } from './http'

export type TelegramButton = { readonly text: string; readonly url: string } | { readonly text: string; readonly callback_data: string }
export interface TelegramUpdate {
  readonly update_id: number
  readonly callback_query?: {
    readonly id: string; readonly from: { readonly id: number }; readonly data?: string
    readonly message?: { readonly message_id: number; readonly chat: { readonly id: number } }
  }
}
export interface TelegramApi {
  sendMessage(input: { readonly chatId: string; readonly text: string; readonly silent: boolean; readonly keyboard: readonly (readonly TelegramButton[])[] }): Promise<{ readonly messageId: number } | HttpFailure>
  getUpdates(input: { readonly offset: number; readonly timeoutS: number; readonly signal: AbortSignal }): Promise<readonly TelegramUpdate[] | HttpFailure | { readonly conflict: true }>
  answerCallbackQuery(input: { readonly id: string; readonly text: string }): Promise<void>
  editMessageReplyMarkup(input: { readonly chatId: string; readonly messageId: number; readonly keyboard: readonly (readonly TelegramButton[])[] }): Promise<void>
}

export const TELEGRAM_API = 'https://api.telegram.org'

type Envelope = { ok?: unknown; result?: unknown; parameters?: { retry_after?: unknown } }

/** Telegram puts the flood wait in the body (parameters.retry_after); prefer it over the header. */
function withRetryAfter(f: HttpFailure): HttpFailure {
  const env = (typeof f.json === 'object' && f.json !== null ? f.json : {}) as Envelope
  const ra = Number(env.parameters?.retry_after)
  return Number.isFinite(ra) && ra > 0 ? { ...f, kind: 'transient', retryAfterS: Math.min(3600, Math.ceil(ra)) } : f
}

export function createTelegramApi(http: HttpPort, botToken: string): TelegramApi {
  const url = (method: string): string => `${TELEGRAM_API}/bot${botToken}/${method}`
  const call = async (method: string, json: unknown, extra: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<unknown> => {
    const res = await http.request({ method: 'POST', url: url(method), json, ...extra })
    if (isFailure(res)) return withRetryAfter(res)
    const env = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as Envelope
    if (env.ok !== true) return { kind: 'permanent', retryAfterS: null, detail: 'telegram not ok', status: res.status, json: null } satisfies HttpFailure
    return env.result
  }
  const markup = (keyboard: readonly (readonly TelegramButton[])[]): unknown => ({ inline_keyboard: keyboard.filter((row) => row.length > 0) })
  return {
    async sendMessage(input) {
      const result = await call('sendMessage', {
        chat_id: input.chatId, text: input.text, disable_notification: input.silent,
        link_preview_options: { is_disabled: true }, reply_markup: markup(input.keyboard),
      })
      if (isFailure(result)) return result
      const id = (result as { message_id?: unknown } | null)?.message_id
      return typeof id === 'number' ? { messageId: id } : { kind: 'permanent', retryAfterS: null, detail: 'no message id', status: null, json: null }
    },
    async getUpdates(input) {
      const result = await call('getUpdates', { offset: input.offset, timeout: input.timeoutS, allowed_updates: ['callback_query'] },
        { signal: input.signal, timeoutMs: (input.timeoutS + 10) * 1000 })
      if (isFailure(result)) return result.status === 409 ? { conflict: true } : result
      return Array.isArray(result) ? (result as TelegramUpdate[]) : []
    },
    async answerCallbackQuery(input) {
      await call('answerCallbackQuery', { callback_query_id: input.id, text: input.text.slice(0, 200) })
    },
    async editMessageReplyMarkup(input) {
      await call('editMessageReplyMarkup', { chat_id: input.chatId, message_id: input.messageId, reply_markup: markup(input.keyboard) })
    },
  }
}
