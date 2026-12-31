// Plugin data on every query surface, and failure isolation, end to end. The archive is
// seeded by a real `khipu sync echo-test` child process; MCP tool dispatch and the web
// routes run in-process on that archive, the CLI as child processes.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as path from 'node:path'
import request from 'supertest'
import { initDb, getDb } from '../src/db'
import { dispatchTool } from '../src/tool-registry'
import { createApp } from '../src/web/server'
import { buildHtmlPage } from '../src/web/ui'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'
import { runPage, textOf } from './helpers/web-page'

const ROOT = path.join(__dirname, '..')
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const KHIPU = path.join(ROOT, 'src', 'khipu.ts')
const TIMEOUT_MS = 120_000

let r: PluginRunDir

const khipu = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [TSX, KHIPU, ...args], { cwd: r.dir, env: { ...r.env, ...env }, encoding: 'utf8', timeout: 30_000 })

const ECHO_TEXTS = ['echo hello from the plugin', 'echo reply marmalade', 'echo third message']

beforeAll(() => {
  // The echo plugin sits between a plugin that fails while syncing and one that fails to load.
  r = createPluginRunDir({ plugins: ['fails-on-sync', 'echo', 'throws-on-load'] })
  const sync = khipu(['sync', 'echo-test'], { ECHO_TEST_CONFIGURED: '1' })
  if (sync.status !== 0) throw new Error(`seeding sync failed: ${sync.stdout}\n${sync.stderr}`)
}, TIMEOUT_MS)

afterAll(() => r.cleanup())

describe('surface parity for a plugin platform', () => {
  it('MCP tools, web routes and the CLI return the same echo-test chats and messages', { timeout: TIMEOUT_MS }, async () => {
    initDb(r.dbPath)

    // MCP
    const mcpChats = (await dispatchTool('list_chats', { platform: 'echo-test' })) as { chat_id: number; name: string; platform: string }[]
    expect(mcpChats.map((c) => [c.name, c.platform])).toEqual([['Echo Chat', 'echo-test']])
    const chatId = mcpChats[0].chat_id
    const mcpMessages = (await dispatchTool('list_messages', { platform: 'echo-test' })) as { messages: { text: string }[] }
    expect(mcpMessages.messages.map((m) => m.text).sort()).toEqual(ECHO_TEXTS)
    const mcpByChat = (await dispatchTool('list_messages', { chat_id: chatId })) as { text: string }[] | { messages: { text: string }[] }
    const byChatTexts = (Array.isArray(mcpByChat) ? mcpByChat : mcpByChat.messages).map((m) => m.text).sort()
    expect(byChatTexts).toEqual(ECHO_TEXTS)
    const mcpSearch = (await dispatchTool('search_messages', { query: 'marmalade', platform: 'echo-test' })) as { text: string; chat_id: number }[]
    expect(mcpSearch.map((m) => [m.text, m.chat_id])).toEqual([['echo reply marmalade', chatId]])
    const mcpOther = (await dispatchTool('search_messages', { query: 'marmalade', platform: 'telegram' })) as unknown[]
    expect(mcpOther).toEqual([])

    // Web
    const app = createApp()
    const webChats = (await request(app).get('/api/chats')).body as { chat_id: number; platform: string }[]
    expect(webChats.filter((c) => c.platform === 'echo-test').map((c) => c.chat_id)).toEqual([chatId])
    const webMessages = (await request(app).get(`/api/messages/${chatId}`)).body as { messages?: { text: string }[] } | { text: string }[]
    const webTexts = (Array.isArray(webMessages) ? webMessages : (webMessages.messages ?? [])).map((m) => m.text).sort()
    expect(webTexts).toEqual(ECHO_TEXTS)
    const webSearch = (await request(app).get('/api/search?q=marmalade')).body as { text: string; platform: string; chat_id: number }[]
    expect(webSearch.map((m) => [m.text, m.platform, m.chat_id])).toEqual([['echo reply marmalade', 'echo-test', chatId]])

    // CLI
    const list = khipu(['list', 'messages', '--platform', 'echo-test'])
    expect(list.status).toBe(0)
    for (const text of ECHO_TEXTS) expect(list.stdout).toContain(text)
    const { name } = getDb().prepare('SELECT name FROM chats WHERE id = ?').get(chatId) as { name: string }
    expect(list.stdout).toContain(`${name} (echo-test, Chat #${chatId})`)
    const search = khipu(['search', 'marmalade', '--platform', 'echo-test'])
    expect(search.status).toBe(0)
    expect(search.stdout).toContain('echo reply marmalade')
    expect(search.stdout).toContain(`${name} (echo-test, Chat #${chatId})`)
  })

  it('shows the letter mark and the id as name for a plugin platform in the web UI', async () => {
    const page = await runPage(buildHtmlPage([{ platform: 'echo-test', account: 'default' }]), ['echo-test'])
    const button = page.button('echo-test')
    expect(textOf(button.innerHTML)).toBe('E')
    expect(button.title).toBe('echo-test')
    const badges = page.badges('echo-test')
    expect(badges.map(textOf)).toEqual(['E echo-test', 'E echo-test'])
    for (const html of [button.innerHTML, ...badges]) expect(html).not.toContain('<svg')
  })
})

describe('failure isolation', () => {
  it('broken plugins in the list leave the echo sync, sync status and queries working', { timeout: TIMEOUT_MS }, () => {
    const again = khipu(['sync', 'echo-test'], { ECHO_TEST_CONFIGURED: '1' })
    expect(again.status).toBe(0)
    expect(again.stdout.split('\n')).toContain('incremental')

    const failing = khipu(['sync', 'fails-on-sync-test'])
    expect(failing.status).toBe(1)
    expect(failing.stderr).toContain('fails-on-sync fixture: backfill failed')

    const status = khipu(['sync'], { ECHO_TEST_CONFIGURED: '1' })
    expect(status.status).toBe(0)
    expect(status.stdout).toContain('echo-test:\n  default: ')
    expect(status.stderr).toContain('throws-on-load fixture failed at load time')

    const chats = khipu(['list', 'chats'])
    expect(chats.status).toBe(0)
    expect(chats.stdout).toContain('Echo Chat')
  })

  it('archived echo-test data stays queryable after the plugin is removed from the list', { timeout: TIMEOUT_MS }, async () => {
    r.writePluginList([])
    initDb(r.dbPath)
    const mcp = (await dispatchTool('search_messages', { query: 'marmalade', platform: 'echo-test' })) as { text: string }[]
    expect(mcp.map((m) => m.text)).toEqual(['echo reply marmalade'])
    const web = (await request(createApp()).get('/api/search?q=marmalade')).body as { platform: string }[]
    expect(web.map((m) => m.platform)).toEqual(['echo-test'])
    const cli = khipu(['list', 'messages', '--platform', 'echo-test'])
    expect(cli.status).toBe(0)
    expect(cli.stdout).toContain('echo third message')
    const unknown = khipu(['sync', 'echo-test'])
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain('Unknown platform: "echo-test"')
  })
})
