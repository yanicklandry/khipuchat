/**
 * Per-chat failures of an incremental sync (a full sync throws it only when its failures
 * could not be recorded, see beginBackfillRun). The run still syncs every other chat,
 * then rejects, so the account sync time is not advanced (the daemon writes it only
 * when the adapter call resolves, decision D1, and `khipu sync` only on success).
 * The next run then re-reads from the old sync time and retries the failed chats;
 * resolving instead would let later runs filter out the messages those chats missed.
 */
export class ChatSyncFailedError extends Error {
  constructor(readonly platform: string, readonly failedChats: readonly string[]) {
    const shown = failedChats.slice(0, 5).join(', ')
    const more = failedChats.length > 5 ? ` and ${failedChats.length - 5} more` : ''
    super(
      `[${platform}] ${failedChats.length} chat(s) failed to sync (${shown}${more}); ` +
      'the sync time must not advance, so the next run retries them',
    )
    this.name = 'ChatSyncFailedError'
  }
}

/** Rejects the run when any chat failed; call it after every chat was attempted. */
export function failIfChatsFailed(platform: string, failedChats: readonly string[]): void {
  if (failedChats.length > 0) throw new ChatSyncFailedError(platform, failedChats)
}
