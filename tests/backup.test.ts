import { spawn, spawnSync, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { pathToFileURL } from 'url'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runBackup, type BackupResult } from '../src/backup'
import { initDb, insertMessage, upsertChat } from '../src/db'
import { loadVecExtension, upsertMessageVector } from '../src/vec-db'

// Every archive here is a temporary file. The entrypoint is spawned from a
// throwaway copy of the project, in a temporary working directory, with a
// temporary HOME and a minimal env, so the real .env and archive are unreachable.

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const SQLITE = path.join(ROOT, 'node_modules', 'better-sqlite3-multiple-ciphers')
const KEY = 'throwaway-database-key'
const TIMEOUT_MS = 30_000
// Real archives and snapshots synced to disk: 2 to 11 s each on a busy CI disk (run 51242169426).
const DISK_TIMEOUT_MS = 30_000
const NOW = () => new Date('2026-03-04T05:06:07.890Z')
const STAMPED = 'khipuchat-20260304-050607.db'
const MESSAGES = 3

let tmp: string
let source: string
let out: string
let children: ChildProcess[]
let savedKey: string | undefined

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-backup-')))
  source = path.join(tmp, 'data', 'archive.db')
  out = path.join(tmp, 'copy.db')
  children = []
  savedKey = process.env['DB_KEY']
  delete process.env['DB_KEY']
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const child of children) child.kill('SIGKILL')
  if (savedKey === undefined) delete process.env['DB_KEY']
  else process.env['DB_KEY'] = savedKey
  fs.rmSync(tmp, { recursive: true, force: true })
})

/** A real archive (FTS5 and vector tables) with a few messages, closed afterwards. */
function createArchive(dbKey?: string): void {
  if (dbKey !== undefined) process.env['DB_KEY'] = dbKey
  const db = initDb(source)
  delete process.env['DB_KEY']
  const chatId = upsertChat({
    external_id: 'c1', account: 'default', name: 'Chat', type: 'user', username: null, platform: 'telegram',
  })
  for (let i = 1; i <= MESSAGES; i++) {
    insertMessage({
      external_id: `m${i}`, chat_id: chatId, sender_id: null, sender_name: 'Ann', text: `needle ${i}`,
      type: 'text', timestamp: i, is_sender: 0, reply_to_external_id: null, platform: 'telegram',
    })
  }
  upsertMessageVector(1, new Float32Array(384).fill(0.5))
  db.close()
}

function open(file: string, dbKey?: string): Database.Database {
  const db = new Database(file, { fileMustExist: true })
  if (dbKey) db.pragma(`key="${dbKey}"`)
  loadVecExtension(db)
  return db
}

const count = (db: Database.Database, from: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get() as { n: number }).n

const mode = (file: string): number => fs.statSync(file).mode & 0o777

/** Main file and write-ahead log, byte for byte. */
const bytesOf = (file: string): string[] =>
  [file, `${file}-wal`].map((f) => (fs.existsSync(f) ? fs.readFileSync(f).toString('base64') : ''))

/** What a failed run may leave in the directory of the target. */
const leftovers = (dir: string): string[] =>
  fs.readdirSync(dir).filter((name) => name !== 'data')

function failureOf(result: BackupResult) {
  if (result.ok) throw new Error(`backup unexpectedly succeeded: ${result.path}`)
  return result.failure
}

/** Replaces what the snapshot statement writes, as a broken or changed driver would. */
function sabotageSnapshot(write: (partial: string) => void): void {
  const prepare = Database.prototype.prepare
  vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: Database.Database, sql: string) {
    if (!sql.startsWith('VACUUM INTO')) return prepare.call(this, sql) as never
    return { run: (partial: string) => write(partial) } as never
  })
}

