// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from './db-path'
import * as dotenv from 'dotenv'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3-multiple-ciphers'
import { formatSecretFileError, resolveSecretFiles } from './secret-files'
import { loadVecExtension } from './vec-db'

// `khipu backup`: a verified snapshot of the archive, taken while other services
// keep using it. The archive is opened read-only and never through initDb, so a
// backup creates no schema, runs no migration, and rebuilds no index.

const USAGE = 'Usage: khipu backup [--out <path>]'
const PARTIAL_SUFFIX = '.partial'
/** Files SQLite may keep beside a database. */
const SIDECARS = ['-journal', '-wal', '-shm']

export interface BackupOptions {
  readonly sourcePath: string
  /** Default: backups/khipuchat-<UTC yyyyMMdd-HHmmss>.db next to the archive. */
  readonly outPath?: string
  readonly dbKey?: string
  readonly now?: () => Date
}

export type BackupFailure =
  | { readonly kind: 'exists'; readonly path: string }
  | { readonly kind: 'snapshot-failed'; readonly message: string }
  | { readonly kind: 'verify-failed'; readonly check: 'integrity' | 'count' | 'unencrypted' | 'open'; readonly message: string }

export type BackupResult =
  | { readonly ok: true; readonly path: string; readonly bytes: number; readonly messageCount: number }
  | { readonly ok: false; readonly failure: BackupFailure }

type VerifyCheck = Extract<BackupFailure, { kind: 'verify-failed' }>['check']

