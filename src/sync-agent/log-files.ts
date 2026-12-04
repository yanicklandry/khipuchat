// Keeps the Sync log bounded (rotation) and preserves an oversized one (gzip
// archive). Neither exported function throws: errors are returned.
import fs from 'node:fs'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import type { SyncAgentPaths } from './settings'

export type RotationResult =
  | { readonly kind: 'unchanged'; readonly sizeBytes: number }
  | { readonly kind: 'rotated'; readonly keptBytes: number; readonly droppedBytes: number }
  | { readonly kind: 'failed'; readonly error: string }

export type ArchiveResult =
  | { readonly kind: 'not-needed'; readonly sizeBytes: number | null }
  | { readonly kind: 'archived'; readonly archivePath: string; readonly originalBytes: number }
  | { readonly kind: 'failed'; readonly error: string }

/**
 * Above `activeLimitBytes`, copies the newest whole lines to the rotated path
 * and truncates the log in place, so an open append-mode descriptor (launchd's)
 * keeps writing to it. Lines written between the copy and the truncate are lost.
 */
export function rotateIfNeeded(
  paths: Pick<SyncAgentPaths, 'logPath' | 'rotatedLogPath'>,
  activeLimitBytes: number,
): RotationResult {
  const { logPath, rotatedLogPath } = paths
  // The copy is renamed into place so a failed write keeps the previous one.
  const pendingPath = `${rotatedLogPath}.tmp`
  try {
    const stats = statOf(logPath)
    if (stats === undefined || stats.size <= activeLimitBytes) {
      return { kind: 'unchanged', sizeBytes: stats?.size ?? 0 }
    }
    const sizeBytes = stats.size
    const kept = newestLines(logPath, sizeBytes, activeLimitBytes)
    try {
      // A leftover copy would keep its own mode.
      removeQuietly(pendingPath)
      // flush: the copy is on disk before it replaces the previous one.
      fs.writeFileSync(pendingPath, kept, { mode: stats.mode & 0o777, flush: true })
      fs.renameSync(pendingPath, rotatedLogPath)
    } catch (err) {
      removeQuietly(pendingPath)
      throw err
    }
    fs.truncateSync(logPath, 0)
    return { kind: 'rotated', keptBytes: kept.length, droppedBytes: sizeBytes - kept.length }
  } catch (err) {
    return { kind: 'failed', error: errorText(err) }
  }
}

/**
 * Above `totalLimitBytes`, streams the log into a new gzip file beside it and
 * truncates the log only after the archive decompresses to the same byte count.
 * An existing archive is never overwritten. After a failure the new archive is
 * removed only if the log is still at least as long as before; otherwise it may
 * be the only copy, so it is kept and named in the error.
 */
export async function archiveOversizedLog(
  logPath: string,
  totalLimitBytes: number,
  now: Date,
): Promise<ArchiveResult> {
  let created: { readonly path: string; readonly originalBytes: number } | null = null
  try {
    const stats = statOf(logPath)
    if (stats === undefined || stats.size <= totalLimitBytes) {
      return { kind: 'not-needed', sizeBytes: stats?.size ?? null }
    }
    const originalBytes = stats.size
    const archivePath = `${logPath}.${timestamp(now)}.gz`
    // 'wx' fails when the name is taken, so cleanup only removes our own file.
    const fd = fs.openSync(archivePath, 'wx', stats.mode & 0o777)
    created = { path: archivePath, originalBytes }
    // flush: the archive is on disk before the log is truncated.
    await pipeline(
      fs.createReadStream(logPath),
      createGzip(),
      fs.createWriteStream(archivePath, { fd, flush: true }),
    )
    const archivedBytes = await gunzippedSize(archivePath)
    const currentBytes = fs.statSync(logPath).size
    if (archivedBytes !== originalBytes || currentBytes !== originalBytes) {
      throw new Error(
        `archive check failed: log was ${originalBytes} bytes, ` +
          `archive holds ${archivedBytes}, log is now ${currentBytes}`,
      )
    }
    fs.truncateSync(logPath, 0)
    return { kind: 'archived', archivePath, originalBytes }
  } catch (err) {
    if (created === null) return { kind: 'failed', error: errorText(err) }
    if (isAtLeast(logPath, created.originalBytes)) {
      removeQuietly(created.path)
      return { kind: 'failed', error: errorText(err) }
    }
    return {
      kind: 'failed',
      error:
        `${errorText(err)}; the log may have lost content, so the archive ` +
        `(possibly incomplete) was kept at ${created.path}`,
    }
  }
}

/**
 * The whole lines within the last `limitBytes` of the file, read without loading
 * the rest. A newest line longer than the limit is kept as its last bytes.
 */
function newestLines(filePath: string, sizeBytes: number, limitBytes: number): Buffer {
  // One extra leading byte shows whether the range starts on a line boundary.
  const buffer = Buffer.alloc(limitBytes + 1)
  const start = sizeBytes - buffer.length
  let filled = 0
  const fd = fs.openSync(filePath, 'r')
  try {
    while (filled < buffer.length) {
      const read = fs.readSync(fd, buffer, filled, buffer.length - filled, start + filled)
      if (read === 0) break
      filled += read
    }
  } finally {
    fs.closeSync(fd)
  }
  const tail = buffer.subarray(0, filled)
  const newline = tail.indexOf('\n')
  const hasLaterLine = newline !== -1 && newline < tail.length - 1
  return tail.subarray(hasLaterLine ? newline + 1 : 1)
}

async function gunzippedSize(archivePath: string): Promise<number> {
  let bytes = 0
  const counter = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      done()
    },
  })
  await pipeline(fs.createReadStream(archivePath), createGunzip(), counter)
  return bytes
}

/** Undefined when the file does not exist. */
function statOf(filePath: string): fs.Stats | undefined {
  return fs.statSync(filePath, { throwIfNoEntry: false })
}

/** False when the file is shorter, missing or cannot be checked. Never throws. */
function isAtLeast(filePath: string, bytes: number): boolean {
  try {
    const stats = statOf(filePath)
    return stats !== undefined && stats.size >= bytes
  } catch {
    return false
  }
}

/** Local time as YYYYMMDD-HHMMSS. */
function timestamp(date: Date): string {
  const two = (value: number): string => String(value).padStart(2, '0')
  return (
    `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}` +
    `-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  )
}

function removeQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath)
  } catch {
    // The original error is the one to report.
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