describe('runBackup on a plain archive', () => {
  it('writes a timestamped, owner-only snapshot into backups/ next to the archive (12.1, 12.6)', () => {
    createArchive()

    const result = runBackup({ sourcePath: source, now: NOW })

    const expected = path.join(tmp, 'data', 'backups', STAMPED)
    expect(result).toEqual({ ok: true, path: expected, bytes: fs.statSync(expected).size, messageCount: MESSAGES })
    expect(mode(expected)).toBe(0o600)
    expect(fs.readdirSync(path.dirname(expected))).toEqual([STAMPED])
  }, DISK_TIMEOUT_MS)

  it('keeps the full-text and vector tables usable in the copy (12.2)', () => {
    createArchive()

    expect(runBackup({ sourcePath: source, outPath: out }).ok).toBe(true)

    const copy = open(out)
    expect(copy.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }])
    expect(count(copy, 'messages')).toBe(MESSAGES)
    expect(count(copy, "messages_fts WHERE messages_fts MATCH 'needle'")).toBe(MESSAGES)
    expect(count(copy, 'vec_messages')).toBe(1)
    copy.close()
  }, DISK_TIMEOUT_MS)

  it('leaves the source byte for byte as it was (12.1)', () => {
    createArchive()
    const keeper = open(source) // keeps the write-ahead log from being folded in
    keeper.prepare("UPDATE chats SET name = 'Renamed'").run()
    const before = bytesOf(source)

    expect(runBackup({ sourcePath: source, outPath: out }).ok).toBe(true)

    expect(bytesOf(source)).toEqual(before)
    keeper.close()
    const copy = open(out)
    expect(copy.prepare('SELECT name FROM chats').get()).toEqual({ name: 'Renamed' })
    copy.close()
  }, DISK_TIMEOUT_MS)

  it('does not create schema or run migrations on the source (12.1)', () => {
    fs.mkdirSync(path.dirname(source))
    const old = new Database(source)
    old.exec("CREATE TABLE messages (telegram_id TEXT); INSERT INTO messages VALUES ('1')")
    old.close()
    const before = bytesOf(source)[0]

    const result = runBackup({ sourcePath: source, outPath: out })

    expect(result).toMatchObject({ ok: true, messageCount: 1 })
    expect(bytesOf(source)[0]).toBe(before)
    const copy = open(out)
    expect(copy.prepare('SELECT name FROM sqlite_master').all()).toEqual([{ name: 'messages' }])
    copy.close()
  })
})

describe('runBackup on an encrypted archive', () => {
  it('writes a copy that opens with the key and not without it (12.2, 12.3)', () => {
    createArchive(KEY)

    const result = runBackup({ sourcePath: source, outPath: out, dbKey: KEY })

    expect(result).toMatchObject({ ok: true, path: out, messageCount: MESSAGES })
    const copy = open(out, KEY)
    expect(count(copy, 'messages')).toBe(MESSAGES)
    expect(count(copy, "messages_fts WHERE messages_fts MATCH 'needle'")).toBe(MESSAGES)
    expect(count(copy, 'vec_messages')).toBe(1)
    copy.close()
    const unkeyed = new Database(out, { readonly: true })
    expect(() => unkeyed.prepare('SELECT * FROM sqlite_master').all()).toThrow(/not a database/)
    unkeyed.close()
  }, DISK_TIMEOUT_MS)

  it('reads a key containing quotes the way the archive was opened (12.2)', () => {
    const quoted = 'pa"ss word'
    createArchive(quoted)

    expect(runBackup({ sourcePath: source, outPath: out, dbKey: quoted }))
      .toMatchObject({ ok: true, messageCount: MESSAGES })
  }, DISK_TIMEOUT_MS)

  it('fails and writes nothing when the key is missing (12.4)', () => {
    createArchive(KEY)

    const failure = failureOf(runBackup({ sourcePath: source, outPath: out }))

    expect(failure.kind).toBe('snapshot-failed')
    expect(leftovers(tmp)).toEqual([])
  })

  it('fails and writes nothing when the key is wrong, without repeating it (12.4)', () => {
    createArchive(KEY)

    const failure = failureOf(runBackup({ sourcePath: source, outPath: out, dbKey: 'wrong-key-value' }))

    expect(failure.kind).toBe('snapshot-failed')
    expect(JSON.stringify(failure)).not.toContain('wrong-key-value')
    expect(leftovers(tmp)).toEqual([])
  })

  it('deletes a copy that can be read without the key (12.3, 12.4)', () => {
    createArchive()

    // A key that is empty once quotes are dropped encrypts nothing.
    const failure = failureOf(runBackup({ sourcePath: source, outPath: out, dbKey: '""' }))

    expect(failure).toMatchObject({ kind: 'verify-failed', check: 'unencrypted' })
    expect(leftovers(tmp)).toEqual([])
  })
})

