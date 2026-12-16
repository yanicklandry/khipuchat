// How one-shot commands end: `khipu sync <platform>`, `khipu index`, the query CLI, `khipu ask`
// and plugin syncs. Same cause as the daemon's exit (src/daemon-exit.ts): once the embedding
// model (onnxruntime) is loaded, process.exit() kills the process with SIGABRT and
// "libc++abi: ... mutex lock failed". So a command's main returns its exit code instead of
// calling process.exit(); runCli then refuses new embedding runs, stops the OCR worker, closes
// the archive, sets process.exitCode and lets Node end. If something still holds the event
// loop (a client a platform left open), the exit is forced after a short grace and what held
// it is logged: a command never hangs because of this.
//
// Not for servers (mcp, web, ingress, a listener that runs until stopped): their main resolves
// while they keep serving, and runCli would close the archive under them.
import { currentDb } from './db'
import { endWhenIdle, releaseNativeResources } from './daemon-exit'
import { MissingCredentialsError } from './platforms/missing-credentials'

export type CliMain = () => Promise<number | void>

export interface RunCliOptions {
  /** What a thrown error prints; default `defaultFormatError`. */
  readonly formatError?: (err: unknown) => unknown
  /** Log prefix of the release and forced-exit lines; default "[khipu]". */
  readonly label?: string
  /** Test seam: releases the model, OCR worker and archive. */
  readonly release?: () => Promise<void>
  /** Test seam: ends the process with the code (default endWhenIdle). */
  readonly end?: (code: number) => void
}

/**
 * A missing credential prints its one line ("[discord] DISCORD_TOKEN is not set. ..."), as the
 * adapters did before they threw; any other error prints whole, with its stack.
 */
export function defaultFormatError(err: unknown): unknown {
  if (err instanceof MissingCredentialsError) return `[${err.platform}] ${err.message}`
  return err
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
  ;(options.end ?? ((c: number) => { endWhenIdle(c, { label }) }))(code)
  return code
}
