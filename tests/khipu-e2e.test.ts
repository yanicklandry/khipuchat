/**
 * E2E smoke tests for the khipu CLI.
 *
 * These tests spawn actual child processes via tsx and verify exit codes and
 * output. Data-querying commands (search, list messages) accept either real rows
 * or an explicit empty-results message, making the suite safe to run against
 * any DB state (empty or populated).
 *
 * The cases that use runKhipu run the real router from the project root with the
 * inherited environment, so the project's .env file can influence them. The
 * router reads it for every command, --help included: a secret <NAME>_FILE
 * setting there is resolved and its value reaches the child, and a broken one
 * (unreadable, empty, or conflicting) makes the command exit 1. KHIPU_DB_PATH
 * there chooses the archive, and a child that loads .env sees its other settings.
 *
 * The sync status cases read the local archive, so they need it to be absent, or
 * readable with the settings that apply to them. The temporary directory case
 * runs the sync status script without the router and takes only KHIPU_DB_PATH
 * from the project's .env file.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import Database from 'better-sqlite3-multiple-ciphers'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const PROJECT_ROOT = path.join(__dirname, '..')
const TSX = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'tsx')
const KHIPU = path.join(PROJECT_ROOT, 'src', 'khipu.ts')
const SYNC_STATUS = path.join(PROJECT_ROOT, 'src', 'khipu-sync-status.ts')

function runKhipu(args: string[], env?: Record<string, string>) {
  return spawnSync(process.execPath, [TSX, KHIPU, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, ...env },
    cwd: PROJECT_ROOT,
  })
}

describe('khipu E2E smoke tests', () => {
  it('khipu --help exits 0 and output includes "list" and "sync"', () => {
    const { status, stdout } = runKhipu(['--help'])
    expect(status).toBe(0)
    expect(stdout).toContain('list')
    expect(stdout).toContain('sync')
  }, 15000)

  it('khipu --help output includes sync <platform>[@account] syntax', () => {
    const { status, stdout } = runKhipu(['--help'])
    expect(status).toBe(0)
    // The usage text describes the sync platform@account form
    expect(stdout).toMatch(/sync.*platform/i)
  }, 15000)

  it('khipu sync exits 0 and prints sync status output', () => {
    const { status, stdout, stderr } = runKhipu(['sync'])
    expect(status).toBe(0)
    // With no configured accounts, output may be empty or list platforms.
    // The important thing is it exits cleanly (no crash, no error line).
    expect(typeof stdout).toBe('string')
    expect(stderr).toBe('')
  }, 15000)

  it('sync status lists an account configured only in the run directory .env', () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-status-e2e-'))
    try {
      fs.writeFileSync(path.join(runDir, '.env'), 'TELEGRAM_API_ID=999999\n')
      // tests/setup.ts and the developer shell can set these, which would hide a missing .env load.
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('TELEGRAM_')),
      )
      const { status, stdout, stderr } = spawnSync(process.execPath, [TSX, SYNC_STATUS], {
        encoding: 'utf8',
        timeout: 15000,
        env,
        cwd: runDir,
      })
      expect(stderr).toBe('')
      expect(status).toBe(0)
      expect(stdout).toMatch(/^telegram:\n  default: /m)
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  }, 15000)

  it('khipu search "term" --platform telegram --since 2025-01-01 --limit 5 exits 0 and prints matching rows or no-results message', () => {
    const { status, stdout } = runKhipu([
      'search', 'term',
      '--platform', 'telegram',
      '--since', '2025-01-01',
      '--limit', '5',
    ])
    expect(status).toBe(0)
    // Either results are shown or an explicit empty-results message appears
    const hasResults = stdout.includes('Chat #') || stdout.includes('No results found') || stdout.includes('Keyword search')
    expect(hasResults).toBe(true)
  }, 15000)

  it('khipu list messages --type text --limit 10 exits 0 and prints messages or no-messages message', () => {
    const { status, stdout } = runKhipu(['list', 'messages', '--type', 'text', '--limit', '10'])
    expect(status).toBe(0)
    // Either messages are shown or an explicit empty-results message appears
    const hasOutput = stdout.includes('Chat #') || stdout.includes('No messages found')
    expect(hasOutput).toBe(true)
  }, 15000)

  it('khipu list (bare, no subcommand) exits non-zero and prints list usage', () => {
    const { status, stdout, stderr } = runKhipu(['list'])
    expect(status).not.toBe(0)
    // Usage text appears on stderr (error path via console.error)
    const combined = stdout + stderr
    expect(combined).toMatch(/Usage|list/i)
  }, 15000)
})

// Real router, real child. The router reads the .env of its project root, so these run
// from a copy of the sources in a temporary project: nothing of the developer's own .env,
// registry file, archive, or environment takes part.
describe('khipu secret files reach a real child (cloud-deployment 7)', () => {
  let project: string

  beforeAll(() => {
    project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-project-e2e-')))
    fs.cpSync(path.join(PROJECT_ROOT, 'src'), path.join(project, 'src'), { recursive: true })
    for (const file of ['package.json', 'tsconfig.json']) {
      fs.copyFileSync(path.join(PROJECT_ROOT, file), path.join(project, file))
    }
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(project, 'node_modules'))
  })

  afterAll(() => {
    // rmSync removes the node_modules link itself, never what it points to.
    if (project) fs.rmSync(project, { recursive: true, force: true })
  })

  function runIn(dir: string, args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [TSX, path.join(project, 'src', 'khipu.ts'), ...args], {
      encoding: 'utf8',
      timeout: 30000,
      env: { PATH: process.env['PATH'], HOME: dir, KHIPU_DB_PATH: path.join(dir, 'archive.db'), ...env },
      cwd: dir,
    })
  }

  function withRunDir(test: (dir: string) => void): void {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-router-e2e-')))
    try {
      test(dir)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const header = (file: string): string => fs.readFileSync(file).subarray(0, 15).toString('latin1')

  it('khipu backup takes DB_KEY_FILE and writes a relative --out in the caller directory', () => {
    withRunDir((dir) => {
      const archive = new Database(path.join(dir, 'archive.db'))
      archive.pragma('key="router-test-key"')
      archive.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY); INSERT INTO messages DEFAULT VALUES')
      archive.close()
      fs.writeFileSync(path.join(dir, 'db-key'), 'router-test-key\n')

      const { status, stdout, stderr } = runIn(dir, ['backup', '--out', 'copy.db'], {
        DB_KEY_FILE: path.join(dir, 'db-key'),
      })

      expect(stderr).toBe('')
      expect(status).toBe(0)
      expect(stdout).toContain(`Backup written: ${path.join(dir, 'copy.db')}`)
      expect(stdout).toContain('Messages verified: 1')
    })
  }, 40000)

  it('khipu ingress takes INGRESS_TOKEN_FILE without reporting a conflict', () => {
    withRunDir((dir) => {
      // Too short on purpose: the refusal shows the value arrived, and nothing listens.
      fs.writeFileSync(path.join(dir, 'token'), 'short-token\n')

      const { status, stdout, stderr } = runIn(dir, ['ingress'], { INGRESS_TOKEN_FILE: path.join(dir, 'token') })

      expect(status).toBe(1)
      expect(stderr).toMatch(/INGRESS_TOKEN.*32/)
      expect(stdout + stderr).not.toMatch(/both set|short-token/)
    })
  }, 40000)

  it('DB_KEY_FILE written only in the run directory .env encrypts the archive, and backup agrees', () => {
    withRunDir((dir) => {
      fs.writeFileSync(path.join(dir, 'db-key'), 'dotenv-test-key\n')
      fs.writeFileSync(path.join(dir, '.env'), `DB_KEY_FILE=${path.join(dir, 'db-key')}\n`)

      const list = runIn(dir, ['list', 'chats'])
      expect(list.stderr).toBe('')
      expect(list.status).toBe(0)
      expect(header(path.join(dir, 'archive.db'))).not.toBe('SQLite format 3')

      // backup loads the same .env itself and resolves secret files again.
      const backup = runIn(dir, ['backup', '--out', 'copy.db'])
      expect(backup.stderr).toBe('')
      expect(backup.status).toBe(0)
      expect(header(path.join(dir, 'copy.db'))).not.toBe('SQLite format 3')
    })
  }, 70000)

  it('DB_KEY_FILE written only in the project .env applies from another directory', () => {
    withRunDir((dir) => {
      fs.writeFileSync(path.join(dir, 'db-key'), 'project-test-key\n')
      const projectEnv = path.join(project, '.env')
      fs.writeFileSync(projectEnv, `DB_KEY_FILE=${path.join(dir, 'db-key')}\n`)
      try {
        const { status, stderr } = runIn(dir, ['list', 'chats'])
        expect(stderr).toBe('')
        expect(status).toBe(0)
        expect(header(path.join(dir, 'archive.db'))).not.toBe('SQLite format 3')
      } finally {
        fs.rmSync(projectEnv, { force: true })
      }
    })
  }, 40000)
})