describe('runBackup failures', () => {
  it('refuses an existing --out file and leaves it alone (12.5)', () => {
    createArchive()
    fs.writeFileSync(out, 'precious')

    expect(failureOf(runBackup({ sourcePath: source, outPath: out }))).toEqual({ kind: 'exists', path: out })

    expect(fs.readFileSync(out, 'utf8')).toBe('precious')
    expect(leftovers(tmp)).toEqual(['copy.db'])
  }, DISK_TIMEOUT_MS)

  it('treats a dangling link at --out as existing (12.5)', () => {
    createArchive()
    fs.symlinkSync(path.join(tmp, 'nowhere'), out)

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })).kind).toBe('exists')
    expect(leftovers(tmp)).toEqual(['copy.db'])
  })

  it('does not overwrite a file that appears while the snapshot is taken (12.5)', () => {
    createArchive()
    sabotageSnapshot((partial) => {
      fs.copyFileSync(source, partial)
      fs.writeFileSync(out, 'precious')
    })

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })).kind).toBe('exists')

    expect(fs.readFileSync(out, 'utf8')).toBe('precious')
    expect(leftovers(tmp)).toEqual(['copy.db'])
  }, DISK_TIMEOUT_MS)

  it('does not touch a partial file it did not create (12.4)', () => {
    createArchive()
    fs.writeFileSync(`${out}.partial`, 'another run')

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })).kind).toBe('snapshot-failed')

    expect(fs.readFileSync(`${out}.partial`, 'utf8')).toBe('another run')
    expect(fs.existsSync(out)).toBe(false)
  })

  it('creates nothing when the archive does not exist (12.4)', () => {
    const failure = failureOf(runBackup({ sourcePath: source }))

    expect(failure).toMatchObject({ kind: 'snapshot-failed', message: expect.stringContaining(source) })
    expect(fs.readdirSync(tmp)).toEqual([])
  })

  it('deletes the partial when the snapshot itself fails (12.4)', () => {
    createArchive()
    sabotageSnapshot((partial) => {
      fs.writeFileSync(partial, 'half written')
      throw new Error('database or disk is full')
    })

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })))
      .toEqual({ kind: 'snapshot-failed', message: 'database or disk is full' })
    expect(leftovers(tmp)).toEqual([])
  }, DISK_TIMEOUT_MS)

  it('deletes a copy that cannot be opened (12.4)', () => {
    createArchive()
    sabotageSnapshot((partial) => fs.writeFileSync(partial, 'garbage'.repeat(1000)))

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })))
      .toMatchObject({ kind: 'verify-failed', check: 'open' })
    expect(leftovers(tmp)).toEqual([])
  })

  it('deletes a copy that fails the integrity check (12.2, 12.4)', () => {
    createArchive()
    const db = open(source)
    db.exec('CREATE TABLE bounded (n INTEGER CHECK (n > 0))')
    db.pragma('ignore_check_constraints = 1')
    db.exec('INSERT INTO bounded VALUES (-1)')
    db.close()

    const failure = failureOf(runBackup({ sourcePath: source, outPath: out }))

    expect(failure).toMatchObject({
      kind: 'verify-failed', check: 'integrity', message: expect.stringContaining('bounded'),
    })
    expect(leftovers(tmp)).toEqual([])
  }, DISK_TIMEOUT_MS)

  it('deletes a copy whose messages cannot be counted (12.2, 12.4)', () => {
    fs.mkdirSync(path.dirname(source))
    const other = new Database(source)
    other.exec('CREATE TABLE unrelated (n INTEGER)')
    other.close()

    expect(failureOf(runBackup({ sourcePath: source, outPath: out })))
      .toMatchObject({ kind: 'verify-failed', check: 'count' })
    expect(leftovers(tmp)).toEqual([])
  })
})

