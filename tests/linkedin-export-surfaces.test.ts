// Imported LinkedIn messages on every query surface: the MCP tools, the CLI and the web UI must all return
// what the export held. A Telegram chat with the same words is there to be left out by the platform filter.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import vm from 'node:vm'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { knownCliPlatforms } from '../src/cli-platforms'
import { getDb, initDb, insertMessage, upsertChat } from '../src/db'
import { embedNewChats, embedNewMessages } from '../src/index-embeddings'
import { runList } from '../src/khipu-list'
import { buildPlan } from '../src/platforms/linkedin/export/plan'
import { readMessages } from '../src/platforms/linkedin/export/rows'
import { storePlan } from '../src/platforms/linkedin/export/store'
import { handleListArchiveMessages, handleListChats, listArchiveAccounts } from '../src/query-handlers'
import { dispatchTool } from '../src/tool-registry'
import { upsertEmbeddingMeta } from '../src/vec-db'
import { createApp } from '../src/web/server'
import { messagesCsv } from './helpers/linkedin-export'
import { createPluginRunDir } from './helpers/plugin-run-dir'
import { textOf } from './helpers/web-page'

// Stands in for the model, which is never loaded: one direction per topic, so texts without a common word can match.
const { vectorOf } = vi.hoisted(() => {
  const topics = [/déjeuner|something to eat/i, /budget|money/i]
  return {
    vectorOf: (text: string) => {
      const vector = new Float32Array(384)
      topics.forEach((topic, i) => { if (topic.test(text)) vector[i] = 1 })
      if (!vector.includes(1)) vector[383] = 1
      return vector
    },
  }
})
vi.mock('../src/embeddings', async (original) => ({
  ...await original<typeof import('../src/embeddings')>(),
  embed: vi.fn(async (input: string[]) => input.map(vectorOf)),
  embedOne: vi.fn(async (text: string) => vectorOf(text)),
}))

const SAM = 'https://www.linkedin.com/in/sam-sample'
const ZOE = 'https://www.linkedin.com/in/zoe-example'
const ALEX = 'https://www.linkedin.com/in/alex-test'
const MARKUP = 'Budget: 1 < 2 & <img src=x onerror="alert(1)">'

const fromZoe = { conversationId: 'c-direct', from: 'Zoé Müller', senderProfile: ZOE }
const toZoe = { conversationId: 'c-direct', from: 'Sam Sample', senderProfile: SAM, to: 'Zoé Müller', recipientProfiles: ZOE }
const team = { conversationId: 'c-team', title: 'R&D <équipe>' }
const minute = (n: number): string => `2024-01-02 03:0${n}:00 UTC`

/** Newest first, as LinkedIn writes it. */
const EXPORT = messagesCsv([
  {
    ...team, date: minute(5), content: 'Déjeuner noted', from: 'Sam Sample', senderProfile: SAM,
    to: 'Zoé Müller,Alex Test', recipientProfiles: `${ZOE},${ALEX}`,
  },
  {
    ...team, date: minute(4), content: MARKUP, from: 'Alex Test', senderProfile: ALEX,
    to: 'Sam Sample,Zoé Müller', recipientProfiles: `${SAM},${ZOE}`,
  },
  { ...fromZoe, date: minute(3), content: '', attachments: 'https://example.com/file' },
  { ...toZoe, date: minute(2), content: 'Avec plaisir' },
  { ...fromZoe, date: minute(1), content: 'Déjeuner demain ?' },
])

/** A message as a surface shows it. */
interface Shown { chat: string; sender: string; text: string; time: number; sent: boolean }

const shown = (n: number, chat: string, sender: string, text: string): Shown =>
  ({ chat, sender, text, time: Date.UTC(2024, 0, 2, 3, n) / 1000, sent: sender === 'Sam Sample' })
