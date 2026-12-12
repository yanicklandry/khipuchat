// Cloud call log: one JSON line per provider request to a cloud destination (llm-provider Req 5,
// 1.7). Content-free by default; the sink never throws to the caller.
import { appendFileSync } from 'node:fs'
import type { LlmErrorKind } from './llm-errors'
import type { LlmMessage, LlmProviderKind } from './llm-types'

export interface CallLogEntry {
  readonly ts: string                    // ISO 8601
  readonly event: 'llm_call'
  readonly provider: LlmProviderKind
  readonly endpointHost: string
  readonly model: string
  readonly operation: 'chat' | 'structured'
  readonly purpose: string | null
  readonly outcome: 'ok' | 'error'
  readonly errorKind: LlmErrorKind | null
  readonly durationMs: number
  readonly attempt: number               // 1 for chat; 1 or 2 for structured
  readonly promptTokens: number | null
  readonly completionTokens: number | null
  readonly content?: {                   // only when KHIPU_LLM_LOG_CONTENT=1
    readonly request: readonly LlmMessage[]
    readonly answer: string | null
  }
}

export interface CallLogSink { write(entry: CallLogEntry): void }   // never throws

export interface CallLogDeps {
  readonly appendLine?: (path: string, line: string) => void
  readonly writeStderr?: (line: string) => void
}

const defaultAppend = (path: string, line: string): void => {
  appendFileSync(path, line, { mode: 0o600 })
}
const defaultStderr = (line: string): void => {
  process.stderr.write(line)
}

/** File sink when `filePath` is set (append, owner-only), else one line per entry on stderr (Req 5.4, 5.5). */
export function createCallLogSink(opts: { filePath: string | null }, deps: CallLogDeps = {}): CallLogSink {
  const appendLine = deps.appendLine ?? defaultAppend
  const writeStderr = deps.writeStderr ?? defaultStderr
  return {
    write(entry: CallLogEntry): void {
      try {
        const line = `${JSON.stringify(entry)}\n`
        if (opts.filePath !== null) appendLine(opts.filePath, line)
        else writeStderr(line)
      } catch (err) {
        try {
          writeStderr(`khipu: llm call log write failed: ${err instanceof Error ? err.message : String(err)}\n`)
        } catch {
          // stderr itself failed: nothing left to report to, and the call result must still return
        }
      }
    },
  }
}
