import { describe, it, expect } from 'vitest'
import { ChatSyncFailedError, failIfChatsFailed } from '../src/platforms/chat-sync-failures'

describe('failIfChatsFailed', () => {
  it('does nothing when no chat failed', () => {
    expect(() => failIfChatsFailed('signal', [])).not.toThrow()
  })

  it('throws ChatSyncFailedError carrying the platform and every failed chat', () => {
    let caught: unknown
    try { failIfChatsFailed('facebook', ['a', 'b']) } catch (err) { caught = err }
    expect(caught).toBeInstanceOf(ChatSyncFailedError)
    expect(caught).toMatchObject({ name: 'ChatSyncFailedError', platform: 'facebook', failedChats: ['a', 'b'] })
    expect((caught as Error).message).toBe(
      '[facebook] 2 chat(s) failed to sync (a, b); the sync time was not advanced, so the next run retries them',
    )
  })

  it('names at most five chats in the message but keeps them all on the error', () => {
    const chats = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']
    const err = new ChatSyncFailedError('telegram', chats)
    expect(err.message).toContain('7 chat(s) failed to sync (c1, c2, c3, c4, c5 and 2 more)')
    expect(err.failedChats).toEqual(chats)
  })
})