/** What the export holds, oldest first. */
const MESSAGES: readonly Shown[] = [
  shown(1, 'Zoé Müller', 'Zoé Müller', 'Déjeuner demain ?'),
  shown(2, 'Zoé Müller', 'Sam Sample', 'Avec plaisir'),
  shown(3, 'Zoé Müller', 'Zoé Müller', '[other]'),
  shown(4, 'R&D <équipe>', 'Alex Test', MARKUP),
  shown(5, 'R&D <équipe>', 'Sam Sample', 'Déjeuner noted'),
]
const [LUNCH, , , BUDGET, NOTED] = MESSAGES
const TELEGRAM_TEXT = 'Déjeuner au bureau, budget serré'

interface Chat { chat_id: number; name: string; type: string; message_count: number; platform: string }
interface Message {
  chat_id: number; chat_name: string; sender_name: string; text: string | null
  type: string; timestamp: number; is_sender: number; platform: string
}

const web = async <T>(url: string): Promise<T> => {
  const response = await request(createApp()).get(url)
  expect(response.status).toBe(200)
  return response.body as T
}
const mcp = async <T>(tool: string, args: Record<string, unknown>): Promise<T> =>
  await dispatchTool(tool, { platform: 'linkedin', ...args }) as T

/** The lines `khipu list <args>` prints. */
async function list(...args: string[]): Promise<string[]> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await runList(args, { handleListChats, handleListArchiveMessages, listArchiveAccounts, knownPlatforms: knownCliPlatforms })
    return log.mock.calls.map((call) => call.join(' '))
  } finally {
    log.mockRestore()
  }
}

const chatId = (name: string): number =>
  getDb().prepare('SELECT id FROM chats WHERE name = ?').pluck().get(name) as number
const isLinkedIn = ({ platform }: { platform: string }): boolean => platform === 'linkedin'
/** What a search result tells about a message: it has no sent mark. */
const found = ({ chat_name, sender_name, text, timestamp }: Message): Omit<Shown, 'sent'> =>
  ({ chat: chat_name, sender: sender_name, text: text ?? '', time: timestamp })
const unmarked = ({ sent: _sent, ...message }: Shown): Omit<Shown, 'sent'> => message
/** Matches of equal rank come in no fixed order. */
const oldestFirst = (messages: Message[]): Message[] => [...messages].sort((a, b) => a.timestamp - b.timestamp)

/** The archive already has a semantic index and a Telegram chat when the export is imported. */
beforeEach(async () => {
  initDb(':memory:')
  const id = upsertChat({
    external_id: 'tg', account: 'default', name: 'Office', type: 'group', username: null, platform: 'telegram',
  })
  insertMessage({
    external_id: 'tg-1', chat_id: id, sender_id: '1', sender_name: 'Kim', text: TELEGRAM_TEXT, type: 'text',
    timestamp: LUNCH.time - 60, is_sender: 0, reply_to_external_id: null, platform: 'telegram',
  })
  await embedNewMessages([id])
  await embedNewChats([id])
  upsertEmbeddingMeta('messages', 1)
  upsertEmbeddingMeta('chats', 1)

  const file = readMessages(Buffer.from(EXPORT))
  if (file.kind !== 'ok') throw new Error(file.kind)
  const result = buildPlan([file.rows], null, SAM)
  if (!result.ok) throw new Error(result.reason)
  await storePlan(result.plan, 'default')
})

