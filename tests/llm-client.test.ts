import { describe, it, expect } from 'vitest'
import type { CallLogEntry, CallLogSink } from '../src/llm-call-log'
import { createLlmClient } from '../src/llm-client'
import { LlmError } from '../src/llm-errors'
import type { LlmMessage, LlmResponseSchema } from '../src/llm-types'
import { CLOUD_INFO, FakeLlmTransport, LOCAL_INFO, textResponse, toolCallResponse } from './fixtures/fake-llm-transport'

class MemorySink implements CallLogSink {
  readonly entries: CallLogEntry[] = []
  write(entry: CallLogEntry): void { this.entries.push(entry) }
}

interface Verdict { important: boolean; reason: string }
const schemaObject = { type: 'object', properties: { important: { type: 'boolean' }, reason: { type: 'string' } }, required: ['important', 'reason'] }
const verdict: LlmResponseSchema<Verdict> = { name: 'triage_verdict', schema: schemaObject }

const SECRET_TEXT = 'my bank pin is 4242'
const messages: LlmMessage[] = [{ role: 'system', content: 'Classify.' }, { role: 'user', content: SECRET_TEXT }]

async function failure(promise: Promise<unknown>): Promise<LlmError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof LlmError) return err
    throw err
  }
  throw new Error('expected an LlmError')
}

function clock(): () => number {
  let t = 1_000
  return () => (t += 5)
}

describe('cloud egress gate (Req 4.2 to 4.4)', () => {
  it('refuses a cloud destination without the opt-in before any transport call', async () => {
    const fake = new FakeLlmTransport([textResponse('x', CLOUD_INFO)], CLOUD_INFO)
    const sink = new MemorySink()
    const client = createLlmClient(fake, { allowCloud: false, sink, includeContent: false })
    expect((await failure(client.chat({ messages }))).kind).toBe('cloud_not_allowed')
    expect((await failure(client.chatStructured({ messages, schema: verdict }))).kind).toBe('cloud_not_allowed')
    expect(fake.callCount).toBe(0)
    expect(sink.entries).toHaveLength(0)
  })

  it('allows a cloud destination with the opt-in', async () => {
    const fake = new FakeLlmTransport([textResponse('hi', CLOUD_INFO)], CLOUD_INFO)
    const client = createLlmClient(fake, { allowCloud: true, sink: new MemorySink(), includeContent: false })
    expect((await client.chat({ messages })).message.content).toBe('hi')
  })

  it('never needs the opt-in for a local destination and logs nothing', async () => {
    const fake = new FakeLlmTransport([textResponse('hi'), new LlmError('unreachable', 'down')])
    const sink = new MemorySink()
    const client = createLlmClient(fake, { allowCloud: false, sink, includeContent: true })
    expect((await client.chat({ messages })).message.content).toBe('hi')
    await failure(client.chat({ messages }))
    expect(sink.entries).toHaveLength(0)
  })
})

describe('chat (Req 2, 5.1 to 5.3)', () => {
  it('passes turns and tools through and returns the transport response unchanged', async () => {
    const response = toolCallResponse([{ id: 'c1', name: 'list_chats', arguments: {} }], CLOUD_INFO, { promptTokens: 4, completionTokens: 2 })
    const fake = new FakeLlmTransport([response], CLOUD_INFO)
    const sink = new MemorySink()
    const client = createLlmClient(fake, { allowCloud: true, sink, includeContent: false, now: clock() })
    const tools = [{ name: 'list_chats', description: 'd', parameters: { type: 'object' } }]
    const res = await client.chat({ messages, tools, temperature: 0, purpose: 'ask' })
    expect(res).toEqual(response)
    expect(fake.requests[0]).toEqual({ messages, tools, temperature: 0 })
    expect(sink.entries).toHaveLength(1)
    const entry = sink.entries[0]
    expect(entry).toMatchObject({
      event: 'llm_call', provider: 'openai-compatible', endpointHost: 'api.meta.ai', model: 'muse-spark-1.3',
      operation: 'chat', purpose: 'ask', outcome: 'ok', errorKind: null, attempt: 1, promptTokens: 4, completionTokens: 2, durationMs: 5,
    })
    expect(entry).not.toHaveProperty('content')
    expect(JSON.stringify(entry)).not.toContain(SECRET_TEXT)
    expect(JSON.stringify(entry)).not.toContain('list_chats')
  })

  it('logs a failed cloud call with its category and rethrows it unchanged', async () => {
    const boom = new LlmError('rate_limited', 'slow down')
    const fake = new FakeLlmTransport([boom], CLOUD_INFO)
    const sink = new MemorySink()
    const client = createLlmClient(fake, { allowCloud: true, sink, includeContent: false })
    expect(await failure(client.chat({ messages }))).toBe(boom)
    expect(sink.entries[0]).toMatchObject({ outcome: 'error', errorKind: 'rate_limited', promptTokens: null, completionTokens: null, purpose: null })
  })

  it('includes request turns and the answer only when content logging is on', async () => {
    const fake = new FakeLlmTransport([textResponse('the answer', CLOUD_INFO)], CLOUD_INFO)
    const sink = new MemorySink()
    await createLlmClient(fake, { allowCloud: true, sink, includeContent: true }).chat({ messages })
    expect(sink.entries[0].content).toEqual({ request: messages, answer: 'the answer' })
  })

  it('returns the result even when the sink throws', async () => {
    const fake = new FakeLlmTransport([textResponse('ok', CLOUD_INFO)], CLOUD_INFO)
    const throwing: CallLogSink = { write: () => { throw new Error('disk full') } }
    const res = await createLlmClient(fake, { allowCloud: true, sink: throwing, includeContent: false }).chat({ messages })
    expect(res.message.content).toBe('ok')
  })
})

