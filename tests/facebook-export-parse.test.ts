import { describe, it, expect } from 'vitest'
import {
  exportMessageId,
  fixMojibake,
  ownerFromParticipants,
  ownerFromProfile,
  parseConversation,
  threadKeyFrom,
} from '../src/platforms/facebook/export/parse'

// Synthetic names and texts only. Facebook writes UTF-8 bytes as \u00XX code points:
const mojibake = (s: string): string => Buffer.from(s, 'utf8').toString('latin1')

describe('fixMojibake', () => {
  it('repairs double-encoded accents and emoji and leaves correct text alone', () => {
    expect(fixMojibake(mojibake('Café crème 🎉'))).toBe('Café crème 🎉')
    expect(fixMojibake('plain')).toBe('plain')
    expect(fixMojibake('Café')).toBe('Café') // a real é, not mojibake: invalid UTF-8 bytes, kept
    expect(fixMojibake('déjà 🎉')).toBe('déjà 🎉')
  })
})

describe('parseConversation: DYI shape', () => {
  const dyi = {
    participants: [{ name: mojibake('Amélie Example') }, { name: 'Owner Example' }],
    messages: [
      { sender_name: 'Owner Example', timestamp_ms: 1_700_000_002_000, content: 'see you' },
      { sender_name: mojibake('Amélie Example'), timestamp_ms: 1_700_000_001_000, photos: [{ uri: 'your_facebook_activity/messages/inbox/amelieexample_1234567890/photos/1.jpg' }] },
      { sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_500, is_unsent: true },
      { sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_400, videos: [{ uri: 'x.mp4' }] },
      { sender_name: 'Owner Example', timestamp_ms: 1_700_000_000_300 },
    ],
    title: mojibake('Amélie Example'),
    is_still_participant: true,
    thread_path: 'inbox/amelieexample_1234567890',
  }

  it('reads participants, title, messages and the thread id', () => {
    const c = parseConversation(dyi, 'your_facebook_activity/messages/inbox/amelieexample_1234567890/message_1.json')!
    expect(c).toMatchObject({ threadKey: '1234567890', title: 'Amélie Example', type: 'private', shape: 'dyi' })
    expect(c.participants).toEqual(['Amélie Example', 'Owner Example'])
    expect(c.messages).toHaveLength(3)
    expect(c.messages[1]).toMatchObject({ senderName: 'Amélie Example', text: null, photos: [expect.stringContaining('photos/1.jpg')] })
    expect(c.messages[2]).toMatchObject({ other: true, text: null })
  })

  it('treats more than two participants or a group thread_type as a group', () => {
    expect(parseConversation({ ...dyi, participants: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] }, 'x/message_1.json')!.type).toBe('group')
    expect(parseConversation({ ...dyi, thread_type: 'RegularGroup' }, 'x/message_1.json')!.type).toBe('group')
  })
})

describe('parseConversation: secure-storage shape', () => {
  it('accepts camelCase fields, string participants and second timestamps', () => {
    const c = parseConversation(
      {
        participants: ['Owner Example', 'Friend Example'],
        threadName: 'Friend Example',
        messages: [
          { senderName: 'Friend Example', timestamp: 1_700_000_000, text: 'encrypted hello' },
          { senderName: 'Owner Example', timestamp: 1_700_000_100_000, media: [{ uri: 'media/abc.png' }, { uri: 'media/clip.mp4' }] },
          { senderName: 'Owner Example', timestamp: 1_700_000_200_000, isUnsent: true, text: 'gone' },
        ],
      },
      'secure_storage/friendexample/messages.json',
    )!
    expect(c).toMatchObject({ shape: 'secure', title: 'Friend Example', type: 'private', threadKey: 'export:secure_storage/friendexample' })
    expect(c.messages[0]).toMatchObject({ timestampMs: 1_700_000_000_000, text: 'encrypted hello' })
    expect(c.messages[1]).toMatchObject({ photos: ['media/abc.png'], other: true })
    expect(c.messages).toHaveLength(2)
  })

  it('returns null for files that are not conversations', () => {
    expect(parseConversation({ profile_v2: {} }, 'p.json')).toBeNull()
    expect(parseConversation([], 'a.json')).toBeNull()
    expect(parseConversation({ messages: [] }, 'a.json')).toBeNull()
  })
})

describe('owner detection and ids', () => {
  it('finds the owner from the profile or the common participant', () => {
    expect(ownerFromProfile({ profile_v2: { name: { full_name: mojibake('Zoë Owner') } } })).toBe('Zoë Owner')
    const conv = (people: string[]) => parseConversation({ participants: people.map((name) => ({ name })), messages: [], thread_path: 'inbox/x_1234567' }, 'a/message_1.json')!
    expect(ownerFromParticipants([conv(['Me', 'A']), conv(['B', 'Me']), conv(['Me', 'C', 'D'])])).toBe('Me')
    expect(ownerFromParticipants([conv(['Me', 'A'])])).toBeNull()
  })

  it('builds stable thread keys and message ids', () => {
    expect(threadKeyFrom('inbox/someone_9876543210', 'x')).toBe('9876543210')
    expect(threadKeyFrom(null, 'secure/x')).toBe('export:secure/x')
    const m = { id: null, senderName: 'A', timestampMs: 1, text: 'hi', photos: [], other: false }
    expect(exportMessageId('t', m, 0)).toBe(exportMessageId('t', { ...m }, 0))
    expect(exportMessageId('t', m, 0)).not.toBe(exportMessageId('t', m, 1))
    expect(exportMessageId('t', m, 0)).toMatch(/^export:[0-9a-f]{32}$/)
  })
})
