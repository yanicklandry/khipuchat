import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { initDb, getDb } from '../src/db'
import { TRIAGE_USAGE } from '../src/triage/usage'
import { EMPTY_ACTION_CATALOG, snapshotCatalog } from '../src/triage/action-catalog'
import { runTriageCli, type RunTriageCliOptions } from '../src/triage/cli'
import { insertDecision, listDecisions } from '../src/triage/decision-store'
import { readVerdicts, registerVerdictConsumer } from '../src/triage/outbox'
import { createSlackWatchLookup, lintRules, type SlackWatchLookup } from '../src/triage/rules-lint'
import {
  ADV_REPORT, EXPEDITION_RULES, NOW_S, fakeCatalog, fakeJudge, importantDraft, judgeOk, ruleSet, seedExpedition, storeMessage, storePlain,
} from './fixtures/triage-fixtures'

let dir: string
let rulesPath: string
let out: string[]
let err: string[]

beforeEach(() => {
  initDb(':memory:')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-cli-'))
  rulesPath = path.join(dir, 'khipu.triage.json')
  out = []
  err = []
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

const writeRules = (doc: unknown): void => fs.writeFileSync(rulesPath, JSON.stringify(doc))
const watching = (watch: string[]): SlackWatchLookup => ({ watchedFor: () => [{ account: 'work', watch }] })

function run(argv: string[], over: RunTriageCliOptions = {}): Promise<number> {
  return runTriageCli(argv, {
    env: { KHIPU_TRIAGE_CONFIG: rulesPath },
    out: (l) => { out.push(l) },
    err: (l) => { err.push(l) },
    openDb: () => getDb(),
    slack: watching([]),
    nowMs: () => NOW_S * 1000,
    llmDeps: { writeStderr: () => {} },
    ...over,
  })
}

const decisionCount = (): number => (getDb().prepare('SELECT COUNT(*) AS n FROM triage_decisions').get() as { n: number }).n

describe('lintRules (Req 12.2)', () => {
  const set = ruleSet(EXPEDITION_RULES)

  it('warns about a mapped action missing from the catalog', () => {
    const warnings = lintRules(set, snapshotCatalog(EMPTY_ACTION_CATALOG), watching(['08-expedition']))
    expect(warnings).toEqual([`rule 'expedition-transactions': action 'adv-report' is not in the available action list; no action will be suggested`])
  })

  it('warns about a Slack chat absent from the watch list, and not when present', () => {
    const snap = snapshotCatalog(fakeCatalog([ADV_REPORT]))
    expect(lintRules(set, snap, watching(['08-expedition']))).toEqual([])
    expect(lintRules(set, snap, watching(['general']))[0]).toContain(`chat '08-expedition' is not in Slack watch list for account 'work'`)
  })

  it('warns for a rule with no platform filter whose account filter names a Slack account', () => {
    const accountOnly = ruleSet({ rules: [{ id: 'acct', match: { account: 'work', chat: '#08-expedition' }, policy: 'llm' }] })
    expect(lintRules(accountOnly, snapshotCatalog(EMPTY_ACTION_CATALOG), watching(['general']))[0]).toContain(`rule 'acct': chat '08-expedition' is not in Slack watch list`)
    const anywhere = ruleSet({ rules: [{ id: 'any', match: { chat: '#08-expedition' }, policy: 'llm' }] })
    expect(lintRules(anywhere, snapshotCatalog(EMPTY_ACTION_CATALOG), watching(['general']))).toEqual([])
  })

  it('returns no Slack warnings when Slack is not configured', () => {
    const lookup = createSlackWatchLookup({}, () => { throw new Error('no accounts file') })
    expect(lookup.watchedFor(null)).toEqual([])
  })
})

describe('khipu triage usage and errors (Req 12.12)', () => {
  it('prints usage and exits 1 without a subcommand, 0 with help', async () => {
    expect(await run([])).toBe(1)
    expect(out[0]).toContain('Usage: khipu triage')
    expect(await run(['help'])).toBe(0)
  })

  it('exits 1 on an unknown subcommand or option', async () => {
    expect(await run(['nope'])).toBe(1)
    expect(err[0]).toContain('unknown command "nope"')
    expect(await run(['log', '--bogus'])).toBe(1)
  })
})

describe('khipu triage test --rules (Req 12.1 to 12.3)', () => {
  it('reports a missing rules file with exit 1', async () => {
    expect(await run(['test', '--rules'])).toBe(1)
    expect(out[0]).toBe(`no rules file at ${rulesPath}`)
  })

  it('lists every problem of an invalid file with exit 1', async () => {
    writeRules({ version: 1, rules: [{ id: 'Bad Id', policy: 'maybe' }] })
    expect(await run(['test', '--rules'])).toBe(1)
    expect(out[0]).toMatch(/^invalid rules file .* \(\d+ problems\)$/)
    expect(out.length).toBeGreaterThan(2)
  })

  it('validates a good file and warns with the default (empty) catalog', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    expect(await run(['test', '--rules'])).toBe(0)
    expect(out[0]).toMatch(/^ok version [0-9a-f]{12}, 2 rules/)
    expect(out.some((l) => l.includes(`action 'adv-report' is not in the available action list`))).toBe(true)
  })

  it('uses the injected catalog: no missing-action warning', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    expect(await run(['test', '--rules'], { catalog: fakeCatalog([ADV_REPORT]), slack: watching(['08-expedition']) })).toBe(0)
    expect(out.filter((l) => l.startsWith('warning:'))).toEqual([])
  })

  it('previews listed messages without a model call and stores nothing', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    const chat = seedExpedition()
    const tx = storePlain(chat, { text: 'New transaction T-77 posted' })
    const lunch = storePlain(chat, { text: 'lunch at noon?' })
    const mine = storePlain(chat, { text: 'transaction T-1', is_sender: 1 })
    const judge = fakeJudge(judgeOk())
    expect(await run(['test', '--rules', '--message', String(tx), '--message', String(lunch), '--message', String(mine)], { judge })).toBe(0)
    expect(out.find((l) => l.startsWith(`message ${tx} `))).toContain('rule expedition-transactions => llm; would ask model')
    expect(out.find((l) => l.startsWith(`message ${lunch} `))).toContain('rule noise => skip; no model')
    expect(out.find((l) => l.startsWith(`message ${mine} `))).toContain('skipped (own_message)')
    expect(judge.calls).toEqual([])
    expect(decisionCount()).toBe(0)
  })

  it('previews the most recent messages with --recent, as JSON', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    const chat = seedExpedition()
    storePlain(chat, { text: 'one', timestamp: NOW_S - 100 })
    const newest = storePlain(chat, { text: 'two', timestamp: NOW_S - 10 })
    expect(await run(['test', '--rules', '--recent', '1', '--json'])).toBe(0)
    const parsed = JSON.parse(out.join('\n')) as { ok: boolean; previews: Array<{ message_id: number }> }
    expect(parsed.ok).toBe(true)
    expect(parsed.previews.map((p) => p.message_id)).toEqual([newest])
  })

  it('exits 1 for an unknown message id', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    expect(await run(['test', '--rules', '--message', '999'])).toBe(1)
    expect(err).toContain('khipu triage: no message 999')
  })

  it('validates another file with --file', async () => {
    const other = path.join(dir, 'other.json')
    fs.writeFileSync(other, JSON.stringify({ version: 1 }))
    expect(await run(['test', '--rules', '--file', other])).toBe(0)
    expect(out[0]).toContain('0 rules')
  })
})

