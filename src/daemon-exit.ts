// How the sync daemon ends. Once an onnxruntime inference session exists (semantic search
// embeddings), process.exit() kills the process with SIGABRT and
// "libc++abi: ... mutex lock failed: Invalid argument" on macOS: onnxruntime's native state is
// torn down by exit() before Node has released it. Releasing the session first does not help;
// letting the event loop end by itself does. So the daemon releases what it holds, sets the
// exit code and lets Node finish, with a short forced exit only if something keeps it alive.
import type Database from 'better-sqlite3-multiple-ciphers'
import { releaseEmbeddings } from './embeddings'

/** How long the event loop may stay busy after shutdown before the exit is forced. */
export const NATURAL_EXIT_GRACE_MS = 2_000

/** Longest wait for the embedding session to be released. */
export const RELEASE_TIMEOUT_MS = 2_000

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Resolves after `ms` or when `work` settles, whichever comes first. Never rejects. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms) })
  try {
    await Promise.race([work.then(() => undefined, (err: unknown) => {
      console.error(`[sync] embedding release error: ${errorMessage(err)}`)
    }), expired])
  } finally {
    clearTimeout(timer)
  }
}

/** Releases the embedding session, then closes the archive. Never rejects. */
export async function releaseNativeResources(
  database: Database.Database,
  deps: { release?: () => Promise<void>; timeoutMs?: number } = {},
): Promise<void> {
  await within(Promise.resolve().then(deps.release ?? releaseEmbeddings), deps.timeoutMs ?? RELEASE_TIMEOUT_MS)
  try {
    if (database.open) database.close()
  } catch (err) {
    console.error(`[sync] archive close error: ${errorMessage(err)}`)
  }
}

/** One line such as "TCPWrap x2, Timeout": what still holds the event loop. */
export function describeActiveResources(resources: readonly string[] = process.getActiveResourcesInfo()): string {
  const counts = new Map<string, number>()
  for (const name of resources) counts.set(name, (counts.get(name) ?? 0) + 1)
  if (counts.size === 0) return 'nothing reported'
  return [...counts].map(([name, n]) => (n > 1 ? `${name} x${n}` : name)).join(', ')
}

/**
 * Ends the process with `code` once the event loop is empty, without process.exit().
 * If something still holds the loop after `graceMs`, logs what it is and forces the exit
 * (which may then abort as described above; the exit code the supervisor sees is unchanged
 * otherwise). The fallback timer is unref'd, so it never keeps the process alive itself.
 */
export function endWhenIdle(
  code: number,
  options: { graceMs?: number; exit?: (code: number) => void } = {},
): NodeJS.Timeout {
  const graceMs = options.graceMs ?? NATURAL_EXIT_GRACE_MS
  const exit = options.exit ?? ((c: number) => process.exit(c))
  process.exitCode = code
  const timer = setTimeout(() => {
    console.error(`[sync] still busy ${graceMs / 1000} s after shutdown (${describeActiveResources()}): forcing exit`)
    exit(code)
  }, graceMs)
  timer.unref()
  return timer
}
