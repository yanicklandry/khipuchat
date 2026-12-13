// The channel set for a resolved configuration (Req 7.1, 7.2, 7.4, 14.4): adapters only for
// channels with at least one available target, plus the Pushover receipt calls and the
// Telegram API when present.
import type { ResolvedNotifyConfig } from '../config'
import type { ChannelAdapter, ChannelKind } from '../types'
import type { HttpPort } from './http'
import { createNtfyAdapter } from './ntfy'
import { createPushoverAdapter, type PushoverReceipts } from './pushover'
import { createTelegramAdapter } from './telegram'
import { createTelegramApi, type TelegramApi } from './telegram-api'

export interface ChannelSet {
  readonly adapters: ReadonlyMap<ChannelKind, ChannelAdapter>
  readonly pushover: PushoverReceipts | null
  readonly telegram: TelegramApi | null
}

export function createChannelAdapters(config: ResolvedNotifyConfig, http: HttpPort, log?: (line: string) => void): ChannelSet {
  const used = new Set(config.targets.filter((t) => t.available).map((t) => t.channel))
  const adapters = new Map<ChannelKind, ChannelAdapter>()
  let pushover: PushoverReceipts | null = null
  let telegram: TelegramApi | null = null
  if (used.has('ntfy')) adapters.set('ntfy', createNtfyAdapter(http, config.secrets.ntfyToken))
  if (used.has('pushover') && config.secrets.pushover !== null) {
    const p = createPushoverAdapter(http, config.secrets.pushover, { log })
    adapters.set('pushover', p)
    pushover = p
  }
  if (used.has('telegram') && config.secrets.telegramBotToken !== null) {
    telegram = createTelegramApi(http, config.secrets.telegramBotToken)
    adapters.set('telegram', createTelegramAdapter(telegram))
  }
  return { adapters, pushover, telegram }
}
