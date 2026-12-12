import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createCallLogSink, type CallLogEntry } from '../src/llm-call-log'

const base: CallLogEntry = {
  ts: '2026-12-12T10:00:00.000Z', event: 'llm_call', provider: 'openai-compatible', endpointHost: 'api.meta.ai',
  model: 'muse-spark-1.3', operation: 'structured', purpose: 'triage', outcome: 'ok', errorKind: null,
  durationMs: 12, attempt: 1, promptTokens: 10, completionTokens: 5,
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

describe('createCallLogSink (Req 5.4, 5.5)', () => {
  it('writes one JSON line per entry to stderr when no file is set', () => {
    const lines: string[] = []
    const sink = createCallLogSink({ filePath: null }, { writeStderr: (l) => lines.push(l) })
    sink.write(base)
    sink.write({ ...base, attempt: 2 })
    expect(lines).toHaveLength(2)
    expect(lines[0].endsWith('\n')).toBe(true)
    expect(JSON.parse(lines[1])).toEqual({ ...base, attempt: 2 })
  })

  it('appends JSON lines to the file with owner-only permissions', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-log-'))
    dirs.push(dir)
    const file = path.join(dir, 'calls.jsonl')
    const sink = createCallLogSink({ filePath: file })
    sink.write(base)
    sink.write({ ...base, outcome: 'error', errorKind: 'server' })
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1]).errorKind).toBe('server')
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })

  it('contains a failing writer and reports it once on stderr', () => {
    const errs: string[] = []
    const sink = createCallLogSink({ filePath: '/x' }, {
      appendLine: () => { throw new Error('disk full') },
      writeStderr: (l) => errs.push(l),
    })
    expect(() => sink.write(base)).not.toThrow()
    expect(errs).toEqual(['khipu: llm call log write failed: disk full\n'])
  })

  it('survives even when stderr itself throws', () => {
    const sink = createCallLogSink({ filePath: null }, { writeStderr: () => { throw new Error('closed') } })
    expect(() => sink.write(base)).not.toThrow()
  })
})
