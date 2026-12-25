/**
 * Takes the queued messages from the signal-cli daemon with bounded `receive`
 * requests.
 *
 * signal-cli acknowledges a message to the Signal server before it answers, so
 * whatever is returned here exists nowhere else on the server: the caller must
 * store it or keep it (cli-pending.ts). A refused or failed request is returned,
 * not thrown, next to what did arrive, so nothing already taken is dropped.
 *
 * It asks for a limited number at a time, so that the caller stores each batch
 * before the next one is taken: after days offline the queue can be long.
 *
 * Wire facts, from the signal-cli 0.14.11 source (ReceiveCommand.java,
 * JsonReceiveMessageHandler.java, ManagerImpl.java):
 * - With `--receive-mode=manual` the result is an array of
 *   `{ account, envelope?, exception? }`.
 * - In the default mode (on-start) the daemon is already receiving, and refuses
 *   with code -1 "Receive command cannot be used if messages are already being
 *   received."
 */

import type { SignalCliClient } from './cli-types'

export const IMPORT_COMMAND = 'khipu import signal-daemon-log'

export const BATCH_SIZE = 200

const ALREADY_RECEIVING = /already being received|already receiving/i

/** One line (the sync log and `khipu doctor` read single lines), the fix first. */
export function receiveError(cause: string): Error {
  const reason = cause.replace(/\s+/g, ' ').trim().replace(/\.$/, '')
  if (ALREADY_RECEIVING.test(reason)) {
    return new Error(
      '[signal] signal-cli refused to hand over messages: start its daemon with --receive-mode=manual, or messages ' +
        `that arrive between two syncs are not stored. Recover them with "${IMPORT_COMMAND}". ` +
        `(${reason}. With the option already set, another khipu sync was receiving at that moment.)`,
    )
  }
  return new Error(
    `[signal] signal-cli could not receive messages: ${reason}. If its daemon keeps a log, "${IMPORT_COMMAND}" ` +
      'recovers any message it had already taken.',
  )
}

/** `{}` is how signal-cli answers when a command wrote no result. */
function isEmptyAnswer(result: unknown): boolean {
  return result === undefined || result === null || (typeof result === 'object' && Object.keys(result).length === 0)
}

/** A failure to decrypt or a server notice: signal-cli reports it without any envelope to store. */
function hasNoEnvelope(item: unknown): boolean {
  return typeof item === 'object' && item !== null && 'exception' in item && !('envelope' in item)
}

/**
 * Hands every queued message to `store`, one batch at a time, as raw items still
 * to be read with extractEnvelope. Returns why the daemon could not, or null.
 * When `store` answers false (it could not store them all) no more are taken:
 * the rest is safer on the Signal server.
 */
export async function drainReceive(
  client: SignalCliClient,
  timeoutSeconds: number,
  store: (items: readonly unknown[]) => boolean,
): Promise<Error | null> {
  let arrived: unknown[] = []
  const flush = (): boolean => {
    const batch = arrived
    arrived = []
    return batch.length === 0 || store(batch)
  }
  // Only a daemon in the default mode pushes messages to a connected client.
  client.onReceive((env) => arrived.push(env))
  for (;;) {
    let result: unknown
    try {
      result = await client.request<unknown>('receive', { timeout: timeoutSeconds, maxMessages: BATCH_SIZE })
    } catch (err) {
      flush()
      return receiveError(err instanceof Error ? err.message : String(err))
    }
    const isList = Array.isArray(result)
    if (isList) arrived.push(...(result as unknown[]).filter((item) => !hasNoEnvelope(item)))
    else if (!isEmptyAnswer(result)) arrived.push(result)
    const stored = flush()
    if (!isList) return isEmptyAnswer(result) ? null : receiveError('unexpected answer to "receive" (not a list)')
    // The limit also counts messages signal-cli takes but does not hand over, so a full batch may look smaller.
    if (!stored || (result as unknown[]).length < BATCH_SIZE / 2) return null
  }
}
