import { describe, it, expect } from 'vitest'
import { chatTypeFor, mapChat, mapMessage, messageTypeFor, senderNameFor, hashStr } from '../src/platforms/slack/mapping'
import * as syncModule from '../src/platforms/slack/sync'
import { channel, dm, msg } from './helpers/fake-slack'

describe('Slack mapping', () => {
  it('maps chat types', () => {
    expect(chatTypeFor(channel('C1', 'general'))).toBe('channel')
    expect(chatTypeFor(channel('G1', 'secret', { is_private: true, is_group: true, is_channel: false }))).toBe('channel')
    expect(chatTypeFor(dm('D1', 'U1'))).toBe('private')
    expect(chatTypeFor({ id: 'G2', name: 'mpdm-a--b', is_im: false, is_mpim: true, is_archived: false })).toBe('group')
  })

  it('names DMs after the resolved counterpart, else the user ID', () => {
    expect(mapChat(dm('D1', 'U1'), 'acme', 'Alice')).toMatchObject({ name: 'Alice', type: 'private', account: 'acme', platform: 'slack' })
    expect(mapChat(dm('D1', 'U1'), 'acme').name).toBe('U1')
    expect(mapChat(channel('C1', 'general'), 'acme', 'ignored').name).toBe('general')
  })

  it('marks messages by the signed-in user as sent by me', () => {
    expect(mapMessage(msg('1.000001', 'hi', { user: 'USELF' }), 1, 'me', 'USELF').is_sender).toBe(1)
    expect(mapMessage(msg('1.000001', 'hi', { user: 'U2' }), 1, 'x', 'USELF').is_sender).toBe(0)
  })

  it('links thread replies to their parent but not the parent itself', () => {
    expect(mapMessage(msg('2.000000', 'r', { thread_ts: '1.000000' }), 1, null).reply_to_external_id).toBe('1.000000')
    expect(mapMessage(msg('1.000000', 'p', { thread_ts: '1.000000', reply_count: 2 }), 1, null).reply_to_external_id).toBeNull()
  })

  it('uses the bot or integration name as the sender', () => {
    const bot = msg('1.0', 'deploy done', { subtype: 'bot_message', user: undefined, bot_id: 'B1', bot_profile: { name: 'CI Bot' } })
    expect(senderNameFor(bot, null)).toBe('CI Bot')
    expect(senderNameFor({ ...bot, bot_profile: undefined, username: 'webhook' }, null)).toBe('webhook')
    expect(mapMessage(bot, 1, senderNameFor(bot, null)).sender_id).toBe('B1')
    expect(senderNameFor(msg('1.0', 'x', { user: 'U9' }), null)).toBe('U9')
  })

  it('stores content subtypes as text and system subtypes as other', () => {
    for (const subtype of [undefined, 'thread_broadcast', 'bot_message', 'file_share', 'me_message']) {
      expect(messageTypeFor(msg('1.0', 'body', { subtype }))).toBe('text')
    }
    for (const subtype of ['channel_join', 'channel_leave', 'channel_topic']) {
      expect(messageTypeFor(msg('1.0', 'joined', { subtype }))).toBe('other')
    }
    expect(messageTypeFor(msg('1.0', ''))).toBe('other')
  })

  it('keeps the mapping exports available from the sync module', () => {
    expect(syncModule.hashStr).toBe(hashStr)
    expect(syncModule.mapChat).toBe(mapChat)
    expect(syncModule.mapMessage).toBe(mapMessage)
  })
})