describe('chatStructured (Req 3.1 to 3.6)', () => {
  it('returns the typed value on the first try and passes the schema to the transport', async () => {
    const fake = new FakeLlmTransport([textResponse('{"important":true,"reason":"boss"}', CLOUD_INFO, { promptTokens: 5, completionTokens: 3 })], CLOUD_INFO)
    const sink = new MemorySink()
    const res = await createLlmClient(fake, { allowCloud: true, sink, includeContent: false }).chatStructured({ messages, schema: verdict, purpose: 'triage' })
    expect(res).toEqual({ value: { important: true, reason: 'boss' }, raw: '{"important":true,"reason":"boss"}', attempts: 1, usage: { promptTokens: 5, completionTokens: 3 }, servedBy: CLOUD_INFO })
    expect(fake.requests[0].responseSchema).toEqual(verdict)
    expect(fake.requests[0].tools).toBeUndefined()
    expect(fake.requests[0].messages).toEqual(messages)
    expect(sink.entries).toHaveLength(1)
    expect(sink.entries[0]).toMatchObject({ operation: 'structured', purpose: 'triage', attempt: 1 })
  })

  it('retries once with a corrective turn and sums usage', async () => {
    const fake = new FakeLlmTransport([
      textResponse('Sure, it is important', CLOUD_INFO, { promptTokens: 5, completionTokens: 3 }),
      textResponse('{"important":false,"reason":"spam"}', CLOUD_INFO, { promptTokens: 9, completionTokens: 4 }),
    ], CLOUD_INFO)
    const sink = new MemorySink()
    const res = await createLlmClient(fake, { allowCloud: true, sink, includeContent: false }).chatStructured({ messages, schema: verdict })
    expect(res.attempts).toBe(2)
    expect(res.value).toEqual({ important: false, reason: 'spam' })
    expect(res.usage).toEqual({ promptTokens: 14, completionTokens: 7 })
    const retry = fake.requests[1].messages
    expect(retry.slice(0, 2)).toEqual(messages)
    expect(retry[2]).toEqual({ role: 'assistant', content: 'Sure, it is important' })
    expect(retry[3].role).toBe('user')
    expect(retry[3].content).toContain("'triage_verdict'")
    expect(sink.entries.map((e) => e.attempt)).toEqual([1, 2])
  })

  it('reports usage as unknown when any attempt did not report it', async () => {
    const fake = new FakeLlmTransport([textResponse('nope'), textResponse('{"important":true,"reason":"r"}', LOCAL_INFO, { promptTokens: 1, completionTokens: 1 })])
    const res = await createLlmClient(fake, { allowCloud: false, sink: new MemorySink(), includeContent: false }).chatStructured({ messages, schema: verdict })
    expect(res.usage).toEqual({ promptTokens: null, completionTokens: null })
  })

  it('fails with structured_output_invalid after two invalid answers and no partial value', async () => {
    const fake = new FakeLlmTransport([textResponse('{"important":"yes"}'), textResponse('still not json')])
    const err = await failure(createLlmClient(fake, { allowCloud: false, sink: new MemorySink(), includeContent: false }).chatStructured({ messages, schema: verdict }))
    expect(err.kind).toBe('structured_output_invalid')
    expect(err.details.attempts).toBe(2)
    expect(err.details.problems?.length).toBeGreaterThan(0)
    expect(fake.callCount).toBe(2)
  })

  it('rejects an invalid schema without contacting the provider, even for a blocked cloud destination', async () => {
    const fake = new FakeLlmTransport([textResponse('{}', CLOUD_INFO)], CLOUD_INFO)
    const client = createLlmClient(fake, { allowCloud: false, sink: new MemorySink(), includeContent: false })
    const err = await failure(client.chatStructured({ messages, schema: { name: 'bad name', schema: schemaObject } }))
    expect(err.kind).toBe('schema_invalid')
    expect(fake.callCount).toBe(0)
  })

  it('does not alter the caller prompts or schema', async () => {
    const callerMessages = structuredClone(messages)
    const callerSchema = structuredClone(verdict)
    const fake = new FakeLlmTransport([textResponse('x'), textResponse('{"important":true,"reason":"r"}')])
    await createLlmClient(fake, { allowCloud: false, sink: new MemorySink(), includeContent: false }).chatStructured({ messages: callerMessages, schema: callerSchema })
    expect(callerMessages).toEqual(messages)
    expect(callerSchema).toEqual(verdict)
  })

  it('propagates a provider error at either attempt without another retry', async () => {
    const fake = new FakeLlmTransport([textResponse('x'), new LlmError('timeout', 'slow')])
    const err = await failure(createLlmClient(fake, { allowCloud: false, sink: new MemorySink(), includeContent: false }).chatStructured({ messages, schema: verdict }))
    expect(err.kind).toBe('timeout')
    expect(fake.callCount).toBe(2)
  })
})