describe('khipu triage replay (Req 12.4 to 12.6)', () => {
  it('shows the stored decision next to a new evaluation and stores nothing', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    const chat = seedExpedition()
    const { messageId, eventId } = await storeMessage(chat, 'live', { text: 'transaction T-9 arrived', timestamp: NOW_S - 99_999 })
    insertDecision(getDb(), importantDraft(eventId, messageId), NOW_S)
    const judge = fakeJudge(judgeOk({ reason: 'Replayed reason' }))
    expect(await run(['replay', String(messageId)], { judge, catalog: fakeCatalog() })).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('stored:')
    expect(text).toContain('replay:')
    expect(text).toContain('Replayed reason')
    expect(judge.calls).toHaveLength(1)
    expect(decisionCount()).toBe(1)
  })

  it('--save stores a replay that never enters the hand-off feed', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    const chat = seedExpedition()
    const { messageId, eventId } = await storeMessage(chat, 'live', { text: 'transaction T-9 arrived' })
    const storedId = insertDecision(getDb(), importantDraft(eventId, messageId), NOW_S)
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    expect(await run(['replay', String(messageId), '--save', '--json'], { judge: fakeJudge(judgeOk()) })).toBe(0)
    const parsed = JSON.parse(out.join('\n')) as { saved_id: number }
    const saved = listDecisions(getDb(), { limit: 10 }).find((d) => d.id === parsed.saved_id)
    expect(saved?.kind).toBe('replay')
    expect(saved?.replay_of).toBe(storedId)
    expect(readVerdicts('notifier').records.map((v) => v.decision_id)).toEqual([storedId])
  })

  it('--rules-only asks no model', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    const id = storePlain(seedExpedition(), { text: 'transaction T-3' })
    const judge = fakeJudge(judgeOk())
    expect(await run(['replay', String(id), '--rules-only'], { judge })).toBe(0)
    expect(out.join('\n')).toContain('rules only: ')
    expect(judge.calls).toEqual([])
  })

  it('exits 1 for an unknown message', async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES })
    expect(await run(['replay', '4242'])).toBe(1)
    expect(err).toContain('khipu triage: no message 4242')
  })
})

