// How one-shot commands end: `khipu sync <platform>`, `khipu index`, the query CLI, `khipu ask`
// and plugin syncs. They end the way the daemon does (src/daemon-exit.ts): a command's main
// returns its exit code instead of calling process.exit(); runCli then refuses new embedding
// runs, stops the OCR worker, closes the archive, waits for stdout and stderr to be written,
// sets process.exitCode and lets Node end. Ending naturally lets work main started without
// awaiting it finish, and turns a handle a command leaked into a logged line: if something
// still holds the event loop (a client a platform left open), the exit is forced after a short
// grace and what held it is logged, so a command never hangs because of this. (Written in
// PR #31 to avoid the onnxruntime 1.21 exit abort, which 1.30 no longer has; see
// src/daemon-exit.ts.)
//
// Not for servers (mcp, web, ingress, a listener that runs until stopped): their main resolves
// while they keep serving, and runCli would close the archive under them.
import { currentDb } from './db'
import { endWhenIdle, releaseNativeResources } from './daemon-exit'
import { MissingCredentialsError } from './platforms/missing-credentials'
import { AccountsSyncFailedError } from './sync-runner-errors'

export type CliMain = () => Promise<number | void>

export interface RunCliOptions {
  /** What a thrown error prints; default `defaultFormatError`. */
  readonly formatError?: (err: unknown) => unknown
  /** Log prefix of the release and forced-exit lines; default "[khipu]". */
  readonly label?: string
  /** Test seam: refuses new embedding runs, stops the OCR worker, closes the archive. */
  readonly release?: () => Promise<void>
  /** Test seam: ends the process with the code (default endWhenIdle). */
  readonly end?: (code: number) => void
  /** Test seam: waits until stdout and stderr have written everything (default flushOutput). */
  readonly flush?: () => Promise<void>
}

/**
 * A missing credential prints its one line ("[discord] DISCORD_TOKEN is not set. ..."), as the
 * adapters did before they threw; any other error prints whole, with its stack.
 */
export function defaultFormatError(err: unknown): unknown {
  if (err instanceof MissingCredentialsError) return `[${err.platform}] ${err.message}`
  // Its message already lists each account's error; the stack of the summary says nothing.
  if (err instanceof AccountsSyncFailedError) return err.message
  return err
}

const FLUSH_POLL_MS = 20

/**
 * Resolves once nothing is left to write on `streams`. Output to a pipe is asynchronous: a
 * slow reader (`khipu search ... | less`) can leave writes pending, and the forced exit of
 * endWhenIdle would drop them. Waits as long as a natural end would; the polling timer is
 * ref'd only while something is still pending, so it adds nothing to an idle process.
 */
export async function flushOutput(streams: ReadonlyArray<{ readonly writableLength: number }> = [process.stdout, process.stderr]): Promise<void> {
  while (streams.some((stream) => stream.writableLength > 0)) {
    await new Promise((resolve) => setTimeout(resolve, FLUSH_POLL_MS))
  }
}

/** The code main left in process.exitCode (a number or a numeric string), else 0. */
function pendingExitCode(): number {
  const code = Number(process.exitCode ?? 0)
  return Number.isInteger(code) ? code : 1
}

/**
 * Runs `main` and ends the process without process.exit(). The exit code is what main returns,
 * else what it set in process.exitCode, else 0; 1 when main throws (the error is printed).
 * Resolves with that code once the release is done.
 */
export async function runCli(main: CliMain, options: RunCliOptions = {}): Promise<number> {
  const label = options.label ?? '[khipu]'
  let code: number
  try {
    const result = await main()
    code = typeof result === 'number' ? result : pendingExitCode()
  } catch (err) {
    console.error((options.formatError ?? defaultFormatError)(err))
    code = 1
  }
  await (options.release ?? (() => releaseNativeResources(currentDb(), { label })))()
  // The forced-exit grace starts once the output is written, so it can never cut it short.
  await (options.flush ?? flushOutput)()
  ;(options.end ?? ((c: number) => { endWhenIdle(c, { label }) }))(code)
  return code
}
