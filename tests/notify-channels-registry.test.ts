import { describe, expect, it } from 'vitest'
import { createChannelAdapters } from '../src/notify/channels'
import { createHttpPort } from '../src/notify/channels/http'
import { ALL_SECRETS, fakeFetch, fileConfig, resolvedConfig } from './fixtures/notify-fixtures'

const http = createHttpPort(fakeFetch())

describe('channel set (Req 7.1, 7.2, 7.4, 14.4)', () => {
  it('builds adapters only for channels with available targets', () => {
    const all = createChannelAdapters(resolvedConfig(), http)
    expect([...all.adapters.keys()].sort()).toEqual(['ntfy', 'pushover', 'telegram'])
    expect(all.pushover).not.toBeNull()
    expect(all.telegram).not.toBeNull()

    const noPush = createChannelAdapters(resolvedConfig(fileConfig(), { ...ALL_SECRETS, pushover: null }), http)
    expect([...noPush.adapters.keys()].sort()).toEqual(['ntfy', 'telegram'])
    expect(noPush.pushover).toBeNull()

    const ntfyOnly = createChannelAdapters(resolvedConfig(fileConfig(), { ...ALL_SECRETS, pushover: null, telegramBotToken: null }), http)
    expect([...ntfyOnly.adapters.keys()]).toEqual(['ntfy'])
    expect(ntfyOnly.telegram).toBeNull()

    const tgFile = fileConfig({ targets: { tg: { channel: 'telegram', chat_id: '4242' } }, routing: { critical: ['tg'], default: { together: ['tg'], apart: ['tg'], unknown: ['tg'] } } })
    expect([...createChannelAdapters(resolvedConfig(tgFile), http).adapters.keys()]).toEqual(['telegram'])
    expect([...createChannelAdapters(resolvedConfig(tgFile, { ...ALL_SECRETS, telegramBotToken: null }), http).adapters.keys()]).toEqual([])
  })
})
