// How the sync daemon ends. It releases what would keep the event loop alive (refuses new
// embedding runs, stops the OCR worker thread, closes the archive), sets the exit code and lets
// Node finish by itself, so pending output is written and nothing is cut short. If something
// still holds the loop after a short grace (a sync cycle stuck past the drain, a client a
// platform left open), the exit is forced and what held the loop is logged.
//
// History: this began as a workaround (PRs #30, #31). With onnxruntime-node 1.21, process.exit()
// once an inference session existed killed the process on macOS (SIGABRT, "libc++abi: ... mutex
// lock failed"). onnxruntime-node 1.30 (PR #32) no longer does: on 2026-12-18 every
// process.exit() tried after embed(), during an inference, after the OCR worker ran and at the
// end of `khipu index` exited 0. So the forced exit no longer aborts (it can still drop output
// not yet written). tests/watch-exit.test.ts forces it after the model ran; that case needs the
// real model, so it runs only where it is cached (the owner's Mac, not CI): run it after any
// onnxruntime or transformers upgrade.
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
 * Refuses new embedding runs (a late cycle must not start loading the model, or embed rows it
 * can no longer store, while the process ends), stops the OCR worker thread (a live Worker
 * keeps the event loop alive), then closes the archive, if one was opened. Never rejects.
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
 * If something still holds the loop after `graceMs`, logs what it is and forces the exit.
 * The fallback timer is unref'd, so it never keeps the process alive itself.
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