describe('khipu triage log, show, status, feedback (Req 12.7 to 12.11)', () => {
  async function seedDecisions(): Promise<{ important: number; skipped: number }> {
    const chat = seedExpedition()
    const a = await storeMessage(chat, 'live', { text: 'transaction T-1' })
    const b = await storeMessage(chat, 'live', { text: 'lunch?' })
    const important = insertDecision(getDb(), importantDraft(a.eventId, a.messageId), NOW_S - 10)
    const skipped = insertDecision(getDb(), importantDraft(b.eventId, b.messageId, {
      outcome: 'skipped', skip_reason: 'rule', rule_id: 'noise', verdict: { important: false, urgency: 'low', reason: 'noise' },
    }), NOW_S - 5)
    return { important: important as number, skipped: skipped as number }
  }

  it('log lists newest first and filters important only', async () => {
    const ids = await seedDecisions()
    expect(await run(['log'])).toBe(0)
    expect(out.map((l) => l.split(' ')[0])).toEqual([`#${ids.skipped}`, `#${ids.important}`])
    out.length = 0
    expect(await run(['log', '--important', '--json'])).toBe(0)
    expect((JSON.parse(out.join('\n')) as Array<{ id: number }>).map((d) => d.id)).toEqual([ids.important])
  })

  it('show prints one decision and exits 1 for an unknown id', async () => {
    const ids = await seedDecisions()
    expect(await run(['show', String(ids.important)])).toBe(0)
    expect(out[0]).toContain(`decision #${ids.important} (event)`)
    expect(await run(['show', '777'])).toBe(1)
    expect(err).toContain('khipu triage: no decision 777')
  })

  it('feedback records the value and reports the previous one', async () => {
    const ids = await seedDecisions()
    expect(await run(['feedback', String(ids.important), 'not-important'])).toBe(0)
    expect(out[0]).toBe(`decision #${ids.important}: feedback not_important (was none)`)
    expect(await run(['feedback', String(ids.important), 'important'])).toBe(0)
    expect(out[1]).toContain('(was not_important)')
    expect(await run(['feedback', '888', 'important'])).toBe(1)
    expect(await run(['feedback', String(ids.important), 'maybe'])).toBe(1)
  })

  it('status reports disabled state, counts and downstream consumers', async () => {
    await seedDecisions()
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    expect(await run(['status'])).toBe(0)
    expect(out[0]).toBe('triage: disabled (no rules file)')
    expect(out.some((l) => l.startsWith('downstream notifier: '))).toBe(true)
    writeRules({ version: 1, ...EXPEDITION_RULES })
    out.length = 0
    expect(await run(['status', '--json'])).toBe(0)
    const s = JSON.parse(out.join('\n')) as { enabled: boolean; rules_count: number; last_24h: Record<string, number> }
    expect(s.enabled).toBe(true)
    expect(s.rules_count).toBe(2)
    expect(s.last_24h['rule']).toBe(1)
  })
})

describe('khipu triage on a fresh process (smoke regressions)', () => {
  it('status and feedback open the archive before reading the global consumer state', async () => {
    const file = path.join(dir, 'archive.db')
    initDb(file)
    registerVerdictConsumer('notifier')
    const id = insertDecision(getDb(), importantDraft(null, 1), NOW_S) as number
    getDb().close()
    initDb(':memory:')
    const openFile = (): ReturnType<typeof getDb> => initDb(file)
    expect(await run(['status', '--json'], { openDb: openFile })).toBe(0)
    expect((JSON.parse(out.join('\n')) as { downstream: Array<{ consumer: string }> }).downstream.map((d) => d.consumer)).toEqual(['notifier'])
    getDb().close()
    initDb(':memory:')
    expect(await run(['feedback', String(id), 'important'], { openDb: openFile })).toBe(0)
    getDb().close()
  })

  it('the usage is shared with the router', async () => {
    expect(await run(['--help'])).toBe(0)
    expect(out[0]).toBe(TRIAGE_USAGE)
  })
})
