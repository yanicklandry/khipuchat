/**
 * Catch-up for messages sent while khipuchat was not connected. Zalo does not push
 * them on connect; it returns them only when asked, oldest first, a page at a time.
 */

/** Direct messages; the value of ThreadType.User in zca-js. */
const USER_THREADS = 0

export interface RawMissedMessage {
  data: { msgId: string; ts: string; content: unknown }
}

export interface MissedMessagesListener<M extends RawMissedMessage> {
  /** The socket accepts requests from this event on, not from 'connected'. */
  on(event: 'cipher_key', cb: () => void): void
  on(event: 'old_messages', cb: (messages: M[], threadType: number) => void): void
  /** Messages after `lastMsgId`, or all those Zalo still holds when it is null. */
  requestOldMessages(threadType: number, lastMsgId?: string | null): void
}

/** A deletion notice, which the live 'message' event never delivers either. */
function isDeletion(message: RawMissedMessage): boolean {
  const { content } = message.data
  return typeof content === 'object' && content !== null && Object.hasOwn(content, 'deleteMsg')
}

/** The newest message of a page; the later one when two share a time. */
function newestOf<M extends RawMissedMessage>(messages: M[]): M {
  return messages.reduce((best, m) => (Number(m.data.ts) >= Number(best.data.ts) ? m : best))
}

/**
 * Asks for the missed direct messages once connected and passes each to `deliver`,
 * page after page until Zalo answers with an empty one. `isComplete` is false until then.
 */
export function catchUpOnMissedMessages<M extends RawMissedMessage>(
  listener: MissedMessagesListener<M>,
  deliver: (message: M) => void,
): { isComplete(): boolean } {
  const seen = new Set<string>()
  let requested = false
  let complete = false

  listener.on('cipher_key', () => {
    if (requested) return
    requested = true
    listener.requestOldMessages(USER_THREADS, null)
  })

  listener.on('old_messages', (messages, threadType) => {
    if (threadType !== USER_THREADS) return
    if (messages.length === 0) {
      complete = true
      return
    }
    const unseen = messages.filter((m) => !seen.has(m.data.msgId))
    // A repeated page: asking again would loop, and newer messages may remain, so the
    // catch-up stays incomplete.
    if (unseen.length === 0) return
    for (const message of unseen) {
      seen.add(message.data.msgId)
      if (!isDeletion(message)) deliver(message)
    }
    listener.requestOldMessages(USER_THREADS, newestOf(unseen).data.msgId)
  })

  return { isComplete: () => complete }
}
