// How the sync daemon ends. Once an onnxruntime inference session exists (semantic search
// embeddings), process.exit() kills the process with SIGABRT and
// "libc++abi: ... mutex lock failed: Invalid argument" on macOS: onnxruntime's native state is
// torn down by exit() before Node has released it. Disposing the session first does not help;
// letting the event loop end by itself does. So the daemon releases what would keep the loop
// alive, sets the exit code and lets Node finish, with a short forced exit only if something
// still holds it (a sync cycle stuck past the drain, for example: that exit can still abort).
import type Database from 'better-sqlite3-multiple-ciphers'
import { closeEmbeddings } from './embeddings'
import { terminateOcr } from './ocr'

/** How long the event loop may stay busy after shutdown before the exit is forced. */
export const NATURAL_EXIT_GRACE_MS = 1_000

/** Longest wait for the OCR worker thread to stop. */
export const OCR_STOP_TIMEOUT_MS = 1_000

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Resolves after `ms` or when `work` settles, whichever comes first. Never rejects. */
async function within(work: () => Promise<unknown>, ms: number, what: string, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })
  try {
    await Promise.race([
      Promise.resolve().then(work).then(() => undefined, (err: unknown) => {
        console.error(`${label} ${what} error: ${errorMessage(err)}`)
      }),
      expired,
    ])
  } finally {
    clearTimeout(timer)
  }
}

export interface ReleaseDeps {
  /** Log prefix; default "[sync]". */
  readonly label?: string
  readonly closeEmbeddings?: () => void
  readonly stopOcr?: () => Promise<void>
  readonly ocrTimeoutMs?: number
}

/**
 * Refuses new embedding runs (a late cycle must not load a new ONNX session), stops the OCR
 * worker thread (a live Worker keeps the event loop alive), then closes the archive, if one
 * was opened. Never rejects.
 */
export async function releaseNativeResources(database: Database.Database | null, deps: ReleaseDeps = {}): Promise<void> {
  const label = deps.label ?? '[sync]'
  try {
    (deps.closeEmbeddings ?? closeEmbeddings)()
  } catch (err) {
    console.error(`${label} embeddings close error: ${errorMessage(err)}`)
  }
  await within(deps.stopOcr ?? terminateOcr, deps.ocrTimeoutMs ?? OCR_STOP_TIMEOUT_MS, 'OCR worker stop', label)
  try {
    if (database?.open === true) database.close()
  } catch (err) {
    console.error(`${label} archive close error: ${errorMessage(err)}`)
  }
}

/**
 * One line such as "TCPWrap x2, Timeout": what still holds the event loop. Worker threads
 * are not listed by Node, hence "nothing reported" can still mean a live Worker.
 */
export function describeActiveResources(resources: readonly string[] = process.getActiveResourcesInfo()): string {
  const counts = new Map<string, number>()
  for (const name of resources) counts.set(name, (counts.get(name) ?? 0) + 1)
  if (counts.size === 0) return 'nothing reported, maybe a worker thread'
  return [...counts].map(([name, n]) => (n > 1 ? `${name} x${n}` : name)).join(', ')
}

/**
 * Ends the process with `code` once the event loop is empty, without process.exit().
 * If something still holds the loop after `graceMs`, logs what it is and forces the exit
 * (which may then abort as described above). The fallback timer is unref'd, so it never
 * keeps the process alive itself.
 */
export function endWhenIdle(
  code: number,
  options: { graceMs?: number; exit?: (code: number) => void; label?: string } = {},
): NodeJS.Timeout {
  const graceMs = options.graceMs ?? NATURAL_EXIT_GRACE_MS
  const exit = options.exit ?? ((c: number) => process.exit(c))
  const label = options.label ?? '[sync]'
  process.exitCode = code
  const timer = setTimeout(() => {
    console.error(`${label} still busy ${graceMs / 1000} s after shutdown (${describeActiveResources()}): forcing exit`)
    exit(code)
  }, graceMs)
  timer.unref()
  return timer
}
