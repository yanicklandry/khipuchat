/**
 * Keeps the envelopes a drain took from signal-cli but could not store, so the
 * next sync tries them again: the Signal server no longer has them.
 *
 * One JSON item per line, next to the archive, readable by the owner only. The
 * file exists only while something is waiting. It is plain text even when the
 * archive is encrypted (DB_KEY), like signal-cli's own log.
 */

import fs from 'fs'
import path from 'path'
import { IMPORT_COMMAND } from './cli-drain'

/** Null for an in-memory archive, which has no folder to keep a file in. */
export function pendingFile(archivePath: string, account: string): string | null {
  if (archivePath === '' || archivePath === ':memory:') return null
  return path.join(path.dirname(archivePath), `signal-pending.${encodeURIComponent(account)}.jsonl`)
}

/** Waiting items; a line that is not JSON is returned as its text, so that it is kept too. */
export function readPending(file: string | null): unknown[] {
  if (file === null) return []
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  return text.split('\n').filter((line) => line.trim() !== '').map((line) => {
    try {
      return JSON.parse(line) as unknown
    } catch {
      return line
    }
  })
}

const toLines = (items: readonly unknown[]): string => items.map((item) => `${JSON.stringify(item)}\n`).join('')

/** What is in the file now, less the items this run took from it: another sync may have added some meanwhile. */
function addedSince(file: string, taken: readonly unknown[]): unknown[] {
  const left = taken.map((item) => JSON.stringify(item))
  return readPending(file).filter((item) => {
    const at = left.indexOf(JSON.stringify(item))
    if (at >= 0) left.splice(at, 1)
    return at < 0
  })
}

function save(file: string, items: readonly unknown[]): void {
  if (items.length === 0) {
    fs.rmSync(file, { force: true })
    return
  }
  const next = `${file}.${process.pid}.tmp`
  fs.writeFileSync(next, toLines(items), { mode: 0o600 })
  fs.renameSync(next, file)
}

/**
 * Leaves exactly the items still to store in the file. Returns the error the run
 * must fail with, or null when nothing is waiting. Never throws: when the file
 * cannot be written either, the error says so and names the way to recover.
 */
export function keepForNextSync(
  file: string | null,
  taken: readonly unknown[],
  kept: readonly unknown[],
  reason: string | null,
): Error | null {
  if (taken.length === 0 && kept.length === 0) return null
  let saveError = file === null ? 'the archive is in memory' : null
  try {
    if (file !== null) save(file, [...addedSince(file, taken), ...kept])
  } catch (err) {
    saveError = err instanceof Error ? err.message : String(err)
  }
  if (kept.length === 0) return saveError === null ? null : new Error(`[signal] cannot update ${file}: ${saveError}`)
  const what = `[signal] ${kept.length} received message(s) could not be stored (${(reason ?? '').replace(/\s+/g, ' ')})`
  return new Error(
    saveError === null
      ? `${what}. They are kept in ${file} and tried again at the next sync.`
      : `${what} nor kept (${saveError}). If the signal-cli daemon keeps a log, recover them with "${IMPORT_COMMAND}".`,
  )
}
