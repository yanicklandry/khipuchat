// Chat quarantine (failing-chat-quarantine) and plugin platforms: sync status and
// doctor show a plugin account's quarantine state like a built-in's, --retry-quarantined
// is refused for a plugin (contract v1 reports failures per account, so its chats are
// never quarantined), and --forget-quarantined still clears the rows.
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import * as path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

const ROOT = path.resolve(__dirname, '..')
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const KHIPU = path.join(ROOT, 'src', 'khipu.ts')
const CHILD_TIMEOUT_MS = 40_000
const TEST_TIMEOUT_MS = 180_000
const CONFIGURED = { ECHO_TEST_CONFIGURED: '1' }

function khipu(r: PluginRunDir, args: readonly string[]): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [TSX, KHIPU, ...args], {
    cwd: r.dir,
    env: { ...r.env, ...CONFIGURED },
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
  })
}

function seedQuarantined(r: PluginRunDir): void {
  const db = new Database(r.dbPath)
  try {
    const now = Math.floor(Date.now() / 1000)
    db.prepare(
      `INSERT INTO chat_sync_failures (platform, account, chat_external_id, chat_label, consecutive_failures,
         first_failed_at, last_attempt_at, last_error, since_at, quarantined_at, updated_at)
       VALUES ('echo-test', 'default', 'echo-chat', 'Echo Chat', 5, ?, ?, 'remote said no', ?, ?, ?)`,
    ).run(now - 3 * 86_400, now - 60, now - 3 * 86_400, now - 3_600, now - 60)
  } finally {
    db.close()
  }
}

function failureRows(r: PluginRunDir): number {
  const db = new Database(r.dbPath, { readonly: true })
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM chat_sync_failures WHERE platform = 'echo-test'`).get() as { n: number }).n
  } finally {
    db.close()
  }
}

describe('chat quarantine for plugin platforms', () => {
  let r: PluginRunDir
  afterEach(() => r.cleanup())

  it('shows plugin quarantine state, refuses --retry-quarantined, honors --forget-quarantined', { timeout: TEST_TIMEOUT_MS }, () => {
    r = createPluginRunDir({ plugins: ['echo'] })
    const first = khipu(r, ['sync', 'echo-test'])
    expect(first.status, first.stderr).toBe(0)
    seedQuarantined(r)

    const status = khipu(r, ['sync'])
    expect(status.status, status.stderr).toBe(0)
    expect(status.stdout).toContain('echo-test:')
    expect(status.stdout).toMatch(/ {2}default: .*\[1 chat quarantined, see khipu doctor\]/)

    const doctor = khipu(r, ['doctor'])
    const quarantineLine = doctor.stdout.split('\n').find((line) => line.includes('chat quarantine echo-test/default'))
    expect(quarantineLine, doctor.stdout).toBeDefined()
    expect(quarantineLine).toContain('1 chat(s) quarantined')
    expect(doctor.stdout).toContain('Echo Chat')

    const retry = khipu(r, ['sync', 'echo-test', '--retry-quarantined'])
    expect(retry.status).toBe(1)
    expect(retry.stderr).toContain('--retry-quarantined does not apply to plugin platforms')
    expect(failureRows(r)).toBe(1)

    const forget = khipu(r, ['sync', 'echo-test', '--forget-quarantined'])
    expect(forget.status, forget.stderr).toBe(0)
    expect(failureRows(r)).toBe(0)
  })
})