class VerifyError extends Error {
  constructor(readonly check: VerifyCheck, message: string) {
    super(message)
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function defaultOutPath(sourcePath: string, now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  return path.join(path.dirname(sourcePath), 'backups', `khipuchat-${stamp}.db`)
}

/** Whether anything is at the path, a dangling link included. */
function taken(target: string): boolean {
  try {
    fs.lstatSync(target)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

/** Applies the key exactly as initDb does, then the lock wait and the vector extension. */
function openDatabase(file: string, dbKey: string | undefined, readonly: boolean): Database.Database {
  const db = new Database(file, { readonly, fileMustExist: true })
  try {
    if (dbKey) {
      try {
        db.pragma(`key="${dbKey.replace(/"/g, '')}"`)
      } catch {
        throw new Error('the database key could not be applied') // the cause may quote the key
      }
    }
    db.pragma('busy_timeout = 5000')
    loadVecExtension(db)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function snapshot(sourcePath: string, partial: string, dbKey: string | undefined): void {
  const source = openDatabase(sourcePath, dbKey, true)
  try {
    // The copy is encrypted with the same key as this connection.
    source.prepare('VACUUM INTO ?').run(partial)
  } finally {
    source.close()
  }
}

function checked<T>(check: VerifyCheck, read: () => T): T {
  try {
    return read()
  } catch (err) {
    throw err instanceof VerifyError ? err : new VerifyError(check, messageOf(err))
  }
}

/** Succeeds only when the copy is rejected as unreadable without a key. */
function assertUnreadableWithoutKey(file: string): void {
  checked('unencrypted', () => {
    const db = new Database(file, { readonly: true, fileMustExist: true })
    try {
      db.prepare('SELECT COUNT(*) FROM sqlite_master').get()
    } catch (err) {
      if ((err as { code?: string }).code === 'SQLITE_NOTADB') return
      throw err
    } finally {
      db.close()
    }
    throw new VerifyError('unencrypted', 'the copy can be read without the database key')
  })
}

/** Returns the number of messages in the copy. Throws VerifyError. */
function verify(file: string, dbKey: string | undefined): number {
  // First, so that an unencrypted copy is reported as such and not as a key that fails.
  if (dbKey) assertUnreadableWithoutKey(file)

  // Not read-only: integrity_check skips CHECK constraints on a read-only connection.
  const db = checked('open', () => openDatabase(file, dbKey, false))
  try {
    checked('open', () => db.prepare('SELECT COUNT(*) FROM sqlite_master').get())
    checked('integrity', () => {
      const rows = db.pragma('integrity_check') as { integrity_check: string }[]
      const problems = rows.map((row) => row.integrity_check).filter((line) => line !== 'ok')
      if (problems.length > 0) throw new VerifyError('integrity', problems.slice(0, 3).join('; '))
    })
    return checked('count', () => (db.prepare('SELECT COUNT(*) AS n FROM messages').get() as { n: number }).n)
  } finally {
    db.close()
  }
}

function remove(files: readonly string[]): void {
  for (const file of files) {
    try {
      fs.rmSync(file, { force: true })
    } catch (err) {
      // The failure being reported matters more than this one.
      process.stderr.write(`could not delete ${file}: ${messageOf(err)}\n`)
    }
  }
}

const failed = (failure: BackupFailure): BackupResult => ({ ok: false, failure })

const snapshotFailed = (message: string): BackupResult => failed({ kind: 'snapshot-failed', message })

/**
 * Writes the snapshot to <out>.partial, verifies it, and only then gives it its
 * name. Never overwrites, and on any failure leaves no file of its own behind.
 */
export function runBackup(opts: BackupOptions): BackupResult {
  const { sourcePath, dbKey, now = () => new Date() } = opts
  const target = path.resolve(opts.outPath ?? defaultOutPath(sourcePath, now()))
  const partial = `${target}${PARTIAL_SUFFIX}`
  const sidecars = SIDECARS.map((suffix) => `${partial}${suffix}`)

  try {
    if (taken(target)) return failed({ kind: 'exists', path: target })
    if (!fs.existsSync(sourcePath)) return snapshotFailed(`archive not found at ${sourcePath}`)
    if (opts.outPath === undefined) fs.mkdirSync(path.dirname(target), { recursive: true })
    // Claimed as a new empty file, so it is owner-only before it holds any data
    // and two runs never share it. VACUUM INTO accepts an empty target.
    fs.closeSync(fs.openSync(partial, 'wx', 0o600))
  } catch (err) {
    return snapshotFailed(messageOf(err))
  }

  let named = false
  try {
    remove(sidecars) // a killed run's journal must not be applied to this copy
    try {
      snapshot(sourcePath, partial, dbKey)
      fs.chmodSync(partial, 0o600)
    } catch (err) {
      return snapshotFailed(messageOf(err))
    }
    const messageCount = verify(partial, dbKey)
    // The snapshot takes a while: look again before the rename, which would replace.
    if (taken(target)) return failed({ kind: 'exists', path: target })
    const bytes = fs.statSync(partial).size
    fs.renameSync(partial, target)
    named = true
    return { ok: true, path: target, bytes, messageCount }
  } catch (err) {
    if (err instanceof VerifyError) return failed({ kind: 'verify-failed', check: err.check, message: err.message })
    return snapshotFailed(messageOf(err))
  } finally {
    remove(named ? sidecars : [partial, ...sidecars])
  }
}

function describeFailure(failure: BackupFailure, dbKey: string | undefined): string {
  if (failure.kind === 'exists') return `Backup refused: ${failure.path} already exists; it is never overwritten`
  if (failure.kind === 'verify-failed') return `Backup failed: ${failure.check} check: ${failure.message}`
  const unreadable = failure.message.includes('not a database')
  const hint = !unreadable ? '' : dbKey ? ' (is DB_KEY the key of this archive?)' : ' (is the archive encrypted? DB_KEY is not set)'
  return `Backup failed: snapshot: ${failure.message}${hint}`
}

function fail(message: string): number {
  process.stderr.write(`${message}\n`)
  return 1
}

/** The --out value, or null when the arguments are not understood. */
function parseOut(args: readonly string[]): { readonly out?: string } | null {
  try {
    const { values } = parseArgs({ args: [...args], options: { out: { type: 'string' } } })
    return values.out === '' ? null : { out: values.out }
  } catch {
    return null
  }
}

function main(args: readonly string[]): number {
  dotenv.config()
  const secrets = resolveSecretFiles(process.env)
  if (!secrets.ok) return fail(formatSecretFileError(secrets.error))
  const parsed = parseOut(args)
  if (!parsed) return fail(USAGE)

  const dbKey = secrets.env['DB_KEY']
  const result = runBackup({ sourcePath: resolveDbPathOrExit({ env: LAUNCH_ENV }), outPath: parsed.out, dbKey })
  if (!result.ok) return fail(describeFailure(result.failure, dbKey))
  console.log(`Backup written: ${result.path}\nSize: ${result.bytes} bytes\nMessages verified: ${result.messageCount}`)
  return 0
}

if (require.main === module) process.exitCode = main(process.argv.slice(2))
