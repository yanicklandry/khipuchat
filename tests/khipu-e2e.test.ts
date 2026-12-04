/**
 * E2E smoke tests for the khipu CLI.
 *
 * These tests spawn actual child processes via tsx and verify exit codes and
 * output. Data-querying commands (search, list messages) accept either real rows
 * or an explicit empty-results message, making the suite safe to run against
 * any DB state (empty or populated).
 *
 * The sync status cases read the project's local archive, so they need it to be
 * absent, or readable without settings from the project's .env file (the
 * temporary directory case does not load that file).
 */
import { describe, it, expect } from 'vitest'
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

// Real router, real child. Each run uses an empty temporary directory (so no .env or
// registry file is read), a temporary archive, and none of the developer's environment.
describe('khipu secret files reach a real child (cloud-deployment 7)', () => {
  function runIn(dir: string, args: string[], env: Record<string, string>) {
    return spawnSync(process.execPath, [TSX, KHIPU, ...args], {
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
})
