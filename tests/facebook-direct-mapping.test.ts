import { describe, it, expect } from 'vitest'
import { chooseChatName, mergeThread, toChat, toMessage } from '../src/platforms/facebook/direct/mapping'
import type { MessageRecord } from '../src/platforms/facebook/direct/spool'

// Synthetic ids and names only.
const base: MessageRecord = { kind: 'message', thread_id: '200', message_id: 'mid.1', sender_id: '200', timestamp_ms: 1_700_000_000_999 }

describe('chooseChatName', () => {
  it('prefers a real candidate, then the stored name, then the contact, then the id', () => {
    expect(chooseChatName('200', 'Group A', 'Old', 'C')).toBe('Group A')
    expect(chooseChatName('200', '200', 'Stored Name', 'C')).toBe('Stored Name')
    expect(chooseChatName('200', null, null, 'Contact Name')).toBe('Contact Name')
    expect(chooseChatName('200', '  ', '200', null)).toBe('200')
  })
})

describe('mergeThread / toChat', () => {
  it('keeps a known name when a later record has none, and uses the contact only for private chats', () => {
    const first = mergeThread(undefined, { kind: 'thread', thread_id: '900', thread_type: 'group', name: 'Trip' })
    const later = mergeThread(first, { kind: 'thread', thread_id: '900' })
    expect(later).toEqual({ type: 'group', name: 'Trip' })
    expect(toChat('900', 'default', { type: 'group', name: null }, null, 'Someone')).toMatchObject({ name: '900', type: 'group' })
    expect(toChat('200', 'work', { type: 'private', name: null }, null, 'Example Friend')).toMatchObject({
      name: 'Example Friend', account: 'work', platform: 'facebook', external_id: '200',
    })
  })
})

describe('toMessage', () => {
  it('maps text, direction, reply and seconds', () => {
    const m = toMessage({ ...base, text: 'hi', is_from_me: true, reply_to: 'mid.0' }, 7, null)
    expect(m).toMatchObject({ external_id: 'mid.1', chat_id: 7, type: 'text', is_sender: 1, reply_to_external_id: 'mid.0', timestamp: 1_700_000_000 })
  })
  it('classifies images and other content, and falls back to the contact name', () => {
    expect(toMessage({ ...base, images: [{ path: '/a.jpg' }] }, 1, null).type).toBe('image')
    const other = toMessage({ ...base, other: 'video' }, 1, 'Example Friend')
    expect(other).toMatchObject({ type: 'other', text: null, sender_name: 'Example Friend' })
  })
})
