import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { initDb, getDb } from '../src/db'
import * as bus from '../src/event-bus'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import { TRIAGE_CONSUMER } from '../src/triage/consumer'
import { insertDecision, listDecisions } from '../src/triage/decision-store'
import { registerVerdictConsumer } from '../src/triage/outbox'
import { startTriage, type TriageHandle } from '../src/triage/runtime'
import { importantDraft, seedExpedition, storeMessage } from './fixtures/triage-fixtures'

class Sink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

const SECRET_TEXT = 'Secret synthetic transaction T-4242 for the test'
let dir: string
let rulesPath: string
let logs: string[]
const handles: TriageHandle[] = []

beforeEach(() => {
  initDb(':memory:')
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-runtime-'))
  rulesPath = path.join(dir, 'khipu.triage.json')
  logs = []
})

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()))
  fs.rmSync(dir, { recursive: true, force: true })
})

function start(env: NodeJS.ProcessEnv = {}): TriageHandle | null {
  const handle = startTriage({
    env: { KHIPU_TRIAGE_CONFIG: rulesPath, ...env },
    log: (l) => { logs.push(l) },
    llmDeps: { sink: new Sink(), writeStderr: () => {} },
    stopGraceMs: 50,
  })
  if (handle !== null) handles.push(handle)
  return handle
}

const writeRules = (doc: unknown): void => fs.writeFileSync(rulesPath, JSON.stringify(doc))
const nowS = (): number => Math.floor(Date.now() / 1000)

describe('startTriage disabled cases (Req 1.12, 13.1)', () => {
  it('stays off without a rules file and logs why', () => {
    expect(start()).toBeNull()
    expect(logs).toEqual([`[triage] disabled (no rules file at ${rulesPath})`])
    expect(bus.getConsumerStatus()).toEqual([])
  })

  it('stays off with KHIPU_TRIAGE=0 even when a rules file exists', () => {
    writeRules({ version: 1 })
    expect(start({ KHIPU_TRIAGE: '0' })).toBeNull()
    expect(logs).toEqual(['[triage] disabled (KHIPU_TRIAGE=0)'])
  })

  it('stays off with an invalid rules file and logs every problem', () => {
    writeRules({ version: 1, rules: [{ id: 'a' }, { id: 'b', policy: 'skip', match: { regex: '(' } }] })
    expect(start()).toBeNull()
    expect(logs.filter((l) => l.startsWith('[triage] rules problem'))).toHaveLength(2)
    expect(logs.at(-1)).toBe('[triage] disabled (invalid rules file)')
  })
})

describe('startTriage running (Req 8.5, 9.4, 9.5, 13.5)', () => {
  it('starts with a broken model configuration and records llm_unavailable fallbacks', async () => {
    writeRules({ version: 1, rules: [{ id: 'all', policy: 'llm', urgency: 'high' }] })
    const handle = start({ KHIPU_LLM_PROVIDER: 'nope' }) as TriageHandle
    expect(handle).not.toBeNull()
    expect(logs.filter((l) => l.startsWith('[triage] llm unavailable: default model client'))).toHaveLength(1)
    const chatId = seedExpedition()
    await storeMessage(chatId, 'live', { text: SECRET_TEXT, timestamp: nowS() })
    await handle.drain() // the loop or the drain records it; drain waits for the loop's in-flight batch
    const decisions = listDecisions(getDb(), { limit: 5 })
    expect(decisions).toHaveLength(1)
    const [d] = decisions
    expect(d).toMatchObject({ outcome: 'fallback', failure: 'llm_unavailable', verdict: { important: true, urgency: 'high' } })
    expect(d.verdict.reason).toBe('Could not triage (llm_unavailable): rule all matched')
  })

  it('writes one log line per decision without message text', async () => {
    writeRules({ version: 1, rules: [{ id: 'all', policy: 'always-notify' }] })
    const handle = start() as TriageHandle
    const chatId = seedExpedition()
    const stored = await storeMessage(chatId, 'live', { text: SECRET_TEXT, timestamp: nowS() })
    await handle.drain()
    const lines = logs.filter((l) => l.startsWith('[triage] event'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(new RegExp(`^\\[triage\\] event ${stored.eventId} slack/work 08-expedition: rule important normal rule=all model=none \\d+ ms decision=1$`))
    expect(logs.join('\n')).not.toContain('T-4242')
  })

  it('prunes at start but keeps a pending important decision behind a registered downstream consumer', () => {
    writeRules({ version: 1 })
    const old = nowS() - 200 * 86_400
    insertDecision(getDb(), importantDraft(1, 1), old)
    insertDecision(getDb(), importantDraft(2, 1, { verdict: { important: false } }), old)
    registerVerdictConsumer('notifier', { startFrom: 'beginning' })
    start()
    expect(listDecisions(getDb(), { limit: 5 }).map((d) => d.id)).toEqual([1])
    expect(logs).toContain('[triage] pruned 1 decisions older than 90 days')
    expect(bus.getConsumerStatus().map((s) => s.consumer)).toEqual([TRIAGE_CONSUMER])
  })

  it('stop is idempotent', async () => {
    writeRules({ version: 1 })
    const handle = start() as TriageHandle
    const first = handle.stop()
    expect(handle.stop()).toBe(first)
    await first
  })
})