describe('imported chats and messages', () => {
  it('are listed alike by MCP, the CLI and the web, with the sent marks', async () => {
    const expected = [
      { chat_id: chatId('R&D <équipe>'), name: 'R&D <équipe>', type: 'group', message_count: 2 },
      { chat_id: chatId('Zoé Müller'), name: 'Zoé Müller', type: 'private', message_count: 3 },
    ]
    expect(await mcp('list_chats', {})).toMatchObject(expected)
    expect(await list('chats', '--platform', 'linkedin'))
      .toEqual(expected.map((c) => `[${c.chat_id}] ${c.name} (linkedin, ${c.type}, ${c.message_count} msgs)`))
    const webChats = await web<Chat[]>('/api/chats')
    expect(webChats).toHaveLength(3)
    expect(webChats.filter(isLinkedIn)).toMatchObject(expected)

    const newestFirst = [...MESSAGES].reverse()
    const archive = await mcp<{ messages: Message[] }>('list_messages', {})
    expect(archive.messages.map((m) => ({ ...found(m), sent: m.is_sender === 1 }))).toEqual(newestFirst)

    expect(await list('messages', '--platform', 'linkedin')).toEqual(newestFirst.flatMap((m) => [
      `[${new Date(m.time * 1000).toLocaleString()}] ${m.chat} (linkedin, Chat #${chatId(m.chat)})`,
      `  ${m.sender}: ${m.text}`,
      '',
    ]))

    for (const { chat_id, name } of expected) {
      const inChat = MESSAGES.filter(({ chat }) => chat === name)
      const surfaces = [
        await mcp<{ messages: Message[] }>('list_messages', { chat_id }),
        await web<{ messages: Message[] }>(`/api/messages/${chat_id}`),
      ]
      for (const { messages } of surfaces) {
        expect(messages.map((m) => ({
          ...found({ ...m, chat_name: name, text: m.text ?? `[${m.type}]` }), sent: m.is_sender === 1,
        }))).toEqual(inChat)
      }
    }
  })

  it('are found alike by a keyword search of MCP, the CLI and the web', { timeout: 60_000 }, async () => {
    const expected = [LUNCH, NOTED].map(unmarked)
    expect((await mcp<Message[]>('search_messages', { query: 'déjeuner' })).map(found)).toEqual(expected)

    const webResults = await web<Message[]>(`/api/search?q=${encodeURIComponent('déjeuner')}`)
    expect(webResults.map(({ text }) => text)).toEqual([TELEGRAM_TEXT, LUNCH.text, NOTED.text])
    expect(webResults.filter(isLinkedIn).map(found)).toEqual(expected)

    // `khipu search` and `khipu messages` have no function to call: their script runs on a copy of the archive.
    const dir = createPluginRunDir()
    try {
      getDb().prepare('VACUUM INTO ?').run(dir.dbPath)
      const root = path.join(__dirname, '..')
      const run = (...args: string[]): string => {
        const script = [path.join(root, 'node_modules', '.bin', 'tsx'), path.join(root, 'src', 'cli.ts')]
        const child = spawnSync(process.execPath, [...script, ...args], { cwd: dir.dir, env: dir.env, encoding: 'utf8' })
        expect(child).toMatchObject({ status: 0, stderr: '' })
        return child.stdout.replace(/\[[^\]]*\d:\d\d:\d\d[^\]]*\] /g, '')
      }
      expect(run('search', 'déjeuner', '--platform', 'linkedin')).toBe('\nKeyword search: "déjeuner"\n\n'
        + expected.map((m) => `${m.chat} (linkedin, Chat #${chatId(m.chat)})\n  ${m.sender}: ${m.text}\n\n`).join(''))
      // The command shows a sent message with a right arrow, and a received one with a left arrow.
      expect(run('messages', String(chatId('Zoé Müller')))).toBe(MESSAGES.slice(0, 3)
        .map((m) => `${m.sent ? '\u2192' : '\u2190'} ${m.sender}: ${m.text}\n`).join(''))
    } finally {
      dir.cleanup()
    }
  })

  it('are found by meaning, without another command after the import', async () => {
    const near = await mcp<Array<Message & { distance: number }>>('semantic_search_messages', { query: 'something to eat' })
    expect(near.every(isLinkedIn)).toBe(true)
    expect(oldestFirst(near.filter(({ distance }) => distance < 0.5)).map(found)).toEqual([LUNCH, NOTED].map(unmarked))

    const webResults = oldestFirst(await web('/api/semantic-search?q=something%20to%20eat&limit=3'))
    expect(webResults.map(({ text }) => text)).toEqual([TELEGRAM_TEXT, LUNCH.text, NOTED.text])
    expect(webResults.filter(isLinkedIn).map(found)).toEqual([LUNCH, NOTED].map(unmarked))

    expect(await mcp('semantic_find_contacts', { query: 'who decides about money' }))
      .toMatchObject([{ chat_id: chatId('R&D <équipe>'), name: 'R&D <équipe>', platform: 'linkedin', message_count: 2 }])
  })
})