/** A second process on the source: runs the body, which reports readiness on stdout. */
async function otherProcess(body: string): Promise<{ child: ChildProcess; errors: () => string }> {
  const script = `const Database = require(${JSON.stringify(SQLITE)})
const db = new Database(${JSON.stringify(source)})
${body}`
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(child)
  let errors = ''
  child.stderr?.on('data', (chunk: Buffer) => { errors += chunk.toString() })
  await new Promise<void>((resolve, reject) => {
    child.stdout?.once('data', () => resolve())
    child.once('exit', (code) => reject(new Error(`second process exited ${code}: ${errors}`)))
  })
  return { child, errors: () => errors }
}

describe('runBackup while another connection uses the archive', () => {
  it('copies only committed messages while a write transaction is open (3.3, 12.1)', () => {
    createArchive()
    const writer = open(source)
    writer.exec('BEGIN IMMEDIATE')
    writer.exec("DELETE FROM messages WHERE external_id = 'm1'")

    const result = runBackup({ sourcePath: source, outPath: out })

    writer.exec('COMMIT')
    expect(count(writer, 'messages')).toBe(MESSAGES - 1)
    writer.close()
    expect(result).toMatchObject({ ok: true, messageCount: MESSAGES })
  }, DISK_TIMEOUT_MS)

  it('takes a consistent snapshot while a second process keeps writing (3.3, 12.1)', async () => {
    createArchive()
    // Messages are committed in pairs, so a torn snapshot would show an odd addition.
    const writer = await otherProcess(`
      db.pragma('busy_timeout = 5000')
      const add = db.prepare("INSERT INTO messages (external_id, chat_id, text, type, timestamp, is_sender) VALUES (?, 1, 'live', 'text', 0, 0)")
      const pair = db.transaction((n) => { add.run('a' + n); add.run('b' + n) })
      let n = 0
      const step = () => { pair(n++); if (n === 5) process.stdout.write('ready'); setImmediate(step) }
      step()`)

    const results = [1, 2, 3].map((i) => runBackup({ sourcePath: source, outPath: path.join(tmp, `live-${i}.db`) }))

    // Let exit and error events arrive, then see that the writer is still adding rows.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(writer.child.exitCode).toBeNull()
    expect(writer.errors()).toBe('')
    const live = open(source)
    expect(count(live, 'messages')).toBeGreaterThan(Math.max(...results.map((r) => (r.ok ? r.messageCount : 0))))
    live.close()
    for (const result of results) {
      if (!result.ok) throw new Error(JSON.stringify(result.failure))
      expect(result.messageCount).toBeGreaterThanOrEqual(MESSAGES + 10)
      expect((result.messageCount - MESSAGES) % 2).toBe(0)
    }
  }, TIMEOUT_MS)

  it('waits for a lock that is released within 5 seconds (3.3)', async () => {
    createArchive()
    await otherProcess(`
      db.pragma('locking_mode = EXCLUSIVE')
      db.exec("UPDATE chats SET name = 'Locked'")
      process.stdout.write('ready')
      setTimeout(() => db.close(), 1000)`)

    expect(runBackup({ sourcePath: source, outPath: out })).toMatchObject({ ok: true, messageCount: MESSAGES })
  }, TIMEOUT_MS)
})

