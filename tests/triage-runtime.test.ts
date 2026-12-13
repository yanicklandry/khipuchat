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
import { loggingCatalog, startTriage, type TriageHandle } from '../src/triage/runtime'
import type { ChatRequest, ChatResponse } from 'ollama'
import type { OllamaChatPort } from '../src/llm-ollama'
import type { DaemonServiceContext, ServiceHandle } from '../src/daemon-services'
import { DAEMON_SERVICES } from '../src/daemon-services'
import { TRIAGE_SERVICE, createTriageService } from '../src/triage/service'
import { ADV_REPORT, EXPEDITION_RULES, fakeCatalog, importantDraft, seedExpedition, storeMessage } from './fixtures/triage-fixtures'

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

/** An Ollama port whose answers wait until released. */
class HeldPort implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  private readonly waiting: Array<() => void> = []
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    await new Promise<void>((resolve) => { this.waiting.push(resolve) })
    const content = JSON.stringify({ important: true, urgency: 'high', reason: 'late', summary: 's', suggested_action: null })
    return {
      model: request.model, created_at: new Date(0), message: { role: 'assistant', content }, done: true, done_reason: 'stop',
      total_duration: 0, load_duration: 0, prompt_eval_count: 1, prompt_eval_duration: 0, eval_count: 1, eval_duration: 0,
    }
  }
  releaseAll(): void { this.waiting.splice(0).forEach((r) => { r() }) }
}

describe('triage-agent daemon service (Req 1.1, 1.10, 1.11)', () => {
  const serviceHandles: ServiceHandle[] = []
  afterEach(() => { serviceHandles.splice(0).forEach((h) => { h.stop() }) })

  function ctx(mode: 'watch' | 'once', shared: DaemonServiceContext['shared'] = {}): DaemonServiceContext {
    return { db: getDb(), env: { KHIPU_TRIAGE_CONFIG: rulesPath }, mode, shared }
  }
  function startService(c: DaemonServiceContext, port?: OllamaChatPort): ServiceHandle | null {
    const service = createTriageService({ log: (l) => { logs.push(l) }, llmDeps: { sink: new Sink(), writeStderr: () => {}, ollamaClient: port }, stopGraceMs: 5_000 })
    const h = service.start(c)
    if (h !== null) serviceHandles.push(h)
    return h
  }
  const until = async (cond: () => boolean): Promise<void> => {
    for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5))
  }

  it('is registered after event retention and is named triage-agent', () => {
    expect(DAEMON_SERVICES.map((s) => s.name)).toEqual(['event-retention', 'triage-agent', 'notifier', 'action-runner'])
    expect(TRIAGE_SERVICE.name).toBe('triage-agent')
  })

  it('returns null when triage is disabled', () => {
    expect(startService(ctx('watch'))).toBeNull()
    expect(logs).toEqual([`[triage] disabled (no rules file at ${rulesPath})`])
  })

  it('forwards ctx.shared.actionCatalog', async () => {
    writeRules({ version: 1, rules: [{ id: 'all', policy: 'always-notify', action: { id: 'adv-report', params: { transaction: 'T-1' } } }] })
    const catalog = fakeCatalog([ADV_REPORT])
    const h = startService(ctx('once', { actionCatalog: catalog })) as ServiceHandle
    await storeMessage(seedExpedition(), 'live', { text: 'transaction T-1', timestamp: nowS() })
    await h.drain(5_000)
    const [d] = listDecisions(getDb(), { limit: 5 })
    expect(d?.verdict.suggested_action).toEqual({ id: 'adv-report', params: { transaction: 'T-1' } })
    expect(catalog.calls).toBeGreaterThan(0)
  })

  it("'once' drains every pending live event", async () => {
    writeRules({ version: 1, ...EXPEDITION_RULES, rules: [{ id: 'all', policy: 'always-notify' }] })
    const chat = seedExpedition()
    const h = startService(ctx('once')) as ServiceHandle
    for (let i = 0; i < 3; i++) await storeMessage(chat, 'live', { text: `n${i}`, timestamp: nowS() })
    await h.drain(5_000)
    expect(listDecisions(getDb(), { limit: 10 })).toHaveLength(3)
    expect(bus.getConsumerStatus().find((s) => s.consumer === TRIAGE_CONSUMER)?.pending_live).toBe(0)
  })

  it("'once' leaves the rest unacknowledged when the bound passes", async () => {
    writeRules({ version: 1, rules: [{ id: 'all', policy: 'llm' }] })
    const port = new HeldPort()
    const chat = seedExpedition()
    const h = startService(ctx('once'), port) as ServiceHandle
    await storeMessage(chat, 'live', { text: 'a', timestamp: nowS() })
    await storeMessage(chat, 'live', { text: 'b', timestamp: nowS() })
    await h.drain(50)
    port.releaseAll()
    await new Promise((r) => setTimeout(r, 20))
    expect(listDecisions(getDb(), { limit: 10 })).toEqual([])
    expect(bus.getConsumerStatus().find((s) => s.consumer === TRIAGE_CONSUMER)?.pending_live).toBe(2)
  })

  it("'watch' starts no new evaluation and discards the in-flight draft after the grace", async () => {
    writeRules({ version: 1, rules: [{ id: 'all', policy: 'llm' }] })
    const port = new HeldPort()
    const h = startService(ctx('watch'), port) as ServiceHandle
    await storeMessage(seedExpedition(), 'live', { text: 'a', timestamp: nowS() })
    await until(() => port.requests.length === 1)
    const t0 = Date.now()
    await h.drain(40)
    expect(Date.now() - t0).toBeLessThan(1_000)
    await storeMessage(seedExpedition(), 'live', { text: 'b', timestamp: nowS() })
    port.releaseAll()
    await new Promise((r) => setTimeout(r, 30))
    expect(port.requests).toHaveLength(1)
    expect(listDecisions(getDb(), { limit: 10 })).toEqual([])
  })

  it('a repeated stop() has no effect', () => {
    writeRules({ version: 1 })
    const h = startService(ctx('watch')) as ServiceHandle
    h.stop()
    expect(() => { h.stop() }).not.toThrow()
  })
})

describe('review fixes: retention cursor and catalog logging (Req 8.6, 13.1)', () => {
  it('releases a stale triage cursor when triage is off, so event retention is not held back', () => {
    bus.registerConsumer(TRIAGE_CONSUMER)
    expect(start({ KHIPU_TRIAGE: '0' })).toBeNull()
    expect(bus.getConsumerStatus()).toEqual([])
    expect(logs).toContain('[triage] released its event cursor; triage starts from new events when enabled again')
  })

  it('logs a catalog read failure and dropped descriptors once each', () => {
    const lines: string[] = []
    const failing = loggingCatalog({ listActions: () => { throw new Error('registry offline') } }, (l) => { lines.push(l) })
    expect(() => failing.listActions()).toThrow('registry offline')
    expect(() => failing.listActions()).toThrow('registry offline')
    expect(lines).toEqual(['[triage] action catalog could not be read: registry offline'])
    const bad = loggingCatalog({ listActions: () => [{ id: 'Bad Id', description: 'x', params_schema: { type: 'object' } }] }, (l) => { lines.push(l) })
    bad.listActions()
    bad.listActions()
    expect(lines).toHaveLength(2)
  })
})
