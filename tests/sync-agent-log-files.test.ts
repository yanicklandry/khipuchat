import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { archiveOversizedLog, rotateIfNeeded } from '../src/sync-agent/log-files'
import { SYNC_AGENT_LIMITS } from '../src/sync-agent/settings'

const { logActiveLimitBytes, logTotalLimitBytes } = SYNC_AGENT_LIMITS
const NOW = new Date(2026, 0, 2, 3, 4, 5)

let dir: string
let logPath: string
let rotatedLogPath: string
let archivePath: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-log-files-'))
  logPath = path.join(dir, 'khipuchat-sync.log')
  rotatedLogPath = `${logPath}.1`
  archivePath = `${logPath}.20260102-030405.gz`
})

afterEach(() => {
  vi.restoreAllMocks()
  fs.chmodSync(dir, 0o700)
  if (fs.existsSync(logPath)) fs.chmodSync(logPath, 0o600)
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Numbered lines totalling at least `minBytes`. */
function numberedLines(minBytes: number): Buffer {
  const lines: string[] = []
  let bytes = 0
  for (let i = 0; bytes < minBytes; i++) {
    const line = `line ${i} ${'x'.repeat(i % 97)}\n`
    lines.push(line)
    bytes += line.length
  }
  return Buffer.from(lines.join(''))
}

const read = (file: string): string => fs.readFileSync(file, 'utf8')

describe('rotateIfNeeded', () => {
  const rotate = (limit: number) => rotateIfNeeded({ logPath, rotatedLogPath }, limit)

  it('keeps the newest whole lines in one copy and truncates the same file', () => {
    const original = numberedLines(12_000_000)
    fs.writeFileSync(logPath, original)
    const inode = fs.statSync(logPath).ino
    // launchd holds an append-mode descriptor across the rotation
    const writer = fs.openSync(logPath, 'a')

    const result = rotate(logActiveLimitBytes)

    const kept = fs.readFileSync(rotatedLogPath)
    expect(result).toEqual({
      kind: 'rotated',
      keptBytes: kept.length,
      droppedBytes: original.length - kept.length,
    })
    expect(kept.length).toBeLessThanOrEqual(logActiveLimitBytes)
    expect(kept.length).toBeGreaterThan(logActiveLimitBytes - 200)
    expect(original.subarray(original.length - kept.length).equals(kept)).toBe(true)
    expect(original[original.length - kept.length - 1]).toBe(0x0a)
    expect(fs.statSync(logPath).size).toBe(0)

    fs.writeSync(writer, 'after rotation\n')
    fs.closeSync(writer)
    expect(read(logPath)).toBe('after rotation\n')
    expect(fs.statSync(logPath).ino).toBe(inode)
    expect(fs.statSync(logPath).size + kept.length).toBeLessThanOrEqual(logTotalLimitBytes)
  })

  it('replaces the previous rotated copy and leaves no other file', () => {
    fs.writeFileSync(rotatedLogPath, 'older copy\n')
    fs.writeFileSync(logPath, 'aaaa\nbbbb\ncccc\n')

    rotate(12)

    expect(read(rotatedLogPath)).toBe('bbbb\ncccc\n')
    expect(fs.readdirSync(dir).sort()).toEqual(['khipuchat-sync.log', 'khipuchat-sync.log.1'])
  })

  it('keeps a line that starts exactly at the limit boundary', () => {
    fs.writeFileSync(logPath, 'aaaa\nbbbb\ncccc\n')

    rotate(10)

    expect(read(rotatedLogPath)).toBe('bbbb\ncccc\n')
  })

  it('keeps the end of a newest line that is longer than the limit', () => {
    fs.writeFileSync(logPath, 'old\n0123456789ABCDEF\n')

    rotate(8)

    expect(read(rotatedLogPath)).toBe('9ABCDEF\n')
  })

  it('keeps the tail when there is no newline at all', () => {
    fs.writeFileSync(logPath, '0123456789ABCDEF')

    rotate(8)

    expect(read(rotatedLogPath)).toBe('89ABCDEF')
  })

  it('keeps an unterminated newest line', () => {
    fs.writeFileSync(logPath, 'aaaa\nbbbb\nnewest')

    rotate(9)

    expect(read(rotatedLogPath)).toBe('newest')
  })

  it('gives the rotated copy the mode of the log', () => {
    fs.writeFileSync(logPath, 'aaaa\nbbbb\ncccc\n')
    fs.chmodSync(logPath, 0o600)
    // left over from an interrupted rotation, with a looser mode
    fs.writeFileSync(`${rotatedLogPath}.tmp`, 'stale', { mode: 0o644 })

    rotate(10)

    expect(fs.statSync(rotatedLogPath).mode & 0o777).toBe(0o600)
  })

  it('does nothing at or below the limit', () => {
    fs.writeFileSync(logPath, '12345678')

    expect(rotate(8)).toEqual({ kind: 'unchanged', sizeBytes: 8 })
    expect(read(logPath)).toBe('12345678')
    expect(fs.existsSync(rotatedLogPath)).toBe(false)
  })

  it('treats a missing log as unchanged', () => {
    expect(rotate(8)).toEqual({ kind: 'unchanged', sizeBytes: 0 })
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('returns failed and leaves the log when the copy cannot be written', () => {
    fs.writeFileSync(logPath, 'aaaa\nbbbb\ncccc\n')
    fs.mkdirSync(rotatedLogPath)

    const result = rotate(8)

    expect(result.kind).toBe('failed')
    expect(read(logPath)).toBe('aaaa\nbbbb\ncccc\n')
    expect(fs.readdirSync(dir).sort()).toEqual(['khipuchat-sync.log', 'khipuchat-sync.log.1'])
  })
})

describe('archiveOversizedLog', () => {
  const archive = (limit: number) => archiveOversizedLog(logPath, limit, NOW)

  it('archives a log above the total limit byte for byte, then empties it', async () => {
    const original = numberedLines(25_000_000)
    fs.writeFileSync(logPath, original)
    const inode = fs.statSync(logPath).ino

    const result = await archive(logTotalLimitBytes)

    expect(result).toEqual({ kind: 'archived', archivePath, originalBytes: original.length })
    expect(gunzipSync(fs.readFileSync(archivePath)).equals(original)).toBe(true)
    expect(fs.statSync(logPath).size).toBe(0)
    expect(fs.statSync(logPath).ino).toBe(inode)
  })

  it('does nothing at or below the limit or without a log', async () => {
    expect(await archive(8)).toEqual({ kind: 'not-needed', sizeBytes: null })
    fs.writeFileSync(logPath, '12345678')
    expect(await archive(8)).toEqual({ kind: 'not-needed', sizeBytes: 8 })
    expect(read(logPath)).toBe('12345678')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
  })

  it('never overwrites or removes an existing archive with the same name', async () => {
    fs.writeFileSync(logPath, 'new log content\n')
    fs.writeFileSync(archivePath, 'preserved user data')

    const result = await archive(4)

    expect(result.kind).toBe('failed')
    expect(read(archivePath)).toBe('preserved user data')
    expect(read(logPath)).toBe('new log content\n')
  })

  it('returns failed and leaves the log when the directory is unwritable', async () => {
    fs.writeFileSync(logPath, 'keep me\n')
    fs.chmodSync(dir, 0o500)

    const result = await archive(4)

    expect(result.kind).toBe('failed')
    expect(read(logPath)).toBe('keep me\n')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
  })

  it('removes the partial archive when the log cannot be read', async () => {
    fs.writeFileSync(logPath, 'keep me\n')
    fs.chmodSync(logPath, 0o200)

    const result = await archive(4)

    expect(result.kind).toBe('failed')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
    fs.chmodSync(logPath, 0o600)
    expect(read(logPath)).toBe('keep me\n')
  })

  it('does not truncate when the archived byte count differs from the log size', async () => {
    fs.writeFileSync(logPath, 'first\n')

    const pending = archive(4)
    fs.appendFileSync(logPath, 'written during the archive\n')
    const result = await pending

    expect(result.kind).toBe('failed')
    expect(read(logPath)).toBe('first\nwritten during the archive\n')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
  })

  it('removes its archive when the log cannot be truncated', async () => {
    fs.writeFileSync(logPath, 'keep me\n')
    fs.chmodSync(logPath, 0o400)

    const result = await archive(4)

    expect(result.kind).toBe('failed')
    expect(read(logPath)).toBe('keep me\n')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
  })

  it('gives the archive the mode of the log', async () => {
    fs.writeFileSync(logPath, 'private\n')
    fs.chmodSync(logPath, 0o600)

    await archive(4)

    expect(fs.statSync(archivePath).mode & 0o777).toBe(0o600)
  })

  it('does not truncate when the archive is short although the log is unchanged', async () => {
    fs.writeFileSync(logPath, 'keep me\n')
    // the archiver receives only part of the log
    vi.spyOn(fs, 'createReadStream').mockImplementationOnce(
      () => Readable.from([Buffer.from('keep')]) as fs.ReadStream,
    )

    const result = await archive(4)

    expect(result.kind).toBe('failed')
    expect(read(logPath)).toBe('keep me\n')
    expect(fs.readdirSync(dir)).toEqual(['khipuchat-sync.log'])
  })

  it.each([
    ['emptied', () => fs.truncateSync(logPath, 0)],
    ['removed', () => fs.rmSync(logPath)],
  ])('keeps and names the archive when the log is %s during archiving', async (_, lose) => {
    fs.writeFileSync(logPath, 'keep me\n')

    const pending = archive(4)
    lose()
    const result = await pending

    expect(result).toEqual({ kind: 'failed', error: expect.stringContaining(archivePath) })
    expect(fs.existsSync(archivePath)).toBe(true)
  })

  /** The truncate empties the log and then reports an error, as a failed close does. */
  function failAfterTruncating(afterwards: () => void = () => {}): void {
    const truncate = fs.truncateSync
    vi.spyOn(fs, 'truncateSync').mockImplementationOnce((file, length) => {
      truncate(file, length)
      afterwards()
      throw new Error('EIO: close failed')
    })
  }

  it('keeps the full archive when truncating fails after the log was emptied', async () => {
    fs.writeFileSync(logPath, 'only copy\n')
    failAfterTruncating()

    const result = await archive(4)

    expect(result).toEqual({ kind: 'failed', error: expect.stringContaining(archivePath) })
    expect(gunzipSync(fs.readFileSync(archivePath)).toString()).toBe('only copy\n')
    expect(fs.statSync(logPath).size).toBe(0)
  })

  it('keeps the archive without throwing when the log cannot be checked', async () => {
    fs.writeFileSync(logPath, 'only copy\n')
    failAfterTruncating(() => {
      vi.spyOn(fs, 'statSync').mockImplementation(() => {
        throw new Error('EACCES: stat failed')
      })
    })

    const result = await archive(4)

    expect(result).toEqual({ kind: 'failed', error: expect.stringContaining('EIO') })
    expect(result).toEqual({ kind: 'failed', error: expect.stringContaining(archivePath) })
    expect(gunzipSync(fs.readFileSync(archivePath)).toString()).toBe('only copy\n')
  })
})