describe('backup entrypoint', () => {
  let project: string
  let runDir: string

  beforeEach(() => {
    project = path.join(tmp, 'project')
    runDir = path.join(tmp, 'run')
    for (const dir of [project, runDir]) fs.mkdirSync(dir)
    fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) {
      fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
    }
    fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  })

  const run = (args: readonly string[] = [], env: NodeJS.ProcessEnv = {}) =>
    spawnSync(process.execPath, ['--import', TSX_LOADER, path.join(project, 'src', 'backup.ts'), ...args], {
      cwd: runDir,
      env: { PATH: process.env['PATH'], HOME: tmp, KHIPU_DB_PATH: source, ...env },
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
    })

  it('prints the path, size, and verified message count and exits 0 (12.1, 12.6)', () => {
    createArchive()

    const result = run()

    expect(result.status).toBe(0)
    const backups = path.join(tmp, 'data', 'backups')
    const [name, ...others] = fs.readdirSync(backups)
    expect(others).toEqual([])
    expect(name).toMatch(/^khipuchat-\d{8}-\d{6}\.db$/)
    const written = path.join(backups, name as string)
    expect(result.stdout.trim().split('\n')).toEqual([
      `Backup written: ${written}`,
      `Size: ${fs.statSync(written).size} bytes`,
      `Messages verified: ${MESSAGES}`,
    ])
    expect(result.stderr).toBe('')
  }, TIMEOUT_MS)

  it('writes to --out, relative to the working directory (12.1)', () => {
    createArchive()

    const result = run(['--out', 'mine.db'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Backup written: ${path.join(runDir, 'mine.db')}`)
    expect(fs.existsSync(path.join(tmp, 'data', 'backups'))).toBe(false)
  }, TIMEOUT_MS)

  it('reads the database key from a secret file (6.2)', () => {
    createArchive(KEY)
    const secret = path.join(tmp, 'db-key')
    fs.writeFileSync(secret, `${KEY}\n`)

    const result = run(['--out', out], { DB_KEY_FILE: secret })

    expect(result.status).toBe(0)
    expect(result.stdout + result.stderr).not.toContain(KEY)
    const copy = open(out, KEY)
    expect(count(copy, 'messages')).toBe(MESSAGES)
    copy.close()
  }, TIMEOUT_MS)

  it('loads the run-directory .env, which does not move the archive (6.2)', () => {
    createArchive(KEY)
    const decoy = path.join(tmp, 'cwd-env.db')
    fs.writeFileSync(path.join(runDir, '.env'), `DB_KEY=${KEY}\nKHIPU_DB_PATH=${decoy}\n`)

    const result = run(['--out', out])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Messages verified: ${MESSAGES}`)
    expect(fs.existsSync(decoy)).toBe(false)
  }, TIMEOUT_MS)

  it('exits 1 with the secret file error before touching anything (6.2)', () => {
    createArchive()

    const result = run(['--out', out], { DB_KEY: KEY, DB_KEY_FILE: path.join(tmp, 'db-key') })

    expect(result.status).toBe(1)
    expect(result.stderr).toBe('DB_KEY and DB_KEY_FILE are both set; set only one of them\n')
    expect(fs.existsSync(out)).toBe(false)
  }, TIMEOUT_MS)

  it('exits 1 when --out already exists (12.5)', () => {
    createArchive()
    fs.writeFileSync(out, 'precious')

    const result = run(['--out', out])

    expect(result.status).toBe(1)
    expect(result.stderr).toBe(`Backup refused: ${out} already exists; it is never overwritten\n`)
    expect(result.stdout).toBe('')
    expect(fs.readFileSync(out, 'utf8')).toBe('precious')
  }, TIMEOUT_MS)

  it('exits 1 with the failure reason and leaves no file (12.4)', () => {
    createArchive(KEY)

    const result = run(['--out', out])

    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/^Backup failed: snapshot: file is not a database.*DB_KEY.*\n$/)
    expect(fs.existsSync(out)).toBe(false)
    expect(fs.existsSync(`${out}.partial`)).toBe(false)
  }, TIMEOUT_MS)

  it('exits 1 with the resolver message when the archive setting is a directory (2.3)', () => {
    const result = run([], { KHIPU_DB_PATH: runDir })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`KHIPU_DB_PATH "${runDir}" is a directory`)
    expect(result.stderr).not.toMatch(/\n\s+at /)
    expect(fs.readdirSync(runDir)).toEqual([])
  }, TIMEOUT_MS)

  it.each([
    ['an unknown option', ['--force']],
    ['--out without a path', ['--out']],
    ['an empty --out', ['--out', '']],
    ['a stray argument', ['copy.db']],
  ])('exits 1 with the usage line for %s', (_name, args) => {
    createArchive()

    const result = run(args)

    expect(result.status).toBe(1)
    expect(result.stderr).toBe('Usage: khipu backup [--out <path>]\n')
    expect(fs.existsSync(path.join(tmp, 'data', 'backups'))).toBe(false)
  }, TIMEOUT_MS)
})