/** The DOM features the page needs here. As in a browser, new markup replaces the children. */
class PageElement {
  className = ''
  value = ''
  title = ''
  textContent = ''
  dataset: Record<string, unknown> = {}
  children: PageElement[] = []
  classList = { add() {}, remove() {}, toggle() {} }
  private markup = ''
  private listeners: Record<string, (event: unknown) => unknown> = {}
  get innerHTML(): string { return this.markup }
  set innerHTML(markup: string) { this.markup = markup; this.children = [] }
  setAttribute(): void {}
  appendChild(child: PageElement): void { this.children.push(child) }
  addEventListener(type: string, listener: (event: unknown) => unknown): void { this.listeners[type] = listener }
  click(target: PageElement = this): unknown { return this.listeners.click({ target: { closest: () => target } }) }
}

/** Runs the page of the web server, with its requests answered by the real routes. */
async function openPage(): Promise<(id: string) => PageElement> {
  const elements = new Map<string, PageElement>()
  const byId = (id: string): PageElement => {
    const element = elements.get(id) ?? new PageElement()
    elements.set(id, element)
    return element
  }
  const { text: html } = await request(createApp()).get('/')
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
    document: { getElementById: byId, createElement: () => new PageElement(), querySelectorAll: () => [] },
    fetch: async (url: string) => ({ json: () => web(url) }),
    requestAnimationFrame: () => {},
  })
  await vi.waitFor(() => expect(byId('chat-list').children).not.toEqual([]))
  return byId
}

describe('the web page', () => {
  const markup = (element: PageElement): string[] => element.children.map(({ innerHTML }) => innerHTML)

  it('filters on the imported platform and labels its chats LinkedIn', async () => {
    const byId = await openPage()
    expect(byId('chat-list').children).toHaveLength(3)

    const filter = byId('platform-filter')
    const button = filter.children.find(({ dataset }) => dataset.platform === 'linkedin')!
    expect(button.title).toBe('LinkedIn')
    filter.click(button)

    const chats = markup(byId('chat-list'))
    expect(chats.map(textOf)).toEqual(['R&amp;D &lt;équipe&gt;L LinkedIn Group2 msgs', 'Zoé MüllerL LinkedIn3 msgs'])
    for (const chat of chats) expect(chat).toContain(' title="LinkedIn"')
  })

  it('shows a chat with its sent messages apart, and markup in a message as text', async () => {
    const byId = await openPage()
    const panel = byId('panel')
    byId('chat-list').children.find(({ innerHTML }) => innerHTML.includes('équipe'))!.click()
    await vi.waitFor(() => expect(panel.children).toHaveLength(2))

    expect(panel.children.map(({ className }) => className)).toEqual(['msg received', 'msg sent'])
    const [received, sent] = markup(panel)
    expect(received).toContain('Alex Test')
    expect(received).toContain('Budget: 1 &lt; 2 &amp; &lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(received).not.toContain('<img')
    expect(sent).toContain('Déjeuner noted')
  })

  it('shows the label and the escaped text in search results', async () => {
    const byId = await openPage()
    byId('q').value = 'budget onerror'
    await byId('search-btn').click()

    const [result, ...others] = markup(byId('panel'))
    expect(others).toEqual([])
    expect(textOf(result)).toContain('R&amp;D &lt;équipe&gt; L LinkedIn')
    expect(result).toContain('Alex Test</strong>: Budget: 1 &lt; 2 &amp; &lt;img src=x')
    expect(result).not.toContain('<img')
  })
})
