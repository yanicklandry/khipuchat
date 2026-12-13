import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ChatRequest, ChatResponse } from 'ollama'
import { getDb, initDb } from '../src/db'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import type { OllamaChatPort } from '../src/llm-ollama'
import { recordFeedback } from '../src/triage/feedback'
import { getDecision } from '../src/triage/decision-store'
import { ackVerdicts, readVerdicts, registerVerdictConsumer } from '../src/triage/outbox'
import { startTriage, type TriageHandle } from '../src/triage/runtime'
import { ADV_REPORT, EXPEDITION_RULES, fakeCatalog, seedExpedition, storeMessage } from './fixtures/triage-fixtures'

// The expedition scenario end to end on a temp-file archive (Req 1.3, 1.6, 1.7, 4.4, 6.1,
// 10.1, 10.3, 10.5, 10.6, 11.1, 11.2). Synthetic data and a scripted local model only.

const ANSWER = {
  important: true, urgency: 'high', reason: 'A new transaction needs its ADV report', summary: 'Sam: transaction T-77',
  suggested_action: { id: 'adv-report', params: { transaction: 'T-77' } },
}

class ScriptedPort implements OllamaChatPort {
  readonly requests: ChatRequest[] = []
  async chat(request: ChatRequest & { stream?: false }): Promise<ChatResponse> {
    this.requests.push(request)
    return {
      model: request.model, created_at: new Date(0), message: { role: 'assistant', content: JSON.stringify(ANSWER) }, done: true,
      done_reason: 'stop', total_duration: 0, load_duration: 0, prompt_eval_count: 50, prompt_eval_duration: 0, eval_count: 20, eval_duration: 0,
    }
  }
}

class Sink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

const dirs: string[] = []
const handles: TriageHandle[] = []
afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.stop()))
  getDb().close()
  initDb(':memory:')
  dirs.splice(0).forEach((d) => { fs.rmSync(d, { recursive: true, force: true }) })
})

describe('triage expedition scenario end to end', () => {
  it('decides, hands off to notifier and action-runner, takes feedback, and survives a restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'triage-e2e-'))
    dirs.push(dir)
    const dbPath = path.join(dir, 'khipuchat.db')
    const rulesPath = path.join(dir, 'khipu.triage.json')
    fs.writeFileSync(rulesPath, JSON.stringify({ version: 1, ...EXPEDITION_RULES }))
    const port = new ScriptedPort()
    const sink = new Sink()
    const logs: string[] = []
    const start = (): TriageHandle => {
      const h = startTriage({
        env: { KHIPU_TRIAGE_CONFIG: rulesPath, KHIPU_DB_PATH: dbPath },
        actionCatalog: fakeCatalog([ADV_REPORT]),
        llmDeps: { ollamaClient: port, sink, writeStderr: () => {} },
        log: (l) => { logs.push(l) },
        stopGraceMs: 200,
      }) as TriageHandle
      expect(h).not.toBeNull()
      handles.push(h)
      return h
    }

    initDb(dbPath)
    registerVerdictConsumer('notifier')
    registerVerdictConsumer('action-runner')
    const first = start()
    const chat = seedExpedition()
    const text = 'New transaction T-77 posted for the expedition'
    const stored = await storeMessage(chat, 'live', { text, timestamp: Math.floor(Date.now() / 1000) })
    await first.drain()

    expect(port.requests).toHaveLength(1)
    expect(JSON.stringify(port.requests[0]?.messages)).toContain('preferred action when important: adv-report')
    let decisionId = 0
    for (const consumer of ['notifier', 'action-runner']) {
      const batch = readVerdicts(consumer)
      expect(batch.records).toHaveLength(1)
      const [record] = batch.records
      expect(record).toMatchObject({
        event_id: stored.eventId, message_id: stored.messageId, rule_id: 'expedition-transactions', outcome: 'llm',
        verdict: { important: true, urgency: 'high', reason: ANSWER.reason, suggested_action: { id: 'adv-report', params: { transaction: 'T-77' } } },
        source: { platform: 'slack', account: 'work', chat_name: '08-expedition', chat_type: 'channel', excerpt: text },
      })
      decisionId = record?.decision_id ?? 0
      expect(ackVerdicts(consumer, batch.ackId as number)).toBe(batch.ackId)
    }
    expect(recordFeedback({ decisionId, value: 'not_important', source: 'notifier' })).toMatchObject({ ok: true, previous: null })
    expect(getDecision(getDb(), decisionId)).toMatchObject({ feedback: 'not_important', feedback_source: 'notifier', verdict: { important: true } })
    expect(logs.join('\n')).not.toContain('T-77')

    await first.stop()
    getDb().close()
    initDb(dbPath)
    const second = start()
    await second.drain()
    expect(port.requests).toHaveLength(1)
    expect(readVerdicts('notifier').records).toEqual([])
    expect(readVerdicts('action-runner').records).toEqual([])
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM triage_decisions').get() as { n: number }).n).toBe(1)
  })
})
