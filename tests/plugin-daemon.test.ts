// The real daemon (`watch.ts --once`) with plugins, run from a throwaway copy of the
// project with a temporary archive and run directory, the same way as
// watch-gating.test.ts. The platforms that would get a default account on a local
// host (iMessage, WhatsApp, Zalo) are stubbed in the copy, so nothing reaches a
// desktop app or a real session; no other platform has a credential in this env.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import Database from 'better-sqlite3-multiple-ciphers'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

const ROOT = path.join(__dirname, '..')
const TSX_LOADER = pathToFileURL(path.join(ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
const RUN_TIMEOUT_MS = 40_000
const TEST_TIMEOUT_MS = RUN_TIMEOUT_MS + 15_000

let r: PluginRunDir
let project: string

function stubAdapter(platform: string, factory: string): void {
  fs.writeFileSync(
    path.join(project, 'src', 'platforms', platform, 'sync.ts'),
    `export function ${factory}(account: string) {
  return { platform: '${platform}', account, runBackfill: async () => {}, startListener() {} }
}\n`,
  )
}

beforeEach(() => {
  r = createPluginRunDir({ plugins: ['fails-on-sync', 'echo', 'throws-on-load'] })
  project = path.join(r.dir, 'project')
  fs.mkdirSync(project)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  stubAdapter('imessage', 'createIMessageAdapter')
  stubAdapter('whatsapp', 'createWhatsAppAdapter')
  stubAdapter('zalo', 'createZaloAdapter')
})

afterEach(() => r.cleanup())

function runOnce(env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, path.join(project, 'src', 'watch.ts'), '--once'], {
      cwd: r.dir,
      env: { ...r.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`daemon did not finish:\n${stdout}\n${stderr}`))
    }, RUN_TIMEOUT_MS)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

describe('sync daemon with plugins', () => {
  it('runs a plugin with no config accounts as default, after the built-ins, and isolates a failing plugin', async () => {
    const result = await runOnce({ ECHO_TEST_CONFIGURED: '1' })
    expect(result.code).toBe(0)
    expect(result.stderr).toMatch(/\[plugins\] skipped: .*throws-on-load: failed to load/)
    expect(result.stderr).toContain('[fails-on-sync-test/default] error: fails-on-sync fixture: backfill failed')
    expect(result.stdout).toContain('[echo-test/default] synced 3 new messages')
    expect(result.stdout).toContain('Watch daemon: single-pass complete.')

    const db = new Database(r.dbPath, { readonly: true })
    try {
      const rows = db.prepare(`SELECT c.account AS account, COUNT(*) AS n FROM messages m JOIN chats c ON c.id = m.chat_id
        WHERE c.platform = 'echo-test' GROUP BY c.account`).all()
      expect(rows).toEqual([{ account: 'default', n: 3 }])
      const synced = db.prepare(`SELECT platform, account FROM sync_state WHERE platform LIKE '%-test' ORDER BY platform`).all()
      expect(synced).toEqual([{ platform: 'echo-test', account: 'default' }])
    } finally {
      db.close()
    }
  }, TEST_TIMEOUT_MS)

  it('loads no plugin under the server profile and says so once', async () => {
    const marker = path.join(r.dir, 'loaded.marker')
    const folder = path.join(r.dir, 'marker-plugin')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'index.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')\nmodule.exports = {}\n`)
    r.writePluginList([folder, path.join(ROOT, 'tests', 'fixtures', 'plugins', 'echo')])

    const result = await runOnce({ KHIPU_DEPLOYMENT: 'server', ECHO_TEST_CONFIGURED: '1' })
    expect(result.code).toBe(0)
    expect(fs.existsSync(marker)).toBe(false)
    expect(result.stderr.split('\n').filter((line) => line.includes('[plugins]'))).toEqual([
      `[plugins] plugins are ignored in the server deployment (${r.pluginListPath})`,
    ])
    expect(result.stdout).not.toContain('echo-test')
  }, TEST_TIMEOUT_MS)
})
